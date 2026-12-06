import test from 'node:test';
import assert from 'node:assert/strict';
import { BrowserController } from '../../apps/extension/src/controller.js';
import { GatewayTransport, TransportError } from '../../apps/extension/src/transport.js';
import { MemoryStore } from '../../apps/extension/src/storage.js';
import { NativeAdapter } from '../../apps/extension/src/adapter.js';

const identity={generatorId:'g',slug:'fixture',draftId:'d'};
const binding={...identity,browserInstallationId:'browser'};
function fixture(ready=true){
 const states:{connection:string;workspace?:string;reason?:string}[]=[];
 const paths:string[]=[];
 let probeReady=ready;
 const adapter={probe:async()=>({ready:probeReady,identity:probeReady?identity:undefined,dirty:false}),
   bind:()=>undefined,assertIdentity:async()=>undefined} as unknown as NativeAdapter;
 const transport={
  configuration:()=>({paired:true,origin:'https://gateway.test'}),
  installationId:async()=> 'browser',
  tab:async(path:string)=>{paths.push(path);return {};},
  request:async()=>({items:[],revision:1}),
 } as unknown as GatewayTransport;
 const store=new MemoryStore();
 const controller=new BrowserController(adapter,store,transport,undefined,state=>states.push(state));
 return {controller,transport,store,states,paths,workspace:{id:'w',binding},setReady:(v:boolean)=>probeReady=v};
}
test('native preflight failure never becomes a phantom operator Pause and never claims',async()=>{
 const f=fixture(false);
 await assert.rejects(f.controller.attach(f.workspace),e=>
   !!e&&typeof e==='object'&&'code'in e&&e.code==='NATIVE_EDITOR_NOT_READY');
 const status=f.controller.diagnostics();
 assert.equal(status.connection,'offline');
 assert.equal(status.workspaceId,'w');
 assert.equal(status.failureStage,'NATIVE_EDITOR');
 assert.equal(status.attachFailureCode,'NATIVE_EDITOR_NOT_READY');
 assert.deepEqual(f.paths,[]);
 assert.ok(f.states.every(s=>s.connection!=='paused'));
});
test('mismatched binding rejects before any lease effect and displays intended Workspace',async()=>{
 const f=fixture();
 await assert.rejects(f.controller.attach({id:'w',binding:{...binding,slug:'other'}}),e=>
   !!e&&typeof e==='object'&&'code'in e&&e.code==='BINDING_MISMATCH');
 assert.equal(f.controller.diagnostics().connection,'blocked');
 assert.equal(f.controller.diagnostics().workspaceId,'w');
 assert.equal(f.controller.diagnostics().failureStage,'NATIVE_EDITOR');
 assert.deepEqual(f.paths,[]);
});
test('Gateway claim rejection reports precise stage and does not masquerade as Stop',async()=>{
 const f=fixture();
 f.transport.tab=async(path:string)=>{f.paths.push(path);throw new TransportError('PAUSED','Workspace paused',403);};
 await assert.rejects(f.controller.attach(f.workspace),e=>
   !!e&&typeof e==='object'&&'code'in e&&e.code==='PAUSED');
 assert.equal(f.controller.diagnostics().connection,'blocked');
 assert.equal(f.controller.diagnostics().failureStage,'GATEWAY_CLAIM');
 assert.equal(f.controller.diagnostics().attachFailureCode,'PAUSED');
 assert.deepEqual(f.paths,['/api/v1/tab/claim']);
});
test('Stop during an in-flight claim fences late lease and releases it without reconnecting',async()=>{
 const f=fixture();
 let ready!: (value:unknown)=>void,started!:()=>void;
 const observed=new Promise<void>(resolve=>{started=resolve;});
 const claim=new Promise<unknown>(resolve=>{ready=resolve;});
 const releases:{credential:string|undefined;body:unknown}[]=[];
 f.transport.tab=async(path,body,credential)=>{
  f.paths.push(path);
  if(path==='/api/v1/tab/claim'){started();return claim;}
  if(path==='/api/v1/tab/release'){releases.push({credential,body});return {ok:true};}
  throw new Error('Unexpected transport call');
 };
 const connecting=f.controller.attach(f.workspace);
 await observed;
 await f.controller.pause();
 ready({workspaceId:'w',epoch:1,bindingRevision:2,tabInstanceId:f.controller.tabInstanceId,
   leaseCredential:'late-secret',expiresAt:Date.now()+120000,permissions:['READ_SOURCE']});
 await connecting;
 assert.equal(f.controller.diagnostics().connection,'paused');
 assert.equal(f.controller.diagnostics().leasePresent,false);
 assert.equal(releases.length,1);
 assert.equal(releases[0]!.credential,'late-secret');
});

