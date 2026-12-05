import {test} from "node:test";
import assert from "node:assert/strict";
import {MemoryStore} from "../../apps/extension/src/storage.js";
import {BackgroundStateClient,installExtensionStateBroker,
 type ExtensionRuntime,type ExtensionSender} from "../../apps/extension/src/state-broker.js";
import {BrowserError,digest,utf8,type KeyValueStore} from "../../apps/extension/src/native-types.js";
import {canonicalOperationValue} from "../../apps/extension/src/operation-journal-access.js";
import type {VerifiedStorageScope} from "../../apps/extension/src/storage-scope.js";
import {BoundObjectStore} from '../../apps/extension/src/binding-storage.js';
import {LocalAuthorityGeneration,type TransactionFence} from '../../apps/extension/src/local-authority.js';
import type {RootPublicationClaim} from '../../packages/contracts/src/operations-v2.js';
import {encodeTarget} from '../../packages/contracts/src/target.js';
import type {Transfer} from '../../apps/extension/src/transfer-state.js';
const installation="aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const sender:ExtensionSender={
 id:"perch-mcp@neb963.local",frameId:0,
 documentId:"dddddddd-dddd-dddd-dddd-dddddddddddd",
 url:"https://perchance.org/gen#edit",tab:{id:42,url:"https://perchance.org/gen#edit"},
 origin:"https://perchance.org",documentLifecycle:"active",
};
const scope:VerifiedStorageScope={pairingInstanceId:'fixture-pairing',
 installationId:installation,workspaceId:"wsA",connectorId:"connectorA",
 assignmentGeneration:2,bindingGeneration:3,bindingRevision:4,epoch:7,
 nativeIdentityDigest:"b".repeat(64),permissions:["READ_SOURCE","WRITE_SOURCE"],
 expiresAt:Date.now()+60000,tabId:42,documentId:sender.documentId!,
};
const key=(ws="wsA",epoch=7)=>"perch:binding-v2:"+installation+":"+ws+
 ":2:3:"+scope.nativeIdentityDigest+":epoch:"+epoch+":root:local";
function harness(store:MemoryStore,afterScope?:()=>Promise<void>) {
 let current:VerifiedStorageScope|null=scope,documentCurrent=true;
 const listeners:Array<(m:unknown,s:ExtensionSender)=>Promise<unknown>|undefined>=[];
 const runtime:ExtensionRuntime={id:sender.id!,
   onMessage:{addListener:f=>listeners.push(f)},
   sendMessage:async m=>{
     for(const f of listeners){const p=f(m,sender);if(p!==undefined)return p;}
     throw new Error("No handler");
   },
 };
 installExtensionStateBroker(runtime,store,async()=>documentCurrent,
   async()=>{const snapshot=current;await afterScope?.();return snapshot;});
 return {runtime,client:new BackgroundStateClient(runtime),revoke:()=>{current=null;},
   rotate:()=>{current={...scope,bindingGeneration:4};},
   navigate:()=>{documentCurrent=false;}};
}

test('REM-R08 the ordinary root broker retains the original publication fence while storage is queued',async t=>{
  let wall=Date.now(),elapsed=100;
  t.mock.method(Date,'now',()=>wall);
  t.mock.method(performance,'now',()=>elapsed);
  const store=new MemoryStore({atomicBindingRoots:true});
  await store.set('perch:installation-id',installation);
  const epochPrefix=key().slice(0,-':root:local'.length),bindingPrefix=epochPrefix.split(':epoch:')[0]!;
  const objects=new BoundObjectStore(store,{epochPrefix,bindingPrefix,epoch:scope.epoch,readOnly:false,assertCurrent:()=>undefined},64*1024*1024);
  const payload=(content:string,generation:number)=>utf8.encode(JSON.stringify({version:1,files:{'scratch/a':content},lastHash:'',generation}));
  await objects.put('local',payload('b2xk',1));
  const before=await store.get(key());
  const operationId=crypto.randomUUID();
  await assert.rejects(objects.put('local',payload('bmV3',2),()=>undefined,()=>{
    throw new BrowserError('TIMEOUT','Fixture retains the original staged root.');
  },operationId),{code:'TIMEOUT'});
  const candidates=(await store.list()).filter(candidate=>candidate.startsWith(epochPrefix+':stage:'));
  const stage=(await Promise.all(candidates.map(async path=>({path,value:await store.get<{operationId?:string}>(path)}))))
    .find(row=>row.value?.operationId===operationId)!;
  assert.ok(stage);
  const stageId=stage.path.slice(stage.path.lastIndexOf(':')+1),stageDigest=await digest(JSON.stringify(stage.value));
  const claim:RootPublicationClaim={operationId,segment:{sequence:2,kind:'source-publication',digest:'a'.repeat(64)},
    window:{issuedAt:wall,expiresAt:wall+5000}};
  let observedAt=wall+1000,queued=0;
  const atomic=store.publishBindingRoot!;
  Object.assign(store,{publishBindingRoot:async(...args:Parameters<NonNullable<KeyValueStore['publishBindingRoot']>>)=>{
    queued++;
    await Promise.resolve();
    wall-=3000;
    elapsed+=4100;
    return atomic(...args);
  }});
  const exactScope={...scope,rootPublicationFenceVersion:1 as const,expiresAt:wall+60_000};
  const listeners:Array<(m:unknown,s:ExtensionSender)=>Promise<unknown>|undefined>=[];
  const runtime:ExtensionRuntime={id:sender.id!,onMessage:{addListener:handler=>listeners.push(handler)},
    sendMessage:async message=>listeners[0]!(message,sender)};
  installExtensionStateBroker(runtime,store,async()=>true,async()=>exactScope,async()=>null,async (_sender,id)=>({
    scope:exactScope,operationId:id,grantId:'grant',phase:'RUNNING',mayProgress:true,tool:'write',
    deadlineMs:claim.window.expiresAt+20_000,terminalDigest:null,rootPublication:claim,rootPublicationObservedAt:observedAt,
  }));
  const send=(supplied?:RootPublicationClaim)=>runtime.sendMessage({type:'PERCH_EXTENSION_STORE_V1',op:'publish_root',
    key:epochPrefix,requestId:crypto.randomUUID(),value:{name:'local',stageId,digest:stageDigest,...(supplied?{claim:supplied}:{})}}) as Promise<{ok:boolean;code?:string}>;
  assert.equal((await send()).code,'SCOPE_DENIED');
  assert.equal((await send({...claim,operationId:crypto.randomUUID()})).code,'SCOPE_DENIED');
  assert.equal((await send({...claim,window:{issuedAt:claim.window.issuedAt+1,expiresAt:claim.window.expiresAt+1}})).code,'SCOPE_DENIED');
  assert.equal(queued,0);
  assert.equal((await send(claim)).code,'TIMEOUT');
  assert.equal(queued,1);
  observedAt=claim.window.expiresAt+1;
  assert.equal((await send(claim)).code,'TIMEOUT');
  assert.equal(queued,1);
  assert.deepEqual(await store.get(key()),before);
  assert.deepEqual(await store.get(stage.path),stage.value);
});

