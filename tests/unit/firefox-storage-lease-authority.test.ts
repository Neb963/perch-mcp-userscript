import { test } from "node:test";
import assert from "node:assert/strict";
import { MemoryStore } from "../../apps/extension/src/storage.js";
import { StorageQuotaError } from "../../apps/extension/src/binding-physical-usage.js";
import { FirefoxStorageLeaseAuthority,APPROVED_PAIRING_KEY,
  type ClaimedLease }
  from "../../apps/extension/src/storage-lease-authority.js";
import {installExtensionStateBroker, type ExtensionRuntime,
  type ExtensionSender} from "../../apps/extension/src/state-broker.js";

const install="aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const instance="bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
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
async function setup(){
  const store=new MemoryStore();
  await store.set("perch:installation-id",install);
  await store.set("perch:pairing",{
    schemaVersion:1,origin:"https://gateway.example",
    browserInstallationId:install,pairingInstanceId:instance,
    adminCredential:"a".repeat(48),executionCredential:"e".repeat(48),
  });
  let response={...live,storageScope:{...live.storageScope}};
  let requests=0,fail=false,requestEpoch=7;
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
      workspaceId:"workspaceA",epoch:requestEpoch,tabInstanceId:"tabA",
    });
    await hold;
    return new Response(fail ? "{}" : JSON.stringify(response),{
      status:fail?403:200,headers:{"content-type":"application/json"},
    });
  };
  const authority=new FirefoxStorageLeaseAuthority(sender.id!,store,fetcher);
  return {store,authority,setRemote:(scope:typeof response)=>{response=scope;},
    revoke:()=>{fail=true;},requests:()=>requests,setRequestEpoch:(epoch:number)=>{requestEpoch=epoch;},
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
test('REM-R33 exact Binding reserves Stop before granting storage authority and preserves a recorded Stop',async()=>{
  const {authority,store}=await setup();
  await authority.approveCurrentPairing('https://gateway.example',instance);
  const marker=(await authority.operatorReceiptPrefix()).replace('manager-transition','operator-stop')+'workspaceA';
  const insert=store.setIfAbsent.bind(store);
  store.setIfAbsent=async()=>{throw new StorageQuotaError('INSTALLATION','Synthetic installation capacity exhausted.');};
  await assert.rejects(authority.bind(sender,lease),{code:'STORAGE_QUOTA',scope:'INSTALLATION'});
  assert.equal(await authority.current(sender),null);
  assert.equal(await store.get(marker),undefined);
  store.setIfAbsent=insert;
  await authority.bind(sender,lease);
  assert.equal(await store.get(marker),false);
  await authority.unbind(sender);
  await store.set(marker,true);
  await assert.rejects(authority.bind(sender,lease),{code:'LOCAL_STOPPED'});
  assert.equal(await store.get(marker),true);
  assert.equal(await authority.current(sender),null);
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
  const reopened=new FirefoxStorageLeaseAuthority(sender.id!,h.store,h.fetcher);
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

test("independent reads, including concurrent reads, use fresh remote proof; immediate next request denies revocation",async()=>{
  const h=await setup();
  await h.authority.approveCurrentPairing("https://gateway.example",instance);
  await h.authority.bind(sender,lease);
  assert.equal(h.requests(),1);
  for(let i=0;i<8;i++)assert.equal((await h.authority.current(sender))?.workspaceId,"workspaceA");
  assert.equal(h.requests(),9);
  const concurrent=await Promise.all(Array.from({length:8},()=>h.authority.current(sender)));
  assert.ok(concurrent.every(v=>v?.workspaceId==="workspaceA"));assert.equal(h.requests(),17);
  h.revoke();await assert.rejects(()=>h.authority.current(sender),/authority/);
  assert.equal(h.requests(),18);assert.equal(await h.authority.current(sender),null);
});

test("new independently approved pairing cannot inherit an existing session, even at the same Gateway and installation",async()=>{
  const h=await setup();
  await h.authority.approveCurrentPairing("https://gateway.example",instance);
  await h.authority.bind(sender,lease);
  const old=await h.store.get<Record<string,unknown>>("perch:pairing");
  const approved=await h.store.get<Record<string,unknown>>(APPROVED_PAIRING_KEY);
  const next=crypto.randomUUID();
  // Simulate independently persisted rotation, without relying on an
  // in-memory clearAll callback to prove the pairing fence.
  await h.store.set("perch:pairing",{...old,pairingInstanceId:next});
  await h.store.set(APPROVED_PAIRING_KEY,{...approved,pairingInstanceId:next});
  await assert.rejects(()=>h.authority.current(sender),{code:"STALE_EPOCH"});
  assert.equal(h.requests(),1);assert.equal(await h.authority.current(sender),null);
});

test("duplicate document cannot inherit an expired publication proof, but independently verified newer Epoch replaces its predecessor",async()=>{
  const h=await setup();
  await h.authority.approveCurrentPairing("https://gateway.example",instance);
  await h.authority.bind(sender,lease);
  const other={...sender,documentId:crypto.randomUUID(),tab:{id:33,url:sender.tab!.url}};
  const original=Date.now;
  try{
    // The proof expires in ten seconds, but the Registry lease is live.
    Date.now=()=>original()+11_000;
    await assert.rejects(()=>h.authority.bind(other,lease),{code:"TAB_BUSY"});
  }finally{Date.now=original;}
  h.setRemote({...live,storageScope:{...live.storageScope,epoch:8}});
  h.setRequestEpoch(8);
  const next=await h.authority.bind(other,{...lease,epoch:8});
  assert.equal(next.epoch,8);assert.equal(await h.authority.current(sender),null);
});

test("actual state broker performs independent pre/post proofs and never publishes after remote revocation",async()=>{
  const h=await setup();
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
  installExtensionStateBroker(runtime,h.store,async()=>true,s=>h.authority.current(s));
  const request=(op:"get"|"list",key?:string)=>runtime.sendMessage({
    type:"PERCH_EXTENSION_STORE_V1",op,requestId:crypto.randomUUID(),
    ...(key===undefined?{}:{key}),
  }) as Promise<{ok:boolean;value?:unknown;keys?:string[];code?:string}>;
  const reads=await Promise.all(Array.from({length:8},()=>request("get",physical)));
  assert.ok(reads.every(r=>r.ok===true&&r.value==="current content"));
  assert.equal(h.requests(),17,"one binding proof and independent pre/post proofs");
  const forbidden=await request("get",foreign);
  assert.equal(forbidden.ok,false);assert.equal(h.requests(),18);
  h.revoke();
  const revoked=await request("get",physical);
  assert.equal(revoked.ok,false);assert.equal(revoked.value,undefined);assert.equal(h.requests(),19);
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
  const traceId="aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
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


test("operation journal proof is fresh, exact-session and original-Grant scoped without source permission",async()=>{
  const h=await setup();
  await h.authority.approveCurrentPairing("https://gateway.example",instance);
  const operationId=crypto.randomUUID(),grantId=crypto.randomUUID();
  let journalRequests=0;
  let proof={...live,permissions:["COMPUTE"],operationId,grantId,phase:"RUNNING",tool:"execute_js",
    deadlineMs:Date.now()+60_000,expiresAt:Date.now()+5000,mayProgress:true,terminalDigest:null as string|null};
  const authority=new FirefoxStorageLeaseAuthority(sender.id!,h.store,async(url,init)=>{
    const body=JSON.parse(String(init.body));
    if(body.operationJournal===undefined)return h.fetcher(url,init);
    journalRequests++;
    assert.equal(url,"https://gateway.example/api/v1/tab/storage-scope");
    assert.equal(init.credentials,"omit");assert.equal(init.redirect,"error");
    assert.deepEqual(body,{workspaceId:lease.workspaceId,epoch:lease.epoch,
      tabInstanceId:lease.tabInstanceId,operationJournal:operationId});
    return new Response(JSON.stringify(proof));
  });
  await authority.bind(sender,lease);
  const allowed=await authority.operationJournalCurrent(sender,operationId);
  assert.equal(allowed?.grantId,grantId);
  assert.deepEqual(allowed?.scope.permissions,["COMPUTE"]);
  assert.equal(allowed?.scope.epoch,lease.epoch);
  assert.equal(await authority.operationJournalCurrent({...sender,documentId:crypto.randomUUID()},operationId),null);
  assert.equal(journalRequests,1);
  proof={...proof,storageScope:{...proof.storageScope,bindingGeneration:99}};
  assert.equal(await authority.operationJournalCurrent(sender,operationId),null);
  proof={...proof,storageScope:live.storageScope,phase:"SUCCEEDED",mayProgress:false,terminalDigest:"f".repeat(64)};
  assert.equal((await authority.operationJournalCurrent(sender,operationId))?.terminalDigest,"f".repeat(64));
  proof={...proof,terminalDigest:null};
  assert.equal(await authority.operationJournalCurrent(sender,operationId),null);
  assert.equal(journalRequests,4);
  authority.unbind(sender);
  assert.equal(await authority.operationJournalCurrent(sender,operationId),null);
});

test("restricted compute proof parser rejects forged segment, permissions, and non-progress authority",async()=>{
  const h=await setup();
  await h.authority.approveCurrentPairing("https://gateway.example",instance);
  const operationId=crypto.randomUUID(),grantId=crypto.randomUUID();
  const computePublication={argsDigest:"a".repeat(64),segment:{sequence:0,kind:"read-view",digest:"b".repeat(64)}};
  const base={...live,permissions:["COMPUTE","WRITE_SOURCE"],operationId,grantId,phase:"RUNNING",tool:"execute_js",
    deadlineMs:Date.now()+60_000,expiresAt:Date.now()+5000,mayProgress:true,terminalDigest:null,computePublication};
  let proof:Record<string,unknown>=base;
  const authority=new FirefoxStorageLeaseAuthority(sender.id!,h.store,async(url,init)=>{
    const body=JSON.parse(String(init.body));
    if(body.operationJournal===undefined)return h.fetcher(url,init);
    return new Response(JSON.stringify(proof));
  });
  await authority.bind(sender,lease);
  const accepted=await authority.operationJournalCurrent(sender,operationId);
  assert.deepEqual(accepted?.computePublication,computePublication);
  assert.deepEqual(accepted?.scope.permissions,["COMPUTE","WRITE_SOURCE"]);
  for(const invalid of [
    {...base,permissions:["COMPUTE"]},
    {...base,permissions:["COMPUTE","WRITE_SOURCE","READ_SOURCE"]},
    {...base,mayProgress:false},
    {...base,phase:"DISPATCHED"},
    {...base,tool:"write"},
    {...base,computePublication:{...computePublication,argsDigest:"invalid"}},
    {...base,computePublication:{...computePublication,segment:{...computePublication.segment,kind:"save"}}},
    {...base,computePublication:{...computePublication,segment:{...computePublication.segment,sequence:-1}}},
    {...base,computePublication:{...computePublication,unexpected:true}}
  ]){
    proof=invalid;
    assert.equal(await authority.operationJournalCurrent(sender,operationId),null);
  }
  proof={...base,computePublication:{...computePublication,segment:{sequence:1,kind:"source-publication",digest:"c".repeat(64)}}};
  assert.deepEqual((await authority.operationJournalCurrent(sender,operationId))?.computePublication,proof.computePublication);
});

test("restricted write publication proof validates page_eval/fetch_url/fetch_generator strictly without READ_SOURCE",async()=>{
  const h=await setup();
  await h.authority.approveCurrentPairing("https://gateway.example",instance);
  const operationId=crypto.randomUUID(),grantId=crypto.randomUUID();
  const writePublication={argsDigest:"a".repeat(64),segment:null as {sequence:number;kind:string;digest:string}|null};
  const base={...live,permissions:["FETCH_PUBLIC","WRITE_SOURCE"],operationId,grantId,phase:"RUNNING",tool:"fetch_url",
    deadlineMs:Date.now()+60_000,expiresAt:Date.now()+5000,mayProgress:true,terminalDigest:null,writePublication};
  let proof:Record<string,unknown>=base;
  const authority=new FirefoxStorageLeaseAuthority(sender.id!,h.store,async(url,init)=>{
    const body=JSON.parse(String(init.body));
    if(body.operationJournal===undefined)return h.fetcher(url,init);
    return new Response(JSON.stringify(proof));
  });
  await authority.bind(sender,lease);
  assert.deepEqual((await authority.operationJournalCurrent(sender,operationId))?.writePublication,writePublication);
  for(const invalid of [
    {...base,permissions:["FETCH_PUBLIC"]},
    {...base,permissions:["FETCH_PUBLIC","WRITE_SOURCE","READ_SOURCE"]},
    {...base,mayProgress:false},
    {...base,phase:"DISPATCHED"},
    {...base,tool:"write"},
    {...base,writePublication:{...writePublication,segment:{sequence:0,kind:"save",digest:"b".repeat(64)}}},
    {...base,writePublication:{...writePublication,unexpected:true}},
  ]){
    proof=invalid;
    assert.equal(await authority.operationJournalCurrent(sender,operationId),null);
  }
  proof={...base,tool:"page_eval",permissions:["PREVIEW_EXECUTE","WRITE_SOURCE"],
    writePublication:{argsDigest:"a".repeat(64),segment:{sequence:1,kind:"source-publication",digest:"c".repeat(64)}}};
  assert.deepEqual((await authority.operationJournalCurrent(sender,operationId))?.writePublication,proof.writePublication);
});
