import test from 'node:test';
import assert from 'node:assert/strict';
import {RestrictedPrivateCompute} from '../../apps/extension/src/private-compute.js';
import {MemoryStore} from '../../apps/extension/src/storage.js';
import {BoundObjectStore,resolveBindingStorage} from '../../apps/extension/src/binding-storage.js';
import {publishBoundPrivateFiles} from '../../apps/extension/src/vfs.js';
import {BrowserError,digest,bytesToBase64} from '../../apps/extension/src/native-types.js';
import {canonicalOperationValue,journalKey} from '../../apps/extension/src/operation-journal-access.js';
import {CompletionOutbox} from '../../apps/extension/src/completion-outbox.js';
import type {VerifiedOperationJournal} from '../../apps/extension/src/storage-scope.js';
import {encodeTarget} from '../../packages/contracts/src/target.js';
import {canonicalOperationJson} from '../../packages/contracts/src/canonical-operation.js';
import { LocalAuthorityGeneration, withTransactionFence } from '../../apps/extension/src/local-authority.js';
import type { KeyValueStore } from '../../apps/extension/src/native-types.js';

const bytes=new TextEncoder().encode('abc');
const path='scratch/declared.txt';
const args={js:'return 1;',access:{write:[path],maxBytes:3,maxWrites:1}};
const allow=async()=>undefined;
async function fixture(store=new MemoryStore()){
  const identity={installationId:'installation',workspaceId:'workspace',assignmentGeneration:1,bindingGeneration:1,epoch:1,generatorId:'generator',draftId:''};
  const binding=await resolveBindingStorage(identity,allow);
  const target=encodeTarget(identity);
  const proof:VerifiedOperationJournal={
    scope:{...identity,pairingInstanceId:'pair',connectorId:'connector',bindingRevision:1,
      nativeIdentityDigest:await digest(JSON.stringify([identity.generatorId,identity.draftId])),
      permissions:['COMPUTE','WRITE_SOURCE'],expiresAt:Date.now()+60000,tabId:1,documentId:'document'},
    operationId:crypto.randomUUID(),grantId:'grant',phase:'RUNNING',mayProgress:true,tool:'execute_js',
    deadlineMs:Date.now()+60000,terminalDigest:null,
    computePublication:{argsDigest:await digest(canonicalOperationValue(args)),
      // The independent permit fixture uses the schema's field order, not the input object's insertion order.
      segment:{sequence:0,kind:'read-view',digest:await digest(JSON.stringify([target,{write:[path],maxWrites:1,maxBytes:3},[]]))}}
  };
  const broker=new RestrictedPrivateCompute(store),objects=new BoundObjectStore(store,binding,64*1024*1024);
  const prepare=async()=>{
    const result=await broker.run(proof,{action:'prepare',args},allow) as {token:string};
    const {token}=result;
    assert.deepEqual(Object.keys(result),['token']);
    const version='view:'+await digest(JSON.stringify([target,token,[]]));
    const sha256=await digest(bytes);
    const publication:VerifiedOperationJournal={...proof,computePublication:{argsDigest:proof.computePublication!.argsDigest,
      segment:{sequence:1,kind:'source-publication',digest:await digest(JSON.stringify([version,null,token,[[path,sha256]]]))}}};
    const begin={action:'begin',token,files:[{path,length:bytes.length,sha256}]};
    const chunk={action:'chunk',token,index:0,offset:0,data:bytesToBase64(bytes)};
    const publish={action:'publish',token};
    return {publication,begin,chunk,publish,token};
  };
  return {store,broker,objects,proof,prepare,binding};
}
test('restricted private compute fences declaration, Grant, chunk integrity, restart and one-use publication',async()=>{
  const {store,broker,objects,proof,prepare}=await fixture();
  await assert.rejects(broker.run(proof,{action:'prepare',args:{...args,access:{write:['scratch/other.txt']}}},allow),{code:'SCOPE_DENIED'});
  const {publication,begin,chunk,publish,token}=await prepare();
  try{
    await assert.rejects(broker.run({...publication,grantId:'different'},begin,allow),{code:'STALE_REVISION'});
    await assert.rejects(broker.run(proof,begin,allow),{code:'SCOPE_DENIED'});
    await assert.rejects(broker.run(publication,{...begin,files:[{...begin.files[0]!,path:'scratch/other.txt'}]},allow),{code:'SCOPE_DENIED'});
    await assert.rejects(broker.run(publication,{...begin,files:[{...begin.files[0]!,length:4}]},allow),{code:'LIMIT_EXCEEDED'});
    assert.deepEqual(await broker.run(publication,begin,allow),{staged:true});
    await assert.rejects(broker.run(publication,publish,allow),{code:'INVALID_INPUT'});
    await assert.rejects(broker.run(publication,{...chunk,offset:1,data:'YQ=='},allow),{code:'CONFLICT'});
    assert.deepEqual(await broker.run(publication,chunk,allow),{offset:3});
    assert.deepEqual(await broker.run(publication,chunk,allow),{offset:3});
    await assert.rejects(broker.run(publication,{...chunk,data:'eHl6'},allow),{code:'CONFLICT'});
    assert.equal((await objects.localView()).files.length,0);
    await assert.rejects(new RestrictedPrivateCompute(store).run(publication,publish,allow),{code:'STALE_REVISION'});
    const outcome=await broker.run(publication,publish,allow) as {revision:string};
    const view=await objects.localView();
    assert.equal(outcome.revision,view.revision.value);
    assert.deepEqual(await view.read(path),bytes);
    await assert.rejects(broker.run(publication,publish,allow),{code:'STALE_REVISION'});
  }finally{await broker.run(publication,{action:'abort',token},allow).catch(()=>undefined);}
});
test('restricted compute rejects revoked publication before mutation',async()=>{
  const {store,broker,objects,prepare}=await fixture();
  const {publication,begin,chunk,publish,token}=await prepare();
  try{
    await broker.run(publication,begin,allow);
    await broker.run(publication,chunk,allow);
    await assert.rejects(broker.run(publication,publish,async()=>{throw new BrowserError('REVOKED','fixture revoked');}),{code:'REVOKED'});
    assert.equal((await objects.localView()).files.length,0);
    assert.equal((await store.list()).some(key=>key.endsWith(':root:local')),false);
  }finally{await broker.run(publication,{action:'abort',token},allow).catch(()=>undefined);}
});

