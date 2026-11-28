import { test } from "node:test";
import assert from "node:assert/strict";
import { BackgroundStateClient,authorizeStorageSender,installExtensionStateBroker,
  parseStateRequest,type ExtensionRuntime,type ExtensionSender } from "../../apps/extension/src/state-broker.js";
import { MemoryStore } from "../../apps/userscript/src/storage.js";

const sender: ExtensionSender={
  id:"perch-mcp@neb963.local",frameId:0,documentId:"c5ca881c-abcd-1234-abcd-c49b6290e340",
  url:"https://perchance.org/test-generator#edit",
  tab:{id:11,url:"https://perchance.org/test-generator#edit"},documentLifecycle:"active",
  origin:"https://perchance.org",
};
test("storage broker sender authorizes only current top frame/document and exact origin",()=>{
  assert.equal(authorizeStorageSender(sender,"perch-mcp@neb963.local"),true);
  for (const change of [
    {id:"foreign"},{frameId:2},{documentId:undefined},
    {documentLifecycle:"prerender"},{tab:{id:11,url:"https://evil.test/"}},
    {url:"https://perchance.org/login"},
    {url:"https://perchance.org/test-generator",tab:{id:11,url:"https://perchance.org/other"}},
    {tab:{id:-1,url:"https://perchance.org/test-generator"}},{origin:"https://evil.test"},
  ]) {
    assert.equal(authorizeStorageSender({...sender,...change},"perch-mcp@neb963.local"),false,JSON.stringify(change));
  }
});
test("storage request rejects hidden arguments, unauthorized keys and oversized values",()=>{
  const normal={type:"PERCH_EXTENSION_STORE_V1",requestId:"c5ca881c-abcd-1234-abcd-c49b6290e340",
    op:"set",key:"perch:key",value:{x:1}};
  assert.equal(parseStateRequest(normal).op,"set");
  for (const bad of [
    {...normal,eval:"alert(1)"},{...normal,key:"foreign"},
    {...normal,key:""},{...normal,op:"run"},{...normal,requestId:"no"},
    {...normal,op:"get"},{...normal,op:"list"},{...normal,value:"x".repeat(400_000)},
  ]) assert.throws(()=>parseStateRequest(bad));
});
test("background store client round-trips with exact-scoped message and no page RPC",async()=>{
  let handler: ((message:unknown,sender:ExtensionSender)=>Promise<unknown>|undefined)|undefined;
  const runtime: ExtensionRuntime={
    id:sender.id!, onMessage:{addListener:f=>{handler=f;}},
    sendMessage:async message=>{
      if (!handler) throw new Error("handler missing");
      return handler(message,sender);
    },
  };
  installExtensionStateBroker(runtime,new MemoryStore(),
    async (_sender,request)=>request.key===undefined || request.key==="perch:secret");
  const client=new BackgroundStateClient(runtime);
  assert.equal(await client.get<string>("perch:secret"),undefined);
  await client.set("perch:secret","opaque");
  assert.equal(await client.get<string>("perch:secret"),"opaque");
  assert.deepEqual(await client.list(),["perch:secret"]);
  await client.delete("perch:secret");
  assert.equal(await client.get("perch:secret"),undefined);
});
test("background rejects foreign frame and client rejects replayed nonce",async()=>{
  let handler: ((message:unknown,sender:ExtensionSender)=>Promise<unknown>|undefined)|undefined;
  const runtime: ExtensionRuntime={
    id:sender.id!,onMessage:{addListener:f=>{handler=f;}},
    sendMessage:async message=>handler?.(message,{...sender,frameId:1}),
  };
  installExtensionStateBroker(runtime,new MemoryStore(),
    async (_sender,request)=>request.key===undefined || request.key==="perch:secret");
  await assert.rejects(()=>new BackgroundStateClient(runtime).get("perch:secret"),
    (err:unknown)=>!!err && typeof err==="object" && "code" in err && err.code==="SENDER_DENIED");
  const replay: ExtensionRuntime={...runtime,sendMessage:async()=>({
    ok:true,requestId:"00000000-0000-0000-0000-000000000000",found:false,
  })};
  await assert.rejects(()=>new BackgroundStateClient(replay).get("perch:secret"),
    (err:unknown)=>!!err && typeof err==="object" && "code" in err &&
      err.code==="STORAGE_EFFECT_UNKNOWN");
});

test("storage broker enforces independent app-level grant on trusted extension sender",async()=>{
  let handler: ((message:unknown,sender:ExtensionSender)=>Promise<unknown>|undefined)|undefined;
  const runtime: ExtensionRuntime={
    id:sender.id!,onMessage:{addListener:f=>{handler=f;}},
    sendMessage:async message=>handler?.(message,sender),
  };
  installExtensionStateBroker(runtime,new MemoryStore(),async(_sender,request)=>
    request.op==="get" && request.key==="perch:bound");
  await assert.rejects(()=>new BackgroundStateClient(runtime).set("perch:bound","not permitted"),
    (error:unknown)=>!!error && typeof error==="object" && "code" in error &&
      error.code==="SCOPE_DENIED");
  await assert.rejects(()=>new BackgroundStateClient(runtime).get("perch:other"),
    (error:unknown)=>!!error && typeof error==="object" && "code" in error &&
      error.code==="SCOPE_DENIED");
  assert.equal(await new BackgroundStateClient(runtime).get("perch:bound"),undefined);
});