test('REM-R01 a failed release of a late claim warns without disturbing a replacement session',async t=>{
 for(const replace of [false,true])await t.test(replace?'a replacement session owns the status':'Pause owns the status',async()=>{
  const f=fixture();
  let returnClaim!:(value:unknown)=>void,claimStarted!:()=>void,releaseStarted!:()=>void,failRelease!:(error:Error)=>void;
  const claim=new Promise<unknown>(resolve=>{returnClaim=resolve;});
  const claiming=new Promise<void>(resolve=>{claimStarted=resolve;});
  const releasing=new Promise<void>(resolve=>{releaseStarted=resolve;});
  const release=new Promise<never>((_,reject)=>{failRelease=reject;});
  const response=(workspaceId:string,epoch:number,leaseCredential:string)=>({workspaceId,epoch,bindingRevision:2,
    tabInstanceId:f.controller.tabInstanceId,leaseCredential,expiresAt:Date.now()+120000,permissions:['READ_SOURCE']});
  const releases:{credential:string|undefined;body:unknown}[]=[];
  f.transport.tab=async(path,body,credential)=>{
   if(path==='/api/v1/tab/claim'){
    if((body as {workspaceId:string}).workspaceId==='replacement')return response('replacement',2,'replacement-secret');
    claimStarted();return claim;
   }
   if(path==='/api/v1/tab/release'){
    releases.push({credential,body});
    if(credential==='late-secret'){releaseStarted();return release;}
    return {ok:true};
   }
   if(path==='/api/v1/tab/poll')return new Promise(()=>{});
   throw new Error('Unexpected transport path');
  };
  const attaching=f.controller.attach(f.workspace);
  await claiming;
  await f.controller.pause();
  returnClaim(response('w',1,'late-secret'));
  await releasing;
  try{
   if(replace)await f.controller.attach({...f.workspace,id:'replacement'});
   failRelease(new TransportError('NETWORK_ERROR','Synthetic release acknowledgement lost.',503));
   await attaching;
   assert.deepEqual(releases,[{credential:'late-secret',body:{workspaceId:'w',epoch:1,tabInstanceId:f.controller.tabInstanceId}}]);
   const state=f.controller.diagnostics();
   assert.equal(state.connection,replace?'connected':'paused');
   assert.equal(state.leasePresent,replace);
   if(replace){
    assert.equal(state.workspaceId,'replacement');
    assert.equal(state.localRecoveryWarning,null);
   }else{
    assert.equal(state.localRecoveryWarning,'LEASE_RELEASE_UNCONFIRMED');
    assert.match(state.statusReason??'',/could not confirm the original lease release/i);
    assert.equal(f.states.some(s=>s.connection==='connected'),false);
   }
   assert.ok(state.operationTrace.events.some(event=>event.causeCode==='LEASE_RELEASE_UNCONFIRMED'&&event.sessionGeneration===1));
  }finally{if(replace)await f.controller.pause();}
 });
});