test('REM-R07 restricted publication rechecks the independently sealed exact byte set',async()=>{
  const {broker,objects,prepare}=await fixture();
  const {publication,begin,chunk,publish,token}=await prepare();
  const authorized=publication.computePublication!,planDigest='v2:'+'d'.repeat(64);
  const payload=['staged-publication-v1',planDigest,encodeTarget(publication.scope),publication.operationId,
    authorized.segment.sequence,authorized.segment.digest,0,[[path,begin.files[0]!.sha256]]];
  const seal={actionIndex:0,planDigest,stageSeal:'v2:'+await digest(canonicalOperationJson(payload))};
  const sealed={...publication,computePublication:{...authorized,seal}};
  const changed={...sealed,computePublication:{...authorized,seal:{...seal,stageSeal:'v2:'+'e'.repeat(64)}}};
  try{
    await assert.rejects(broker.run(changed,begin,allow),{code:'SCOPE_DENIED'});
    assert.deepEqual(await broker.run(sealed,begin,allow),{staged:true});
    await assert.rejects(broker.run(changed,chunk,allow),{code:'SCOPE_DENIED'});
    await broker.run(sealed,chunk,allow);
    await assert.rejects(broker.run(changed,publish,allow),{code:'SCOPE_DENIED'});
    assert.equal((await objects.localView()).files.length,0);
    await broker.run(sealed,publish,allow);
    assert.deepEqual(await (await objects.localView()).read(path),bytes);
  }finally{await broker.run(sealed,{action:'abort',token},allow).catch(()=>undefined);}
});

