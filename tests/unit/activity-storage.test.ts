import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import type { DurableObjectStorage, DurableObjectState } from "@cloudflare/workers-types";
import { CanonicalActivity, type ActivityStorageMode, type ActivityEvent } from "../../apps/gateway/src/activity-storage.js";
import { RegistryIndex } from "../../apps/gateway/src/registry-index.js";
import { Registry } from "../../apps/gateway/src/registry.js";
import { digest, type Env } from "../../apps/gateway/src/common.js";
import { SqlRecords } from "../../apps/gateway/src/sql.js";

function fixture() {
  const sqlite = new DatabaseSync(":memory:");
  const sql: string[] = [];
  const counts = { activityWholeReads: 0, libraryWholeReads: 0 };
  let fault: ((query: string) => boolean) | undefined;
  const storage = {
    sql: { exec(query: string, ...args: (string | number | null)[]) {
      if (fault?.(query)) throw new Error("synthetic SQL write unavailable");
      sql.push(query);
      if (query === "SELECT part,value FROM records WHERE key=? ORDER BY part" && args[0] === "activity") counts.activityWholeReads++;
      if (query === "SELECT part,value FROM records WHERE key=? ORDER BY part" && args[0] === "library") counts.libraryWholeReads++;
      const statement = sqlite.prepare(query);
      const rows = /^(SELECT|EXPLAIN)/.test(query) ? statement.all(...args) : (statement.run(...args), []);
      return { toArray: () => rows, rowsRead: rows.length, rowsWritten: 0 };
    } },
    transactionSync<T>(fn: () => T) {
      sqlite.exec("BEGIN IMMEDIATE");
      try { const value = fn(); sqlite.exec("COMMIT"); return value; }
      catch (error) { sqlite.exec("ROLLBACK"); throw error; }
    },
  } as unknown as DurableObjectStorage;
  return { sqlite, sql, counts, db: new SqlRecords(storage), storage,
    fail: (predicate?: (query: string) => boolean) => { fault = predicate; },
    close: () => sqlite.close() };
}
const event = (n: number, extra: ActivityEvent = {}): ActivityEvent => ({
  workspaceId: n % 2 ? "workspace-a" : "workspace-b", operationId: "operation-" + String(n).padStart(6, "0"),
  phase: "SUCCEEDED", tool: "read", timestamp: n, durationMs: 1,
  epoch: 1, bindingRevision: 1, traceId: "fixture", ...extra,
});
function complete(store: CanonicalActivity, mode: ActivityStorageMode = "native", limit = 32) {
  let steps = 0;
  while (!((mode === "prepare" && store.status().stage === "VERIFIED") || store.status().stage === "NATIVE")) {
    store.advance(mode, limit);
    assert.ok(++steps < 10000, "bounded migration must converge");
  }
  return steps;
}
function all(store: CanonicalActivity, revision = 1, status: string | null = null, workspace: string | null = null) {
  const events: ActivityEvent[] = [];
  let cursor: string | null = null;
  do {
    const page = store.page(cursor, status, workspace, revision);
    events.push(...page.items); cursor = page.cursor;
  } while (cursor);
  return events;
}

test("default Registry legacy mode creates no new canonical Activity tables", () => {
  const f = fixture();
  try {
    const index = new RegistryIndex(f.db);
    assert.equal(index.activityMigrationStatus().stage, "LEGACY");
    assert.equal(f.db.query("SELECT name FROM sqlite_master WHERE name='canonical_activity_meta_v2'").length, 0);
    index.appendActivity(event(1));
    assert.deepEqual(f.db.get("activity"), [event(1)]);
  } finally { f.close(); }
});

