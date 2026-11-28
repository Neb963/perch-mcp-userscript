import test from "node:test";
import assert from "node:assert/strict";
import {createCapacityHarness} from "./gateway-capacity-harness.js";
import {authorizeSyntheticOfflineAccess} from "../fixtures/oauth-refresh-client.js";

test("ChatGPT-style v2 OAuth connection initializes MCP and lists tools before Workspace Binding",async()=>{
  const h=await createCapacityHarness(0,{
    DEVELOPMENT_CONTRACT_V2_ENABLED:"true",
    DEVELOPMENT_CONTRACT_V2_EXECUTION_ENABLED:"true",
    BINARY_PAYLOADS_ENABLED:"true",
  });
  try{
    const state=await h.get("/api/v1/admin/state");
    const connector=await h.request("/api/v1/admin/connectors",{
      expectedRevision:state.revision,label:"ChatGPT",
    });
    const agentId=String(connector.id);
    const fixture={agentId,workspaceId:"",binding:{},lease:{},props:{},permissions:[]};
    const oauth=await authorizeSyntheticOfflineAccess(h,fixture);
    const send=async(body:Record<string,unknown>,accessToken=oauth.accessToken)=>{
      const response=await h.mf.dispatchFetch("https://capacity.test/mcp/"+agentId,{
        method:"POST",
        headers:{
          Authorization:"Bearer "+accessToken,
          "Content-Type":"application/json",
          Accept:"application/json, text/event-stream",
          "MCP-Protocol-Version":"2025-11-25",
        },
        body:JSON.stringify(body),
      });
      return {status:response.status,raw:await response.text()};
    };
    const init=await send({jsonrpc:"2.0",id:1,method:"initialize",
      params:{protocolVersion:"2025-11-25",capabilities:{},clientInfo:{name:"ChatGPT",version:"1.0"}}});
    assert.equal(init.status,200,init.raw);
    const initialized=JSON.parse(init.raw) as {result?:{serverInfo?:{name?:string};capabilities?:unknown};error?:unknown};
    assert.ok(initialized.result?.serverInfo?.name,init.raw);
    assert.ok(initialized.result?.capabilities,init.raw);
    const list=await send({jsonrpc:"2.0",id:2,method:"tools/list"});
    assert.equal(list.status,200,list.raw);
    const tools=JSON.parse(list.raw) as {result?:{tools?:Array<{name:string}>}};
    assert.equal(tools.result?.tools?.length,19);
    assert.ok(tools.result?.tools?.some(tool=>tool.name==="workspace_status"));
    // No matching editor Binding is a separate operational state; it must
    // not make the OAuth/MCP handshake itself fail or leak a foreign Target.
    const discovery=await send({jsonrpc:"2.0",id:3,method:"tools/call",
      params:{name:"workspace_status",arguments:{}}});
    assert.equal(discovery.status,200,discovery.raw);
    assert.equal(await h.mf.dispatchFetch("https://capacity.test/health").then(r=>r.status),200);
  }finally{await h.close();}
});
