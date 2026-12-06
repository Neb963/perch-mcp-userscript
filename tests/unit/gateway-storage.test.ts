import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { SqlRecords } from "../../apps/gateway/src/sql.js";
import { Registry } from "../../apps/gateway/src/registry.js";
import { Workspace } from "../../apps/gateway/src/workspace.js";
import type {
  DurableObjectStorage,
  DurableObjectState,
} from "@cloudflare/workers-types";
import type { Env } from "../../apps/gateway/src/common.js";
function fixture() {
  const db = new DatabaseSync(":memory:");
  let alarm: number | null = null;
  const counts = { operationScans: 0 };
  const storage = {
    async getAlarm() {
      return alarm;
    },
    async setAlarm(value: number | Date) {
      alarm = Number(value);
    },
    async deleteAlarm() {
      alarm = null;
    },
    sql: {
      exec(sql: string, ...args: (string | number)[]) {
        if (sql.includes("SELECT DISTINCT key") && args[0] === "operation/") counts.operationScans++;
        const statement = db.prepare(sql);
        const rows = sql.trim().startsWith("SELECT")
          ? statement.all(...args)
          : (statement.run(...args), []);
        return { toArray: () => rows, rowsRead: rows.length, rowsWritten: 0 };
      },
    },
    transactionSync<T>(fn: () => T) {
      db.exec("BEGIN IMMEDIATE");
      try {
        const result = fn();
        db.exec("COMMIT");
        return result;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
  } as unknown as DurableObjectStorage;
  return { db, storage, counts, state: { storage } as DurableObjectState };
}
test("SQLite chunks preserve Unicode at boundaries and rollback atomically", () => {
  const f = fixture();
  try {
    const records = new SqlRecords(f.storage);
    const value = {
      body: "a".repeat(31990) + "😀".repeat(40000),
      empty: "",
      bytes: [0, 255, 1, 128, 10],
    };
    records.transaction(() => records.put("resource", value));
    assert.deepEqual(records.get("resource"), value);
    assert.throws(() =>
      records.transaction(() => {
        records.put("resource", { body: "changed" });
        records.put("other", true);
        throw new Error("fixture rollback");
      }),
    );
    assert.deepEqual(records.get("resource"), value);
    assert.deepEqual(records.keys("other"), []);
  } finally {
    f.db.close();
  }
});
test("newer Registry/Workspace schemas reject downgrade without rewriting data", async () => {
  const f = fixture();
  try {
    const records = new SqlRecords(f.storage);
    records.put("core", { schemaVersion: 3, revision: 1 });
    const registry = new Registry(f.state, {} as Env);
    const response = await registry.fetch(
      new Request("https://internal/internal/health"),
    );
    assert.equal(response.status, 409);
    assert.equal(
      (records.get("core") as { schemaVersion: number }).schemaVersion,
      3,
    );
    records.put("schema", 2);
    assert.throws(() => new Workspace(f.state, {} as Env), /schema is newer/);
    assert.equal(records.get("schema"), 2);
  } finally {
    f.db.close();
  }
});
test("operational entity budgets validate exact positive integers", async () => {
  const { configuredBudget } = await import("../../apps/gateway/src/common.js");
  assert.equal(configuredBudget(undefined, 1000), 1000);
  assert.equal(configuredBudget("1", 1000), 1);
  assert.equal(configuredBudget("100000", 1000), 100000);
  for (const value of ["0", "-1", "1.5", "NaN", "100001", "01"])
    assert.throws(() => configuredBudget(value, 1000));
});
test("operation handles preserve120s compute/preview/fetch/media defaults and explicit valid deadlines", async () => {
  const { operationTimeoutMs } = await import(
    "../../apps/gateway/src/common.js"
  );
  for (const tool of [
    "page_eval",
    "execute_js",
    "fetch_url",
    "generate_image",
    "upload_file",
  ])
    assert.equal(operationTimeoutMs(tool, {}), 120000);
  assert.equal(operationTimeoutMs("generate_music", {}), 600000);
  assert.equal(operationTimeoutMs("read", {}), 30000);
  assert.equal(operationTimeoutMs("page_eval", { timeoutMs: 500000 }), 500000);
  assert.equal(
    operationTimeoutMs("execute_js", { timeoutMs: 3600000 }),
    3600000,
  );
  assert.equal(operationTimeoutMs("fetch_url", { timeoutMs: 1000 }), 1000);
  assert.throws(() => operationTimeoutMs("page_eval", { timeoutMs: 500001 }));
  assert.throws(() => operationTimeoutMs("execute_js", { timeoutMs: 0 }));
});

function opFixture(phase = "RUNNING") {
  return {
    operationId: "fixture-operation",
    sequence: 1,
    argsDigest: "fixture-digest",
    workspaceId: "fixture-workspace",
    epoch: 1,
    bindingRevision: 1,
    tabInstanceId: "fixture-tab",
    deadlineMs: Date.now() - 1,
    tool: phase === "UNKNOWN" ? "generate_music" : "read",
    args: { source: "never-log-fixture-source" },
    permissions: ["READ_SOURCE"],
    requiredPermissions: ["READ_SOURCE"],
    mutating: false,
    props: {
      grantId: "fixture-grant",
      agentId: "fixture-agent",
      workspaceId: "fixture-workspace",
      bindingRevision: 1,
    },
    agentId: "fixture-agent",
    traceId: "fixture-trace",
    phase,
    createdAt: Date.now() - 100,
    ...(phase === "UNKNOWN"
      ? {
          terminalAt: Date.now(),
          result: {
            operationId: "fixture-operation",
            status: "UNKNOWN",
            effectState: "POSSIBLE",
            error: { code: "EFFECT_UNKNOWN", message: "fixture" },
          },
        }
      : {}),
  };
}
test("terminal outbox survives receipt loss and instance restart without duplicate Activity or revision bump", async () => {
  const local = fixture(),
    authority = fixture();
  try {
    const localDb = new SqlRecords(local.storage),
      registryDb = new SqlRecords(authority.storage);
    registryDb.put("workspace/fixture-workspace", {
      id: "fixture-workspace",
      binding: null,
    });
    const reg = new Registry(authority.state, {} as Env);
    let loseReceipt = true,
      calls = 0;
    const env = {
      REGISTRY: {
        idFromName: () => "installation",
        get: () => ({
          fetch: async (request: Request) => {
            calls++;
            const response = await reg.fetch(request);
            if (loseReceipt) throw new Error("lost metadata receipt");
            return response;
          },
        }),
      },
    } as unknown as Env;
    localDb.put("operation/fixture-operation", opFixture());
    const request = () =>
      new Request("https://internal/internal/status", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          workspaceId: "fixture-workspace",
          operationId: "fixture-operation",
        }),
      });
    const first = await new Workspace(local.state, env).fetch(request());
    assert.equal(
      ((await first.json()) as { status: string }).status,
      "UNKNOWN",
    );
    assert.equal(
      localDb.get<{ terminalNotified?: boolean }>("operation/fixture-operation")
        .terminalNotified,
      undefined,
    );
    assert.ok((await local.storage.getAlarm())! > Date.now());
    const revision = registryDb.get<{ revision: number }>("core").revision;
    loseReceipt = false;
    const restarted = new Workspace(local.state, env);
    // Requests during the persisted retry window cannot hammer Registry.
    await restarted.fetch(request());
    assert.equal(calls, 1);
    localDb.put("outbox-retry-at", Date.now() - 1);
    await restarted.fetch(request());
    assert.equal(
      localDb.get<{ terminalNotified: boolean }>("operation/fixture-operation")
        .terminalNotified,
      true,
    );
    assert.equal(
      registryDb.get<{ revision: number }>("core").revision,
      revision,
    );
    assert.equal(registryDb.get<unknown[]>("activity").length, 1);
    const event = registryDb.get<Record<string, unknown>[]>("activity")[0]!;
    assert.equal(event.errorCode, "EFFECT_UNKNOWN");
    assert.equal(event.traceId, "fixture-trace");
    assert.equal(event.phase, "UNKNOWN");
    assert.equal(event.epoch, 1);
    assert.ok(!JSON.stringify(event).includes("never-log-fixture-source"));
    assert.equal(calls, 2);
  } finally {
    local.db.close();
    authority.db.close();
  }
});
test("deadline alarm and provider-written UNKNOWN both publish durable redacted recovery notices", async () => {
  for (const phase of ["RUNNING", "UNKNOWN"]) {
    const local = fixture(),
      authority = fixture();
    try {
      const localDb = new SqlRecords(local.storage),
        registryDb = new SqlRecords(authority.storage);
      registryDb.put("workspace/fixture-workspace", {
        id: "fixture-workspace",
        binding: null,
      });
      const reg = new Registry(authority.state, {} as Env),
        env = {
          REGISTRY: {
            idFromName: () => "installation",
            get: () => ({ fetch: (request: Request) => reg.fetch(request) }),
          },
        } as unknown as Env;
      localDb.put("operation/fixture-operation", opFixture(phase));
      await new Workspace(local.state, env).alarm();
      const event =
        registryDb.get<{ phase: string; errorCode: string }[]>("activity")[0]!;
      assert.equal(event.phase, "UNKNOWN");
      assert.equal(event.errorCode, "EFFECT_UNKNOWN");
      assert.equal(
        localDb.get<{ terminalNotified: boolean }>(
          "operation/fixture-operation",
        ).terminalNotified,
        true,
      );
    } finally {
      local.db.close();
      authority.db.close();
    }
  }
});
test("Activity preserves an old unresolved hold beyond the rolling terminal window", async () => {
  const authority = fixture();
  try {
    const db = new SqlRecords(authority.storage),
      { digest } = await import("../../apps/gateway/src/common.js");
    const credential = "activity-test-".padEnd(64, "x");
    db.put("core", {
      schemaVersion: 1,
      revision: 3,
      policyRevision: 1,
      paused: false,
      issuer: "https://unit.test",
      paired: true,
      adminHash: await digest(credential),
      executionHash: "a".repeat(64),
      browserInstallationId: "fixture",
      credentialEpoch: 1,
    });
    const event = {
      operationId: "old-unknown",
      workspaceId: "fixture-workspace",
      tool: "save_generator",
      phase: "UNKNOWN",
      epoch: 4,
      bindingRevision: 2,
      traceId: "old-trace",
      timestamp: 1,
      errorCode: "EFFECT_UNKNOWN",
      durationMs: 3,
    };
    db.put("terminal-notice/fixture-workspace/old-unknown", {
      phase: "UNKNOWN",
      expires: 1,
      event,
    });
    db.put(
      "activity",
      Array.from({ length: 1000 }, (_, i) => ({
        operationId: "new-" + i,
        workspaceId: "other",
        tool: "read",
        phase: "SUCCEEDED",
        timestamp: Date.now() + i,
      })),
    );
    const registry = new Registry(authority.state, {} as Env);
    const response = await registry.fetch(
      new Request("https://internal/api/v1/admin/activity", {
        headers: { Authorization: "Bearer " + credential },
      }),
    );
    assert.equal(response.status, 200);
    const result = (await response.json()) as {
      items: (typeof event)[];
      cursor: string;
    };
    assert.equal(result.items[0]!.operationId, "old-unknown");
    assert.equal(result.items[0]!.epoch, 4);
    assert.ok(result.cursor);
  } finally {
    authority.db.close();
  }
});