test('REM-R08 the privileged root transaction rejects a queued publication after its original window',async t=>{
  let monotonic=0,attempts=0;
  t.mock.method(performance,'now',()=>monotonic);
  const store=new MemoryStore({atomicBindingRoots:true});
  const publish=store.publishBindingRoot!;
  const queued:NonNullable<KeyValueStore['publishBindingRoot']>=async(...args)=>{
    if(args[2]==='local'){attempts++;monotonic+=5000;}
    return publish(...args);
  };
  Object.defineProperty(store,'publishBindingRoot',{value:queued});
  const {broker,objects,prepare}=await fixture(store);
  const {publication,begin,chunk,publish:commit}=await prepare();
  const now=Date.now(),window={issuedAt:now,expiresAt:now+5000};
  const authorized={...publication.computePublication!,window};
  const fixed={...publication,computePublication:authorized};
  const scoped=withTransactionFence(store,new LocalAuthorityGeneration().fence(now+60000));
  await broker.run(fixed,begin,allow,scoped);
  const extended={...fixed,computePublication:{...authorized,window:{...window,expiresAt:window.expiresAt+1}}};
  await assert.rejects(broker.run(extended,chunk,allow,scoped),{code:'SCOPE_DENIED'});
  await broker.run(fixed,chunk,allow,scoped);
  const previous=(await objects.localView()).revision.value;
  await assert.rejects(broker.run(fixed,commit,allow,scoped),{code:'TIMEOUT'});
  assert.equal(attempts,1);
  assert.equal((await objects.localView()).revision.value,previous);
  assert.equal((await objects.localView()).files.length,0);
  assert.ok((await store.list()).some(key=>key.includes(':stage:')));
});

test('REM-R08 restricted compute stages under the admitted read-view and publishes only after its exact permit',async()=>{
  const {broker,objects,proof,prepare}=await fixture();
  const {publication,begin,chunk,publish,token}=await prepare();
  const reading={...proof,computePublication:{...proof.computePublication!,prestage:true as const}};
  const authorized=publication.computePublication!,planDigest='v2:'+'d'.repeat(64),now=Date.now();
  const payload=['staged-publication-v1',planDigest,encodeTarget(publication.scope),publication.operationId,
    authorized.segment.sequence,authorized.segment.digest,0,[[path,begin.files[0]!.sha256]]];
  const seal={actionIndex:0,planDigest,stageSeal:'v2:'+await digest(canonicalOperationJson(payload))};
  const source={...publication,computePublication:{...authorized,seal,prestage:true as const,window:{issuedAt:now,expiresAt:now+5000}}};
  try{
    await assert.rejects(broker.run(reading,{...begin,token:'aaaaaaaa-aaaa-1aaa-8aaa-aaaaaaaaaaaa'},allow),{code:'INVALID_INPUT'});
    await broker.run(reading,begin,allow);
    await broker.run(reading,chunk,allow);
    await assert.rejects(broker.run(reading,publish,allow),{code:'SCOPE_DENIED'});
    await assert.rejects(broker.run(publication,publish,allow),{code:'SCOPE_DENIED'});
    const changed={...source,computePublication:{...source.computePublication,seal:{...seal,actionIndex:1}}};
    await assert.rejects(broker.run(changed,publish,allow),{code:'SCOPE_DENIED'});
    assert.equal((await objects.localView()).files.length,0);
    await broker.run(source,publish,allow);
    assert.deepEqual(await (await objects.localView()).read(path),bytes);
  }finally{await broker.run(source,{action:'abort',token},allow).catch(()=>undefined);}
});

test('REM-R22 restricted computation keeps its elapsed deadline across authorization and a wall-clock rollback',async t=>{
  let wall=1795000000000,elapsed=100;
  t.mock.method(Date,'now',()=>wall);
  t.mock.method(performance,'now',()=>elapsed);
  const {store,broker,objects,prepare}=await fixture();
  const {publication,begin,chunk,publish}=await prepare();
  await broker.run(publication,begin,allow);
  await broker.run(publication,chunk,allow);
  await assert.rejects(broker.run(publication,publish,async()=>{
    wall-=1000;
    elapsed+=60001;
  }),{code:'TIMEOUT'});
  assert.equal((await objects.localView()).files.length,0);
  assert.equal((await store.list()).some(key=>key.endsWith(':root:local')),false);
});

