import assert from 'node:assert/strict';
import test from 'node:test';
import {runInNewContext} from 'node:vm';
import {setImmediate as nextTurn} from 'node:timers/promises';
import {installPrivilegedExtensionServices,type PrivilegedBrowser} from '../../apps/extension/src/background-runtime.js';
import {CompletionOutbox} from '../../apps/extension/src/completion-outbox.js';
import {MemoryStore} from '../../apps/extension/src/storage.js';
import {LocalAuthorityGeneration} from '../../apps/extension/src/local-authority.js';
import {classifyScopedKey,type VerifiedOperationJournal} from '../../apps/extension/src/storage-scope.js';
import {journalKey,journalOperationId} from '../../apps/extension/src/operation-journal-access.js';
import {digest} from '../../apps/extension/src/native-types.js';
import {canonicalOperationJson} from '../../packages/contracts/src/canonical-operation.js';
import {completionLifetimeMs} from '../../packages/contracts/src/operations-v2.js';
import {BackgroundStateClient,type ExtensionRuntime,type ExtensionSender} from '../../apps/extension/src/state-broker.js';
import {MANAGER_CHANNEL} from '../../apps/extension/src/activation-handler.js';
import {buildExtensionDebugReport} from '../../apps/extension/src/diagnostic-report.js';

const origin='https://gateway.test';
const intent='v2:'+'a'.repeat(64),legacy='b'.repeat(64);
const week=7*24*60*60*1000;
function verified():VerifiedOperationJournal {
  return {operationId:crypto.randomUUID(),grantId:'original-grant',deadlineMs:60_000,tool:'write',
    phase:'DISPATCHED',mayProgress:true,terminalDigest:null,
    scope:{installationId:crypto.randomUUID(),pairingInstanceId:crypto.randomUUID(),workspaceId:'workspace',
      connectorId:'connector',assignmentGeneration:2,bindingGeneration:3,bindingRevision:4,epoch:5,
      nativeIdentityDigest:'c'.repeat(64),permissions:['READ_SOURCE','WRITE_SOURCE'],tabId:8,documentId:'original-document',
      expiresAt:Number.MAX_SAFE_INTEGER}};
}
class TestStore extends MemoryStore {
  async compareAndDelete(key:string,expected:unknown):Promise<boolean>{
    if(JSON.stringify(await this.get(key))!==JSON.stringify(expected))return false;
    await this.delete(key);
    return true;
  }
}
const initial=(proof:VerifiedOperationJournal)=>({operationId:proof.operationId,tool:proof.tool,epoch:proof.scope.epoch,
  deadlineMs:proof.deadlineMs,digest:legacy,createdAt:100,status:'RUNNING',segments:[],steps:[]});

test('REM-R14 acknowledged receipts with missing or contradictory journals do not starve independent delivery after restart',async()=>{
  const store=new TestStore(),generation=new LocalAuthorityGeneration(),initialProof=verified();
  const faults=new Map<string,()=>Promise<void>>(),submitted:string[]=[];
  const send=async(_:string,init:RequestInit)=>{
    const body=JSON.parse(String(init.body)) as {operationId:string;phase:string;result:unknown};
    submitted.push(body.operationId);
    await faults.get(body.operationId)?.();
    return Response.json({ok:true,operationId:body.operationId,phase:body.phase,terminalAccepted:true,
      receiptDigest:'v2:'+await digest(canonicalOperationJson(body.result))});
  };
  const outbox=new CompletionOutbox(store,send,()=>1000);
  const retained:{key:string;journal:string;journalAfter:unknown;terminal:unknown;receiptDigest:string}[]=[];
  const queue=async(fault?:'missing'|'contradictory'|'malformed'|'other-intent')=>{
    const proof={...initialProof,operationId:crypto.randomUUID()},journal=journalKey(proof),original=initial(proof);
    await store.set(journal,original);
    await outbox.reserve(proof,'tab-instance',origin,intent,legacy,generation.fence());
    await outbox.confirmStart({...proof,phase:'RUNNING'},intent,generation.fence());
    const result={operationId:proof.operationId,status:'SUCCEEDED',effectState:'VERIFIED'};
    const terminal={...original,status:'SUCCEEDED',result,resultExpiresAt:700_000};
    const key=await outbox.record(journal,proof.scope,terminal);
    if(fault){
      const journalAfter=fault==='contradictory'?{...terminal,result:{...result,data:'different-result'}}:
        fault==='malformed'?{...original,segments:null}:
        fault==='other-intent'?{...original,digest:'c'.repeat(64)}:undefined;
      faults.set(proof.operationId,()=>journalAfter===undefined?store.delete(journal):store.set(journal,journalAfter));
      await outbox.deliverRecorded(key);
      retained.push({key,journal,journalAfter,terminal,receiptDigest:'v2:'+await digest(canonicalOperationJson(result))});
    }
    return {operationId:proof.operationId,journal};
  };
  for(let i=0;i<4;i++)await queue('contradictory');
  for(let i=0;i<4;i++)await queue('malformed');
  await queue('missing');
  await queue('other-intent');
  const independent=await queue();
  const restarted=new CompletionOutbox(store,send,()=>2000);
  await restarted.drain();
  assert.deepEqual(submitted,[...faults.keys(),independent.operationId]);
  assert.equal((await store.get<{gatewayAcceptedAt?:number}>(independent.journal))?.gatewayAcceptedAt,2000);
  for(const entry of retained){
    const row=await store.get<{terminal:unknown;dueAt:number;acceptance:{receiptDigest:string}}>(entry.key);
    assert.deepEqual(row?.terminal,entry.terminal);
    assert.equal(row?.acceptance.receiptDigest,entry.receiptDigest);
    assert.equal(row?.dueAt,Number.MAX_SAFE_INTEGER);
    assert.deepEqual(await store.get(entry.journal),entry.journalAfter);
  }
});