test("cold Registry cleanup and migration leave monolithic library reconciliation to its explicit legacy reader", () => {
  const f = fixture();
  try {
    f.db.put("library", { revision: 23, resources: { large: { body: "x".repeat(2 * 1024 * 1024) } } });
    f.db.put("activity", Array.from({ length: 150 }, (_, n) => event(n)));
    const index = new RegistryIndex(f.db, { activityStorageMode: "prepare" });
    for (let n = 0; n < 3; n++) {
      assert.equal(index.nextDue(), undefined);
      assert.equal(index.count("workspace"), 0);
    }
    for (let n = 0; index.activityMigrationStatus().stage !== "VERIFIED"; n++) {
      assert.ok(n < 100);
      index.advanceActivityMigration();
      assert.equal(index.nextDue(), undefined, "pending library revision has no cleanup deadline and cannot spin alarms");
    }
    assert.equal(f.counts.libraryWholeReads, 0);
    assert.equal(f.counts.activityWholeReads, 0);
    assert.equal(f.db.query("SELECT key FROM registry_dirty_v1 WHERE key='library'").length, 1);
    assert.equal(index.libraryRevision(), 23);
    assert.equal(f.counts.libraryWholeReads, 1, "explicit legacy library revision retains its existing full-read cost");
    assert.equal(f.db.query("SELECT key FROM registry_dirty_v1 WHERE key='library'").length, 0);
  } finally { f.close(); }
});

test("canonical Activity streams Unicode and nested legacy chunks, verifies, and requires explicit cutover", () => {
  const f = fixture();
  try {
    const legacy = Array.from({ length: 151 }, (_, n) => event(n, n === 100 ? {
      optional: null, nested: { text: "😀\\\"{[,] }".repeat(8000), empty: "", values: [null, false] },
    } : {}));
    f.db.put("activity", legacy);
    let store = new CanonicalActivity(f.db);
    store.advance("prepare", 4);
    assert.equal(store.status().authority, "legacy");
    // Recreate the storage wrapper and store between every bounded step.
    for (let n = 0; store.status().stage !== "VERIFIED"; n++) {
      assert.ok(n < 1000);
      store = new CanonicalActivity(new SqlRecords(f.storage));
      store.advance("prepare", 4);
    }
    assert.deepEqual(f.db.get("activity"), legacy);
    store.advance("prepare");
    assert.equal(store.status().stage, "VERIFIED");
    store.advance("native");
    assert.deepEqual(all(store), [...legacy].reverse());
    const native = event(999);
    store.append(native);
    assert.deepEqual(all(store)[0], native);
    assert.deepEqual(f.db.get("activity"), legacy, "retained legacy snapshot is untouched after cutover");
    const rollbackBinary = new RegistryIndex(new SqlRecords(f.storage), { activityStorageMode: "legacy" });
    assert.equal(rollbackBinary.activityMigrationStatus().authority, "native");
    assert.deepEqual(rollbackBinary.activityPage(null, null, null, 1).items[0], native);
    assert.throws(() => f.db.put("activity", []), /ACTIVITY_NATIVE_REQUIRES_COMPATIBLE_BINARY/);
    assert.throws(() => store.restart(), /compatible rollback binary/);
  } finally { f.close(); }
});

test("oversized 10k legacy visibility converges to 1000 while uncertain receipts survive indefinitely", () => {
  const f = fixture();
  try {
    const legacy = Array.from({ length: 10000 }, (_, n) => event(n));
    const held = event(0, { phase: "UNKNOWN", tool: "write" });
    const resolved = event(2, { phase: "PARTIAL", resolution: { timestamp: 20000, observedRevision: "fixture" } });
    f.db.put("activity", legacy);
    f.db.put("terminal-notice/" + held.workspaceId + "/" + held.operationId, { phase: held.phase, event: held, expires: 0 });
    f.db.put("terminal-notice/" + resolved.workspaceId + "/" + resolved.operationId, { phase: resolved.phase, event: resolved, expires: 0 });
    const store = new CanonicalActivity(f.db);
    const steps = complete(store);
    assert.ok(steps > 600, "10k inputs require multiple bounded passes");
    const result = all(store);
    assert.equal(result.length, 1002);
    assert.deepEqual(result[0], held);
    assert.deepEqual(result[1], resolved);
    assert.deepEqual(result.slice(2), legacy.slice(-1000).reverse());
    assert.equal(f.db.query("SELECT key FROM canonical_activity_v2 WHERE base IS NOT NULL").length, 1000);
    // The physical source was consumed one bounded chunk at a time.
    assert.equal(f.counts.activityWholeReads, 0);
    assert.equal(f.db.get<unknown[]>("activity").length, 10000, "migration does not erase legacy source");
  } finally { f.close(); }
});

