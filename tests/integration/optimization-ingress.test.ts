import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createCapacityHarness} from './gateway-capacity-harness.js';
import {fixtureSnapshot,metricDelta,issueSyntheticToken,syntheticMcp,upgradeSyntheticDevelopment,developmentFixtureFlags} from '../fixtures/optimization-client.js';
test('hermetic real OAuth/MCP ingress exposes separate SQL, DO, Worker, KV and alarm dimensions',{timeout:30000},async()=>{
  const h=await createCapacityHarness(1,developmentFixtureFlags, {entryPoint:'tests/fixtures/optimization-runtime.ts'});
  try {
    const f=h.fixtures[0]!,target=await upgradeSyntheticDevelopment(h,f),before=await fixtureSnapshot(h,f),token=await issueSyntheticToken(h,f);
    const auth=metricDelta(before,await fixtureSnapshot(h,f));
    assert.ok(auth.worker!.kvPut!>0,'actual OAuth SDK KV writes must be visible');
    const op=await syntheticMcp(h,f,token,'read',{target,operationKey:'k2.'+Date.now()+'.'+crypto.randomUUID(),files:[{path:'main.pjs'}]});
    const fetched=await h.browser(f,'poll',{waitMs:0});
    assert.equal((fetched.operations as {operationId:string}[])[0]!.operationId,op.operationId);
    const measured=metricDelta(before,await fixtureSnapshot(h,f));
    assert.ok(measured.registry!.sqlReads!>0&&measured.workspace!.sqlReads!>0);
    assert.ok(measured.registry!.requests!>0&&measured.worker!.requests!>0);
    assert.equal(measured.registry!.sqlFailures,0);
    assert.equal(measured.workspace!.sqlFailures,0);
  } finally {await h.close();}
});
test('terminal receipt arriving before delayed dispatch cannot later consume a permit',{timeout:30000},async()=>{
  const h=await createCapacityHarness(1);
  try {
    const f=h.fixtures[0]!,admitted=await h.admit(f),operationId=String(admitted.operationId);
    const cancelled=await h.internal(h.wns.get(h.wns.idFromName(f.workspaceId)),'/internal/cancel',{
      workspaceId:f.workspaceId,operationId});
    assert.equal(cancelled.status,'CANCELLED');
    await assert.rejects(()=>h.internal(h.registry,'/internal/dispatch',{
      props:f.props,agentId:f.agentId,permissions:['READ_SOURCE'],mutating:false,tool:'read',
      bindingRevision:f.lease.bindingRevision,epoch:f.lease.epoch,operationId}),
      (error:unknown)=>(error as {status:number}).status===409);
    assert.equal((await h.status(f,operationId)).status,'CANCELLED');
  } finally {await h.close();}
});

test('REM-R40 background Gateway ingress requires normal credentials and supplies no CORS access',async()=>{
  const h=await createCapacityHarness(0);
  try{
    const base='https://capacity.test',origin='moz-extension://'+crypto.randomUUID();
    const authorization='Bearer '+h.syntheticPairing().adminCredential;
    const recognized={Origin:origin,'X-Perch-Firefox-Control':'1'};
    const live=await h.mf.dispatchFetch(base+'/live',{headers:recognized});
    assert.equal(live.status,200);
    assert.equal((await live.json() as {xpiBackgroundGatewayVersion?:number}).xpiBackgroundGatewayVersion,1);
    const get=(headers:Record<string,string>)=>h.mf.dispatchFetch(base+'/api/v1/admin/state',{headers});
    const access=await get({...recognized,Authorization:authorization});
    assert.equal(access.status,200);
    assert.equal(access.headers.get('Access-Control-Allow-Origin'),null);
    assert.equal((await get(recognized)).status,401);
    assert.equal((await get({...recognized,Authorization:'Bearer '+'z'.repeat(43)})).status,401);
    assert.equal((await get({Origin:origin,Authorization:authorization})).status,403);
    assert.equal((await get({...recognized,Origin:'https://outside.test',Authorization:authorization})).status,403);
    const preflight=await h.mf.dispatchFetch(base+'/api/v1/admin/state',{method:'OPTIONS',headers:{...recognized,
      'Access-Control-Request-Method':'GET','Access-Control-Request-Headers':'authorization, x-perch-firefox-control'}});
    assert.equal(preflight.status,403);
    assert.equal(preflight.headers.get('Access-Control-Allow-Origin'),null);
    const completion=await h.mf.dispatchFetch(base+'/authorize/complete',{method:'POST',headers:{...recognized,
      'Content-Type':'application/x-www-form-urlencoded'},body:new URLSearchParams({id:'ignored',handle:'ignored'})});
    assert.equal(completion.status,403);
    assert.equal(completion.headers.get('Access-Control-Allow-Origin'),null);
  }finally{await h.close();}
});
