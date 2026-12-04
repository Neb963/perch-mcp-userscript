import { test } from "node:test";
import assert from "node:assert/strict";
import { BrowserError,bytesToBase64,digest,utf8 } from "../../apps/extension/src/native-types.js";
import { BoundObjectStore,inspectBoundStage,resolveBindingStorage } from "../../apps/extension/src/binding-storage.js";
import { acknowledgeHistoricalStage } from '../../apps/extension/src/historical-recovery.js';
import { ExtensionActivation } from "../../apps/extension/src/activation.js";
import { MemoryStore } from "../../apps/extension/src/storage.js";
import { installExtensionRecoveryReader,RECOVERY_CHANNEL } from "../../apps/extension/src/recovery-handler.js";
import type { ExtensionSender } from "../../apps/extension/src/state-broker.js";
import type { OperatorRuntime } from "../../apps/extension/src/activation-handler.js";
import {CompletionOutbox} from '../../apps/extension/src/completion-outbox.js';
import {LocalAuthorityGeneration} from '../../apps/extension/src/local-authority.js';
import {journalKey} from '../../apps/extension/src/operation-journal-access.js';
import type {VerifiedOperationJournal} from '../../apps/extension/src/storage-scope.js';
import {canonicalOperationJson} from '../../packages/contracts/src/canonical-operation.js';

const installation="aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const journalId="bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb";
const scopePrefix="perch:binding-v2:"+installation+":workspaceA:3:5:"+
  "b".repeat(64)+":epoch:7";
const sender:ExtensionSender={
  id:"perch-mcp@neb963.local",frameId:0,
  url:"moz-extension://special/manager.html",origin:"moz-extension://special",
};
function fixture(readNative?:import("../../apps/extension/src/native-recovery-proof.js").NativeRecoveryReader){
  const store=new MemoryStore();
  const listeners:Array<(message:unknown,sender:ExtensionSender)=>Promise<unknown>|undefined>=[];
  const runtime:OperatorRuntime={
    id:sender.id!,getURL:path=>"moz-extension://special/"+path,
    onMessage:{addListener:handler=>{listeners.push(handler);}},
  };
  const activation=new ExtensionActivation(store);
  installExtensionRecoveryReader(runtime,store,activation,readNative,new CompletionOutbox(store));
  const send=async(message:unknown,by:ExtensionSender=sender)=>{
    for(const listener of listeners){
      const result=listener(message,by);
      if(result!==undefined)return result as Promise<Record<string,any>>;
    }
    throw new Error("NO_HANDLER");
  };
  return {store,send,activation};
}
const requestId="cccccccc-cccc-4ccc-8ccc-cccccccccccc";
test("operator manager can list and inspect historical Holds without exposing raw source",async()=>{
  const h=fixture();
  await h.store.set("perch:installation-id",installation);
  await h.store.set(scopePrefix+":journal:"+journalId,{
    id:journalId,state:"UNKNOWN",paths:["main.pjs"],baseRevision:"base",
    secret:"DO_NOT_EXPOSE_SOURCE",createdAt:1,
  });
  await h.store.set(scopePrefix+":root:checkpoint:"+journalId,{opaque:"CHECKPOINT_BYTES"});
  const listed=await h.send({type:RECOVERY_CHANNEL,action:"list",requestId});
  assert.equal(listed.ok,true);
  assert.equal(listed.scopes.length,1);
  assert.equal(listed.scopes[0].workspaceId,"workspaceA");
  assert.equal(listed.scopes[0].epoch,7);
  const inspected=await h.send({type:RECOVERY_CHANNEL,action:"inspect",
    scopeId:listed.scopes[0].id,requestId});
  assert.equal(inspected.ok,true);
  assert.equal(inspected.readOnly,true);
  assert.equal(inspected.journals[0].state,"UNKNOWN");
  assert.equal(inspected.checkpoints,1);
  assert.doesNotMatch(JSON.stringify({listed,inspected}),/DO_NOT_EXPOSE_SOURCE|CHECKPOINT_BYTES/);
  assert.equal((await h.store.list()).length,3);
});
test("page, foreign extension or wrong manager frame cannot enumerate historical data",async()=>{
  const h=fixture();
  await h.store.set("perch:installation-id",installation);
  await h.store.set(scopePrefix+":journal:"+journalId,{
    id:journalId,state:"PARTIAL",paths:["index.html"],baseRevision:"base",
  });
  const input={type:RECOVERY_CHANNEL,action:"list",requestId};
  for(const alien of [
    {...sender,id:"other"},{...sender,frameId:2},
    {...sender,url:"https://perchance.org/generator"},
    {...sender,origin:"https://perchance.org"},
  ]){
    assert.equal((await h.send(input,alien)).code,"SENDER_DENIED");
  }
  for(const bad of [
    {...input,action:"delete"},
    {...input,action:"set",key:scopePrefix+":journal:"+journalId,value:null},
    {...input,scopeId:"foreign"},
    {...input,action:"inspect",scopeId:"unknown"},
  ])assert.equal((await h.send(bad)).ok,false);
  assert.ok(await h.store.get(scopePrefix+":journal:"+journalId));
});

