import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { build } from "esbuild";
import { Miniflare } from "miniflare";
import { createCapacityHarness, type CapacityFixture } from './gateway-capacity-harness.js';
import { activateSyntheticNative } from '../fixtures/optimization-client.js';

test('REM-R57 active native Activity refuses offset queries and serves the original projection',async()=>{
  const h=await createCapacityHarness(1,{CANONICAL_STORAGE_MODE:'native'});
  try{
    const fixture=h.fixtures[0]!;
    const {registry}=await activateSyntheticNative(h,fixture);
    assert.equal((registry.activity as {authority:string}).authority,'native');
    await h.cycle(fixture);
    const path='/api/v1/admin/activity';
    const request=(query:string)=>h.mf.dispatchFetch('https://capacity.test'+path+query,{
      headers:{Authorization:'Bearer '+h.syntheticPairing().adminCredential},
    });
    const page=await h.get(path+'?workspaceId='+fixture.workspaceId);
    assert.equal((page.items as unknown[]).length,1);
    assert.equal((await request('?offset=100')).status,400);
    assert.equal((await request('?offset=0&workspaceId='+fixture.workspaceId)).status,400);
    assert.equal((await request('?cursor='+String(page.revision)+':1')).status,409);
    assert.deepEqual(await h.get(path+'?workspaceId='+fixture.workspaceId),page);
  }finally{await h.close();}
});

test('REM-R57 explicit admin recovery returns retained legacy Activity separately from live native Activity',async t=>{
  const persistence=await mkdtemp(join(tmpdir(),'perch-legacy-activity-recovery-'));
  t.after(()=>rm(persistence,{recursive:true,force:true}));
  const h=await createCapacityHarness(1,{CANONICAL_STORAGE_MODE:'prepare'},{persistDirectory:persistence});
  try{
    const fixture=h.fixtures[0]!,activity='/api/v1/admin/activity',recovery=activity+'/legacy-recovery';
    const configured=await h.get('/api/v1/admin/storage');
    assert.equal(configured.mode,'prepare');
    assert.equal((configured.activity as {authority:string}).authority,'legacy');
    await h.cycle(fixture);
    const original=(await h.get(activity)).items as {operationId:string}[];
    assert.equal(original.length,1);
    await h.restart({CANONICAL_STORAGE_MODE:'native'});
    await activateSyntheticNative(h,fixture);
    await h.cycle(fixture);
    const current=(await h.get(activity)).items as {operationId:string}[];
    assert.equal(current.length,2);
    assert.notEqual(current[0]?.operationId,original[0]?.operationId);
    const raw=await h.get(recovery);
    assert.equal(raw.frozen,true);
    const parts=raw.parts as {part:number;value:string}[];
    assert.deepEqual(parts.map(({part})=>part),[0]);
    assert.deepEqual(JSON.parse(parts[0]!.value),original);
    assert.equal(raw.cursor,null);
    assert.equal((await h.mf.dispatchFetch('https://capacity.test'+recovery)).status,401);
    assert.equal((await h.mf.dispatchFetch('https://capacity.test'+recovery+'?offset=0',{
      headers:{Authorization:'Bearer '+h.syntheticPairing().adminCredential},
    })).status,400);
    assert.deepEqual((await h.get(activity)).items,current);
  }finally{await h.close();}
});