test('REM-R01 replacing a queued attachment aborts its captured claim before publication',async()=>{
 const f=fixture(),attempt=new AbortController();
 let returnClaim!:(value:unknown)=>void,entered!:()=>void;
 const claim=new Promise<unknown>(resolve=>{returnClaim=resolve;});
 const entering=new Promise<void>(resolve=>{entered=resolve;});
 const releaseCredentials:string[]=[];
 f.transport.tab=async(path,_body,credential)=>{
   if(path==='/api/v1/tab/claim'){entered();return claim;}
   assert.equal(path,'/api/v1/tab/release');
   releaseCredentials.push(credential!);
   return {};
 };
 const pending=f.controller.attach(f.workspace,attempt.signal);
 await entering;
 attempt.abort();
 returnClaim({workspaceId:'w',epoch:7,bindingRevision:8,tabInstanceId:f.controller.tabInstanceId,
   leaseCredential:'aborted-attempt',expiresAt:Date.now()+120000,permissions:['READ_SOURCE']});
 await pending;
 assert.deepEqual(releaseCredentials,['aborted-attempt']);
 assert.equal(f.controller.diagnostics().leasePresent,false);
 assert.equal(f.states.some(state=>state.connection==='connected'),false);
});

test('REM-R01 explicit Pause requires affirmative release from the original pairing',async t=>{
 for(const scenario of ['positive','negative','replacement-pairing'] as const)await t.test(scenario,async()=>{
  const f=fixture();
  let gateway='https://gateway.test',pairingInstanceId='original';
  f.transport.configuration=()=>({paired:true,origin:gateway,pairingInstanceId});
  const releases:Array<{gateway:string;credential:string|undefined;body:unknown}>=[];
  f.transport.tab=async(path,body,credential)=>{
   if(path==='/api/v1/tab/claim')return {workspaceId:'w',epoch:7,bindingRevision:2,tabInstanceId:f.controller.tabInstanceId,
    leaseCredential:'old-lease',expiresAt:Date.now()+120000,permissions:['READ_SOURCE']};
   if(path==='/api/v1/tab/poll')return new Promise(()=>{});
   assert.equal(path,'/api/v1/tab/release');
   releases.push({gateway,body,credential});
   return {ok:scenario!=='negative'};
  };
  await f.controller.attach(f.workspace);
  if(scenario==='replacement-pairing'){
   gateway='https://replacement.test';
   pairingInstanceId='replacement';
  }
  await f.controller.pause();
  const state=f.controller.diagnostics();
  assert.equal(state.connection,'paused');
  assert.equal(state.leasePresent,false);
  assert.equal(state.localRecoveryWarning,scenario==='positive'?null:'LEASE_RELEASE_UNCONFIRMED');
  assert.deepEqual(releases,scenario==='replacement-pairing'?[]:[{gateway:'https://gateway.test',
   body:{workspaceId:'w',epoch:7,tabInstanceId:f.controller.tabInstanceId},credential:'old-lease'}]);
 });
});

test('REM-R01 an original poll cannot resume under a replacement Gateway pairing',async()=>{
 const f=fixture();
 let gateway='https://gateway.test',pairingInstanceId='original';
 let returnPoll!:(value:unknown)=>void;
 const pendingPoll=new Promise(resolve=>{returnPoll=resolve;});
 f.transport.configuration=()=>({paired:true,origin:gateway,pairingInstanceId});
 const requests:Array<{gateway:string;path:string;credential:string|undefined}>=[];
 f.transport.tab=async(path,_body,credential)=>{
  requests.push({gateway,path,credential});
  if(path==='/api/v1/tab/claim')return {workspaceId:'w',epoch:7,bindingRevision:2,tabInstanceId:f.controller.tabInstanceId,
   leaseCredential:'old-lease',expiresAt:Date.now()+120000,permissions:['READ_SOURCE']};
  if(path==='/api/v1/tab/poll'&&gateway==='https://gateway.test')return pendingPoll;
  if(path==='/api/v1/tab/poll')throw new TransportError('REVOKED','The synthetic replacement rejects the old lease.',403);
  throw new Error('Unanticipated original lease request');
 };
 await f.controller.attach(f.workspace);
 assert.equal(requests.at(-1)?.path,'/api/v1/tab/poll');
 gateway='https://replacement.test';
 pairingInstanceId='replacement';
 returnPoll({operations:[],expiresAt:Date.now()+120000});
 const state=f.controller as unknown as {running:Promise<void>};
 await state.running;
 assert.equal(f.controller.diagnostics().connection,'blocked');
 assert.equal(f.controller.diagnostics().leasePresent,false);
 assert.equal(f.controller.diagnostics().lastPollSuccessAt,null);
 assert.deepEqual(requests.map(call=>call.gateway),['https://gateway.test','https://gateway.test']);
});

