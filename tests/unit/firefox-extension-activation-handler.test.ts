import { test } from "node:test";
import assert from "node:assert/strict";
import { MemoryStore } from "../../apps/userscript/src/storage.js";
import { ExtensionActivation } from "../../apps/extension/src/activation.js";
import { installExtensionActivationHandler,
  MANAGER_CHANNEL,BOOT_CHANNEL,type OperatorRuntime } from "../../apps/extension/src/activation-handler.js";
import type { ExtensionSender } from "../../apps/extension/src/state-broker.js";

const manager:ExtensionSender={
  id:"perch-mcp@neb963.local",frameId:0,
  url:"moz-extension://unique/manager.html",origin:"moz-extension://unique",
};
const content:ExtensionSender={
  id:manager.id,frameId:0,documentId:"aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
  url:"https://perchance.org/sample",
  tab:{id:99,url:"https://perchance.org/sample"},origin:"https://perchance.org",
};
const uuid="deadbeef-beef-4444-8888-111111111111";
function setup(){
  let listener:((request:unknown,sender:ExtensionSender)=>Promise<unknown>|undefined)|undefined;
  const runtime:OperatorRuntime={
    id:manager.id!,getURL:path=>"moz-extension://unique/"+path,
    onMessage:{addListener:handler=>{listener=handler;}},
  };
  const activation=new ExtensionActivation(new MemoryStore());
  installExtensionActivationHandler(runtime,activation,async()=>true);
  return {activation,
    send:async(raw:unknown,sender:ExtensionSender=manager)=>{
      if(!listener)throw new Error("listener absent");
      return listener(raw,sender) as Promise<Record<string,any>>;
    }};
}
test("owner activation is unreachable from Perchance page and foreign addon",async()=>{
  const h=setup();
  const request={type:MANAGER_CHANNEL,action:"activate",
    requestId:uuid,expectedRevision:0,acknowledged:{
      legacyUserscriptStopped:true,existingEffectsReconciled:true,
      freshPairingAccepted:true,
    }};
  assert.equal((await h.send(request,content)).code,"SENDER_DENIED");
  assert.equal((await h.send(request,{...manager,id:"foreign"})).code,"SENDER_DENIED");
  assert.equal((await h.activation.status()).enabled,false);
  assert.equal((await h.send(request,manager)).ok,true);
  assert.equal((await h.activation.status()).enabled,true);
});
test("content bootstrap is read-only and cannot return installation ID",async()=>{
  const h=setup();
  const status=await h.send({type:BOOT_CHANNEL,requestId:uuid},content);
  assert.deepEqual(status,{ok:true,requestId:uuid,active:false,mode:"UNINITIALIZED"});
  assert.equal((await h.send({type:BOOT_CHANNEL,requestId:uuid,action:"activate"},content)).code,
    "SENDER_DENIED");
  assert.equal((await h.send({type:BOOT_CHANNEL,requestId:uuid},manager)).code,
    "SENDER_DENIED");
  assert.equal(JSON.stringify(status).includes("installationId"),false);
});
test("manager rejects malformed and unacknowledged transitions before ID creation",async()=>{
  const h=setup();
  for(const raw of [
    {type:MANAGER_CHANNEL,requestId:uuid,action:"activate",expectedRevision:0},
    {type:MANAGER_CHANNEL,requestId:uuid,action:"deactivate",expectedRevision:0,acknowledged:{}},
    {type:MANAGER_CHANNEL,requestId:"bad",action:"status"},
    {type:MANAGER_CHANNEL,requestId:uuid,action:"status",unexpected:1},
  ]){
    const response=await h.send(raw);
    assert.equal(response.ok,false);
  }
  assert.equal((await h.activation.status()).mode,"UNINITIALIZED");
});
