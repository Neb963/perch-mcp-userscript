import { test } from "node:test";
import assert from "node:assert/strict";
import { MemoryStore } from "../../apps/userscript/src/storage.js";
import { FirefoxStorageLeaseAuthority,APPROVED_PAIRING_KEY,
  type ClaimedLease, type StorageScopeRefreshOptions }
  from "../../apps/extension/src/storage-lease-authority.js";
import {installExtensionStateBroker, type ExtensionRuntime,
  type ExtensionSender} from "../../apps/extension/src/state-broker.js";

const install="aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
const instance="bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb";
const sender:ExtensionSender={
  id:"perch-mcp@neb963.local",frameId:0,
  documentId:"cccccccc-cccc-cccc-cccc-cccccccccccc",
  url:"https://perchance.org/example#edit",
  tab:{id:22,url:"https://perchance.org/example#edit"},
  origin:"https://perchance.org",documentLifecycle:"active",
};
const lease:ClaimedLease={
  workspaceId:"workspaceA",epoch:7,bindingRevision:5,
  tabInstanceId:"tabA",leaseCredential:"lease-secret-"+("q".repeat(64)),
};
const live={
  expiresAt:Date.now()+120_000,permissions:["READ_SOURCE","WRITE_SOURCE"],
  storageScope:{
    workspaceId:"workspaceA",connectorId:"connectorA",
    assignmentGeneration:3,bindingGeneration:5,bindingRevision:5,
    epoch:7,installationId:install,generatorId:"generatorA",draftId:"draftA",
  },
};
async function setup(options:StorageScopeRefreshOptions={refreshMs:0}){
  const store=new MemoryStore();
  await store.set("perch:installation-id",install);
  await store.set("perch:pairing",{
    schemaVersion:1,origin:"https://gateway.example",
    browserInstallationId:install,pairingInstanceId:instance,
    adminCredential:"a".repeat(48),executionCredential:"e".repeat(48),
  });
  let response={...live,storageScope:{...live.storageScope}};
  let requests=0,fail=false;
  let hold:Promise<void>|undefined;
  const fetcher=async (url:string,init:RequestInit)=>{
    requests++;
    assert.equal(url,"https://gateway.example/api/v1/tab/storage-scope");
    assert.equal(init.method,"POST");
    assert.equal(init.redirect,"error");
    assert.equal(init.credentials,"omit");
    assert.equal(init.cache,"no-store");
    assert.ok(String((init.headers as Record<string,string>).Authorization).startsWith("Bearer lease-secret-"));
    assert.deepEqual(JSON.parse(String(init.body)),{
      workspaceId:"workspaceA",epoch:7,tabInstanceId:"tabA",
    });
    await hold;
    return new Response(fail ? "{}" : JSON.stringify(response),{
      status:fail?403:200,headers:{"content-type":"application/json"},
    });
  };
  const authority=new FirefoxStorageLeaseAuthority(sender.id!,store,fetcher,options);
  return {store,authority,setRemote:(scope:typeof response)=>{response=scope;},
    revoke:()=>{fail=true;},requests:()=>requests,
    delay:(promise:Promise<void>|undefined)=>{hold=promise;},fetcher};
}
test("operator review pins exact independently stored gateway; silent pairing replacement revokes scope",async()=>{
  const h=await setup();
  await assert.rejects(()=>h.authority.bind(sender,lease),/authority|verified/i);
  const before=await h.authority.pairingSummary();
  assert.equal(before.approved,false);
  assert.equal(before.origin,"https://gateway.example");
  await assert.rejects(()=>h.authority.approveCurrentPairing("https://other.example",instance),
    /authority/);
  await h.authority.approveCurrentPairing(before.origin,before.pairingInstanceId);
  assert.equal((await h.authority.pairingSummary()).approved,true);
  await h.authority.bind(sender,lease);
  assert.equal((await h.authority.current(sender))?.connectorId,"connectorA");
  const pairing=await h.store.get<Record<string,unknown>>("perch:pairing");
  await h.store.set("perch:pairing",{...pairing,pairingInstanceId:crypto.randomUUID()});
  await assert.rejects(()=>h.authority.current(sender),/authority/);
  assert.equal(await h.authority.current(sender),null,"invalid scope is never cached after revocation");
});
test("background derives scope from Registry, not caller-supplied Connector or key",async()=>{
  const h=await setup();
  await h.authority.approveCurrentPairing("https://gateway.example",instance);
  await h.authority.bind(sender,lease);
  const verified=await h.authority.current(sender);
  assert.equal(verified?.workspaceId,"workspaceA");
  assert.equal(verified?.connectorId,"connectorA");
  assert.equal(verified?.epoch,7);
  assert.equal(verified?.assignmentGeneration,3);
  assert.equal(verified?.bindingGeneration,5);
  assert.match(verified!.nativeIdentityDigest,/^[a-f0-9]{64}$/);
  assert.equal(verified?.tabId,22);
  assert.equal(verified?.documentId,sender.documentId);
  assert.ok(h.requests()>=2);
});
test("revoked lease/Connector, stale epoch or reassignment immediately denies, never preserves cached allow",async()=>{
  const h=await setup();
  await h.authority.approveCurrentPairing("https://gateway.example",instance);
  await h.authority.bind(sender,lease);
  h.setRemote({...live,storageScope:{...live.storageScope,epoch:8}});
  await assert.rejects(()=>h.authority.current(sender),/authority/);
  assert.equal(await h.authority.current(sender),null);
  await assert.rejects(()=>h.authority.bind(sender,lease),/authority/);
  h.setRemote({...live,storageScope:{...live.storageScope,connectorId:"anotherConnector"}});
  await h.authority.bind(sender,lease); // New explicit bind to independently proved Connector.
  assert.equal((await h.authority.current(sender))?.connectorId,"anotherConnector");
  // Reassignment in a still-live session is NEVER silently adopted.
  h.setRemote({...live,storageScope:{...live.storageScope,connectorId:"connectorA"}});
  await assert.rejects(()=>h.authority.current(sender),/authority/);
  assert.equal(await h.authority.current(sender),null);
  await h.authority.bind(sender,lease);
  assert.equal((await h.authority.current(sender))?.connectorId,"connectorA");
  h.revoke();
  await assert.rejects(()=>h.authority.current(sender),/authority/);
  assert.equal(await h.authority.current(sender),null);
});
test("wrong browser tab/frame/document never borrows previous authority",async()=>{
  const h=await setup();
  await h.authority.approveCurrentPairing("https://gateway.example",instance);
  await h.authority.bind(sender,lease);
  assert.equal(await h.authority.current({...sender,documentId:crypto.randomUUID()}),null);
  assert.equal(await h.authority.current({...sender,tab:{id:33,url:sender.tab!.url}}),null);
  await assert.rejects(()=>h.authority.bind({...sender,frameId:1},lease),/authority/);
  assert.equal((await h.authority.current(sender))?.workspaceId,"workspaceA");
});
test("browser event-page restart loses in-memory lease; exact current lease must be reverified",async()=>{
  const h=await setup();
  await h.authority.approveCurrentPairing("https://gateway.example",instance);
  await h.authority.bind(sender,lease);
  const reopened=new FirefoxStorageLeaseAuthority(sender.id!,h.store,h.fetcher,{refreshMs:0});
  assert.equal(await reopened.current(sender),null,"no implicit persistent session grant");
  await reopened.bind(sender,lease);
  assert.equal((await reopened.current(sender))?.workspaceId,"workspaceA");
});
test("concurrent request that loses session while heartbeat is pending is rejected",async()=>{
  const h=await setup();
  await h.authority.approveCurrentPairing("https://gateway.example",instance);
  await h.authority.bind(sender,lease);
  let release!:()=>void;
  const gate=new Promise<void>(resolve=>{release=resolve;});
  h.delay(gate);
  const pending=h.authority.current(sender);
  h.authority.unbind(sender);
  release();
  await assert.rejects(()=>pending,/authority/);
  assert.equal(await h.authority.current(sender),null);
});
test("malformed lease, unapproved origin and forged page sender fail before private IDB authority",async()=>{
  const h=await setup();
  await h.authority.approveCurrentPairing("https://gateway.example",instance);
  for(const wrong of [
    {...lease,workspaceId:"foreign",foo:1},
    {...lease,leaseCredential:""},
    {...lease,epoch:0},
  ])await assert.rejects(()=>h.authority.bind(sender,wrong),/authority/);
  await assert.rejects(()=>h.authority.bind({...sender,id:"foreign-extension"},lease),/authority/);
  assert.equal(await h.store.get(APPROVED_PAIRING_KEY)!==undefined,true);
});
test("unbind during a pending bind cannot resurrect a stale Connector writer",async()=>{
  const h=await setup();
  await h.authority.approveCurrentPairing("https://gateway.example",instance);
  let release!:()=>void;
  const pendingHeartbeat=new Promise<void>(resolve=>{release=resolve;});
  h.delay(pendingHeartbeat);
  const attempt=h.authority.bind(sender,lease);
  h.authority.unbind(sender);
  release();
  await assert.rejects(()=>attempt,/authority/);
  assert.equal(await h.authority.current(sender),null);
});
test("two Firefox documents cannot bind the same live Workspace concurrently",async()=>{
  const h=await setup();
  await h.authority.approveCurrentPairing("https://gateway.example",instance);
  await h.authority.bind(sender,lease);
  const other:ExtensionSender={
    ...sender,documentId:"eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee",
    tab:{id:33,url:sender.tab!.url},
  };
  await assert.rejects(()=>h.authority.bind(other,lease),(error:unknown)=>
    !!error&&typeof error==="object"&&"code" in error&&error.code==="TAB_BUSY");
  assert.equal((await h.authority.current(sender))?.workspaceId,"workspaceA");
  h.authority.unbind(sender);
  await h.authority.bind(other,lease);
  assert.equal((await h.authority.current(other))?.tabId,33);
});
test("empty native Draft ID is preserved exactly rather than inventing a new identity",async()=>{
  const h=await setup();
  await h.authority.approveCurrentPairing("https://gateway.example",instance);
  h.setRemote({...live,storageScope:{...live.storageScope,draftId:""}});
  await h.authority.bind(sender,lease);
  const verified=await h.authority.current(sender);
  const expected=await crypto.subtle.digest("SHA-256",
    new TextEncoder().encode(JSON.stringify(["generatorA",""])));
  assert.equal(verified!.nativeIdentityDigest,Buffer.from(expected).toString("hex"));
});

