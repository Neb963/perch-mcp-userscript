import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createCapacityHarness} from './gateway-capacity-harness.js';
import {activateSyntheticNative,issueSyntheticToken,syntheticMcp,fixtureSnapshot,metricDelta}
  from '../fixtures/optimization-client.js';
import {versionedReceiptDigest} from '../../apps/gateway/src/operation-store.js';
import {createHash} from 'node:crypto';

test('R04 native v2 RUNNING acknowledgment avoids unrelated maintenance yet expires its exact operation fail-closed', {timeout:45_000}, async()=>{
  const h=await createCapacityHarness(1,{
    DEVELOPMENT_CONTRACT_V2_ENABLED:'true',
    DEVELOPMENT_CONTRACT_V2_EXECUTION_ENABLED:'true',
    CANONICAL_STORAGE_MODE:'native',
    BINARY_PAYLOADS_ENABLED:'true',
  },{entryPoint:'tests/fixtures/optimization-runtime.ts'});
  try {
    const f=h.fixtures[0]!;
    await activateSyntheticNative(h,f);
    const admin='/api/v1/admin';
    const old=await h.get(admin+'/workspaces/'+f.workspaceId);
    const connector=await h.get(admin+'/agents/'+f.agentId);
    const upgraded=await h.request(admin+'/connectors/'+f.agentId+'/upgrade',{
      expectedRevision:connector.revision,expectedWorkspaceRevision:old.revision,
      acknowledgeReauthorization:true,
    });
    const bound=upgraded.workspace as Record<string,unknown>;
    const target='w2.'+f.workspaceId+'.'+bound.assignmentGeneration+'.'+bound.bindingGeneration;
    f.lease=await h.executionRequest('/api/v1/tab/claim',{
      workspaceId:f.workspaceId,binding:f.binding,adapterVersion:'2',tabInstanceId:'r04-running-fence',
    });
    const token=await issueSyntheticToken(h,f);
    const invoke=async()=> {
      const operationKey='k2.'+Date.now()+'.'+crypto.randomUUID();
      const admitted=await syntheticMcp(h,f,token,'read',{target,operationKey,
        files:[{path:'main.pjs'}]});
      assert.equal(admitted.phase,'ADMITTED');
      const poll=await h.browser(f,'poll',{waitMs:0});
      assert.equal((poll.operations as Record<string,unknown>[])[0]?.operationId,admitted.operationId);
      return {operationId:String(admitted.operationId),operationKey};
    };
    const normal=await invoke();
    const before=await fixtureSnapshot(h,f);
    await h.browser(f,'reply',{operationId:normal.operationId,phase:'RUNNING'});
    const cost=metricDelta(before,await fixtureSnapshot(h,f));
    assert.ok(cost.workspace,'A native Workspace metric sample is required');
    assert.equal(cost.workspace.requests,1);
    assert.ok((cost.workspace.sqlReads??Infinity)<20,
      'RUNNING acknowledgement should not enumerate global expiry and maintenance indexes');
    await h.browser(f,'reply',{operationId:normal.operationId,phase:'SUCCEEDED',result:{
      operationId:normal.operationId,status:'SUCCEEDED',effectState:'NONE',data:{fixture:true},
    }});
    const result=await syntheticMcp(h,f,token,'operation_status',{target,operationKey:normal.operationKey});
    assert.equal(result.phase,'SUCCEEDED');
    const expired=await invoke();
    const w=h.wns.get(h.wns.idFromName(f.workspaceId));
    const forced=await w.fetch('https://internal/__fixture_expire_operation',{
      method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({operationId:expired.operationId}),
    });
    assert.equal(forced.status,200);
    assert.equal((await forced.json() as {changed:number}).changed,1);
    await assert.rejects(h.browser(f,'reply',{operationId:expired.operationId,phase:'RUNNING'}),
      /CONFLICT|CANCELLED|EFFECT_UNKNOWN/);
    const status=await syntheticMcp(h,f,token,'operation_status',{target,operationKey:expired.operationKey},true);
    assert.equal(status.phase,'REJECTED');
    assert.equal(status.effectState,'NONE');
    assert.equal(status.resultUnavailableReason,'EXECUTION_TIMEOUT');
    assert.equal((status.executionError as {code:string}).code,'TIMEOUT');
    const late=await invoke();
    const second=h.wns.get(h.wns.idFromName(f.workspaceId));
    const forcedTerminal=await second.fetch('https://internal/__fixture_expire_operation',{
      method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({operationId:late.operationId}),
    });
    assert.equal(forcedTerminal.status,200);
    assert.equal((await forcedTerminal.json() as {changed:number}).changed,1);
    const observation={operationId:late.operationId,status:'SUCCEEDED',effectState:'NONE',
      data:{fixture:'confirmed-after-deadline'}};
    await h.browser(f,'reply',{operationId:late.operationId,phase:'SUCCEEDED',result:observation});
    const lateStatus=await syntheticMcp(h,f,token,'operation_status',{target,operationKey:late.operationKey},true);
    assert.equal(lateStatus.phase,'REJECTED');
    assert.equal(lateStatus.effectState,'NONE');
    const evidence=lateStatus.lateEvidence as {observations:Array<{digest:string}>};
    assert.deepEqual(evidence.observations.map(row=>row.digest),[versionedReceiptDigest(observation)],
      'The original timeout remains canonical and the late body has independent retained evidence.');
  }finally{await h.close();}
});