test("native Activity append has constant statement count around capacity and evicts only visibility", () => {
  const f = fixture();
  try {
    const store = new CanonicalActivity(f.db);
    complete(store);
    const statements: Record<number, number> = {};
    for (let n = 0; n <= 1001; n++) {
      const before = f.sql.length;
      store.append(event(n));
      if ([0, 150, 999, 1000, 1001].includes(n)) statements[n] = f.sql.length - before;
    }
    assert.equal(statements[0], statements[150]);
    assert.equal(statements[150], statements[999]);
    assert.equal(statements[1000], statements[1001]);
    assert.ok(statements[1000]! <= statements[0]! + 2, "capacity adds one exact oldest lookup/delete");
    assert.equal(all(store).length, 1000);
    const snapshot = store.status();
    store.append(event(1001));
    assert.deepEqual(store.status(), snapshot, "exact duplicate cannot append or bump Activity revision");
    assert.throws(() => store.append(event(1001, { phase: "UNKNOWN" })), /original outcome/);
  } finally { f.close(); }
});

test("native keyset cursors bind revision and filters and use indexed tuple seeks", () => {
  const f = fixture();
  try {
    const store = new CanonicalActivity(f.db); complete(store);
    for (let n = 0; n < 450; n++) store.append(event(n));
    const first = store.page(null, null, null, 9);
    assert.ok(first.cursor?.startsWith("a2."));
    assert.equal(all(store, 9).length, 450);
    assert.equal(new Set(all(store, 9).map(item => item.operationId)).size, 450);
    assert.equal(all(store, 9, "SUCCEEDED", "workspace-a").length, 225);
    for (const run of [
      () => store.page("9:100", null, null, 9),
      () => store.page(first.cursor, "SUCCEEDED", null, 9),
      () => store.page(first.cursor, null, "workspace-a", 9),
      () => store.page(first.cursor, null, null, 10),
    ]) assert.throws(run, error => (error as { code?: string }).code === "STALE_REVISION");
    store.append(event(451));
    assert.throws(() => store.page(first.cursor, null, null, 9), error => (error as { code?: string }).code === "STALE_REVISION");
    for (const [filter, args] of [["", []], ["workspace=? AND ", ["workspace-a"]], ["phase=? AND ", ["SUCCEEDED"]], ["workspace=? AND phase=? AND ", ["workspace-a", "SUCCEEDED"]]] as const) {
      const plan = f.db.query<{ detail: string }>("EXPLAIN QUERY PLAN SELECT base,notice FROM canonical_activity_v2 WHERE " + filter + "(rank,sort_time,key)>(?,?,?) ORDER BY rank,sort_time,key LIMIT 101", ...args, 1, -200, "workspace-a/operation-000200");
      assert.ok(plan.some(row => row.detail.includes("SEARCH canonical_activity_v2 USING INDEX") && row.detail.includes("(rank,sort_time,key)>(?,?,?)")), JSON.stringify(plan));
    }
  } finally { f.close(); }
});

test("an untracked legacy write blocks cutover while preserving original and current bytes", () => {
  const f = fixture();
  try {
    const original=Array.from({ length: 150 }, (_, n) => event(n));
    f.db.put("activity", original);
    const store = new CanonicalActivity(f.db);
    store.advance("prepare", 8); store.advance("prepare", 8);
    f.db.put("activity", [event(501)]);
    assert.equal(store.advance("native",8).stage,"BLOCKED");
    assert.equal(store.status().reason,"UNTRACKED_LEGACY_ACTIVITY");
    assert.deepEqual(f.db.get("activity"),[event(501)]);
    const snapshot=f.db.query<{value:string}>("SELECT value FROM activity_capture_snapshot_v3 WHERE round=1 AND key='activity' ORDER BY part");
    assert.deepEqual(JSON.parse(snapshot.map(row=>row.value).join('')),original);
    store.restart();
    complete(store, "prepare", 8);
    f.db.delete("activity");
    assert.equal(store.advance("native",8).stage,"BLOCKED");
    assert.equal(f.db.get("activity"),undefined);
    store.restart();
    complete(store, "native", 8);
    assert.deepEqual(all(store), []);
  } finally { f.close(); }
});