test("Registry safely repairs exactly a legacy terminal viewport writer reservation, never a provider/source reservation",async()=>{
  const f=fixture();
  try {
    const rows=new SqlRecords(f.storage);
    const {digest}=await import('../../apps/gateway/src/common.js');
    const credential='legacy-fixture-execution-credential';
    const base={
      schemaVersion:1,revision:12,policyRevision:1,paused:false,issuer:'https://gateway.test',
      paired:true,credentialEpoch:1,adminHash:"b".repeat(64),executionHash:await digest(credential),
      browserInstallationId:'fixture-browser'
    };
    rows.put('core',base);
    const binding={generatorId:'generator-42',slug:'fixture',draftId:'',
      browserInstallationId:'fixture-browser'};
    rows.put('workspace/fixture-w',{
      id:'fixture-w',label:'Fixture',revision:4,bindingRevision:1,epoch:5,
      permissions:['READ_SOURCE','WRITE_SOURCE'],paused:false,binding
    });
    const claim=()=>new Request('https://internal/internal/claim',{
      method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({
        credential,workspaceId:'fixture-w',binding
      })
    });
    const api=new Registry(f.state,{ISSUER_URL:'https://gateway.test'} as Env);
    const hold={workspaceId:'fixture-w',operationId:'old-viewport'};
    rows.put('reservation/generator-42',hold);
    rows.put('terminal-notice/fixture-w/old-viewport',{
      phase:'PARTIAL',expires:Date.now()+86400000,
      event:{operationId:'old-viewport',workspaceId:'fixture-w',tool:'set_viewport_size',
        phase:'PARTIAL',epoch:5,bindingRevision:1}
    });
    assert.equal((await api.fetch(claim())).status,200);
    assert.equal(rows.get('reservation/generator-42'),undefined);
    assert.equal((rows.get('terminal-notice/fixture-w/old-viewport') as {phase:string}).phase,
      'PARTIAL','historical uncertainty survives safe lock release');
    for(const mismatch of [
      {tool:'save_generator',phase:'PARTIAL'},
      {tool:'set_viewport_size',phase:'UNKNOWN'},
      {tool:'set_viewport_size',phase:'PARTIAL',bindingRevision:2},
    ]){
      rows.put('reservation/generator-42',hold);
      rows.put('terminal-notice/fixture-w/old-viewport',{
        phase:'PARTIAL',expires:Date.now()+86400000,
        event:{operationId:'old-viewport',workspaceId:'fixture-w',
          tool:mismatch.tool,phase:mismatch.phase,epoch:5,
          bindingRevision:mismatch.bindingRevision??1}
      });
      assert.equal((await api.fetch(claim())).status,200);
      assert.deepEqual(rows.get('reservation/generator-42'),hold,
        'ambiguous or provider reservation cannot be cleared');
    }
  } finally{f.db.close();}
});


