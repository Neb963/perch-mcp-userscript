import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { Miniflare } from "miniflare";
import {createCapacityHarness} from "./gateway-capacity-harness.js";
import {projectMcpImages} from "../../apps/gateway/src/mcp-media.js";
let mf: Miniflare;
const base = "https://gateway.test";
const bootstrap = "fixture-bootstrap-".padEnd(64, "x");
let admin = "",
  execution = "";
let w: Record<string, unknown>, a: Record<string, unknown>;
let lease: Record<string, unknown>;
let token = "";
async function request(
  path: string,
  body?: unknown,
  credential = admin,
  method = body === undefined ? "GET" : "POST",
  extra: Record<string, string> = {},
) {
  return mf.dispatchFetch(base + path, {
    method,
    headers: {
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      ...(credential ? { Authorization: "Bearer " + credential } : {}),
      "Idempotency-Key": crypto.randomUUID(),
      ...extra,
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}
async function data(
  path: string,
  body?: unknown,
  credential = admin,
  method?: string,
) {
  const r = await request(path, body, credential, method);
  const b = (await r.json()) as Record<string, unknown>;
  assert.equal(r.status, 200, JSON.stringify(b));
  return b;
}
async function mcp(
  name: string,
  args: Record<string, unknown> = {},
  access = token,
  endpoint = String(a.id),
) {
  const r = await request(
    "/mcp/" + endpoint,
    {
      jsonrpc: "2.0",
      id: crypto.randomUUID(),
      method: "tools/call",
      params: { name, arguments: args },
    },
    access,
    "POST",
    {
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": "2025-11-25",
    },
  );
  const raw = await r.text();
  if (r.status < 400) assert.ok(raw, `MCP ${name} empty response ${r.status}`);
  return {
    status: r.status,
    body: (raw ? JSON.parse(raw) : {}) as {
      result?: { structuredContent: Record<string, unknown>; isError: boolean };
      error?: unknown;
    },
  };
}
before(async () => {
  const result = await build({
    entryPoints: ["apps/gateway/src/index.ts"],
    bundle: true,
    write: false,
    format: "esm",
    platform: "browser",
    target: "es2022",
    external: ["cloudflare:*", "node:*"],
    conditions: ["workerd", "worker", "browser"],
  });
  mf = new Miniflare({ cf: false, outboundService: () => { throw new Error("OFFLINE_FIXTURE_NETWORK_DENIED"); },
    modules: true,
    script: result.outputFiles[0]!.text,
    compatibilityDate: "2026-07-30",
    compatibilityFlags: ["nodejs_compat", "global_fetch_strictly_public"],
    kvNamespaces: ["OAUTH_KV"],
    durableObjects: {
      REGISTRY: { className: "Registry", useSQLite: true },
      WORKSPACES: { className: "Workspace", useSQLite: true },
    },
    bindings: {
      BOOTSTRAP_SECRET: bootstrap,
      ISSUER_URL: base,
      PROVIDER_WRITES_ENABLED: "false",
    },
  });
  await mf.ready;
});
after(async () => {
  await mf?.dispose();
});
test("Worker liveness is a separate route from Registry readiness", async () => {
  const r=await request("/live",undefined,"", "GET");
  assert.equal(r.status,200);
  const body=await r.json() as {ok:boolean;role:string};
  assert.equal(body.ok,true);
  assert.equal(body.role,"worker-liveness");
});
test("bootstrap, admin authentication, idempotency, native binding and Agent isolation", async () => {
  const health = await data("/health", undefined, "");
  assert.equal(health.paired, false);
  assert.equal(health.ok, true, "readiness success must satisfy its declared response contract");
  assert.equal(
    (await request("/api/v1/admin/state", undefined, "")).status,
    401,
  );
  assert.equal(
    (
      await request(
        "/api/v1/admin/pair",
        {
          bootstrapSecret: "wrong".padEnd(64, "x"),
          browserInstallationId: "browser-fixture",
        },
        "",
      )
    ).status,
    401,
  );
  const pair = await data(
    "/api/v1/admin/pair",
    { bootstrapSecret: bootstrap, browserInstallationId: "browser-fixture" },
    "",
  );
  admin = String(pair.adminCredential);
  execution = String(pair.executionCredential);
  assert.equal(
    (
      await request(
        "/api/v1/admin/pair",
        {
          bootstrapSecret: bootstrap,
          browserInstallationId: "browser-fixture",
        },
        "",
      )
    ).status,
    409,
  );
  const key = crypto.randomUUID();
  const first = await request(
    "/api/v1/admin/workspaces",
    { label: "First" },
    admin,
    "POST",
    { "Idempotency-Key": key },
  );
  w = (await first.json()) as Record<string, unknown>;
  assert.equal(first.status, 200);
  const repeat = await request(
    "/api/v1/admin/workspaces",
    { label: "First" },
    admin,
    "POST",
    { "Idempotency-Key": key },
  );
  assert.deepEqual(await repeat.json(), w);
  assert.equal(
    (
      await request(
        "/api/v1/admin/workspaces",
        { label: "Other" },
        admin,
        "POST",
        { "Idempotency-Key": key },
      )
    ).status,
    409,
  );
  const bind = {
    generatorId: "123",
    slug: "fixture-one",
    draftId: "",
    browserInstallationId: "browser-fixture",
  };
  w = await data("/api/v1/admin/workspaces/" + w.id + "/bind", {
    expectedRevision: w.revision,
    binding: bind,
  });
  a = await data("/api/v1/admin/agents", {
    workspaceId: w.id,
    label: "Agent one",
  });
  lease = await data(
    "/api/v1/tab/claim",
    {
      workspaceId: w.id,
      binding: bind,
      tabInstanceId: "tab-one",
      adapterVersion: "1",
    },
    execution,
  );
  assert.equal(
    (
      await request(
        "/api/v1/tab/claim",
        {
          workspaceId: w.id,
          binding: bind,
          tabInstanceId: "tab-clone",
          adapterVersion: "1",
        },
        execution,
      )
    ).status,
    409,
  );
  const second = await data("/api/v1/admin/workspaces", { label: "Second" });
  await data("/api/v1/admin/workspaces/" + second.id + "/bind", {
    expectedRevision: second.revision,
    binding: { ...bind, generatorId: "456", slug: "fixture-two" },
  });
  const a2 = await data("/api/v1/admin/agents", {
    workspaceId: second.id,
    label: "Agent two",
  });
  assert.notEqual(a2.endpoint, a.endpoint);
  assert.equal(
    (await request("/api/v1/admin/state", undefined, execution)).status,
    401,
  );
});
test("OAuth S256 approval, exact resource audience and retired contract rejection", async () => {
  const registration = await request(
    "/register",
    {
      client_name: "Fixture connector",
      redirect_uris: ["https://client.example/callback"],
      token_endpoint_auth_method: "none",
    },
    "",
    "POST",
    { Origin: "https://chatgpt.com" },
  );
  const client = (await registration.json()) as { client_id: string };
  assert.equal(registration.status, 201, JSON.stringify(client));
  const verifier = "verifier-".padEnd(64, "v"),
    challenge = Buffer.from(
      await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)),
    ).toString("base64url");
  const params = new URLSearchParams({
    client_id: client.client_id,
    redirect_uri: "https://client.example/callback",
    response_type: "code",
    scope: "mcp offline_access",
    state: "state-fixture",
    code_challenge: challenge,
    code_challenge_method: "S256",
    resource: String(a.endpoint),
  });
  const authorize = await request("/authorize?" + params, undefined, "", "GET", { Origin: "https://chatgpt.com" });
  const page = await authorize.text();
  assert.equal(authorize.status, 200, page);
  assert.equal(authorize.headers.get("Referrer-Policy"), "origin", "form navigation must preserve a real Origin");
  const approvalId = /name="id" value="([^"]+)"/.exec(page)?.[1];
  const handle = /name="handle" value="([^"]+)"/.exec(page)?.[1];
  assert.ok(approvalId && handle);
  const pending = await data("/api/v1/admin/approvals");
  const approval = (pending.items as Record<string, unknown>[]).find(
    (x) => x.id === approvalId,
  )!;
  assert.ok(!("handleHash" in approval));
  assert.equal(
    (
      await request("/api/v1/admin/approvals/" + approvalId + "/decision", {
        expectedRevision: approval.revision,
        digest: "wrong",
        decision: "approve",
      })
    ).status,
    409,
  );
  const hostileCompletion = await mf.dispatchFetch(base + "/authorize/complete", {
    method: "POST",
    headers: {
      Origin: "https://evil.example",
      "Content-Type": "application/x-www-form-urlencoded",
      "Sec-Fetch-Site": "cross-site",
    },
    body: new URLSearchParams({ id: approvalId, handle }),
  });
  assert.equal(hostileCompletion.status, 403, "foreign origin cannot consume an approval");
  const opaqueCrossSite = await mf.dispatchFetch(base + "/authorize/complete", {
    method: "POST",
    headers: {
      Origin: "null",
      "Content-Type": "application/x-www-form-urlencoded",
      "Sec-Fetch-Site": "cross-site",
    },
    body: new URLSearchParams({ id: approvalId, handle }),
  });
  assert.equal(opaqueCrossSite.status, 403, "cross-site opaque origin is rejected");
  const early = await mf.dispatchFetch(base + "/authorize/complete", {
    method: "POST",
    headers: {
      Origin: "null",
      "Sec-Fetch-Site": "same-origin",
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({ id: approvalId, handle }),
  });
  assert.equal(early.status, 200);
  const earlyHtml = await early.text();
  assert.match(earlyHtml, /Check approval again/);
  assert.equal(early.headers.get("Referrer-Policy"), "origin");
  assert.match(earlyHtml, /name="handle"/);
  assert.ok(!earlyHtml.includes(String(approval.digest)), "pending form does not expose the approval digest");
  await data("/api/v1/admin/approvals/" + approvalId + "/decision", {
    expectedRevision: approval.revision,
    digest: approval.digest,
    decision: "approve",
  });
  const complete = await mf.dispatchFetch(base + "/authorize/complete", {
    redirect: "manual",
    method: "POST",
    headers: {
      Origin: "null",
      "Sec-Fetch-Site": "same-origin",
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({ id: approvalId, handle }),
  });
  assert.equal(complete.status, 302, await complete.clone().text());
  // Server-side audit must survive navigation: OAuth events are not ordinary
  // MCP Activity records. The event itself must not contain the one-time handle.
  let oauthAudit: Record<string, unknown> = {};
  for (let attempt = 0; attempt < 30; attempt++) {
    oauthAudit = await data("/api/v1/admin/diagnostics");
    const rows = oauthAudit.events as Record<string, unknown>[];
    if (rows?.some((row) =>
      row.route === "authorize_complete" && row.originClass === "null" &&
      row.status === 302 && row.code === "CALLBACK_REDIRECT_ISSUED")) break;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  const auditRows = oauthAudit.events as Record<string, unknown>[];
  assert.ok(auditRows?.some((row) => row.route === "authorize_complete" && row.originClass === "null" && row.status === 302));
  assert.ok(auditRows?.some((row) => row.route === "authorize_complete" && row.code === "SCOPE_DENIED" && row.originClass === "other"));
  assert.ok(!JSON.stringify(oauthAudit).includes(handle), "authorization handles never enter diagnostic history");
  const callback = new URL(complete.headers.get("location")!);
  assert.equal(complete.headers.get("Cache-Control"), "no-store");
  const grantsBeforeReplay = await data("/api/v1/admin/grants");
  // A second click races with the original redirect. Never re-expose its
  // code, even before exchange begins; the client may consume it at any time.
  const replay = await mf.dispatchFetch(base + "/authorize/complete", {
    method: "POST",
    headers: {
      Origin: base,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({ id: approvalId, handle }),
    redirect: "manual",
  });
  assert.equal(replay.status, 200);
  assert.equal(replay.headers.get("X-Perch-OAuth-Outcome"), "CALLBACK_ALREADY_SUBMITTED");
  assert.equal(replay.headers.get("Location"),null);
  assert.equal(replay.headers.get("Cache-Control"),"no-store");
  const recoveryPage = await replay.text();
  assert.match(recoveryPage, /Authorization already submitted/);
  assert.match(recoveryPage,/start a fresh authorization/);
  assert.ok(!recoveryPage.includes(callback.searchParams.get("code")!));
  assert.doesNotMatch(recoveryPage,/<a\s|href=/);
  assert.equal(early.headers.get("Content-Security-Policy")?.match(/form-action ([^;]+)/)?.[1],"'self' "+callback.origin);
  const replayAgain = await mf.dispatchFetch(base + "/authorize/complete", {
    method: "POST",
    headers: {
      Origin: base, "Content-Type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({ id: approvalId, handle }),
    redirect: "manual",
  });
  assert.equal(replayAgain.status, 200);
  assert.equal(await replayAgain.text(), recoveryPage, "duplicate completion remains deterministic");
  assert.deepEqual(await data("/api/v1/admin/grants"), grantsBeforeReplay, "no second grant or revision on replay");
  const badHandle = await mf.dispatchFetch(base + "/authorize/complete", {
    method: "POST",
    headers: { Origin: base, "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ id: approvalId, handle: handle + "x" }),
    redirect: "manual",
  });
  assert.equal(badHandle.status, 401, "unrelated authorization handles cannot recover the code");
  assert.equal(callback.searchParams.get("state"), "state-fixture");
  assert.equal(callback.searchParams.get("iss"), base);
  const exchange = await mf.dispatchFetch(base + "/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: "https://chatgpt.com" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      client_id: client.client_id,
      redirect_uri: "https://client.example/callback",
      code: callback.searchParams.get("code")!,
      code_verifier: verifier,
      resource: String(a.endpoint),
    }),
  });
  const exchangeRaw = await exchange.text();
  assert.ok(exchangeRaw, `Token exchange empty ${exchange.status}`);
  const issued = JSON.parse(exchangeRaw) as { access_token: string };
  assert.equal(exchange.status, 200, JSON.stringify(issued));
  // Redirect issuance is not proof of ChatGPT receiving a token.
  // A completed exchange is explicitly identifiable in the bounded audit.
  let tokenAudit: Record<string, unknown>[] = [];
  for (let attempt = 0; attempt < 30; attempt++) {
    const audit = await data("/api/v1/admin/diagnostics");
    tokenAudit = audit.events as Record<string, unknown>[];
    if (tokenAudit.some((row) => row.route === "token" && row.code === "TOKEN_EXCHANGE_SUCCEEDED")) break;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.ok(tokenAudit.some((row) => row.route === "token" && row.code === "TOKEN_EXCHANGE_SUCCEEDED"));
  assert.ok(tokenAudit.some((row) => row.route === "authorize_complete" && row.code === "CALLBACK_ALREADY_SUBMITTED"));
  assert.ok(!JSON.stringify(tokenAudit).includes(callback.searchParams.get("code")!),
    "diagnostic audit must never expose authorization codes");
  token = issued.access_token;
  assert.ok(token);
  const afterExchange=await mf.dispatchFetch(base+"/authorize/complete",{
    method:"POST",headers:{Origin:base,"Content-Type":"application/x-www-form-urlencoded"},
    body:new URLSearchParams({id:approvalId,handle}),redirect:"manual"});
  assert.equal(afterExchange.status,200);
  const afterExchangePage=await afterExchange.text();
  assert.match(afterExchangePage,/Authorization already submitted/);
  assert.ok(!afterExchangePage.includes(callback.searchParams.get("code")!),"A potentially used code must never be shown again");
  const initialized = await request(
    "/mcp/" + a.id,
    {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-11-25",
        capabilities: {},
        clientInfo: { name: "fixture", version: "1" },
      },
    },
    token,
    "POST",
    { Accept: "application/json, text/event-stream" },
  );
  assert.equal(initialized.status,409);
  assert.equal((await initialized.json() as {code:string}).code,"UPGRADE_REQUIRED");
  for(const name of ["list_skills","skill","read","workspace_status","operation_status"]){
    const denied=await mcp(name,{});
    assert.equal(denied.status,409);
    assert.equal((denied.body as unknown as {code:string}).code,"UPGRADE_REQUIRED");
  }
  const agents = await data("/api/v1/admin/agents");
  const other = (agents.items as Record<string, unknown>[]).find(x=>x.id!==a.id)!;
  assert.equal((await mcp("workspace_status",{},token,String(other.id))).status,401);
  const grants=await data("/api/v1/admin/grants");
  const grant=(grants.items as Record<string,unknown>[]).find(x=>x.clientId===client.client_id)!;
  assert.ok(grant);
  await data("/api/v1/admin/grants/"+grant.id+"/revoke",{expectedRevision:grant.revision});
  assert.equal((await mcp("workspace_status")).status,403);
});
test("2026-07-28 per-request discovery, tool delivery and header/envelope rejection", async () => {
  async function modern(
    method: string,
    params: Record<string, unknown> = {},
    overrides: Record<string, string> = {},
  ) {
    const result = await request(
      "/mcp/" + a.id,
      {
        jsonrpc: "2.0",
        id: crypto.randomUUID(),
        method,
        params: {
          ...params,
          _meta: {
            "io.modelcontextprotocol/protocolVersion": "2026-07-28",
            "io.modelcontextprotocol/clientInfo": {
              name: "modern-fixture",
              version: "1",
            },
            "io.modelcontextprotocol/clientCapabilities": {},
          },
        },
      },
      token,
      "POST",
      {
        Accept: "application/json, text/event-stream",
        "MCP-Protocol-Version": "2026-07-28",
        "Mcp-Method": method,
        ...(params.name ? { "Mcp-Name": String(params.name) } : {}),
        ...overrides,
      },
    );
    const raw = await result.text();
    return {
      status: result.status,
      body: JSON.parse(raw) as Record<string, unknown>,
    };
  }
  for(const method of ["server/discover","tools/list","tools/call"]){
    // The preceding test revoked its original grant. Neither protocol can
    // bypass Registry revocation or reanimate a retired catalog.
    const result=await modern(method,method==="tools/call"?{name:"list_skills",arguments:{}}:{});
    assert.equal(result.status,403);
  }
});
test("historical image receipt remains readable and projection does not duplicate bytes",async()=>{
  const h=await createCapacityHarness(1);
  try{
    const f=h.fixtures[0]!;
    const png="iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6N2sAAAAASUVORK5CYII=";
    const admitted=await h.admit(f,"read_image",{file_path:"scratch/pixel.png"});
    const operationId=String(admitted.operationId);
    await h.browser(f,"poll",{waitMs:0});
    await h.browser(f,"reply",{operationId,phase:"SUCCEEDED",result:{
      operationId,status:"SUCCEEDED",effectState:"VERIFIED",data:{
        path:"scratch/pixel.png",width:1,height:1,mimeType:"image/png",
        content:[{type:"image",mimeType:"image/png",data:png}],
      },
    }});
    const projected=projectMcpImages(await h.status(f,operationId));
    assert.deepEqual(projected.images,[{type:"image",mimeType:"image/png",data:png}]);
    assert.ok(!JSON.stringify(projected.data).includes(png));
  }finally{await h.close();}
});
test("historical durable queue retains strict reply identity, terminal results and immediate revocation",async()=>{
  const h=await createCapacityHarness(1);
  try{
    const f=h.fixtures[0]!;
    const admitted=await h.admit(f,"read",{path:"main.pjs"});
    const operationId=String(admitted.operationId);
    assert.equal(admitted.status,"ADMITTED");
    const poll=await h.browser(f,"poll",{waitMs:0});
    const op=(poll.operations as Record<string,unknown>[])[0]!;
    assert.equal(op.operationId,operationId);assert.ok(Array.isArray(op.permissions));
    await assert.rejects(h.browser(f,"reply",{epoch:Number(f.lease.epoch)+1,operationId,phase:"RUNNING"}),
      (error:{status?:number})=>error.status===409);
    await h.browser(f,"reply",{operationId,phase:"RUNNING"});
    await h.browser(f,"reply",{operationId,phase:"SUCCEEDED",result:{
      operationId,status:"SUCCEEDED",effectState:"VERIFIED",data:{path:"main.pjs",text:"fixture"},
    }});
    const status=await h.status(f,operationId);
    assert.equal(status.status,"SUCCEEDED");
    assert.equal((status.data as {data:{text:string}}).data.text,"fixture");
    // Historical viewport-only PARTIAL must not strand the generator writer.
    const view=await h.admit(f,"set_viewport_size",{width:390,height:844,reset:true},true,["PREVIEW_CONTROL"]);
    const viewportId=String(view.operationId);
    assert.equal(view.status,"ADMITTED");
    assert.equal(((await h.browser(f,"poll",{waitMs:0})).operations as Record<string,unknown>[])[0]?.operationId,viewportId);
    await h.browser(f,"reply",{operationId:viewportId,phase:"RUNNING"});
    await h.browser(f,"reply",{operationId:viewportId,phase:"PARTIAL",result:{
      operationId:viewportId,status:"PARTIAL",effectState:"PARTIAL",
      error:{code:"NATIVE_CONFLICT",message:"Preview width mismatch after native restore.",retryable:false,recovery:"Inspect actual native viewport dimensions."},
    }});
    assert.equal((await h.status(f,viewportId)).status,"PARTIAL");
    const activity=await h.get("/api/v1/admin/activity");
    assert.ok((activity.items as Record<string,unknown>[]).some(x=>x.operationId===viewportId&&x.phase==="PARTIAL"&&!x.resolution));
    const oldEpoch=Number(f.lease.epoch);
    await h.browser(f,"release");
    await h.reclaim(f);
    assert.ok(Number(f.lease.epoch)>oldEpoch);
    const statusAfter=await h.admit(f,"workspace_status",{});
    const statusId=String(statusAfter.operationId);
    assert.equal(((await h.browser(f,"poll",{waitMs:0})).operations as Record<string,unknown>[])[0]?.operationId,statusId);
    await h.browser(f,"reply",{operationId:statusId,phase:"RUNNING"});
    await h.browser(f,"reply",{operationId:statusId,phase:"SUCCEEDED",result:{
      operationId:statusId,status:"SUCCEEDED",effectState:"VERIFIED",data:{sourceStatus:"readable"},
    }});
    const write=await h.admit(f,"write",{path:"scratch/recovered.txt",content:"valid"},true,["WRITE_SOURCE"]);
    const writeId=String(write.operationId);
    assert.equal(write.status,"ADMITTED");
    assert.equal(((await h.browser(f,"poll",{waitMs:0})).operations as Record<string,unknown>[])[0]?.operationId,writeId);
    await h.browser(f,"reply",{operationId:writeId,phase:"RUNNING"});
    await h.browser(f,"reply",{operationId:writeId,phase:"SUCCEEDED",result:{
      operationId:writeId,status:"SUCCEEDED",effectState:"VERIFIED",data:{path:"scratch/recovered.txt",bytes:5},
    }});
    assert.equal((await h.status(f,viewportId)).status,"PARTIAL");
    assert.equal((await h.admit(f,"read",{path:"index.html"})).status,"ADMITTED");
    const grants=await h.get("/api/v1/admin/grants");
    const grant=(grants.items as Record<string,unknown>[])[0]!;
    await h.request("/api/v1/admin/grants/"+grant.id+"/revoke",{expectedRevision:grant.revision});
    assert.deepEqual((await h.browser(f,"poll",{waitMs:0})).operations,[]);
  }finally{await h.close();}
});
test("CORS accepts exact editor origin and rejects opaque/hostile origins", async () => {
  const good = await request("/health", undefined, "", "GET", {
    Origin: "https://perchance.org",
  });
  assert.equal(
    good.headers.get("access-control-allow-origin"),
    "https://perchance.org",
  );
  const bad = await request("/health", undefined, "", "GET", {
    Origin: "https://evil.example",
  });
  assert.equal(bad.status, 403);
  assert.equal(bad.headers.get("access-control-allow-origin"), null);
  const opaque = await request("/health", undefined, "", "GET", {
    Origin: "null",
  });
  assert.equal(opaque.status, 403);
});

test("ChatGPT public OAuth/MCP CORS is allowed without exposing private management routes", async () => {
  const origin = "https://chatgpt.com";
  const publicPaths = ["/authorize", "/register", "/token", "/.well-known/oauth-authorization-server", "/mcp/" + a.id, "/.well-known/oauth-protected-resource/mcp/" + a.id];
  for (const path of publicPaths) {
    const response = await mf.dispatchFetch(base + path, {
      method: "OPTIONS",
      headers: { Origin: origin, "Access-Control-Request-Method": "POST" },
    });
    assert.equal(response.status, 204, path);
    assert.equal(response.headers.get("Access-Control-Allow-Origin"), origin, path);
  }
  for (const path of ["/api/v1/admin/state", "/api/v1/admin/approvals", "/api/v1/tab/claim", "/authorize/complete"]) {
    const response = await mf.dispatchFetch(base + path, {
      method: "OPTIONS",
      headers: { Origin: origin, "Access-Control-Request-Method": "POST" },
    });
    assert.equal(response.status, 403, "private route " + path);
    assert.equal(response.headers.get("Access-Control-Allow-Origin"), null);
    assert.equal((await response.json() as { code: string }).code, "SCOPE_DENIED");
  }
  const hostile = await mf.dispatchFetch(base + "/token", {
    method: "OPTIONS",
    headers: { Origin: "https://evil.example", "Access-Control-Request-Method": "POST" },
  });
  assert.equal(hostile.status, 403);
});