test('REM-R30 the root broker atomically binds scratch publication to the original live transfer',async t=>{
  let wall=Date.now(),elapsed=0;
  t.mock.method(Date,'now',()=>wall);
  t.mock.method(performance,'now',()=>elapsed);
  const store=new MemoryStore({atomicBindingRoots:true});
  await store.set('perch:installation-id',installation);
  const epochPrefix=key().slice(0,-':root:local'.length),bindingPrefix=epochPrefix.split(':epoch:')[0]!;
  const objects=new BoundObjectStore(store,{epochPrefix,bindingPrefix,epoch:scope.epoch,readOnly:false,assertCurrent:()=>undefined},64*1024*1024);
  const payload=(content:string,generation:number)=>utf8.encode(JSON.stringify({version:1,files:{'scratch/a':content},lastHash:'',generation}));
  await objects.put('local',payload('b2xk',1));
  const before=await store.get(key());
  const operationId=crypto.randomUUID(),transferId=crypto.randomUUID(),grantId=crypto.randomUUID();
  await assert.rejects(objects.put('local',payload('bmV3',2),undefined,()=>{
    throw new BrowserError('TIMEOUT','Fixture retains the original staged root.');
  },operationId),{code:'TIMEOUT'});
  const stageKey=(await store.list()).find(candidate=>candidate.startsWith(epochPrefix+':stage:'))!;
  const rootStage=await store.get<{operationId:string}>(stageKey);
  assert.equal(rootStage?.operationId,operationId);
  const stageId=stageKey.slice(stageKey.lastIndexOf(':')+1),stageDigest=await digest(JSON.stringify(rootStage));
  const operationKey='k2.'+wall+'.'+crypto.randomUUID(),transferKey=epochPrefix+':transfer:'+transferId+':meta';
  const data=utf8.encode('new'),sha256=await digest(data);
  const original:Transfer={version:2,transitionId:crypto.randomUUID(),target:encodeTarget(scope),grantId,path:'scratch/a',
    encoding:'utf8',totalBytes:data.length,sha256,expiresAt:wall+10,cursor:data.length,state:'DISPATCHED',
    chunks:[{offset:0,bytes:data.length,sha256}],commit:{operationId,operationKey}};
  await store.set(transferKey,original);
  await store.set(transferKey.replace(/:meta$/,':chunk:0'),'bmV3');
  const claim:RootPublicationClaim={operationId,segment:{sequence:2,kind:'source-publication',digest:'a'.repeat(64)},
    window:{issuedAt:wall,expiresAt:wall+5_000}};
  const generation={installation:new LocalAuthorityGeneration(),session:new LocalAuthorityGeneration()};
  const exactScope={...scope,rootPublicationFenceVersion:1 as const,expiresAt:wall+60_000};
  const listeners:Array<(m:unknown,s:ExtensionSender)=>Promise<unknown>|undefined>=[];
  const runtime:ExtensionRuntime={id:sender.id!,onMessage:{addListener:handler=>listeners.push(handler)},
    sendMessage:async message=>listeners[0]!(message,sender)};
  let explicitId:string|undefined=transferId;
  const argsDigest=await digest(canonicalOperationValue({mode:'commit',transferId}));
  installExtensionStateBroker(runtime,store,async()=>true,async()=>exactScope,async()=>null,async (_sender,id)=>({
    scope:exactScope,operationId:id,grantId,phase:'RUNNING',mayProgress:true,tool:'write',
    deadlineMs:claim.window.expiresAt+20_000,terminalDigest:null,rootPublication:claim,rootPublicationObservedAt:claim.window.issuedAt,
    staging:{argsDigest,operationKey,recoveryOnly:false,...(explicitId?{commitTransferId:explicitId}:{})},
  }),()=>generation);
  const atomic=store.publishBindingRoot!;
  let fault:'clock'|'replace'|undefined='clock';
  const replacement={...original,transitionId:crypto.randomUUID()};
  Object.assign(store,{publishBindingRoot:async(...args:Parameters<NonNullable<KeyValueStore['publishBindingRoot']>>)=>{
    assert.deepEqual(args[7],{id:transferId,stage:original});
    await Promise.resolve();
    if(fault==='clock'){wall-=3_000;elapsed+=10;}
    if(fault==='replace')await store.set(transferKey,replacement);
    return atomic(...args);
  }});
  const send=(suppliedId?:string)=>runtime.sendMessage({type:'PERCH_EXTENSION_STORE_V1',op:'publish_root',
    key:epochPrefix,requestId:crypto.randomUUID(),value:{name:'local',stageId,digest:stageDigest,claim,...(suppliedId?{transferId:suppliedId}:{})}}) as
    Promise<{ok:boolean;code?:string}>;
  assert.equal((await send(crypto.randomUUID())).code,'SCOPE_DENIED');
  assert.equal((await send()).code,'RESULT_EXPIRED');
  assert.deepEqual(await store.get(key()),before);
  assert.deepEqual(await store.get(stageKey),rootStage);
  assert.deepEqual(await store.get(transferKey),original);
  assert.equal(await store.get(transferKey.replace(/:meta$/,':chunk:0')),'bmV3');
  wall=claim.window.issuedAt;
  fault='replace';
  explicitId=undefined; // Historical Gateway proves commit mode by its existing argument digest.
  assert.equal((await send(transferId)).code,'STALE_REVISION');
  assert.deepEqual(await store.get(key()),before);
  assert.deepEqual(await store.get(transferKey),replacement);
  await store.set(transferKey,original);
  fault=undefined;
  assert.equal((await send(transferId)).ok,true);
  assert.deepEqual(await (await objects.localView()).read('scratch/a'),data);
});

test('REM-R31 the range broker verifies exactly two fresh proofs and discloses no bytes after revocation',async()=>{
  class RangeStore extends MemoryStore {
    chunks:string[]=[];
    override async get<T>(key:string):Promise<T|undefined>{
      if(key.includes(':chunk:'))this.chunks.push(key);
      return super.get<T>(key);
    }
  }
  const store=new RangeStore();
  await store.set('perch:installation-id',installation);
  const epochPrefix=key().slice(0,-':root:local'.length),bindingPrefix=epochPrefix.split(':epoch:')[0]!;
  const objects=new BoundObjectStore(store,{epochPrefix,bindingPrefix,epoch:scope.epoch,readOnly:false,assertCurrent:()=>undefined},64*1024*1024);
  await objects.put('local',utf8.encode(JSON.stringify({version:1,files:{'scratch/target':'AAEC','scratch/unrelated':'Mw=='},generation:1})));
  const {manifestDigest,revision}=await objects.localView();
  assert.ok(manifestDigest);
  let proofs=0,revokeAt=0;
  const operationId=crypto.randomUUID(),grantId=crypto.randomUUID(),deadlineMs=Date.now()+60_000;
  const listeners:Array<(m:unknown,s:ExtensionSender)=>Promise<unknown>|undefined>=[];
  const runtime:ExtensionRuntime={id:sender.id!,onMessage:{addListener:handler=>listeners.push(handler)},
    sendMessage:async message=>listeners[0]!(message,sender)};
  installExtensionStateBroker(runtime,store,async()=>true,async()=>{
    throw new Error('Range reads must use original Operation authority.');
  },async()=>null,async(_sender,requested)=>requested!==operationId||++proofs===revokeAt?null:{
    operationId,grantId,deadlineMs,scope:{...scope,expiresAt:Date.now()+5_000},tool:'read',phase:'RUNNING',
    mayProgress:true,terminalDigest:null,
  });
  const send=(value:Record<string,unknown>,prefix=epochPrefix)=>runtime.sendMessage({type:'PERCH_EXTENSION_STORE_V1',op:'read_range',
    key:prefix,requestId:crypto.randomUUID(),value}) as Promise<{ok:boolean;code?:string;value?:unknown}>;
  const request={operationId,path:'scratch/target',offset:1,length:2,manifestDigest};
  const hash=await digest(Uint8Array.of(0,1,2));
  const chunk=epochPrefix+':chunk:'+hash+':3';
  store.chunks=[];
  assert.deepEqual((await send(request)).value,{data:'AQI=',sha256:hash,totalBytes:3});
  assert.equal(proofs,2);
  assert.deepEqual(store.chunks,[chunk]);

  store.chunks=[];proofs=0;revokeAt=2;
  const late=await send(request);
  assert.equal(late.code,'SCOPE_DENIED');
  assert.equal(late.value,undefined);
  assert.equal(proofs,2);
  assert.deepEqual(store.chunks,[chunk]);

  store.chunks=[];proofs=0;revokeAt=1;
  assert.equal((await send(request)).code,'SCOPE_DENIED');
  assert.deepEqual(store.chunks,[]);
  revokeAt=0;
  assert.equal((await send({...request,operationId:crypto.randomUUID()})).code,'SCOPE_DENIED');
  assert.equal((await send(request,epochPrefix.replace(':wsA:',':wsB:'))).code,'STALE_EPOCH');
  assert.equal((await send({...request,path:'main.pjs'})).code,'INVALID_INPUT');
  assert.equal((await send({...request,manifestDigest:'v1:'+'0'.repeat(64)})).code,'STALE_REVISION');
  assert.deepEqual(store.chunks,[]);

  const {manifestDigest:_,...unpinned}=request;
  const direct={...unpinned,direct:true,expectedLocalRevision:revision.value};
  proofs=0;
  assert.deepEqual((await send(direct)).value,{manifestDigest,revision,file:{data:'AQI=',sha256:hash,totalBytes:3}});
  assert.equal(proofs,2);
  assert.deepEqual(store.chunks,[chunk]);
  store.chunks=[];proofs=0;
  const absent=await send({...direct,path:'scratch/missing'});
  assert.deepEqual(absent.value,{manifestDigest,revision,file:{error:{code:'FILE_NOT_FOUND',message:'Binding-local file does not exist.'}}});
  assert.equal(proofs,2);
  assert.deepEqual(store.chunks,[]);
  assert.equal((await send({...direct,expectedLocalRevision:'1:'+'0'.repeat(64)})).code,'STALE_REVISION');
  proofs=0;revokeAt=2;
  const revoked=await send(direct);
  assert.equal(revoked.code,'SCOPE_DENIED');
  assert.equal(revoked.value,undefined);
  assert.equal(proofs,2);
  const original=await store.get<{manifestDigest:string}>(key());
  assert.ok(original);
  const {manifestDigest:__,...legacy}=original;
  await store.set(key(),legacy);
  proofs=0;revokeAt=0;store.chunks=[];
  assert.equal((await send(direct)).value,null);
  assert.equal(proofs,2);
  assert.deepEqual(store.chunks,[]);
  assert.deepEqual(await store.get(key()),legacy);
});

