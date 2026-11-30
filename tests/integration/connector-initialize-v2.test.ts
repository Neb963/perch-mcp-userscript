import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {createCapacityHarness} from "./gateway-capacity-harness.js";
import {authorizeSyntheticOfflineAccess,settleSyntheticOAuthTasks} from "../fixtures/oauth-refresh-client.js";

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
    // Catalog is fixed across all supported transports and protocols.
    const readCatalog=async()=>JSON.parse((await send({jsonrpc:"2.0",id:7,method:"tools/list"})).raw).result.tools as {name:string}[];
    const current=await h.get("/api/v1/admin/agents/"+agentId);
    const modern=async(method:string,params:Record<string,unknown>={},token=oauth.accessToken)=>{
      const response=await h.mf.dispatchFetch("https://capacity.test/mcp/"+agentId,{
        method:"POST",headers:{...(token?{Authorization:"Bearer "+token}:{}),
          "Content-Type":"application/json",Accept:"application/json, text/event-stream",
          "MCP-Protocol-Version":"2026-07-28","Mcp-Method":method,
          ...(method==="tools/call"?{"Mcp-Name":String(params.name)}:{})},
        body:JSON.stringify({jsonrpc:"2.0",id:81,method,params:{...params,_meta:{
          "io.modelcontextprotocol/protocolVersion":"2026-07-28",
          "io.modelcontextprotocol/clientInfo":{name:"Offline modern connector fixture",version:"1"},
          "io.modelcontextprotocol/clientCapabilities":{},
        }}}),
      });
      const raw=await response.text();
      assert.equal(response.status,200,raw);
      // Modern HTTP may use JSON or one SSE message depending on negotiation.
      const payload=raw.startsWith("{")?raw:raw.split(/\r?\n/).find(line=>line.startsWith("data:"))?.slice(5).trim();
      assert.ok(payload,raw);const message=JSON.parse(payload);
      assert.equal(message.jsonrpc,"2.0");assert.equal(message.id,81);
      assert.equal(message.error,undefined,raw);
      assert.equal(message.result?.resultType,"complete",raw);
      return message.result as Record<string,unknown>;
    };
    const discovered=await modern("server/discover");
    assert.ok((discovered.supportedVersions as string[]).includes("2026-07-28"));
    assert.ok(Object.hasOwn(discovered.capabilities as object,"tools"));
    const serverInfo=(discovered._meta as Record<string,unknown>)?.["io.modelcontextprotocol/serverInfo"] as {name?:string}|undefined;
    assert.equal(serverInfo?.name,"perch-mcp");
    assert.equal(discovered.ttlMs,0);assert.equal(discovered.cacheScope,"private");
    // A stale client may still attempt a diagnostic subset. Reject the old
    // field instead of mutating the Connector or changing wire discovery.
    await assert.rejects(h.request("/api/v1/admin/connectors/"+agentId,
      {expectedRevision:current.revision,catalogProfile:"minimal"},undefined,"PATCH"));
    assert.equal((await h.get("/api/v1/admin/agents/"+agentId)).revision,current.revision);
    const visible=await readCatalog();
    assert.equal(visible.length,19);
    assert.deepEqual(visible,tools.result!.tools!);
    const modernList=await modern("tools/list");
    assert.equal(modernList.ttlMs,0);assert.equal(modernList.cacheScope,"private");
    assert.deepEqual(modernList.tools,visible);
    for(const tool of modernList.tools as Array<Record<string,unknown>>){
      assert.equal(typeof tool.title,"string");
      assert.deepEqual(tool.securitySchemes,[{type:"oauth2",scopes:["mcp"]}]);
      assert.deepEqual(tool._meta,{securitySchemes:[{type:"oauth2",scopes:["mcp"]}]});
    }
    // Public descriptors only: no OAuth tokens, account identifiers or fixture state.
    const full=tools.result!.tools!;
    const expected=JSON.parse(readFileSync(new URL("../fixtures/mcp-wire-v2.json",import.meta.url),"utf8"));
    assert.deepEqual(full,expected.tools,"Actual authenticated SDK wire must match the independent corrected fixture");
    assert.equal(new Set(full.map(t=>t.name)).size,19);
    assert.deepEqual(JSON.parse(olderList.raw).result?.tools,full);
    const fetchDescriptor=full.find(t=>t.name==='fetch_url');
    assert.ok(fetchDescriptor);
    const wire=JSON.parse(JSON.stringify(fetchDescriptor));
    const alternatives=wire.inputSchema.properties.requests.anyOf;
    assert.equal(alternatives.length,2);
    for(const [index,max] of [[0,8],[1,1]] as const){
      const array=alternatives[index];
      assert.equal(array.type,'array');
      assert.equal(array.minItems,1);
      assert.equal(array.maxItems,max);
      assert.ok(array.items && typeof array.items==='object' && !Array.isArray(array.items),
        'fetch_url requests.anyOf['+index+'].items must be a schema object');
      assert.equal(array.items.type,'object');
      assert.equal(array.items.properties.method.const,index===0?'GET':'POST');
      assert.equal(Object.hasOwn(array.items.properties,'body'),index===1);
      assert.equal(array.items.required.includes('body'),index===1);
    }
    assert.deepEqual(wire.inputSchema.required,['target','requests','operationKey']);
    assert.deepEqual(wire.annotations,{readOnlyHint:false,destructiveHint:true,openWorldHint:true});
    assert.deepEqual(wire.securitySchemes,[{type:"oauth2",scopes:["mcp"]}]);
    assert.deepEqual(wire._meta,{securitySchemes:[{type:"oauth2",scopes:["mcp"]}]});
    // Current contract rejects malformed modern envelopes and retired tool names.
    const invalidModern=async(methodHeader:string,includeMeta:boolean)=>{
      const r=await h.mf.dispatchFetch("https://capacity.test/mcp/"+agentId,{
        method:"POST",headers:{Authorization:"Bearer "+oauth.accessToken,"Content-Type":"application/json",
          Accept:"application/json, text/event-stream","MCP-Protocol-Version":"2026-07-28","Mcp-Method":methodHeader},
        body:JSON.stringify({jsonrpc:"2.0",id:82,method:"tools/list",params:includeMeta?{_meta:{
          "io.modelcontextprotocol/protocolVersion":"2026-07-28",
          "io.modelcontextprotocol/clientInfo":{name:"Malformed header fixture",version:"1"},
          "io.modelcontextprotocol/clientCapabilities":{},
        }}:{}}),
      });
      return {status:r.status,body:await r.json() as {error?:{code:number}}};
    };
    const mismatch=await invalidModern("tools/call",true);
    assert.equal(mismatch.status,400);assert.equal(mismatch.body.error?.code,-32020);
    assert.equal((await invalidModern("tools/list",false)).status,400);
    for(const [name,args] of [["list_skills",{}],["skill",{id:"perchance-platform"}],["read",{files:[{path:"main.pjs"}]}]] as const){
      const denied=await send({jsonrpc:"2.0",id:83,method:"tools/call",params:{name,arguments:args}});
      assert.equal(denied.status,200,denied.raw);
      const result=JSON.parse(denied.raw).result;
      assert.equal(result.isError,true,denied.raw);
      assert.equal(result.structuredContent.error.code,"INVALID_INPUT");
    }
    const modernStatus=await modern("tools/call",{name:"workspace_status",arguments:{}});
    assert.equal(modernStatus.isError,false);
    assert.ok(Array.isArray((modernStatus.structuredContent as {workspaces:unknown[]}).workspaces));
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