test('REM-R56 Activity backfill keeps its original high-watermark while terminal appends and resolutions continue',async t=>{
  for(const size of [0,150,1000,100000])await t.test(`${size} retained rows`,()=>{
    const f=fixture();
    try{
      const historical=Array.from({length:size},(_,n)=>event(n));
      f.db.put('activity',historical);
      const held=event(size+10000,{phase:'UNKNOWN',tool:'write'});
      const heldKey=`terminal-notice/${held.workspaceId}/${held.operationId}`;
      f.db.put(heldKey,{phase:held.phase,event:held,expires:0});
      let registry=new RegistryIndex(f.db,{activityStorageMode:'native'});
      assert.equal(registry.advanceActivityMigration().stage,'BACKFILL');
      registry.advanceActivityMigration(8);
      const first=event(size+1),second=event(size+2),resolution={timestamp:size+700000,observedRevision:'exact-fixture'};
      registry.appendActivity(first);
      registry.appendActivity(second);
      registry.resolveActivity(String(first.workspaceId),String(first.operationId),resolution);
      f.db.put(heldKey,{phase:held.phase,event:{...held,resolution},expires:2000});
      const nextHeld=event(size+10001,{phase:'PARTIAL',tool:'write'});
      const nextHeldKey=`terminal-notice/${nextHeld.workspaceId}/${nextHeld.operationId}`;
      f.db.put(nextHeldKey,{phase:nextHeld.phase,event:nextHeld,expires:3000});
      let steps=0,next=size+3;
      const stages=new Set<string>();
      while(registry.activityMigrationStatus().stage!=='NATIVE'){
        const stage=registry.activityMigrationStatus().stage;
        stages.add(stage);
        assert.notEqual(stage,'BLOCKED');
        if(steps%97===0&&stage!=='VERIFIED')registry.appendActivity(event(next++));
        if(steps%37===0)registry=new RegistryIndex(new SqlRecords(f.storage),{activityStorageMode:'native'});
        registry.advanceActivityMigration();
        assert.ok(++steps<Math.ceil(size/8)+500,'bounded initial and catch-up work must converge');
      }
      for(const stage of ['BACKFILL','BACKFILL_NOTICES','VERIFY','VERIFY_NOTICES','VERIFY_ROWS','VERIFIED'])assert.ok(stages.has(stage));
      const retained=f.db.get<ActivityEvent[]>('activity');
      assert.ok(retained.length<=1000);
      const canonical=all(new CanonicalActivity(f.db));
      assert.deepEqual(canonical.map(row=>row.operationId).sort(),[...retained,held,nextHeld].map(row=>row.operationId).sort());
      const exact=new Map([...retained,{...held,resolution},nextHeld].map(row=>[row.operationId,row]));
      for(const row of canonical)assert.deepEqual(row,exact.get(row.operationId));
      assert.equal(f.db.query<{n:number}>('SELECT count(*) AS n FROM activity_capture_base_v3')[0]!.n,0);
    }finally{f.close();}
  });
});

test("migration write failure rolls back its cursor and retries without duplicate entries", () => {
  const f = fixture();
  try {
    const source = Array.from({ length: 100 }, (_, n) => event(n));
    f.db.put("activity", source);
    const store = new CanonicalActivity(f.db);
    store.advance("prepare", 4);
    const before = store.status();
    f.fail(query => query.startsWith("UPDATE canonical_activity_meta_v2"));
    assert.throws(() => store.advance("prepare", 4), /synthetic SQL write unavailable/);
    f.fail();
    assert.deepEqual(store.status(), before);
    assert.equal(f.db.query("SELECT key FROM canonical_activity_v2").length, 0);
    complete(store, "native", 4);
    assert.deepEqual(all(store), [...source].reverse());
  } finally { f.close(); }
});

