import { build } from "esbuild";
import { Miniflare } from "miniflare";
import { join } from "node:path";
import assert from "node:assert/strict";
export interface CapacityFixture {
  workspaceId: string;
  agentId: string;
  binding: Record<string, string>;
  lease: Record<string, unknown>;
  props: Record<string, unknown>;
  permissions: string[];
}
export async function createCapacityHarness(
  count: number,
  budgetOverrides: Record<string, string> = {},
  fixtureOptions: { entryPoint?: string; persistDirectory?: string; installationId?:string; directHttp?:boolean;
    provisionLegacyConsent?:false } = {},
) {
  const bundle = await build({
    entryPoints: [fixtureOptions.entryPoint ?? "apps/gateway/src/index.ts"],
    bundle: true,
    write: false,
    format: "esm",
    platform: "browser",
    target: "es2022",
    external: ["cloudflare:*", "node:*"],
    conditions: ["workerd", "worker", "browser"],
  });
  const installationId=fixtureOptions.installationId??"capacity-browser";
  const base = "https://capacity.test",
    bootstrap = "capacity-test-".padEnd(64, "x");
  let runtimeBindings = budgetOverrides;
  let runtimeScript = bundle.outputFiles[0]!.text;
  const createRuntime = () => new Miniflare({ cf: false, outboundService: () => { throw new Error("OFFLINE_FIXTURE_NETWORK_DENIED"); },
    modules: true,
    script: runtimeScript,
    compatibilityDate: "2026-07-30",
    compatibilityFlags: ["nodejs_compat", "global_fetch_strictly_public", "enable_request_signal"],
    ...(fixtureOptions.directHttp ? {unsafeDirectSockets:[{host:'127.0.0.1',port:0,proxy:true}]} : {}),
    kvNamespaces: ["OAUTH_KV"],
    ...(fixtureOptions.persistDirectory ? {
      durableObjectsPersist: join(fixtureOptions.persistDirectory,"do"),
      kvPersist: join(fixtureOptions.persistDirectory,"kv"),
    } : {}),
    durableObjects: {
      REGISTRY: { className: "Registry", useSQLite: true },
      WORKSPACES: { className: "Workspace", useSQLite: true },
    },
    bindings: {
      BOOTSTRAP_SECRET: bootstrap,
      ISSUER_URL: base,
      PROVIDER_WRITES_ENABLED: "false",
      ...runtimeBindings,
    },
  });
  let mf = createRuntime();
  try {
  await mf.ready;
  let admin = "",
    execution = "";
  async function request(
    path: string,
    body: unknown,
    credential = admin,
    method = "POST",
    idempotencyKey: string = crypto.randomUUID(),
  ) {
    const response = await mf.dispatchFetch(base + path, {
      method,
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer " + credential,
        "Idempotency-Key": idempotencyKey,
      },
      body: JSON.stringify(body),
    });
    const result = (await response.json()) as Record<string, unknown>;
    if (response.status !== 200)
      throw Object.assign(new Error(JSON.stringify(result)), {
        status: response.status,
      });
    return result;
  }
  const pair = await request(
    "/api/v1/admin/pair",
    { bootstrapSecret: bootstrap, browserInstallationId: installationId },
    "",
  );
  admin = String(pair.adminCredential);
  execution = String(pair.executionCredential);
  let rns = await mf.getDurableObjectNamespace("REGISTRY"),
    wns = await mf.getDurableObjectNamespace("WORKSPACES"),
    registry = rns.get(rns.idFromName("installation"));
  async function internal(
    stub: { fetch: typeof registry.fetch },
    path: string,
    body: unknown,
  ) {
    const response = await stub.fetch("https://internal" + path, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const result = (await response.json()) as Record<string, unknown>;
    if (response.status !== 200)
      throw Object.assign(new Error(JSON.stringify(result)), {
        status: response.status,
      });
    return result;
  }
  // This fixture stands in for a trusted SDK callback. The authorization
  // server and actual token persistence have their own integration tests.
  async function sealSyntheticGrant(pending:Record<string,unknown>):Promise<Record<string,unknown>> {
    const approval={id:pending.id,handle:pending.handle};
    const consumed=await internal(registry,'/internal/oauth/consume',approval);
    const props=consumed.props as Record<string,unknown>;
    const request=consumed.request as {clientId:string;redirectUri:string;resource:string};
    const callback=new URL(request.redirectUri),sdkGrantId=crypto.randomUUID();
    callback.searchParams.set('code','synthetic-fixture-code');
    await internal(registry,'/internal/oauth/redirect-commit',{...approval,grantId:props.grantId,redirectTo:callback.href});
    await internal(registry,'/internal/oauth/token-authorize',{props,agentId:props.agentId,authorizationCodeExchange:true,
      sdkUserId:'operator',sdkGrantId,authenticatedClientId:request.clientId,resource:request.resource});
    const generation=Array.from(crypto.getRandomValues(new Uint8Array(32)),byte=>byte.toString(16).padStart(2,'0')).join('');
    await internal(registry,'/internal/oauth/exchange-seal',{userId:'operator',sdkGrantId,registryGrantId:props.grantId,
      clientId:request.clientId,generation,grantType:'authorization_code'});
    return props;
  }
  const fixtures: CapacityFixture[] = [];
  for (let i = 0; i < count; i++) {
    const w = await request("/api/v1/admin/workspaces", {
      label: "Capacity " + i,
    });
    const binding = {
      generatorId: "capacity-generator-" + i,
      slug: "capacity-" + i,
      draftId: "",
      browserInstallationId: installationId,
    };
    const bound = await request("/api/v1/admin/workspaces/" + w.id + "/bind", {
      expectedRevision: w.revision,
      binding,
    });
    const a = await request("/api/v1/admin/agents", {
      workspaceId: w.id,
      label: "Agent " + i,
    });
    let props:Record<string,unknown>={};
    if(fixtureOptions.provisionLegacyConsent!==false){
      const pending=await internal(registry,'/internal/oauth/pending',{request:{clientId:'capacity-client-'+i,
        redirectUri:'https://client.test/callback',scope:['mcp'],resource:a.endpoint,responseType:'code',
        state:'fixture',codeChallenge:'fixture',codeChallengeMethod:'S256'}});
      const approvals=await mf.dispatchFetch(base+'/api/v1/admin/approvals',{headers:{Authorization:'Bearer '+admin}});
      const list=await approvals.json() as {items:Record<string,unknown>[]};
      const approval=list.items.find(item=>item.id===pending.id)!;
      await request('/api/v1/admin/approvals/'+pending.id+'/decision',{expectedRevision:approval.revision,
        digest:approval.digest,decision:'approve'});
      props=await sealSyntheticGrant(pending);
    }
    const lease = await request(
      "/api/v1/tab/claim",
      {
        workspaceId: w.id,
        binding,
        tabInstanceId: "capacity-tab-" + i,
        adapterVersion: "1",
      },
      execution,
    );
    fixtures.push({
      workspaceId: String(w.id),
      agentId: String(a.id),
      binding,
      lease,
      props,
      permissions: bound.permissions as string[],
    });
  }
  async function browser(
    f: CapacityFixture,
    path: string,
    body: Record<string, unknown> = {},
  ) {
    return request(
      "/api/v1/tab/" + path,
      {
        workspaceId: f.workspaceId,
        epoch: f.lease.epoch,
        tabInstanceId: f.lease.tabInstanceId,
        ...body,
      },
      String(f.lease.leaseCredential),
    );
  }
  async function admit(
    f: CapacityFixture,
    tool = "read",
    args: Record<string, unknown> = { path: "main.pjs" },
    mutating = false,
    requiredPermissions = ["READ_SOURCE"],
  ) {
    const authorized = await internal(registry, "/internal/authorize", {
      props: f.props,
      agentId: f.agentId,
      permissions: requiredPermissions,
      mutating,
    });
    return internal(wns.get(wns.idFromName(f.workspaceId)), "/internal/admit", {
      workspace: authorized.workspace,
      props: f.props,
      agentId: f.agentId,
      tool,
      args,
      permissions: f.permissions,
      requiredPermissions,
      mutating,
    });
  }
  async function status(f: CapacityFixture, operationId: string) {
    return internal(
      wns.get(wns.idFromName(f.workspaceId)),
      "/internal/status",
      { workspaceId: f.workspaceId, operationId },
    );
  }
  async function cycle(f: CapacityFixture) {
    const started = performance.now();
    const admitted = await admit(f),
      operationId = String(admitted.operationId);
    const poll = await browser(f, "poll", { waitMs: 0 });
    const envelope = (poll.operations as Record<string, unknown>[])[0]!;
    assert.equal(envelope.operationId, operationId);
    assert.equal(envelope.workspaceId, f.workspaceId);
    assert.equal(envelope.tabInstanceId, f.lease.tabInstanceId);
    await browser(f, "reply", { operationId, phase: "RUNNING" });
    await browser(f, "reply", {
      operationId,
      phase: "SUCCEEDED",
      result: {
        operationId,
        status: "SUCCEEDED",
        effectState: "VERIFIED",
        data: { marker: f.workspaceId },
      },
    });
    const terminal = await status(f, operationId);
    assert.equal(
      (terminal.data as { data: { marker: string } }).data.marker,
      f.workspaceId,
    );
    return performance.now() - started;
  }
  async function get(path: string) {
    const r = await mf.dispatchFetch(base + path, {
      headers: { Authorization: "Bearer " + admin },
    });
    assert.equal(r.status, 200);
    return (await r.json()) as Record<string, unknown>;
  }
  async function reclaim(f: CapacityFixture) {
    f.lease = await request(
      "/api/v1/tab/claim",
      {
        workspaceId: f.workspaceId,
        binding: f.binding,
        tabInstanceId: "reclaimed-" + crypto.randomUUID(),
        adapterVersion: "1",
      },
      execution,
    );
    return f.lease;
  }
  async function update(path: string, body: unknown) {
    return request(path, body, admin, "PATCH");
  }
  return {
    get mf() { return mf; },
    async restart(bindings = runtimeBindings, script = runtimeScript) {
      if (!fixtureOptions.persistDirectory) throw new Error("Restart requires explicit isolated persistence.");
      await mf.dispose();
      runtimeBindings = bindings;
      runtimeScript = script;
      mf = createRuntime();
      await mf.ready;
      rns = await mf.getDurableObjectNamespace("REGISTRY");
      wns = await mf.getDurableObjectNamespace("WORKSPACES");
      registry = rns.get(rns.idFromName("installation"));
    },
    update,
    fixtures,
    browser,
    admit,
    status,
    cycle,
    request,
    executionRequest: (path: string, body: unknown) => request(path, body, execution),
    syntheticPairing: () => ({schemaVersion:1,origin:base,browserInstallationId:installationId,
      adminCredential:admin,executionCredential:execution}),
    get,
    reclaim,
    internal,
    sealSyntheticGrant,
    get registry() { return registry; },
    get wns() { return wns; },
    close: () => mf.dispose(),
  };
  } catch (error) {
    await mf.dispose();
    throw error;
  }
}