test("real SDK replay revokes issued OAuth tokens and records the exact reason",{timeout:30000},async()=>{
  const base="https://capacity.test";
  const h=await createCapacityHarness(0,{DEVELOPMENT_CONTRACT_V2_ENABLED:"true",DEVELOPMENT_CONTRACT_V2_EXECUTION_ENABLED:"true",BINARY_PAYLOADS_ENABLED:"true"},{entryPoint:"tests/fixtures/oauth-refresh-runtime.ts"});
  try{
    const connector=await h.request("/api/v1/admin/connectors",{expectedRevision:(await h.get("/api/v1/admin/state")).revision,label:"Replay fixture"});
    const resource=base+"/mcp/"+connector.id,redirect="https://client.test/callback";
    const reg=await h.mf.dispatchFetch(base+"/register",{method:"POST",headers:{"Content-Type":"application/json"},
      body:JSON.stringify({client_name:"Replay fixture",redirect_uris:[redirect],token_endpoint_auth_method:"none"})});
    assert.equal(reg.status,201);
    const client=await reg.json() as {client_id:string};
    const verifier="synthetic-pkce-".padEnd(64,"v");
    const challenge=Buffer.from(await crypto.subtle.digest("SHA-256",new TextEncoder().encode(verifier))).toString("base64url");
    const auth=await h.mf.dispatchFetch(base+"/authorize?"+new URLSearchParams({client_id:client.client_id,redirect_uri:redirect,
      response_type:"code",scope:"mcp offline_access",resource,state:"synthetic-state",code_challenge:challenge,code_challenge_method:"S256"}));
    assert.equal(auth.status,200);
    const html=await auth.text(),id=/name="id" value="([^"]+)"/.exec(html)?.[1],handle=/name="handle" value="([^"]+)"/.exec(html)?.[1];
    assert.ok(id&&handle);
    const pending=await h.get("/api/v1/admin/approvals");
    const approval=(pending.items as Record<string,unknown>[]).find(x=>x.id===id)!;
    await h.request("/api/v1/admin/approvals/"+id+"/decision",{expectedRevision:approval.revision,digest:approval.digest,decision:"approve"});
    const complete=()=>h.mf.dispatchFetch(base+"/authorize/complete",{method:"POST",redirect:"manual",
      headers:{"Content-Type":"application/x-www-form-urlencoded",Origin:base},body:new URLSearchParams({id,handle})});
    const callback=await complete();assert.equal(callback.status,302);
    const code=new URL(callback.headers.get("location")!).searchParams.get("code")!;
    const exchange=()=>h.mf.dispatchFetch(base+"/token",{method:"POST",headers:{"Content-Type":"application/x-www-form-urlencoded"},
      body:new URLSearchParams({grant_type:"authorization_code",client_id:client.client_id,redirect_uri:redirect,code,code_verifier:verifier,resource})});
    const issued=await exchange();assert.equal(issued.status,200);
    const tokens=await issued.json() as {access_token:string;refresh_token:string};
    const secondPage=await complete();assert.match(await secondPage.text(),/Authorization already submitted/);
    const list=()=>h.mf.dispatchFetch(resource,{method:"POST",headers:{Authorization:"Bearer "+tokens.access_token,
      "Content-Type":"application/json",Accept:"application/json, text/event-stream","MCP-Protocol-Version":"2025-11-25"},
      body:JSON.stringify({jsonrpc:"2.0",id:1,method:"tools/list"})});
    const listed=await list();assert.equal(listed.status,200);
    assert.equal((await listed.json() as {result:{tools:unknown[]}}).result.tools.length,19);
    const replay=await exchange();assert.equal(replay.status,400);
    assert.equal((await replay.json() as {error:string}).error,"invalid_grant");
    const revoked=await list();assert.equal(revoked.status,401);await revoked.text();
    await settleSyntheticOAuthTasks(h);
    const audit=await h.get("/api/v1/admin/diagnostics");
    const events=audit.events as {route:string;code:string;status:number}[];
    assert.ok(events.some(e=>e.route==="token"&&e.code==="OAUTH_CODE_REPLAYED"&&e.status===400),JSON.stringify(events));
    assert.ok(events.some(e=>e.route==="mcp_tools_list"&&e.code==="MCP_TOOLS_19"),JSON.stringify(events));
    const serialized=JSON.stringify(audit);
    for(const secret of [code,handle,verifier,tokens.access_token,tokens.refresh_token])assert.ok(!serialized.includes(secret));
  }finally{await h.close();}
});