test("bounded reuse makes 80 immediate scoped checks one HTTP proof; expiry singleflights concurrent refresh",async()=>{
  let clock=Date.now();
  const h=await setup({refreshMs:1000,now:()=>clock});
  await h.authority.approveCurrentPairing("https://gateway.example",instance);
  await h.authority.bind(sender,lease);
  assert.equal(h.requests(),1,"bind needs one independent remote proof");
  for(let index=0;index<80;index++)
    assert.equal((await h.authority.current(sender))?.connectorId,"connectorA");
  assert.equal(h.requests(),1,"storage operations inside one second use no extra Cloudflare calls");
  clock+=1001;
  let release!:()=>void;
  const gate=new Promise<void>(resolve=>{release=resolve;});
  h.delay(gate);
  const concurrent=Array.from({length:30},()=>h.authority.current(sender));
  await Promise.resolve(); await Promise.resolve();
  release();
  const values=await Promise.all(concurrent);
  assert.ok(values.every(v=>v?.connectorId==="connectorA"));
  assert.equal(h.requests(),2,"expired authority triggers exactly one shared remote refresh");
  h.delay(undefined);
  h.revoke();
  // No promise of instantaneous *remote* revocation inside the one-second
  // window. A real provider effect always reauthorizes independently.
  assert.equal((await h.authority.current(sender))?.workspaceId,"workspaceA");
  clock+=1001;
  await assert.rejects(()=>h.authority.current(sender),/authority/);
  assert.equal(await h.authority.current(sender),null,"revoked session is evicted");
});

