import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import type { DurableObjectStorage } from '@cloudflare/workers-types';
import { SqlRecords } from '../../apps/gateway/src/sql.js';
import { OperationStore, type StoredOperation } from '../../apps/gateway/src/operation-store.js';
import {evidenceDigest,OperationEvidence} from '../../apps/gateway/src/operation-evidence.js';
import {MAX_LIVE_WORKSPACE_OPERATIONS,MAX_PENDING_WORKSPACE_TERMINALS,MAX_WORKSPACE_HOLDS} from '../../apps/gateway/src/operation-limits.js';
import {admissionBudgetPolicy,BUDGET_DIMENSIONS,completionReservation,emptyCleanupSummary,reserveAdmission,zeroBudget} from '../../apps/gateway/src/admission-budget.js';
function fixture(){const sqlite=new DatabaseSync(':memory:');const storage={sql:{exec(sql:string,...args:(string|number|null)[]){const q=sqlite.prepare(sql);const rows=/^\s*(SELECT|EXPLAIN)|\bRETURNING\b/i.test(sql)?q.all(...args):(q.run(...args),[]);return{toArray:()=>rows,rowsRead:rows.length,rowsWritten:0};}},transactionSync<T>(fn:()=>T){sqlite.exec('BEGIN');try{const result=fn();sqlite.exec('COMMIT');return result;}catch(error){sqlite.exec('ROLLBACK');throw error;}}}as unknown as DurableObjectStorage;return{sqlite,db:new SqlRecords(storage),close:()=>sqlite.close()};}
function op(id:string,n=1){return{operationId:id,sequence:n,phase:'SUCCEEDED',tool:'read',createdAt:Date.now()-1000,deadlineMs:Date.now()+30000,terminalAt:Date.now(),terminalNotified:true,argsDigest:'a'.repeat(64),workspaceId:'workspace',epoch:1,bindingRevision:1,tabInstanceId:'tab',permissions:['READ_SOURCE'],requiredPermissions:['READ_SOURCE'],mutating:false,props:{grantId:'grant',agentId:'agent',workspaceId:'workspace',bindingRevision:1},agentId:'agent',traceId:'trace',result:{operationId:id,status:'SUCCEEDED',effectState:'VERIFIED',data:{text:'😀'.repeat(40000)}},custom:{explicitNull:null,empty:''}};}
function finish<T extends StoredOperation>(store:OperationStore<T>,max=500){for(let i=0;i<max&&!store.native;i++)store.prepareStep();assert.equal(store.native,true);}
test('typed canonical migration preserves chunked Unicode, missing/null extensions and restart progress',()=>{const f=fixture();try{for(let n=0;n<35;n++)f.db.put('operation/op-'+n,op('op-'+n,n));let store=new OperationStore<ReturnType<typeof op>>(f.db,'prepare');for(let n=0;n<5;n++)store.prepareStep(2);const progress=store.progress();store=new OperationStore(f.db,'prepare');assert.deepEqual(store.progress(),progress);for(let n=0;n<200&&store.progress().stage!=='READY';n++)store.prepareStep();assert.equal(store.progress().stage,'READY');assert.equal(store.native,false);const original=f.db.get('operation/op-2');assert.deepEqual(store.get('operation/op-2'),original);const next=new OperationStore<ReturnType<typeof op>>(f.db,'native');finish(next);assert.equal(f.db.get('schema'),3);for(let n=0;n<35;n++)assert.deepEqual(next.get('operation/op-'+n),opSnapshot(f.db,'operation/op-'+n));const disabled=new OperationStore<ReturnType<typeof op>>(f.db,'legacy');assert.equal(disabled.native,true);const changed=disabled.get('operation/op-2')!;changed.custom.explicitNull=null;(changed as ReturnType<typeof op>&{resolution?:unknown}).resolution={observed:'latest'};disabled.put('operation/op-2',changed);assert.deepEqual((new OperationStore<ReturnType<typeof op>>(f.db,'legacy').get('operation/op-2')as ReturnType<typeof op>&{resolution?:unknown}).resolution,{observed:'latest'});assert.throws(()=>f.db.put('operation/op-2',original),/INCOMPATIBLE_OPERATION_WRITER/);}finally{f.close();}});
function opSnapshot(db:SqlRecords,key:string){return db.get(key);}

