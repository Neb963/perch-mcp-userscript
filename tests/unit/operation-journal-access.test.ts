import {test} from 'node:test';
import assert from 'node:assert/strict';
import {validateJournalRead,validateJournalWrite} from '../../apps/extension/src/operation-journal-access.js';
import type {VerifiedOperationJournal} from '../../apps/extension/src/storage-scope.js';

test('REM-R14 a dispatch-only journal can retain one exact no-invocation terminal',async()=>{
 const operationId=crypto.randomUUID(),now=Date.now(),deadlineMs=now+30000;
 const scope={installationId:crypto.randomUUID(),pairingInstanceId:crypto.randomUUID(),workspaceId:'ws',connectorId:'connector',
   assignmentGeneration:1,bindingGeneration:1,bindingRevision:1,epoch:1,nativeIdentityDigest:'a'.repeat(64),
   permissions:['WRITE_SOURCE'],expiresAt:now+5000,tabId:1,documentId:crypto.randomUUID()};
 const proof:VerifiedOperationJournal={scope,operationId,grantId:'grant',phase:'DISPATCHED',tool:'write',deadlineMs,mayProgress:true,terminalDigest:null};
 const intent={operationId,digest:'b'.repeat(64),epoch:1,tool:'write',createdAt:now,deadlineMs,status:'RUNNING',segments:[],steps:[]};
 const rejected={...intent,status:'REJECTED',resultExpiresAt:now+600000,result:{operationId,status:'REJECTED',effectState:'NONE',
   error:{code:'PROVIDER_REJECTED',message:'The operation could not start.',retryable:false,recovery:'Inspect the original receipt.'}}};
 await validateJournalWrite(intent,rejected,proof);
 await assert.rejects(validateJournalWrite(undefined,rejected,proof),{code:'SCOPE_DENIED'});
 await assert.rejects(validateJournalWrite({...intent,segments:[{sequence:0,kind:'source-publication',digest:'a'.repeat(64)}]},
   rejected,proof),{code:'SCOPE_DENIED'});
 await assert.rejects(validateJournalWrite(intent,{...rejected,result:{...rejected.result,data:{unverified:'file'}}},proof),{code:'SCOPE_DENIED'});
 await assert.rejects(validateJournalWrite(intent,{...rejected,result:{...rejected.result,effectState:'VERIFIED'}},proof),{code:'SCOPE_DENIED'});
 await assert.rejects(validateJournalWrite(intent,{...rejected,result:{...rejected.result,operationId:crypto.randomUUID()}},proof),{code:'SCOPE_DENIED'});
});

test('REM-R12 journal retains one verified response for the original public POST segment',async()=>{
 const operationId=crypto.randomUUID(),now=Date.now(),deadlineMs=now+30000;
 const scope={installationId:crypto.randomUUID(),pairingInstanceId:crypto.randomUUID(),workspaceId:'ws',connectorId:'connector',
   assignmentGeneration:1,bindingGeneration:1,bindingRevision:1,epoch:1,nativeIdentityDigest:'a'.repeat(64),
   permissions:['FETCH_PUBLIC','FETCH_POST','WRITE_SOURCE'],expiresAt:now+5000,tabId:1,documentId:crypto.randomUUID()};
 const proof:VerifiedOperationJournal={scope,operationId,grantId:'grant',phase:'RUNNING',tool:'fetch_url',deadlineMs,mayProgress:true,terminalDigest:null};
 const intent={operationId,digest:'b'.repeat(64),epoch:1,tool:'fetch_url',createdAt:now,deadlineMs,status:'RUNNING',
   segments:[{sequence:0,kind:'public-post',digest:'a'.repeat(64)}],steps:[]};
 const observed={...intent,postResponse:{sequence:0,status:202}};
 const empty={...intent,segments:[]};
 const damaged={...intent,segments:new Array(1)};
 assert.throws(()=>validateJournalRead(damaged,proof),{code:'STORAGE_CORRUPT'});
 await assert.rejects(validateJournalWrite(damaged,observed,proof),{code:'STORAGE_CORRUPT'});
 await assert.rejects(validateJournalWrite(empty,observed,proof),{code:'SCOPE_DENIED'});
 await assert.rejects(validateJournalWrite(intent,{...observed,postResponse:{sequence:1,status:202}},proof),{code:'SCOPE_DENIED'});
 await assert.rejects(validateJournalWrite(intent,{...observed,postResponse:{sequence:0,status:404}},proof),{code:'SCOPE_DENIED'});
 await validateJournalWrite(intent,observed,proof);
 const terminal={...observed,status:'PARTIAL',resultExpiresAt:now+600000,result:{operationId,status:'PARTIAL',effectState:'PARTIAL'}};
 await validateJournalWrite(observed,terminal,{...proof,mayProgress:false});
 await assert.rejects(validateJournalWrite(observed,{...terminal,postResponse:undefined},proof),{code:'SCOPE_DENIED'});
 await assert.rejects(validateJournalWrite(observed,{...terminal,postResponse:{sequence:0,status:204}},proof),{code:'SCOPE_DENIED'});
});

