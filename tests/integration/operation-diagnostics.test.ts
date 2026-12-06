import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {test} from 'node:test';
import {canonicalOperationJson} from '../../packages/contracts/src/canonical-operation.js';
import {createCapacityHarness} from './gateway-capacity-harness.js';
import {developmentFixtureFlags, issueSyntheticToken, syntheticMcp, upgradeSyntheticDevelopment} from '../fixtures/optimization-client.js';

test('REM-R66 authenticated trace correlates committed operation stages without exporting private data', async()=>{
  const h=await createCapacityHarness(1,developmentFixtureFlags);
  try {
    const f=h.fixtures[0]!;
    const target=await upgradeSyntheticDevelopment(h,f);
    await h.browser(f,'release');
    f.lease=await h.executionRequest('/api/v1/tab/claim',{workspaceId:f.workspaceId,binding:f.binding,
      adapterVersion:'2',tabInstanceId:'diagnostic-fixture',terminalAckVersion:1});
    const token=await issueSyntheticToken(h,f);
    const route='/api/v1/admin/workspaces/'+f.workspaceId+'/operation-diagnostics';
    const rejected=await h.mf.dispatchFetch('https://capacity.test'+route,{headers:{Authorization:'Bearer '+token}});
    assert.ok([401,403].includes(rejected.status));
    const admitted=await syntheticMcp(h,f,token,'read',{target,operationKey:'k2.'+Date.now()+'.'+crypto.randomUUID(),
      files:[{path:'scratch/private-fixture.txt'}]});
    assert.equal(admitted.phase,'ADMITTED');
    const operationId=admitted.operationId;
    await h.browser(f,'poll',{waitMs:0});
    await h.browser(f,'reply',{operationId,phase:'RUNNING'});
    const result={
      operationId,status:'SUCCEEDED',effectState:'NONE',data:{text:'synthetic-private-payload'},
    };
    const acknowledged=await h.browser(f,'reply',{operationId,phase:'SUCCEEDED',result});
    const receiptId='v2:'+createHash('sha256').update(canonicalOperationJson(result)).digest('hex');
    assert.equal(acknowledged.terminalAccepted,true);
    assert.equal(acknowledged.receiptDigest,receiptId);
    const projected=await syntheticMcp(h,f,token,'operation_status',{target,operationId});
    assert.equal(projected.phase,'SUCCEEDED');
    await assert.rejects(h.browser(f,'reply',{operationId,phase:'RUNNING'}),/CONFLICT/);
    const report=await h.get(route);
    assert.equal(report.schemaVersion,1);
    const events=report.events as {operationId:string;stage:string;traceId:string;scopeFingerprint:string;
      requestId:string;receiptId:string|null;durationMs:number;causeCode:string|null;retry:string|null}[];
    assert.deepEqual(events.map(row=>row.stage),['ADMITTED','DISPATCH_EXPOSED','EXECUTION_STARTED',
      'TERMINAL_PERSISTED','ACK_PERSISTED','TERMINAL_PROJECTED','FAILURE']);
    assert.ok(events.every(row=>row.operationId===operationId&&row.traceId===admitted.traceId));
    assert.ok(events.every(row=>/^[a-f0-9-]{36}$/.test(row.requestId)&&Number.isSafeInteger(row.durationMs)&&row.durationMs>=0));
    assert.equal(new Set(events.map(row=>row.requestId)).size,events.length);
    assert.ok(events.slice(3).every(row=>row.receiptId===receiptId));
    assert.equal(events.at(-2)?.retry,'READ_ONLY');
    assert.equal(events.at(-1)?.causeCode,'CONFLICT');
    assert.equal(new Set(events.map(row=>row.scopeFingerprint)).size,1);
    assert.match(events[0]!.scopeFingerprint,/^[a-f0-9]{64}$/);
    assert.doesNotMatch(JSON.stringify(report),/synthetic-private-payload|private-fixture|Bearer/);
  }finally{await h.close();}
});

