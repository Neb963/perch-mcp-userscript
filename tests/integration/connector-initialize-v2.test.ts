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
    const send=async(body:Record<string,unknown>,accessToken=oauth.accessToken,protocolVersion:string|null="2025-11-25")=>{
      const response=await h.mf.dispatchFetch("https://capacity.test/mcp/"+agentId,{
        method:"POST",
        headers:{
          ...(accessToken?{Authorization:"Bearer "+accessToken}:{}),
          "Content-Type":"application/json",
          Accept:"application/json, text/event-stream",
          ...(protocolVersion?{"MCP-Protocol-Version":protocolVersion}:{}),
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
    for(const tool of tools.result!.tools!){
      const schema=(tool as unknown as {inputSchema:Record<string,unknown>}).inputSchema;
      assert.equal(schema.type,'object');assert.ok(schema.properties);assert.equal(schema.anyOf,undefined);
      assert.deepEqual((tool as unknown as {_meta:unknown})._meta,{securitySchemes:[{type:"oauth2",scopes:["mcp"]}]});
    }
    const older=await send({jsonrpc:"2.0",id:4,method:"initialize",
      params:{protocolVersion:"2025-03-26",capabilities:{},clientInfo:{name:"Older HTTP client",version:"1"}}},oauth.accessToken,null);
    assert.equal(older.status,200,older.raw);
    assert.equal(JSON.parse(older.raw).result?.protocolVersion,"2025-03-26",older.raw);
    const notification=await send({jsonrpc:"2.0",method:"notifications/initialized"},oauth.accessToken,null);
    assert.equal(notification.status,202,notification.raw);
    const olderList=await send({jsonrpc:"2.0",id:5,method:"tools/list"},oauth.accessToken,null);
    assert.equal(olderList.status,200,olderList.raw);
    assert.equal(JSON.parse(olderList.raw).result?.tools?.length,19,olderList.raw);
    const standalone=await h.mf.dispatchFetch("https://capacity.test/mcp/"+agentId,{method:"GET",headers:{
      Authorization:"Bearer "+oauth.accessToken,Accept:"text/event-stream","MCP-Protocol-Version":"2025-11-25"}});
    assert.equal(standalone.status,405);assert.equal(standalone.headers.get("Allow"),"POST");
    assert.equal(await standalone.text(),"");
    const unauthGet=await h.mf.dispatchFetch("https://capacity.test/mcp/"+agentId,{method:"GET",headers:{Accept:"text/event-stream"}});
    assert.equal(unauthGet.status,401);
    const challenge=await send({jsonrpc:"2.0",id:6,method:"tools/list"},"",null);
    assert.equal(challenge.status,401,challenge.raw);
    // No matching editor Binding is a separate operational state; it must
    // not make the OAuth/MCP handshake itself fail or leak a foreign Target.
    const discovery=await send({jsonrpc:"2.0",id:3,method:"tools/call",
      params:{name:"workspace_status",arguments:{}}});
    assert.equal(discovery.status,200,discovery.raw);
    assert.equal(await h.mf.dispatchFetch("https://capacity.test/health").then(r=>r.status),200);
  }finally{await h.close();}
});