for(const mode of ['legacy','native'] as const)test(`REM-R16 ${mode} retains potential Hold capacity through restart, settlement and resolution`,()=>{
  const f=fixture();
  try{
    const seed=op('hold');
    const {terminalAt,terminalNotified,result:_,...intent}=seed;
    const pending={...intent,phase:'RUNNING',tool:'write',mutating:true};
    const risk={tool:'write',effectRisk:'MUTATION'};
    const provenRead={tool:'read',effectRisk:'READ_ONLY'};
    for(let ordinal=1;ordinal<MAX_WORKSPACE_HOLDS;ordinal++){
      const operationId=`prior-hold-${ordinal}`;
      f.db.put(`operation/${operationId}`,{...pending,...risk,operationId,sequence:ordinal,phase:'UNKNOWN',terminalAt,terminalNotified});
    }
    let store=new OperationStore<StoredOperation&{operationId:string;mutating:boolean}>(f.db,mode);
    if(mode==='native')finish(store);
    const key='operation/running';
    const viewport={tool:'set_viewport_size',effectRisk:'TRANSIENT_VIEWPORT'};
    store.put('operation/pure-read',{...pending,...provenRead,operationId:'pure-read',sequence:128});
    store.put('operation/viewport',{...pending,...viewport,operationId:'viewport',sequence:129});
    assert.equal(store.admissionCaps(2).holdsFull,false);
    assert.equal(store.holdReservationsFull(risk),false);
    // The historical active record lacks a risk value. It can still settle as UNKNOWN.
    store.put(key,{...pending,operationId:'running',sequence:130});
    store=new OperationStore(f.db,mode);
    assert.equal(store.holdReservationsFull(risk),true);
    assert.equal(store.holdReservationsFull(provenRead),false);
    assert.equal(store.holdReservationsFull(viewport),false);
    const terminal={...store.get(key)!,phase:'UNKNOWN',terminalAt,terminalNotified};
    store.put(key,terminal);
    assert.equal(store.admissionCaps(2).holdsFull,true);
    assert.equal(store.admissionCaps(2).pendingFull,false);
    store.put(key,{...terminal,resolution:{timestamp:terminalAt}});
    assert.equal(store.holdReservationsFull(risk),false);
    assert.equal(store.get(key)?.phase,'UNKNOWN');
  }finally{f.close();}
});

for(const mode of ['legacy','native'] as const)test(`REM-R59 ${mode} carry retains the v2 contract and declared batch shape`,()=>{
  const f=fixture();
  try{
    const compute=op('isolated-compute');
    const {terminalAt,terminalNotified,result:_,...intent}=compute;
    const computeArgs={js:'return 1;',access:{}};
    const props={...compute.props,contractVersion:2};
    f.db.put('operation/isolated-compute',{...intent,tool:'execute_js',phase:'ADMITTED',props,args:computeArgs});
    const batchArgs={actions:[{tool:'read',args:{files:[{path:'main.pjs'}]}}]};
    const batchReservation=completionReservation('batch',{...batchArgs,timeoutMs:15_000},2);
    f.db.put('operation/declared-batch',{...intent,operationId:'declared-batch',sequence:2,tool:'batch',phase:'ADMITTED',
      props,args:batchArgs,budgetReservation:batchReservation});
    f.db.put('operation/retained-batch',{...intent,operationId:'retained-batch',sequence:3,tool:'batch',phase:'UNKNOWN',
      props,mutating:true,deadlineMs:intent.createdAt+90_000,terminalAt,terminalNotified});
    const store=new OperationStore(f.db,mode);
    if(mode==='native')finish(store);
    const carried=store.budgetObligations();
    assert.deepEqual(carried,[{tool:'execute_js',args:computeArgs,props:{contractVersion:2}},
      {tool:'batch',args:batchArgs,props:{contractVersion:2},budgetReservation:batchReservation},
      {tool:'batch',props:{contractVersion:2},retainedTimeoutMs:90_000}]);
    const policy=admissionBudgetPolicy({ADMISSION_BUDGET_ENABLED:'true',ADMISSION_BUDGET_BASELINE_JSON:JSON.stringify(zeroBudget())});
    const nearMidnight=Date.UTC(2026,11,4,23,59);
    const admit=(now:number)=>f.db.transaction(()=>reserveAdmission(f.db,policy,{tool:'read'},()=>store.budgetObligations(),now,emptyCleanupSummary));
    const activation=admit(nearMidnight);
    const rollover=admit(nearMidnight+120_000);
    assert.ok(activation&&rollover);
    assert.equal(rollover.status.utcDay,activation.status.utcDay+1);
    assert.deepEqual(rollover.status.reserved,activation.status.reserved);
    const computeReservation=completionReservation('execute_js',computeArgs,2);
    const maxBatchArgs={actions:Array(32).fill(batchArgs.actions[0]),timeoutMs:90_000,padding:''};
    maxBatchArgs.padding='a'.repeat(512*1024-Buffer.byteLength(JSON.stringify(maxBatchArgs)));
    const maxBatch=completionReservation('batch',maxBatchArgs,2);
    for (const dimension of BUDGET_DIMENSIONS) {
      assert.equal(rollover.status.reserved[dimension],rollover.status.retainedCleanup[dimension]+
        rollover.reservation[dimension]+computeReservation[dimension]+batchReservation[dimension]+maxBatch[dimension],dimension);
    }
    assert.equal(store.get('operation/retained-batch')?.phase,'UNKNOWN');
  }finally{f.close();}
});

