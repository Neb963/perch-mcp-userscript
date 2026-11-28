import { test } from "node:test";
import assert from "node:assert/strict";
import { MemoryStore } from "../../apps/userscript/src/storage.js";
import { installExtensionRecoveryReader,RECOVERY_CHANNEL } from "../../apps/extension/src/recovery-handler.js";
import type { ExtensionSender } from "../../apps/extension/src/state-broker.js";
import type { OperatorRuntime } from "../../apps/extension/src/activation-handler.js";

const installation="aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
const journalId="bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb";
const scopePrefix="perch:binding-v2:"+installation+":workspaceA:3:5:"+
  "b".repeat(64)+":epoch:7";
const sender:ExtensionSender={
  id:"perch-mcp@neb963.local",frameId:0,
  url:"moz-extension://special/manager.html",origin:"moz-extension://special",
};
function fixture(){
  const store=new MemoryStore();
  const listeners:Array<(message:unknown,sender:ExtensionSender)=>Promise<unknown>|undefined>=[];
  const runtime:OperatorRuntime={
    id:sender.id!,getURL:path=>"moz-extension://special/"+path,
    onMessage:{addListener:handler=>{listeners.push(handler);}},
  };
  installExtensionRecoveryReader(runtime,store);
  const send=async(message:unknown,by:ExtensionSender=sender)=>{
    for(const listener of listeners){
      const result=listener(message,by);
      if(result!==undefined)return result as Promise<Record<string,any>>;
    }
    throw new Error("NO_HANDLER");
  };
  return {store,send};
}
const requestId="cccccccc-cccc-cccc-cccc-cccccccccccc";
test("operator manager can list and inspect historical Holds without exposing raw source",async()=>{
  const h=fixture();
  await h.store.set("perch:installation-id",installation);
  await h.store.set(scopePrefix+":journal:"+journalId,{
    id:journalId,state:"UNKNOWN",paths:["main.pjs"],baseRevision:"base",
    secret:"DO_NOT_EXPOSE_SOURCE",createdAt:1,
  });
  await h.store.set(scopePrefix+":root:checkpoint:"+journalId,{opaque:"CHECKPOINT_BYTES"});
  const listed=await h.send({type:RECOVERY_CHANNEL,action:"list",requestId});
  assert.equal(listed.ok,true);
  assert.equal(listed.scopes.length,1);
  assert.equal(listed.scopes[0].workspaceId,"workspaceA");
  assert.equal(listed.scopes[0].epoch,7);
  const inspected=await h.send({type:RECOVERY_CHANNEL,action:"inspect",
    scopeId:listed.scopes[0].id,requestId});
  assert.equal(inspected.ok,true);
  assert.equal(inspected.readOnly,true);
  assert.equal(inspected.journals[0].state,"UNKNOWN");
  assert.equal(inspected.checkpoints,1);
  assert.doesNotMatch(JSON.stringify({listed,inspected}),/DO_NOT_EXPOSE_SOURCE|CHECKPOINT_BYTES/);
  assert.equal((await h.store.list()).length,3);
});
test("page, foreign extension or wrong manager frame cannot enumerate historical data",async()=>{
  const h=fixture();
  await h.store.set("perch:installation-id",installation);
  await h.store.set(scopePrefix+":journal:"+journalId,{
    id:journalId,state:"PARTIAL",paths:["index.html"],baseRevision:"base",
  });
  const input={type:RECOVERY_CHANNEL,action:"list",requestId};
  for(const alien of [
    {...sender,id:"other"},{...sender,frameId:2},
    {...sender,url:"https://perchance.org/generator"},
    {...sender,origin:"https://perchance.org"},
  ]){
    assert.equal((await h.send(input,alien)).code,"SENDER_DENIED");
  }
  for(const bad of [
    {...input,action:"delete"},
    {...input,action:"set",key:scopePrefix+":journal:"+journalId,value:null},
    {...input,scopeId:"foreign"},
    {...input,action:"inspect",scopeId:"unknown"},
  ])assert.equal((await h.send(bad)).ok,false);
  assert.ok(await h.store.get(scopePrefix+":journal:"+journalId));
});