test('restricted compute does not overwrite a changed local root',async()=>{
  const {broker,objects,prepare}=await fixture();
  const {publication,begin,chunk,publish,token}=await prepare();
  try{
    await broker.run(publication,begin,allow);
    await broker.run(publication,chunk,allow);
    const initial=await objects.localView();
    const changed=await publishBoundPrivateFiles(objects,[{path:'scratch/other.txt',bytes}],initial.revision.value,undefined,'SOURCE');
    await assert.rejects(broker.run(publication,publish,allow),{code:'STALE_REVISION'});
    const view=await objects.localView();
    assert.equal(view.revision.value,changed.value);
    assert.deepEqual(view.files.map(file=>file.path),['scratch/other.txt']);
  }finally{await broker.run(publication,{action:'abort',token},allow).catch(()=>undefined);}
});

for(const failure of ['quota-before-commit','ack-lost-after-commit'] as const)
test('restricted private publication distinguishes '+failure+' by exact readback',async()=>{
  class FaultStore extends MemoryStore {
    attempts=0;
    override async compareAndSet<T>(key:string,expected:unknown,value:T):Promise<boolean>{
      if(!key.endsWith(':root:local'))return super.compareAndSet(key,expected,value);
      this.attempts++;
      if(failure==='quota-before-commit')throw new BrowserError('QUOTA_EXCEEDED','fixture quota');
      assert.equal(await super.compareAndSet(key,expected,value),true);
      throw Error('fixture lost atomic publication acknowledgement');
    }
  }
  const store=new FaultStore();
  const {broker,objects,prepare}=await fixture(store);
  const {publication,begin,chunk,publish,token}=await prepare();
  try{
    await broker.run(publication,begin,allow);
    await broker.run(publication,chunk,allow);
    const before=await objects.localView();
    if(failure==='quota-before-commit'){
      await assert.rejects(broker.run(publication,publish,allow),{code:'QUOTA_EXCEEDED'});
      const after=await objects.localView();
      assert.equal(after.revision.value,before.revision.value);
      assert.equal(after.files.length,0);
    }else{
      const result=await broker.run(publication,publish,allow) as {revision:string};
      const after=await objects.localView();
      assert.equal(after.revision.value,result.revision);
      assert.notEqual(after.revision.value,before.revision.value);
      assert.deepEqual(await after.read(path),bytes);
    }
    const journals=(await store.list()).filter(key=>key.includes(':journal:'));
    assert.equal(journals.length,1);
    const journal=await store.get<{state:string;gatewayOperationId:string}>(journals[0]!);
    assert.equal(journal?.gatewayOperationId,publication.operationId);
    assert.equal(journal?.state,failure==='quota-before-commit'?'REJECTED':'SUCCEEDED');
    await assert.rejects(broker.run(publication,publish,allow),{code:'STALE_REVISION'});
    assert.equal(store.attempts,1);
  }finally{await broker.run(publication,{action:'abort',token},allow).catch(()=>undefined);}
});


