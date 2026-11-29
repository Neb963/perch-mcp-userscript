import test from "node:test";
import assert from "node:assert/strict";
import {classifyWireJson,inspectWireBody,oauthSdkReason} from "../../apps/gateway/src/wire-diagnostics.js";
import {discoveryInputSchema} from "../../apps/gateway/src/tool-catalog-compat.js";
import {developmentToolDefinitions,parseDevelopmentCall} from "../../packages/contracts/src/development-v2.js";
test("wire classification distinguishes OAuth and JSON-RPC failures from HTTP 200 without leaking bodies",async()=>{
  const secret="synthetic-sensitive-authorization-code";
  assert.equal(classifyWireJson("token",400,{error:"invalid_grant",error_description:secret}),"TOKEN_ERROR_INVALID_GRANT");
  assert.equal(classifyWireJson("token",400,{error:secret}),"TOKEN_ERROR_OTHER");
  assert.equal(classifyWireJson("token",200,{access_token:secret,token_type:"bearer",expires_in:3600}),"TOKEN_EXCHANGE_SUCCEEDED");
  assert.equal(classifyWireJson("token",200,{error:secret}),"TOKEN_RESPONSE_INVALID");
  assert.equal(classifyWireJson("mcp_tools_list",200,{jsonrpc:"2.0",id:secret,error:{code:-32602,message:secret}}),"MCP_RPC_INVALID_PARAMS");
  assert.equal(classifyWireJson("mcp_tools_list",200,{jsonrpc:"2.0",result:{tools:Array(19).fill({name:secret})}}),"MCP_TOOLS_19");
  assert.equal(classifyWireJson("mcp_initialize",200,{jsonrpc:"2.0",result:{protocolVersion:"2025-03-26"}}),"MCP_INIT_2025_03_26");
  const wire=new Response(JSON.stringify({jsonrpc:"2.0",id:secret,error:{code:-32601,message:secret}}),{headers:{"Content-Type":"application/json"}});
  assert.equal(await inspectWireBody("mcp_unknown",wire.clone()),"MCP_RPC_METHOD_NOT_FOUND");
  assert.match(await wire.text(),new RegExp(secret));
  const sse=new Response("event: message\ndata: "+JSON.stringify({jsonrpc:"2.0",result:{tools:[]}})+"\n\n",{headers:{"Content-Type":"text/event-stream"}});
  assert.equal(await inspectWireBody("mcp_tools_list",sse.clone()),"MCP_TOOLS_EMPTY");
  assert.match(await sse.text(),/tools/);
  const huge=new Response("x".repeat(262145),{headers:{"Content-Type":"application/json"}});
  assert.equal(await inspectWireBody("mcp_tools_list",huge.clone()),"WIRE_BODY_LIMIT");
  assert.equal((await huge.text()).length,262145);
});
test("discovery projections expose all branch fields without weakening canonical runtime validation",()=>{
  for(const tool of developmentToolDefinitions){
    const wire=discoveryInputSchema(tool.inputSchema);
    assert.equal(wire.type,"object");assert.ok(wire.properties);
    assert.equal(wire.anyOf,undefined);
    if(Array.isArray(tool.inputSchema.anyOf)){
      for(const branch of tool.inputSchema.anyOf as Record<string,unknown>[]){
        for(const key of Object.keys(branch.properties as object))assert.ok(Object.hasOwn(wire.properties as object,key));
        for(const key of wire.required as string[])assert.ok((branch.required as string[]).includes(key));
      }
    }
  }
  const target="w2.workspace.1.1",operationKey="k2."+Date.now()+"."+crypto.randomUUID();
  assert.throws(()=>parseDevelopmentCall("set_viewport_size",{target,operationKey,reset:true,width:640,height:480}));
});

test("SDK replay and refresh failures use distinct allowlisted reasons, never raw details",()=>{
  assert.equal(oauthSdkReason({category:"authorization-code-grant",reason:"code_replayed",detail:"private"}),"OAUTH_CODE_REPLAYED");
  assert.equal(oauthSdkReason({category:"refresh-token-grant",reason:"grant_not_found"}),"OAUTH_REFRESH_GRANT_NOT_FOUND");
  assert.equal(oauthSdkReason({category:"authorization-code-grant",reason:"unknown-secret"}),undefined);
});

 test("diagnostic catalogs have distinct redacted observation codes",()=>{
 for(const count of [1,18,19])assert.equal(classifyWireJson("mcp_tools_list",200,{jsonrpc:"2.0",result:{tools:Array(count).fill({name:"fixture"})}}),"MCP_TOOLS_"+count);
});