test("offline operator export selects exact historical scope, fingerprints records and excludes signing keys",async()=>{
  const h=fixture();await h.store.set("perch:installation-id",installation);
  const prefix=scopePrefix.replace(":epoch:7",":epoch:1");
  const key=prefix+":journal:"+journalId;
  const original={id:journalId,state:"UNKNOWN",paths:["main.pjs"],baseRevision:"base"};
  await h.store.set(key,original);
  const operationKey=prefix+":operation:"+crypto.randomUUID();
  const operation={operationId:operationKey.slice(operationKey.lastIndexOf(":")+1),epoch:1,status:"UNKNOWN",result:{effectState:"POSSIBLE"}};
  await h.store.set(operationKey,operation);
  await h.store.set(prefix+":compat:backup-signing-key:"+installation,"SECRET_SIGNER");
  await h.store.set("perch:pairing",{executionCredential:"SECRET_PAIRING"});
  await h.store.set(scopePrefix+":journal:"+journalId,{...original,state:"PARTIAL"});
  const ambiguous="perch:workspace:workspaceA:journal:"+journalId;
  const foreign=prefix.replace(installation,"foreign-installation")+":journal:"+journalId;
  const oldAssignment=prefix.replace(":workspaceA:3:5:",":workspaceA:2:5:")+":journal:"+journalId;
  await h.store.set(ambiguous,{id:journalId,secret:"AMBIGUOUS_ORIGINAL"});
  await h.store.set(foreign,{id:journalId,secret:"FOREIGN_INSTALLATION"});
  await h.store.set(oldAssignment,{...original,state:"PARTIAL"});
  const listed=await h.send({type:RECOVERY_CHANNEL,action:"list",requestId});
  const selected=listed.scopes.find((scope:{epoch:number;assignmentGeneration:number})=>scope.epoch===1&&scope.assignmentGeneration===3);
  const input={type:RECOVERY_CHANNEL,action:"export",requestId,scopeId:selected.id};
  const exported=await h.send(input);
  assert.equal(exported.ok,true);assert.equal(exported.scopeId,selected.id);
  assert.equal(exported.sha256,await digest(exported.archive));
  const body=JSON.parse(exported.archive);
  assert.deepEqual(body.records,[{key,row:original,sha256:await digest(JSON.stringify(original))},
    {key:operationKey,row:operation,sha256:await digest(JSON.stringify(operation))}]);
  assert.doesNotMatch(exported.archive,/SECRET_SIGNER|SECRET_PAIRING|PARTIAL|AMBIGUOUS_ORIGINAL|FOREIGN_INSTALLATION/);
  assert.equal(listed.scopes.length,3);
  assert.deepEqual(await h.store.get(ambiguous),{id:journalId,secret:"AMBIGUOUS_ORIGINAL"});
  assert.deepEqual(await h.store.get(foreign),{id:journalId,secret:"FOREIGN_INSTALLATION"});
  assert.deepEqual(await h.store.get(oldAssignment),{...original,state:"PARTIAL"});
  assert.equal((await h.send(input,{...sender,url:"https://perchance.org/gen"})).code,"SENDER_DENIED");
  assert.equal((await h.send({...input,scopeId:"a".repeat(64)})).code,"FILE_NOT_FOUND");
  assert.equal((await h.send({...input,key})).code,"INVALID_INPUT");
  assert.equal(await h.store.get(prefix+":compat:backup-signing-key:"+installation),"SECRET_SIGNER");
});