test('REM-R31 manifest snapshots bound metadata and require the current original Operation twice',async()=>{
  class ObservedStore extends MemoryStore {
    reads:string[]=[];
    override async get<T>(key:string):Promise<T|undefined>{
      this.reads.push(key);
      return super.get<T>(key);
    }
  }
  const store=new ObservedStore();
  await store.set('perch:installation-id',installation);
  const epochPrefix=key().slice(0,-':root:local'.length),bindingPrefix=epochPrefix.split(':epoch:')[0]!;
  const objects=new BoundObjectStore(store,{epochPrefix,bindingPrefix,epoch:scope.epoch,readOnly:false,assertCurrent:()=>undefined},64*1024*1024);
  const operationId=crypto.randomUUID(),grantId=crypto.randomUUID(),deadlineMs=Date.now()+60_000;
  const listeners:Array<(m:unknown,s:ExtensionSender)=>Promise<unknown>|undefined>=[];
  const runtime:ExtensionRuntime={id:sender.id!,onMessage:{addListener:handler=>listeners.push(handler)},
    sendMessage:async message=>listeners[0]!(message,sender)};
  let proofs=0,revokeAt=0,tool='list_files';
  let duringPostflight:undefined|(()=>Promise<void>);
  installExtensionStateBroker(runtime,store,async()=>true,async()=>{throw new Error('Expected the original Operation proof.');},
    async()=>null,async(_sender,requested)=>{
      if(requested!==operationId||++proofs===revokeAt)return null;
      if(proofs===2)await duringPostflight?.();
      return {operationId,grantId,deadlineMs,scope:{...scope,expiresAt:Date.now()+10_000},tool,phase:'RUNNING',
        mayProgress:true,terminalDigest:null};
    });
  const query={directories:['scratch'],recursive:true,filter:'scratch/*.bin',limit:2};
  const request={operationId,query,after:''};
  const send=(value:Record<string,unknown>=request,prefix=epochPrefix)=>runtime.sendMessage({type:'PERCH_EXTENSION_STORE_V1',op:'snapshot_manifest',
    key:prefix,requestId:crypto.randomUUID(),value}) as Promise<{ok:boolean;code?:string;value?:unknown}>;
  const path=(index:number)=>`scratch/file-${String(index).padStart(4,'0')}-${'a'.repeat(420)}.bin`;
  const hash=await digest(Uint8Array.of(42));
  const row=(index:number)=>({path:path(index),sha256:hash,bytes:1});
  for(const size of [0,1,100,1000]){
    const files=Object.fromEntries(Array.from({length:size},(_,i)=>[path(i),'Kg==']));
    await objects.put('local',utf8.encode(JSON.stringify({version:1,files,generation:1})));
    const actual=await objects.localView();
    if(size===1000)assert.ok(utf8.encode(JSON.stringify(await store.get(key()))).length>384*1024);
    store.reads=[];proofs=0;
    const response=await send();
    assert.deepEqual(response.value,{manifestDigest:actual.manifestDigest,revision:actual.revision,afterExists:true,
      files:Array.from({length:Math.min(size,3)},(_,i)=>row(i))});
    assert.equal(proofs,2);
    assert.deepEqual(store.reads.filter(value=>value.startsWith(bindingPrefix)),[key(),key()]);
    assert.ok(utf8.encode(JSON.stringify(response.value)).length<2000);
  }
  proofs=0;
  assert.deepEqual((await send({...request,after:path(7)})).value,{manifestDigest:(await objects.localView()).manifestDigest,
    revision:(await objects.localView()).revision,afterExists:true,files:[row(8),row(9),row(10)]});
  for(revokeAt of [1,2]){
    store.reads=[];proofs=0;
    const denied=await send();
    assert.equal(denied.code,'SCOPE_DENIED');
    assert.equal(denied.value,undefined);
    assert.equal(proofs,revokeAt);
    assert.equal(store.reads.filter(value=>value===key()).length,revokeAt-1);
  }
  revokeAt=0;proofs=0;tool='read';
  assert.equal((await send()).code,'SCOPE_DENIED');
  tool='list_files';
  assert.equal((await send(request,epochPrefix.replace(':wsA:',':wsB:'))).code,'STALE_EPOCH');
  assert.equal((await send({...request,query:{...query,limit:101}})).code,'INVALID_INPUT');
  const valid=await store.get<{manifestDigest:string;fields:Record<string,unknown>}>(key());
  assert.ok(valid);
  proofs=0;
  duringPostflight=()=>store.set(key(),{...valid,manifestDigest:'v1:'+'0'.repeat(64)});
  assert.equal((await send()).code,'STALE_REVISION');
  await store.set(key(),valid);
  proofs=0;
  // An old writer or damaged store can leave the original digest on changed metadata.
  duringPostflight=()=>store.set(key(),{...valid,fields:{...valid.fields,generation:2}});
  const changed=await send();
  assert.equal(changed.code,'STALE_REVISION');
  assert.equal(changed.value,undefined);
  assert.equal(proofs,2);
  duringPostflight=undefined;
  await store.set(key(),{...valid,fields:{...valid.fields,generation:2}});
  assert.equal((await send()).code,'STORAGE_CORRUPT');
  const {manifestDigest:_,...legacy}=valid;
  await store.set(key(),legacy);
  proofs=0;
  assert.equal((await send()).value,null);
  assert.equal(proofs,2);
  assert.deepEqual(await store.get(key()),legacy);
});

test('REM-R31 large root metadata pages pin exact pointer and authority without reading source chunks',async()=>{
  class ObservedStore extends MemoryStore{
    reads:string[]=[];
    override async get<T>(key:string):Promise<T|undefined>{this.reads.push(key);return super.get<T>(key);}
  }
  const store=new ObservedStore();
  await store.set('perch:installation-id',installation);
  const epochPrefix=key().slice(0,-':root:local'.length),bindingPrefix=epochPrefix.split(':epoch:')[0]!;
  const objects=new BoundObjectStore(store,{epochPrefix,bindingPrefix,epoch:scope.epoch,readOnly:false,assertCurrent:()=>undefined},64*1024*1024);
  const files=Object.fromEntries(Array.from({length:1000},(_,i)=>[`scratch/file-${String(i).padStart(4,'0')}-${'a'.repeat(420)}.bin`,'Kg==']));
  await objects.put('local',utf8.encode(JSON.stringify({version:1,files,generation:1})));
  const retained=await store.get<{manifestDigest:string;fields:Record<string,unknown>}>(key());
  assert.ok(retained);
  const retainedBytes=utf8.encode(JSON.stringify(retained)).length;
  assert.ok(retainedBytes>384*1024);
  const listeners:Array<(m:unknown,s:ExtensionSender)=>Promise<unknown>|undefined>=[];
  let proofs=0,current:VerifiedStorageScope|null={...scope,expiresAt:Date.now()+60_000};
  let postflightChange:(()=>Promise<void>)|undefined;
  const replies:unknown[]=[];
  const runtime:ExtensionRuntime={id:sender.id!,onMessage:{addListener:handler=>listeners.push(handler)},
    sendMessage:async message=>{
      const reply=await listeners[0]!(message,sender);
      if((message as {op?:string}).op==='read_root_page')replies.push(reply);
      return reply;
    }};
  installExtensionStateBroker(runtime,store,async()=>true,async()=>{
    proofs++;
    if(proofs===2)await postflightChange?.();
    return current;
  });
  const client=new BackgroundStateClient(runtime);
  await assert.rejects(client.get(key()),{code:'LIMIT_EXCEEDED'});
  proofs=0;store.reads=[];replies.length=0;
  assert.deepEqual(await client.readBindingRoot(key()),retained);
  const pages=Math.ceil(retainedBytes/(192*1024));
  assert.equal(replies.length,pages);
  assert.equal(proofs,2*pages);
  assert.equal(store.reads.filter(value=>value.startsWith(bindingPrefix)).length,2*pages);
  assert.ok(store.reads.every(value=>!value.includes(':chunk:')));
  assert.ok(replies.every(value=>utf8.encode(JSON.stringify(value)).length<=384*1024));
  const send=(value:unknown,rootKey=key())=>runtime.sendMessage({type:'PERCH_EXTENSION_STORE_V1',op:'read_root_page',
    key:rootKey,requestId:crypto.randomUUID(),value}) as Promise<{ok:boolean;code?:string;value?:{rootDigest:string;scopeDigest:string}}>;
  const first=await send({offset:0});
  assert.equal(first.ok,true);
  assert.ok(first.value);
  const continuation={offset:192*1024,rootDigest:first.value.rootDigest,scopeDigest:first.value.scopeDigest};
  assert.equal((await send({offset:1})).code,'INVALID_INPUT');
  assert.equal((await send({offset:0},key('wsB'))).code,'SCOPE_DENIED');
  assert.equal((await send({offset:0},epochPrefix+':operation:'+crypto.randomUUID())).code,'INVALID_INPUT');
  current={...scope,connectorId:'anotherConnector',expiresAt:Date.now()+60_000};
  assert.equal((await send(continuation)).code,'STALE_REVISION');
  current={...scope,expiresAt:Date.now()+60_000};
  await store.set(key(),{...retained,fields:{...retained.fields,generation:2}});
  assert.equal((await send(continuation)).code,'STORAGE_CORRUPT');
  await store.set(key(),retained);
  proofs=0;
  postflightChange=async()=>store.set(key(),{...retained,fields:{...retained.fields,generation:2}});
  const raced=await send({offset:0});
  assert.equal(raced.code,'STALE_REVISION');
  assert.equal(raced.value,undefined);
  await store.set(key(),retained);
  proofs=0;
  postflightChange=async()=>{current=null;};
  const revoked=await send({offset:0});
  assert.equal(revoked.code,'SCOPE_DENIED');
  assert.equal(revoked.value,undefined);
  assert.deepEqual(await store.get(key()),retained);
  current={...scope,expiresAt:Date.now()+60_000};
  postflightChange=undefined;
  const {manifestDigest:_,...legacy}=retained;
  await store.set(key(),legacy);
  assert.deepEqual(await client.readBindingRoot(key()),legacy);
  const legacyFirst=await send({offset:0});
  assert.ok(legacyFirst.value);
  const checkpointKey=epochPrefix+':root:checkpoint:11111111-1111-4111-8111-111111111111';
  await store.set(checkpointKey,legacy);
  assert.equal((await send({offset:192*1024,rootDigest:legacyFirst.value.rootDigest,
    scopeDigest:legacyFirst.value.scopeDigest},checkpointKey)).code,'STALE_REVISION');
  await store.delete(key());
  assert.equal(await client.readBindingRoot(key()),undefined);
});

