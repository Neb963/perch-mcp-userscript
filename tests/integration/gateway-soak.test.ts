import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createCapacityHarness, type CapacityFixture } from "./gateway-capacity-harness.js";
import { developmentFixtureFlags, issueSyntheticToken, syntheticMcp, upgradeSyntheticDevelopment } from "../fixtures/optimization-client.js";

const DURATION_MS = 30 * 60_000;
const SESSION_COUNT = 20;
interface Session {
  f: CapacityFixture;
  target: string;
  token: string;
  samples: number[];
}
function p95(samples: readonly number[]) {
  assert.ok(samples.length > 0);
  const sorted = [...samples].sort((a,b) => a-b);
  return sorted[Math.ceil(sorted.length * 0.95) - 1]!;
}
const operationKey = () => "k2." + Date.now() + "." + crypto.randomUUID();

test("20 isolated v2 OAuth/MCP sessions sustain a 30-minute read soak and bounded queue rejection", { timeout: 34 * 60_000 }, async () => {
  const h = await createCapacityHarness(SESSION_COUNT, developmentFixtureFlags);
  try {
    const sessions: Session[] = [];
    for (const f of h.fixtures) {
      const target = await upgradeSyntheticDevelopment(h,f);
      const token = await issueSyntheticToken(h,f);
      sessions.push({f,target,token,samples:[]});
    }
    const readArgs = (s: Session) => ({target:s.target,operationKey:operationKey(),files:[{path:"main.pjs"}]});
    async function cycle(s: Session) {
      const start = performance.now(), args = readArgs(s);
      const op = await syntheticMcp(h,s.f,s.token,"read",args);
      assert.equal(op.phase,"ADMITTED");
      const operationId = String(op.operationId);
      assert.ok(operationId && operationId !== "undefined");
      const poll = await h.browser(s.f,"poll",{waitMs:0});
      const operations = poll.operations as Record<string,unknown>[];
      assert.equal(operations.length,1);
      assert.equal(operations[0]?.operationId,operationId);
      assert.equal(operations[0]?.workspaceId,s.f.workspaceId);
      assert.equal(operations[0]?.tabInstanceId,s.f.lease.tabInstanceId);
      await h.browser(s.f,"reply",{operationId,phase:"RUNNING"});
      await h.browser(s.f,"reply",{operationId,phase:"SUCCEEDED",result:{
        operationId,status:"SUCCEEDED",effectState:"VERIFIED",data:{marker:s.f.workspaceId}
      }});
      const terminal = await syntheticMcp(h,s.f,s.token,"operation_status",{
        target:s.target,operationKey:args.operationKey
      });
      assert.equal(terminal.phase,"SUCCEEDED");
      assert.equal(terminal.operationId,operationId);
      assert.equal((terminal.data as {data:{marker:string}}).data.marker,s.f.workspaceId);
      return performance.now()-start;
    }
    const heartbeat = () => Promise.all(sessions.map(s => h.browser(s.f,"heartbeat")));
    await heartbeat();
    const independent = sessions.slice(1);
    const baseline = await Promise.all(independent.map(cycle));
    const saturated = sessions[0]!;
    const pending: string[] = [];
    for(let i=0;i<8;i++){
      const op = await syntheticMcp(h,saturated.f,saturated.token,"read",readArgs(saturated));
      assert.equal(op.phase,"ADMITTED");
      pending.push(String(op.operationId));
    }
    async function rejectNinth() {
      const args = {...readArgs(saturated),waitMs:0}, start = performance.now();
      const response = await h.mf.dispatchFetch("https://capacity.test/mcp/"+saturated.f.agentId,{
        method:"POST",headers:{Authorization:"Bearer "+saturated.token,"Content-Type":"application/json",
          Accept:"application/json, text/event-stream","MCP-Protocol-Version":"2025-11-25"},
        body:JSON.stringify({jsonrpc:"2.0",id:crypto.randomUUID(),method:"tools/call",params:{name:"read",arguments:args}})
      });
      assert.equal(response.status,200);
      const {result} = await response.json() as {result:{isError:boolean;structuredContent:{phase:string;effectState:string;error:{code:string}}}};
      assert.equal(result.isError,true);
      assert.equal(result.structuredContent.error.code,"QUEUE_FULL");
      assert.equal(result.structuredContent.phase,"REJECTED");
      assert.equal(result.structuredContent.effectState,"NONE");
      return performance.now()-start;
    }
    const [queueRejectMs, isolated] = await Promise.all([
      rejectNinth(),Promise.all(independent.map(cycle))
    ]);
    assert.ok(queueRejectMs<=1000,"Queue rejection exceeded 1000 ms: "+queueRejectMs);
    assert.ok(p95(isolated)<=p95(baseline)+1000,"Saturated Workspace increased independent p95 by more than 1000 ms");
    for (const operationId of pending) {
      const cancelled=await syntheticMcp(h,saturated.f,saturated.token,"cancel_operation",{target:saturated.target,operationId});
      assert.equal(cancelled.phase,"CANCELLED");
    }
    await heartbeat();
    const started=performance.now();
    let lastHeartbeat=started,lastReport=started,iterations=0;
    while(performance.now()-started<DURATION_MS){
      const results=await Promise.allSettled(sessions.map(cycle));
      for(let i=0;i<results.length;i++){
        const result=results[i]!;
        if(result.status==="rejected")throw new Error("Session "+i+" failed",{cause:result.reason});
        sessions[i]!.samples.push(result.value);
      }
      iterations++;
      if(performance.now()-lastHeartbeat>=60_000){
        await heartbeat();
        lastHeartbeat=performance.now();
      }
      if(performance.now()-lastReport>=60_000){
        console.log(JSON.stringify({soak:"progress",elapsedMs:Math.floor(performance.now()-started),iterations,sessions:SESSION_COUNT}));
        lastReport=performance.now();
      }
      await delay(Math.min(5000,Math.max(0,DURATION_MS-(performance.now()-started))));
    }
    const elapsedMs=Math.floor(performance.now()-started);
    const all=sessions.flatMap(s=>s.samples);
    assert.ok(elapsedMs>=DURATION_MS);
    assert.ok(sessions.every(s=>s.samples.length===iterations && iterations>0));
    const readP95Ms=p95(all);
    console.log(JSON.stringify({soak:"complete",sessions:SESSION_COUNT,elapsedMs,iterations,operations:all.length,
      readP95Ms,queueRejectMs,baselineP95Ms:p95(baseline),isolatedP95Ms:p95(isolated),
      maxSessionP95Ms:Math.max(...sessions.map(s=>p95(s.samples))),failures:0,
      scope:"Local pinned OAuth/MCP SDK and synthetic browser dispatch/terminal replies; no production traffic."}));
    assert.ok(readP95Ms<=2000,"Read lifecycle p95 exceeded 2000 ms: "+readP95Ms);
    for(const s of sessions)assert.ok(p95(s.samples)<=2000,"Individual Workspace read p95 exceeded 2000 ms: "+s.f.workspaceId);
  } finally {
    await h.close();
  }
});