test('REM-R01 positive native mismatch retires the captured working lease during preflight',async()=>{
 const f=fixture();
 const old={workspaceId:'old-workspace',epoch:7,bindingRevision:2,tabInstanceId:f.controller.tabInstanceId,
   leaseCredential:'old-lease',expiresAt:Date.now()+120000,permissions:['READ_SOURCE']};
 const internal=f.controller as unknown as {lease:typeof old;identity:typeof identity;stopped:boolean};
 internal.lease=old;internal.identity={...identity,generatorId:'other-generator'};internal.stopped=false;
 const mismatched={id:'w',binding:{...binding,slug:'wrong-requested-binding'}};
 f.transport.tab=async(path,body,credential)=>{
   f.paths.push(path);
   assert.equal(path,'/api/v1/tab/release');
   assert.equal(credential,old.leaseCredential);
   assert.deepEqual(body,{workspaceId:old.workspaceId,epoch:old.epoch,tabInstanceId:old.tabInstanceId});
   assert.equal(f.controller.diagnostics().leasePresent,false);
   return {};
 };
 await assert.rejects(f.controller.attach(mismatched),{code:'BINDING_MISMATCH'});
 assert.deepEqual(f.paths,['/api/v1/tab/release']);
 assert.equal(f.controller.diagnostics().connection,'blocked');
});

test('REM-R01 scoped attachment stays provisional during Binding storage preflight and Stop releases its exact lease',async t=>{
 const f=fixture();
 const workspace={...f.workspace,contractVersion:2,assignmentGeneration:2,bindingGeneration:3,connectorId:'connector'};
 const claim={workspaceId:workspace.id,epoch:4,bindingRevision:5,tabInstanceId:f.controller.tabInstanceId,
   leaseCredential:'provisional-fixture',expiresAt:Date.now()+120000,permissions:['READ_SOURCE'],
   contractVersion:2,installationId:'browser',generatorId:identity.generatorId,draftId:identity.draftId,
   assignmentGeneration:2,bindingGeneration:3,connectorId:workspace.connectorId};
 let storageStarted!:()=>void,resumeStorage!:(keys:string[])=>void;
 const readingStorage=new Promise<void>(resolve=>{storageStarted=resolve;});
 const storageReply=new Promise<string[]>(resolve=>{resumeStorage=resolve;});
 t.mock.method(f.store,'list',()=>{storageStarted();return storageReply;});
 f.transport.tab=async(path,body,credential)=>{
   f.paths.push(path);
   if(path==='/api/v1/tab/claim')return claim;
   assert.equal(path,'/api/v1/tab/release');
   assert.equal(credential,claim.leaseCredential);
   assert.deepEqual(body,{workspaceId:claim.workspaceId,epoch:claim.epoch,tabInstanceId:claim.tabInstanceId});
   return {ok:true};
 };
 const attach=f.controller.attach(workspace);
 await readingStorage;
 assert.equal(f.controller.diagnostics().connection,'connecting');
 assert.equal(f.controller.diagnostics().leasePresent,false);
 await f.controller.pause();
 resumeStorage([]);
 await attach;
 assert.equal(f.controller.diagnostics().connection,'paused');
 assert.equal(f.controller.diagnostics().leasePresent,false);
 assert.equal(f.states.some(s=>s.connection==='connected'),false);
 assert.deepEqual(f.paths,['/api/v1/tab/claim','/api/v1/tab/release']);
});

