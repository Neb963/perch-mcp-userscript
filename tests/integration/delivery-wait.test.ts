import { request as httpRequest } from 'node:http';
import type { Socket } from 'node:net';
import assert from 'node:assert/strict';
import test from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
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
    for(const waitMs of [10001,-1,0.5,'1']){
      const bad=await raw('operation_status',{target,operationId:id,waitMs});
      assert.equal(bad.isError,true,JSON.stringify({waitMs,bad}));
    }
    const zero=await raw('operation_status',{target,operationId:id,waitMs:0});
    assert.equal(zero.isError,false);
    assert.equal(zero.structuredContent.operationId,id);
    assert.equal(zero.structuredContent.phase,'ADMITTED');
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

test('SDK delivery wait does not poll SQL and reauthorizes the exact Grant before projecting a terminal result',{timeout:30000},async(context)=>{
  const h=await createCapacityHarness(1,developmentFixtureFlags,{entryPoint:'tests/fixtures/delivery-wait-runtime.ts'});
  try {
    const f=h.fixtures[0]!,target=await upgradeSyntheticDevelopment(h,f);
    const grants=async()=> (await h.get('/api/v1/admin/grants')).items as {id:string;revision:number;state:string;agentId:string}[];
    const priorGrants=new Set((await grants()).map(row=>row.id));
    const token=await issueSyntheticToken(h,f);
    const issued=(await grants()).filter(row=>!priorGrants.has(row.id));
    assert.equal(issued.length,1);
    const grant=issued[0]!;
    assert.equal(grant.agentId,f.agentId);
    assert.equal(grant.state,'active');

    const raw=async(operationId:string,waitMs:number)=>{
      const response=await h.mf.dispatchFetch('https://capacity.test/mcp/'+f.agentId,{
        method:'POST',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json',
          Accept:'application/json, text/event-stream','MCP-Protocol-Version':'2025-11-25'},
        body:JSON.stringify({jsonrpc:'2.0',id:crypto.randomUUID(),method:'tools/call',
          params:{name:'operation_status',arguments:{target,operationId,waitMs}}})});
      assert.equal(response.status,200);
      return (await response.json() as {result:{isError:boolean;structuredContent:Record<string,unknown>;content:unknown[]}}).result;
    };
    const admitted=await syntheticMcp(h,f,token,'read',{target,
      operationKey:'k2.'+Date.now()+'.'+crypto.randomUUID(),files:[{path:'main.pjs'}]});
    const operationId=String(admitted.operationId);
    const ws=h.wns.get(h.wns.idFromName(f.workspaceId));
    const metrics=async()=>await h.internal(ws,'/__fixture_metrics',{}) as
      {requestSqlReads:number;requestSqlWrites:number;requestSqlStatements:number};
    const authCount=async()=>Number((await h.internal(h.registry,'/__fixture_delivery_authorizations',{grantId:grant.id})).count);
    assert.equal((await raw(operationId,0)).structuredContent.phase,'ADMITTED'); // warm exact status path
    const observeTimeout=async(waitMs:number)=>{
      const before=await metrics(),authorizations=await authCount();
      const result=await raw(operationId,waitMs);
      assert.equal(result.isError,false);
      assert.equal(result.structuredContent.operationId,operationId);
      assert.equal(result.structuredContent.phase,'ADMITTED');
      const after=await metrics();
      return {reads:after.requestSqlReads-before.requestSqlReads,writes:after.requestSqlWrites-before.requestSqlWrites,
        statements:after.requestSqlStatements-before.requestSqlStatements,auth:(await authCount())-authorizations};
    };
    const immediate=await observeTimeout(0);
    const short=await observeTimeout(50);
    const long=await observeTimeout(750);
    assert.equal(immediate.auth,1);
    assert.equal(short.auth,2);
    assert.equal(long.auth,2);
    assert.equal(immediate.writes,0);
    assert.equal(short.writes,0);
    assert.ok(short.statements>0,'the fixture must measure real Workspace request SQL');
    assert.deepEqual(long,short,'Longer wait must not induce additional SQL statements or authority checks');
    context.diagnostic(JSON.stringify({immediate,wait50ms:short,wait750ms:long}));

    const poll=await h.browser(f,'poll',{waitMs:0});
    assert.equal((poll.operations as {operationId:string}[])[0]?.operationId,operationId);
    await h.browser(f,'reply',{operationId,phase:'RUNNING'});
    const baseline=await authCount();
    const wait=raw(operationId,5000);
    const settled=Promise.allSettled([wait]);
    try {
      // Observe the first successful exact Grant check inside the real
      // Workspace status RPC; elapsed wall time alone is not a race barrier.
      const deadline=performance.now()+2500;
      while(await authCount()===baseline) {
        if(performance.now()>=deadline)throw new Error('Initial scoped status authorization not observed');
        await delay(10);
      }
      assert.equal(await authCount(),baseline+1);
      await h.request('/api/v1/admin/grants/'+grant.id+'/revoke',{expectedRevision:grant.revision});
      await h.browser(f,'reply',{operationId,phase:'SUCCEEDED',
        result:{operationId,status:'SUCCEEDED',effectState:'NONE',data:{marker:'private-terminal-marker'}}});
      const observed=(await settled)[0]!;
      assert.equal(observed.status,'fulfilled');
      const result=observed.value;
      assert.equal(result.isError,true);
      assert.equal((result.structuredContent.error as {code:string}).code,'REVOKED');
      assert.equal(result.structuredContent.result,null);
      assert.doesNotMatch(JSON.stringify(result),/private-terminal-marker/);
      const durable=await h.status(f,operationId);
      assert.equal(durable.status,'SUCCEEDED','Revocation must not rewrite the durable terminal effect');
      assert.match(JSON.stringify(durable.data),/private-terminal-marker/);
    } finally {await settled;}
  } finally {await h.close();}
});