test('REM-R66 a lost Activity acknowledgement retains the canonical outcome and its exact causal trace',async()=>{
  const h=await createCapacityHarness(1,developmentFixtureFlags,{entryPoint:'tests/fixtures/optimization-fault-runtime.ts'});
  try{
    const f=h.fixtures[0]!,target=await upgradeSyntheticDevelopment(h,f),token=await issueSyntheticToken(h,f);
    const stub=h.wns.get(h.wns.idFromName(f.workspaceId));
    const route='/api/v1/admin/workspaces/'+f.workspaceId+'/operation-diagnostics';
    const call=await syntheticMcp(h,f,token,'read',{target,operationKey:'k2.'+Date.now()+'.'+crypto.randomUUID(),
      files:[{path:'scratch/fixture.txt'}]});
    const operationId=call.operationId,result={operationId,status:'SUCCEEDED',effectState:'NONE',data:{fixture:true}};
    const receiptId='v2:'+createHash('sha256').update(canonicalOperationJson(result)).digest('hex');
    await h.browser(f,'poll',{waitMs:0});
    await h.browser(f,'reply',{operationId,phase:'RUNNING'});
    await h.internal(stub,'/__fixture_faults',{clearAlarm:true,alarmFailures:8});
    await h.internal(h.registry,'/__fixture_faults',{dropAckPath:'/internal/terminal',dropAcks:1});
    await h.browser(f,'reply',{operationId,phase:'SUCCEEDED',result});
    const before=(await h.get(route)).events as {operationId:string;stage:string;causeCode:string;traceId:string;receiptId:string}[];
    const failures=before.filter(event=>event.stage==='FAILURE');
    assert.equal(failures.length,1);
    assert.equal(failures[0]?.operationId,operationId);
    assert.equal(failures[0]?.causeCode,'GATEWAY_DEGRADED');
    assert.equal(failures[0]?.traceId,call.traceId);
    assert.equal(failures[0]?.receiptId,receiptId);
    assert.equal(before.some(event=>event.stage==='ACK_PERSISTED'),false);
    await h.internal(stub,'/__fixture_faults',{now:Date.now()+2500});
    const settled=await syntheticMcp(h,f,token,'operation_status',{target,operationId});
    assert.equal(settled.phase,'SUCCEEDED');
    assert.deepEqual(settled.data,result);
    const events=(await h.get(route)).events as typeof before;
    assert.deepEqual(events.filter(event=>event.stage==='ACK_PERSISTED').map(event=>event.receiptId),[receiptId]);
    const activity=await h.get('/api/v1/admin/activity');
    assert.equal((activity.items as {operationId:string}[]).filter(event=>event.operationId===operationId).length,1);
    assert.doesNotMatch(JSON.stringify(events),/fixture\.txt|Synthetic lost acknowledgement/);
  }finally{await h.close();}
});

test('REM-R66 an alarm records only the committed deadline receipt after a failed terminal write',async()=>{
  const h=await createCapacityHarness(1,developmentFixtureFlags,{entryPoint:'tests/fixtures/optimization-fault-runtime.ts'});
  try{
    const f=h.fixtures[0]!,target=await upgradeSyntheticDevelopment(h,f),token=await issueSyntheticToken(h,f);
    const stub=h.wns.get(h.wns.idFromName(f.workspaceId));
    const route='/api/v1/admin/workspaces/'+f.workspaceId+'/operation-diagnostics';
    const admitted=await syntheticMcp(h,f,token,'write',{target,operationKey:'k2.'+Date.now()+'.'+crypto.randomUUID(),
      files:[{path:'scratch/hidden-timeout.txt',content:'synthetic-private-timeout-body',encoding:'utf8',ifAbsent:true}]});
    assert.equal(admitted.phase,'ADMITTED');
    const operationId=String(admitted.operationId);
    const polled=await h.browser(f,'poll',{waitMs:0});
    const [envelope]=polled.operations as {operationId:string;deadlineMs:number}[];
    assert.equal(envelope?.operationId,operationId);
    await h.browser(f,'reply',{operationId,phase:'RUNNING'});
    const terminalEvents=async()=>((await h.get(route)).events as {operationId:string;stage:string;traceId:string;
      requestId:string;receiptId:string;causeCode:string;durationMs:number}[]).filter(event=>event.operationId===operationId&&
        (event.stage==='TERMINAL_PERSISTED'||event.stage==='ACK_PERSISTED'));
    await h.internal(stub,'/__fixture_faults',{now:envelope!.deadlineMs+1,clearAlarm:true,
      sqlPattern:'INSERT INTO records',sqlKey:'operation/'+operationId,sqlFailures:1});
    await assert.rejects(h.internal(stub,'/__fixture_alarm',{}));
    assert.deepEqual(await terminalEvents(),[]);
    await h.internal(stub,'/__fixture_alarm',{});
    const settled=await h.status(f,operationId);
    assert.equal(settled.phase,'UNKNOWN');
    const receiptId='v2:'+createHash('sha256').update(canonicalOperationJson(settled.data)).digest('hex');
    const events=await terminalEvents();
    assert.deepEqual(events.map(event=>event.stage),['TERMINAL_PERSISTED','ACK_PERSISTED']);
    assert.ok(events.every(event=>event.receiptId===receiptId&&event.traceId===admitted.traceId));
    assert.equal(events[0]?.causeCode,'EFFECT_UNKNOWN');
    assert.match(events[0]!.requestId,/^[a-f0-9-]{36}$/);
    assert.ok(Number.isSafeInteger(events[0]!.durationMs)&&events[0]!.durationMs>=0);
    await h.internal(stub,'/__fixture_alarm',{});
    assert.deepEqual(await terminalEvents(),events);
    assert.doesNotMatch(JSON.stringify(await h.get(route)),/hidden-timeout|synthetic-private-timeout-body/);
  }finally{await h.close();}
});
