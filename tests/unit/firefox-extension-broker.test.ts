import { test } from "node:test";
import assert from "node:assert/strict";
import { BackgroundStateClient,authorizeStorageSender,installExtensionStateBroker,
  parseStateRequest,type ExtensionRuntime,type ExtensionSender } from "../../apps/extension/src/state-broker.js";
import { MemoryStore } from "../../apps/extension/src/storage.js";
import type { VerifiedStorageScope } from "../../apps/extension/src/storage-scope.js";
const currentScope:VerifiedStorageScope={ pairingInstanceId:'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
  installationId:"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  workspaceId:"workspace",connectorId:"connector",assignmentGeneration:1,
  bindingGeneration:1,bindingRevision:1,epoch:1,nativeIdentityDigest:"a".repeat(64),
  permissions:["READ_SOURCE","WRITE_SOURCE"],expiresAt:Date.now()+60_000,
  tabId:11,documentId:"c5ca881c-abcd-1234-abcd-c49b6290e340",
};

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
    {tab:{id:11,url:"https://perchance.org/test-generator#other"}},
    {tab:{id:11,url:"https://perchance.org/test-generator?changed=1#edit"}},
    {tab:{id:-1,url:"https://perchance.org/test-generator"}},{origin:"https://evil.test"},
  ]) {
    assert.equal(authorizeStorageSender({...sender,...change},"perch-mcp@neb963.local"),false,JSON.stringify(change));
  }
});
test("storage request rejects hidden arguments, unauthorized keys and oversized values",()=>{
  const normal={type:"PERCH_EXTENSION_STORE_V1",requestId:"c5ca881c-abcd-4234-abcd-c49b6290e340",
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
    async (_sender,request)=>request.key===undefined || request.key==="perch:fetch-approved-hosts",
    async()=>null);
  const client=new BackgroundStateClient(runtime);
  assert.equal(await client.get<string>("perch:fetch-approved-hosts"),undefined);
  await client.set("perch:fetch-approved-hosts","opaque");
  assert.equal(await client.get<string>("perch:fetch-approved-hosts"),"opaque");
  assert.deepEqual(await client.list(),["perch:fetch-approved-hosts"]);
  await client.delete("perch:fetch-approved-hosts");
  assert.equal(await client.get("perch:fetch-approved-hosts"),undefined);
});

test('REM-R01 scoped requests share one exact background rebind and an obsolete bind cannot overwrite its successor',async()=>{
  const prefix=(epoch:number)=>`perch:binding-v2:${currentScope.installationId}:workspace:1:1:${currentScope.nativeIdentityDigest}:epoch:${epoch}`;
  const original={workspaceId:'workspace',epoch:1,tabInstanceId:'tab',bindingRevision:1,leaseCredential:'original'};
  for(const count of [2,16,20])for(const replace of [false,true]){
    const calls:{epoch:number;requestId:string}[]=[];
    const retired:string[]=[];
    const tokens=new Map<number,string>();
    let queries=0;
    let liveEpoch=1;
    let recovering=false;
    let release!:()=>void;
    let began!:()=>void;
    const blocked=new Promise<void>(resolve=>{release=resolve;});
    const started=new Promise<void>(resolve=>{began=resolve;});
    const runtime:ExtensionRuntime={id:sender.id!,onMessage:{addListener:()=>undefined},sendMessage:async raw=>{
      const {action,requestId,lease,key,leaseToken}=raw as {action?:string;requestId:string;lease?:{epoch:number};key?:string;leaseToken?:string};
      if(action==='unbind'){retired.push(leaseToken!);return {ok:true,requestId};}
      if(action==='bind'){
        const epoch=lease!.epoch;
        calls.push({epoch,requestId});
        if(recovering&&epoch===1){began();await blocked;}
        const token=crypto.randomUUID();
        tokens.set(epoch,token);
        return {ok:true,requestId,epoch,epochPrefix:prefix(epoch),leaseToken:token};
      }
      queries++;
      if(recovering&&liveEpoch===1)return {ok:false,requestId,code:'SCOPE_UNBOUND'};
      assert.equal(key,prefix(liveEpoch)+':root:local');
      return {ok:true,requestId,found:true,value:liveEpoch};
    }};
    const client=new BackgroundStateClient(runtime);
    await client.bindLease(original);
    recovering=true;
    const requests=Promise.allSettled(Array.from({length:count},()=>client.get(prefix(1)+':root:local')));
    await started;
    await new Promise<void>(resolve=>setImmediate(resolve));
    assert.deepEqual(calls.map(call=>call.epoch),[1,1]);
    if(replace){
      liveEpoch=2;
      await client.bindLease({...original,epoch:2,leaseCredential:'replacement'});
    }
    release();
    recovering=false;
    const results=await requests;
    if(replace){
      assert.equal(queries,count,'obsolete requests must not send another broker message');
      for(const result of results){
        assert.equal(result.status,'rejected');
        if(result.status==='rejected')assert.equal(result.reason.code,'STALE_EPOCH');
      }
      assert.deepEqual(calls.map(call=>call.epoch),[1,1,2]);
      assert.equal(await client.get(prefix(2)+':root:local'),2);
      assert.deepEqual(retired,[tokens.get(1)]);
      assert.notEqual(retired[0],tokens.get(2));
    }else{
      assert.deepEqual(calls.map(call=>call.epoch),[1,1]);
      assert.equal(queries,2*count);
      assert.deepEqual(results,Array.from({length:count},()=>({status:'fulfilled',value:1})));
      assert.deepEqual(retired,[]);
    }
    assert.equal(new Set(calls.map(call=>call.requestId)).size,calls.length);
  }
});