test('REM-R56 every migration stage rolls back on interruption and valid-looking delta corruption blocks cutover',()=>{
  const f=fixture();
  try{
    f.db.put('activity',[event(1),event(2)]);
    const notice=event(7,{phase:'UNKNOWN'});
    f.db.put(`terminal-notice/${notice.workspaceId}/${notice.operationId}`,{phase:notice.phase,event:notice,expires:0});
    let activity=new CanonicalActivity(f.db);
    const failed=new Set<string>();
    let added=false,restarted=false;
    while(activity.status().stage!=='NATIVE'){
      const before=activity.status();
      const stage=before.stage==='VERIFIED'&&before.pendingChanges?'catch-up':before.stage;
      if(!restarted&&before.stage==='BACKFILL'&&failed.has('BACKFILL')){
        activity.advance('prepare',1);
        assert.ok(f.db.query('SELECT key FROM canonical_activity_v2 LIMIT 1').length);
        activity.restart();
        restarted=true;
        continue;
      }
      if(restarted&&!added&&before.stage==='BACKFILL'){
        new RegistryIndex(f.db,{activityStorageMode:'native'}).appendActivity(event(3));
        added=true;
        continue;
      }
      if(!failed.has(stage)){
        f.fail(query=>query.startsWith('UPDATE canonical_activity_meta_v2'));
        assert.throws(()=>activity.advance('native',1),/synthetic SQL write unavailable/);
        f.fail();
        activity=new CanonicalActivity(new SqlRecords(f.storage));
        assert.deepEqual(activity.status(),before);
        failed.add(stage);
      }
      if(stage==='catch-up'){
        const row=f.db.query<{value:string}>('SELECT value FROM activity_capture_base_v3 ORDER BY sequence LIMIT 1')[0]!;
        f.db.query('UPDATE activity_capture_base_v3 SET value=?',row.value.replace('"timestamp":3','"timestamp":4'));
        assert.throws(()=>activity.advance('native',1),/SQLITE_RECORD_CORRUPT/);
        assert.equal(activity.status().stage,'BLOCKED');
        assert.deepEqual(f.db.get('activity'),[event(1),event(2),event(3)]);
        assert.ok(f.db.query('SELECT sequence FROM activity_capture_base_v3').length);
        break;
      }
      activity.advance('native',1);
    }
    for(const stage of ['LEGACY','PREPARE','BACKFILL','BACKFILL_NOTICES','VERIFY','VERIFY_NOTICES','VERIFY_ROWS','catch-up'])
      assert.ok(failed.has(stage),stage);
    activity.restart();
    complete(activity,'prepare',1);
    const ready=activity.status();
    f.fail(query=>query.startsWith('UPDATE canonical_activity_meta_v2'));
    assert.throws(()=>activity.advance('native',1),/synthetic SQL write unavailable/);
    f.fail();
    activity=new CanonicalActivity(new SqlRecords(f.storage));
    assert.deepEqual(activity.status(),ready);
    assert.equal(activity.advance('native',1).stage,'NATIVE');
    assert.deepEqual(all(activity),[notice,event(3),event(2),event(1)]);
  }finally{f.close();}
});

test("corrupt legacy arrays fail closed and permit explicit repair before native authority", () => {
  for (const body of ['[{"workspaceId":"w","operationId":"op","phase":"SUCCEEDED"},]', '{"not":"array"}', '[{"workspaceId":"w","operationId":"op","phase":"SUCCEEDED"}]\u00a0']) {
    const f = fixture();
    try {
      f.db.query("INSERT INTO records VALUES('activity',0,?)", body);
      const store = new CanonicalActivity(f.db);
      assert.throws(() => complete(store), /SQLITE_RECORD_CORRUPT/);
      assert.equal(store.status().stage, "BLOCKED");
      assert.equal(store.status().authority, "legacy");
      assert.equal(f.db.query<{ value: string }>("SELECT value FROM records WHERE key='activity'")[0]?.value, body);
      f.db.put("activity", [event(1)]);
      store.restart(); complete(store);
      assert.deepEqual(all(store), [event(1)]);
    } finally { f.close(); }
  }
});