test('SDK delivery restart preserves admitted work and terminal receipt under the original Grant and operation key',{timeout:45000},async()=>{
  const dir=await mkdtemp(join(tmpdir(),'perch-delivery-restart-'));
  try {
    const h=await createCapacityHarness(1,developmentFixtureFlags,{persistDirectory:dir});
    try {
      const f=h.fixtures[0]!,target=await upgradeSyntheticDevelopment(h,f),token=await issueSyntheticToken(h,f);
      const read={target,operationKey:'k2.'+Date.now()+'.'+crypto.randomUUID(),files:[{path:'main.pjs'}]};
      const before=await syntheticMcp(h,f,token,'read',{...read,waitMs:50});
      assert.equal(before.phase,'ADMITTED');
      const id=String(before.operationId);
      assert.ok(id&&id!=='undefined');
      await h.restart(); // Dispose the entire runtime, not just its in-memory waiter.
      const pending=await syntheticMcp(h,f,token,'operation_status',{target,operationKey:read.operationKey,waitMs:50});
      assert.equal(pending.operationId,id);
      assert.equal(pending.phase,'ADMITTED');
      const replay=await syntheticMcp(h,f,token,'read',read);
      assert.equal(replay.operationId,id);
      const poll=await h.browser(f,'poll',{waitMs:0});
      assert.deepEqual((poll.operations as {operationId:string}[]).map(row=>row.operationId),[id]);
      await h.browser(f,'reply',{operationId:id,phase:'RUNNING'});
      await h.browser(f,'reply',{operationId:id,phase:'SUCCEEDED',
        result:{operationId:id,status:'SUCCEEDED',effectState:'NONE',data:{marker:'persisted-terminal-receipt'}}});
      await h.restart();
      const terminal=await syntheticMcp(h,f,token,'operation_status',{target,operationId:id,waitMs:10000});
      assert.equal(terminal.operationId,id);
      assert.equal(terminal.phase,'SUCCEEDED');
      assert.match(JSON.stringify(terminal.data),/persisted-terminal-receipt/);
      const byKey=await syntheticMcp(h,f,token,'read',read);
      assert.equal(byKey.operationId,id);
      assert.equal(byKey.phase,'SUCCEEDED');
      assert.deepEqual((await h.browser(f,'poll',{waitMs:0})).operations,[]);
    } finally {await h.close();}
  } finally {await rm(dir,{recursive:true,force:true});}
});