test('exact batch journal records RUNNING and STAGED outcomes without rewriting terminal evidence or progressing after cancellation',async()=>{
 const operationId=crypto.randomUUID(),now=Date.now(),deadlineMs=now+30000;
 const proof:VerifiedOperationJournal={scope:{installationId:crypto.randomUUID(),pairingInstanceId:crypto.randomUUID(),workspaceId:'ws',connectorId:'connector',assignmentGeneration:1,bindingGeneration:1,bindingRevision:1,epoch:1,nativeIdentityDigest:'a'.repeat(64),permissions:['COMPUTE','READ_SOURCE','WRITE_SOURCE'],expiresAt:now+5000,tabId:1,documentId:crypto.randomUUID()},operationId,grantId:'grant',phase:'RUNNING',tool:'batch',deadlineMs,mayProgress:true,terminalDigest:null};
 const row={operationId,digest:'b'.repeat(64),epoch:1,tool:'batch',createdAt:now,deadlineMs,status:'RUNNING',segments:[],steps:[] as Record<string,unknown>[]};
 const step=(index:number,tool:string,status:string,effectState='NONE')=>({index,stepId:operationId+':'+index,tool,status,effectState});
 const first={...row,steps:[step(0,'execute_js','RUNNING')]};
 await validateJournalWrite(row,first,proof);
 const completed={...row,steps:[step(0,'execute_js','SUCCEEDED')]};
 await validateJournalWrite(first,completed,proof);
 await assert.rejects(validateJournalWrite(completed,first,proof));
 await assert.rejects(validateJournalWrite(first,{...row,steps:[step(0,'save_generator','SUCCEEDED')]},proof));
 const staged={...row,steps:[...completed.steps,step(1,'write','STAGED')]};
 await validateJournalWrite(completed,staged,proof);
 const cancelled={...proof,mayProgress:false};
 const committed={...row,steps:[...completed.steps,step(1,'write','SUCCEEDED','KNOWN')]};
 await validateJournalWrite(staged,committed,cancelled);
 const skipped={...row,steps:[...committed.steps,step(2,'execute_js','SKIPPED')]};
 await validateJournalWrite(committed,skipped,cancelled);
 await assert.rejects(validateJournalWrite(committed,{...row,steps:[...committed.steps,step(2,'execute_js','RUNNING')]},cancelled));
 await assert.rejects(validateJournalWrite(committed,{...row,steps:[...committed.steps,step(2,'execute_js','SUCCEEDED')]},cancelled));
 await assert.rejects(validateJournalWrite(skipped,{...row,steps:[...skipped.steps],segments:[{sequence:0,kind:'read-view',digest:'a'.repeat(64)}]},cancelled));
 const terminal={...skipped,status:'PARTIAL',resultExpiresAt:now+600000,result:{operationId,status:'PARTIAL',effectState:'PARTIAL'}};
 await validateJournalWrite(skipped,terminal,cancelled);
});