test('REM-R56 prepared Activity drains with forty real Workspace promises across a Workerd restart', {timeout:120_000},async t=>{
  const persistence=await mkdtemp(join(tmpdir(),'perch-activity-drain-'));
  t.after(()=>rm(persistence,{recursive:true,force:true}));
  const h=await createCapacityHarness(5,{}, {persistDirectory:persistence,entryPoint:'tests/fixtures/optimization-fault-runtime.ts'});
  try{
    const admin='/api/v1/admin';
    const {browserInstallationId}=h.syntheticPairing();
    for(let index=5;index<60;index++){
      const workspace=await h.request(admin+'/workspaces',{label:`Synthetic standby ${index}`});
      await h.request(`${admin}/workspaces/${workspace.id}/bind`,{
        expectedRevision:workspace.revision,binding:{browserInstallationId,generatorId:`standby-${index}`,slug:`standby-${index}`,draftId:''},
      });
    }
    const preventMaintenance=()=>h.internal(h.registry,'/__fixture_faults',{clearAlarm:true,alarmFailures:512});
    const progress=async()=>{
      const current=await h.get(admin+'/storage');
      return (await h.request(admin+'/storage/step',{expectedRevision:current.revision})).activity as
        {stage:string;authority:string;pendingChanges?:number;draining?:boolean};
    };
    await h.restart({CANONICAL_STORAGE_MODE:'prepare'});
    await preventMaintenance();
    const started=await progress();
    assert.equal(started.authority,'legacy');
    assert.match(started.stage,/^(?:BACKFILL|VERIFY)(?:_|$)/);
    const issued:{workspace:CapacityFixture;operationId:string}[]=[];
    for(const workspace of h.fixtures)for(let index=0;index<8;index++){
      const operation=await h.admit(workspace);
      assert.equal(operation.status,'ADMITTED');
      issued.push({workspace,operationId:String(operation.operationId)});
    }
    const complete=async({workspace,operationId}:typeof issued[number])=>{
      const poll=await h.browser(workspace,'poll',{waitMs:0});
      assert.equal((poll.operations as {operationId:string}[])[0]?.operationId,operationId);
      await h.browser(workspace,'reply',{operationId,phase:'RUNNING'});
      await h.browser(workspace,'reply',{operationId,phase:'SUCCEEDED',result:{operationId,status:'SUCCEEDED',effectState:'NONE'}});
    };
    for(const pending of issued.slice(0,32))await complete(pending);
    const tryAdmission=()=>h.admit(h.fixtures[0]!);
    await assert.rejects(tryAdmission,{status:503});
    assert.equal(((await h.get(admin+'/storage')).activity as {draining:boolean}).draining,true);
    await h.restart();
    await preventMaintenance();
    await assert.rejects(tryAdmission,{status:503});
    for(const pending of issued.slice(32))await complete(pending);
    const activity=async()=>(await h.get(admin+'/activity')).items as {operationId:string;phase:string}[];
    const legacy=await activity();
    assert.equal(legacy.length,issued.length);
    assert.ok(legacy.every(row=>row.phase==='SUCCEEDED'));
    assert.deepEqual(new Set(legacy.map(row=>row.operationId)),new Set(issued.map(row=>row.operationId)));
    let state:Awaited<ReturnType<typeof progress>>|undefined;
    for(let step=0;step<30;step++){
      state=await progress();
      if(state.stage==='VERIFIED'&&!state.pendingChanges&&!state.draining)break;
    }
    assert.equal(state?.stage,'VERIFIED');
    assert.equal(Boolean(state?.draining),false);
    assert.equal(state?.pendingChanges??0,0);
    assert.deepEqual(await activity(),legacy);
    const reopened=await tryAdmission();
    assert.equal(reopened.status,'ADMITTED');
    await complete({workspace:h.fixtures[0]!,operationId:String(reopened.operationId)});
    const continued=await activity();
    assert.equal(continued[0]?.operationId,reopened.operationId);
    assert.deepEqual(continued.slice(1),legacy);
  }finally{await h.close();}
});