test('HAR-native policy admits exactly Save, Rename and Listing; cannot widen provider privileges',async()=>{
 const {permitsHarNativeAction,HAR_NATIVE_ACTIONS}=await import('../../apps/gateway/src/common.js');
 const enabled={NATIVE_ACTIONS_ENABLED:'true'};
 const disabled={NATIVE_ACTIONS_ENABLED:'false'};
 const examples:[string,string[]][]=[
   ['save_generator',['READ_SOURCE','SAVE']],
   ['rename_generator',['RENAME']],
   ['set_listing',['LISTING']],
 ];
 assert.deepEqual(Object.keys(HAR_NATIVE_ACTIONS).sort(),
   examples.map(([tool])=>tool).sort());
 for(const [tool,permissions]of examples){
  assert.equal(permitsHarNativeAction(enabled,tool,permissions),true,tool);
  assert.equal(permitsHarNativeAction(disabled,tool,permissions),false,tool);
  assert.equal(permitsHarNativeAction(enabled,tool,['READ_SOURCE']),false,tool);
  assert.equal(permitsHarNativeAction(enabled,tool,[...permissions,'DELETE']),false,tool);
 }
 for(const tool of ['delete_generator','create_generator','duplicate_generator',
   'generate_music','generate_image','upload_file','upload_server_plugin_state',
   'download_server_plugin_state','__proto__','constructor']){
  assert.equal(permitsHarNativeAction(enabled,tool,['SAVE','RENAME','LISTING']),false,tool);
 }
 assert.equal(permitsHarNativeAction(enabled,'save_generator',['SAVE','MEDIA']),false);
 assert.equal(permitsHarNativeAction(enabled,'set_listing',['LISTING','PRODUCTION_RESTORE']),false);
});