test('restricted batch publication binds admitted action, running journal step and consecutive segment',async()=>{
  const {store,broker,objects,proof}=await fixture();
  const target=encodeTarget(proof.scope);
  const batch={actions:[{id:'first',tool:'execute_js',args:{js:'return 0;',access:{}}},
    {id:'write',tool:'execute_js',args}]};
  const {journalKey}=await import('../../apps/extension/src/operation-journal-access.js');
  const readSegment={sequence:1,kind:'read-view' as const,digest:await digest(JSON.stringify([target,{write:[path],maxWrites:1,maxBytes:3},[],1]))};
  const batchProof:VerifiedOperationJournal={...proof,tool:'batch',computePublication:{argsDigest:await digest(canonicalOperationValue(batch)),segment:readSegment}};
  const first={index:0,stepId:proof.operationId+':0',id:'first',tool:'execute_js',status:'SUCCEEDED',effectState:'NONE'};
  const second={index:1,stepId:proof.operationId+':1',id:'write',tool:'execute_js',status:'RUNNING',effectState:'NONE'};
  const row={operationId:proof.operationId,digest:'a'.repeat(64),epoch:proof.scope.epoch,tool:'batch',status:'RUNNING',
    createdAt:Date.now(),deadlineMs:proof.deadlineMs,segments:[{sequence:0,kind:'read-view',digest:'b'.repeat(64)},readSegment],steps:[first,second]};
  const key=journalKey(batchProof);
  await store.set(key,row);
  await assert.rejects(broker.run(batchProof,{action:'prepare',args:batch,stepIndex:0},allow),{code:'SCOPE_DENIED'});
  await assert.rejects(broker.run(batchProof,{action:'prepare',args:batch},allow),{code:'SCOPE_DENIED'});
  const {token}=await broker.run(batchProof,{action:'prepare',args:batch,stepIndex:1},allow) as {token:string};
  const version='view:'+await digest(JSON.stringify([target,token,[]])),sha256=await digest(bytes);
  const segment={sequence:2,kind:'source-publication' as const,digest:await digest(JSON.stringify([version,null,token,[[path,sha256]]]))};
  const publishProof={...batchProof,computePublication:{argsDigest:batchProof.computePublication!.argsDigest,segment}};
  const begin={action:'begin',token,files:[{path,length:bytes.length,sha256}]};
  await assert.rejects(broker.run(publishProof,begin,allow),{code:'SCOPE_DENIED'});
  await store.set(key,{...row,segments:[...row.segments,segment]});
  await broker.run(publishProof,begin,allow);
  await broker.run(publishProof,{action:'chunk',token,index:0,offset:0,data:bytesToBase64(bytes)},allow);
  await store.set(key,{...row,segments:[...row.segments,segment],steps:[first,{...second,status:'SUCCEEDED',effectState:'KNOWN'}]});
  await assert.rejects(broker.run(publishProof,{action:'publish',token},allow),{code:'SCOPE_DENIED'});
  assert.equal((await objects.localView()).files.length,0);
  await store.set(key,{...row,segments:[...row.segments,segment]});
  await broker.run(publishProof,{action:'publish',token},allow);
  assert.deepEqual(await (await objects.localView()).read(path),bytes);
  await assert.rejects(broker.run(publishProof,{action:'publish',token},allow),{code:'STALE_REVISION'});
});