test('REM-R15 only the operator can export the original unacknowledged late body',async()=>{
  const h=fixture(),authority=new LocalAuthorityGeneration();
  await h.store.set('perch:installation-id',installation);
  const proof:VerifiedOperationJournal={operationId:crypto.randomUUID(),grantId:'original-grant',deadlineMs:60_000,
    tool:'write',phase:'DISPATCHED',mayProgress:true,terminalDigest:null,
    scope:{installationId:installation,pairingInstanceId:crypto.randomUUID(),workspaceId:'workspaceA',
      connectorId:'connector',assignmentGeneration:3,bindingGeneration:5,bindingRevision:1,epoch:7,
      nativeIdentityDigest:'b'.repeat(64),permissions:['WRITE_SOURCE'],tabId:8,documentId:'original-document',
      expiresAt:Number.MAX_SAFE_INTEGER}};
  const journal=journalKey(proof),legacy='c'.repeat(64),intent='v2:'+'d'.repeat(64);
  const original={operationId:proof.operationId,tool:proof.tool,epoch:proof.scope.epoch,deadlineMs:proof.deadlineMs,
    digest:legacy,createdAt:100,status:'RUNNING',segments:[],steps:[]};
  await h.store.set(journal,original);
  let now=1000,credential='';
  const outbox=new CompletionOutbox(h.store,async(_url,init)=>{
    credential=new Headers(init.headers).get('authorization')??'';
    const body=JSON.parse(String(init.body));
    if(body.phase==='SUCCEEDED')return Response.json({code:'EVIDENCE_CAPACITY'},{status:429});
    return Response.json({ok:true,operationId:proof.operationId,phase:'UNKNOWN',terminalAccepted:true,
      receiptDigest:'v2:'+await digest(canonicalOperationJson(body.result))});
  },()=>now);
  await outbox.reserve(proof,'tab-instance','https://gateway.test',intent,legacy,authority.fence());
  await outbox.confirmStart({...proof,phase:'RUNNING'},intent,authority.fence());
  authority.invalidate();
  now=proof.deadlineMs;
  await outbox.drain();
  await outbox.drain();
  const late={...original,status:'SUCCEEDED',resultExpiresAt:now+600_000,
    result:{operationId:proof.operationId,status:'SUCCEEDED',effectState:'VERIFIED',data:'synthetic verified receipt'}};
  const pending=await outbox.record(journal,proof.scope,late);
  await outbox.drain();
  const before=await h.store.get<{late:{acceptance?:unknown;terminal:unknown}}>(pending);
  assert.equal(before?.late.acceptance,undefined);
  const command={type:RECOVERY_CHANNEL,action:'export',requestId:crypto.randomUUID(),scopeId:await digest(scopePrefix)};
  const foreign=await h.send(command,{...sender,url:'https://perchance.org/fixture'});
  assert.equal(foreign.code,'SENDER_DENIED');
  const exported=await h.send(command);
  assert.equal(exported.ok,true);
  const archive=JSON.parse(exported.archive) as {records:Array<{key:string;row:unknown;sha256:string}>};
  assert.deepEqual(archive.records.find(row=>row.key===pending),{key:pending,row:before,sha256:await digest(JSON.stringify(before))});
  assert.deepEqual(before?.late.terminal,late);
  assert.deepEqual(await h.store.get(pending),before);
  assert.equal(credential.startsWith('Bearer '),true);
  assert.equal(exported.archive.includes(credential.slice('Bearer '.length)),false);
  assert.equal(exported.archive.includes('perch:extension:completion-signing-v1'),false);
});