test('REM-R01 successful broker responses suspended before replacement cannot publish old reads or confirm writes',async()=>{
  const prefix=(epoch:number)=>`perch:binding-v2:${currentScope.installationId}:workspace:1:1:${currentScope.nativeIdentityDigest}:epoch:${epoch}`;
  const replies: Array<()=>void>=[];
  const observed:string[]=[];
  const runtime:ExtensionRuntime={id:sender.id!,onMessage:{addListener:()=>undefined},sendMessage:async raw=>{
    const {action,op,requestId,lease,key}=raw as {action?:string;op?:string;requestId:string;lease?:{epoch:number};key?:string};
    if(action==='bind')return {ok:true,requestId,epoch:lease!.epoch,epochPrefix:prefix(lease!.epoch),leaseToken:crypto.randomUUID()};
    observed.push(String(key));
    if(key?.startsWith(prefix(1)))return new Promise(resolve=>replies.push(()=>resolve({ok:true,requestId,
      ...(op==='get'?{found:true,value:'old value'}:{})})));
    return {ok:true,requestId,found:true,value:'successor value'};
  }};
  const client=new BackgroundStateClient(runtime),lease={workspaceId:'workspace',epoch:1,tabInstanceId:'tab',bindingRevision:1,leaseCredential:'original'};
  await client.bindLease(lease);
  const original=prefix(1)+':root:local';
  const read=assert.rejects(client.get(original),{code:'STALE_EPOCH'});
  const write=assert.rejects(client.set(original,{new:'attempt'}),{code:'STORAGE_EFFECT_UNKNOWN'});
  assert.equal(replies.length,2);
  await client.bindLease({...lease,epoch:2,leaseCredential:'replacement'});
  for(const respond of replies)respond();
  await Promise.all([read,write]);
  const successor=prefix(2)+':root:local';
  assert.equal(await client.get(successor),'successor value');
  assert.deepEqual(observed,[original,original,successor]);
});

test("background rejects foreign frame and client rejects replayed nonce",async()=>{
  let handler: ((message:unknown,sender:ExtensionSender)=>Promise<unknown>|undefined)|undefined;
  const runtime: ExtensionRuntime={
    id:sender.id!,onMessage:{addListener:f=>{handler=f;}},
    sendMessage:async message=>handler?.(message,{...sender,frameId:1}),
  };
  installExtensionStateBroker(runtime,new MemoryStore(),
    async (_sender,request)=>request.key===undefined || request.key==="perch:fetch-approved-hosts",
    async()=>null);
  await assert.rejects(()=>new BackgroundStateClient(runtime).get("perch:fetch-approved-hosts"),
    (err:unknown)=>!!err && typeof err==="object" && "code" in err && err.code==="SENDER_DENIED");
  const replay: ExtensionRuntime={...runtime,sendMessage:async()=>({
    ok:true,requestId:"00000000-0000-0000-0000-000000000000",found:false,
  })};
  await assert.rejects(()=>new BackgroundStateClient(replay).get("perch:fetch-approved-hosts"),
    (err:unknown)=>!!err && typeof err==="object" && "code" in err &&
      err.code==="STORAGE_EFFECT_UNKNOWN");
});

