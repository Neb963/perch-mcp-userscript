import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createCapacityHarness} from './gateway-capacity-harness.js';
import {developmentFixtureFlags, issueSyntheticToken, syntheticMcp, upgradeSyntheticDevelopment} from '../fixtures/optimization-client.js';

test('REM-R66 authenticated trace correlates committed operation stages without exporting private data', async()=>{
  const h=await createCapacityHarness(1,developmentFixtureFlags);
  try {
    const f=h.fixtures[0]!;
    const target=await upgradeSyntheticDevelopment(h,f);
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
    await h.browser(f,'reply',{operationId,phase:'SUCCEEDED',result:{
      operationId,status:'SUCCEEDED',effectState:'NONE',data:{text:'synthetic-private-payload'},
    }});
    const report=await h.get(route);
    assert.equal(report.schemaVersion,1);
    const events=report.events as {operationId:string;stage:string;traceId:string;scopeFingerprint:string}[];
    assert.deepEqual(events.map(row=>row.stage),['ADMITTED','DISPATCH_EXPOSED','TERMINAL_PERSISTED','ACK_PERSISTED']);
    assert.ok(events.every(row=>row.operationId===operationId&&row.traceId===admitted.traceId));
    assert.equal(new Set(events.map(row=>row.scopeFingerprint)).size,1);
    assert.match(events[0]!.scopeFingerprint,/^[a-f0-9]{64}$/);
    assert.doesNotMatch(JSON.stringify(report),/synthetic-private-payload|private-fixture|Bearer/);
  }finally{await h.close();}
});