test('REM-R01 malformed claim expiry, revision and permissions cannot publish a connected session',async()=>{
 for(const change of [
   {expiresAt:Infinity},{expiresAt:Date.now()-1},{epoch:Number.MAX_SAFE_INTEGER+1},{bindingRevision:-1},
   {permissions:['READ_SOURCE','READ_SOURCE']},{permissions:['UNKNOWN_PERMISSION']},{notifications:{version:2}},
 ]){
   const f=fixture();
   f.transport.tab=async(path)=>{
     f.paths.push(path);
     return {workspaceId:'w',epoch:1,bindingRevision:1,tabInstanceId:f.controller.tabInstanceId,
       leaseCredential:'fixture-only',expiresAt:Date.now()+120000,permissions:['READ_SOURCE'],...change};
   };
   await assert.rejects(f.controller.attach(f.workspace),{code:'INVALID_RESPONSE'});
   assert.equal(f.controller.diagnostics().leasePresent,false);
   assert.equal(f.states.some(state=>state.connection==='connected'),false);
   assert.deepEqual(f.paths,['/api/v1/tab/claim']);
 }
});

test('REM-R01 failed preflight leaves the original working generation and lease in place',async t=>{
 const f=fixture(false);
 const lease={workspaceId:'old-workspace',epoch:7,bindingRevision:2,tabInstanceId:f.controller.tabInstanceId,
   leaseCredential:'old-lease',expiresAt:Date.now()+120000,permissions:['READ_SOURCE']};
 const internal=f.controller as unknown as {lease:typeof lease;stopped:boolean;connectionGeneration:number;
   updateStatus(state:{connection:string;workspace:string}):void};
 internal.lease=lease;internal.stopped=false;internal.connectionGeneration=7;
 internal.updateStatus({connection:'connected',workspace:'old-workspace'});
 let completeObsolete!:()=>void;
 const obsoleteProbe=new Promise<{ready:boolean}>(resolve=>{completeObsolete=()=>resolve({ready:false});});
 t.mock.method(f.controller.adapter,'probe',()=>obsoleteProbe);
 const obsolete=f.controller.attach(f.workspace);
 t.mock.method(f.controller.adapter,'probe',async()=>({ready:false}));
 await assert.rejects(f.controller.attach(f.workspace),{code:'NATIVE_EDITOR_NOT_READY'});
 completeObsolete();
 await obsolete;
 assert.equal(internal.connectionGeneration,7);
 assert.equal(internal.lease,lease);
 assert.equal(internal.stopped,false);
 assert.equal(f.controller.diagnostics().connection,'connected');
 assert.equal(f.controller.diagnostics().workspaceId,'old-workspace');
 assert.deepEqual(f.paths,[]);
});

test('REM-R01 Stop during native preflight owns the final status and prevents a stale claim',async()=>{
 const f=fixture();
 const internal=f.controller as unknown as {adapter:{probe():Promise<unknown>}};
 let settle!:(value:unknown)=>void;
 internal.adapter.probe=()=>new Promise(resolve=>{settle=resolve;});
 const connecting=f.controller.attach(f.workspace);
 await f.controller.pause();
 settle({ready:false});
 await connecting;
 assert.equal(f.controller.diagnostics().connection,'paused');
 assert.equal(f.controller.diagnostics().leasePresent,false);
 assert.deepEqual(f.paths,[]);
});

test('REM-R01 a stale poll cannot publish state or fetch with the replacement lease',async()=>{
 const f=fixture();
 const old={workspaceId:'w',epoch:1,bindingRevision:1,tabInstanceId:f.controller.tabInstanceId,
   leaseCredential:'old-lease',expiresAt:Date.now()+120000,permissions:['READ_SOURCE']};
 const newer={...old,epoch:2,leaseCredential:'new-lease'};
 const internal=f.controller as unknown as {lease:typeof old;stopped:boolean;poll:()=>Promise<void>};
 internal.lease=old;internal.stopped=false;
 let resolveOld!:(value:unknown)=>void;
 let requested!:()=>void;
 const started=new Promise<void>(resolve=>{requested=resolve;});
 f.transport.tab=async(path,_body,credential)=>{
   assert.equal(path,'/api/v1/tab/poll');
   assert.equal(credential,'old-lease');
   f.paths.push(path);
   requested();
   return new Promise(resolve=>{resolveOld=resolve;});
 };
 const running=internal.poll();
 await started;
 internal.lease=newer;
 const before=f.controller.diagnostics();
 resolveOld({operations:[],expiresAt:old.expiresAt+60000});
 await running;
 assert.equal(f.controller.diagnostics().lastPollSuccessAt,before.lastPollSuccessAt);
 assert.deepEqual(f.paths,['/api/v1/tab/poll']);
 assert.deepEqual(f.states,[]);
 assert.equal(newer.expiresAt,old.expiresAt);
});