test('REM-R09 Setup compares the exact original terminal journal without exposing or altering it',async()=>{
  const h=fixture(),authority=new LocalAuthorityGeneration();
  await h.store.set('perch:installation-id',installation);
  const proof:VerifiedOperationJournal={operationId:crypto.randomUUID(),grantId:'original-grant',deadlineMs:60_000,
    tool:'read',phase:'DISPATCHED',mayProgress:true,terminalDigest:null,
    scope:{installationId:installation,pairingInstanceId:crypto.randomUUID(),workspaceId:'workspaceA',
      connectorId:'connector',assignmentGeneration:3,bindingGeneration:5,bindingRevision:1,epoch:7,
      nativeIdentityDigest:'b'.repeat(64),permissions:['READ_SOURCE'],tabId:8,documentId:'original-document',
      expiresAt:Number.MAX_SAFE_INTEGER}};
  const journal=journalKey(proof),legacy='c'.repeat(64),intent='v2:'+'d'.repeat(64);
  const initial={operationId:proof.operationId,tool:proof.tool,epoch:proof.scope.epoch,deadlineMs:proof.deadlineMs,
    digest:legacy,createdAt:100,status:'RUNNING',segments:[],steps:[]};
  await h.store.set(journal,initial);
  const result={operationId:proof.operationId,status:'UNKNOWN',effectState:'POSSIBLE',
    error:{code:'EFFECT_UNKNOWN',message:'PRIVATE SYNTHETIC READ BODY',retryable:false,recovery:'Inspect the receipt.'}};
  const receiptDigest='v2:'+await digest(canonicalOperationJson(result));
  const outbox=new CompletionOutbox(h.store,async()=>Response.json({
    ok:true,operationId:proof.operationId,phase:'UNKNOWN',terminalAccepted:true,receiptDigest,
  }),()=>1000);
  const registration=await outbox.reserve(proof,'tab-instance','https://gateway.test',intent,legacy,authority.fence());
  await outbox.confirmStart({...proof,phase:'RUNNING'},intent,authority.fence());
  const segments=[{kind:'read-view',sequence:0,digest:'a'.repeat(64)}];
  await h.store.set(journal,{...initial,segments});
  const terminal={...initial,status:'UNKNOWN',result,resultExpiresAt:601_000,segments};
  const key=await outbox.record(journal,proof.scope,terminal);
  await outbox.drain();
  const command={type:RECOVERY_CHANNEL,action:'inspect',requestId,scopeId:await digest(scopePrefix)};
  const stored=await h.store.get<Record<string,unknown>>(key);
  assert.ok(stored);
  const observed=await h.send(command);
  assert.deepEqual(observed.operationJournalWitnesses,[{
    operationId:proof.operationId,tool:'read',phase:'UNKNOWN',deadlineMs:proof.deadlineMs,receiptDigest,
    browserIntentDigest:intent,browserDocumentDigest:registration.documentDigest,
    segmentCount:1,segmentDigest:'v2:'+await digest(canonicalOperationJson(segments)),
  }]);
  assert.doesNotMatch(JSON.stringify(observed),/PRIVATE SYNTHETIC READ BODY|gateway\.test|credentialDigest|legacyIntentDigest/);
  assert.deepEqual(await h.store.get(key),stored);
  assert.equal((await h.send(command,{...sender,url:'https://perchance.org/fixture'})).code,'SENDER_DENIED');
  for(let n=0;n<17;n++)await h.store.set(scopePrefix+':compat:completion:'+crypto.randomUUID(),{unverified:true});
  assert.equal((await h.send(command)).operationJournalWitnessesTruncated,true);
  const exact={...command,operationId:proof.operationId};
  assert.deepEqual((await h.send(exact)).operationJournalWitnesses,observed.operationJournalWitnesses);
  assert.equal((await h.send({...exact,operationId:'invalid'})).code,'INVALID_INPUT');

  const mutation={...terminal,segments:[{...segments[0],kind:'source-publication'}]};
  await h.store.set(key,{...stored,terminal:mutation,terminalDigest:await digest(JSON.stringify(mutation))});
  assert.deepEqual((await h.send(exact)).operationJournalWitnesses,[]);
  await h.store.set(key,stored);
  const signer='perch:extension:completion-signing-v1';
  await h.store.delete(signer);
  assert.deepEqual((await h.send(exact)).operationJournalWitnesses,[]);
  assert.equal(await h.store.get(signer),undefined);
  assert.deepEqual(await h.store.get(key),stored);
});

