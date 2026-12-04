import {test} from "node:test";
import assert from "node:assert/strict";
import {createHmac} from "node:crypto";
import {MemoryStore} from "../../apps/extension/src/storage.js";
import {BackgroundStateClient,installExtensionStateBroker,
 type ExtensionRuntime,type ExtensionSender} from "../../apps/extension/src/state-broker.js";
import {SCOPE_CHANNEL} from "../../apps/extension/src/protocol.js";
import type {VerifiedStorageScope} from "../../apps/extension/src/storage-scope.js";

const installation="aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const sender:ExtensionSender={
 id:"perch-mcp@neb963.local",frameId:0,
 documentId:"dddddddd-dddd-dddd-dddd-dddddddddddd",
 url:"https://perchance.org/gen#edit",tab:{id:42,url:"https://perchance.org/gen#edit"},
 origin:"https://perchance.org",documentLifecycle:"active",
};
const base:VerifiedStorageScope={ pairingInstanceId:'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb',
 installationId:installation,workspaceId:"workspaceA",connectorId:"connectorA",
 assignmentGeneration:2,bindingGeneration:3,bindingRevision:4,epoch:7,
 nativeIdentityDigest:"b".repeat(64),permissions:["READ_SOURCE","WRITE_SOURCE"],
 expiresAt:Date.now()+60000,tabId:42,documentId:sender.documentId!,
};
const lease={
 workspaceId:"workspaceA",epoch:7,bindingRevision:4,
 tabInstanceId:"tabA",leaseCredential:"secret".repeat(8),
};
function create(approveSigning=false){
 const store=new MemoryStore();
 const listeners:Array<(m:unknown,s:ExtensionSender)=>Promise<unknown>|undefined>=[];
 let live:VerifiedStorageScope|null=null, advertised=base, bindingCount=0,
   backendRevoked=false;
 const prefix=(scope:VerifiedStorageScope)=>[
   "perch","binding-v2",scope.installationId,scope.workspaceId,
   scope.assignmentGeneration,scope.bindingGeneration,
   scope.nativeIdentityDigest,"epoch",scope.epoch,
 ].join(":");
 const runtime:ExtensionRuntime={
  id:sender.id!,onMessage:{addListener:f=>{listeners.push(f);}},
  sendMessage:async m=>{
   const req=m as {type:string;requestId:string;action?:string};
   if(req.type===SCOPE_CHANNEL){
     if(req.action==="unbind"){live=null;return {ok:true,requestId:req.requestId};}
     if(backendRevoked)return {ok:false,requestId:req.requestId,code:"REVOKED"};
     bindingCount++;live=advertised;
     return {ok:true,requestId:req.requestId,epochPrefix:prefix(advertised),
       epoch:advertised.epoch,leaseToken:crypto.randomUUID()};
   }
   for(const f of listeners){
     const result=f(m,sender);
     if(result!==undefined)return result;
   }
   throw Error("No handler");
  },
 };
 installExtensionStateBroker(runtime,store,async s=>s.documentId===base.documentId&&s.tab?.id===base.tabId,async()=>live,
   async()=>approveSigning?"perch:manager-transition:"+"a".repeat(64)+":":null);
 return {store,client:new BackgroundStateClient(runtime),request:runtime.sendMessage,
   from:(message:unknown,source:ExtensionSender)=>listeners[0]?.(message,source),scope:(next:VerifiedStorageScope)=>{
     advertised=next;live=next;backendRevoked=false;
   },revoke:()=>{live=null;backendRevoked=true;},binds:()=>bindingCount};
}
test("shared local lifecycle, artifacts and manager drafts remain writable; retired operation journals stay sealed",async()=>{
 const h=create();
 await h.store.set("perch:installation-id",installation);
 await assert.rejects(()=>h.client.set("perch:lifecycle:uuid",{state:"UNKNOWN"}),
   /Bind the exact/);
 await h.client.bindLease(lease);
 const records=[
  ["perch:lifecycle:uuid",{state:"UNKNOWN"}],
  ["perch:artifact:uuid",{workspaceId:"workspaceA"}],
  ["perch:artifacts:manifest:uuid",{generation:"gen"}],
  ["perch:manager-draft:v2:doc:abc",{value:"unpublished"}],
  ["perch:workspace:workspaceA:journal:op",{state:"UNKNOWN"}],
 ] as const;
 for(const [key,value] of records) {
   await h.client.set(key,value);
   assert.deepEqual(await h.client.get(key),value);
 }
 const legacyOperation="perch:operation:workspaceA:op";
 const sealedOperation="perch:binding-v2:"+installation+":workspaceA:2:3:"+base.nativeIdentityDigest+":epoch:7:compat:operation:workspaceA:op";
 await h.store.set(sealedOperation,{state:"INTENT"});
 await assert.rejects(()=>h.client.get(legacyOperation),{code:"SCOPE_DENIED"});
 await assert.rejects(()=>h.client.set(legacyOperation,{state:"SUCCEEDED"}),{code:"SCOPE_DENIED"});
 await assert.rejects(()=>h.client.delete(legacyOperation),{code:"SCOPE_DENIED"});
 const listed=await h.client.list();
 assert.ok(!listed.includes(legacyOperation)&&!listed.includes(sealedOperation));
 assert.deepEqual(await h.store.get(sealedOperation),{state:"INTENT"});
 for(const [key] of records)assert.ok(listed.includes(key),"missing "+key);
 // Management transition receipts are a distinct pairing-authorized
 // control plane. A Binding alone must not authorize arbitrary receipt keys.
 await assert.rejects(()=>h.client.set("perch:manager-transition:hash:uuid",
   {status:"PENDING"}),/SCOPE_DENIED|denied/i);
 const physical=await h.store.list();
 assert.ok(physical.every(k=>k==="perch:installation-id"||k.startsWith(
   "perch:binding-v2:"+installation+":workspaceA:2:3:")));
 assert.ok(!physical.includes("perch:lifecycle:uuid"));
 await h.client.delete("perch:manager-draft:v2:doc:abc");
 assert.equal(await h.client.get("perch:manager-draft:v2:doc:abc"),undefined);
});
test("signing key is per-Binding, never raw global or enumerated; lifecycle Hold survives Epoch rotation",async()=>{
 const h=create(true);
 await h.store.set("perch:installation-id",installation);
 const prefix="perch:binding-v2:"+installation+":workspaceA:2:3:"+base.nativeIdentityDigest;
 const signing="perch:backup-signing-key:"+installation;
 const physical=prefix+":epoch:1:compat:backup-signing-key:"+installation;
 const historic=Buffer.alloc(32,49);
 await h.store.set(physical,historic.toString("base64"));
 await h.client.bindLease(lease);
 for(const generic of [signing,physical]){
   await assert.rejects(()=>h.client.get(generic),{code:"SCOPE_DENIED"});
   await assert.rejects(()=>h.client.set(generic,"replacement"),{code:"SCOPE_DENIED"});
   await assert.rejects(()=>h.client.delete(generic),{code:"SCOPE_DENIED"});
 }
 assert.ok(!(await h.client.list()).includes(signing));
 assert.equal(await h.store.get(signing),undefined);
 const checksum="a".repeat(64);
 const request={type:"PERCH_EXTENSION_STORE_V1",requestId:crypto.randomUUID(),op:"backup_proof",
   key:prefix+":epoch:7",value:{digest:checksum}};
 assert.equal((await h.from(request,{...sender,frameId:1}) as {code?:string}|undefined)?.code,"SENDER_DENIED");
 assert.notEqual((await h.from(request,{...sender,documentId:"former-document"}) as {ok?:boolean}|undefined)?.ok,true);
 assert.notEqual((await h.from(request,{...sender,tab:{id:99,url:sender.url}}) as {ok?:boolean}|undefined)?.ok,true);
 const foreign=await h.request({...request,key:request.key.replace(":workspaceA:",":workspaceB:")});
 assert.equal((foreign as {ok:boolean}).ok,false);
 const signed=await h.client.backupProof(prefix,7,checksum);
 assert.equal(signed.signature,createHmac("sha256",historic).update(checksum).digest("base64"));
 assert.equal(JSON.stringify(signed).includes(historic.toString("base64")),false);
 await h.client.set("perch:lifecycle:stable",{state:"UNKNOWN"});
 h.scope({...base,epoch:8});
 await h.client.bindLease({...lease,epoch:8});
 assert.deepEqual(await h.client.backupProof(prefix,8,checksum,signed.signature),{valid:true});
 assert.deepEqual(await h.client.backupProof(prefix,8,"b".repeat(64),signed.signature),{valid:false});
 assert.equal(await h.store.get(physical),historic.toString("base64"));
 assert.deepEqual(await h.client.get("perch:lifecycle:stable"),{state:"UNKNOWN"});
 assert.ok((await h.client.list()).includes("perch:lifecycle:stable"));
});
test("after revoke old global bytes are preserved, not re-exposed or adopted by a new Workspace",async()=>{
 const h=create();
 await h.store.set("perch:installation-id",installation);
 await h.client.bindLease(lease);
 await h.client.set("perch:artifact:uuid","private");
 h.revoke();
 await assert.rejects(()=>h.client.get("perch:artifact:uuid"));
 h.scope({...base,workspaceId:"workspaceB",connectorId:"connectorB",
   assignmentGeneration:3});
 await h.client.bindLease({...lease,workspaceId:"workspaceB"});
 assert.equal(await h.client.get("perch:artifact:uuid"),undefined);
 assert.ok(!(await h.client.list()).includes("perch:artifact:uuid"));
 assert.ok((await h.store.list()).some(k=>k.includes(":workspaceA:")));
});