test('REM-R15 reservations isolate late bodies and preserve legacy evidence with recovery backpressure',()=>{
  const left=fixture(),right=fixture();
  try{
    const evidence=new OperationEvidence(left.db),independent=new OperationEvidence(right.db);
    const max=MAX_LIVE_WORKSPACE_OPERATIONS+MAX_PENDING_WORKSPACE_TERMINALS+MAX_WORKSPACE_HOLDS;
    left.db.transaction(()=>{
      for(let index=0;index<max;index++)assert.equal(evidence.reserve('operation-'+index),true);
      assert.equal(evidence.reserve('operation-extra'),false);
      assert.equal(evidence.reserve('operation-0'),true);
    });
    assert.equal(right.db.transaction(()=>independent.reserve('operation-extra')),true);
    const id='operation-0',key='operation/'+id,scope=evidenceDigest([id,'fixture-workspace','fixture-document']);
    const legacy={operationId:id,status:'REJECTED',effectState:'NONE',data:{message:'補足\u0000'}};
    const original={...op(id),phase:'UNKNOWN',lateObservation:legacy};
    left.db.put(key,original);
    const append=(result:unknown)=>left.db.transaction(()=>evidence.append(id,scope,'COMPLETION',result,1234,legacy));
    assert.deepEqual(append(legacy),{status:'ACCEPTED',digest:evidenceDigest(legacy)});
    const observed={operationId:id,status:'SUCCEEDED',effectState:'VERIFIED',data:'😀'.repeat(65_540)};
    assert.deepEqual(append(observed),{status:'ACCEPTED',digest:evidenceDigest(observed)});
    const over={...observed,data:'😀'.repeat(65_542)};
    assert.deepEqual(append(over),{status:'CAPACITY'});
    assert.deepEqual(append(over),{status:'CAPACITY'});
    left.db.transaction(()=>evidence.releaseUnused('operation-1'));
    assert.equal(left.db.transaction(()=>evidence.reserve('operation-extra',true)),false);
    const restarted=new OperationEvidence(left.db);
    const legacyEntry=restarted.readEntry(id,evidenceDigest(legacy),legacy);
    assert.equal(legacyEntry?.observation.source,'LEGACY');
    assert.equal(legacyEntry?.observation.recordedAt,null);
    assert.deepEqual(legacyEntry?.result,legacy);
    assert.deepEqual(restarted.readEntry(id,evidenceDigest(observed))?.result,observed);
    assert.throws(()=>restarted.readAcknowledgedEntry(id,evidenceDigest(observed),'b'.repeat(64)),/OPERATION_EVIDENCE_SCOPE_UNVERIFIED/);
    assert.throws(()=>left.db.transaction(()=>restarted.append(id,'b'.repeat(64),'COMPLETION',observed,1234)),/OPERATION_EVIDENCE_SCOPE_UNVERIFIED/);
    assert.equal(restarted.readEntry(id,evidenceDigest(over)),undefined);
    assert.equal(restarted.read(id).rejected?.digest,evidenceDigest(over));
    assert.deepEqual(left.db.get(key),original);
    left.db.transaction(()=>restarted.resolve(id));
    assert.equal(left.db.transaction(()=>restarted.reserve('operation-extra',true)),true);
    assert.equal(restarted.read(id).rejected?.digest,evidenceDigest(over));
  }finally{left.close();right.close();}
});

