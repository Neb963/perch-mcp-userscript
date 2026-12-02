import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createCapacityHarness} from './gateway-capacity-harness.js';
import {developmentFixtureFlags,issueSyntheticToken,upgradeSyntheticDevelopment} from '../fixtures/optimization-client.js';

test('REM-R11 adjudicates definite rejections and lost admissions without confusing execution with result delivery',async()=>{
  const h=await createCapacityHarness(1,developmentFixtureFlags,{entryPoint:'tests/fixtures/admission-delivery-runtime.ts'});
  try {
    const f=h.fixtures[0]!,target=await upgradeSyntheticDevelopment(h,f),token=await issueSyntheticToken(h,f);
    const newKey=()=> 'k2.'+Date.now()+'.'+crypto.randomUUID();
    const request=async(tool:string,args:unknown)=>{
      const response=await h.mf.dispatchFetch('https://capacity.test/mcp/'+f.agentId,{
        method:'POST',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json',
          Accept:'application/json, text/event-stream','MCP-Protocol-Version':'2025-11-25'},
        body:JSON.stringify({jsonrpc:'2.0',id:crypto.randomUUID(),method:'tools/call',params:{name:tool,arguments:args}}),
      });
      assert.equal(response.status,200);
      return (await response.json() as {result:{isError:boolean;structuredContent:Record<string,unknown>}}).result;
    };
    const args=()=>({target,operationKey:newKey(),waitMs:0,files:[{path:'main.pjs'}]});
    const denied=await request('read',{...args(),files:[]});
    assert.equal(denied.isError,true);
    assert.equal(denied.structuredContent.admissionOutcome,'REJECTED');
    assert.equal(denied.structuredContent.operationId,null);
    assert.equal(denied.structuredContent.effectState,'NONE');
    const missing=await request('operation_status',{target,operationId:crypto.randomUUID(),waitMs:0});
    assert.equal(missing.isError,true);
    assert.equal(missing.structuredContent.phase,'REJECTED');
    assert.equal(missing.structuredContent.effectState,'NONE');
    assert.equal(missing.structuredContent.admissionOutcome,undefined);
    const invalidLookup=await request('operation_status',{target,operationId:'invalid',waitMs:0});
    assert.equal(invalidLookup.isError,true);
    assert.equal(invalidLookup.structuredContent.phase,'REJECTED');
    assert.equal(invalidLookup.structuredContent.admissionOutcome,undefined);

    const replayArgs=args(),stub=h.wns.get(h.wns.idFromName(f.workspaceId));
    await h.internal(stub,'/__fixture_lose_admission',{});
    const lost=await request('read',replayArgs);
    assert.equal(lost.isError,true);
    assert.equal(lost.structuredContent.admissionOutcome,'UNKNOWN');
    assert.equal(lost.structuredContent.operationKey,replayArgs.operationKey);
    const recovered=await request('operation_status',{target,operationKey:replayArgs.operationKey,waitMs:0});
    const operationId=recovered.structuredContent.operationId;
    assert.equal(recovered.structuredContent.phase,'ADMITTED');
    assert.equal(typeof operationId,'string');
    const conflict=await request('read',{...replayArgs,files:[{path:'index.html'}]});
    assert.equal(conflict.structuredContent.admissionOutcome,'REJECTED');
    assert.equal(conflict.structuredContent.operationId,null);
    assert.equal(conflict.structuredContent.effectState,'NONE');

    await h.browser(f,'poll',{waitMs:0});
    await h.browser(f,'reply',{operationId,phase:'RUNNING'});
    await h.browser(f,'reply',{operationId,phase:'SUCCEEDED',result:{operationId,status:'SUCCEEDED',
      effectState:'NONE',data:{resultAvailability:'TOO_LARGE'}}});
    const result=await request('operation_status',{target,operationKey:replayArgs.operationKey,waitMs:0});
    assert.equal(result.structuredContent.phase,'SUCCEEDED');
    assert.equal(result.structuredContent.effectState,'NONE');
    assert.equal(result.structuredContent.resultAvailability,'TOO_LARGE');
    assert.equal(result.structuredContent.resultUnavailableReason,'ADAPTER_LIMIT');
    assert.equal(result.isError,true);
    await h.internal(stub,'/__fixture_age_result',{operationId});
    const older=await request('operation_status',{target,operationId,waitMs:0});
    assert.equal(older.structuredContent.phase,'SUCCEEDED');
    assert.equal(older.structuredContent.resultAvailability,'TOO_LARGE');
    assert.equal((older.structuredContent.error as {code:string}).code,'RESULT_TOO_LARGE');
  } finally {await h.close();}
});