test("pinned SDK exchange enforces exact 60-second Registry code deadline without rewriting OAuth KV",{timeout:30000},async()=>{
  const base="https://capacity.test",admin="/api/v1/admin";
  const h=await createCapacityHarness(0,{DEVELOPMENT_CONTRACT_V2_ENABLED:"true",DEVELOPMENT_CONTRACT_V2_EXECUTION_ENABLED:"true"},{entryPoint:"tests/fixtures/oauth-refresh-runtime.ts"});
  try {
    const connector=await h.request(admin+"/connectors",{expectedRevision:(await h.get(admin+"/state")).revision,label:"Code deadline"});
    const resource=base+"/mcp/"+connector.id,redirect="https://client.test/callback";
    const reg=await h.mf.dispatchFetch(base+"/register",{method:"POST",headers:{"Content-Type":"application/json"},
      body:JSON.stringify({client_name:"Deadline fixture",redirect_uris:[redirect],token_endpoint_auth_method:"none"})});
    assert.equal(reg.status,201);
    const client=await reg.json() as {client_id:string};
    const verifier="synthetic-pkce-".padEnd(64,"v");
    const challenge=Buffer.from(await crypto.subtle.digest("SHA-256",new TextEncoder().encode(verifier))).toString("base64url");
    const secrets:string[]=[verifier];
    const at=Date.now();
    const clock=(now:number|null)=>h.internal(h.registry,"/__fixture_clock",{now});
    const authorize=async()=>{
      const auth=await h.mf.dispatchFetch(base+"/authorize?"+new URLSearchParams({client_id:client.client_id,redirect_uri:redirect,
        response_type:"code",scope:"mcp offline_access",resource,state:"synthetic-state",code_challenge:challenge,code_challenge_method:"S256"}));
      assert.equal(auth.status,200);
      const html=await auth.text(),id=/name="id" value="([^"]+)"/.exec(html)?.[1],handle=/name="handle" value="([^"]+)"/.exec(html)?.[1];
      assert.ok(id&&handle);secrets.push(handle);
      const approval=((await h.get(admin+"/approvals")).items as Record<string,unknown>[]).find(x=>x.id===id)!;
      await h.request(admin+"/approvals/"+id+"/decision",{expectedRevision:approval.revision,digest:approval.digest,decision:"approve"});
      const callback=await h.mf.dispatchFetch(base+"/authorize/complete",{method:"POST",redirect:"manual",
        headers:{"Content-Type":"application/x-www-form-urlencoded",Origin:base},body:new URLSearchParams({id,handle})});
      assert.equal(callback.status,302);
      const code=new URL(callback.headers.get("location")!).searchParams.get("code")!;
      assert.ok(code);secrets.push(code);
      return ()=>h.mf.dispatchFetch(base+"/token",{method:"POST",headers:{"Content-Type":"application/x-www-form-urlencoded"},
        body:new URLSearchParams({grant_type:"authorization_code",client_id:client.client_id,redirect_uri:redirect,code,code_verifier:verifier,resource})});
    };
    await clock(at);
    const justValid=await authorize(),expired=await authorize();
    await clock(at+59_999);
    const success=await justValid();assert.equal(success.status,200);
    const tokens=await success.json() as {access_token:string;refresh_token:string};
    secrets.push(tokens.access_token,tokens.refresh_token);
    await clock(at+60_000);
    const failure=await expired();assert.equal(failure.status,400);
    assert.equal((await failure.json() as {error:string}).error,"invalid_grant");
    const repeat=await expired();assert.equal(repeat.status,400);await repeat.text();
    const listed=await h.mf.dispatchFetch(resource,{method:"POST",headers:{Authorization:"Bearer "+tokens.access_token,
      "Content-Type":"application/json",Accept:"application/json, text/event-stream","MCP-Protocol-Version":"2025-11-25"},
      body:JSON.stringify({jsonrpc:"2.0",id:1,method:"tools/list"})});
    assert.equal(listed.status,200);
    assert.equal((await listed.json() as {result:{tools:unknown[]}}).result.tools.length,19);
    await settleSyntheticOAuthTasks(h);
    const audit=await h.get(admin+"/diagnostics");
    assert.ok((audit.events as {route:string;code:string;status:number}[]).some(e=>e.route==="token"&&e.code==="OAUTH_CODE_EXPIRED"&&e.status===400));
    for(const secret of secrets)assert.ok(!JSON.stringify(audit).includes(secret));
    await clock(null);
  } finally {await h.close();}
});