test("changed local pairing is denied immediately, even inside cached remote proof window",async()=>{
  let clock=Date.now();
  const h=await setup({refreshMs:1000,now:()=>clock});
  await h.authority.approveCurrentPairing("https://gateway.example",instance);
  await h.authority.bind(sender,lease);
  const old=await h.store.get<Record<string,unknown>>("perch:pairing");
  await h.store.set("perch:pairing",{...old,pairingInstanceId:crypto.randomUUID()});
  await assert.rejects(()=>h.authority.current(sender),/authority/);
  assert.equal(h.requests(),1,"invalid local pairing must not contact Cloudflare");
  assert.equal(await h.authority.current(sender),null);
});

test("capped cached authority rejects unsupported durations and invalidates pending refresh on unbind",async()=>{
  const h=await setup({refreshMs:1000});
  await h.authority.approveCurrentPairing("https://gateway.example",instance);
  await h.authority.bind(sender,lease);
  const pending=h.authority.current(sender);
  h.authority.unbind(sender);
  await assert.rejects(()=>pending,/authority/);
  assert.equal(await h.authority.current(sender),null);
  for(const duration of [-1,1001,NaN,1.5])
    assert.throws(()=>new FirefoxStorageLeaseAuthority(
      sender.id!,h.store,h.fetcher,{refreshMs:duration}),/duration/);
});