test('REM-R31 publication stages transport only bounded ordered file deltas and preserve exact retained metadata',{timeout:60_000},async()=>{
  const {planBindingStage,stageDeltaPages}=await import('../../apps/extension/src/binding-stage-delta.js');
  const store=new MemoryStore({atomicBindingRoots:true});
  await store.set('perch:installation-id',installation);
  const epochPrefix=key().slice(0,-':root:local'.length),bindingPrefix=epochPrefix.split(':epoch:')[0]!;
  const objectScope={epochPrefix,bindingPrefix,epoch:scope.epoch,readOnly:false,assertCurrent:()=>undefined};
  const direct=new BoundObjectStore(store,objectScope,64*1024*1024);
  const files=Object.fromEntries(Array.from({length:1000},(_,i)=>[`scratch/file-${String(i).padStart(4,'0')}-${'a'.repeat(420)}.bin`,'Kg==']));
  const payload=(generation:number)=>utf8.encode(JSON.stringify({version:1,files,generation}));
  await direct.put('local',payload(1));
  const retained=await store.get(key());
  const adoptableKey=epochPrefix+':adoptable',adoption=await store.get(adoptableKey);
  assert.ok(retained&&utf8.encode(JSON.stringify(retained)).length>384*1024);
  let current:VerifiedStorageScope={...scope,expiresAt:Date.now()+60_000};
  const listeners:Array<(m:unknown,s:ExtensionSender)=>Promise<unknown>|undefined>=[];
  const commands:Array<Record<string,unknown>>=[];
  let sealed:import('../../apps/extension/src/binding-storage.js').StagingRoot|undefined,marked:unknown;
  const runtime:ExtensionRuntime={id:sender.id!,onMessage:{addListener:handler=>listeners.push(handler)},
    sendMessage:async message=>{
      const req=message as {type?:string;requestId?:string;op?:string;value?:Record<string,unknown>};
      if(req.type==='PERCH_EXTENSION_SCOPE_V1')return {ok:true,requestId:req.requestId,epochPrefix,epoch:scope.epoch,leaseToken:crypto.randomUUID()};
      const reply=await listeners[0]!(message,sender);
      if(req.op==='stage_root'){
        const command=req.value!;
        commands.push(structuredClone(command));
        assert.ok(utf8.encode(JSON.stringify(message)).length<=384*1024);
        const stageKey=epochPrefix+':stage:'+command.stageId;
        if(command.action==='seal')sealed=await store.get(stageKey);
        if(command.action==='mark')marked=await store.get(stageKey);
      }
      return reply;
    }};
  installExtensionStateBroker(runtime,store,async()=>true,async()=>current);
  const client=new BackgroundStateClient(runtime);
  await client.bindLease({workspaceId:scope.workspaceId,epoch:scope.epoch,tabInstanceId:crypto.randomUUID(),
    leaseCredential:'fixture',bindingRevision:scope.bindingRevision});
  const objects=new BoundObjectStore(client,objectScope,64*1024*1024);
  files[Object.keys(files)[500]!]='Kw==';
  await objects.put('local',payload(2));
  assert.deepEqual(commands.map(command=>command.action),['begin','append','seal','mark']);
  assert.ok(utf8.encode(JSON.stringify(commands)).length<4096);
  assert.deepEqual((commands[1]!.deltas as Array<Record<string,unknown>>).map(d=>Object.keys(d)[0]),['reuse','file','reuse']);
  assert.ok(sealed);
  const initialStage=sealed;
  assert.equal(await digest(JSON.stringify(initialStage)),commands[0]!.digest);
  assert.equal(await digest(JSON.stringify(marked)),commands[3]!.after);
  assert.deepEqual(initialStage.previous,retained);
  assert.deepEqual(await direct.get('local'),payload(2));
  const updated=await store.get(key());
  const stageId=String(commands[0]!.stageId),stageKey=epochPrefix+':stage:'+stageId;
  assert.equal(await store.get(stageKey),undefined);
  // Recreate the preceding fixture pointer to test stale, incomplete and
  // cross-authority assemblies without modifying the production recovery path.
  await store.set(key(),retained);
  await store.set(adoptableKey,adoption);
  const {begin,deltas}=await planBindingStage(stageId,initialStage);
  const pages=stageDeltaPages(stageId,deltas);
  const send=(value:unknown,key=epochPrefix)=>listeners[0]!(
    {type:'PERCH_EXTENSION_STORE_V1',op:'stage_root',key,requestId:crypto.randomUUID(),value},sender)
      as Promise<{ok:boolean;code?:string}>;
  assert.equal((await send(begin)).ok,true);
  assert.equal((await send({action:'seal',stageId})).code,'STALE_REVISION');
  assert.equal((await send({...pages[0],offset:1})).code,'STALE_REVISION');
  assert.equal((await send(pages[0],epochPrefix.replace(':wsA:',':wsB:'))).code,'STALE_EPOCH');
  current={...current,connectorId:'foreign-connector'};
  assert.equal((await send(pages[0])).code,'STALE_REVISION');
  current={...current,connectorId:scope.connectorId};
  assert.equal((await send(pages[0])).ok,true);
  await store.set(key(),updated);
  assert.equal((await send({action:'seal',stageId})).code,'STALE_REVISION');
  assert.equal(await store.get(stageKey),undefined);
  await store.set(key(),retained);
  assert.equal((await send(begin)).ok,true);
  for(const page of pages)assert.equal((await send(page)).ok,true);
  assert.equal((await send({action:'seal',stageId})).ok,true);
  assert.deepEqual(await store.get(stageKey),initialStage);
  assert.equal((await send({action:'seal',stageId})).code,'STALE_REVISION');
  await store.set(adoptableKey,[...(adoption as string[]),'a'.repeat(64)+':1']);
  assert.equal((await send(commands[3])).code,'STALE_REVISION');
  assert.deepEqual(await store.get(stageKey),initialStage);
  await store.set(adoptableKey,adoption);
  assert.equal((await send(commands[3])).ok,true);
  assert.deepEqual(await store.get(stageKey),marked);
  assert.deepEqual(await store.get(key()),retained,'Staging cannot publish a root.');
});

test("broker denies foreign get/set/delete/list and retains current functionality and old Epoch Holds",async()=>{
 const store=new MemoryStore();
 await store.set("perch:installation-id",installation);
 await store.set(key("wsB"),"foreign");
 await store.set(key("wsA",6),"old-Hold");
 const h=harness(store);
 await h.client.set(key(),"own");
 assert.equal(await h.client.get(key()),"own");
 for(const op of ["get","set","delete"] as const){
   await assert.rejects(op==="get"?()=>h.client.get(key("wsB")):
     op==="set"?()=>h.client.set(key("wsB"),"tamper"):
       ()=>h.client.delete(key("wsB")));
 }
 assert.equal(await store.get(key("wsB")),"foreign");
 assert.ok(!(await h.client.list()).includes(key("wsB")));
 assert.ok((await h.client.list()).includes(key("wsA",6)));
 assert.equal(await h.client.get(key("wsA",6)),"old-Hold");
 await assert.rejects(()=>h.client.delete(key("wsA",6)));
 await h.client.delete(key());
 assert.equal(await h.client.get(key()),undefined);
});
test("revocation and document/Binding changes deny all scoped access and metadata",async()=>{
 const store=new MemoryStore();
 await store.set("perch:installation-id",installation);
 await store.set(key(),"secret");
 const h=harness(store);
 assert.equal(await h.client.get(key()),"secret");
 h.revoke();
 for(const call of [()=>h.client.get(key()),()=>h.client.set(key(),"x"),()=>h.client.delete(key())])
   await assert.rejects(call);
 assert.ok(!(await h.client.list()).includes(key()));
 assert.equal(await store.get(key()),"secret");
 const h2=harness(store);h2.rotate();
 await assert.rejects(()=>h2.client.get(key()));
 const h3=harness(store);h3.navigate();
 await assert.rejects(()=>h3.client.get(key()));
});
test("revocation during delayed read discards secret before content receives it",async()=>{
 const store=new MemoryStore();
 await store.set("perch:installation-id",installation);
 await store.set(key(),"sensitive");
 const original=store.get.bind(store);
 let revoke=()=>{},seen=false;
 store.get=async <T>(k:string):Promise<T|undefined>=>{
   const found=await original<T>(k);
   if(k===key()&&!seen){seen=true;revoke();}
   return found;
 };
 const h=harness(store);revoke=h.revoke;
 await assert.rejects(()=>h.client.get(key()));
 assert.equal(seen,true);
 assert.equal(await original(key()),"sensitive");
});
test("bound mutations reject installation changes during initial proof before writing or deleting",async()=>{
 for(const op of ["set","delete"] as const){
   const store=new MemoryStore();
   await store.set("perch:installation-id",installation);
   await store.set(key(),"original");
   let checks=0;
   const h=harness(store,async()=>{
     if(++checks===1)await store.set("perch:installation-id","cccccccc-cccc-4ccc-8ccc-cccccccccccc");
   });
   await assert.rejects(op==="set"?()=>h.client.set(key(),"unauthorized"):()=>h.client.delete(key()),
     (error:unknown)=>!!error&&typeof error==="object"&&"code" in error&&error.code==="SCOPE_DENIED");
   assert.equal(await store.get(key()),"original",op+" must not affect the old installation");
 }
});
test("revocation following committed local write yields UNKNOWN, not success or replay",async()=>{
 const store=new MemoryStore();
 await store.set("perch:installation-id",installation);
 const original=store.set.bind(store);
 let revoke=()=>{};
 store.set=async <T>(k:string,v:T)=>{
   await original(k,v);
   if(k===key())revoke();
 };
 const h=harness(store);revoke=h.revoke;
 await assert.rejects(()=>h.client.set(key(),"maybe committed"),
   (error:unknown)=>!!error&&typeof error==="object"&&"code" in error&&
     error.code==="STORAGE_EFFECT_UNKNOWN");
 assert.equal(await store.get(key()),"maybe committed");
});