test('REM-R01 in-flight preflight cannot claim after the captured connection retires',async t=>{
 const f=fixture();
 let rejectPoll!:(error:TransportError)=>void;
 const poll=new Promise<never>((_,reject)=>{rejectPoll=reject;});
 let released!:()=>void;
 const originalReleased=new Promise<void>(resolve=>{released=resolve;});
 const claims:string[]=[];
 f.transport.tab=async(path,_body,credential)=>{
   if(path==='/api/v1/tab/claim'){
     claims.push(path);
     if(claims.length>1)throw new TransportError('TAB_BUSY','The fixture admits only the original claim.',409);
     return {workspaceId:'w',epoch:1,bindingRevision:1,tabInstanceId:f.controller.tabInstanceId,
       leaseCredential:'original',expiresAt:Date.now()+120000,permissions:['READ_SOURCE']};
   }
   if(path==='/api/v1/tab/poll')return poll;
   assert.equal(path,'/api/v1/tab/release');
   assert.equal(credential,'original');
   released();
   return {ok:true};
 };
 await f.controller.attach(f.workspace);
 const ready=await f.controller.adapter.probe();
 let finishProbe!:(value:Awaited<ReturnType<NativeAdapter['probe']>>)=>void;
 const probe=new Promise<Awaited<ReturnType<NativeAdapter['probe']>>>(resolve=>{finishProbe=resolve;});
 t.mock.method(f.controller.adapter,'probe',()=>probe);
 const candidate=f.controller.attach(f.workspace);
 rejectPoll(new TransportError('REVOKED','Original session retired.',403));
 await originalReleased;
 const offline=f.states.at(-1);
 assert.equal(offline?.connection,'offline');
 finishProbe(ready);
 await candidate;
 assert.equal(claims.length,1);
 assert.equal(f.states.at(-1),offline);
 assert.equal(f.controller.diagnostics().leasePresent,false);
});

test('REM-R01 an obsolete renewal neither blocks nor clears a replacement renewal',async()=>{
 const f=fixture();
 const old={workspaceId:'w',epoch:1,bindingRevision:1,tabInstanceId:f.controller.tabInstanceId,
   leaseCredential:'old-lease',expiresAt:Date.now()+120000,permissions:['READ_SOURCE']};
 const newer={...old,epoch:2,leaseCredential:'new-lease'};
 const internal=f.controller as unknown as {lease:typeof old;stopped:boolean;renew:(lease:typeof old)=>Promise<void>};
 internal.lease=old;internal.stopped=false;
 const long=old.expiresAt+30000;
 const received:string[]=[];
 const settle=new Map<string,(result:unknown)=>void>();
 f.transport.tab=async(path,_body,credential)=>{
   assert.equal(path,'/api/v1/tab/heartbeat');
   received.push(credential!);
   return new Promise(resolve=>settle.set(credential!,resolve));
 };
 const original=internal.renew(old);
 internal.lease=newer;
 const replacement=internal.renew(newer);
 settle.get('old-lease')!({expiresAt:long,permissions:[]});
 await original;
 const duplicate=internal.renew(newer);
 assert.deepEqual(received,['old-lease','new-lease']);
 await duplicate;
 settle.get('new-lease')!({expiresAt:long,permissions:['READ_SOURCE']});
 await replacement;
 assert.deepEqual(received,['old-lease','new-lease']);
 assert.equal(newer.expiresAt,long);
 assert.deepEqual(old.permissions,['READ_SOURCE']);
 assert.notEqual(old.expiresAt,long);
});