test('REM-R12 batch journal retains one immutable group receipt before replacing its staged members',async()=>{
 const operationId=crypto.randomUUID(),now=Date.now(),deadlineMs=now+30000;
 const scope={installationId:crypto.randomUUID(),pairingInstanceId:crypto.randomUUID(),workspaceId:'ws',connectorId:'connector',
   assignmentGeneration:1,bindingGeneration:1,bindingRevision:1,epoch:1,nativeIdentityDigest:'a'.repeat(64),
   permissions:['READ_SOURCE','WRITE_SOURCE'],expiresAt:now+5000,tabId:1,documentId:crypto.randomUUID()};
 const proof:VerifiedOperationJournal={scope,operationId,grantId:'grant',phase:'RUNNING',tool:'batch',deadlineMs,mayProgress:true,terminalDigest:null};
 const first={index:0,stepId:operationId+':0',tool:'write',status:'STAGED',effectState:'NONE',paths:[{path:'scratch/first',outcome:'STAGED'}]};
 const second={index:1,stepId:operationId+':1',tool:'rename',status:'STAGED',effectState:'NONE',
   paths:[{path:'scratch/first',outcome:'STAGED'},{path:'scratch/second',outcome:'STAGED'}]};
 const staged={operationId,digest:'b'.repeat(64),epoch:1,tool:'batch',createdAt:now,deadlineMs,status:'RUNNING',
   segments:[{sequence:0,kind:'source-publication',digest:'a'.repeat(64)}],steps:[first,second]};
 const receipt={sequence:0,firstStep:0,stepCount:2,state:'COMMITTED_VERIFIED',committed:[1],uncertain:[],revision:'1:'+'c'.repeat(64)};
 const retained={...staged,batchPublications:[receipt]};
 await assert.rejects(validateJournalWrite(staged,{...retained,batchPublications:[{...receipt,committed:[2]}]},proof));
 await assert.rejects(validateJournalWrite(staged,{...retained,batchPublications:[receipt,receipt]},proof));
 await validateJournalWrite(staged,retained,proof);
 const projected={...retained,steps:[{...first,status:'DISCARDED'},{...second,status:'SUCCEEDED',effectState:'KNOWN'}]};
 await validateJournalWrite(retained,projected,proof);
 await assert.rejects(validateJournalWrite(staged,projected,proof));
 await assert.rejects(validateJournalWrite(retained,{...projected,batchPublications:[]},proof));
 await assert.rejects(validateJournalWrite(retained,{...projected,batchPublications:[{...receipt,committed:[0]}]},proof));
 await assert.rejects(validateJournalWrite(retained,{...projected,steps:[projected.steps[0],
   {...projected.steps[1],paths:[{path:'scratch/first',outcome:'DISCARDED'},{path:'scratch/replaced',outcome:'COMMITTED'}]}]},proof));
});


test('STORE-003 acknowledged compacted journal remains readable only under matching terminal proof',async()=>{
 const operationId=crypto.randomUUID(),now=Date.now(),deadlineMs=now-1000;
 const proof:VerifiedOperationJournal={scope:{installationId:crypto.randomUUID(),pairingInstanceId:crypto.randomUUID(),workspaceId:'ws',connectorId:'connector',assignmentGeneration:1,bindingGeneration:1,bindingRevision:1,epoch:1,nativeIdentityDigest:'a'.repeat(64),permissions:['COMPUTE'],expiresAt:now+5000,tabId:1,documentId:crypto.randomUUID()},operationId,grantId:'grant',phase:'SUCCEEDED',tool:'execute_js',deadlineMs,mayProgress:false,terminalDigest:'c'.repeat(64)};
 const row={operationId,digest:'b'.repeat(64),epoch:1,tool:'execute_js',createdAt:now-2000,deadlineMs,status:'SUCCEEDED',segments:[],steps:[],gatewayAcceptedAt:now-1500};
 assert.doesNotThrow(()=>validateJournalRead(row,proof));
 assert.doesNotThrow(()=>validateJournalRead({...row,gatewayAcceptedAt:now+1000},proof));
 const {gatewayAcceptedAt:_,...unacknowledged}=row;
 for(const invalid of [unacknowledged,{...row,status:'UNKNOWN'},{...row,operationId:crypto.randomUUID()},{...row,resultExpiresAt:now},{...row,gatewayAcceptedAt:now-3000}])
   assert.throws(()=>validateJournalRead(invalid,proof),{code:'STORAGE_CORRUPT'});
 assert.throws(()=>validateJournalRead(row,{...proof,phase:'RUNNING',mayProgress:true,terminalDigest:null}),{code:'STORAGE_CORRUPT'});
 assert.throws(()=>validateJournalRead(row,{...proof,phase:'REJECTED'}),{code:'STORAGE_CORRUPT'});
 await assert.rejects(validateJournalWrite(undefined,row,proof),{code:'SCOPE_DENIED'});
});
