import test from 'node:test';
import assert from 'node:assert/strict';
import {RestrictedPrivateCompute} from '../../apps/extension/src/private-compute.js';
import {MemoryStore} from '../../apps/extension/src/storage.js';
import {BoundObjectStore,resolveBindingStorage} from '../../apps/extension/src/binding-storage.js';
import {publishBoundPrivateFiles} from '../../apps/extension/src/vfs.js';
import {BrowserError,digest,bytesToBase64} from '../../apps/extension/src/native-types.js';
import {canonicalOperationValue} from '../../apps/extension/src/operation-journal-access.js';
import type {VerifiedOperationJournal} from '../../apps/extension/src/storage-scope.js';
import {encodeTarget} from '../../packages/contracts/src/target.js';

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