test("actual state broker pre/post validation uses one remote proof for 60 local IDB reads",async()=>{
  let clock=Date.now();
  const h=await setup({refreshMs:1000,now:()=>clock});
  await h.authority.approveCurrentPairing("https://gateway.example",instance);
  const established=await h.authority.bind(sender,lease);
  const physical="perch:binding-v2:"+install+":workspaceA:3:5:"+
    established.nativeIdentityDigest+":epoch:7:root:local";
  const foreign="perch:binding-v2:"+install+":foreign:3:5:"+
    established.nativeIdentityDigest+":epoch:7:root:local";
  await h.store.set(physical,"current content");
  await h.store.set(foreign,"other connector secret");
  const listeners:Array<(m:unknown,s:ExtensionSender)=>Promise<unknown>|undefined>=[];
  const runtime:ExtensionRuntime={
    id:sender.id!,
    onMessage:{addListener:handler=>{listeners.push(handler);}},
    sendMessage:async message=>{
      for(const handler of listeners){
        const result=handler(message,sender);
        if(result!==undefined)return result;
      }
      throw new Error("missing broker handler");
    },
  };
  installExtensionStateBroker(runtime,h.store,async()=>true,
    s=>h.authority.current(s));
  const request=(op:"get"|"list",key?:string)=>runtime.sendMessage({
    type:"PERCH_EXTENSION_STORE_V1",op,requestId:crypto.randomUUID(),
    ...(key===undefined?{}:{key}),
  }) as Promise<{ok:boolean;value?:unknown;keys?:string[];code?:string}>;
  const reads=await Promise.all(Array.from({length:60},()=>request("get",physical)));
  assert.ok(reads.every(r=>r.ok===true&&r.value==="current content"));
  assert.equal(h.requests(),1,
    "the broker's preflight/postflight must not multiply gateway heartbeats");
  const forbidden=await request("get",foreign);
  assert.equal(forbidden.ok,false,"cached authority cannot access another Workspace");
  assert.equal(h.requests(),1);
  clock+=1001;
  const expired=await request("get",physical);
  assert.equal(expired.ok,true);
  assert.equal(h.requests(),2,"expiry requires another independently verified proof");
});