test("large exact Binding key inventories paginate without exposing foreign metadata",async()=>{
 const store=new MemoryStore();
 await store.set("perch:installation-id",installation);
 const prefix=key().slice(0,-"root:local".length);
 const own=Array.from({length:2048},(_,i)=>prefix+"fixture:"+String(i).padStart(4,"0")+":"+"x".repeat(200));
 for(const k of own)await store.set(k,true);
 await store.set(key("wsB"),"foreign");
 const h=harness(store);
 const first=await h.runtime.sendMessage({type:"PERCH_EXTENSION_STORE_V1",requestId:crypto.randomUUID(),op:"list"}) as {ok:boolean;keys:string[];nextCursor:string};
 assert.equal(first.ok,true);
 assert.ok(first.keys.length<own.length);
 assert.match(first.nextCursor,/^[a-f0-9]{64}\.[1-9][0-9]*$/);
 assert.ok(new TextEncoder().encode(JSON.stringify(first)).length<384*1024);
 assert.deepEqual(await h.client.list(),own);
 // A changing key inventory cannot be combined into an apparently valid snapshot.
 await store.set(prefix+"new-record",true);
 const stale=await h.runtime.sendMessage({type:"PERCH_EXTENSION_STORE_V1",requestId:crypto.randomUUID(),op:"list",cursor:first.nextCursor}) as {ok:boolean;code:string};
 assert.equal(stale.ok,false);
 assert.equal(stale.code,"STALE_REVISION");
 const fresh=await h.runtime.sendMessage({type:"PERCH_EXTENSION_STORE_V1",requestId:crypto.randomUUID(),op:"list"}) as {nextCursor:string};
 h.revoke();
 const revoked=await h.runtime.sendMessage({type:"PERCH_EXTENSION_STORE_V1",requestId:crypto.randomUUID(),op:"list",cursor:fresh.nextCursor}) as {ok:boolean;keys?:string[]};
 assert.equal(revoked.ok,false);
 assert.equal(revoked.keys,undefined);
});
test("client rejects changed scope or inventory during multi-page listing without returning partial keys",async()=>{
 const store=new MemoryStore();
 await store.set("perch:installation-id",installation);
 const prefix=key().slice(0,-"root:local".length);
 for(let i=0;i<2048;i++)await store.set(prefix+"fixture:"+String(i).padStart(4,"0")+":"+"x".repeat(200),true);
 const h=harness(store);
 const send=h.runtime.sendMessage.bind(h.runtime);
 let first=true;
 h.runtime.sendMessage=async m=>{
   const result=await send(m);
   if(first&&(m as {op?:string}).op==="list"){
     first=false;
     await store.set(prefix+"added",true);
   }
   return result;
 };
 await assert.rejects(h.client.list(),(error:unknown)=>!!error&&typeof error==="object"&&"code" in error&&error.code==="STALE_REVISION");
});


test("checkpoint retention uses only fresh derived Binding authority and never accepts a caller-selected historical key",async()=>{
 class PruneStore extends MemoryStore{
   calls:Array<[string,number]>=[];
   async pruneBindingCheckpoints(prefix:string,epoch:number){this.calls.push([prefix,epoch]);return 2;}
 }
 const store=new PruneStore();
 await store.set("perch:installation-id",installation);
 const h=harness(store);
 const exact=key().split(":epoch:")[0]!;
 const expected=exact+":epoch:"+scope.epoch;
 const call=(extra:Record<string,unknown>={})=>h.runtime.sendMessage({type:"PERCH_EXTENSION_STORE_V1",requestId:crypto.randomUUID(),op:"prune_checkpoints",key:expected,...extra}) as Promise<{ok:boolean;removed?:number;code?:string}>;
 assert.equal((await call({key:key("wsB",6)})).code,"STALE_EPOCH");
 assert.equal((await call({key:exact+":epoch:6"})).code,"STALE_EPOCH");
 assert.equal((await call({value:{workspaceId:"wsB"}})).code,"INVALID_INPUT");
 assert.equal(store.calls.length,0);
 const result=await call();
 assert.equal(result.ok,true);
 assert.equal(result.removed,2);
 assert.deepEqual(store.calls,[[exact,scope.epoch]]);
 h.rotate();
 assert.equal((await call()).code,"STALE_EPOCH");
 assert.equal(store.calls.length,1);
 h.revoke();
 assert.equal((await call()).code,"SCOPE_UNBOUND");
 assert.equal(store.calls.length,1);
});


test("historical checkpoint pin broker accepts only exact current caller and bounded retained checkpoint selector",async()=>{
 class PinStore extends MemoryStore{
   calls:unknown[][]=[];
   async setBindingCheckpointPin(...args:[string,number,number,string,boolean]){this.calls.push(args);}
 }
 const store=new PinStore();await store.set("perch:installation-id",installation);
 const h=harness(store),prefix=key().split(":epoch:")[0]!,id="11111111-1111-4111-8111-111111111111";
 const call=(value:unknown,expected=prefix+":epoch:"+scope.epoch)=>h.runtime.sendMessage({type:"PERCH_EXTENSION_STORE_V1",requestId:crypto.randomUUID(),op:"pin_checkpoint",key:expected,value}) as Promise<{ok:boolean;code?:string}>;
 const valid={ownerEpoch:6,id,pinned:true};
 assert.equal((await call({...valid,workspaceId:"foreign"})).code,"INVALID_INPUT");
 assert.equal((await call({...valid,ownerEpoch:8})).code,"STALE_EPOCH");
 assert.equal((await call(valid,prefix+":epoch:6")).code,"STALE_EPOCH");
 assert.equal(store.calls.length,0);
 assert.equal((await call(valid)).ok,true);
 assert.deepEqual(store.calls,[[prefix,7,6,id,true]]);
 h.rotate();
 assert.equal((await call(valid)).code,"STALE_EPOCH");
 h.revoke();
 assert.equal((await call(valid)).code,"SCOPE_UNBOUND");
 assert.equal(store.calls.length,1);
});


test("orphan collection broker derives exact current Binding and rejects stale caller or deletion selectors",async()=>{
 class SweepStore extends MemoryStore{
   calls:unknown[][]=[];
   async collectBindingOrphans(...args:[string,number]){this.calls.push(args);return 32;}
 }
 const store=new SweepStore();await store.set("perch:installation-id",installation);
 const h=harness(store),prefix=key().split(":epoch:")[0]!,expected=prefix+":epoch:"+scope.epoch;
 const call=(extra:Record<string,unknown>={})=>h.runtime.sendMessage({type:"PERCH_EXTENSION_STORE_V1",requestId:crypto.randomUUID(),op:"collect_orphans",key:expected,...extra}) as Promise<{ok:boolean;removed?:number;code?:string}>;
 assert.equal((await call({value:[key("wsB",6)]})).code,"INVALID_INPUT");
 assert.equal((await call({key:prefix+":epoch:6"})).code,"STALE_EPOCH");
 assert.equal(store.calls.length,0);
 assert.equal((await call()).removed,32);
 assert.deepEqual(store.calls,[[prefix,7]]);
 h.rotate();assert.equal((await call()).code,"STALE_EPOCH");
 h.revoke();assert.equal((await call()).code,"SCOPE_UNBOUND");
 assert.equal(store.calls.length,1);
});


test("operation retention broker accepts no caller-selected historical or deletion keys",async()=>{
 class RetentionStore extends MemoryStore{
   calls:unknown[][]=[];
   async pruneBindingOperations(...args:[string,number]){this.calls.push(args);return 1;}
 }
 const store=new RetentionStore();await store.set("perch:installation-id",installation);
 const h=harness(store),prefix=key().split(":epoch:")[0]!,expected=prefix+":epoch:"+scope.epoch;
 const call=(extra:Record<string,unknown>={})=>h.runtime.sendMessage({type:"PERCH_EXTENSION_STORE_V1",requestId:crypto.randomUUID(),op:"prune_operations",key:expected,...extra}) as Promise<{ok:boolean;removed?:number;code?:string}>;
 assert.equal((await call({value:[key("wsB",6)]})).code,"INVALID_INPUT");
 assert.equal((await call({key:prefix+":epoch:6"})).code,"STALE_EPOCH");
 assert.equal(store.calls.length,0);
 assert.equal((await call()).removed,1);
 assert.deepEqual(store.calls,[[prefix,7]]);
 h.revoke();assert.equal((await call()).code,"SCOPE_UNBOUND");
 assert.equal(store.calls.length,1);
});