test('REM-R14 restart does not project an acknowledged body that changed while retained',async t=>{
  const store=new TestStore(),proof=verified(),generation=new LocalAuthorityGeneration();
  const journal=journalKey(proof),original=initial(proof);
  const compareAndSet=store.compareAndSet.bind(store);
  let interrupted=true,requests=0;
  t.mock.method(store,'compareAndSet',async(key:string,expected:unknown,value:unknown)=>{
    if(key===journal&&interrupted)throw new Error('Synthetic local storage interruption.');
    return compareAndSet(key,expected,value);
  });
  await store.set(journal,original);
  const send=async(_:string,init:RequestInit)=>{
    requests++;
    const body=JSON.parse(String(init.body)) as {operationId:string;phase:string;result:unknown};
    return Response.json({ok:true,operationId:body.operationId,phase:body.phase,terminalAccepted:true,
      receiptDigest:'v2:'+await digest(canonicalOperationJson(body.result))});
  };
  const outbox=new CompletionOutbox(store,send,()=>1000);
  await outbox.reserve(proof,'tab-instance',origin,intent,legacy,generation.fence());
  await outbox.confirmStart({...proof,phase:'RUNNING'},intent,generation.fence());
  const terminal={...original,status:'SUCCEEDED',resultExpiresAt:700_000,
    result:{operationId:proof.operationId,status:'SUCCEEDED',effectState:'VERIFIED',data:'original-result'}};
  const key=await outbox.record(journal,proof.scope,terminal);
  assert.equal(await outbox.deliverRecorded(key),2000);
  const accepted=(await store.get<{terminal:typeof terminal;acceptance:{receiptDigest:string};dueAt:number;metadataReserve:string}>(key))!;
  assert.deepEqual(accepted.terminal,terminal);
  const altered={...accepted,terminal:{...terminal,result:{...terminal.result,data:'altered-result!'}}};
  await store.set(key,altered);
  interrupted=false;
  const restarted=new CompletionOutbox(store,send,()=>2000);
  assert.equal(await restarted.drain(),null);
  assert.equal(requests,1);
  assert.deepEqual(await store.get(journal),original);
  assert.ok(accepted.metadataReserve.length>=512);
  const dueAt=Number.MAX_SAFE_INTEGER;
  const metadataGrowth=String(dueAt).length-String(altered.dueAt).length;
  const held={...altered,dueAt,metadataReserve:altered.metadataReserve.slice(metadataGrowth)};
  assert.deepEqual(await store.get(key),held);
  assert.equal(Buffer.byteLength(JSON.stringify(held)),Buffer.byteLength(JSON.stringify(altered)));
  assert.ok(held.metadataReserve.length>=512);
  assert.ok(restarted.diagnostics().events.some(event=>event.causeCode==='STORAGE_CORRUPT'&&
    event.receiptId===accepted.acceptance.receiptDigest));
});

test('REM-R14 restart replays exact retained receipts read from an independent JSON realm',async t=>{
  const store=new TestStore(),proof=verified(),generation=new LocalAuthorityGeneration();
  const journal=journalKey(proof),original=initial(proof);
  let now=1000;
  const submitted:{body:unknown;credential:string|null}[]=[];
  const send=async(_:string,init:RequestInit)=>{
    const body=JSON.parse(String(init.body)) as {operationId:string;phase:string;result:unknown};
    submitted.push({body,credential:new Headers(init.headers).get('authorization')});
    return Response.json({ok:true,operationId:body.operationId,phase:body.phase,terminalAccepted:true,
      receiptDigest:'v2:'+await digest(canonicalOperationJson(body.result))});
  };
  await store.set(journal,original);
  const first=new CompletionOutbox(store,send,()=>now);
  const registration=await first.reserve(proof,'tab-instance',origin,intent,legacy,generation.fence());
  await first.confirmStart({...proof,phase:'RUNNING'},intent,generation.fence());
  const result={operationId:proof.operationId,status:'SUCCEEDED',effectState:'VERIFIED',
    data:{nested:[{a:'é',z:[1,2]}]}};
  const terminal={...original,status:'SUCCEEDED',result,resultExpiresAt:700_000};
  const key=await first.record(journal,proof.scope,terminal);
  const originalGet=store.get.bind(store);
  t.mock.method(store,'get',async(key:string)=>{
    const value=await originalGet(key);
    if(value===undefined||typeof value!=='object'||value===null)return value;
    return runInNewContext('JSON.parse('+JSON.stringify(JSON.stringify(value))+')');
  });
  const retained=await store.get<{original:unknown}>(key);
  assert.notEqual(Object.getPrototypeOf(retained!.original),Object.prototype);
  now=2000;
  const restarted=new CompletionOutbox(store,send,()=>now);
  assert.equal(await restarted.drain(),now+week);
  assert.equal(submitted.length,1);
  assert.deepEqual((submitted[0]!.body as {result:unknown}).result,result);
  assert.ok(submitted[0]!.credential?.startsWith('Bearer '));
  assert.equal(await digest(submitted[0]!.credential!.slice(7)),registration.credentialDigest);
  const stored=await originalGet<{gatewayAcceptedAt:number;result:unknown}>(journal);
  assert.equal(stored?.gatewayAcceptedAt,now);
  assert.deepEqual(JSON.parse(JSON.stringify(stored?.result)),result);
  assert.ok(restarted.diagnostics().events.some(event=>event.stage==='ACK_PERSISTED'));
});

