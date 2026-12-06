import test from 'node:test';
import assert from 'node:assert/strict';
import {RestrictedPrivateWrite} from '../../apps/extension/src/private-write.js';
import {MemoryStore} from '../../apps/extension/src/storage.js';
import {BoundObjectStore,resolveBindingStorage} from '../../apps/extension/src/binding-storage.js';
import {publishBoundPrivateFiles} from '../../apps/extension/src/vfs.js';
import {BrowserError,bytesToBase64,digest} from '../../apps/extension/src/native-types.js';
import {canonicalOperationValue} from '../../apps/extension/src/operation-journal-access.js';
import type {VerifiedOperationJournal} from '../../apps/extension/src/storage-scope.js';
import {canonicalOperationJson} from '../../packages/contracts/src/canonical-operation.js';
import {encodeTarget} from '../../packages/contracts/src/target.js';
import type {StagedPublicationSeal} from '../../packages/contracts/src/operations-v2.js';

const allow=async()=>undefined;

async function writeFixture(tool:'page_eval'|'fetch_url'|'fetch_generator',permissions:string[],args:Record<string,unknown>,store=new MemoryStore()){
  const identity={installationId:'installation',workspaceId:'workspace',assignmentGeneration:1,bindingGeneration:1,epoch:1,generatorId:'generator',draftId:''};
  const binding=await resolveBindingStorage(identity,allow);
  const objects=new BoundObjectStore(store,binding,64*1024*1024);
  const baseProof:VerifiedOperationJournal={
    scope:{...identity,pairingInstanceId:'pair',connectorId:'connector',bindingRevision:1,
      nativeIdentityDigest:await digest(JSON.stringify([identity.generatorId,identity.draftId])),
      permissions,expiresAt:Date.now()+60_000,tabId:1,documentId:'document'},
    operationId:crypto.randomUUID(),grantId:'grant',phase:'RUNNING',mayProgress:true,tool,
    deadlineMs:Date.now()+60_000,terminalDigest:null,
    writePublication:{argsDigest:await digest(canonicalOperationValue(args)),
      segment:tool==='page_eval'?{sequence:0,kind:'preview-effect',digest:'a'.repeat(64)}:null},
  };
  return {store,binding,objects,broker:new RestrictedPrivateWrite(store),baseProof};
}

test('RestrictedPrivateWrite fences page_eval resultPath, detects stale local root, and cleans up abort',async()=>{
  const args={js:'return "data:text/plain;base64,YWJj";',resultPath:'scratch/eval.txt'};
  const {broker,objects,baseProof}=await writeFixture('page_eval',['PREVIEW_EXECUTE','WRITE_SOURCE'],args);
  await assert.rejects(broker.run({...baseProof,scope:{...baseProof.scope,permissions:[...baseProof.scope.permissions,'READ_SOURCE']}},
    {action:'preflight',tool:'page_eval',args},allow),{code:'SCOPE_DENIED'});
  await assert.rejects(broker.run(baseProof,{action:'preflight',tool:'page_eval',args:{...args,resultPath:'scratch/other.txt'}},allow),{code:'SCOPE_DENIED'});
  const {token}=await broker.run(baseProof,{action:'preflight',tool:'page_eval',args},allow) as {token:string};
  const bytes=new TextEncoder().encode('abc');
  const sha256=await digest(bytes);
  const pubProof:VerifiedOperationJournal={...baseProof,writePublication:{argsDigest:baseProof.writePublication!.argsDigest,
    segment:{sequence:1,kind:'source-publication',digest:await digest(JSON.stringify(['page_eval',null,token,[['scratch/eval.txt',sha256]]]))}}};
  assert.deepEqual(await broker.run(pubProof,{action:'begin',token,files:[{path:'scratch/eval.txt',length:3,sha256}]},allow),{staged:true});
  await broker.run(pubProof,{action:'chunk',token,index:0,offset:0,data:bytesToBase64(bytes)},allow);
  const prior=await objects.localView();
  await publishBoundPrivateFiles(objects,[{path:'scratch/race.txt',bytes}],prior.revision.value,undefined,'SOURCE');
  await assert.rejects(broker.run(pubProof,{action:'publish',token},allow),{code:'STALE_REVISION'});
  assert.equal((await objects.localView()).files.some(f=>f.path==='scratch/eval.txt'),false);
});