test("restricted operation journal RPC proves only exact current Operation and atomically preserves its terminal evidence",async()=>{
 const store=new MemoryStore();
 await store.set("perch:installation-id",installation);
 const restricted={...scope,permissions:["COMPUTE"]};
 const operationId=crypto.randomUUID(),grantId=crypto.randomUUID(),deadlineMs=Date.now()+60000;
 const journalKey=key().replace(/root:local$/,"operation:"+operationId);
 let proof:import("../../apps/extension/src/storage-scope.js").VerifiedOperationJournal|null={
   scope:restricted,operationId,grantId,phase:"DISPATCHED",mayProgress:true,tool:"execute_js",deadlineMs,terminalDigest:null};
 const listeners:Array<(m:unknown,s:ExtensionSender)=>Promise<unknown>|undefined>=[];
 const runtime:ExtensionRuntime={id:sender.id!,onMessage:{addListener:f=>listeners.push(f)},
   sendMessage:async m=>{for(const f of listeners){const p=f(m,sender);if(p!==undefined)return p;}throw Error("No handler");}};
 installExtensionStateBroker(runtime,store,async()=>true,async()=>restricted,async()=>null,
   async(_sender,id)=>id===operationId?proof:null);
 const client=new BackgroundStateClient(runtime);
 await store.set(key(),"private source");
 await assert.rejects(()=>client.get(key()));
 await assert.rejects(()=>client.getOperationJournal(key()));
 await assert.rejects(()=>client.getOperationJournal(journalKey.replace(":epoch:7:",":epoch:6:")));
 assert.equal(await client.getOperationJournal(journalKey),undefined);
 const row={operationId,epoch:7,tool:"execute_js",deadlineMs,createdAt:Date.now(),digest:"a".repeat(64),
   status:"RUNNING",segments:[],steps:[]};
 await client.setOperationJournal(journalKey,row);
 await assert.rejects(()=>client.setOperationJournal(journalKey,row));
 assert.deepEqual(await client.getOperationJournal(journalKey),row);
 await assert.rejects(()=>client.delete(journalKey));
 await assert.rejects(()=>client.setOperationJournal(journalKey,{...row,tool:"save_generator"}));
 proof={...proof!,phase:"RUNNING"};
 proof={...proof,mayProgress:false};
 await assert.rejects(()=>client.setOperationJournal(journalKey,{...row,segments:[{sequence:0,kind:"read-view",digest:"b".repeat(64)}]}));
 const result={operationId,status:"SUCCEEDED",effectState:"NONE",data:{result:42}};
 const terminal={...row,status:"SUCCEEDED",result,resultExpiresAt:Date.now()+600000};
 await client.setOperationJournal(journalKey,terminal);
 await assert.rejects(()=>client.setOperationJournal(journalKey,row));
 const canonical=JSON.stringify({data:{result:42},effectState:"NONE",operationId,status:"SUCCEEDED"});
 const terminalDigest=await (await import("../../apps/extension/src/native-types.js")).digest(canonical);
 proof={...proof!,phase:"SUCCEEDED",mayProgress:false,terminalDigest};
 await assert.rejects(()=>client.setOperationJournal(journalKey,{...terminal,result:{...result,data:{result:43}},gatewayAcceptedAt:Date.now()}));
 const accepted={...terminal,gatewayAcceptedAt:Date.now()};
 await client.setOperationJournal(journalKey,accepted);
 assert.deepEqual(await store.get(journalKey),accepted);
 proof=null;
 await assert.rejects(()=>client.getOperationJournal(journalKey));
 assert.deepEqual(await store.get(journalKey),accepted);
 assert.equal(await store.get(key()),"private source");
 // A replacement/full source Grant in the same Binding does not inherit
 // an Operation's terminal receipt or the right to mutate its evidence.
 const full=harness(store);
 const priorKey=journalKey.replace(":epoch:7:",":epoch:6:");
 const aliasKey=journalKey.replace(":operation:",":compat:operation:workspaceA:");
 await store.set(priorKey,accepted);await store.set(aliasKey,accepted);
 for(const sealed of [journalKey,priorKey,aliasKey]){
   await assert.rejects(()=>full.client.get(sealed),{code:"SCOPE_DENIED"});
   await assert.rejects(()=>full.client.set(sealed,{status:"SUCCEEDED"}),{code:"SCOPE_DENIED"});
   await assert.rejects(()=>full.client.delete(sealed),{code:"SCOPE_DENIED"});
   assert.ok(!(await full.client.list()).includes(sealed));
   assert.deepEqual(await store.get(sealed),accepted);
 }
 await assert.rejects(()=>full.client.getOperationJournal(journalKey),{code:"SCOPE_DENIED"});
 assert.equal(await full.client.get(key()),"private source");
});

test("privileged Binding capacity check includes sealed operation records without returning their metadata",async()=>{
 const store=new MemoryStore();await store.set("perch:installation-id",installation);
 const prefix=key().slice(0,-":epoch:7:root:local".length);
 const journalKey=prefix+":epoch:6:operation:"+crypto.randomUUID();
 await store.set(journalKey,{result:"s".repeat(4096)});
 const h=harness(store);
 assert.ok(!(await h.client.list()).includes(journalKey));
 await assert.rejects(()=>h.client.checkBindingRoom(prefix,7,0,0,4096),{code:"QUOTA_EXCEEDED"});
 await h.client.checkBindingRoom(prefix,7,0,0,8192);
 await assert.rejects(()=>h.client.checkBindingRoom(prefix,7,0,4096,8192),{code:"QUOTA_EXCEEDED"});
 await assert.rejects(()=>h.client.checkBindingRoom(prefix,6,0,0,8192),{code:"STALE_EPOCH"});
 await assert.rejects(()=>h.client.checkBindingRoom(prefix.replace(":wsA:",":wsB:"),7,0,0,8192),{code:"STALE_EPOCH"});
 for(const value of [{additionalBytes:-1,additionalRecords:0,maxBytes:8192},
   {additionalBytes:0,additionalRecords:4097,maxBytes:8192},
   {additionalBytes:0,additionalRecords:0,maxBytes:64*1024*1024+1},
   {additionalBytes:0,additionalRecords:0,maxBytes:8192,includeRecords:true}]){
   const reply=await h.runtime.sendMessage({type:"PERCH_EXTENSION_STORE_V1",requestId:crypto.randomUUID(),
     op:"check_binding_room",key:prefix+":epoch:7",value}) as {ok:boolean;code?:string};
   assert.equal(reply.ok,false);assert.equal(reply.code,"INVALID_INPUT");
 }
 h.revoke();
 await assert.rejects(()=>h.client.checkBindingRoom(prefix,7,0,0,8192));
 assert.deepEqual(await store.get(journalKey),{result:"s".repeat(4096)});
});

test("restricted journal proof rejects installation changes during fresh authorization before effect or disclosure",async()=>{
 for(const op of ["get","set"] as const){
   const store=new MemoryStore();await store.set("perch:installation-id",installation);
   const restricted={...scope,permissions:["COMPUTE"]};
   const operationId=crypto.randomUUID(),grantId=crypto.randomUUID(),deadlineMs=Date.now()+60000;
   const journalKey=key().replace(/root:local$/,"operation:"+operationId);
   const proof:import("../../apps/extension/src/storage-scope.js").VerifiedOperationJournal={
     scope:restricted,operationId,grantId,phase:"DISPATCHED",mayProgress:true,tool:"execute_js",deadlineMs,terminalDigest:null};
   const row={operationId,epoch:7,tool:"execute_js",deadlineMs,createdAt:Date.now(),digest:"a".repeat(64),
     status:"RUNNING",segments:[],steps:[]};
   if(op==="get")await store.set(journalKey,row);
   let checks=0;
   const listeners:Array<(m:unknown,s:ExtensionSender)=>Promise<unknown>|undefined>=[];
   const runtime:ExtensionRuntime={id:sender.id!,onMessage:{addListener:f=>listeners.push(f)},
     sendMessage:async m=>{for(const f of listeners){const p=f(m,sender);if(p!==undefined)return p;}throw Error("No handler");}};
   installExtensionStateBroker(runtime,store,async()=>true,async()=>restricted,async()=>null,
     async(_sender,id)=>{
       if(id!==operationId)return null;
       if(++checks===2)await store.set("perch:installation-id","cccccccc-cccc-4ccc-8ccc-cccccccccccc");
       return proof;
     });
   const client=new BackgroundStateClient(runtime);
   await assert.rejects(()=>op==="get"?client.getOperationJournal(journalKey):client.setOperationJournal(journalKey,row),{code:"SCOPE_DENIED"});
   assert.equal(checks,2);
   assert.deepEqual(await store.get(journalKey),op==="get"?row:undefined);
 }
});

test("WRITE_SOURCE-only private staging is bound to admitted arguments and cannot expose or publish source",async()=>{
 const store=new MemoryStore();
 await store.set("perch:installation-id",installation);
 await store.set(key(),"private source");
 const restricted={...scope,permissions:["WRITE_SOURCE"]};
 let grantId=crypto.randomUUID();
 const deadlineMs=Date.now()+60000;
 let proof:import("../../apps/extension/src/storage-scope.js").VerifiedOperationJournal|null=null;
 const listeners:Array<(m:unknown,s:ExtensionSender)=>Promise<unknown>|undefined>=[];
 const runtime:ExtensionRuntime={id:sender.id!,onMessage:{addListener:f=>listeners.push(f)},
   sendMessage:async m=>{for(const f of listeners){const p=f(m,sender);if(p!==undefined)return p;}throw Error("No handler");}};
 installExtensionStateBroker(runtime,store,async()=>true,async()=>restricted,async()=>null,
   async(_sender,id)=>proof?.operationId===id?proof:null);
 const client=new BackgroundStateClient(runtime);
 const admit=async(args:unknown)=>{
   const operationId=crypto.randomUUID();
   proof={scope:restricted,operationId,grantId,phase:"RUNNING",mayProgress:true,tool:"write",deadlineMs,terminalDigest:null,
     staging:{argsDigest:await digest(canonicalOperationValue(args)),operationKey:"k2."+Date.now()+"."+crypto.randomUUID(),recoveryOnly:false}};
   return key().replace(/root:local$/,"operation:"+operationId);
 };
 const start={mode:"start",path:"scratch/restricted.txt",totalBytes:3,sha256:await digest(new TextEncoder().encode("abc")),encoding:"utf8",ifAbsent:true};
 const startKey=await admit(start);
 await assert.rejects(()=>client.stageTransfer(startKey,{...start,path:"scratch/other.txt"}));
 const begun=await client.stageTransfer(startKey,start) as {transferId:string;offset:number};
 assert.equal(begun.offset,0);
 assert.equal((await client.stageTransfer(startKey,start) as {transferId:string}).transferId,begun.transferId);
 const chunk={mode:"chunk",transferId:begun.transferId,offset:0,data:"YWJj"};
 const chunkKey=await admit(chunk);
 assert.deepEqual(await client.stageTransfer(chunkKey,chunk),{offset:3});
 assert.deepEqual(await client.stageTransfer(chunkKey,chunk),{offset:3});
 await assert.rejects(()=>client.get(key()));
 assert.ok(!(await client.list()).some(k=>k.includes(":transfer:")));
 const commit={mode:"commit",transferId:begun.transferId};
 const commitKey=await admit(commit);
 await assert.rejects(()=>client.stageTransfer(commitKey,commit));
 const abort={mode:"abort",transferId:begun.transferId};
 const originalGrant=grantId;
 grantId=crypto.randomUUID();
 const foreignKey=await admit(abort);
 await assert.rejects(()=>client.stageTransfer(foreignKey,abort));
 grantId=originalGrant;
 const abortKey=await admit(abort);
 assert.deepEqual(await client.stageTransfer(abortKey,abort),{aborted:true});
 assert.deepEqual(await client.stageTransfer(abortKey,abort),{aborted:true});
 assert.equal(await store.get(key()),"private source");
 proof=null;
 await assert.rejects(()=>client.stageTransfer(abortKey,abort));
 const secondKey=await admit(start),second=await client.stageTransfer(secondKey,start) as {transferId:string};
 const nextChunk={...chunk,transferId:second.transferId};
 const nextChunkKey=await admit(nextChunk);
 const durableKey=key().replace(/root:local$/,"transfer:"+second.transferId+":chunk:0");
 const originalSet=store.set.bind(store);
 store.set=async<T>(k:string,v:T)=>{await originalSet(k,v);if(k===durableKey)proof=null;};
 await assert.rejects(()=>client.stageTransfer(nextChunkKey,nextChunk),(error:unknown)=>!!error&&typeof error==="object"&&"code" in error&&error.code==="STORAGE_EFFECT_UNKNOWN");
 assert.equal(await store.get(durableKey),"YWJj");
 assert.equal(await store.get(key()),"private source");
});

