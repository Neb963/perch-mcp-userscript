import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createCapacityHarness} from './gateway-capacity-harness.js';
import {activateSyntheticNative} from '../fixtures/optimization-client.js';
import {authorizeSyntheticOfflineAccess} from '../fixtures/oauth-refresh-client.js';
import {zeroBudget,type BudgetState} from '../../apps/gateway/src/admission-budget.js';
const entryPoint='tests/fixtures/admission-budget-runtime.ts';
type Harness=Awaited<ReturnType<typeof createCapacityHarness>>;
async function harness(native:boolean, exchangedGrant=false) {
  const h=await createCapacityHarness(1,{ADMISSION_BUDGET_ENABLED:'true',ADMISSION_BUDGET_BASELINE_JSON:JSON.stringify(zeroBudget()),
    ...(native?{CANONICAL_STORAGE_MODE:'native',BINARY_PAYLOADS_ENABLED:'true'}:{})},{entryPoint});
  try {
    const f=h.fixtures[0]!;
    if(native)await activateSyntheticNative(h,f);
    if(exchangedGrant){
      // The clock jumps across midnight. Use a completed exchange whose
      // consent remains live throughout this operation-budget measurement.
      const {clientId}=await authorizeSyntheticOfflineAccess(h,f);
      const grants=(await h.get('/api/v1/admin/grants')).items as Record<string,unknown>[];
      const grant=grants.find(row=>row.clientId===clientId);
      assert.ok(grant);
      f.props={grantId:grant.id,agentId:grant.agentId,workspaceId:grant.workspaceId,bindingRevision:grant.bindingRevision};
    }
    return h;
  }
  catch(error){await h.close();throw error;}
}
async function budget(h:Harness,body?:Record<string,unknown>):Promise<BudgetState|null> {
  const f=h.fixtures[0]!,stub=h.wns.get(h.wns.idFromName(f.workspaceId));
  const response=await stub.fetch('https://internal/__fixture_budget',body?{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)}:{});
  assert.equal(response.status,200);return (await response.json() as {state:BudgetState|null}).state;
}
async function clock(h:Harness,now:number,seedLease=true) {
  const result=await h.registry.fetch('https://internal/__fixture_faults',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({now})});
  assert.equal(result.status,200);
  if(seedLease)await budget(h,{action:'clock',now});
  else {
    const f=h.fixtures[0]!,stub=h.wns.get(h.wns.idFromName(f.workspaceId));
    const advanced=await stub.fetch('https://internal/__fixture_faults',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({now})});
    assert.equal(advanced.status,200);
  }
}
const result=(operationId:string)=>({operationId,status:'SUCCEEDED',effectState:'VERIFIED',data:{fixture:true}});
for(const native of [false,true]) {
  const mode=native?'native':'legacy';
  test(`${mode}: exhausted or corrupt admission accounting never rejects an already admitted terminal result`,{timeout:30000},async()=>{
    const h=await harness(native);
    try {
      const f=h.fixtures[0]!,op=await h.admit(f),operationId=String(op.operationId);
      assert.ok(await budget(h),'Admission must durably reserve local headroom.');
      await budget(h,{action:'saturate',ratio:1});
      await assert.rejects(()=>h.admit(f),(error)=>(error as {status:number}).status===429);
      const polled=await h.browser(f,'poll',{waitMs:0});
      assert.equal((polled.operations as {operationId:string}[])[0]?.operationId,operationId);
      await h.browser(f,'reply',{operationId,phase:'RUNNING'});
      await budget(h,{action:'corrupt'});
      const stub=h.wns.get(h.wns.idFromName(f.workspaceId));
      assert.equal((await stub.fetch('https://internal/__fixture_faults',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({sqlPattern:'^(?:INSERT|UPDATE|DELETE)',sqlFailures:1})})).status,200);
      await assert.rejects(()=>h.browser(f,'reply',{operationId,phase:'SUCCEEDED',result:result(operationId)}),
        error=>(error as {status:number}).status===503);
      assert.equal((await h.status(f,operationId)).status,'RUNNING','Provider persistence failure must not report a successful terminal commit.');
      assert.equal((await stub.fetch('https://internal/__fixture_faults',{method:'POST',headers:{'Content-Type':'application/json'},body:'{}'})).status,200);
      await h.browser(f,'reply',{operationId,phase:'SUCCEEDED',result:result(operationId)});
      assert.equal((await h.status(f,operationId)).status,'SUCCEEDED');
      const recovery=await h.get('/api/v1/admin/workspaces/'+f.workspaceId+'/recovery');
      assert.equal(recovery.workspaceId,f.workspaceId);
      assert.equal((recovery.admissionBudget as {reason:string}).reason,'ACCOUNTING_UNAVAILABLE');
      await assert.rejects(()=>h.admit(f),(error)=>(error as {status:number}).status===503);
    } finally {await h.close();}
  });
  test(`${mode}: UTC rollover carries an admitted operation reservation through restart`,{timeout:30000},async()=>{
    const h=await harness(native,true);
    try {
      const f=h.fixtures[0]!;
      const beforeMidnight=(Math.floor(Date.now()/86_400_000)+1)*86_400_000-10_000,afterMidnight=beforeMidnight+10_000;
      await clock(h,beforeMidnight);
      const first=await h.admit(f),old=await budget(h);
      assert.ok(old);
      await clock(h,afterMidnight,false);
      const stub=h.wns.get(h.wns.idFromName(f.workspaceId));
      assert.equal((await stub.fetch('https://internal/__fixture_restart')).status,200);
      await h.admit(f);
      const next=await budget(h);assert.ok(next);
      assert.equal(next.utcDay,old.utcDay+1);
      assert.equal(next.admissions,1);
      assert.equal(next.reserved.sqlWrites,(old.reserved.sqlWrites-old.retainedCleanup.sqlWrites)*2+next.retainedCleanup.sqlWrites);
      assert.equal((await h.status(f,String(first.operationId))).status,'ADMITTED');
    } finally {await h.close();}
  });
  test(`REM-R16 ${mode}: historical overflow across UTC rollover preserves completion, cancellation and recovery`,
    {timeout:30000},async()=>{
      const h=await harness(native,true);
      try{
        const f=h.fixtures[0]!,stub=h.wns.get(h.wns.idFromName(f.workspaceId));
        const midnight=(Math.floor(Date.now()/86_400_000)+1)*86_400_000;
        const beforeMidnight=midnight-3000;
        await clock(h,beforeMidnight);
        await h.cycle(f);
        const activity=async()=>(await h.get('/api/v1/admin/activity?workspaceId='+f.workspaceId)).items as
          Array<{operationId:string;phase:string}>;
        const prior=(await activity())[0]!.operationId;
        const running=String((await h.admit(f)).operationId);
        const queued=String((await h.admit(f)).operationId);
        const poll=await h.browser(f,'poll',{waitMs:0});
        assert.deepEqual((poll.operations as Array<{operationId:string}>).map(row=>row.operationId),[running]);
        await h.browser(f,'reply',{operationId:running,phase:'RUNNING'});
        await h.internal(h.registry,'/__fixture_faults',{dropAckPath:'/internal/terminal',dropAcks:1000,now:beforeMidnight});
        const saturated=await budget(h,{action:'saturate',ratio:1});
        assert.ok(saturated);
        assert.deepEqual(await h.internal(stub,'/__fixture_terminal_backlog',{seedFrom:prior}),{pending:true,full:true});
        await clock(h,midnight,false);
        await h.internal(h.registry,'/__fixture_faults',{dropAckPath:'/internal/terminal',dropAcks:1000,now:midnight});
        await h.internal(stub,'/__fixture_restart',{});
        await h.internal(h.registry,'/__fixture_restart',{});
        await assert.rejects(h.admit(f),{status:429,message:/Terminal notice outbox is full/});
        const cancelled=await h.internal(stub,'/internal/cancel',{workspaceId:f.workspaceId,operationId:queued});
        assert.equal(cancelled.status,'CANCELLED');
        await h.browser(f,'reply',{operationId:running,phase:'SUCCEEDED',result:result(running)});
        assert.equal((await h.status(f,running)).status,'SUCCEEDED');
        const recovery=await h.get('/api/v1/admin/workspaces/'+f.workspaceId+'/recovery');
        assert.equal((recovery.admissionBudget as {staleDay:boolean}).staleDay,true);
        assert.deepEqual(await budget(h),saturated);
        await h.internal(h.registry,'/__fixture_faults',{dropAcks:0,now:midnight+65_000});
        await clock(h,midnight+65_000,false);
        for(let page=0;page<6;page++)await h.internal(stub,'/__fixture_alarm',{});
        assert.deepEqual(await h.internal(stub,'/__fixture_terminal_backlog',{}),{pending:false,full:false});
        // The retained terminal history still requires cleanup headroom.
        // Rollover now evaluates that budget instead of the outbox cap.
        await assert.rejects(h.admit(f),{status:429,message:/Local Workspace .* estimate would reach/});
        assert.deepEqual(await budget(h),saturated);
        const delivered=await activity();
        for(const [operationId,phase]of [[queued,'CANCELLED'],[running,'SUCCEEDED']])
          assert.deepEqual(delivered.filter(row=>row.operationId===operationId).map(row=>row.phase),[phase]);
      }finally{await h.close();}
    });
  test(`${mode}: rollover reserves already-notified retained results beyond active-operation carry`,{timeout:30000},async()=>{
    const h=await harness(native,true);
    try {
      const f=h.fixtures[0]!,midnight=(Math.floor(Date.now()/86_400_000)+1)*86_400_000;
      await clock(h,midnight-20_000);await h.cycle(f);
      const activity=await h.get('/api/v1/admin/activity');
      const operationId=String((activity.items as {operationId:string}[])[0]!.operationId);
      await clock(h,midnight,false);await h.admit(f);
      const current=await budget(h);assert.ok(current);
      assert.ok(current.cleanupSummary.retainedOperations>=1);
      assert.ok(current.cleanupSummary.retainedResultBytes>0);
      assert.ok(current.retainedCleanup.sqlWrites>=32);
      const retained=await h.status(f,operationId);
      assert.equal(retained.status,'SUCCEEDED');assert.ok(retained.data);
    } finally {await h.close();}
  });
  test(`${mode}: missing initialized accounting denies admission while persisted results remain readable`,{timeout:30000},async()=>{
    const h=await harness(native);
    try {
      const f=h.fixtures[0]!;await h.cycle(f);
      const activity=await h.get('/api/v1/admin/activity');
      const operationId=String((activity.items as {operationId:string}[])[0]!.operationId);
      await budget(h,{action:'delete'});
      assert.equal((await h.status(f,operationId)).status,'SUCCEEDED');
      await assert.rejects(()=>h.admit(f),(error)=>(error as {status:number}).status===503);
      const polled=await h.browser(f,'poll',{waitMs:0});assert.deepEqual(polled.operations,[]);
      const recovery=await h.get('/api/v1/admin/workspaces/'+f.workspaceId+'/recovery');
      assert.equal(recovery.workspaceId,f.workspaceId);
      assert.equal((recovery.admissionBudget as {reason:string}).reason,'ACCOUNTING_UNAVAILABLE');
    } finally {await h.close();}
  });
}