test("storage broker enforces independent app-level grant on trusted extension sender",async()=>{
  let handler: ((message:unknown,sender:ExtensionSender)=>Promise<unknown>|undefined)|undefined;
  const runtime: ExtensionRuntime={
    id:sender.id!,onMessage:{addListener:f=>{handler=f;}},
    sendMessage:async message=>handler?.(message,sender),
  };
  const store=new MemoryStore();
  await store.set("perch:installation-id",currentScope.installationId);
  installExtensionStateBroker(runtime,store,async(_sender,request)=>
    request.op==="get" && request.key==="perch:autoconnect-stop:workspace",
    async()=>currentScope);
  await assert.rejects(()=>new BackgroundStateClient(runtime).set("perch:autoconnect-stop:workspace","not permitted"),
    (error:unknown)=>!!error && typeof error==="object" && "code" in error &&
      error.code==="SCOPE_DENIED");
  await assert.rejects(()=>new BackgroundStateClient(runtime).get("perch:autoconnect-stop:foreign"),
    (error:unknown)=>!!error && typeof error==="object" && "code" in error &&
      error.code==="SCOPE_DENIED");
  await assert.rejects(()=>new BackgroundStateClient(runtime).get('perch:autoconnect-stop:workspace'),/denied/i);
});

test("background storage broker hides foreign extension-install binding and backup state",async()=>{
  const own="aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const foreign="bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  const ownBinding="perch:binding-v2:"+own+":workspace:1:1:"+("a".repeat(64))+":epoch:1:root:local";
  const foreignBinding="perch:binding-v2:"+foreign+":workspace:1:1:"+("b".repeat(64))+":epoch:1:root:local";
  const ownBackup="perch:backup-signing-key:"+own;
  const foreignBackup="perch:backup-signing-key:"+foreign;
  const store=new MemoryStore();
  await store.set("perch:installation-id",own);
  for(const key of [ownBinding,foreignBinding,ownBackup,foreignBackup])
    await store.set(key,"private-content");
  let handler:((message:unknown,sender:ExtensionSender)=>Promise<unknown>|undefined)|undefined;
  const runtime:ExtensionRuntime={
    id:sender.id!,onMessage:{addListener:f=>{handler=f;}},
    sendMessage:async message=>handler?.(message,sender),
  };
  installExtensionStateBroker(runtime,store,async()=>true,async()=>currentScope);
  const client=new BackgroundStateClient(runtime);
  assert.equal(await client.get(ownBinding),"private-content");
  await assert.rejects(()=>client.get(ownBackup),
    (error:unknown)=>!!error&&typeof error==="object"&&"code" in error&&
      error.code==="SCOPE_UNBOUND");
  const keys=await client.list();
  assert.ok(keys.includes(ownBinding));
  assert.ok(!keys.includes(ownBackup));
  assert.ok(!keys.includes(foreignBinding));
  assert.ok(!keys.includes(foreignBackup));
  assert.ok(!keys.includes("perch:installation-id"));
  for(const key of [foreignBinding,foreignBackup]){
    const deniedCode=key.startsWith("perch:backup-signing-key:")?
      "SCOPE_UNBOUND":"SCOPE_DENIED";
    await assert.rejects(()=>client.get(key),
      (err:unknown)=>!!err&&typeof err==="object"&&"code" in err&&err.code===deniedCode);
    await assert.rejects(()=>client.set(key,"forged"),
      (err:unknown)=>!!err&&typeof err==="object"&&"code" in err&&err.code===deniedCode);
    await assert.rejects(()=>client.delete(key),
      (err:unknown)=>!!err&&typeof err==="object"&&"code" in err&&err.code===deniedCode);
    assert.equal(await store.get(key),"private-content","foreign state is preserved for owner reconciliation");
  }
});