test("Restricted compute publication claims one session after asynchronous proof and rejects competing abort and publish",{timeout:10000},async()=>{
 const {RestrictedPrivateCompute}=await import("../../apps/extension/src/private-compute.js");
 const {BoundObjectStore}=await import("../../apps/extension/src/binding-storage.js");
 const {encodeTarget}=await import("../../packages/contracts/src/target.js");
 const store=new MemoryStore(),publisher=new RestrictedPrivateCompute(store);
 const restricted={...scope,permissions:["COMPUTE","WRITE_SOURCE"],expiresAt:Date.now()+60000};
 const operationId=crypto.randomUUID(),grantId=crypto.randomUUID(),deadlineMs=Date.now()+60000;
 const args={js:"return 42;",access:{write:["scratch/restricted.txt"]}};
 const target=encodeTarget(restricted),argsDigest=await digest(canonicalOperationValue(args));
 const proof:import("../../apps/extension/src/storage-scope.js").VerifiedOperationJournal={
   scope:restricted,operationId,grantId,phase:"RUNNING",mayProgress:true,tool:"execute_js",deadlineMs,terminalDigest:null,
   computePublication:{argsDigest,segment:{sequence:0,kind:"read-view",digest:await digest(JSON.stringify([target,args.access,[]]))}}};
 const allow=async()=>{};
 const {token}=await publisher.run(proof,{action:"prepare",args},allow) as {token:string};
 const path="scratch/restricted.txt",sha256=await digest(new TextEncoder().encode("abc"));
 const version="view:"+await digest(JSON.stringify([target,token,[]]));
 const publishProof={...proof,computePublication:{argsDigest,segment:{sequence:1,kind:"source-publication" as const,
   digest:await digest(JSON.stringify([version,null,token,[[path,sha256]]]))}}};
 await publisher.run(publishProof,{action:"begin",token,files:[{path,length:3,sha256}]},allow);
 await publisher.run(publishProof,{action:"chunk",token,index:0,offset:0,data:"YWJj"},allow);
 const barrier=()=>{
   let release!:()=>void;
   const wait=new Promise<void>(resolve=>{release=resolve;});
   return {wait,release};
 };
 const firstReady=barrier(),firstProceed=barrier(),claimed=barrier(),finish=barrier();
 const duplicateReady=barrier(),abortReady=barrier(),beginReady=barrier(),chunkReady=barrier(),compete=barrier();
 let firstChecks=0,rootWrites=0;
 const cas=store.compareAndSet.bind(store);
 store.compareAndSet=async<T>(k:string,expected:unknown,value:T)=>{
   if(k===key())rootWrites++;
   return cas(k,expected,value);
 };
 const first=publisher.run(publishProof,{action:"publish",token},async()=>{
   if(++firstChecks===1){firstReady.release();await firstProceed.wait;}
   else if(firstChecks===2){claimed.release();await finish.wait;}
 });
 await firstReady.wait;
 const duplicate=assert.rejects(publisher.run(publishProof,{action:"publish",token},async()=>{
   duplicateReady.release();await compete.wait;
 }),{code:"STALE_REVISION"});
 const abort=assert.rejects(publisher.run(publishProof,{action:"abort",token},async()=>{
   abortReady.release();await compete.wait;
 }),{code:"STALE_REVISION"});
 const begin=assert.rejects(publisher.run(publishProof,{action:"begin",token,files:[{path,length:3,sha256}]},async()=>{
   beginReady.release();await compete.wait;
 }),{code:"STALE_REVISION"});
 const chunk=assert.rejects(publisher.run(publishProof,{action:"chunk",token,index:0,offset:0,data:"YWJj"},async()=>{
   chunkReady.release();await compete.wait;
 }),{code:"STALE_REVISION"});
 try{
   await Promise.all([duplicateReady.wait,abortReady.wait,beginReady.wait,chunkReady.wait]);
   firstProceed.release();
   await claimed.wait;
   compete.release();
   await Promise.all([duplicate,abort,begin,chunk]);
 }finally{firstProceed.release();compete.release();finish.release();}
 const result=await first as {revision:string};
 assert.equal(rootWrites,1);
 const prefix=key().split(":epoch:")[0]!;
 const view=await new BoundObjectStore(store,{bindingPrefix:prefix,epochPrefix:prefix+":epoch:"+restricted.epoch,
   epoch:restricted.epoch,readOnly:true,assertCurrent:allow},64*1024*1024).localView();
 assert.equal(new TextDecoder().decode(await view.read(path)),"abc");
 assert.equal(view.revision.value,result.revision);
 assert.equal((await store.list()).filter(k=>k.includes(":journal:")).length,1);
 await assert.rejects(()=>publisher.run(publishProof,{action:"publish",token},allow),{code:"STALE_REVISION"});
});

test("Private staging checks the admitted deadline after fresh authorization before mutation and preserves post-effect uncertainty",async t=>{
 const {executePrivateStaging}=await import("../../apps/extension/src/private-staging.js");
 let now=Date.now();t.mock.method(Date,"now",()=>now);
 for(const expiry of ["before-retention","after-retention"] as const){
   const store=new MemoryStore(),deadlineMs=now+10000;
   const restricted={...scope,permissions:["WRITE_SOURCE"],expiresAt:deadlineMs};
   const operationId=crypto.randomUUID(),grantId=crypto.randomUUID();
   const args={mode:"start",path:"scratch/deadline.txt",totalBytes:3,encoding:"utf8",ifAbsent:true,
     sha256:await digest(new TextEncoder().encode("abc"))};
   const proof:import("../../apps/extension/src/storage-scope.js").VerifiedOperationJournal={
     scope:restricted,operationId,grantId,phase:"RUNNING",mayProgress:true,tool:"write",deadlineMs,terminalDigest:null,
     staging:{argsDigest:await digest(canonicalOperationValue(args)),operationKey:"k2."+now+"."+crypto.randomUUID(),recoveryOnly:false}};
   let checks=0,retentionCalls=0;
   const evidenceKey=key().replace(/root:local$/,"retention-test");
   await store.set(evidenceKey,"retained");
   store.pruneBindingTransfers=async()=>{
     retentionCalls++;
     await store.delete(evidenceKey);
     if(expiry==="after-retention")now=deadlineMs;
     return 1;
   };
   await assert.rejects(()=>executePrivateStaging(store,proof,args,async()=>{
     // Initial proof, runTransfer proof, then exact pre-retention proof.
     if(++checks===3&&expiry==="before-retention")now=deadlineMs;
   }),{code:expiry==="before-retention"?"TIMEOUT":"STORAGE_EFFECT_UNKNOWN"});
   assert.equal(retentionCalls,expiry==="before-retention"?0:1);
   assert.equal(await store.get(evidenceKey),expiry==="before-retention"?"retained":undefined);
   assert.ok(!(await store.list()).some(k=>k.includes(":transfer:")));
 }
});

