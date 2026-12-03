import assert from 'node:assert/strict';
import test from 'node:test';
import {CompletionOutbox} from '../../apps/extension/src/completion-outbox.js';
import {MemoryStore} from '../../apps/extension/src/storage.js';
import {LocalAuthorityGeneration} from '../../apps/extension/src/local-authority.js';
import {classifyScopedKey,type VerifiedOperationJournal} from '../../apps/extension/src/storage-scope.js';
import {journalKey,journalOperationId} from '../../apps/extension/src/operation-journal-access.js';
import {digest} from '../../apps/extension/src/native-types.js';
import {canonicalOperationJson} from '../../packages/contracts/src/canonical-operation.js';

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
    assert.equal(await restarted.drain(),started?null:now+week);
    assert.deepEqual(phases,[started?'UNKNOWN':'CANCELLED']);
    assert.equal((await store.get<{status:string}>(journal))?.status,phases[0]);
  });
});