test("only the operator manager can export exact quarantined legacy attachments including crash-stage chunks",async()=>{
  const h=fixture();
  const id="11111111-1111-4111-8111-111111111111";
  const other="22222222-2222-4222-8222-222222222222";
  const generation="33333333-3333-4333-8333-333333333333";
  const prefix="perch:artifacts:";
  const retained=[
    ["perch:artifact:"+id,{id,workspaceId:"unverified",expiresAt:1}],
    [prefix+"pending:"+id+":"+generation,{phase:"PUBLISHING"}],
    [prefix+"blob:"+id+":"+generation+":0","QVRUQUNITUVOVA=="],
  ] as const;
  for(const [key,value] of retained)await h.store.set(key,value);
  await h.store.set(prefix+"blob:"+other+":"+generation+":1","OTHER_ATTACHMENT");
  await h.store.set(prefix+"foreign:invalid","MALFORMED_EVIDENCE");
  await h.store.set("perch:pairing",{executionCredential:"UNRELATED_CREDENTIAL"});
  await h.store.set(scopePrefix+":compat:artifact:"+id,"SCOPED_ATTACHMENT");
  const original=await Promise.all((await h.store.list()).sort().map(async key=>[key,await h.store.get(key)]));
  const input={type:RECOVERY_CHANNEL,requestId,action:"legacy-artifact-list"};
  const listed=await h.send(input);
  assert.equal(listed.ok,true);
  assert.equal(listed.inventory.length,3);
  const selected=listed.inventory.find((scope:{artifactId:string|null})=>scope.artifactId===id);
  assert.deepEqual({...selected,scopeId:undefined},{scopeId:undefined,artifactId:id,records:3,chunks:1,
    pendingGenerations:1,metadataPresent:true,manifestPresent:false});
  assert.doesNotMatch(JSON.stringify(listed),/QVRUQUNITUVOVA|unverified|UNRELATED_CREDENTIAL/);
  const exportRequest={...input,action:"legacy-artifact-export",scopeId:selected.scopeId};
  const exported=await h.send(exportRequest);
  assert.equal(exported.ok,true);
  assert.equal(exported.sha256,await digest(exported.archive));
  const archive=JSON.parse(exported.archive);
  assert.equal(archive.ownership,"UNVERIFIED");
  assert.deepEqual(archive.records,await Promise.all(retained.map(async ([key,row])=>({key,row,
    sha256:await digest(JSON.stringify(row))}))).then(rows=>rows.sort((a,b)=>a.key.localeCompare(b.key))));
  assert.doesNotMatch(exported.archive,/OTHER_ATTACHMENT|MALFORMED_EVIDENCE|UNRELATED_CREDENTIAL|SCOPED_ATTACHMENT/);
  const unattributed=listed.inventory.find((scope:{artifactId:string|null})=>scope.artifactId===null);
  const unattributedArchive=await h.send({...exportRequest,scopeId:unattributed.scopeId});
  assert.match(unattributedArchive.archive,/MALFORMED_EVIDENCE/);
  for(const alien of [{...sender,frameId:2},{...sender,url:"https://perchance.org/gen"}]){
    assert.equal((await h.send(input,alien)).code,"SENDER_DENIED");
    assert.equal((await h.send(exportRequest,alien)).code,"SENDER_DENIED");
  }
  assert.equal((await h.send({...exportRequest,key:"perch:pairing"})).code,"INVALID_INPUT");
  assert.equal((await h.send({...exportRequest,scopeId:"a".repeat(64)})).code,"FILE_NOT_FOUND");
  assert.deepEqual(await Promise.all((await h.store.list()).sort().map(async key=>[key,await h.store.get(key)])),original);
});