test('REM-R15 late contradictions survive exact retries, restart and UTF-8 evidence exhaustion',{timeout:45_000},async t=>{
  const persistDirectory=await mkdtemp(join(tmpdir(),'perch-r15-evidence-'));
  t.after(()=>rm(persistDirectory,{recursive:true,force:true}));
  const h=await createCapacityHarness(1,{DEVELOPMENT_CONTRACT_V2_ENABLED:'true',DEVELOPMENT_CONTRACT_V2_EXECUTION_ENABLED:'true',
    CANONICAL_STORAGE_MODE:'native',BINARY_PAYLOADS_ENABLED:'true'},{entryPoint:'tests/fixtures/optimization-runtime.ts',persistDirectory});
  try{
    const f=h.fixtures[0]!;
    await activateSyntheticNative(h,f);
    const route='/api/v1/admin/workspaces/'+f.workspaceId;
    const before=await h.get(route),connector=await h.get('/api/v1/admin/agents/'+f.agentId);
    const upgrade=await h.request('/api/v1/admin/connectors/'+f.agentId+'/upgrade',{expectedRevision:connector.revision,
      expectedWorkspaceRevision:before.revision,acknowledgeReauthorization:true});
    const binding=upgrade.workspace as Record<string,unknown>;
    const target=`w2.${f.workspaceId}.${binding.assignmentGeneration}.${binding.bindingGeneration}`;
    f.lease=await h.executionRequest('/api/v1/tab/claim',{workspaceId:f.workspaceId,binding:f.binding,
      adapterVersion:'2',tabInstanceId:'r15-late-evidence'});
    const token=await issueSyntheticToken(h,f);
    for(const scenario of ['success-first','failure-first','partial'] as const){
      const operationKey=`k2.${Date.now()}.${crypto.randomUUID()}`;
      const admitted=await syntheticMcp(h,f,token,'read',{target,operationKey,files:[{path:'main.pjs'}]});
      assert.equal(admitted.phase,'ADMITTED');
      const operationId=String(admitted.operationId);
      const dispatched=await h.browser(f,'poll',{waitMs:0});
      assert.equal((dispatched.operations as Array<{operationId:string}>)[0]?.operationId,operationId);
      await h.browser(f,'reply',{operationId,phase:'RUNNING'});
      const partial=scenario==='partial';
      const original={operationId,status:partial?'PARTIAL':'UNKNOWN',effectState:partial?'PARTIAL':'POSSIBLE',
        error:{code:partial?'PARTIAL_EFFECT':'EFFECT_UNKNOWN',
        message:'Synthetic lost execution acknowledgement.',retryable:false,recovery:'Inspect the original receipt.'}};
      const send=(result:{status:string}&Record<string,unknown>)=>h.browser(f,'reply',{operationId,phase:result.status,result});
      const status=()=>syntheticMcp(h,f,token,'operation_status',{target,operationKey});
      const error={code:'PROVIDER_REJECTED',message:'Synthetic failed observation.',retryable:false,recovery:'Inspect the original receipt.'};
      const verified={operationId,status:'SUCCEEDED',effectState:'VERIFIED',data:{fixture:1}};
      const failed={operationId,status:'REJECTED',effectState:'NONE',error};
      const first=scenario==='failure-first'?failed:verified,second=scenario==='failure-first'?verified:failed;
      assert.equal((await send(original)).terminalAccepted,true);
      assert.equal((await send(original)).terminalAccepted,true);
      assert.equal((await status()).lateEvidence,undefined);
      const ordered:Array<{status:string}&Record<string,unknown>>=[first,second];
      await send(first);
      const repeated=await Promise.all([send(second),send(first),send(second)]);
      assert.equal(repeated.every(reply=>reply.terminalAccepted===false),true);
      const nearCapacity={...verified,data:{fixture:'😀'.repeat(125_000)}};
      const omitted={...verified,data:{fixture:'😀'.repeat(6_400)}};
      assert.ok(JSON.stringify(nearCapacity).length+JSON.stringify(omitted).length<512*1024);
      assert.ok(Buffer.byteLength(JSON.stringify(nearCapacity))+Buffer.byteLength(JSON.stringify(omitted))>512*1024);
      await send(nearCapacity);
      await assert.rejects(send(omitted),/EVIDENCE_CAPACITY/);
      await assert.rejects(send({...omitted,data:{fixture:'😀'.repeat(7_000)}}),/EVIDENCE_CAPACITY/);
      ordered.push(nearCapacity);
      await h.restart();
      const retained=await status();
      assert.equal(retained.phase,original.status);
      assert.equal(retained.effectState,partial?'PARTIAL':'UNKNOWN');
      assert.equal((retained.data as {error:{message:string}}).error.message,original.error.message);
      assert.equal(Object.hasOwn(retained,'lateObservation'),false,
        'Original-Grant status returns observation metadata without any individually recoverable body.');
      const evidence=retained.lateEvidence as {observations:Array<{digest:string;scopeDigest:string}>;
        rejected:{digest:string};verifiedOutcome:boolean;verifiedEffect:boolean;contradictory:boolean};
      assert.deepEqual(evidence.observations.map(row=>row.digest),ordered.map(versionedReceiptDigest));
      assert.equal(new Set(evidence.observations.map(row=>row.scopeDigest)).size,1);
      assert.equal(evidence.rejected.digest,versionedReceiptDigest(omitted));
      assert.equal(evidence.verifiedOutcome,true);
      assert.equal(evidence.verifiedEffect,false);
      assert.equal(evidence.contradictory,true);
      assert.equal((await send(original)).terminalAccepted,true);
      const receiptUrl=(digest:string)=>`${route}/recovery?operationId=${operationId}&receiptDigest=${encodeURIComponent(digest)}`;
      assert.deepEqual((await h.get(receiptUrl(evidence.observations[0]!.digest))).result,first);
      const exported=await h.get(receiptUrl(versionedReceiptDigest(nearCapacity)));
      assert.deepEqual(exported.result,nearCapacity);
      assert.equal(exported.operationId,operationId);
      const {origin,adminCredential}=h.syntheticPairing();
      const marker=await h.mf.dispatchFetch(origin+receiptUrl(evidence.rejected.digest),{
        headers:{Authorization:'Bearer '+adminCredential}});
      assert.equal(marker.status,404);
      assert.equal((await marker.json() as {code:string}).code,'NOT_FOUND');
      const foreign=await h.mf.dispatchFetch(origin+receiptUrl(versionedReceiptDigest(nearCapacity)),{
        headers:{Authorization:'Bearer '+token}});
      assert.equal(foreign.status,401);
    }
  }finally{await h.close();}
});