test("missing or corrupt extension installation identity never exposes historical keys",async()=>{
  const store=new MemoryStore();
  const scoped="perch:binding-v2:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa:workspace";
  await store.set(scoped,{old:true});
  let handler:((message:unknown,sender:ExtensionSender)=>Promise<unknown>|undefined)|undefined;
  const runtime:ExtensionRuntime={
    id:sender.id!,onMessage:{addListener:f=>{handler=f;}},
    sendMessage:async message=>handler?.(message,sender),
  };
  installExtensionStateBroker(runtime,store,async()=>true,async()=>null);
  const client=new BackgroundStateClient(runtime);
  assert.ok(!(await client.list()).includes(scoped));
  await assert.rejects(()=>client.get(scoped),
    (err:unknown)=>!!err&&typeof err==="object"&&"code" in err&&err.code==="SCOPE_UNBOUND");
  await store.set("perch:installation-id","corrupt");
  await assert.rejects(()=>client.list(),
    (err:unknown)=>!!err&&typeof err==="object"&&"code" in err&&err.code==="STORAGE_CORRUPT");
  assert.deepEqual(await store.get(scoped),{old:true});
});

test("pre-Binding operator receipts use the approved pairing namespace, never arbitrary scoped storage",async()=>{
  const store=new MemoryStore();
  await store.set("perch:installation-id",currentScope.installationId);
  const hash='c'.repeat(64),prefix='perch:manager-transition:'+hash+':';
  const key=prefix+"a4567890-1111-4111-8111-111111111111";
  const foreign="perch:manager-transition:"+("d".repeat(64))+":a4567890-1111-4111-8111-111111111111";
  let approved=true,activeSender={...sender};
  let handler:((message:unknown,sender:ExtensionSender)=>Promise<unknown>|undefined)|undefined;
  const runtime:ExtensionRuntime={
    id:sender.id!,onMessage:{addListener:f=>{handler=f;}},
    sendMessage:async message=>handler?.(message,activeSender),
  };
  installExtensionStateBroker(runtime,store,
    async(current)=>current.documentId===sender.documentId,
    async()=>null,async()=>approved?prefix:null);
  const client=new BackgroundStateClient(runtime);
  const receipt={workspaceId:'w1',action:'assign',key:key.slice(prefix.length)};
  const list=()=>client.operatorTransition(hash,{action:'list'});
  assert.deepEqual(await list(),[]);
  await client.operatorTransition(hash,{action:'retain',receipt});
  assert.deepEqual(await list(),[receipt]);
  assert.ok(!(await client.list()).includes(key));
  for(const op of [
    ()=>client.get(key),()=>client.set(key,receipt),()=>client.delete(key),
    ()=>client.get(foreign),()=>client.set(foreign,"foreign"),
    ()=>client.delete(foreign),
    ()=>client.set("perch:manager-transition:"+("c".repeat(64))+":evil","forged"),
    ()=>client.get("perch:operation:w1:journal"),
  ])await assert.rejects(op,(e:unknown)=>!!e&&typeof e==="object"&&"code" in e);
  await assert.rejects(()=>client.operatorTransition('d'.repeat(64),{action:'list'}),/denied/i);
  await assert.rejects(()=>client.operatorTransition(hash,{action:'retain',receipt:{...receipt,workspaceId:'w2'}}),/denied|unconfirmed/i);
  assert.equal(await store.get(foreign),undefined);
  activeSender={...sender,documentId:"different-document"};
  await assert.rejects(list,
    (e:unknown)=>!!e&&typeof e==="object"&&"code" in e&&e.code==="SCOPE_DENIED");
  activeSender={...sender};approved=false;
  assert.ok(!(await client.list()).includes(key));
  await assert.rejects(list,
    (e:unknown)=>!!e&&typeof e==="object"&&"code" in e&&e.code==="PAIRING_APPROVAL_REQUIRED");
  await assert.rejects(()=>client.operatorTransition(hash,{action:'retire',id:receipt.key}),
    (e:unknown)=>!!e&&typeof e==="object"&&"code" in e&&e.code==="PAIRING_APPROVAL_REQUIRED");
  assert.ok(await store.get(key),"revoking authority must not erase held receipts");
  // A new background event page retains only the independently revalidated
  // approved pairing, never a cached content-script lease.
  approved=true;
  assert.deepEqual(await new BackgroundStateClient(runtime).operatorTransition(hash,{action:'list'}),[receipt]);
  await client.operatorTransition(hash,{action:'retire',id:receipt.key});
  assert.deepEqual(await list(),[]);
  await store.set(key,{stale:'legacy original'});
  await assert.rejects(list,/denied|unconfirmed/i);
  await assert.rejects(()=>client.operatorTransition(hash,{action:'retire',id:receipt.key}),/denied|unconfirmed/i);
  assert.deepEqual(await store.get(key),{stale:'legacy original'});
});