test('SDK HTTP disconnect releases only the delivery observer and preserves the admitted deadline',{timeout:30000},async()=>{
  const h=await createCapacityHarness(1,developmentFixtureFlags,{entryPoint:'tests/fixtures/delivery-wait-runtime.ts',directHttp:true});
  try {
    const f=h.fixtures[0]!,target=await upgradeSyntheticDevelopment(h,f),token=await issueSyntheticToken(h,f);
    const read={target,operationKey:'k2.'+Date.now()+'.'+crypto.randomUUID(),files:[{path:'main.pjs'}]};
    const admitted=await syntheticMcp(h,f,token,'read',read);
    const operationId=String(admitted.operationId);
    const ws=h.wns.get(h.wns.idFromName(f.workspaceId));
    const observe=async()=>await h.internal(ws,'/__fixture_delivery_observer',{operationId}) as
      {count:number;deadlineMs:number;phase:string;cancelRequested:boolean;statusAborted:boolean};
    const before=await observe();
    assert.equal(before.count,0);assert.equal(before.phase,'ADMITTED');
    assert.ok(before.deadlineMs>Date.now());
    const awaitCount=async(count:number)=>{
      const limit=performance.now()+2500;
      while(true){
        const snapshot=await observe();
        if(snapshot.count===count)return snapshot;
        if(performance.now()>=limit){
          const ingress=await h.mf.dispatchFetch('https://capacity.test/__fixture_delivery_ingress');
          throw Error('Observer count did not reach '+count+': '+JSON.stringify({...snapshot,...await ingress.json() as object}));
        }
        await delay(10);
      }
    };
    const controller=new AbortController();
    // Bypass Miniflare's entry Worker, whose forwarding service binding can
    // obscure socket cancellation. Absolute-form HTTP preserves the test
    // issuer URL while connecting exclusively to a loopback workerd socket.
    const local=await h.mf.unsafeGetDirectURL();
    assert.equal(local.hostname,'127.0.0.1');
    const payload=JSON.stringify({jsonrpc:'2.0',id:crypto.randomUUID(),method:'tools/call',
      params:{name:'operation_status',arguments:{target,operationId,waitMs:10000}}});
    let reportSocket!:(socket:Socket)=>void;
    const socketReady=new Promise<Socket>(resolve=>{reportSocket=resolve;});
    const waiting=new Promise<void>((resolve,reject)=>{
      const req=httpRequest({hostname:local.hostname,port:local.port,method:'POST',
        path:'https://capacity.test/mcp/'+f.agentId,signal:controller.signal,
        headers:{Host:'capacity.test',Authorization:'Bearer '+token,'Content-Type':'application/json',
          'Content-Length':Buffer.byteLength(payload),Accept:'application/json, text/event-stream',
          'MCP-Protocol-Version':'2025-11-25','X-Fixture-Delivery-Abort':'1',Connection:'close'}},response=>{
          response.on('error',reject);response.resume();response.on('end',resolve);
        });
      req.once('socket',reportSocket);
      req.on('error',reject);req.end(payload);
    });
    const settled=Promise.allSettled([waiting]);
    try {
      const attached=await awaitCount(1);
      assert.equal(attached.deadlineMs,before.deadlineMs);
      const socket=await socketReady;
      assert.equal(socket.destroyed,false,'The observed waiter must still have a live socket');
      // A graceful FIN can be deferred by a server awaiting response headers.
      // Use an actual abortive TCP close, rather than just a local AbortSignal,
      // to exercise workerd's incoming-request disconnect notification.
      socket.resetAndDestroy();
      assert.equal((await settled)[0]?.status,'rejected','HTTP caller must observe the reset');
      const detached=await awaitCount(0);
      assert.equal(detached.deadlineMs,before.deadlineMs);
      assert.equal(detached.phase,'ADMITTED');
      assert.equal(detached.cancelRequested,false);
    } finally {controller.abort();await settled;}
    const replay=await syntheticMcp(h,f,token,'read',read);
    assert.equal(replay.operationId,operationId);
    const polled=await h.browser(f,'poll',{waitMs:0});
    const operations=polled.operations as {operationId:string;deadlineMs:number}[];
    assert.equal(operations.length,1);assert.equal(operations[0]?.operationId,operationId);
    assert.equal(operations[0]?.deadlineMs,before.deadlineMs);
    await h.browser(f,'reply',{operationId,phase:'RUNNING'});
    await h.browser(f,'reply',{operationId,phase:'SUCCEEDED',
      result:{operationId,status:'SUCCEEDED',effectState:'NONE',data:{marker:'disconnect-completion'}}});
    const terminal=await syntheticMcp(h,f,token,'operation_status',{target,operationId,waitMs:0});
    assert.equal(terminal.phase,'SUCCEEDED');
    assert.match(JSON.stringify(terminal.data),/disconnect-completion/);
  } finally {await h.close();}
});