test('REM-R15 late retry verifies the retained body and outcome before acknowledging',()=>{
  const faults=[
    {column:'body',value:null},
    {column:'body',value:'{'},
    {column:'body',value:JSON.stringify({operationId:'original',status:'SUCCEEDED',effectState:'VERIFIED',data:'changed'})},
    {column:'phase',value:'REJECTED'},
    {column:'effectState',value:'NONE'},
    {column:'source',value:'UNVERIFIED'},
    {column:'scopeDigest',value:'b'.repeat(64)},
  ] as const;
  for(const fault of faults){
    const f=fixture();
    try{
      const operationId='original',key='operation/'+operationId,scope='a'.repeat(64);
      const original={...op(operationId),phase:'UNKNOWN',result:{operationId,status:'UNKNOWN',effectState:'POSSIBLE'}};
      const verified={operationId,status:'SUCCEEDED',effectState:'VERIFIED',data:'original'};
      const receiptDigest=evidenceDigest(verified);
      f.db.put(key,original);
      const evidence=new OperationEvidence(f.db);
      const append=(body:unknown,closed=false)=>f.db.transaction(()=>evidence.append(operationId,scope,'COMPLETION',body,100,undefined,closed));
      assert.deepEqual(append(verified),{status:'ACCEPTED',digest:receiptDigest});
      // Exact semantic repeats remain idempotent even after resolution.
      assert.deepEqual(append({data:'original',effectState:'VERIFIED',status:'SUCCEEDED',operationId},true),
        {status:'ACCEPTED',digest:receiptDigest});
      const originalRow=f.sqlite.prepare('SELECT * FROM operation_evidence_entry_v1 WHERE operationId=? AND digest=?')
        .get(operationId,receiptDigest)!;
      f.sqlite.prepare('UPDATE operation_evidence_entry_v1 SET '+fault.column+'=? WHERE operationId=? AND digest=?')
        .run(fault.value,operationId,receiptDigest);
      const retained=()=>f.sqlite.prepare('SELECT * FROM operation_evidence_entry_v1 WHERE operationId=? ORDER BY ordinal')
        .all(operationId);
      const corrupt=retained();
      const reopened=new OperationEvidence(f.db);
      const replay=()=>f.db.transaction(()=>reopened.append(operationId,scope,'COMPLETION',verified,200,undefined,true));
      if(fault.column==='scopeDigest')assert.throws(replay,/OPERATION_EVIDENCE_SCOPE_UNVERIFIED/);
      else assert.throws(replay,{code:'STORAGE_CORRUPT',status:503});
      assert.deepEqual(retained(),corrupt);
      assert.deepEqual(f.db.get(key),original);
      // A damaged record cannot consume or rewrite another Operation.
      const other={operationId:'independent',status:'SUCCEEDED',effectState:'VERIFIED'};
      assert.deepEqual(f.db.transaction(()=>reopened.append('independent',scope,'COMPLETION',other,300)),
        {status:'ACCEPTED',digest:evidenceDigest(other)});
      // Restore fixture bytes only; the production path never repairs them.
      f.sqlite.prepare('UPDATE operation_evidence_entry_v1 SET '+fault.column+'=? WHERE operationId=? AND digest=?')
        .run(originalRow[fault.column]!,operationId,receiptDigest);
      assert.deepEqual(replay(),{status:'ACCEPTED',digest:receiptDigest});
      assert.deepEqual(retained(),[originalRow]);
    }finally{f.close();}
  }
  const f=fixture();
  try{
    const operationId='legacy-original',scope='c'.repeat(64);
    const body={operationId,status:'REJECTED',effectState:'NONE',data:'retained predecessor'};
    const receiptDigest=evidenceDigest(body),evidence=new OperationEvidence(f.db);
    assert.deepEqual(f.db.transaction(()=>evidence.append(operationId,scope,'COMPLETION',body,100,body)),
      {status:'ACCEPTED',digest:receiptDigest});
    const row=()=>f.sqlite.prepare('SELECT body,source FROM operation_evidence_entry_v1 WHERE operationId=? AND digest=?')
      .get(operationId,receiptDigest);
    assert.equal(row()?.body,null);
    assert.equal(row()?.source,'LEGACY');
    assert.equal(f.db.transaction(()=>new OperationEvidence(f.db).retainLegacy(operationId,scope,body,true)),receiptDigest);
    assert.equal(row()?.body,JSON.stringify(body));
    // A missing modern body with the same digest must not be re-created
    // by treating a matching predecessor payload as an authorized repair.
    f.sqlite.prepare("UPDATE operation_evidence_entry_v1 SET source='COMPLETION',body=NULL WHERE operationId=? AND digest=?")
      .run(operationId,receiptDigest);
    const damaged=row();
    assert.throws(()=>f.db.transaction(()=>new OperationEvidence(f.db).retainLegacy(operationId,scope,body,true)),
      {code:'STORAGE_CORRUPT',status:503});
    assert.deepEqual(row(),damaged);
  }finally{f.close();}
});

test('REM-R15 a prepared predecessor re-verifies retention clocks before native cutover',()=>{
  const f=fixture();
  try{
    const operationId='resolution-clock',createdAt=1_795_000_000_000,terminalAt=createdAt+1000;
    const timestamp=terminalAt+610_000,key='operation/'+operationId;
    const original={...op(operationId),phase:'UNKNOWN',createdAt,terminalAt,
      resolution:{resolvedByOperator:true,timestamp},result:{operationId,status:'UNKNOWN',effectState:'POSSIBLE'}};
    const historical={...original,operationId:'missing-clock',resolution:{resolvedByOperator:true}};
    f.db.put(key,original);
    f.db.put('operation/missing-clock',historical);
    let store=new OperationStore<StoredOperation&Record<string,unknown>>(f.db,'prepare');
    for(let i=0;i<20&&store.progress().stage!=='READY';i++)store.prepareStep();
    assert.equal(store.progress().stage,'READY');
    // Model an earlier build's prepared projection and keep the raw canonical bytes.
    f.db.delete('operation-retention-clock/v1');
    f.sqlite.prepare('UPDATE operation_native_v2 SET retention=?,due=? WHERE key IN (?,?)')
      .run(createdAt+7*86_400_000,terminalAt+600_000,key,'operation/missing-clock');
    const raw=f.db.get(key),rawUnknown=f.db.get('operation/missing-clock');
    store=new OperationStore(f.db,'native');
    assert.equal(store.progress().stage,'VERIFY');
    assert.deepEqual(store.get(key),raw);
    for(let i=0;i<5&&!store.native;i++){
      store.prepareStep(1);
      store=new OperationStore(f.db,'native');
    }
    finish(store);
    assert.deepEqual(store.get(key),raw);
    assert.deepEqual(store.get('operation/missing-clock'),rawUnknown);
    assert.equal(store.eligible(),1);
    assert.deepEqual(store.due(timestamp+599_999),[]);
    assert.deepEqual(store.due(timestamp+600_000),[original]);
    assert.deepEqual(f.sqlite.prepare('SELECT retention,due FROM operation_native_v2 WHERE key=?').get('operation/missing-clock'),
      Object.assign(Object.create(null),{retention:null,due:null}));
  }finally{f.close();}
});