test("pre-lease stop metadata is pairing-owned, non-enumerable, and survives restart/legacy migration",async()=>{
  const store=new MemoryStore();await store.set("perch:installation-id",currentScope.installationId);
  const hash="c".repeat(64),prefix="perch:manager-transition:"+hash+":";
  const key="perch:operator-stop:"+hash+":workspace";
  const legacy='perch:autoconnect-stop:workspace';
  let approved=true;
  let activeSender=sender;
  let handler:((m:unknown,s:ExtensionSender)=>Promise<unknown>|undefined)|undefined;
  const runtime:ExtensionRuntime={id:sender.id!,onMessage:{addListener:f=>{handler=f;}},
    sendMessage:async m=>handler?.(m,activeSender)};
  installExtensionStateBroker(runtime,store,async given=>given.tab?.id===sender.tab?.id&&given.documentId===sender.documentId,
    async()=>null,async()=>approved?prefix:null);
  const client=new BackgroundStateClient(runtime);
  await store.set(legacy,true);
  assert.equal(await client.operatorStop(hash,'workspace','read'),true);
  for(const raw of [key,legacy]){
    await assert.rejects(()=>client.get(raw),/denied/i);
    await assert.rejects(()=>client.set(raw,true),/denied/i);
    await assert.rejects(()=>client.delete(raw),/denied/i);
    assert.ok(!(await client.list()).includes(raw));
  }
  await client.operatorStop(hash,'workspace','clear');
  assert.equal(await client.operatorStop(hash,'workspace','read'),false);
  await client.operatorStop(hash,'workspace','stop');
  assert.equal(await new BackgroundStateClient(runtime).operatorStop(hash,'workspace','read'),true);
  await assert.rejects(()=>client.operatorStop('d'.repeat(64),'workspace','read'),/denied/i);
  for(const invalid of [{...sender,id:'page-world'}, {...sender,url:'moz-extension://extension/manager.html'},
    {...sender,documentId:'retired-document'}, {...sender,tab:{...sender.tab,id:663}}]){
    activeSender=invalid;
    await assert.rejects(()=>client.operatorStop(hash,'workspace','read'),/denied/i);
  }
  activeSender=sender;
  approved=false;await assert.rejects(()=>client.operatorStop(hash,'workspace','read'),/Approve the current gateway/);
  assert.equal(await store.get(key),true);
});
test("pairing credentials and transport metadata deny generic access even before a lease",async()=>{
  const store=new MemoryStore();let handler:((m:unknown,s:ExtensionSender)=>Promise<unknown>|undefined)|undefined;
  const runtime:ExtensionRuntime={id:sender.id!,onMessage:{addListener:f=>{handler=f;}},
    sendMessage:async m=>handler?.(m,sender)};
  installExtensionStateBroker(runtime,store,async()=>true,async()=>{throw Error("revoked old lease");},
    async()=>{throw Error("obsolete pairing");});
  const client=new BackgroundStateClient(runtime);
  for(const key of ['perch:pairing','perch:suggested-origin','perch:transport-failures-v1']){
    await store.set(key,'preserved fixture');
    await assert.rejects(()=>client.set(key,'replacement'),/denied/i);
    await assert.rejects(()=>client.get(key),/denied/i);
    await assert.rejects(()=>client.delete(key),/denied/i);
    assert.equal(await store.get(key),'preserved fixture');
  }
  await assert.rejects(()=>client.get("perch:binding-v2:"+currentScope.installationId+":workspace:1:1:"+"a".repeat(64)+":epoch:1:root:local"));
});