test('REM-R15 predecessor late observations are inventoried and exportable without a new receipt',{timeout:45_000},async t=>{
  for(const mode of ['legacy','native'] as const)await t.test(mode,async()=>{
    const h=await createCapacityHarness(1,{CANONICAL_STORAGE_MODE:mode},
      {entryPoint:'tests/fixtures/optimization-fault-runtime.ts'});
    try{
      const f=h.fixtures[0]!,stub=h.wns.get(h.wns.idFromName(f.workspaceId));
      if(mode==='native')await activateSyntheticNative(h,f);
      const admission=await h.admit(f);
      const operationId=String(admission.operationId);
      assert.equal((await h.browser(f,'poll',{waitMs:0})).operations instanceof Array,true);
      await h.browser(f,'reply',{operationId,phase:'RUNNING'});
      const original={operationId,status:'UNKNOWN',effectState:'POSSIBLE',
        error:{code:'EFFECT_UNKNOWN',message:'Original synthetic outcome.',retryable:false,recovery:'Inspect the receipt.'}};
      await h.browser(f,'reply',{operationId,phase:'UNKNOWN',result:original});
      const fixture=(action:string)=>h.internal(stub,'/__fixture_predecessor_observations',{operationId,action});
      const saved=await fixture('seed');
      const route='/api/v1/admin/workspaces/'+f.workspaceId;
      const migration=route+'/storage-migration';
      const current=await h.get(route);
      const advance=()=>h.request(migration,{action:'backfill-late-evidence',expectedRevision:current.revision});
      const firstStep=await advance();
      assert.equal((firstStep.lateEvidence as {stage:string}).stage,'BACKFILL');
      assert.equal((firstStep.lateEvidence as {verifiedObservations:number}).verifiedObservations,1);

      await h.internal(stub,'/__fixture_restart',{});
      const beforeFault=await h.get(migration);
      await h.internal(stub,'/__fixture_faults',{sqlPattern:'INSERT INTO operation_evidence_entry_v1',sqlFailures:1});
      await assert.rejects(advance,/GATEWAY_DEGRADED/);
      assert.deepEqual((await h.get(migration)).lateEvidence,beforeFault.lateEvidence);
      const secondStep=await advance();
      assert.equal((secondStep.lateEvidence as {stage:string}).stage,'READY');
      const progress=secondStep.lateEvidence as {examinedRows:number;verifiedObservations:number;verifiedObservationBytes:number};
      assert.equal(progress.examinedRows,20);
      assert.equal(progress.verifiedObservations,2);
      await h.internal(stub,'/__fixture_restart',{});
      let bytes=0;
      const after=await fixture('inspect');
      for(const [index,field] of (['first','last'] as const).entries()){
        const row=saved[field] as {operationId:string;lateObservation:unknown;terminalAt:number};
        const literal=JSON.stringify(row.lateObservation);
        bytes+=Buffer.byteLength(literal);
        // Independent expected bytes for the sorted JSON digest of the pinned predecessor fixture.
        const digest='v2:'+createHash('sha256').update('{"data":{"text":"補足\\u0000😀"},"effectState":"NONE","operationId":'+
          JSON.stringify(row.operationId)+',"status":"SUCCEEDED"}').digest('hex');
        const recovered=await h.get(route+'/recovery?operationId='+row.operationId+'&receiptDigest='+encodeURIComponent(digest));
        assert.deepEqual(recovered.result,row.lateObservation);
        assert.deepEqual((after.copies as unknown[])[index],{operationId:row.operationId,body:literal});
        assert.equal((recovered.observation as {source:string}).source,'LEGACY');
        assert.equal((recovered.observation as {recordedAt:number|null}).recordedAt,null);
        const {lateEvidenceTracked,evidenceReserved,...preserved}=after[field] as Record<string,unknown>;
        assert.equal(lateEvidenceTracked,true);
        assert.equal(evidenceReserved,true);
        assert.deepEqual(preserved,row);
      }
      assert.equal(progress.verifiedObservationBytes,bytes);
      assert.equal((await h.status(f,operationId)).status,'UNKNOWN');
      assert.deepEqual((await advance()).lateEvidence,secondStep.lateEvidence);
    }finally{await h.close();}
  });
});