test("multibyte partial Activity events cannot exceed the accepted UTF-8 migration token bound", () => {
  const f = fixture();
  try {
    const source = [event(1, { extension: "😀".repeat(160000) })];
    f.db.put("activity", source);
    const store = new CanonicalActivity(f.db);
    assert.throws(() => complete(store), /SQLITE_RECORD_CORRUPT/);
    assert.equal(store.status().stage, "BLOCKED");
    assert.deepEqual(f.db.get("activity"), source);
  } finally { f.close(); }
});

test("unresolved overlay, resolution ordering and receipt expiry remain independent of visibility", () => {
  const f = fixture();
  try {
    const store = new CanonicalActivity(f.db); complete(store);
    const held = event(1, { phase: "UNKNOWN", tool: "write" });
    store.append(held); store.setNotice("workspace-a/operation-000001", held);
    for (let n = 2; n < 1003; n++) store.append(event(n));
    assert.deepEqual(all(store)[0], held);
    const resolution = { timestamp: 10000, observedRevision: "inspected", optional: null };
    store.resolve("workspace-a", "operation-000001", resolution);
    assert.deepEqual(all(store)[0], { ...held, resolution });
    store.setNotice("workspace-a/operation-000001", null);
    assert.equal(all(store).length, 1000);
    assert.ok(!all(store).some(row => row.operationId === held.operationId));
  } finally { f.close(); }
});

test("native cutover and the old-binary core fence commit atomically and preserve revisions", () => {
  const f = fixture();
  try {
    const core = { schemaVersion: 1, revision: 17, policyRevision: 9, issuer: null, extra: { preserved: null } };
    f.db.put("core", core);
    const store = new CanonicalActivity(f.db); complete(store, "prepare");
    f.fail(query => query.startsWith("DROP TRIGGER canonical_activity_source_"));
    assert.throws(() => store.advance("native"), /synthetic SQL write unavailable/);
    f.fail();
    assert.equal(store.status().stage, "VERIFIED");
    assert.deepEqual(f.db.get("core"), core, "failed cutover must roll back the downgrade fence too");
    store.advance("native");
    assert.deepEqual(f.db.get("core"), { ...core, schemaVersion: 2 });
  } finally { f.close(); }
});