// Exercise the privileged broker directly: the content-side alias mapper is
// not a security boundary and must not be needed to hide ambiguous old keys.
test("raw broker requests cannot read, mutate or enumerate Workspace-only legacy bytes",async()=>{
  const store=new MemoryStore();
  await store.set("perch:installation-id",currentScope.installationId);
  const legacy=["perch:workspace:workspace:journal","perch:operation:workspace:op"];
  for(const key of legacy)await store.set(key,{private:"original"});
  let handler:((m:unknown,s:ExtensionSender)=>Promise<unknown>|undefined)|undefined;
  const runtime:ExtensionRuntime={id:sender.id!,onMessage:{addListener:f=>{handler=f;}},
    sendMessage:async m=>handler?.(m,sender)};
  let scope=currentScope;
  installExtensionStateBroker(runtime,store,async()=>true,async()=>scope);
  for(const next of [currentScope,{...currentScope,connectorId:"replacement",assignmentGeneration:2}]){
    scope=next;
    for(const key of legacy)for(const op of ["get","set","delete"] as const){
      const result=await runtime.sendMessage({type:"PERCH_EXTENSION_STORE_V1",requestId:crypto.randomUUID(),op,key,
        ...(op==="set"?{value:"overwrite"}:{})});
      assert.equal((result as {code?:string}).code,"SCOPE_DENIED");
    }
    const listed=await runtime.sendMessage({type:"PERCH_EXTENSION_STORE_V1",requestId:crypto.randomUUID(),op:"list",scopeRequired:true});
    assert.deepEqual((listed as {keys?:string[]}).keys,[]);
  }
  for(const key of legacy)assert.deepEqual(await store.get(key),{private:"original"});
});

test("only a fresh newer Epoch can atomically insert an exact immutable predecessor fence",async()=>{
  const store=new MemoryStore();await store.set("perch:installation-id",currentScope.installationId);
  let scope={...currentScope,epoch:3};
  let handler:((m:unknown,s:ExtensionSender)=>Promise<unknown>|undefined)|undefined;
  const runtime:ExtensionRuntime={id:sender.id!,onMessage:{addListener:f=>{handler=f;}},sendMessage:async m=>handler?.(m,sender)};
  installExtensionStateBroker(runtime,store,async()=>true,async()=>scope);
  const client=new BackgroundStateClient(runtime);
  const prefix="perch:binding-v2:"+scope.installationId+":workspace:1:1:"+"a".repeat(64)+":epoch:";
  const prior=prefix+"1:superseded",current=prefix+"3:superseded";
  for(const [key,value] of [[prior,{version:1,supersedingEpoch:2}],[prior,{version:1,supersedingEpoch:3,extra:true}],
      [current,{version:1,supersedingEpoch:3}],[prefix+"4:superseded",{version:1,supersedingEpoch:3}],
      [prior.replace(":workspace:",":foreign:"),{version:1,supersedingEpoch:3}]] as const)
    await assert.rejects(()=>client.set(key,value),(e:unknown)=>!!e&&typeof e==="object"&&"code" in e&&e.code==="SCOPE_DENIED");
  await Promise.all([client.set(prior,{version:1,supersedingEpoch:3}),client.set(prior,{version:1,supersedingEpoch:3})]);
  assert.deepEqual(await store.get(prior),{version:1,supersedingEpoch:3});
  await assert.rejects(()=>client.delete(prior));
  scope={...scope,epoch:4};await client.set(prior,{version:1,supersedingEpoch:4});
  assert.deepEqual(await store.get(prior),{version:1,supersedingEpoch:3},"first independently proven fence stays immutable");
  await assert.rejects(()=>client.set(prefix+"1:journal:held",{forged:true}));
  scope={...scope,permissions:[]};await assert.rejects(()=>client.set(prefix+"2:superseded",{version:1,supersedingEpoch:4}));
  assert.equal(await store.get(prefix+"2:superseded"),undefined);
});