test("real workerd canonical Activity counters stay bounded at capacity and deep keyset pages seek", async () => {
  const bundle = await build({
    stdin: { resolveDir: process.cwd(), contents: `
      import {SqlRecords} from './apps/gateway/src/sql.ts';
      import {CanonicalActivity} from './apps/gateway/src/activity-storage.ts';
      export class ActivityFixture {
        constructor(state){this.state=state;this.db=new SqlRecords(state.storage);this.store=new CanonicalActivity(this.db)}
        async fetch(request){
          const path=new URL(request.url).pathname;
          const body=request.method==='POST'?await request.json():{};
          if(path==='/usage')return Response.json(this.db.snapshotUsage());
          if(path==='/advance')return Response.json(this.store.advance(body.mode??'native',body.limit??32));
          if(path==='/append'){for(const event of body.events)this.store.append(event);return Response.json(this.store.status())}
          if(path==='/page')return Response.json(this.store.page(body.cursor??null,body.status??null,body.workspace??null,body.revision??1));
          if(path==='/explain')return Response.json(this.db.query('EXPLAIN QUERY PLAN SELECT base,notice FROM canonical_activity_v2 WHERE (rank,sort_time,key)>(?,?,?) ORDER BY rank,sort_time,key LIMIT 101',1,-200,'w/operation-200'));
          if(path==='/cold'){this.db=new SqlRecords(this.state.storage);this.store=new CanonicalActivity(this.db);return Response.json(this.store.status())}
          return new Response('not found',{status:404});
        }
      }
      export default {fetch(request,env){return env.ACTIVITY.get(env.ACTIVITY.idFromName('synthetic')).fetch(request)}};
    ` },
    bundle: true, write: false, format: "esm", platform: "browser", target: "es2022",
    external: ["cloudflare:*", "node:*"], conditions: ["workerd", "worker", "browser"],
  });
  let externalRequests = 0;
  const mf = new Miniflare({
    modules: true, script: bundle.outputFiles[0]!.text,
    cf: false,
    compatibilityDate: "2026-07-30", compatibilityFlags: ["nodejs_compat", "global_fetch_strictly_public"],
    durableObjects: { ACTIVITY: { className: "ActivityFixture", useSQLite: true } },
    outboundService: () => { externalRequests++; return new Response("External network disabled in fixture", { status: 503 }); },
  });
  type Usage = { reads: number; writes: number; unmetered: number; statements: number };
  try {
    await mf.ready;
    const request = async (path: string, body?: unknown) => {
      const response = await mf.dispatchFetch("https://activity.test" + path, body === undefined ? {} : {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
      });
      assert.equal(response.status, 200);
      return response.json() as Promise<Record<string, unknown>>;
    };
    let stage = "LEGACY";
    for (let n = 0; stage !== "NATIVE"; n++) {
      assert.ok(n < 20);
      stage = String((await request("/advance", {})).stage);
    }
    const usage = async () => await request("/usage") as unknown as Usage;
    const measure = async (run: () => Promise<unknown>) => {
      const before = await usage(); await run(); const after = await usage();
      assert.ok(after.statements >= before.statements, "no eviction/reset may masquerade as lower usage");
      assert.equal(after.unmetered, 0);
      return { reads: after.reads - before.reads, writes: after.writes - before.writes };
    };
    const event = (n: number) => ({ workspaceId: "workspace", operationId: "operation-" + n.toString().padStart(6, "0"), phase: "SUCCEEDED", timestamp: n, tool: "read", epoch: 1, bindingRevision: 1 });
    let next = 0;
    const append: Record<string, { reads: number; writes: number }> = {};
    for (const history of [0, 150, 999, 1000]) {
      while (next < history) {
        const count = Math.min(64, history - next), events = Array.from({ length: count }, (_, offset) => event(next + offset));
        await request("/append", { events }); next += count;
      }
      append[history] = await measure(() => request("/append", { events: [event(next++)] }));
    }
    assert.equal(append[0]!.writes, append[150]!.writes);
    assert.equal(append[150]!.writes, append[999]!.writes);
    assert.ok(append[1000]!.reads <= 8 && append[1000]!.writes <= 20);
    const pages: { reads: number; writes: number }[] = [];
    let cursor: unknown = null;
    const ids: string[] = [];
    for (let n = 0; n < 10; n++) {
      pages.push(await measure(async () => {
        const page = await request("/page", { cursor }); cursor = page.cursor;
        ids.push(...(page.items as { operationId: string }[]).map(item => item.operationId));
      }));
    }
    assert.equal(cursor, null);
    assert.equal(ids.length, 1000); assert.equal(new Set(ids).size, 1000);
    // The pinned cursor counts one boundary seek on continuation, in addition to
    // 101 candidate rows and the canonical revision row. The contract budget is 110.
    assert.ok(pages.every(page => page.reads <= 103 && page.writes === 0), JSON.stringify(pages));
    const plan = await request("/explain") as unknown as { detail: string }[];
    assert.ok(plan.some(row => /SEARCH canonical_activity_v2 USING INDEX canonical_activity_order_v2/.test(row.detail)));
    const cold = await request("/cold");
    assert.equal(cold.authority, "native");
    const coldPage = await request("/page", {});
    assert.equal((coldPage.items as unknown[]).length, 100);
    assert.equal(externalRequests, 0);
    console.log(JSON.stringify({ kind: "canonical-activity-workerd", append, pages, externalRequests }));
  } finally { await mf.dispose(); }
});