test('REM-R34 operator retention report verifies exact Binding candidates and quarantines corrupt or changing bytes',async t=>{
  const h=fixture();
  await h.store.set('perch:installation-id',installation);
  const bindingPrefix=scopePrefix.slice(0,scopePrefix.lastIndexOf(':epoch:'));
  const objects=new BoundObjectStore(h.store,{bindingPrefix,epochPrefix:scopePrefix,epoch:7,readOnly:false,assertCurrent:()=>undefined},64*1024*1024);
  const retainedBytes=utf8.encode('private fixture source');
  await objects.put('local',utf8.encode(JSON.stringify({version:1,files:{'scratch/fixture':bytesToBase64(retainedBytes)},lastHash:'',generation:1})));
  const unrelated=Uint8Array.of(42),orphan=scopePrefix+':chunk:'+await digest(unrelated)+':1';
  await h.store.set(orphan,bytesToBase64(unrelated));
  const foreign=orphan.replace(':workspaceA:',':workspaceB:');
  await h.store.set(foreign,'foreign raw value');
  const secret=scopePrefix+':compat:backup-signing-key:'+installation;
  await h.store.set(secret,'fixture signing secret');
  const command={type:RECOVERY_CHANNEL,action:'export-reachability',requestId,scopeId:await digest(scopePrefix)};
  assert.equal((await h.send(command,{...sender,url:'https://perchance.org/fixture#edit'})).code,'SENDER_DENIED');
  const keys=(await h.store.list()).sort();
  const response=await h.send(command);
  assert.equal(response.ok,true);
  assert.equal(await digest(response.archive),response.sha256);
  const report=JSON.parse(response.archive);
  assert.equal(report.format,'perch-binding-reachability-v1');
  assert.equal(report.status,'VERIFIED');
  assert.equal(report.physicalChunks,2);
  assert.equal(report.reachableChunks,1);
  assert.deepEqual(report.proposedOrphanRemoval,[orphan]);
  assert.ok(report.references.some((row:{record:string})=>row.record===scopePrefix+':root:local'));
  assert.doesNotMatch(response.archive,/private fixture source|foreign raw value|fixture signing secret/);
  assert.ok(!response.archive.includes(bytesToBase64(retainedBytes)));
  assert.deepEqual((await h.store.list()).sort(),keys);
  assert.equal(await h.store.get(orphan),'Kg==');

  await h.store.set(orphan,'Kw==');
  let blocked=JSON.parse((await h.send(command)).archive);
  assert.equal(blocked.status,'QUARANTINED');
  assert.equal(blocked.code,'STORAGE_CORRUPT');
  assert.deepEqual(blocked.proposedOrphanRemoval,[]);
  assert.equal(await h.store.get(orphan),'Kw==');

  await h.store.set(orphan,'Kg==');
  const get=h.store.get.bind(h.store);
  let reads=0;
  t.mock.method(h.store,'get',async<T>(key:string):Promise<T|undefined>=>{
    if(key===orphan&&++reads===2)await h.store.set(orphan,'Kw==');
    return get<T>(key);
  });
  blocked=JSON.parse((await h.send(command)).archive);
  assert.equal(blocked.status,'QUARANTINED');
  assert.equal(blocked.code,'STALE_REVISION');
  assert.deepEqual(blocked.proposedOrphanRemoval,[]);
  assert.equal(await get(orphan),'Kw==');
  assert.deepEqual(await (await objects.localView()).read('scratch/fixture'),retainedBytes);
  t.mock.restoreAll();

  await h.store.set(orphan,'Kg==');
  const checkpoint='checkpoint:'+crypto.randomUUID();
  const interrupted=utf8.encode(JSON.stringify({version:1,files:{'main.pjs':bytesToBase64(utf8.encode('output'))}}));
  await assert.rejects(objects.put(checkpoint,interrupted,undefined,()=>{
    throw new BrowserError('TIMEOUT','Fixture retains an uncommitted checkpoint stage.');
  }),{code:'TIMEOUT'});
  const pending=(await h.store.list()).find(key=>key.startsWith(scopePrefix+':stage:'))!;
  const stage=await inspectBoundStage(h.store,scopePrefix,pending.slice(pending.lastIndexOf(':')+1));
  assert.equal(stage.observedState,'MISSING_ROOT');
  const beforeAck=JSON.parse((await h.send(command)).archive);
  assert.equal(beforeAck.unresolvedCurrentStages,true);
  assert.deepEqual(beforeAck.proposedOrphanRemoval,[]);
  await acknowledgeHistoricalStage(h.store,scopePrefix,stage,'Inspected exact absent root and original checkpoint bytes.');
  const afterAck=JSON.parse((await h.send(command)).archive);
  assert.equal(afterAck.status,'VERIFIED');
  assert.equal(afterAck.unresolvedCurrentStages,false);
  assert.deepEqual(afterAck.proposedOrphanRemoval,[orphan]);
  assert.ok(await h.store.get(pending));
});