test('REM-R14 restart retains a compacted receipt whose acknowledgement is malformed',async()=>{
  const store=new TestStore(),proof=verified(),generation=new LocalAuthorityGeneration();
  const journal=journalKey(proof),original=initial(proof);
  let now=1000,submissions=0;
  const submit=async(_:string,init:RequestInit)=>{
    submissions++;
    const body=JSON.parse(String(init.body)) as {operationId:string;phase:string;result:unknown};
    return Response.json({ok:true,operationId:body.operationId,phase:body.phase,terminalAccepted:true,
      receiptDigest:'v2:'+await digest(canonicalOperationJson(body.result))});
  };
  const outbox=new CompletionOutbox(store,submit,()=>now);
  await store.set(journal,original);
  await outbox.reserve(proof,'tab-instance',origin,intent,legacy,generation.fence());
  await outbox.confirmStart({...proof,phase:'RUNNING'},intent,generation.fence());
  const result={operationId:proof.operationId,status:'SUCCEEDED',effectState:'VERIFIED'};
  const key=await outbox.record(journal,proof.scope,{...original,status:'SUCCEEDED',result,resultExpiresAt:700_000});
  assert.equal(await outbox.deliverRecorded(key),now+week);
  const summary=(await store.get<{terminal?:unknown;acceptance:{receiptDigest:string}}>(key))!;
  assert.equal(summary.terminal,undefined);
  const damaged={...summary,acceptance:{...summary.acceptance,receiptDigest:'invalid-digest'}};
  await store.set(key,damaged);
  await store.delete(journal);
  now+=week;
  assert.equal(await new CompletionOutbox(store,submit,()=>now).drain(),null);
  assert.deepEqual(await store.get(key),damaged);
  assert.equal(submissions,1);
});

test('REM-R14 an explicit completion-scope denial preserves the body for owner recovery without repeated delivery',async()=>{
  const store=new TestStore(),base=verified(),generation=new LocalAuthorityGeneration();
  const attempts:string[]=[];
  let now=1000,compatibleRouteRestored=false;
  const send=async(_:string,init:RequestInit)=>{
    const body=JSON.parse(String(init.body)) as {operationId:string;phase:string;result:unknown};
    attempts.push(body.operationId);
    const index=Number(body.operationId.slice(-2));
    if(index<8)return Response.json({code:'SCOPE_DENIED'},{status:403});
    if(index===8&&!compatibleRouteRestored)return Response.json({code:'NOT_FOUND'},{status:404});
    return Response.json({ok:true,operationId:body.operationId,phase:body.phase,terminalAccepted:true,
      receiptDigest:'v2:'+await digest(canonicalOperationJson(body.result))});
  };
  const outbox=new CompletionOutbox(store,send,()=>now);
  const rows=[];
  for(let index=0;index<10;index++){
    const operationId='11111111-1111-4111-8111-'+String(index).padStart(12,'0');
    const proof={...base,operationId},journal=journalKey(proof),original=initial(proof);
    await store.set(journal,original);
    await outbox.reserve(proof,'tab-instance',origin,intent,legacy,generation.fence());
    await outbox.confirmStart({...proof,phase:'RUNNING'},intent,generation.fence());
    const terminal={...original,status:'SUCCEEDED',resultExpiresAt:700_000,
      result:{operationId,status:'SUCCEEDED',effectState:'VERIFIED',data:'original-exact-result'}};
    const key=await outbox.record(journal,proof.scope,terminal);
    rows.push({operationId,key,journal,terminal});
  }
  await outbox.drain();
  now=2000;
  const restarted=new CompletionOutbox(store,send,()=>now);
  await restarted.drain();
  for(const entry of rows.slice(0,8)){
    const row=await store.get<{terminal:unknown;dueAt:number;acceptance?:unknown}>(entry.key);
    assert.deepEqual(row?.terminal,entry.terminal);
    assert.equal(row?.acceptance,undefined);
    assert.equal(row?.dueAt,Number.MAX_SAFE_INTEGER);
    assert.equal(attempts.filter(id=>id===entry.operationId).length,1);
  }
  const [unavailable,independent]=rows.slice(8);
  assert.ok(unavailable&&independent);
  assert.equal((await store.get<{gatewayAcceptedAt?:number}>(independent.journal))?.gatewayAcceptedAt,2000);
  compatibleRouteRestored=true;
  now=3000;
  await restarted.drain();
  assert.equal((await store.get<{gatewayAcceptedAt?:number}>(unavailable.journal))?.gatewayAcceptedAt,3000);
});