test("default browser fetch receiver is the global, not the storage authority instance",async()=>{
  const h=await setup();
  await h.authority.approveCurrentPairing("https://gateway.example",instance);
  const original=globalThis.fetch;
  let calls=0;
  try{
    // Window.fetch is a WebIDL operation; Node fetch accepts arbitrary this.
    // This receiver-sensitive fixture reproduces the browser-only defect
    // without making a real network request or weakening the broker.
    globalThis.fetch=function(this:unknown,input:RequestInfo|URL,init?:RequestInit){
      calls++;
      assert.equal(this,globalThis,"WebIDL fetch must receive the global receiver");
      return h.fetcher(String(input),init!);
    };
    const authority=new FirefoxStorageLeaseAuthority(sender.id!,h.store);
    const scope=await authority.bind(sender,lease);
    assert.equal(scope.epoch,lease.epoch);
    assert.equal(scope.connectorId,"connectorA");
    assert.equal(calls,1);
  }finally{globalThis.fetch=original;}
});
test("privileged proof transport failure is distinguished from revoked authorization",async()=>{
  const h=await setup();
  await h.authority.approveCurrentPairing("https://gateway.example",instance);
  const failed=new FirefoxStorageLeaseAuthority(sender.id!,h.store,async()=>{throw new TypeError("synthetic network failure")});
  await assert.rejects(failed.bind(sender,lease),{code:"SCOPE_FETCH_FAILED"});
  assert.equal(await failed.current(sender),null);
  const unavailable=new FirefoxStorageLeaseAuthority(sender.id!,h.store,async()=>new Response("{}",{status:503}));
  await assert.rejects(unavailable.bind(sender,lease),{code:"SCOPE_HTTP_503"});
  const rejected=new FirefoxStorageLeaseAuthority(sender.id!,h.store,async()=>new Response("{}",{status:403}));
  await assert.rejects(rejected.bind(sender,lease),{code:"SCOPE_HTTP_403",status:403});
  const malformed=new FirefoxStorageLeaseAuthority(sender.id!,h.store,async()=>new Response("not-json",{status:200}));
  await assert.rejects(malformed.bind(sender,lease),{code:"SCOPE_RESPONSE_INVALID"});
});

test("storage proof preserves only allowlisted HTTP rejection and correlation evidence",async()=>{
  const h=await setup();
  await h.authority.approveCurrentPairing("https://gateway.example",instance);
  const traceId="aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
  for(const [wire,expected] of [["SCOPE_ORIGIN_DENIED","SCOPE_ORIGIN_DENIED"],["REVOKED","REVOKED"],["PRIVATE_SECRET_CODE","SCOPE_HTTP_403"]]){
    const authority=new FirefoxStorageLeaseAuthority(sender.id!,h.store,async()=>Response.json({
      code:wire,traceId,message:"PRIVATE_RAW_MESSAGE",leaseCredential:"PRIVATE_LEASE",
    },{status:403}));
    await assert.rejects(authority.bind(sender,lease),(error:unknown)=>{
      const e=error as Error & {code:string;status:number;traceId:string};
      assert.equal(e.code,expected);assert.equal(e.status,403);assert.equal(e.traceId,traceId);
      assert.doesNotMatch(JSON.stringify(e)+e.message,/PRIVATE_/);return true;
    });
    assert.equal(await authority.current(sender),null);
  }
  const mismatch=new FirefoxStorageLeaseAuthority(sender.id!,h.store,async()=>Response.json({
    ...live,storageScope:{...live.storageScope,installationId:"other-installation"},
  }));
  await assert.rejects(mismatch.bind(sender,lease),{code:"SCOPE_INSTALLATION_MISMATCH",status:200});
  assert.equal(await mismatch.current(sender),null);
});