test('REM-R15 a full evidence allocation preserves the predecessor body and its compatible recovery reader',()=>{
  const f=fixture();
  try{
    const operationId='predecessor-full';
    const original={operationId,status:'REJECTED',effectState:'NONE',data:{note:'😀'.repeat(7_500)}};
    const stored={operationId,status:'SUCCEEDED',effectState:'NONE',data:{note:'😀'.repeat(125_000)}};
    const key='operation/'+operationId,scope='a'.repeat(64);
    const canonical={...op(operationId),phase:'UNKNOWN',lateObservation:original};
    f.db.put(key,canonical);
    const evidence=new OperationEvidence(f.db);
    assert.ok(Buffer.byteLength(JSON.stringify(stored))<512*1024);
    assert.ok(Buffer.byteLength(JSON.stringify(stored))+Buffer.byteLength(JSON.stringify(original))>512*1024);
    assert.deepEqual(f.db.transaction(()=>evidence.append(operationId,scope,'LEASE',stored,10,original)),{
      status:'ACCEPTED',digest:evidenceDigest(stored),
    });
    const snapshot=evidence.read(operationId);
    assert.equal(f.db.transaction(()=>evidence.retainLegacy(operationId,scope,original,true)),undefined);
    const reopened=new OperationEvidence(f.db);
    assert.deepEqual(reopened.read(operationId),snapshot);
    assert.deepEqual(reopened.readEntry(operationId,evidenceDigest(original),original)?.result,original);
    assert.deepEqual(reopened.readEntry(operationId,evidenceDigest(stored))?.result,stored);
    assert.deepEqual(f.db.get(key),canonical);
    assert.equal(f.db.transaction(()=>reopened.reserve('independent-operation',true)),true);
  }finally{f.close();}
});