test('REM-R14 background serializes earlier alarm replacements and retries a lost registration once',async t=>{
  let now=1000;
  t.mock.method(Date,'now',()=>now);
  const store=new TestStore(),proof=verified(),generation=new LocalAuthorityGeneration();
  const journal=journalKey(proof),original=initial(proof);
  await store.set(journal,original);
  const bootstrap=new CompletionOutbox(store,undefined,()=>now);
  await bootstrap.reserve(proof,'tab-instance',origin,intent,legacy,generation.fence());
  await bootstrap.confirmStart({...proof,phase:'RUNNING'},intent,generation.fence());
  generation.invalidate();
  const alarms:{name:string;when:number}[]=[];
  const submissions:unknown[]=[];
  let releaseFirstWrite!:()=>void;
  const firstWrite=new Promise<void>(resolve=>{releaseFirstWrite=resolve;});
  const handlers:Parameters<ExtensionRuntime['onMessage']['addListener']>[0][]=[];
  let trigger:((alarm:{name:string})=>void)|undefined;
  const api:PrivilegedBrowser={
    runtime:{id:'fixture',sendMessage:async()=>undefined,getURL:path=>'moz-extension://fixture/'+path,
      onMessage:{addListener:handler=>{handlers.push(handler);}}},
    tabs:{get:async()=>({}),sendMessage:async()=>undefined,query:async()=>[],captureTab:async()=>''},
    alarms:{onAlarm:{addListener:listener=>{trigger=listener;}},create:async(name,options)=>{
      alarms.push({name,when:options.when});
      if(alarms.length===1)await firstWrite;
      else if(alarms.length===2)throw new Error('Synthetic loss of the replacement alarm acknowledgement.');
    }},
  };
  installPrivilegedExtensionServices(api,store,undefined,async(_,init)=>{
    const body=JSON.parse(String(init.body));
    submissions.push(body);
    if(submissions.length===1)return new Response(null,{status:503});
    return Response.json({ok:true,operationId:proof.operationId,phase:'SUCCEEDED',terminalAccepted:true,
      receiptDigest:'v2:'+await digest(canonicalOperationJson(body.result))});
  });
  const wait=async(check:()=>boolean|Promise<boolean>)=>{
    const timeout=performance.now()+2000;
    while(!await check()){
      assert.ok(performance.now()<timeout,'The background did not settle the expected alarm or receipt.');
      await nextTurn();
    }
  };
  await wait(()=>alarms.length===1);
  const sender:ExtensionSender={id:api.runtime.id,frameId:0,tab:{id:proof.scope.tabId,url:'https://perchance.org/fixture#edit'},
    documentId:proof.scope.documentId,url:'https://perchance.org/fixture#edit',origin:'https://perchance.org',documentLifecycle:'active'};
  const client=new BackgroundStateClient({...api.runtime,sendMessage:async message=>{
    for(const handler of handlers){const response=handler(message,sender);if(response)return response;}
  }},true);
  const result={operationId:proof.operationId,status:'SUCCEEDED',effectState:'VERIFIED',data:{synthetic:true}};
  await client.recordCompletion(journal,{...original,status:'SUCCEEDED',result,resultExpiresAt:700_000});
  const outboxKey=(await store.list()).find(key=>key.includes(':compat:completion:'))!;
  await wait(async()=>submissions.length===1&&(await store.get<{dueAt:number}>(outboxKey))?.dueAt===2000);
  assert.deepEqual(alarms,[{name:'perch-operation-completion',when:proof.deadlineMs}]);
  releaseFirstWrite();
  await wait(()=>alarms.length===3);
  assert.deepEqual(alarms.slice(1),[2000,2000].map(when=>({name:'perch-operation-completion',when})));
  now=2000;
  assert.ok(trigger);
  trigger({name:'perch-operation-completion'});
  await wait(async()=>(await store.get<{gatewayAcceptedAt?:number}>(journal))?.gatewayAcceptedAt===now);
  assert.deepEqual(submissions,[submissions[0],submissions[0]]);
  const command={type:MANAGER_CHANNEL,action:'status',requestId:crypto.randomUUID()};
  const response=(source:ExtensionSender)=>handlers.map(handler=>handler(command,source)).find(Boolean);
  assert.deepEqual(await response(sender),{ok:false,requestId:command.requestId,code:'SENDER_DENIED'});
  const owner=await response({id:api.runtime.id,frameId:0,url:'moz-extension://fixture/manager.html',
    origin:'moz-extension://fixture'}) as {completionTrace?:unknown;ok?:boolean};
  assert.equal(owner.ok,true);
  const exported=buildExtensionDebugReport({completionTrace:owner.completionTrace});
  const trace=exported.completionTrace as {events:{stage:string;causeCode:string|null}[]};
  assert.ok(trace.events.some(event=>event.stage==='ACK_PERSISTED'));
  assert.ok(trace.events.some(event=>event.causeCode==='SCOPE_HTTP_503'));
  assert.doesNotMatch(JSON.stringify(exported),/gateway\.test|original-document|original-grant|synthetic/);
});

test('REM-R14 completion outbox persists before send, rejects foreign writers, and replays only the original receipt on restart',async()=>{
  const store=new TestStore(),proof=verified(),generation=new LocalAuthorityGeneration();
  const journal=journalKey(proof),original=initial(proof);
  await store.set(journal,original);
  let now=1000,shouldAccept=0;
  const requests:{credential:string|null;body:unknown}[]=[];
  const result={operationId:proof.operationId,status:'SUCCEEDED',effectState:'VERIFIED',data:{synthetic:true}};
  const terminal={...original,status:'SUCCEEDED',result,resultExpiresAt:700_000};
  const send=async(url:string,options:RequestInit)=>{
    const body=JSON.parse(String(options.body));
    assert.equal(url,origin+'/api/v1/tab/completion');
    assert.equal(options.redirect,'error');
    requests.push({credential:new Headers(options.headers).get('authorization'),body});
    assert.ok((await store.list()).some(key=>key.includes(':compat:completion:')),'the receipt was durable before network delivery');
    if(shouldAccept===0)throw new Error('simulated lost response');
    return Response.json({ok:true,operationId:proof.operationId,phase:'SUCCEEDED',terminalAccepted:true,
      receiptDigest:shouldAccept===1?'v2:'+'0'.repeat(64):'v2:'+await digest(canonicalOperationJson(result))});
  };
  const first=new CompletionOutbox(store,send,()=>now);
  const registration=await first.reserve(proof,'tab-instance',origin,intent,legacy,generation.fence());
  assert.deepEqual(Object.keys(registration).sort(),['credentialDigest','documentDigest','intentDigest']);
  assert.deepEqual(await first.reserve(proof,'tab-instance',origin,intent,legacy,generation.fence()),registration);
  const outboxKey=(await store.list()).find(key=>key.includes(':compat:completion:'))!;
  assert.equal(classifyScopedKey(outboxKey,'get',proof.scope,now),'deny');
  assert.equal(classifyScopedKey(outboxKey,'get',{...proof.scope,epoch:6},now),'deny');
  assert.equal(journalOperationId(outboxKey),null);
  await assert.rejects(first.record(journal,proof.scope,terminal),{code:'SCOPE_DENIED'});
  await first.confirmStart({...proof,phase:'RUNNING'},intent,generation.fence());
  generation.invalidate();
  await assert.rejects(first.record(journal,{...proof.scope,documentId:'same-url-new-document'},terminal),{code:'SCOPE_DENIED'});
  await assert.rejects(first.record(journal,{...proof.scope,tabId:9},terminal),{code:'SCOPE_DENIED'});
  const queued=await first.record(journal,proof.scope,terminal);
  assert.equal(queued,outboxKey);
  await assert.rejects(first.record(journal,proof.scope,{...terminal,result:{...result,data:{synthetic:false}}}),{code:'SCOPE_DENIED'});
  assert.equal(requests.length,0);
  assert.deepEqual(await Promise.all([first.deliverRecorded(queued),first.drain()]),[2000,2000]);
  assert.equal(requests.length,1);
  assert.deepEqual(await store.get(journal),original);
  const restarted=new CompletionOutbox(store,send,()=>now);
  now=2000;shouldAccept=1;
  assert.equal(await restarted.drain(),4000);
  assert.deepEqual(await store.get(journal),original);
  now=4000;shouldAccept=2;
  assert.equal(await restarted.drain(),now+week);
  assert.equal(requests.length,3);
  assert.deepEqual(requests,[requests[0],requests[0],requests[0]]);
  assert.equal(await digest(requests[0]!.credential!.slice('Bearer '.length)),registration.credentialDigest);
  assert.deepEqual(await store.get(journal),{...terminal,gatewayAcceptedAt:4000});
  const summary=await store.get<{terminal?:unknown;acceptance:{receiptDigest:string}}>(outboxKey);
  assert.equal(summary?.terminal,undefined);
  assert.equal(summary?.acceptance.receiptDigest,'v2:'+await digest(canonicalOperationJson(result)));
  now+=week;
  assert.equal(await restarted.drain(),now+week);
  assert.ok(await store.get(outboxKey));
  // Model ordinary retention removing its exact already-acknowledged journal.
  await store.delete(journal);
  now+=week;
  assert.equal(await restarted.drain(),null);
  assert.equal(await store.get(outboxKey),undefined);
});

