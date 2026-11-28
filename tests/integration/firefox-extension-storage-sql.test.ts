import {test} from "node:test";
import assert from "node:assert/strict";
import {createCapacityHarness} from "./gateway-capacity-harness.js";
import {activateSyntheticNative,fixtureSnapshot,metricDelta}
  from "../fixtures/optimization-client.js";

/** Exact local Worker/DO/SDK integration: no production Cloudflare, browser
 * profile, provider, OAuth browser callback or generator mutation. This is a
 * separate measurement of per-storage-action heartbeat amplification, NOT
 * a claim that the ordinary five-stage <=120/40 SQL target is met.
 */
test("XPI cutover rejects active legacy lease and measured current Registry scope heartbeat",async()=>{
 const h=await createCapacityHarness(1,{
  DEVELOPMENT_CONTRACT_V2_ENABLED:"true",
  DEVELOPMENT_CONTRACT_V2_EXECUTION_ENABLED:"true",
  CANONICAL_STORAGE_MODE:"native",BINARY_PAYLOADS_ENABLED:"true",
 },{
  entryPoint:"tests/fixtures/optimization-runtime.ts",
 });
 try{
  const fixture=h.fixtures[0]!;
  await activateSyntheticNative(h,fixture);
  const w=await h.get("/api/v1/admin/workspaces/"+fixture.workspaceId);
  const connector=await h.get("/api/v1/admin/agents/"+fixture.agentId);
  const migrated=await h.request("/api/v1/admin/connectors/"+fixture.agentId+"/upgrade",{
    expectedRevision:connector.revision,expectedWorkspaceRevision:w.revision,
    acknowledgeReauthorization:true,
  });
  const newBinding=migrated.workspace as {bindingRevision:number};
  assert.ok(newBinding.bindingRevision>0);
  // Even with the upgraded Binding, the XPI cannot silently displace the
  // active legacy userscript's lease. Operator stop/release is mandatory.
  await assert.rejects(()=>h.executionRequest("/api/v1/tab/claim",{
    workspaceId:fixture.workspaceId,binding:fixture.binding,
    tabInstanceId:"extension-doc",adapterVersion:"2",clientKind:"firefox-xpi",
  }),(error:unknown)=>error instanceof Error && /TAB_BUSY/.test(error.message));
  await h.browser(fixture,"release");
  fixture.lease=await h.executionRequest("/api/v1/tab/claim",{
    workspaceId:fixture.workspaceId,binding:fixture.binding,
    tabInstanceId:"extension-doc",adapterVersion:"2",clientKind:"firefox-xpi",
  });
  assert.equal(fixture.lease.clientKind,undefined,
    "Public lease response must not delegate browser writer classification.");
  const start=await fixtureSnapshot(h,fixture);
  const response=await h.browser(fixture,"storage-scope");
  const afterOne=await fixtureSnapshot(h,fixture);
  const scope=response.storageScope as Record<string,unknown>;
  assert.ok(scope,"Registry must supply authoritative v2 storage scope");
  assert.equal(scope.workspaceId,fixture.workspaceId);
  assert.equal(scope.connectorId,fixture.agentId);
  assert.equal(scope.installationId,fixture.binding.browserInstallationId);
  assert.equal(scope.generatorId,fixture.binding.generatorId);
  assert.equal(scope.draftId,fixture.binding.draftId);
  const single=metricDelta(start,afterOne);
  for(let index=0;index<8;index++){
    const current=await h.browser(fixture,"storage-scope");
    assert.equal((current.storageScope as {connectorId?:string}).connectorId,
      fixture.agentId);
  }
  const afterNine=await fixtureSnapshot(h,fixture);
  const eight=metricDelta(afterOne,afterNine);
  console.log("PERCH_EXTENSION_SCOPE_SQL_COST "+
    JSON.stringify({denominator:"1 authenticated scope request vs 8 repeated",
      single,eight,source:"local Miniflare/SDK, no production call"}));
 }finally{
  await h.close();
 }
});