test('REM-R31 privately staged chunks check only their exact physical ledger delta',async()=>{
  const {executePrivateStaging}=await import('../../apps/extension/src/private-staging.js');
  let chunkPhase=false,quotaFull=false;
  const checks:Array<{prefix:string;owner:number;bytes:number;count:number}>=[];
  class MeteredStore extends MemoryStore {
    override async list(){
      assert.equal(chunkPhase,false,'A queued chunk cannot enumerate the Binding inventory to check capacity.');
      return super.list();
    }
    async checkBindingRoom(prefix:string,owner:number,bytes:number,count:number){
      checks.push({prefix,owner,bytes,count});
      if(quotaFull)throw new BrowserError('QUOTA_EXCEEDED','Synthetic full Binding ledger.');
    }
  }
  const store=new MeteredStore(),grantId=crypto.randomUUID();
  const execute=async(args:unknown)=>{
    const now=Date.now();
    return executePrivateStaging(store,{operationId:crypto.randomUUID(),grantId,
      scope:{...scope,permissions:['WRITE_SOURCE'],expiresAt:now+5_000},tool:'write',phase:'RUNNING',mayProgress:true,
      deadlineMs:now+60_000,terminalDigest:null,
      staging:{argsDigest:await digest(canonicalOperationValue(args)),operationKey:`k2.${now}.${crypto.randomUUID()}`,recoveryOnly:false}},
    args,async()=>undefined);
  };
  const {transferId}=await execute({mode:'start',path:'scratch/fixture',totalBytes:3,encoding:'utf8',
    ifAbsent:true,sha256:await digest(utf8.encode('abc'))}) as {transferId:string};
  const bindingPrefix=key().split(':epoch:')[0]!;
  const keyStem=key().replace('root:local','transfer:'+transferId);
  const initial=await store.get(keyStem+':meta');
  const request={mode:'chunk',transferId,offset:0,data:'YWJj'};
  chunkPhase=true;quotaFull=true;
  await assert.rejects(execute(request),{code:'QUOTA_EXCEEDED'});
  assert.equal(await store.get(keyStem+':chunk:0'),undefined);
  assert.deepEqual(await store.get(keyStem+':meta'),initial);
  quotaFull=false;
  assert.deepEqual(await execute(request),{offset:3});
  assert.deepEqual(await execute(request),{offset:3});
  const delta={prefix:bindingPrefix,owner:scope.epoch,bytes:4+(keyStem+':chunk:0').length+256,count:1};
  assert.deepEqual(checks.slice(1),[delta,delta]);
  assert.equal(await store.get(keyStem+':chunk:0'),'YWJj');
});

test('REM-R30 private staging crosses proof expiry intervals without extending the durable stage lifetime',async t=>{
  const store=new MemoryStore();
  await store.set('perch:installation-id',installation);
  let now=Date.now(),base=now;
  t.mock.method(Date,'now',()=>now);
  const listeners:Array<(m:unknown,s:ExtensionSender)=>Promise<unknown>|undefined>=[];
  const runtime:ExtensionRuntime={id:sender.id!,onMessage:{addListener:f=>listeners.push(f)},
    sendMessage:async m=>{for(const listener of listeners){const result=listener(m,sender);if(result)return result;}throw Error('Missing broker');}};
  const sameGrant=crypto.randomUUID();
  type Proof=import('../../apps/extension/src/storage-scope.js').VerifiedOperationJournal;
  let proof:Proof, reads=0;
  let invalidate:'expired'|'grant'|'epoch'|'intent'|undefined;
  const current=()=>({...scope,expiresAt:now+5000,permissions:['WRITE_SOURCE']});
  installExtensionStateBroker(runtime,store,async()=>true,async()=>current(),async()=>null,
    async(_sender,id)=>{
      if(proof.operationId!==id)return null;
      if(++reads===2)now+=6000; // Expire the original proof within one request.
      if(reads>1&&invalidate){
        if(invalidate==='expired')return {...proof,scope:{...current(),expiresAt:now-1}};
        if(invalidate==='grant')return {...proof,scope:current(),grantId:crypto.randomUUID()};
        if(invalidate==='epoch')return {...proof,scope:{...current(),epoch:scope.epoch+1}};
        return {...proof,scope:current(),staging:{...proof.staging!,argsDigest:'0'.repeat(64)}};
      }
      return {...proof,scope:current()};
    });
  const client=new BackgroundStateClient(runtime);
  const apply=async(args:unknown)=>{
    const operationId=crypto.randomUUID();
    proof={scope:current(),operationId,grantId:sameGrant,tool:'write',phase:'RUNNING',mayProgress:true,
      terminalDigest:null,deadlineMs:now+60000,
      staging:{argsDigest:await digest(canonicalOperationValue(args)),operationKey:'k2.'+now+'.'+crypto.randomUUID(),recoveryOnly:false}};
    reads=0;
    return client.stageTransfer(key().replace(/root:local$/,'operation:'+operationId),args);
  };
  const started=await apply({mode:'start',path:'scratch/fresh-proof.txt',totalBytes:3,encoding:'utf8',ifAbsent:true,
    sha256:await digest(new TextEncoder().encode('abc'))}) as {transferId:string};
  assert.ok(now>=base+6000);
  const metaKey=key().replace(/root:local$/,'transfer:'+started.transferId+':meta');
  const original=await store.get<{expiresAt:number}>(metaKey);
  assert.ok(original?.expiresAt);
  const chunk={mode:'chunk',transferId:started.transferId,offset:0,data:'YWJj'};
  for(const mode of ['expired','grant','epoch','intent'] as const){
    invalidate=mode;
    await assert.rejects(()=>apply(chunk),{code:'SCOPE_DENIED'});
    assert.deepEqual(await store.get(metaKey),original);
  }
  invalidate=undefined;
  assert.deepEqual(await apply(chunk),{offset:3});
  assert.equal((await store.get<{expiresAt:number}>(metaKey))?.expiresAt,original.expiresAt);
  now=original.expiresAt+1;
  const retained=await store.get(metaKey);
  await assert.rejects(()=>apply(chunk));
  assert.deepEqual(await store.get(metaKey),retained);
});

test('REM-R30 private chunk transactions compose fresh Operation proof with original stage expiry',async t=>{
  let wall=Date.now(),elapsed=0,queuedChecks=0;
  t.mock.method(Date,'now',()=>wall);
  t.mock.method(performance,'now',()=>elapsed);
  class QueuedStore extends MemoryStore {
    override async compareAndSet<T>(key:string,expected:unknown,value:T,fence?:TransactionFence):Promise<boolean>{
      if(key.includes(':transfer:')&&key.endsWith(':chunk:0')){
        queuedChecks++;
        assert.ok(fence);
        fence.check();
        await Promise.resolve();
        elapsed+=10;
        wall-=300_000;
        fence.check();
      }
      return super.compareAndSet(key,expected,value);
    }
  }
  const store=new QueuedStore();
  await store.set('perch:installation-id',installation);
  const listeners:Array<(m:unknown,s:ExtensionSender)=>Promise<unknown>|undefined>=[];
  const runtime:ExtensionRuntime={id:sender.id!,onMessage:{addListener:fn=>listeners.push(fn)},
    sendMessage:async message=>{
      for(const listener of listeners){const reply=listener(message,sender);if(reply)return reply;}
      throw new Error('Missing storage broker');
    }};
  const grantId=crypto.randomUUID();
  const current=()=>({...scope,expiresAt:wall+5_000,permissions:['WRITE_SOURCE']});
  const generation={installation:new LocalAuthorityGeneration(),session:new LocalAuthorityGeneration()};
  let proof:import('../../apps/extension/src/storage-scope.js').VerifiedOperationJournal;
  installExtensionStateBroker(runtime,store,async()=>true,async()=>current(),async()=>null,
    async(_sender,id)=>id===proof.operationId?{...proof,scope:current()}:null,()=>generation);
  const client=new BackgroundStateClient(runtime);
  const apply=async(args:unknown)=>{
    const operationId=crypto.randomUUID();
    proof={scope:current(),operationId,grantId,tool:'write',phase:'RUNNING',mayProgress:true,
      terminalDigest:null,deadlineMs:wall+60_000,
      staging:{argsDigest:await digest(canonicalOperationValue(args)),operationKey:'k2.'+wall+'.'+crypto.randomUUID(),recoveryOnly:false}};
    return client.stageTransfer(key().replace(/root:local$/,'operation:'+operationId),args);
  };
  const {transferId,expiresAt}=await apply({mode:'start',path:'scratch/expiring.bin',totalBytes:3,encoding:'utf8',
    ifAbsent:true,sha256:await digest(utf8.encode('abc'))}) as {transferId:string;expiresAt:number};
  const stem=key().replace(/root:local$/,'transfer:'+transferId);
  const initial=await store.get(stem+':meta');
  wall=expiresAt-10;
  await assert.rejects(apply({mode:'chunk',transferId,offset:0,data:'YWJj'}),{code:'RESULT_EXPIRED'});
  assert.equal(queuedChecks,1);
  assert.equal(await store.get(stem+':chunk:0'),undefined);
  assert.deepEqual(await store.get(stem+':meta'),initial);
});

test('REM-R30 separately refreshed maintenance and capacity proofs verify elapsed work against the same scope',async t=>{
  let now=Date.now(),epoch=scope.epoch,replaceEpoch=false;
  const store=Object.assign(new MemoryStore(),{checkBindingRoom:async()=>{now+=6000;}});
  await store.set('perch:installation-id',installation);
  t.mock.method(Date,'now',()=>now);
  store.pruneBindingTransfers=async()=>{
    now+=6000;
    if(replaceEpoch)epoch++;
    return 1;
  };
  const listeners:Array<(m:unknown,s:ExtensionSender)=>Promise<unknown>|undefined>=[];
  const runtime:ExtensionRuntime={id:sender.id!,onMessage:{addListener:f=>listeners.push(f)},
    sendMessage:async m=>{for(const listener of listeners){const result=listener(m,sender);if(result)return result;}throw Error('Missing broker');}};
  installExtensionStateBroker(runtime,store,async()=>true,async()=>({...scope,epoch,expiresAt:now+5000}));
  const client=new BackgroundStateClient(runtime);
  const prefix=key().split(':epoch:')[0]!;
  await client.checkBindingRoom(prefix,scope.epoch,0,0,1);
  const run=()=>runtime.sendMessage({
    type:'PERCH_EXTENSION_STORE_V1',requestId:crypto.randomUUID(),op:'prune_transfers',key:prefix+':epoch:'+scope.epoch,
  }) as Promise<{ok:boolean;removed?:number;code?:string}>;
  const fresh=await run();
  assert.equal(fresh.ok,true);
  assert.equal(fresh.removed,1);
  replaceEpoch=true;
  const changed=await run();
  assert.equal(changed.ok,false);
  assert.equal(changed.code,'STORAGE_EFFECT_UNKNOWN');
});