test('REM-R14 completion acknowledgement must identify exactly one receipt disposition',async()=>{
  for(const valid of [
    {terminalAccepted:true},
    {terminalAccepted:true,observationAccepted:false},
    {terminalAccepted:false,observationAccepted:true},
  ]){
    const store=new TestStore(),proof=verified(),generation=new LocalAuthorityGeneration();
    const journal=journalKey(proof),original=initial(proof);
    const result={operationId:proof.operationId,status:'SUCCEEDED',effectState:'VERIFIED',data:'original'};
    const terminal={...original,status:'SUCCEEDED',result,resultExpiresAt:700_000};
    const receiptDigest='v2:'+await digest(canonicalOperationJson(result));
    const replies:Record<string,unknown>[]=[
      {terminalAccepted:true,observationAccepted:true},
      {terminalAccepted:true,observationAccepted:null},
      {terminalAccepted:true,observationAccepted:'false'},
      {terminalAccepted:true,observationAccepted:0},
      {terminalAccepted:false,observationAccepted:false},
      {terminalAccepted:false},
      {observationAccepted:true},
      valid,
    ];
    let now=1000;
    const requests:{credential:string|null;body:unknown}[]=[];
    const send=async(_:string,init:RequestInit)=>{
      requests.push({credential:new Headers(init.headers).get('authorization'),body:JSON.parse(String(init.body))});
      const disposition=replies[requests.length-1];
      assert.ok(disposition,'No receipt may be delivered beyond its exact acknowledgement.');
      return Response.json({ok:true,operationId:proof.operationId,phase:'SUCCEEDED',receiptDigest,...disposition});
    };
    await store.set(journal,original);
    const first=new CompletionOutbox(store,send,()=>now);
    await first.reserve(proof,'tab-instance',origin,intent,legacy,generation.fence());
    await first.confirmStart({...proof,phase:'RUNNING'},intent,generation.fence());
    const key=await first.record(journal,proof.scope,terminal);
    generation.invalidate();
    for(let i=0;i<replies.length-1;i++){
      const restarted=new CompletionOutbox(store,send,()=>now);
      const due=now+Math.min(60_000,1000*2**i);
      assert.equal(await restarted.drain(),due);
      const retained=await store.get<{terminal:unknown;acceptance?:unknown;dueAt:number}>(key);
      assert.deepEqual(retained?.terminal,terminal);
      assert.equal(retained?.acceptance,undefined);
      assert.equal(retained?.dueAt,due);
      assert.deepEqual(await store.get(journal),original);
      const events=restarted.diagnostics().events;
      assert.ok(events.some(event=>event.stage==='FAILURE'&&event.causeCode==='INVALID_RESPONSE'));
      assert.ok(!events.some(event=>event.stage==='ACK_RECEIVED'||event.stage==='ACK_PERSISTED'));
      now=due;
    }
    const restarted=new CompletionOutbox(store,send,()=>now);
    // Exact canonical acceptance permits compaction. Observation acceptance
    // retains the submitted body but never makes it an ordinary terminal ACK.
    const canonical=valid.terminalAccepted;
    assert.equal(await restarted.drain(),canonical?now+week:null);
    assert.deepEqual(requests,Array(replies.length).fill(requests[0]));
    const retained=await store.get<{terminal?:unknown;acceptance:{receiptDigest:string;terminalAccepted:boolean}}>(key);
    assert.equal(retained?.acceptance.receiptDigest,receiptDigest);
    assert.equal(retained?.acceptance.terminalAccepted,canonical);
    assert.deepEqual(retained?.terminal,canonical?undefined:terminal);
    assert.deepEqual(await store.get(journal),canonical?{...terminal,gatewayAcceptedAt:now}:terminal);
    assert.ok(restarted.diagnostics().events.some(event=>event.stage==='ACK_PERSISTED'&&event.receiptId===receiptDigest));
  }
});