test('REM-R21 bounded byte backfill preserves canonical payloads, receipts and concurrent changes',()=>{
  const f=fixture();
  try {
    const variants=['ASCII','😀','漢字','e\u0301','"\\\n\u0000','\ud800',undefined];
    const originals=variants.map((text,index)=>{
      const operationId='unicode-'+index;
      return {
        ...op(operationId,index),
        result:text===undefined?undefined:{text},
        lateObservation:index===1 ? {text:'補足'} : undefined,
        terminalResultDigest:'a'.repeat(64),
      };
    });
    for(const row of originals)f.db.put('operation/'+row.operationId,row);
    let store=new OperationStore(f.db,'legacy');
    const before=store.accountingProgress();
    assert.equal(store.payloadUsage(),undefined);
    f.sqlite.exec(`CREATE TRIGGER fixture_byte_fault BEFORE INSERT ON op_bytes_v1
      WHEN NEW.key='operation/unicode-2' BEGIN SELECT RAISE(ABORT, 'fixture byte backfill fault'); END`);
    assert.throws(()=>store.prepareAccounting(),/fixture byte backfill fault/);
    assert.deepEqual(store.accountingProgress(),before);
    assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS n FROM op_bytes_v1').get()?.n,0);
    assert.deepEqual(f.db.get('operation/unicode-2'),JSON.parse(JSON.stringify(originals[2])));
    f.sqlite.exec('DROP TRIGGER fixture_byte_fault');
    store.prepareAccounting();
    store.prepareAccounting();
    assert.equal(store.accountingProgress().phase,'VERIFY');
    const newest={...originals[0]!,result:{text:'変更'}};
    // Simulate an older supported canonical writer before shadow cutover.
    f.db.put('operation/'+newest.operationId,newest);
    originals[0]=newest;
    store=new OperationStore(f.db,'legacy');
    for(let step=0;step<12&&!store.accountingReady;step++)store.prepareAccounting();
    const bytes=(value:unknown)=>Buffer.byteLength(JSON.stringify(value)??'');
    const expected={
      argBytes:0,
      resultBytes:originals.reduce((sum,row)=>sum+bytes(row.result),0),
      lateBytes:originals.reduce((sum,row)=>sum+bytes(row.lateObservation),0),
    };
    assert.deepEqual(store.payloadUsage(),expected);
    assert.equal(store.accountingProgress().accountingVersion,1);
    assert.equal(f.db.get('schema'),3);
    assert.deepEqual(store.get('operation/unicode-1'),JSON.parse(JSON.stringify(originals[1])));
    const removed=originals[2]!;
    store.put('operation/'+removed.operationId,{...removed,result:undefined});
    assert.deepEqual(store.payloadUsage(),{...expected,resultBytes:expected.resultBytes-bytes(removed.result)});
    assert.equal(store.get('operation/'+removed.operationId)?.terminalResultDigest,removed.terminalResultDigest);
    assert.deepEqual(new OperationStore(f.db,'legacy').payloadUsage(),store.payloadUsage());
  } finally {
    f.close();
  }
});
test('migration tracks old-writer update/delete/insert while backfilling and never cuts over stale rows',()=>{const f=fixture();try{for(let n=0;n<20;n++)f.db.put('operation/op-'+String(n).padStart(2,'0'),op('op-'+String(n).padStart(2,'0'),n));let store=new OperationStore<ReturnType<typeof op>>(f.db,'native');store.prepareStep(2);const updated={...op('op-00',0),resolution:{observed:null}};f.db.put('operation/op-00',updated);f.db.delete('operation/op-01');f.db.put('operation/earlier',op('earlier',99));store=new OperationStore(f.db,'native');finish(store);assert.deepEqual(store.get('operation/op-00'),updated);assert.equal(store.get('operation/op-01'),undefined);assert.deepEqual(store.get('operation/earlier'),f.db.get('operation/earlier'));assert.equal(store.stats().eligible,20);}finally{f.close();}});
test('corruption blocks migration without marker switch or guessed default and leaves legacy bytes intact',()=>{const f=fixture();try{f.db.put('operation/corrupt',{phase:'RUNNING',tool:'read',sequence:1,createdAt:1,deadlineMs:'not-time'});const store=new OperationStore(f.db,'native');assert.throws(()=>store.prepareStep(),/SQLITE_RECORD_CORRUPT/);assert.equal(store.native,false);assert.equal(f.db.get('schema'),undefined);assert.equal(f.db.get<{deadlineMs:string}>('operation/corrupt').deadlineMs,'not-time');assert.equal(store.progress().stage,'BLOCKED');assert.equal(store.blocked,true);}finally{f.close();}});
test('native phase guards preserve RUNNING and terminal identity while arguments and results have independent rows',()=>{const f=fixture();try{const store=new OperationStore<StoredOperation&Record<string,unknown>>(f.db,'native');finish(store);const value={...op('live'),phase:'ADMITTED',terminalAt:undefined,terminalNotified:undefined,result:undefined,args:{source:'😀'.repeat(40000)}};store.put('operation/live',value);assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS n FROM operation_args_v2').get()!.n,1);const running=store.get('operation/live')!;running.phase='DISPATCHED';store.put('operation/live',running);running.phase='RUNNING';store.put('operation/live',running);assert.deepEqual(store.get('operation/live')!.args,value.args);const terminal=store.get('operation/live')!;terminal.phase='UNKNOWN';terminal.terminalAt=Date.now();terminal.result={error:{code:'EFFECT_UNKNOWN'}};delete terminal.args;store.put('operation/live',terminal);assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS n FROM operation_args_v2').get()!.n,0);assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS n FROM operation_result_v2').get()!.n,1);assert.equal(store.holds(),true);assert.throws(()=>store.put('operation/live',{...terminal,phase:'SUCCEEDED'}),/SQLITE_OPERATION_CONFLICT/);assert.equal(store.get('operation/live')!.phase,'UNKNOWN');}finally{f.close();}});

test('every migration stage restarts from its durable cursor and native payload corruption never defaults',()=>{const f=fixture();try{f.db.put('operation/original',op('original'));let store=new OperationStore<ReturnType<typeof op>>(f.db,'native');const seen=new Set<string>();for(let n=0;n<100&&!store.native;n++){seen.add(String(store.progress().stage));store.prepareStep(1);store=new OperationStore(f.db,'native');}assert.equal(store.native,true);for(const stage of ['BACKFILL','VERIFY','VERIFY_NATIVE','READY'])assert.ok(seen.has(stage),stage);f.db.query('DELETE FROM operation_result_v2 WHERE key=?','operation/original');assert.throws(()=>store.get('operation/original'),/SQLITE_RECORD_CORRUPT/);assert.equal(store.native,true);}finally{f.close();}});

test('terminal receipt digest survives native payload expiry without retaining result body',()=>{const f=fixture();try{const original=op('receipt');f.db.put('operation/receipt',original);const store=new OperationStore<ReturnType<typeof op>>(f.db,'native');finish(store);const receipt=store.receiptDigest('operation/receipt');assert.match(receipt!,/^[a-f0-9]{64}$/);const record=store.get('operation/receipt')!;delete (record as {result?:unknown}).result;store.put('operation/receipt',record);assert.equal(store.receiptDigest('operation/receipt'),receipt);assert.equal(store.get('operation/receipt')!.result,undefined);assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS n FROM operation_result_v2').get()!.n,0);}finally{f.close();}});

test('migration rejects derived hold tampering and aggregate corruption before cutover',()=>{
  for(const tamper of ['UPDATE operation_native_v2 SET hold=0,leaseBlock=0','UPDATE operation_native_stats_v2 SET holdCount=0']){
    const f=fixture();try{
      const held={...op('held'),phase:'UNKNOWN',tool:'write',result:undefined};f.db.put('operation/held',held);
      const store=new OperationStore(f.db,'native');store.prepareStep();store.prepareStep();
      f.sqlite.exec(tamper);
      assert.throws(()=>finish(store),/SQLITE_RECORD_CORRUPT/);
      assert.equal(store.native,false);assert.equal(store.blocked,true);
      assert.equal(f.sqlite.prepare('SELECT stage FROM operation_migration_v2 WHERE id=1').get()?.stage,'BLOCKED');
    }finally{f.close();}
  }
});

test('migration rejects mismatched operation identity and oversized legacy record without cutover',()=>{
  for(const bad of [{...op('different')},{...op('bound'),result:{large:'x'.repeat(4*1024*1024)}}]){
    const f=fixture();try{f.db.put('operation/bound',bad);const store=new OperationStore(f.db,'native');assert.throws(()=>store.prepareStep(),/SQLITE_RECORD_CORRUPT/);assert.equal(store.blocked,true);assert.equal(f.db.get('schema'),undefined);}finally{f.close();}
  }
});

test('native last Activity time returns to zero after final retained operation deletion',()=>{
  const f=fixture();try{f.db.put('operation/last',op('last'));const store=new OperationStore(f.db,'native');finish(store);assert.ok(store.lastActivityAt()>0);store.delete('operation/last');assert.equal(store.lastActivityAt(),0);assert.equal(store.stats().eligible,0);}finally{f.close();}
});

test('true pre-index 10k legacy corpus starts bounded native migration without enumerating v1 projection',()=>{
  const f=fixture();try{
    f.db.transaction(()=>{for(let n=0;n<10000;n++){const id='retained-'+String(n).padStart(5,'0');f.db.put('operation/'+id,{phase:'SUCCEEDED',tool:'read',sequence:n,createdAt:1700000000000+n,deadlineMs:1700000030000+n,terminalAt:1700000001000+n,terminalNotified:true});}});
    const store=new OperationStore(f.db,'native');assert.equal(store.journalReady,false);
    assert.equal(f.sqlite.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='operation_index_v1'").get(),undefined);
    store.prepareStep();assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS n FROM operation_native_v2').get()!.n,16);
    assert.throws(()=>store.activeStats(),/counter authority|index is unavailable/);
    finish(store,5000);
    assert.equal(store.journalReady,true);assert.equal(store.stats().eligible,10000);
    let passes=0;while(store.stats().eligible>1000){for(const {key} of store.excessRetention())store.delete(key);if(++passes>100)assert.fail('Oversized ordinary retention did not converge');}
    assert.equal(store.stats().eligible,1000);
    assert.equal(f.sqlite.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='operation_index_v1'").get(),undefined);
  }finally{f.close();}
});

test('legacy expiry during migration resets reverse verification and never retains unverified receipt evidence',()=>{
  const f=fixture();try{
    const original=op('expiring');f.db.put('operation/expiring',original);const store=new OperationStore(f.db,'native');
    for(let n=0;n<100&&store.progress().stage!=='READY';n++)store.prepareStep();assert.equal(store.progress().stage,'READY');
    const expired=f.db.get<Record<string,unknown>>('operation/expiring');delete expired.result;f.db.put('operation/expiring',expired);
    store.prepareStep();assert.equal(store.progress().stage,'VERIFY_NATIVE');finish(store);assert.equal(store.get('operation/expiring')!.result,undefined);assert.equal(store.receiptDigest('operation/expiring'),undefined);
  }finally{f.close();}
});

test('incomplete phase/timestamp state blocks cutover rather than manufacturing an active terminal row',()=>{
  const f=fixture();try{
    const incomplete={phase:'SUCCEEDED',tool:'read',sequence:1,createdAt:1,deadlineMs:2};f.db.put('operation/incomplete',incomplete);
    const store=new OperationStore(f.db,'native');assert.throws(()=>store.prepareStep(),/SQLITE_RECORD_CORRUPT/);assert.equal(store.blocked,true);assert.deepEqual(f.db.get('operation/incomplete'),incomplete);assert.equal(f.db.get('schema'),undefined);
  }finally{f.close();}
});

test('R04 partial terminal index excludes active rows, preserves terminal ordering and old physical schema',()=>{
  const f=fixture();
  try {
    const store=new OperationStore<StoredOperation&Record<string,unknown>>(f.db,'native');
    finish(store);
    const ddl=f.sqlite.prepare("SELECT sql FROM sqlite_master WHERE name='operation_native_terminal_v2'").get() as {sql:string};
    assert.match(ddl.sql,/WHERE terminal IS NOT NULL/);
    const current={...op('partial-index'),phase:'ADMITTED',terminalAt:undefined,
      terminalNotified:undefined,result:undefined};
    store.put('operation/partial-index',current);
    assert.equal(f.sqlite.prepare("SELECT COUNT(*) AS n FROM operation_native_v2 WHERE terminal IS NOT NULL").get()!.n,0);
    assert.equal(f.sqlite.prepare('SELECT activeCount FROM operation_native_stats_v2 WHERE id=1').get()!.activeCount,1);
    const dispatched=store.get('operation/partial-index')!;
    dispatched.phase='DISPATCHED';
    store.put('operation/partial-index',dispatched);
    const running=store.get('operation/partial-index')!;
    running.phase='RUNNING';
    store.put('operation/partial-index',running);
    const terminal=store.get('operation/partial-index')!;
    terminal.phase='SUCCEEDED';
    terminal.terminalAt=Date.now();
    terminal.terminalNotified=true;
    terminal.result={operationId:'partial-index',status:'SUCCEEDED',effectState:'NONE'};
    store.put('operation/partial-index',terminal);
    assert.equal(f.sqlite.prepare("SELECT COUNT(*) AS n FROM operation_native_v2 WHERE terminal IS NOT NULL").get()!.n,1);
    assert.ok(store.lastActivityAt()>0);
    f.sqlite.exec("DROP INDEX operation_native_terminal_v2");
    f.sqlite.exec("CREATE INDEX operation_native_terminal_v2 ON operation_native_v2(terminal DESC)");
    const legacyShape=new OperationStore<StoredOperation&Record<string,unknown>>(f.db,'legacy');
    assert.equal(legacyShape.native,true);
    assert.equal(legacyShape.get('operation/partial-index')!.phase,'SUCCEEDED');
    legacyShape.delete('operation/partial-index');
    assert.equal(legacyShape.lastActivityAt(),0);
  }finally{f.close();}
});

test('R04 native small read selectors share canonical row, while large and mutating args retain external payloads',()=>{
  const f=fixture();
  try {
    const store=new OperationStore<StoredOperation&Record<string,unknown>>(f.db,'native');
    finish(store);
    const small={...op('small-read'),phase:'ADMITTED',terminalAt:undefined,
      terminalNotified:undefined,result:undefined,args:{files:[{path:'main.pjs'}]}};
    store.put('operation/small-read',small);
    assert.equal(f.sqlite.prepare("SELECT COUNT(*) AS n FROM operation_args_v2 WHERE key='operation/small-read'").get()!.n,0);
    const raw=f.sqlite.prepare("SELECT hasArgs,context FROM operation_native_v2 WHERE key='operation/small-read'").get() as {hasArgs:number;context:string};
    assert.equal(raw.hasArgs,0);
    assert.deepEqual(JSON.parse(raw.context).args,small.args);
    assert.deepEqual(store.get('operation/small-read'),JSON.parse(JSON.stringify(small)),
      'JSON-native storage preserves every explicit value but omits JS-only undefined properties');
    assert.deepEqual(store.budgetObligations().find(x=>x.tool==='read')?.args,small.args);
    const large={...op('large-read'),phase:'ADMITTED',terminalAt:undefined,
      terminalNotified:undefined,result:undefined,args:{files:[{path:'x'.repeat(2048)}]}};
    store.put('operation/large-read',large);
    assert.equal(f.sqlite.prepare("SELECT COUNT(*) AS n FROM operation_args_v2 WHERE key='operation/large-read'").get()!.n,1);
    assert.deepEqual(store.get('operation/large-read')?.args,large.args);
    const mutation={...op('mutating-read'),phase:'ADMITTED',terminalAt:undefined,
      terminalNotified:undefined,result:undefined,mutating:true,args:{files:[{path:'main.pjs'}]}};
    store.put('operation/mutating-read',mutation);
    assert.equal(f.sqlite.prepare("SELECT COUNT(*) AS n FROM operation_args_v2 WHERE key='operation/mutating-read'").get()!.n,1);
    const running=store.get('operation/small-read')!;
    running.phase='DISPATCHED';
    store.put('operation/small-read',running);
    running.phase='RUNNING';
    store.put('operation/small-read',running);
    const terminal=store.get('operation/small-read')!;
    terminal.phase='SUCCEEDED';
    terminal.terminalAt=Date.now();
    terminal.terminalNotified=true;
    terminal.result={operationId:'small-read',status:'SUCCEEDED',effectState:'NONE'};
    delete terminal.args;
    store.put('operation/small-read',terminal);
    assert.equal(f.sqlite.prepare("SELECT COUNT(*) AS n FROM operation_args_v2 WHERE key='operation/small-read'").get()!.n,0);
    assert.equal(store.get('operation/small-read')?.args,undefined);
    assert.equal(store.receiptDigest('operation/small-read')?.length,64);
    assert.equal(new OperationStore<StoredOperation&Record<string,unknown>>(f.db,'legacy').get('operation/small-read')?.phase,'SUCCEEDED');
  }finally{f.close();}
});
test('R04 small selector survives legacy migration, legacy external conversion and corruption is rejected',()=>{
  const f=fixture();
  try{
    const args={files:[{path:'main.pjs'}]};
    const legacy={...op('small-legacy'),args};
    f.db.put('operation/small-legacy',legacy);
    const store=new OperationStore<StoredOperation&Record<string,unknown>>(f.db,'native');
    finish(store);
    assert.deepEqual(store.get('operation/small-legacy')?.args,args);
    assert.equal(f.sqlite.prepare("SELECT COUNT(*) AS n FROM operation_args_v2 WHERE key='operation/small-legacy'").get()!.n,0);
    assert.deepEqual(store.budgetObligations().find(x=>x.tool==='read'),undefined);
    const sql="UPDATE operation_native_v2 SET context=? WHERE key=?";
    const native=f.sqlite.prepare("SELECT context FROM operation_native_v2 WHERE key='operation/small-legacy'").get() as {context:string};
    const bad=JSON.parse(native.context) as Record<string,unknown>;
    bad.args={files:[{path:'x'.repeat(2048)}]};
    f.db.query(sql,JSON.stringify(bad),'operation/small-legacy');
    assert.throws(()=>store.get('operation/small-legacy'),/SQLITE_RECORD_CORRUPT/);
  }finally{f.close();}
});