test('gateway 500 during a valid lease degrades heartbeat without permanently blocking the agent',async()=>{
 const f=fixture();
 const lease={workspaceId:'w',epoch:1,bindingRevision:1,
   tabInstanceId:f.controller.tabInstanceId,leaseCredential:'fixture-only',
   expiresAt:Date.now()+120000,permissions:['READ_SOURCE']};
 const internal=f.controller as unknown as {
   lease:typeof lease;stopped:boolean;renew:(v:typeof lease)=>Promise<void>;
 };
 internal.lease=lease;internal.stopped=false;
 f.transport.tab=async()=>{throw new TransportError('INTERNAL_ERROR','synthetic registry outage',500);};
 await internal.renew(lease);
 assert.equal(f.controller.diagnostics().connection,'degraded');
 assert.equal(f.controller.diagnostics().stopped,false);
 assert.equal(f.controller.diagnostics().leasePresent,true);
 lease.expiresAt=Date.now()-1;
 await internal.renew(lease);
 assert.equal(f.controller.diagnostics().connection,'offline',
   'expiry during a gateway outage must initiate reconnect, not require operator recovery');
});

test('REM-R01 terminal renewal loss removes the old lease before release and reports an unconfirmed release',async()=>{
 const f=fixture();
 const lease={workspaceId:'w',epoch:1,bindingRevision:1,
   tabInstanceId:f.controller.tabInstanceId,leaseCredential:'fixture-only',
   expiresAt:Date.now()+120000,permissions:['READ_SOURCE']};
 const internal=f.controller as unknown as {lease:typeof lease;stopped:boolean;renew:(current:typeof lease)=>Promise<void>};
 internal.lease=lease;internal.stopped=false;
 f.transport.tab=async(path,body,credential)=>{
   if(path==='/api/v1/tab/heartbeat')throw new TransportError('REVOKED','Exact lease revoked.',403);
   assert.equal(path,'/api/v1/tab/release');
   assert.equal(credential,lease.leaseCredential);
   assert.deepEqual(body,{workspaceId:lease.workspaceId,epoch:lease.epoch,tabInstanceId:lease.tabInstanceId});
   assert.equal(f.controller.diagnostics().leasePresent,false);
   assert.equal(f.controller.diagnostics().connection,'blocked');
   throw new Error('Synthetic loss of the original release acknowledgement.');
 };
 await internal.renew(lease);
 assert.equal(f.controller.diagnostics().leasePresent,false);
 assert.equal(f.controller.diagnostics().connection,'blocked');
 assert.equal(f.controller.diagnostics().localRecoveryWarning,'LEASE_RELEASE_UNCONFIRMED');
});

test('HTTP 500 during read-only poll retries the same lease, without a second claim or effect replay',async()=>{
 const f=fixture();
 const lease={workspaceId:'w',epoch:1,bindingRevision:1,
   tabInstanceId:f.controller.tabInstanceId,leaseCredential:'fixture-only',
   expiresAt:Date.now()+120000,permissions:['READ_SOURCE']};
 const internal=f.controller as unknown as {
   lease:typeof lease;stopped:boolean;poll:()=>Promise<void>;
 };
 internal.lease=lease;internal.stopped=false;
 let requests=0;
 f.transport.tab=async(path)=>{
   assert.equal(path,'/api/v1/tab/poll');
   requests++;
   if(requests===1)throw new TransportError('INTERNAL_ERROR','synthetic outage',500);
   internal.stopped=true;
   return {operations:[],expiresAt:lease.expiresAt};
 };
 await internal.poll();
 assert.equal(requests,2);
 assert.ok(f.states.some(s=>s.connection==='degraded'));
 assert.equal(f.paths.includes('/api/v1/tab/claim'),false);
});