test('REM-R14 restart records UNKNOWN only when the durable start preceded the original deadline',async t=>{
  for(const started of [false,true])await t.test(started?'confirmed execution':'unconfirmed start',async()=>{
    const store=new TestStore(),proof=verified(),generation=new LocalAuthorityGeneration();
    const journal=journalKey(proof);
    await store.set(journal,initial(proof));
    let now=1000;
    const phases:string[]=[];
    const send=async(_:string,init:RequestInit)=>{
      const {phase,result}=JSON.parse(String(init.body));
      assert.equal(result.effectState,started?'POSSIBLE':'NONE');
      phases.push(phase);
      return Response.json({ok:true,operationId:proof.operationId,phase,terminalAccepted:true,
        receiptDigest:'v2:'+await digest(canonicalOperationJson(result))});
    };
    const first=new CompletionOutbox(store,send,()=>now);
    await first.reserve(proof,'tab-instance',origin,intent,legacy,generation.fence());
    if(started)await first.confirmStart({...proof,phase:'RUNNING'},intent,generation.fence());
    const restarted=new CompletionOutbox(store,send,()=>now);
    assert.equal(await restarted.drain(),proof.deadlineMs);
    assert.deepEqual(phases,[]);
    now=proof.deadlineMs;
    assert.equal(await restarted.drain(),now);
    assert.equal(await restarted.drain(),started?proof.deadlineMs+completionLifetimeMs:now+week);
    assert.deepEqual(phases,[started?'UNKNOWN':'CANCELLED']);
    assert.equal((await store.get<{status:string}>(journal))?.status,phases[0]);
    if(started){
      const current=await store.get(journal);
      now=proof.deadlineMs+completionLifetimeMs;
      assert.equal(await restarted.drain(),null);
      const key=journal.replace(':operation:',':compat:completion:');
      const settled=await store.get<{version:number;lateReserve?:string}>(key);
      assert.equal(settled?.lateReserve,undefined);
      assert.equal(settled?.version,1);
      assert.deepEqual(await store.get(journal),current);
    }
  });
});

test('REM-R14 original document can deliver a later verified receipt without replacing recovery evidence',async()=>{
  const store=new TestStore(),proof=verified(),generation=new LocalAuthorityGeneration();
  const journal=journalKey(proof),original=initial(proof);
  const segment={sequence:0,kind:'source-publication',digest:'a'.repeat(64)};
  const started={...original,segments:[segment]};
  let now=1000,acceptLate=false;
  const messages:{credential:string|null;body:Record<string,unknown>}[]=[];
  const send=async(_:string,init:RequestInit)=>{
    const body=JSON.parse(String(init.body)) as Record<string,unknown>;
    messages.push({credential:new Headers(init.headers).get('authorization'),body});
    if(body.phase==='SUCCEEDED'&&!acceptLate)return Response.json({code:'EVIDENCE_CAPACITY'},{status:429});
    return Response.json({ok:true,operationId:proof.operationId,phase:body.phase,
      terminalAccepted:body.phase==='UNKNOWN',observationAccepted:body.phase==='SUCCEEDED',
      receiptDigest:'v2:'+await digest(canonicalOperationJson(body.result))});
  };
  const outbox=new CompletionOutbox(store,send,()=>now);
  await store.set(journal,original);
  await outbox.reserve(proof,'tab-instance',origin,intent,legacy,generation.fence());
  const key=journal.replace(':operation:',':compat:completion:');
  const reservation=await store.get<{version:number;lateReserve?:string}>(key);
  assert.equal(reservation?.version,2);
  assert.ok(reservation?.lateReserve&&reservation.lateReserve.length>=384*1024);
  await outbox.confirmStart({...proof,phase:'RUNNING'},intent,generation.fence());
  await store.set(journal,started);
  generation.invalidate();
  now=proof.deadlineMs;
  assert.equal(await outbox.drain(),now);
  assert.equal(await outbox.drain(),proof.deadlineMs+completionLifetimeMs);
  const recovered=await store.get(journal);
  assert.equal((recovered as {status:string}).status,'UNKNOWN');

  const result={operationId:proof.operationId,status:'SUCCEEDED',effectState:'VERIFIED',data:{fixture:'verified'}};
  const late={...started,status:result.status,result,resultExpiresAt:now+600_000};
  await assert.rejects(outbox.record(journal,{...proof.scope,documentId:'new-document'},late),{code:'SCOPE_DENIED'});
  await assert.rejects(outbox.record(journal,proof.scope,{...late,segments:[{...segment,digest:'b'.repeat(64)}]}),{code:'SCOPE_DENIED'});
  assert.equal(await outbox.record(journal,proof.scope,late),key);
  assert.equal(await outbox.record(journal,proof.scope,late),key);
  await assert.rejects(outbox.record(journal,proof.scope,{...late,result:{...result,data:{fixture:'other'}}}),{code:'SCOPE_DENIED'});
  type Retained={lateReserve?:string;terminal:unknown;late:{terminal:unknown;acceptance?:{terminalAccepted:boolean}}};
  const queued=await store.get<Retained>(key);
  assert.equal(queued?.lateReserve,undefined);
  assert.deepEqual(queued?.terminal,recovered);
  assert.deepEqual(queued?.late.terminal,late);
  assert.equal(await outbox.drain(),now+1000);
  assert.equal((await store.get<Retained>(key))?.late.acceptance,undefined);
  const restarted=new CompletionOutbox(store,send,()=>now);
  now+=1000;
  acceptLate=true;
  assert.equal(await restarted.drain(),null);
  assert.equal(await restarted.record(journal,proof.scope,late),key);
  assert.deepEqual(await store.get(journal),recovered);
  assert.equal((await store.get<Retained>(key))?.late.acceptance?.terminalAccepted,false);
  assert.equal(messages.length,3);
  assert.deepEqual(messages[2],messages[1]);
  assert.equal(messages[0]?.credential,messages[2]?.credential);
  assert.deepEqual(messages.map(entry=>entry.body.phase),['UNKNOWN','SUCCEEDED','SUCCEEDED']);
});