test('read-only Workspace Recovery distinguishes active lease, running and uncertain operations without secrets',async()=>{
 const f=fixture();
 try{
   const db=new SqlRecords(f.storage),now=Date.now();
   db.put('lease',{workspaceId:'fixture-workspace',epoch:7,bindingRevision:2,
     tabInstanceId:'private-tab',secretHash:'never-visible-lease-secret',
     expiresAt:now+90000,credentialEpoch:1,permissions:['READ_SOURCE']});
   const running={...opFixture('RUNNING'),operationId:'running-work',
     phase:'RUNNING',deadlineMs:now+120000,terminalAt:undefined};
   const unknown={...opFixture('UNKNOWN'),operationId:'unknown-work',
     tool:'save_generator',phase:'UNKNOWN',terminalNotified:true,terminalAt:now};
   db.put('operation/running-work',running);db.put('operation/unknown-work',unknown);
   const inspect=async()=>{
     const response=await new Workspace(f.state,{} as Env).fetch(
       new Request('https://internal/internal/recovery',{
         method:'POST',headers:{'content-type':'application/json'},
         body:JSON.stringify({workspaceId:'fixture-workspace'})}));
     assert.equal(response.status,200);return response.json() as Promise<{
       activeLease:null|{epoch:number;expiresAt:number};action:string;
       blockingOperations:{operationId:string;resolvable:boolean;phase:string}[];
     }>;
   };
   let result=await inspect();assert.equal(result.action,'RECONCILE');
   assert.equal(result.activeLease?.epoch,7);
   assert.deepEqual(result.blockingOperations.map(x=>[x.operationId,x.resolvable]),
     [['running-work',false],['unknown-work',true]]);
   assert.doesNotMatch(JSON.stringify(result),/never-visible|private-tab|never-log-fixture-source|fixture-grant/);
   db.put('operation/unknown-work',{...unknown,resolution:{resolvedByOperator:true}});
   result=await inspect();assert.equal(result.action,'WAIT_FOR_TERMINAL');
   db.put('operation/running-work',{...running,phase:'SUCCEEDED',terminalAt:now,terminalNotified:true});
   result=await inspect();assert.equal(result.action,'WAIT_FOR_LEASE');
   db.delete('lease');result=await inspect();assert.equal(result.action,'RECONNECT');
   assert.equal(result.blockingOperations.length,0);
 } finally{f.db.close();}
});

