import assert from 'node:assert/strict';
import test from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {createCapacityHarness} from './gateway-capacity-harness.js';
import {developmentFixtureFlags,issueSyntheticToken,syntheticMcp,upgradeSyntheticDevelopment} from '../fixtures/optimization-client.js';

test('SDK delivery defaults to five seconds, preserves one durable handle and wakes concurrent scoped waiters',{timeout:30000},async()=>{
  const h=await createCapacityHarness(1,developmentFixtureFlags);
  try {
    const f=h.fixtures[0]!,target=await upgradeSyntheticDevelopment(h,f),token=await issueSyntheticToken(h,f);
    const raw=async(name:string,args:Record<string,unknown>)=>{
      const response=await h.mf.dispatchFetch('https://capacity.test/mcp/'+f.agentId,{
        method:'POST',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json',
          Accept:'application/json, text/event-stream','MCP-Protocol-Version':'2025-11-25'},
        body:JSON.stringify({jsonrpc:'2.0',id:crypto.randomUUID(),method:'tools/call',params:{name,arguments:args}})});
      assert.equal(response.status,200);
      return (await response.json() as {result:{isError:boolean;structuredContent:Record<string,unknown>}}).result;
    };
    const read={target,operationKey:'k2.'+Date.now()+'.'+crypto.randomUUID(),files:[{path:'main.pjs'}]};
    const started=performance.now();
    const timed=await raw('read',read); // Omit waitMs; exercise the actual SDK default.
    assert.equal(timed.isError,false);
    const elapsed=performance.now()-started;
    assert.ok(elapsed>=4500,'Default delivery wait returned prematurely: '+elapsed);
    const handle=timed.structuredContent;
    assert.equal(handle.phase,'ADMITTED');
    const id=String(handle.operationId);
    assert.ok(id&&id!=='undefined');
    assert.equal(handle.recommendedPollMs,1000);
    const immediate=await syntheticMcp(h,f,token,'read',read);
    assert.equal(immediate.operationId,id,'Replay must observe the same operation');
    assert.equal(immediate.phase,'ADMITTED');
    const bad=await raw('operation_status',{target,operationId:id,waitMs:10001});
    assert.equal(bad.isError,true);
    const timeout=await raw('operation_status',{target,operationId:id,waitMs:50});
    assert.equal(timeout.isError,false);
    assert.equal(timeout.structuredContent.operationId,id);
    assert.equal(timeout.structuredContent.phase,'ADMITTED');

    const poll=await h.browser(f,'poll',{waitMs:0});
    assert.equal((poll.operations as {operationId:string}[])[0]?.operationId,id);
    await h.browser(f,'reply',{operationId:id,phase:'RUNNING'});
    let resolved=0;
    const waits=[{operationId:id},{operationKey:read.operationKey}].map(selector=>
      raw('operation_status',{target,...selector,waitMs:10000}).then(result=>{resolved++;return result;}));
    // Attach rejection handlers immediately; fixture teardown must not leave unhandled promises.
    const both=Promise.allSettled(waits);
    try {
      await delay(150);
      assert.equal(resolved,0,'An active operation must not project a terminal receipt');
      await h.browser(f,'reply',{operationId:id,phase:'SUCCEEDED',
        result:{operationId:id,status:'SUCCEEDED',effectState:'NONE',data:{marker:'delivery-wake'}}});
      for(const observed of await both){
        assert.equal(observed.status,'fulfilled');
        const result=observed.value;
        assert.equal(result.isError,false);
        assert.equal(result.structuredContent.operationId,id);
        assert.equal(result.structuredContent.phase,'SUCCEEDED');
        assert.match(JSON.stringify(result.structuredContent.data),/delivery-wake/);
      }
    } finally {await both;}
    assert.equal((await h.status(f,id)).status,'SUCCEEDED');
    assert.deepEqual((await h.browser(f,'poll',{waitMs:0})).operations,[]);

    const queued=await syntheticMcp(h,f,token,'read',{...read,operationKey:'k2.'+Date.now()+'.'+crypto.randomUUID()});
    const queuedId=String(queued.operationId);
    const waiter=raw('operation_status',{target,operationId:queuedId,waitMs:10000});
    const settled=Promise.allSettled([waiter]);
    try {
      await delay(150);
      const cancelled=await syntheticMcp(h,f,token,'cancel_operation',{target,operationId:queuedId});
      assert.equal(cancelled.phase,'CANCELLED');
      const observed=(await settled)[0]!;
      assert.equal(observed.status,'fulfilled');
      assert.equal(observed.value.isError,false);
      assert.equal(observed.value.structuredContent.phase,'CANCELLED');
      assert.equal(observed.value.structuredContent.operationId,queuedId);
    } finally {await settled;}
  } finally {await h.close();}
});