test('RestrictedPrivateWrite checks fetch_url scratch preconditions and fetch_generator import Holds without READ_SOURCE',async()=>{
  const store=new MemoryStore();
  const existingBytes=new TextEncoder().encode('existing');
  const init={installationId:'installation',workspaceId:'workspace',assignmentGeneration:1,bindingGeneration:1,epoch:1,generatorId:'generator',draftId:''};
  const scope=await resolveBindingStorage(init,allow);
  const objects=new BoundObjectStore(store,scope,64*1024*1024);
  const emptyView=await objects.localView();
  await publishBoundPrivateFiles(objects,[{path:'scratch/present.txt',bytes:existingBytes}],emptyView.revision.value,undefined,'SOURCE');

  const fetchArgs={requests:[{url:'https://cdn.perchance.org/file',path:'scratch/present.txt',ifAbsent:true}],timeoutMs:5000};
  const f1=await writeFixture('fetch_url',['FETCH_PUBLIC','WRITE_SOURCE'],fetchArgs,store);
  await assert.rejects(f1.broker.run(f1.baseProof,{action:'preflight',tool:'fetch_url',args:fetchArgs},allow),{code:'STALE_REVISION'});

  const validFetchArgs={requests:[{url:'https://cdn.perchance.org/file',path:'scratch/present.txt',ifSha256:await digest(existingBytes)}],timeoutMs:5000};
  const f2=await writeFixture('fetch_url',['FETCH_PUBLIC','WRITE_SOURCE'],validFetchArgs,store);
  const {token}=await f2.broker.run(f2.baseProof,{action:'preflight',tool:'fetch_url',args:validFetchArgs},allow) as {token:string};
  const nextBytes=new TextEncoder().encode('updated'),nextSha=await digest(nextBytes);
  const f2Pub:VerifiedOperationJournal={...f2.baseProof,writePublication:{argsDigest:f2.baseProof.writePublication!.argsDigest,
    segment:{sequence:2,kind:'source-publication',digest:await digest(JSON.stringify(['fetch_url',null,token,[['scratch/present.txt',nextSha]]]))}}};
  await f2.broker.run(f2Pub,{action:'begin',token,files:[{path:'scratch/present.txt',length:nextBytes.length,sha256:nextSha}]},allow);
  await f2.broker.run(f2Pub,{action:'chunk',token,index:0,offset:0,data:bytesToBase64(nextBytes)},allow);
  const result=await f2.broker.run(f2Pub,{action:'publish',token},allow) as {revision:string};
  assert.match(result.revision,/^\d+:[a-f0-9]{64}$/);
  assert.deepEqual(await (await objects.localView()).read('scratch/present.txt'),nextBytes);

  // Import hold blocks conflicting fetch_generator preflight cleanly before public fetch.
  const holdId=crypto.randomUUID();
  await store.set(`${scope.epochPrefix}:journal:${holdId}`,{
    id:holdId,state:'UNKNOWN',kind:'IMPORT',paths:['imports/demo/main.pjs'],baseRevision:'0:'+'a'.repeat(64),createdAt:Date.now(),
  });
  const importArgs={generators:[{slug:'demo'}],timeoutMs:5000};
  const f3=await writeFixture('fetch_generator',['FETCH_PUBLIC','WRITE_SOURCE'],importArgs,store);
  await assert.rejects(f3.broker.run(f3.baseProof,{action:'preflight',tool:'fetch_generator',args:importArgs},allow),
    (e:unknown)=>e instanceof BrowserError&&e.code==='NATIVE_CONFLICT');
});