test("corrupt SQLite record is reported without replacing canonical state", () => {
  const f=fixture();
  try {
    const records=new SqlRecords(f.storage);
    f.storage.sql.exec("INSERT INTO records(key,part,value) VALUES(?,?,?)", "core", 0, "{invalid-json");
    assert.throws(()=>records.get("core"),/SQLITE_RECORD_CORRUPT/);
    const untouched=f.storage.sql.exec<{value:string}>("SELECT value FROM records WHERE key=?", "core").toArray();
    assert.equal(untouched[0]?.value, "{invalid-json");
  } finally {f.db.close();}
});


test("persisted Registry authority does not evaluate invalid deployment defaults", async () => {
  const f = fixture();
  try {
    const db = new SqlRecords(f.storage);
    const core = { schemaVersion: 1, revision: 7, policyRevision: 1,
      paused: false, issuer: "https://fixture.example", paired: true, credentialEpoch: 1,
      adminHash:"a".repeat(64),executionHash:"b".repeat(64),browserInstallationId:"synthetic-browser" };
    db.put("core", core);
    const registry = new Registry(f.state, { ISSUER_URL: "not a URL" } as Env);
    const response = await registry.fetch(new Request("https://internal/internal/health"));
    assert.equal(response.status, 200);
    assert.equal((await response.json() as {paired:boolean}).paired, true);
    assert.deepEqual(db.get("core"), core);
  } finally { f.db.close(); }
});

test("idle Workspace maintenance neither recreates backoff nor rewrites schema", async () => {
  const f = fixture();
  try {
    const db = new SqlRecords(f.storage);
    db.put("schema", 1);
    db.put("outbox-backoff", 1000);
    const workspace = new Workspace(f.state, {} as Env);
    const activeSchema=db.get("schema");
    assert.equal(activeSchema,3);
    await workspace.alarm();
    assert.equal(db.get("outbox-backoff"), undefined);
    assert.equal(db.get("outbox-retry-at"), undefined);
    await workspace.alarm();
    assert.equal(db.get("outbox-backoff"), undefined);
    assert.equal(db.get("schema"), activeSchema);
    assert.equal(await f.storage.getAlarm(), null);
  } finally { f.db.close(); }
});

test("indexed journal survives cold starts and reconciles legacy writes without history scans", async () => {
  const local = fixture();
  try {
    const records = new SqlRecords(local.storage);
    for (let i = 0; i < 150; i++)
      records.put("operation/" + i, { ...opFixture("SUCCEEDED"), operationId: String(i),
        terminalAt: Date.now(), terminalNotified: true, result: undefined });
    const env = { REGISTRY: { idFromName: () => "installation", get: () => ({
      fetch: async () => Response.json({ ok: true }),
    }) } } as unknown as Env;
    await new Workspace(local.state, env).alarm();
    assert.equal(local.storage.sql.exec("SELECT key FROM operation_dirty_v1").toArray().length, 0);
    const baseline = local.counts.operationScans;
    for (let i = 0; i < 10; i++) await new Workspace(local.state, env).alarm();
    assert.equal(local.counts.operationScans, baseline);
    assert.throws(() => records.transaction(() => {
      records.put("operation/rollback", opFixture());
      throw new Error("rollback");
    }));
    assert.equal(local.storage.sql.exec("SELECT key FROM operation_dirty_v1").toArray().length, 0);
    // An older binary issuing raw SQL marks exactly the changed key dirty.
    local.storage.sql.exec("INSERT INTO records (key, part, value) VALUES (?, ?, ?)", "operation/fixture-operation", 0, JSON.stringify(opFixture()));
    assert.equal(local.storage.sql.exec("SELECT key FROM operation_dirty_v1").toArray().length, 1);
    await new Workspace(local.state, env).alarm();
    assert.equal(records.get<{phase:string}>("operation/fixture-operation")?.phase, "UNKNOWN");
    assert.equal(local.counts.operationScans, baseline);
  } finally { local.db.close(); }
});

