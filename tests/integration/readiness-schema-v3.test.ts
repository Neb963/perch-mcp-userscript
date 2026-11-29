import test from "node:test";
import assert from "node:assert/strict";
import {createCapacityHarness} from "./gateway-capacity-harness.js";

test("v2 Connector creation preserves HTTP readiness and OAuth gateway initialization",async()=>{
  const h=await createCapacityHarness(0,{
    DEVELOPMENT_CONTRACT_V2_ENABLED:"true",
    DEVELOPMENT_CONTRACT_V2_EXECUTION_ENABLED:"true",
  });
  try{
    const health=async()=>{
      const response=await h.mf.dispatchFetch("https://capacity.test/health");
      return {status:response.status,body:await response.json() as Record<string,unknown>};
    };
    const initial=await health();
    assert.equal(initial.status,200,JSON.stringify(initial.body));
    const state=await h.get("/api/v1/admin/state");
    const connector=await h.request("/api/v1/admin/connectors",{
      expectedRevision:state.revision,label:"ChatGPT",
    });
    assert.equal(connector.contractVersion,2);
    const upgraded=await health();
    assert.equal(upgraded.status,200,JSON.stringify(upgraded.body));
    assert.equal(upgraded.body.ok,true);
    assert.equal(upgraded.body.storageSchemaVersion,3);
    assert.equal(upgraded.body.version,initial.body.version);
    assert.equal((await h.get("/api/v1/admin/state")).assignmentContractVersion,2);
  }finally{await h.close();}
});