test("actual Registry terminal, migration, old-client paging and exact receipt dedup use native Activity", async () => {
  const f = fixture();
  try {
    const credential = "synthetic-activity-admin".padEnd(64, "x");
    f.db.put("core", { schemaVersion: 1, revision: 1, policyRevision: 1, paused: false,
      issuer: "https://activity.test", paired: true, adminHash: await digest(credential),
      executionHash:"f".repeat(64), browserInstallationId:"synthetic-browser", credentialEpoch: 1 });
    f.db.put("workspace/workspace", { id: "workspace", label: "Synthetic", revision: 1,
      bindingRevision: 1, permissions: ["READ_SOURCE"], paused: false, binding: null, epoch: 1 });
    const registry = new Registry({ storage: f.storage } as DurableObjectState,
      { CANONICAL_STORAGE_MODE: "native" } as Env);
    const call = async (path: string, body?: unknown) => {
      const response = await registry.fetch(new Request("https://internal" + path, {
        method: body === undefined ? "GET" : "POST",
        headers: { "Content-Type": "application/json", Authorization: "Bearer " + credential,
          "Idempotency-Key": crypto.randomUUID() },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }));
      assert.equal(response.status, 200, await response.clone().text());
      return response.json() as Promise<Record<string, unknown>>;
    };
    const terminal = (n: number) => call("/internal/terminal", { workspaceId: "workspace",
      operationId: "operation-" + n, status: "SUCCEEDED", tool: "read", epoch: 1,
      bindingRevision: 1, traceId: "fixture", timestamp: n, durationMs: 1 });
    await terminal(1);
    for (let n = 0; ; n++) {
      assert.ok(n < 100);
      const status = await call("/api/v1/admin/storage");
      if ((status.activity as { stage: string }).stage === "NATIVE") break;
      await call("/api/v1/admin/storage/step", { expectedRevision: status.revision });
    }
    assert.equal(f.db.get<{ schemaVersion: number }>("core").schemaVersion, 2);
    await terminal(2);
    const page = await call("/api/v1/admin/activity");
    assert.deepEqual((page.items as ActivityEvent[]).map(item => item.operationId), ["operation-2", "operation-1"]);
    const revision = page.revision;
    await terminal(2);
    assert.equal((await call("/api/v1/admin/activity")).revision, revision);
    assert.equal(f.db.get<unknown[]>("activity").length, 1, "native terminal never rewrites retained legacy array");
  } finally { f.close(); }
});
async function exerciseRegistryActivityDrain(mode:'prepare'|'native',unbound:number){
  const f=fixture();
  try{
    const credential='synthetic-activity-admin'.padEnd(64,'x');
    f.db.put('core',{schemaVersion:1,revision:1,policyRevision:1,paused:false,issuer:'https://activity.test',paired:true,
      adminHash:await digest(credential),executionHash:'f'.repeat(64),browserInstallationId:'synthetic-browser',credentialEpoch:1});
    const workspace={id:'primary',label:'Synthetic',revision:1,bindingRevision:1,permissions:['READ_SOURCE'],paused:false,
      binding:{generatorId:'fixture',draftId:''},epoch:1};
    f.db.put('workspace/primary',workspace);
    for(let i=1;i<60;i++)f.db.put('workspace/fixture-'+i,{
      ...workspace,id:'fixture-'+i,...(i===1?{binding:null,epoch:2,bindingRevision:2}:{}),
    });
    for(let i=0;i<unbound;i++)f.db.put('workspace/unbound-'+i,{
      ...workspace,id:'unbound-'+i,binding:null,bindingRevision:0,epoch:0,
    });
    f.db.put('agent/connector',{id:'connector',label:'Fixture',workspaceId:'primary',revision:1,suspended:false,endpoint:'https://activity.test/mcp/connector'});
    f.db.put('grant/grant',{id:'grant',agentId:'connector',workspaceId:'primary',bindingRevision:1,permissions:['READ_SOURCE'],
      state:'active',clientId:'fixture',expiresAt:Date.now()+60_000,revision:1});
    const start=()=>new Registry({storage:f.storage} as DurableObjectState,{CANONICAL_STORAGE_MODE:mode} as Env);
    let registry=start();
    const call=(path:string,body?:unknown)=>registry.fetch(new Request('https://internal'+path,{
      method:body===undefined?'GET':'POST',headers:{'Content-Type':'application/json',Authorization:'Bearer '+credential,'Idempotency-Key':crypto.randomUUID()},
      ...(body===undefined?{}:{body:JSON.stringify(body)}),
    }));
    const step=async()=>{
      const state=await (await call('/api/v1/admin/storage')).json() as {revision:number};
      const stepped=await call('/api/v1/admin/storage/step',{expectedRevision:state.revision});
      assert.equal(stepped.status,200,await stepped.clone().text());
      return (await stepped.json() as {activity:{stage:string;pendingChanges?:number;draining?:boolean}}).activity;
    };
    const request={props:{grantId:'grant',agentId:'connector',workspaceId:'primary',bindingRevision:1},agentId:'connector',permissions:['READ_SOURCE'],tool:'read'};
    const admit=()=>call('/internal/authorize',{...request,admitting:true});
    const terminal=async(n:number)=>{
      const response=await call('/internal/terminal',{workspaceId:'primary',operationId:'operation-'+n,status:'SUCCEEDED',tool:'read',
        epoch:1,bindingRevision:1,traceId:'fixture',timestamp:n,durationMs:1});
      assert.equal(response.status,200,await response.clone().text());
    };
    assert.equal((await step()).stage,'BACKFILL');
    assert.equal((await admit()).status,200);
    for(let n=1;n<=32;n++)await terminal(n);
    assert.equal((await admit()).status,503);
    registry=start();
    assert.equal((await admit()).status,503);
    assert.equal((await call('/internal/authorize',request)).status,200);
    await terminal(33);
    const retained=f.db.get<ActivityEvent[]>('activity');
    assert.equal(retained.length,33);
    const ready=mode==='native'?'NATIVE':'VERIFIED';
    for(let n=0;;n++){
      assert.ok(n<30);
      const progress=await step();
      if(progress.stage===ready&&!progress.draining&&!progress.pendingChanges)break;
    }
    for(let n=0;n<3;n++)assert.equal((await admit()).status,200);
    const page=await (await call('/api/v1/admin/activity')).json() as {items:ActivityEvent[]};
    assert.deepEqual(page.items,[...retained].reverse());
    assert.deepEqual(f.db.get('activity'),retained);
  }finally{f.close();}
}
test('REM-R56 Registry admission drains while previously admitted terminal notices stay writable',async()=>{
  await exerciseRegistryActivityDrain('native',0);
});
test('REM-R56 prepared Activity drains once when populated Workspaces include verified never-bound records',async()=>{
  await exerciseRegistryActivityDrain('prepare',95);
});
test('missing native Activity metadata cannot select the retained legacy snapshot after restart',()=>{
  for(const mutation of [
    'DELETE FROM canonical_activity_meta_v2',
    'DROP TABLE canonical_activity_meta_v2',
    'DROP TABLE canonical_activity_v2',
  ]) {
    const f=fixture();
    try {
      f.db.put('activity',[event(1)]);
      const store=new CanonicalActivity(f.db);complete(store,'native');store.append(event(2));
      f.db.query(mutation);
      assert.throws(()=>new RegistryIndex(new SqlRecords(f.storage),{activityStorageMode:'legacy'})
        .activityPage(null,null,null,1),/CORRUPT/);
      assert.equal(f.db.get<unknown[]>('activity').length,1,'no stale snapshot was promoted or changed');
    } finally {f.close();}
  }
});

