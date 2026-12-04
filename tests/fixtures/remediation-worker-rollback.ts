import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp,readFile,rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { unzipSync } from 'fflate';
import { createCapacityHarness } from '../integration/gateway-capacity-harness.js';
import { activateSyntheticNative } from './optimization-client.js';

async function worker(path:string) {
  const blob=await readFile(path);
  const files=unzipSync(blob);
  assert.ok(files['worker.mjs']);
  return {script:new TextDecoder().decode(files['worker.mjs']),digest:createHash('sha256').update(blob).digest('hex')};
}

test('R15 rollback to the immediately preceding compatible Worker preserves archived observations in both storage authorities',async t=>{
  const [predecessor,candidate,...extra]=process.argv.slice(2);
  assert.ok(predecessor&&candidate&&extra.length===0,
    'Supply the exact predecessor Worker ZIP and then the candidate Worker ZIP.');
  const [before,after]=await Promise.all([worker(predecessor),worker(candidate)]);
  console.log(JSON.stringify({predecessorWorkerZip:before.digest,candidateWorkerZip:after.digest}));
  for(const mode of ['legacy','native'] as const)await t.test(mode,async subtest=>{
    const persisted=await mkdtemp(join(tmpdir(),'perch-worker-rollback-'));
    subtest.after(()=>rm(persisted,{recursive:true,force:true}));
    const env={CANONICAL_STORAGE_MODE:mode};
    const h=await createCapacityHarness(1,env,{entryPoint:'tests/fixtures/optimization-fault-runtime.ts',persistDirectory:persisted});
    try{
      const fixture=h.fixtures[0]!;
      if(mode==='native')await activateSyntheticNative(h,fixture);
      const admission=await h.admit(fixture);
      const operationId=String(admission.operationId);
      await h.browser(fixture,'poll',{waitMs:0});
      await h.browser(fixture,'reply',{operationId,phase:'RUNNING'});
      const terminal={operationId,status:'UNKNOWN',effectState:'POSSIBLE',
        error:{code:'EFFECT_UNKNOWN',message:'Original synthetic result.',retryable:false,recovery:'Keep the original receipt.'}};
      await h.browser(fixture,'reply',{operationId,phase:'UNKNOWN',result:terminal});
      const workspace=h.wns.get(h.wns.idFromName(fixture.workspaceId));
      const seeds=await h.internal(workspace,'/__fixture_predecessor_observations',{operationId,action:'seed'});
      const historical=seeds.first as {operationId:string;lateObservation:unknown;result:unknown};
      const independentlySortedJson='{"data":{"text":"補足\\u0000😀"},"effectState":"NONE","operationId":'+
        JSON.stringify(historical.operationId)+',"status":"SUCCEEDED"}';
      const digest='v2:'+createHash('sha256').update(independentlySortedJson).digest('hex');
      const path='/api/v1/admin/workspaces/'+fixture.workspaceId;
      const migration=path+'/storage-migration';
      const recovery=path+'/recovery?operationId='+historical.operationId+'&receiptDigest='+encodeURIComponent(digest);
      await h.restart(env,after.script);
      const revision=(await h.get(path)).revision;
      const step=()=>h.request(migration,{action:'backfill-late-evidence',expectedRevision:revision});
      assert.equal(((await step()).lateEvidence as {stage:string}).stage,'BACKFILL');
      assert.equal(((await step()).lateEvidence as {stage:string}).stage,'READY');
      let saved:Record<string,unknown>|undefined;
      for(const loaded of [after.script,before.script,after.script]){
        await h.restart(env,loaded);
        assert.equal((await h.get(migration)).authority,mode);
        const row=await h.get(recovery);
        assert.equal(row.operationId,historical.operationId);
        assert.deepEqual(row.result,historical.lateObservation);
        if(saved)assert.deepEqual(row,saved);
        else saved=row;
        const status=await h.status(fixture,historical.operationId);
        assert.equal(status.status,'UNKNOWN');
        assert.deepEqual(status.data,historical.result);
        assert.deepEqual((await h.status(fixture,operationId)).data,terminal);
      }
    }finally{await h.close();}
  });
});