test("offline stage acknowledgement requires exact fenced scope, stopped activation and inspected digest",async()=>{
  const h=fixture();await h.store.set("perch:installation-id",installation);
  const identity={workspaceId:"workspaceA",installationId:installation,assignmentGeneration:3,bindingGeneration:5,epoch:7,generatorId:"native",draftId:""};
  const scope=await resolveBindingStorage(identity,()=>undefined);
  const objects=new BoundObjectStore(h.store,scope,32*1024*1024);
  await objects.put("local",utf8.encode(JSON.stringify({version:1,generation:1,lastHash:"",files:{"scratch/a":bytesToBase64(utf8.encode("first"))}})));
  const stageId=crypto.randomUUID();
  const rootKey=scope.epochPrefix+":root:local",stageKey=scope.epochPrefix+":stage:"+stageId;
  const root=await h.store.get(rootKey);await h.store.set(stageKey,{objectName:"local",root});
  const scopeId=await digest(scope.epochPrefix);
  const inspect=()=>h.send({type:RECOVERY_CHANNEL,action:"inspect",requestId,scopeId});
  assert.equal((await inspect()).stageEvidence[0].inspection,null);
  await h.store.set(scope.epochPrefix+":superseded",{version:1,supersedingEpoch:8});
  const first=await inspect();assert.match(first.stageEvidence[0].inspection,/^[a-f0-9]{64}$/);
  const command={type:RECOVERY_CHANNEL,action:"acknowledge-stage",requestId,scopeId,stageId,
    inspection:first.stageEvidence[0].inspection,activationRevision:first.activationRevision,evidence:"Compared exact stored and observed digests."};
  assert.equal((await h.send(command,{...sender,url:"https://perchance.org/fixture"})).code,"SENDER_DENIED");
  await h.activation.transition("activate",0,crypto.randomUUID(),{legacyUserscriptStopped:true,existingEffectsReconciled:true,freshPairingAccepted:true});
  assert.equal((await h.send(command)).code,"TAB_BUSY");
  assert.equal((await inspect()).stageEvidence[0].inspection,null);
  await h.activation.transition("deactivate",1,crypto.randomUUID());
  const stopped=await inspect();
  assert.equal((await h.send(command)).code,"TAB_BUSY");
  const current={...command,inspection:stopped.stageEvidence[0].inspection,activationRevision:stopped.activationRevision};
  assert.equal((await h.send({...current,inspection:"0".repeat(64)})).code,"STALE_REVISION");
  assert.equal((await h.send(current)).acknowledged,true);
  assert.equal((await h.send(current)).acknowledged,true,"same exact observation is idempotent");
  assert.deepEqual(await h.store.get(rootKey),root);
  assert.deepEqual(await h.store.get(stageKey),{objectName:"local",root});
  assert.equal((await inspect()).stageEvidence[0].pending,false);
});


test("offline native journal acknowledgement requires exact readback and preserves original outcome",async()=>{
  let revision="1".repeat(64),calls=0;
  const h=fixture(async(identity,paths)=>{
    calls++;assert.equal(identity,"b".repeat(64));assert.deepEqual(paths,["main.pjs"]);
    return {sourceRevision:revision,paths:{"main.pjs":revision}};
  });
  await h.store.set("perch:installation-id",installation);
  const key=scopePrefix+":journal:"+journalId;
  const original={id:journalId,state:"UNKNOWN",kind:"SOURCE",paths:["main.pjs"],baseRevision:"base",plannedPaths:{"main.pjs":"2".repeat(64)}};
  await h.store.set(key,original);
  await h.store.set(scopePrefix+":superseded",{version:1,supersedingEpoch:8});
  const scopeId=await digest(scopePrefix),inspect=()=>h.send({type:RECOVERY_CHANNEL,action:"inspect",requestId,scopeId});
  const inspected=await inspect();
  assert.equal(inspected.journalEvidence[0].observedDigest,revision);
  assert.match(inspected.journalEvidence[0].inspection,/^[a-f0-9]{64}$/);
  assert.deepEqual(inspected.journalEvidence[0].paths,[{path:"main.pjs",expectedDigest:"2".repeat(64),observedDigest:revision}]);
  const command={type:RECOVERY_CHANNEL,action:"acknowledge-journal",requestId,scopeId,journalId,inspection:inspected.journalEvidence[0].inspection,
    activationRevision:inspected.activationRevision,evidence:"Reviewed exact native bytes and historical digest."};
  revision="3".repeat(64);
  assert.equal((await h.send(command)).code,"STALE_REVISION");assert.deepEqual(await h.store.get(key),original);
  const next=await inspect();
  assert.equal((await h.send({...command,inspection:next.journalEvidence[0].inspection})).acknowledged,true);
  const settled=await h.store.get<Record<string,unknown>>(key);
  assert.equal(settled?.state,"UNKNOWN");assert.equal(settled?.resolvedByOperator,true);assert.equal(settled?.inspectedNativeRevision,revision);
  assert.equal(calls,4);
  await h.store.set(key,{...original,gatewayOperationId:"gateway-operation"});
  assert.equal((await inspect()).journalEvidence[0].inspection,null);
  assert.equal((await h.send(command)).code,"SCOPE_DENIED");
});