test("R04 canonical Activity keeps combined Workspace+phase ordering without redundant new-only index",()=>{
 const f=fixture();
 try {
  const store=new CanonicalActivity(f.db);
  const indexes=f.sqlite.prepare(
    "SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='canonical_activity_v2'").all()
    .map(row=>row.name);
  assert.ok(!indexes.includes('canonical_activity_both_v2'));
  assert.ok(indexes.includes('canonical_activity_workspace_v2'));
  assert.ok(indexes.includes('canonical_activity_phase_v2'));
  assert.ok(indexes.includes('canonical_activity_order_v2'));
  assert.ok(indexes.includes('canonical_activity_serial_v2'));
  const plan=f.sqlite.prepare("EXPLAIN QUERY PLAN SELECT key,base,notice,rank,sort_time FROM canonical_activity_v2 WHERE workspace=? AND phase=? ORDER BY rank,sort_time,key LIMIT 101")
    .all('workspace-a','UNKNOWN');
  assert.ok(plan.some(row=>String(row.detail).includes('INDEX canonical_activity_')),
    'Combined filter must retain an indexed bounded read');
  // This fixture tests only the physical Activity query/index shape. Real
  // migration and operator cutover remain independently verified elsewhere.
  f.db.query("UPDATE canonical_activity_meta_v2 SET stage='NATIVE' WHERE singleton=1");
  for(let n=0;n<200;n++)store.append(event(n,{phase:n%5===0?'UNKNOWN':'SUCCEEDED'}));
  const scoped=all(store,1,'UNKNOWN','workspace-a');
  assert.equal(scoped.length,20);
  assert.deepEqual(scoped.map(row=>row.operationId),
    Array.from({length:20},(_,i)=>200-5-10*i).map(n=>'operation-'+String(n).padStart(6,'0')));
  assert.equal(all(store).length,200);
  // Existing physical indexes are compatible across a code refresh.
  f.sqlite.exec("CREATE INDEX canonical_activity_both_v2 ON canonical_activity_v2(workspace,phase,rank,sort_time,key)");
  assert.deepEqual(all(new CanonicalActivity(f.db),1,'UNKNOWN','workspace-a'),scoped);
 } finally {f.close();}
});