test('restricted native and mixed compute journals checkpoints, fences Holds, and preserves partial failures without READ_SOURCE',async t=>{
  const {snapshotRevision,bytesToBase64:b64}=await import('../../apps/extension/src/native-types.js');
  const {store,broker,objects,binding}=await fixture();
  const target=encodeTarget(binding);
  const nativeIdentity={generatorId:binding.generatorId,slug:'generator',draftId:binding.draftId};
  const origMain=new TextEncoder().encode('original main');
  const newMain=new TextEncoder().encode('updated main');
  const scratchOut=new TextEncoder().encode('scratch out');
  const beforeFiles={'main.pjs':origMain,'index.html':new TextEncoder().encode('<div></div>')};
  const beforeRev=await snapshotRevision(nativeIdentity,beforeFiles);
  const mixedArgs={js:'await fs.writeTextFile("main.pjs","updated main"); await fs.writeTextFile("scratch/out.txt","scratch out");',
    access:{write:['main.pjs','scratch/out.txt']}};
  const argsDigest=await digest(canonicalOperationValue(mixedArgs));
  const readProof:VerifiedOperationJournal={
    scope:{workspaceId:binding.workspaceId,installationId:binding.installationId,pairingInstanceId:crypto.randomUUID(),connectorId:'connector',
      assignmentGeneration:binding.assignmentGeneration,bindingGeneration:binding.bindingGeneration,bindingRevision:1,epoch:binding.epoch,
      nativeIdentityDigest:await digest(JSON.stringify([nativeIdentity.generatorId,nativeIdentity.draftId])),
      permissions:['COMPUTE','WRITE_SOURCE'],expiresAt:Date.now()+60_000,tabId:1,documentId:'document'},
    operationId:crypto.randomUUID(),grantId:'grant',phase:'RUNNING',mayProgress:true,tool:'execute_js',
    deadlineMs:Date.now()+60_000,terminalDigest:null,
    computePublication:{argsDigest,segment:{sequence:0,kind:'read-view',
      digest:await digest(JSON.stringify([target,{write:['main.pjs','scratch/out.txt']},[]]))}},
  };
  const {token}=await broker.run(readProof,{action:'prepare',args:mixedArgs,nativePaths:['main.pjs']},allow) as {token:string};
  const version='view:'+await digest(JSON.stringify([target,token,['main.pjs']]));
  const writeSet=[['main.pjs',await digest(newMain)],['scratch/out.txt',await digest(scratchOut)]];
  const pubProof:VerifiedOperationJournal={...readProof,computePublication:{argsDigest,segment:{sequence:1,kind:'source-publication',
    digest:await digest(JSON.stringify([version,beforeRev,token,writeSet]))}}};
  await broker.run(pubProof,{action:'begin',token,
    files:[{path:'main.pjs',length:newMain.length,sha256:writeSet[0]![1]},{path:'scratch/out.txt',length:scratchOut.length,sha256:writeSet[1]![1]}],
    native:{revision:beforeRev,identity:nativeIdentity,files:[
      {path:'index.html',length:beforeFiles['index.html'].length,sha256:await digest(beforeFiles['index.html'])},
      {path:'main.pjs',length:origMain.length,sha256:await digest(origMain)},
    ]}},allow);
  await broker.run(pubProof,{action:'chunk',token,phase:'write',index:0,offset:0,data:b64(newMain)},allow);
  await broker.run(pubProof,{action:'chunk',token,phase:'write',index:1,offset:0,data:b64(scratchOut)},allow);
  await broker.run(pubProof,{action:'chunk',token,phase:'native_before',index:0,offset:0,data:b64(beforeFiles['index.html'])},allow);
  await broker.run(pubProof,{action:'chunk',token,phase:'native_before',index:1,offset:0,data:b64(origMain)},allow);
  assert.deepEqual(await broker.run(pubProof,{action:'prepare_native',token},allow),{prepared:true});
  assert.deepEqual(await broker.run(pubProof,{action:'dispatch_native',token},allow),{dispatched:true});
  const afterFiles={'index.html':beforeFiles['index.html'],'main.pjs':newMain};
  const afterRev=await snapshotRevision(nativeIdentity,afterFiles);
  assert.deepEqual(await broker.run(pubProof,{action:'begin_after_native',token,native:{revision:afterRev,identity:nativeIdentity,files:[
    {path:'index.html',length:afterFiles['index.html'].length,sha256:await digest(afterFiles['index.html'])},
    {path:'main.pjs',length:newMain.length,sha256:await digest(newMain)},
  ]}},allow),{staged:true});
  await broker.run(pubProof,{action:'chunk',token,phase:'native_after',index:0,offset:0,data:b64(afterFiles['index.html'])},allow);
  await broker.run(pubProof,{action:'chunk',token,phase:'native_after',index:1,offset:0,data:b64(newMain)},allow);
  const committed=await broker.run(pubProof,{action:'publish_native',token,committed:['main.pjs']},allow) as {status:string;revision:string};
  assert.equal(committed.status,'SUCCEEDED');
  assert.match(committed.revision,/^\d+:[a-f0-9]{64}$/);
  assert.deepEqual(await (await objects.localView()).read('scratch/out.txt'),scratchOut);
  const journals=await Promise.all((await store.list()).filter(k=>k.includes(':journal:')).map(k=>store.get<{state:string;checkpointId?:string}>(k)));
  assert.equal(journals.length,1);
  assert.equal(journals[0]?.state,'SUCCEEDED');
  assert.ok((await store.list()).some(k=>k.includes(':checkpoint:'+journals[0]!.checkpointId)));

  // Scratch-only prepare refuses native mutations before checkpoint creation.
  const scratchOnlyArgs={js:'return 1;',access:{write:['scratch/only.txt']}};
  const scratchDigest=await digest(canonicalOperationValue(scratchOnlyArgs));
  const scratchReadProof:VerifiedOperationJournal={...readProof,operationId:crypto.randomUUID(),computePublication:{
    argsDigest:scratchDigest,segment:{sequence:0,kind:'read-view',digest:await digest(JSON.stringify([target,{write:['scratch/only.txt']},[]]))}}};
  const {token:scratchToken}=await broker.run(scratchReadProof,{action:'prepare',args:scratchOnlyArgs},allow) as {token:string};
  const scratchPubProof:VerifiedOperationJournal={...scratchReadProof,computePublication:{argsDigest:scratchDigest,
    segment:{sequence:1,kind:'source-publication',digest:await digest(JSON.stringify(['view:'+await digest(JSON.stringify([target,scratchToken,[]])),beforeRev,scratchToken,[['main.pjs',writeSet[0]![1]]]]))}}};
  await assert.rejects(broker.run(scratchPubProof,{action:'begin',token:scratchToken,
    files:[{path:'main.pjs',length:newMain.length,sha256:writeSet[0]![1]}],
    native:{revision:beforeRev,identity:nativeIdentity,files:[{path:'main.pjs',length:origMain.length,sha256:await digest(origMain)}]}},allow),{code:'SCOPE_DENIED'});

  // Post-dispatch partial failure persists Hold & checkpoint and blocks overlapping writes.
  const failReadProof:VerifiedOperationJournal={...readProof,operationId:crypto.randomUUID()};
  const {token:failToken}=await broker.run(failReadProof,{action:'prepare',args:mixedArgs,nativePaths:['main.pjs']},allow) as {token:string};
  const failVersion='view:'+await digest(JSON.stringify([target,failToken,['main.pjs']]));
  const failPubProof:VerifiedOperationJournal={...failReadProof,computePublication:{argsDigest,segment:{sequence:1,kind:'source-publication',
    digest:await digest(JSON.stringify([failVersion,afterRev,failToken,writeSet]))}}};
  const operationJournal=journalKey(failPubProof),intentDigest='v2:'+'a'.repeat(64),legacyDigest='b'.repeat(64);
  let now=Date.now();
  const primary={operationId:failPubProof.operationId,tool:failPubProof.tool,epoch:failPubProof.scope.epoch,
    deadlineMs:failPubProof.deadlineMs,digest:legacyDigest,createdAt:now,status:'RUNNING',
    segments:[readProof.computePublication!.segment,failPubProof.computePublication!.segment],steps:[]};
  const generation=new LocalAuthorityGeneration(),initialOutbox=new CompletionOutbox(store,undefined,()=>now);
  await store.set(operationJournal,primary);
  await initialOutbox.reserve({...failPubProof,phase:'DISPATCHED'},'tab-instance','https://gateway.test',
    intentDigest,legacyDigest,generation.fence());
  await initialOutbox.confirmStart(failPubProof,intentDigest,generation.fence());
  await broker.run(failPubProof,{action:'begin',token:failToken,
    files:[{path:'main.pjs',length:newMain.length,sha256:writeSet[0]![1]},{path:'scratch/out.txt',length:scratchOut.length,sha256:writeSet[1]![1]}],
    native:{revision:afterRev,identity:nativeIdentity,files:[{path:'index.html',length:afterFiles['index.html'].length,sha256:await digest(afterFiles['index.html'])},{path:'main.pjs',length:newMain.length,sha256:await digest(newMain)}]}},allow);
  await broker.run(failPubProof,{action:'chunk',token:failToken,phase:'write',index:0,offset:0,data:b64(newMain)},allow);
  await broker.run(failPubProof,{action:'chunk',token:failToken,phase:'write',index:1,offset:0,data:b64(scratchOut)},allow);
  await broker.run(failPubProof,{action:'chunk',token:failToken,phase:'native_before',index:0,offset:0,data:b64(afterFiles['index.html'])},allow);
  await broker.run(failPubProof,{action:'chunk',token:failToken,phase:'native_before',index:1,offset:0,data:b64(newMain)},allow);
  await broker.run(failPubProof,{action:'prepare_native',token:failToken},allow);
  await assert.rejects(broker.run(failPubProof,{action:'dispatch_native',token:failToken},async mutated=>{
    if(mutated)throw new BrowserError('STORAGE_EFFECT_UNKNOWN','Fixture revocation after durable dispatch');
  }),{code:'STORAGE_EFFECT_UNKNOWN'});
  const retained = await Promise.all((await store.list()).filter(k=>k.includes(':journal:'))
    .map(key=>store.get<{gatewayOperationId:string;state:string}>(key)));
  assert.equal(retained.find(row=>row?.gatewayOperationId===failPubProof.operationId)?.state,'DISPATCHED');
  await t.test('REM-R14 background restart recovers only the original receipt after restricted native dispatch',async()=>{
    generation.invalidate();
    await assert.rejects(new RestrictedPrivateCompute(store).run(failPubProof,{action:'dispatch_native',token:failToken},allow),
      {code:'STALE_REVISION'});
    const beforeRecovery=await objects.localView();
    const recovered:Record<string,unknown>[]=[];
    const restartedOutbox=new CompletionOutbox(store,async(_,request)=>{
      const body=JSON.parse(String(request.body));
      recovered.push(body);
      return Response.json({ok:true,operationId:body.operationId,phase:'UNKNOWN',terminalAccepted:true,
        receiptDigest:'v2:'+await digest(canonicalOperationJson(body.result))});
    },()=>now);
    assert.equal(await restartedOutbox.drain(),failPubProof.deadlineMs);
    assert.equal(recovered.length,0);
    now=failPubProof.deadlineMs;
    assert.equal(await restartedOutbox.drain(),now);
    await restartedOutbox.drain();
    assert.equal(recovered.length,1);
    assert.equal(recovered[0]?.operationId,failPubProof.operationId);
    assert.equal(recovered[0]?.phase,'UNKNOWN');
    assert.equal((await store.get<{status:string}>(operationJournal))?.status,'UNKNOWN');
    assert.equal((await objects.localView()).revision.value,beforeRecovery.revision.value);
    const afterRecovery=await Promise.all((await store.list()).filter(k=>k.includes(':journal:')).map(key=>store.get(key)));
    assert.deepEqual(afterRecovery,retained);
  });
  await assert.rejects(broker.run(failPubProof,{action:'dispatch_native',token:failToken},allow),{code:'STALE_REVISION'});
  assert.deepEqual(await broker.run(failPubProof,{action:'fail_native',token:failToken,noNativeEffect:false,status:'PARTIAL',committed:['main.pjs'],uncertainPaths:['scratch/out.txt']},allow),{status:'PARTIAL'});
  const nextReadProof:VerifiedOperationJournal={...readProof,operationId:crypto.randomUUID()};
  const {token:blockedToken}=await broker.run(nextReadProof,{action:'prepare',args:mixedArgs,nativePaths:['main.pjs']},allow) as {token:string};
  const blockedPubProof:VerifiedOperationJournal={...nextReadProof,computePublication:{argsDigest,segment:{sequence:1,kind:'source-publication',
    digest:await digest(JSON.stringify(['view:'+await digest(JSON.stringify([target,blockedToken,['main.pjs']])),afterRev,blockedToken,writeSet]))}}};
  await broker.run(blockedPubProof,{action:'begin',token:blockedToken,
    files:[{path:'main.pjs',length:newMain.length,sha256:writeSet[0]![1]},{path:'scratch/out.txt',length:scratchOut.length,sha256:writeSet[1]![1]}],
    native:{revision:afterRev,identity:nativeIdentity,files:[{path:'index.html',length:afterFiles['index.html'].length,sha256:await digest(afterFiles['index.html'])},{path:'main.pjs',length:newMain.length,sha256:await digest(newMain)}]}},allow);
  await broker.run(blockedPubProof,{action:'chunk',token:blockedToken,phase:'write',index:0,offset:0,data:b64(newMain)},allow);
  await broker.run(blockedPubProof,{action:'chunk',token:blockedToken,phase:'write',index:1,offset:0,data:b64(scratchOut)},allow);
  await broker.run(blockedPubProof,{action:'chunk',token:blockedToken,phase:'native_before',index:0,offset:0,data:b64(afterFiles['index.html'])},allow);
  await broker.run(blockedPubProof,{action:'chunk',token:blockedToken,phase:'native_before',index:1,offset:0,data:b64(newMain)},allow);
  await assert.rejects(broker.run(blockedPubProof,{action:'prepare_native',token:blockedToken},allow),{code:'NATIVE_CONFLICT'});
});