test('REM-R66 background trace distinguishes receipt capacity, invalid acknowledgement and exact acceptance',async()=>{
  const store=new TestStore(),proof=verified(),generation=new LocalAuthorityGeneration();
  const journal=journalKey(proof),original=initial(proof);
  let now=1000,attempt=0;
  const result={operationId:proof.operationId,status:'SUCCEEDED',effectState:'VERIFIED',data:'PRIVATE_RECEIPT'};
  const receiptDigest='v2:'+await digest(canonicalOperationJson(result));
  const outbox=new CompletionOutbox(store,async()=>{
    attempt++;
    if(attempt===1)return Response.json({code:'EVIDENCE_CAPACITY',message:'PRIVATE_BODY'},{status:429});
    return Response.json({ok:true,operationId:proof.operationId,phase:'SUCCEEDED',terminalAccepted:true,
      receiptDigest:attempt===2?'v2:'+'f'.repeat(64):receiptDigest,credential:'PRIVATE_CREDENTIAL'});
  },()=>now);
  await store.set(journal,original);
  await outbox.reserve(proof,'tab-instance',origin,intent,legacy,generation.fence());
  await outbox.confirmStart({...proof,phase:'RUNNING'},intent,generation.fence());
  const requestId=crypto.randomUUID();
  await outbox.record(journal,proof.scope,{...original,status:'SUCCEEDED',result,resultExpiresAt:700_000},requestId);
  now=(await outbox.drain())!;
  now=(await outbox.drain())!;
  await outbox.drain();
  const trace=outbox.diagnostics();
  assert.deepEqual(trace.events.map(event=>[event.stage,event.causeCode]),[
    ['INTENT_PERSISTED',null],['EXECUTION_STARTED',null],['TERMINAL_PERSISTED',null],
    ['FAILURE','EVIDENCE_CAPACITY'],['TERMINAL_DELIVERED',null],['FAILURE','INVALID_RESPONSE'],
    ['TERMINAL_DELIVERED',null],['ACK_RECEIVED',null],['ACK_PERSISTED',null],
  ]);
  assert.ok(trace.events.every(event=>event.operationId===proof.operationId&&event.sessionGeneration===proof.scope.epoch));
  assert.equal(trace.events[2]?.requestId,requestId);
  const accepted=trace.events.filter(event=>event.receiptId!==null);
  assert.deepEqual(accepted.map(event=>event.receiptId),[receiptDigest,receiptDigest]);
  assert.doesNotMatch(JSON.stringify(trace),/PRIVATE_|original-document|original-grant|gateway\.test/);
  assert.equal((await store.get<{gatewayAcceptedAt:number}>(journal))?.gatewayAcceptedAt,now);
});

test('REM-R14 a full delivery page of contradictory records cannot starve independent completions',async()=>{
  const store=new TestStore(),generation=new LocalAuthorityGeneration(),initialProof=verified();
  let now=1000;
  const sent:string[]=[];
  const send=async(_:string,init:RequestInit)=>{
    const body=JSON.parse(String(init.body));
    sent.push(body.operationId);
    return Response.json({ok:true,operationId:body.operationId,phase:'SUCCEEDED',terminalAccepted:true,
      receiptDigest:'v2:'+await digest(canonicalOperationJson(body.result))});
  };
  const first=new CompletionOutbox(store,send,()=>now),originals=new Map<string,unknown>();
  for(let i=0;i<8;i++){
    const proof={...initialProof,operationId:'11111111-1111-4111-8111-'+String(i).padStart(12,'0')};
    const journal=journalKey(proof),row=initial(proof);
    await store.set(journal,row);
    await first.reserve(proof,'tab-instance',origin,intent,legacy,generation.fence());
    const inconsistent={...row,segments:[{sequence:0,kind:'source-publication',digest:'a'.repeat(64)}]};
    await store.set(journal,inconsistent);
    originals.set(journal,inconsistent);
  }
  const valid={...initialProof,operationId:'11111111-1111-4111-8111-000000000008'};
  const journal=journalKey(valid),row=initial(valid);
  await store.set(journal,row);
  await first.reserve(valid,'tab-instance',origin,intent,legacy,generation.fence());
  await first.confirmStart({...valid,phase:'RUNNING'},intent,generation.fence());
  await first.record(journal,valid.scope,{...row,status:'SUCCEEDED',resultExpiresAt:700_000,
    result:{operationId:valid.operationId,status:'SUCCEEDED',effectState:'VERIFIED'}});
  now=initialProof.deadlineMs;
  assert.equal(await first.drain(),1000);
  assert.equal(sent.length,0);
  const restarted=new CompletionOutbox(store,send,()=>now);
  assert.equal(await restarted.drain(),now+week);
  assert.deepEqual(sent,[valid.operationId]);
  for(const [key,evidence] of originals){
    assert.deepEqual(await store.get(key),evidence);
    const completion=key.replace(':operation:',':compat:completion:');
    const retained=await store.get<{dueAt:number;terminal?:unknown;reserve?:string}>(completion);
    assert.equal(retained?.dueAt,Number.MAX_SAFE_INTEGER);
    assert.equal(retained?.terminal,undefined);
    assert.ok(retained?.reserve);
  }
});