test("Registry index recreates safely after rollback of first indexed mutation", async()=>{
 const f=fixture();
 try {
   const rows=new SqlRecords(f.storage);
   const {RegistryIndex}=await import("../../apps/gateway/src/registry-index.js");
   rows.put("grant/old",{workspaceId:"w",state:"active",expiresAt:Date.now()+10000});
   assert.throws(()=>rows.transaction(()=>{const index=new RegistryIndex(rows);assert.equal(index.count("grant"),1);throw new Error("abort");}));
   const index=new RegistryIndex(rows);assert.equal(index.count("grant"),1);
   rows.put("grant/new",{workspaceId:"w",state:"active",expiresAt:Date.now()+10000});
   assert.deepEqual(index.grants("w").sort(),["grant/new","grant/old"]);
   rows.delete("grant/old");assert.equal(index.count("grant"),1);
 }finally{f.db.close();}
});
test("indexed historical cleanup cannot hide an expired active operation",async()=>{
 const f=fixture();
 try{
   const db=new SqlRecords(f.storage);
   const {OperationIndex}=await import("../../apps/gateway/src/operation-index.js");
   const index=new OperationIndex<ReturnType<typeof opFixture>>(db);
   for(let n=0;n<150;n++)db.put("operation/history-"+n,{...opFixture("SUCCEEDED"),operationId:"history-"+n,createdAt:Date.now()-8*86400000,terminalAt:Date.now()-7*86400000,terminalNotified:true});
   db.put("operation/fixture-operation",opFixture());
   assert.ok(index.due(Date.now()).some(o=>o.operationId==="fixture-operation"));
 }finally{f.db.close();}
});

test("R04 new canonical records use one composite SQLite B-tree, existing legacy rowid tables stay readable", () => {
  const fresh=fixture(),legacy=fixture();
  try {
    const db=new SqlRecords(fresh.storage);
    const shape=fresh.db.prepare("SELECT wr FROM pragma_table_list WHERE name='records'").get() as {wr:number};
    assert.equal(shape.wr,1,"Fresh canonical storage must use WITHOUT ROWID");
    const value={id:'g1',contents:'x'.repeat(70000),emoji:'🎯'};
    db.put('grant/g1',value);
    db.enableJournalIdleInvalidation();
    db.put('workspace-journal-idle/v1',{safe:true});
    db.put('operation/one',{phase:'ADMITTED'});
    assert.equal(db.get('workspace-journal-idle/v1'),undefined,
      'Native journal trigger must invalidate the exact hint');
    assert.deepEqual(new SqlRecords(fresh.storage).get('grant/g1'),value);
    db.delete('grant/g1');
    assert.equal(db.get('grant/g1'),undefined);

    legacy.db.exec("CREATE TABLE records (key TEXT NOT NULL, part INTEGER NOT NULL, value TEXT NOT NULL, PRIMARY KEY(key, part))");
    legacy.db.exec("INSERT INTO records(key,part,value) VALUES('core',0,'{\"revision\":7}')");
    const prior=legacy.db.prepare("SELECT wr FROM pragma_table_list WHERE name='records'").get() as {wr:number};
    assert.equal(prior.wr,0);
    const writer=new SqlRecords(legacy.storage);
    assert.equal((legacy.db.prepare("SELECT wr FROM pragma_table_list WHERE name='records'").get() as {wr:number}).wr,0,
      'Existing physical schema must not be silently migrated');
    assert.deepEqual(writer.get('core'),{revision:7});
    writer.put('core',{revision:8});
    assert.deepEqual(writer.get('core'),{revision:8});
  } finally { fresh.db.close(); legacy.db.close(); }
});
