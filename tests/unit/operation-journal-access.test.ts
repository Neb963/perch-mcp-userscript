import {test} from 'node:test';
import assert from 'node:assert/strict';
import {validateJournalRead,validateJournalWrite} from '../../apps/extension/src/operation-journal-access.js';
import type {VerifiedOperationJournal} from '../../apps/extension/src/storage-scope.js';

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