test('REM-R19 owner journal acknowledgement rejects a changed local root before and during commit',async()=>{
  const rootKey=scopePrefix+':root:local',key=scopePrefix+':journal:'+journalId;
  const original={id:journalId,state:'UNKNOWN',kind:'SOURCE',paths:['main.pjs'],baseRevision:'base'};
  let changeDuringReadback=false;
  const h=fixture(async()=>{
    if(changeDuringReadback)await h.store.set(rootKey,{revision:'changed during receipt'});
    return {sourceRevision:'1'.repeat(64),paths:{'main.pjs':'2'.repeat(64)}};
  });
  await h.store.set('perch:installation-id',installation);
  await h.store.set(key,original);
  await h.store.set(scopePrefix+':superseded',{version:1,supersedingEpoch:8});
  await h.store.set(rootKey,{revision:'original'});
  const scopeId=await digest(scopePrefix);
  const inspect=()=>h.send({type:RECOVERY_CHANNEL,action:'inspect',requestId,scopeId});
  const acknowledge=(view:Record<string,any>)=>h.send({
    type:RECOVERY_CHANNEL,action:'acknowledge-journal',requestId,scopeId,journalId,
    inspection:view.journalEvidence[0].inspection,activationRevision:view.activationRevision,evidence:'Inspected current native bytes.',
  });
  const first=await inspect();
  await h.store.set(rootKey,{revision:'changed after inspection'});
  assert.equal((await acknowledge(first)).code,'STALE_REVISION');
  const second=await inspect();
  changeDuringReadback=true;
  assert.equal((await acknowledge(second)).code,'STALE_REVISION');
  assert.deepEqual(await h.store.get(key),original);
  changeDuringReadback=false;
  assert.equal((await acknowledge(await inspect())).acknowledged,true);
  assert.equal((await h.store.get<typeof original>(key))?.state,'UNKNOWN');
  assert.deepEqual(await h.store.get(rootKey),{revision:'changed during receipt'});
});

test("native journal acknowledgement rejects vanished original evidence",async()=>{
  let remove=false;
  const key=scopePrefix+":journal:"+journalId;
  const h=fixture(async()=>{
    if(remove)await h.store.delete(key);
    return {sourceRevision:"1".repeat(64),paths:{"main.pjs":"2".repeat(64)}};
  });
  await h.store.set("perch:installation-id",installation);
  await h.store.set(key,{id:journalId,state:"UNKNOWN",kind:"SOURCE",paths:["main.pjs"],baseRevision:"base"});
  await h.store.set(scopePrefix+":superseded",{version:1,supersedingEpoch:8});
  const scopeId=await digest(scopePrefix);
  const result=await h.send({type:RECOVERY_CHANNEL,action:"inspect",requestId,scopeId});
  remove=true;
  const ack=await h.send({type:RECOVERY_CHANNEL,action:"acknowledge-journal",requestId,scopeId,journalId,
    inspection:result.journalEvidence[0].inspection,activationRevision:result.activationRevision,evidence:"Exact readback."});
  assert.equal(ack.code,"STALE_REVISION");
  assert.equal(await h.store.get(key),undefined);
});