test('RestrictedPrivateWrite validates local bytes before a publication window and cannot replace that window',async()=>{
  const args={requests:[{method:'POST',url:'https://cdn.perchance.org/file',path:'scratch/posted.txt',body:'fixture',ifAbsent:true}]};
  const {broker,objects,baseProof}=await writeFixture('fetch_url',['FETCH_PUBLIC','FETCH_POST','WRITE_SOURCE'],args);
  baseProof.writePublication!.resultPublication=true;
  const {token}=await broker.run(baseProof,{action:'preflight',tool:'fetch_url',args},allow) as {token:string};
  const bytes=new TextEncoder().encode('abc');
  const sha256=await digest(bytes);
  const begin={action:'begin',token,files:[{path:'scratch/posted.txt',length:bytes.length,sha256}]};
  const chunk={action:'chunk',token,index:0,offset:0,data:bytesToBase64(bytes)};
  const validate={action:'validate_local_stage',token};
  const publish={action:'publish',token};
  await assert.rejects(broker.run(baseProof,{action:'abort',token:'aaaaaaaa-aaaa-1aaa-8aaa-aaaaaaaaaaaa'},allow),{code:'INVALID_INPUT'});
  const fetchSegment={sequence:1,kind:'public-post' as const,digest:await digest(JSON.stringify(args.requests))};
  const proofFor=(segment:NonNullable<NonNullable<VerifiedOperationJournal['writePublication']>['segment']>,
    window?:{issuedAt:number;expiresAt:number},seal?:StagedPublicationSeal):VerifiedOperationJournal=>({...baseProof,writePublication:{
    ...baseProof.writePublication!,segment,...(window?{window}:{}),...(seal?{seal}:{}),
  }});
  const network=proofFor(fetchSegment);
  const publication={sequence:2,kind:'source-publication' as const,
    digest:await digest(JSON.stringify(['fetch_url',null,token,[['scratch/posted.txt',sha256]]]))};
  const planDigest='v2:'+'f'.repeat(64);
  const payload=['result-publication-v1',planDigest,encodeTarget(baseProof.scope),baseProof.operationId,
    2,publication.digest,0,[['scratch/posted.txt',sha256]],null];
  const seal={actionIndex:0,planDigest,stageSeal:'v2:'+await digest(canonicalOperationJson(payload))};
  await assert.rejects(broker.run(proofFor({...fetchSegment,kind:'public-get'}),begin,allow),{code:'SCOPE_DENIED'});
  await assert.rejects(broker.run(proofFor({...fetchSegment,digest:'a'.repeat(64)}),begin,allow),{code:'SCOPE_DENIED'});
  assert.deepEqual(await broker.run(network,begin,allow),{staged:true});
  await assert.rejects(broker.run(network,publish,allow),{code:'SCOPE_DENIED'});
  await assert.rejects(broker.run(network,validate,allow),{code:'INVALID_INPUT'});
  await assert.rejects(broker.run(proofFor({...fetchSegment,sequence:2}),chunk,allow),{code:'SCOPE_DENIED'});
  await broker.run(network,chunk,allow);
  assert.deepEqual(await broker.run(network,validate,allow),{validated:true});
  await assert.rejects(broker.run(network,chunk,allow),{code:'SCOPE_DENIED'});
  await assert.rejects(broker.run(proofFor(publication),publish,allow),{code:'SCOPE_DENIED'});
  const now=Date.now(),current={issuedAt:now,expiresAt:now+5_000};
  await assert.rejects(broker.run(proofFor({...publication,sequence:3},current,seal),publish,allow),{code:'SCOPE_DENIED'});
  await assert.rejects(broker.run(proofFor({...publication,digest:'b'.repeat(64)},current,seal),publish,allow),{code:'SCOPE_DENIED'});
  await assert.rejects(broker.run(proofFor(publication,current),publish,allow),{code:'SCOPE_DENIED'});
  await assert.rejects(broker.run(proofFor(publication,current,{...seal,stageSeal:'v2:'+'1'.repeat(64)}),publish,allow),{code:'SCOPE_DENIED'});
  await assert.rejects(broker.run(proofFor(publication,{issuedAt:now-5_000,expiresAt:now-1},seal),publish,allow),{code:'TIMEOUT'});
  await assert.rejects(broker.run(proofFor(publication,current,seal),publish,allow),{code:'SCOPE_DENIED'});
  assert.deepEqual((await objects.localView()).files,[]);
});

test('REM-R07 restricted import stages only selected source and its matching immutable copy',async()=>{
  const args={generators:[{slug:'public-demo',paths:['main.pjs']}]};
  const {broker,objects,baseProof}=await writeFixture('fetch_generator',['FETCH_PUBLIC','WRITE_SOURCE'],args);
  const {token}=await broker.run(baseProof,{action:'preflight',tool:'fetch_generator',args},allow) as {token:string};
  const proof:VerifiedOperationJournal={...baseProof,writePublication:{...baseProof.writePublication!,
    segment:{sequence:0,kind:'public-get',digest:await digest(JSON.stringify(args.generators))}}};
  const prefix='imports/public-demo/';
  const revision=prefix+'perch-revisions/'+'a'.repeat(64)+'/';
  const source={path:prefix+'main.pjs',length:1,sha256:'b'.repeat(64)};
  const archived={...source,path:revision+'files/main.pjs'};
  const receipt={path:prefix+'perch-receipt.json',length:1,sha256:'c'.repeat(64)};
  const manifest={...receipt,path:revision+'manifest.json'};
  const valid=[source,archived,receipt,manifest];
  const foreign={...source,path:'imports/other/main.pjs'};
  const otherSource={...source,path:prefix+'index.html'};
  const otherArchive={...archived,path:revision+'files/index.html'};
  const conflictingRevision={...archived,path:archived.path.replace('a'.repeat(64),'d'.repeat(64))};
  for(const files of [[...valid,foreign],[...valid,otherSource,otherArchive],[source,archived,manifest],
    [source,conflictingRevision,receipt,manifest],[source,{...archived,sha256:'d'.repeat(64)},receipt,manifest],
    [source,archived,receipt,{...manifest,sha256:'d'.repeat(64)}],
    [otherSource,otherArchive,receipt,manifest]]){
    await assert.rejects(broker.run(proof,{action:'begin',token,files},allow),{code:'SCOPE_DENIED'});
  }
  assert.deepEqual(await broker.run(proof,{action:'begin',token,files:valid},allow),{staged:true});
  assert.deepEqual((await objects.localView()).files,[]);
  await broker.run(proof,{action:'abort',token},allow);
});