test('REM-R14 restart preserves independently confirmed effects from the original running journal',async t=>{
  for(const kind of ['post','group','unconfirmed'] as const)await t.test(kind,async()=>{
    const store=new TestStore(),generation=new LocalAuthorityGeneration();
    const proof={...verified(),tool:kind==='group'?'batch':'fetch_url'};
    const journal=journalKey(proof),original=initial(proof);
    await store.set(journal,original);
    let now=1000;
    const receipts:Record<string,unknown>[]=[];
    const send=async(_:string,init:RequestInit)=>{
      const {phase,result}=JSON.parse(String(init.body));
      receipts.push(result);
      return Response.json({ok:true,operationId:proof.operationId,phase,terminalAccepted:true,
        receiptDigest:'v2:'+await digest(canonicalOperationJson(result))});
    };
    const first=new CompletionOutbox(store,send,()=>now);
    await first.reserve(proof,'tab-instance',origin,intent,legacy,generation.fence());
    if(kind!=='unconfirmed')await first.confirmStart({...proof,phase:'RUNNING'},intent,generation.fence());
    const observed=kind==='group'?{...original,segments:[{sequence:0,kind:'source-publication',digest:'a'.repeat(64)}],
      steps:[{index:0,stepId:proof.operationId+':0',tool:'write',status:'STAGED',effectState:'NONE',
        paths:[{path:'scratch/fixture',outcome:'STAGED'}]}],
      batchPublications:[{sequence:0,firstStep:0,stepCount:1,state:'COMMITTED_VERIFIED',committed:[0],uncertain:[]}]}:
      {...original,segments:[{sequence:0,kind:'public-post',digest:'a'.repeat(64)}],postResponse:{sequence:0,status:202}};
    await store.set(journal,observed);
    generation.invalidate();
    now=proof.deadlineMs;
    const restarted=new CompletionOutbox(store,send,()=>now);
    if(kind==='unconfirmed'){
      assert.equal(await restarted.drain(),null);
      assert.equal(receipts.length,0);
      assert.deepEqual(await store.get(journal),observed);
      return;
    }
    for(const [status,effectState,code] of [['REJECTED','NONE','PROVIDER_REJECTED'],['CANCELLED','NONE','CANCELLED'],
      ['UNKNOWN','POSSIBLE','EFFECT_UNKNOWN'],['SUCCEEDED','NONE',null]]){
      const result={operationId:proof.operationId,status,effectState,...(code?{error:{
        code,message:'Synthetic weaker completion.',retryable:false,recovery:'Keep the original receipt.',
      }}:{})};
      await assert.rejects(restarted.record(journal,proof.scope,{...observed,status,result,resultExpiresAt:now+600_000}),
        {code:'SCOPE_DENIED'});
      assert.deepEqual(await store.get(journal),observed);
    }
    assert.equal(await restarted.drain(),now);
    assert.equal(receipts.length,0);
    assert.equal(await restarted.drain(),proof.deadlineMs+completionLifetimeMs);
    assert.equal(await restarted.drain(),proof.deadlineMs+completionLifetimeMs);
    assert.equal(receipts.length,1);
    assert.equal(receipts[0]!.status,'PARTIAL');
    assert.equal(receipts[0]!.effectState,'PARTIAL');
    assert.deepEqual(receipts[0]!.data,kind==='post'?{postResponse:{status:202}}:undefined);
    assert.deepEqual(await store.get(journal),{...observed,status:'PARTIAL',result:receipts[0],resultExpiresAt:now+600_000});
  });
});

test('REM-R14 a lost background acknowledgement retries only the identical stored receipt',async()=>{
  const store=new TestStore(),proof=verified(),generation=new LocalAuthorityGeneration();
  const journal=journalKey(proof),original=initial(proof);
  await store.set(journal,original);
  let deliveries=0;
  const outbox=new CompletionOutbox(store,async(_,init)=>{
    deliveries++;
    const {phase,result}=JSON.parse(String(init.body));
    return Response.json({ok:true,operationId:proof.operationId,phase,terminalAccepted:true,
      receiptDigest:'v2:'+await digest(canonicalOperationJson(result))});
  },()=>1000);
  await outbox.reserve(proof,'tab-instance',origin,intent,legacy,generation.fence());
  await outbox.confirmStart({...proof,phase:'RUNNING'},intent,generation.fence());
  const terminal={...original,status:'SUCCEEDED',resultExpiresAt:700_000,
    result:{operationId:proof.operationId,status:'SUCCEEDED',effectState:'VERIFIED',data:{synthetic:true}}};
  const requests:{id:string;terminal:unknown}[]=[];
  const runtime:ExtensionRuntime={id:'fixture',onMessage:{addListener:()=>undefined},sendMessage:async value=>{
    const request=value as {requestId:string;journalKey:string;terminal:unknown;action:string};
    assert.equal(request.action,'record');
    requests.push({id:request.requestId,terminal:structuredClone(request.terminal)});
    let key:string;
    try {key=await outbox.record(request.journalKey,proof.scope,request.terminal);}
    catch(error){return {ok:false,requestId:request.requestId,code:(error as {code:string}).code};}
    if(requests.length===1){
      assert.deepEqual((await store.get<{terminal:unknown}>(key))?.terminal,terminal);
      await outbox.deliverRecorded(key);
      assert.equal((await store.get<{terminal?:unknown}>(key))?.terminal,undefined);
      throw new Error('Lost acknowledgement after durable append and acceptance.');
    }
    await outbox.deliverRecorded(key);
    return {ok:true,requestId:request.requestId};
  }};
  const client=new BackgroundStateClient(runtime,true);
  await client.recordCompletion(journal,terminal);
  assert.equal(requests.length,2);
  assert.notEqual(requests[0]!.id,requests[1]!.id);
  assert.deepEqual(requests.map(request=>request.terminal),[terminal,terminal]);
  await assert.rejects(client.recordCompletion(journal,{...terminal,result:{...terminal.result,data:{changed:true}}}),{code:'SCOPE_DENIED'});
  await assert.rejects(client.recordCompletion(journal,{...terminal,resultExpiresAt:terminal.resultExpiresAt+1}),{code:'SCOPE_DENIED'});
  assert.equal(requests.length,4);
  assert.equal(deliveries,1);
  assert.deepEqual(await store.get(journal),{...terminal,gatewayAcceptedAt:1000});
});
