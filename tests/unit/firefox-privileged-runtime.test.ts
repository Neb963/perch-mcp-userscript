import { test } from "node:test";
import assert from "node:assert/strict";
import { MemoryStore } from "../../apps/extension/src/storage.js";
import { installPrivilegedExtensionServices,verifyActiveEditorDocument,
  type PrivilegedBrowser } from "../../apps/extension/src/background-runtime.js";
import { MANAGER_CHANNEL } from "../../apps/extension/src/activation-handler.js";
import {BackgroundStateClient,type ExtensionSender} from "../../apps/extension/src/state-broker.js";
import {PAIRING_SETUP_CHANNEL,PAIRING_APPROVAL_CHANNEL,SCOPE_CHANNEL,COMPUTE_WORKER_CHANNEL,LEASE_LIFECYCLE_CHANNEL} from "../../apps/extension/src/protocol.js";
import { createExtensionComputeWorker, type BridgedComputeWorker, type ExtensionWorkerPort } from "../../apps/extension/src/compute-worker-port.js";
import {capturePermitPayload} from "../../packages/contracts/src/operations-v2.js";
import {digest} from "../../apps/extension/src/native-types.js";

const png="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR4nGNgAAIAAAUAAXpeqz8AAAAASUVORK5CYII=";
const manager:ExtensionSender={
  id:"perch-mcp@neb963.local",frameId:0,
  url:"moz-extension://ext/manager.html",origin:"moz-extension://ext",
};
const editor:ExtensionSender={
  id:manager.id,frameId:0,
  documentId:"77777777-7777-4777-8777-777777777777",
  tab:{id:31,url:"https://perchance.org/example#edit"},
  url:"https://perchance.org/example#edit",
  origin:"https://perchance.org",documentLifecycle:"active",
};
const id="aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const ack={legacyUserscriptStopped:true,existingEffectsReconciled:true,
  freshPairingAccepted:true} as const;
function harness(){
  const listeners:Array<(raw:unknown,sender:ExtensionSender)=>Promise<unknown>|undefined>=[];
  const connectListeners:Array<(port:ExtensionWorkerPort)=>void>=[];
  const spawnedWorkers:Array<{terminated:boolean;posted:unknown[];worker:BridgedComputeWorker}>=[];
  let activeUrl=editor.url!;
  let currentProof:{
    scope:Record<string,unknown>;region:Record<string,unknown>;
  }|undefined;
  let captureCalls=0,pingCalls=0,pauses=0,setupOpens=0,captureProofs=0;
  let revokeCaptureAfter=Infinity;
  const api:PrivilegedBrowser={
    runtime:{
      id:manager.id!,
      getURL:path=>"moz-extension://ext/"+path,
      sendMessage:async()=>undefined,
      openOptionsPage:async()=>{setupOpens++;},
      onMessage:{addListener:f=>{listeners.push(f);}},
      onConnect:{addListener:f=>{connectListeners.push(f);}},
    },
    tabs:{
      get:async tabId=>({id:tabId,url:activeUrl}),
      query:async()=>[{id:31,url:activeUrl}],
      sendMessage:async(tabId,raw,options)=>{
        assert.equal(tabId,31);
        const msg=raw as {type:string;requestId:string};
        if(msg.type==="PERCH_EXTENSION_DOCUMENT_PING_V1"){
          pingCalls++;
          assert.equal(options.documentId,editor.documentId);
          return {ok:true,requestId:msg.requestId,origin:"https://perchance.org"};
        }
        if(msg.type==="PERCH_PREVIEW_CAPTURE_PROOF_V1"){
          assert.equal(options.documentId,editor.documentId);
          return currentProof?{ok:true,requestId:msg.requestId,
            scope:currentProof.scope,region:currentProof.region}:null;
        }
        if(msg.type==="PERCH_EXTENSION_PAUSE_V1"){
          pauses++;
          assert.equal(options.frameId,0);
          return {ok:true,requestId:msg.requestId,paused:true};
        }
        throw new Error("Unexpected internal browser message");
      },
      captureTab:async(tabId,options)=>{
        assert.equal(tabId,31);
        assert.equal(options.format,"png");assert.equal(options.scale,1);
        assert.deepEqual(options.rect,{x:1,y:2,width:1,height:1});
        captureCalls++;
        return png;
      },
    },
  };
  const store=new MemoryStore();
  let releaseCalls=0,storageProofCalls=0;
  let releaseReply=()=>Response.json({ok:true});
  let canAcknowledgeSuppression=true;
  const activation=installPrivilegedExtensionServices(api,store,
    async()=>({width:1,height:1}),async(url,init)=>{
      assert.ok(url==="https://gateway.example/api/v1/tab/storage-scope"||url==="https://gateway.example/api/v1/tab/release",url);
      assert.equal(init.credentials,"omit");assert.equal(init.redirect,"error");
      const body=JSON.parse(String(init.body));
      assert.equal(body.workspaceId,"ws1");assert.equal(body.epoch,1);assert.equal(body.tabInstanceId,"tab");
      assert.equal((init.headers as Record<string,string>).Authorization,"Bearer "+"q".repeat(64));
      if(url.endsWith("/api/v1/tab/release")){releaseCalls++;return releaseReply();}
      storageProofCalls++;
      if(body.capture){
        captureProofs++;
        if(captureProofs>revokeCaptureAfter)return new Response("{}",{status:403});
        const {scope,maxDimension}=body.capture;
        return Response.json({operationId:scope.operationId,digest:await digest(capturePermitPayload(scope,maxDimension)),
          expiresAt:Math.min(scope.deadlineMs,Date.now()+5000)});
      }
      return Response.json({expiresAt:Date.now()+60000,permissions:["PREVIEW_CONTROL","CAPTURE_PREVIEW"],
        storageScope:{workspaceId:"ws1",connectorId:"connector",assignmentGeneration:1,bindingGeneration:1,
          bindingRevision:1,epoch:1,installationId:await store.get("perch:installation-id"),generatorId:"gen",draftId:""}});
    },()=>{
      const posted:unknown[]=[];
      const record={terminated:false,posted,worker:{
        onmessage:null,onerror:null,
        postMessage:(msg:unknown)=>{posted.push(msg);},
        terminate:()=>{record.terminated=true;},
      }};
      spawnedWorkers.push(record);
      return record.worker;
    });
  const send=async(raw:unknown,sender:ExtensionSender=editor)=>{
    for(const listener of listeners){
      const result=listener(raw,sender);
      if(result!==undefined)return result as Promise<Record<string,any>>;
    }
    throw new Error("No privileged handler accepted the test message");
  };
  const connect=(name:string,sender:ExtensionSender=editor)=>{
    const clientMsg:Array<(m:unknown)=>void>=[],clientDisc:Array<()=>void>=[];
    const hostMsg:Array<(m:unknown)=>void>=[],hostDisc:Array<()=>void>=[];
    let disconnected=false;
    const clientPort:ExtensionWorkerPort={
      name,
      postMessage:(m)=>queueMicrotask(()=>{if(!disconnected)hostMsg.forEach(fn=>fn(m));}),
      disconnect:()=>{if(disconnected)return;disconnected=true;queueMicrotask(()=>hostDisc.forEach(fn=>fn()));},
      onMessage:{addListener:(fn)=>{clientMsg.push(fn);}},
      onDisconnect:{addListener:(fn)=>{clientDisc.push(fn);}},
    };
    const hostPort:ExtensionWorkerPort={
      name,sender,
      postMessage:(m)=>{
        if(!canAcknowledgeSuppression&&(m as {type?:unknown})?.type==='suppress-release-ack')
          throw new Error('Synthetic Port delivery failure.');
        queueMicrotask(()=>{if(!disconnected)clientMsg.forEach(fn=>fn(m));});
      },
      disconnect:()=>{if(disconnected)return;disconnected=true;queueMicrotask(()=>clientDisc.forEach(fn=>fn()));},
      onMessage:{addListener:(fn)=>{hostMsg.push(fn);}},
      onDisconnect:{addListener:(fn)=>{hostDisc.push(fn);}},
    };
    for(const listener of connectListeners)listener(hostPort);
    return {clientPort,isDisconnected:()=>disconnected};
  };
  return {api,activation,store,send,connect,spawnedWorkers:()=>spawnedWorkers,
    setUrl:(url:string)=>{activeUrl=url;},
    setProof:(value:typeof currentProof)=>{currentProof=value;},
    setupOpens:()=>setupOpens,
    revokeCaptureAfter:(n:number)=>{revokeCaptureAfter=n;},captureProofs:()=>captureProofs,
    setReleaseReply:(reply:typeof releaseReply)=>{releaseReply=reply;},
    refuseSuppressionAcknowledgement:()=>{canAcknowledgeSuppression=false;},
    releaseCalls:()=>releaseCalls,
    storageProofCalls:()=>storageProofCalls,
    metrics:()=>({captureCalls,pingCalls,pauses})};
}
test("privileged broker denies before owner activation, reserved key writes and wrong navigation",async()=>{
  const h=harness();
  const request={type:"PERCH_EXTENSION_STORE_V1",requestId:id,
    op:"set",key:"perch:fetch-approved-hosts",value:"safe"};
  assert.equal((await h.send(request)).code,"SCOPE_DENIED");
  assert.equal(await verifyActiveEditorDocument(h.api,editor,h.activation),false);
  await h.activation.transition("activate",0,id,ack);
  assert.equal(await verifyActiveEditorDocument(h.api,editor,h.activation),true);
  assert.equal((await h.send(request)).ok,true);
  assert.equal((await h.send({type:request.type,requestId:crypto.randomUUID(),
    op:"get",key:"perch:fetch-approved-hosts"})).value,"safe");
  assert.equal((await h.send({...request,key:"perch:extension:activation"})).code,
    "SCOPE_DENIED");
  assert.equal((await h.send({...request,key:"perch:installation-id"})).code,
    "SCOPE_DENIED");
  assert.equal((await h.send({type:request.type,requestId:crypto.randomUUID(),
    op:"delete",key:"perch:installation-id"})).code,"SCOPE_DENIED");
  assert.equal(typeof (await h.send({type:request.type,
    requestId:crypto.randomUUID(),op:"get",key:"perch:installation-id"})).value,
    "string");
  assert.deepEqual((await h.send({type:request.type,requestId:crypto.randomUUID(),
    op:"list"})).keys,["perch:fetch-approved-hosts"]);
  h.setUrl("https://perchance.org/other");
  assert.equal(await verifyActiveEditorDocument(h.api,editor,h.activation),false);
  assert.equal((await h.send(request)).code,"SCOPE_DENIED");
});
test("rect-only screenshot requires owner gate and exact document proofs",async()=>{
  const h=harness();
  await h.activation.transition("activate",0,id,ack);
  const scope={
    target:"w2.ws1.1.1",workspaceId:"ws1",connectorId:"connector",
    grantId:"grant",assignmentGeneration:1,bindingGeneration:1,
    bindingRevision:1,permissionRevision:1,policyRevision:1,epoch:1,
    tabInstanceId:"tab",operationId:"op",generatorId:"gen",draftId:"",
    sourceRevision:"rev",previewRevision:"rev",previewEpoch:1,
    deadlineMs:Date.now()+20000,
  };
  const region={x:1,y:2,width:1,height:1,
    viewportWidth:1024,viewportHeight:768,scrollX:0,scrollY:0,dpr:1,displayScale:1,logicalWidth:1,logicalHeight:1};
  h.setProof({scope,region});
  const input={type:"PERCH_PREVIEW_CAPTURE_V1",
    requestId:"bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
    scope,region,maxDimension:1024};
  assert.equal((await h.send(input)).ok,false,"document proof alone must not authorize pixels");
  assert.equal(h.metrics().captureCalls,0);
  const install=await h.store.get<string>("perch:installation-id");
  const instance=crypto.randomUUID(),origin="https://gateway.example";
  await h.store.set("perch:pairing",{schemaVersion:1,origin,browserInstallationId:install,
    pairingInstanceId:instance,adminCredential:"a".repeat(64),executionCredential:"e".repeat(64)});
  assert.equal((await h.send({type:PAIRING_APPROVAL_CHANNEL,action:"approve",requestId:id,expectedOrigin:origin,expectedInstanceId:instance},manager)).ok,true);
  assert.equal((await h.send({type:SCOPE_CHANNEL,action:"bind",requestId:id,lease:{workspaceId:"ws1",epoch:1,tabInstanceId:"tab",bindingRevision:1,leaseCredential:"q".repeat(64)}})).ok,true);
  const result=await h.send(input);
  assert.equal(result.ok,true);
  assert.equal(result.content.length,1);
  assert.equal(h.captureProofs(),2);
  h.revokeCaptureAfter(3);
  const revoked=await h.send({...input,requestId:crypto.randomUUID()});
  assert.equal(revoked.ok,false,"Grant revoked after acquisition must discard bytes");
  assert.equal(revoked.content,undefined);
  assert.equal(h.captureProofs(),4);
  assert.equal(result.content[0].type,"image");
  assert.ok(h.metrics().pingCalls>=4);
  assert.equal(h.metrics().captureCalls,2);
  const paused=await h.send({type:MANAGER_CHANNEL,
    requestId:crypto.randomUUID(),action:"deactivate",expectedRevision:1},manager);
  assert.equal(paused.ok,true);
  assert.equal(paused.pauseConfirmed,true);
  assert.equal((await h.send(input)).ok,false);
  assert.equal(h.metrics().captureCalls,2);
  assert.equal(h.metrics().pauses,1);
});
test("manager cannot be activated from content and pause reports acknowledgment",async()=>{
  const h=harness();
  const input={type:MANAGER_CHANNEL,requestId:id,
    action:"activate",expectedRevision:0,acknowledged:ack};
  assert.equal((await h.send(input,editor)).code,"SENDER_DENIED");
  assert.equal((await h.send(input,manager)).ok,true);
  const result=await h.send({type:MANAGER_CHANNEL,
    requestId:crypto.randomUUID(),action:"deactivate",expectedRevision:1},manager);
  assert.equal(result.ok,true);
  assert.equal(result.pauseConfirmed,true);
  assert.equal(h.metrics().pauses,1);
});

test("actual privileged runtime separates local readiness/navigation from trusted approval and transition receipts",async()=>{
  const h=harness();
  await h.send({type:MANAGER_CHANNEL,action:"activate",requestId:id,expectedRevision:0,acknowledged:ack},manager);
  const install=await h.store.get<string>("perch:installation-id");
  assert.ok(install);
  const instance=crypto.randomUUID(),origin="https://gateway.example";
  await h.store.set("perch:pairing",{schemaVersion:1,origin,browserInstallationId:install,
    pairingInstanceId:instance,adminCredential:"a".repeat(64),executionCredential:"e".repeat(64)});
  const request=(action:string)=>({type:PAIRING_SETUP_CHANNEL,action,requestId:crypto.randomUUID()});
  assert.equal((await h.send(request("status"))).approved,false);
  assert.equal((await h.send(request("open"))).ok,true);assert.equal(h.setupOpens(),1);
  assert.equal((await h.send({...request("open"),url:"https://evil.example"})).ok,false);
  const pin={type:PAIRING_APPROVAL_CHANNEL,action:"approve",requestId:id,expectedOrigin:origin,expectedInstanceId:instance};
  assert.equal((await h.send(pin,editor)).code,"SENDER_DENIED");
  const stateClient=new BackgroundStateClient({...h.api.runtime,sendMessage:m=>h.send(m)});
  const {digest}=await import("../../apps/extension/src/native-types.js");
  const hash=await digest(JSON.stringify([origin,install]));
  const receipt={workspaceId:'workspaceA',action:'assign',key:crypto.randomUUID()};
  await assert.rejects(()=>stateClient.operatorTransition(hash,{action:'retain',receipt}),/Approve the current gateway/);
  assert.equal((await h.send(pin,manager)).ok,true);
  assert.equal((await h.send(request("status"))).approved,true);
  await stateClient.operatorTransition(hash,{action:'retain',receipt});
  assert.deepEqual(await stateClient.operatorTransition(hash,{action:'list'}),[receipt]);
  await stateClient.operatorStop(hash,'workspaceA','stop');
  assert.equal(await stateClient.operatorStop(hash,'workspaceA','read'),true);
  await stateClient.operatorStop(hash,'workspaceA','clear');
  assert.equal(await stateClient.operatorStop(hash,'workspaceA','read'),false);
  // The full server claim must cross the client boundary as exactly five
  // fields; the strict real background handler rejects extra fields.
  let sent:Record<string,unknown>|undefined;
  const leaseClient=new BackgroundStateClient({...h.api.runtime,sendMessage:async m=>{
    const r=m as Record<string,unknown>;if(r.type===SCOPE_CHANNEL){sent=r.lease as Record<string,unknown>;
      return {ok:true,requestId:r.requestId,leaseToken:crypto.randomUUID(),epoch:1,
        epochPrefix:"perch:binding-v2:"+install+":workspaceA:1:1:"+"a".repeat(64)+":epoch:1"};}
    return h.send(m);
  }});
  const fullClaim={workspaceId:"workspaceA",epoch:1,bindingRevision:1,tabInstanceId:"tabA",leaseCredential:"q".repeat(64),
    expiresAt:Date.now()+60000,permissions:["READ_SOURCE"],contractVersion:2,connectorId:"connectorA"};
  await leaseClient.bindLease(fullClaim);
  assert.deepEqual(Object.keys(sent!).sort(),["bindingRevision","epoch","leaseCredential","tabInstanceId","workspaceId"]);
  await h.store.set("perch:pairing",{schemaVersion:1,origin,browserInstallationId:install,
    pairingInstanceId:crypto.randomUUID(),adminCredential:"b".repeat(64),executionCredential:"f".repeat(64)});
  assert.equal((await h.send(request("status"))).approved,false);
  await assert.rejects(()=>stateClient.operatorTransition(hash,{action:'list'}),/Approve the current gateway/);
  assert.deepEqual(await h.store.get('perch:manager-transition:'+hash+':'+receipt.key),receipt);
});

test("compute worker port authenticates sender, forwards messages, and terminates on disconnect",async()=>{
  const h=harness();
  // Unactivated extension denies Worker creation and disconnects immediately.
  const denied=h.connect(COMPUTE_WORKER_CHANNEL,editor);
  const wDenied=createExtensionComputeWorker(()=>denied.clientPort);
  let errorCount=0;
  wDenied.onerror=()=>{errorCount++;};
  await new Promise(r=>setTimeout(r,20));
  assert.equal(h.spawnedWorkers().length,0);
  assert.equal(denied.isDisconnected(),true);
  assert.equal(errorCount,1);

  // Manager or subframes are likewise denied even after activation.
  await h.activation.transition("activate",0,id,ack);
  const wrongSender=h.connect(COMPUTE_WORKER_CHANNEL,manager);
  createExtensionComputeWorker(()=>wrongSender.clientPort);
  await new Promise(r=>setTimeout(r,20));
  assert.equal(h.spawnedWorkers().length,0);
  assert.equal(wrongSender.isDisconnected(),true);

  // Verified active top-frame editor receives a bridged extension Worker that terminates on disconnect.
  const okConn=h.connect(COMPUTE_WORKER_CHANNEL,editor);
  const worker=createExtensionComputeWorker(()=>okConn.clientPort);
  const received:unknown[]=[];
  worker.onmessage=(e)=>{received.push(e.data);};
  worker.postMessage({type:"start",js:"return 1;"});
  await new Promise(r=>setTimeout(r,20));
  assert.equal(h.spawnedWorkers().length,1);
  assert.deepEqual(h.spawnedWorkers()[0]!.posted,[{type:"start",js:"return 1;"}]);
  h.spawnedWorkers()[0]!.worker.onmessage?.({data:{type:"result",result:{result:1}}} as MessageEvent);
  await new Promise(r=>setTimeout(r,20));
  assert.deepEqual(received,[{type:"result",result:{result:1}}]);
  worker.terminate();
  await new Promise(r=>setTimeout(r,20));
  assert.equal(h.spawnedWorkers()[0]!.terminated,true);
});

test("SCOPE_CHANNEL unbind validates release flag and releases only the bound active lease",async()=>{
  const h=harness();
  await h.activation.transition("activate",0,id,ack);
  const install=await h.store.get<string>("perch:installation-id");
  const instance=crypto.randomUUID(),origin="https://gateway.example";
  await h.store.set("perch:pairing",{schemaVersion:1,origin,browserInstallationId:install,
    pairingInstanceId:instance,adminCredential:"a".repeat(64),executionCredential:"e".repeat(64)});
  assert.equal((await h.send({type:PAIRING_APPROVAL_CHANNEL,action:"approve",requestId:id,expectedOrigin:origin,expectedInstanceId:instance},manager)).ok,true);
  const bound=await h.send({type:SCOPE_CHANNEL,action:"bind",requestId:id,lease:{workspaceId:"ws1",epoch:1,tabInstanceId:"tab",bindingRevision:1,leaseCredential:"q".repeat(64)}});
  assert.equal(bound.ok,true);
  // Invalid release argument is rejected before modifying lease session.
  const bad=await h.send({type:SCOPE_CHANNEL,action:"unbind",requestId:crypto.randomUUID(),release:"yes"});
  assert.equal(bad.ok,false);assert.equal(bad.code,"INVALID_INPUT");
  const extraOnBind=await h.send({type:SCOPE_CHANNEL,action:"bind",requestId:crypto.randomUUID(),lease:{workspaceId:"ws1",epoch:1,tabInstanceId:"tab",bindingRevision:1,leaseCredential:"q".repeat(64)},release:true});
  assert.equal(extraOnBind.ok,false);
  assert.equal((await h.send({type:SCOPE_CHANNEL,action:"unbind",requestId:crypto.randomUUID(),release:true,leaseToken:bound.leaseToken})).ok,true);
  // Session is already removed; repeat unbind sends zero duplicate release requests.
  assert.equal((await h.send({type:SCOPE_CHANNEL,action:"unbind",requestId:crypto.randomUUID(),release:true,leaseToken:bound.leaseToken})).ok,true);
});

test('REM-R01 a stale pairing cannot fetch a storage proof or invalidate the current lifecycle binding',async()=>{
  const h=harness();
  await h.activation.transition('activate',0,id,ack);
  const installation=await h.store.get<string>('perch:installation-id');
  const original=crypto.randomUUID(),current=crypto.randomUUID(),origin='https://gateway.example';
  const pairing=(pairingInstanceId:string,executionCredential:string)=>({
    schemaVersion:1,origin,browserInstallationId:installation,pairingInstanceId,
    adminCredential:'a'.repeat(64),executionCredential,
  });
  const approve=(pairingInstanceId:string)=>h.send({
    type:PAIRING_APPROVAL_CHANNEL,action:'approve',requestId:crypto.randomUUID(),
    expectedOrigin:origin,expectedInstanceId:pairingInstanceId,
  },manager);
  await h.store.set('perch:pairing',pairing(original,'e'.repeat(64)));
  assert.equal((await approve(original)).ok,true);
  await h.store.set('perch:pairing',pairing(current,'f'.repeat(64)));
  assert.equal((await approve(current)).ok,true);
  const lease={workspaceId:'ws1',epoch:1,tabInstanceId:'tab',bindingRevision:1,leaseCredential:'q'.repeat(64)};
  const bound=await h.send({type:SCOPE_CHANNEL,action:'bind',requestId:crypto.randomUUID(),lease});
  assert.equal(bound.ok,true);
  const proofCalls=h.storageProofCalls();
  const client=new BackgroundStateClient({...h.api.runtime,sendMessage:message=>h.send(message)});
  await assert.rejects(client.bindLease({...lease,pairingInstanceId:original}),{code:'STALE_EPOCH'});
  assert.equal(h.storageProofCalls(),proofCalls);
  const released=await h.send({type:SCOPE_CHANNEL,action:'unbind',requestId:crypto.randomUUID(),release:true,
    leaseToken:bound.leaseToken});
  assert.equal(released.ok,true);
  assert.equal(h.releaseCalls(),1);
});

test("LEASE_LIFECYCLE_CHANNEL releases active gateway lease on unexpected port disconnect but stays silent after suppressed disconnect",async()=>{
  const h=harness();
  await h.activation.transition("activate",0,id,ack);
  const install=await h.store.get<string>("perch:installation-id");
  const instance=crypto.randomUUID(),origin="https://gateway.example";
  await h.store.set("perch:pairing",{schemaVersion:1,origin,browserInstallationId:install,
    pairingInstanceId:instance,adminCredential:"a".repeat(64),executionCredential:"e".repeat(64)});
  assert.equal((await h.send({type:PAIRING_APPROVAL_CHANNEL,action:"approve",requestId:id,expectedOrigin:origin,expectedInstanceId:instance},manager)).ok,true);
  // Unauthorized sender on lifecycle port is rejected and disconnected immediately.
  const wrong=h.connect(LEASE_LIFECYCLE_CHANNEL,{...editor,frameId:2});
  await new Promise(r=>setTimeout(r,10));
  assert.equal(wrong.isDisconnected(),true);

  const client=new BackgroundStateClient({
    ...h.api.runtime,
    sendMessage:(msg)=>h.send(msg,editor),
    connect:(info)=>h.connect(info.name,editor).clientPort,
  });
  await client.bindLease({workspaceId:"ws1",epoch:1,tabInstanceId:"tab",bindingRevision:1,leaseCredential:"q".repeat(64)});
  await client.unbindLease(false);
  await new Promise(r=>setTimeout(r,20));
  assert.equal(h.releaseCalls(),0);

  const delayed: Array<()=>void>=[];
  let markSuppressed!:()=>void;
  const suppressed=new Promise<void>(resolve=>{markSuppressed=resolve;});
  let hold=true,binds=0;
  const transfer=new BackgroundStateClient({
    ...h.api.runtime,
    sendMessage:(message)=>{
      if((message as {action?:unknown}).action==='bind')binds++;
      return h.send(message,editor);
    },
    connect:({name})=>{
      const {clientPort}=h.connect(name,editor);
      return {...clientPort,onMessage:{addListener:listener=>clientPort.onMessage.addListener(message=>{
        if(hold&&(message as {type?:unknown})?.type==='suppress-release-ack'){
          delayed.push(()=>listener(message));
          markSuppressed();
          return;
        }
        listener(message);
      })}};
    },
  });
  const scopedClaim={workspaceId:"ws1",epoch:1,tabInstanceId:"tab",bindingRevision:1,leaseCredential:"q".repeat(64)};
  await transfer.bindLease(scopedClaim);
  const pendingTransfer=transfer.bindLease(scopedClaim);
  await suppressed;
  assert.equal(binds,1,'Ownership transfer waits for the exact suppress-release acknowledgement.');
  hold=false;
  for(const resume of delayed)resume();
  await pendingTransfer;
  assert.equal(binds,2);
  await transfer.unbindLease(false);
  assert.equal(h.releaseCalls(),0);

  // Unexpected content unload drops the lifecycle port without sendMessage -> background releases gateway lease.
  const register=async()=>{
    const binding=await h.send({type:SCOPE_CHANNEL,action:"bind",requestId:crypto.randomUUID(),
      lease:{workspaceId:"ws1",epoch:1,tabInstanceId:"tab",bindingRevision:1,leaseCredential:"q".repeat(64)}});
    assert.equal(binding.ok,true);
    const port=h.connect(LEASE_LIFECYCLE_CHANNEL,editor);
    const requestId=crypto.randomUUID();
    const ack=new Promise<unknown>(resolve=>port.clientPort.onMessage.addListener(resolve));
    port.clientPort.postMessage({type:'register',requestId,token:binding.leaseToken});
    assert.deepEqual(await ack,{type:'register-ack',requestId,token:binding.leaseToken});
    return port;
  };
  const obsolete=await register();
  const portConn=await register();
  obsolete.clientPort.disconnect();
  await new Promise(r=>setTimeout(r,20));
  assert.equal(h.releaseCalls(),0,'An obsolete Port cannot release a replacement binding in the same document.');
  portConn.clientPort.disconnect();
  await new Promise(r=>setTimeout(r,30));
  assert.equal(h.releaseCalls(),1);

  // Unload disconnect fires synchronously even if runtime.sendMessage fails during teardown.
  let failUnbind=false;
  const unloadingClient=new BackgroundStateClient({
    ...h.api.runtime,
    sendMessage:(msg)=>failUnbind?Promise.reject(new Error("Actor 'Conduits' destroyed")):h.send(msg,editor),
    connect:(info)=>h.connect(info.name,editor).clientPort,
  });
  await unloadingClient.bindLease({workspaceId:"ws1",epoch:1,tabInstanceId:"tab",bindingRevision:1,leaseCredential:"q".repeat(64)});
  failUnbind=true;
  await assert.rejects(()=>unloadingClient.unbindLease(true),/Conduits/);
  await new Promise(r=>setTimeout(r,30));
  assert.equal(h.releaseCalls(),2);

  // Gateway lease release still fires after the 10s initial storage-proof window has elapsed.
  const realNow=Date.now;
  const base=realNow();
  Date.now=()=>base;
  try{
    const portConn2=await register();
    Date.now=()=>base+20_000;
    portConn2.clientPort.disconnect();
    await new Promise(r=>setTimeout(r,30));
    assert.equal(h.releaseCalls(),3);
  }finally{Date.now=realNow;}
});

test('REM-R01 exact Port and explicit teardown share a failed release acknowledgement',async()=>{
  for(const unavailable of [()=>Response.json({code:'GATEWAY_DEGRADED'},{status:503}),
    ()=>Response.json({ok:false}),()=>{throw new Error('Synthetic transport loss.');}]){
    const h=harness();
    await h.activation.transition('activate',0,id,ack);
    const install=await h.store.get<string>('perch:installation-id');
    const instance=crypto.randomUUID(),origin='https://gateway.example';
    await h.store.set('perch:pairing',{schemaVersion:1,origin,browserInstallationId:install,
      pairingInstanceId:instance,adminCredential:'a'.repeat(64),executionCredential:'e'.repeat(64)});
    assert.equal((await h.send({type:PAIRING_APPROVAL_CHANNEL,action:'approve',requestId:id,
      expectedOrigin:origin,expectedInstanceId:instance},manager)).ok,true);
    h.setReleaseReply(unavailable);
    const claim={workspaceId:'ws1',epoch:1,tabInstanceId:'tab',bindingRevision:1,leaseCredential:'q'.repeat(64)};
    const client=new BackgroundStateClient({...h.api.runtime,
      sendMessage:async msg=>{
        // Let the background Port disconnect callback win the race with explicit unbind.
        if((msg as {action?:unknown}).action==='unbind')await new Promise<void>(resolve=>setImmediate(resolve));
        return h.send(msg,editor);
      },connect:info=>h.connect(info.name,editor).clientPort});
    await client.bindLease(claim);
    await assert.rejects(client.unbindLease(true),{code:'LEASE_RELEASE_UNCONFIRMED'});
    assert.equal(h.releaseCalls(),1);
    h.setReleaseReply(()=>Response.json({ok:true}));
    await client.bindLease(claim);
    await client.unbindLease(true);
    assert.equal(h.releaseCalls(),2);
  }
});

test('REM-R01 a failed suppression acknowledgement leaves exact Port release active',async()=>{
  const h=harness();
  await h.activation.transition('activate',0,id,ack);
  const install=await h.store.get<string>('perch:installation-id');
  const instance=crypto.randomUUID(),origin='https://gateway.example';
  await h.store.set('perch:pairing',{schemaVersion:1,origin,browserInstallationId:install,
    pairingInstanceId:instance,adminCredential:'a'.repeat(64),executionCredential:'e'.repeat(64)});
  assert.equal((await h.send({type:PAIRING_APPROVAL_CHANNEL,action:'approve',requestId:id,
    expectedOrigin:origin,expectedInstanceId:instance},manager)).ok,true);
  const claim={workspaceId:'ws1',epoch:1,tabInstanceId:'tab',bindingRevision:1,leaseCredential:'q'.repeat(64)};
  const bound=await h.send({type:SCOPE_CHANNEL,action:'bind',requestId:crypto.randomUUID(),lease:claim},editor);
  assert.equal(bound.ok,true);
  const port=h.connect(LEASE_LIFECYCLE_CHANNEL,editor).clientPort;
  const registered=new Promise<unknown>(resolve=>port.onMessage.addListener(resolve));
  const requestId=crypto.randomUUID();
  port.postMessage({type:'register',requestId,token:bound.leaseToken});
  assert.deepEqual(await registered,{type:'register-ack',requestId,token:bound.leaseToken});
  h.refuseSuppressionAcknowledgement();
  port.postMessage({type:'suppress-release',requestId:crypto.randomUUID(),token:bound.leaseToken});
  await new Promise<void>(resolve=>setImmediate(resolve));
  port.disconnect();
  await new Promise<void>(resolve=>setImmediate(resolve));
  assert.equal(h.releaseCalls(),1);
});

test('REM-R01 a lost suppression acknowledgement retires the captured original lease',async()=>{
  const h=harness();
  await h.activation.transition('activate',0,id,ack);
  const install=await h.store.get<string>('perch:installation-id');
  const instance=crypto.randomUUID(),origin='https://gateway.example';
  await h.store.set('perch:pairing',{schemaVersion:1,origin,browserInstallationId:install,
    pairingInstanceId:instance,adminCredential:'a'.repeat(64),executionCredential:'e'.repeat(64)});
  assert.equal((await h.send({type:PAIRING_APPROVAL_CHANNEL,action:'approve',requestId:id,
    expectedOrigin:origin,expectedInstanceId:instance},manager)).ok,true);
  const claim={workspaceId:'ws1',epoch:1,tabInstanceId:'tab',bindingRevision:1,leaseCredential:'q'.repeat(64)};
  const connection=h.connect(LEASE_LIFECYCLE_CHANNEL,editor);
  const disconnectListeners:Array<()=>void>=[];
  let bound=0,originalToken:unknown;
  const unbinds:Record<string,unknown>[]=[];
  const client=new BackgroundStateClient({...h.api.runtime,
    sendMessage:async message=>{
      const request=message as Record<string,unknown>;
      const reply=await h.send(message,editor);
      if(request.action==='bind'){bound++;originalToken=reply.leaseToken;}
      if(request.action==='unbind')unbinds.push(request);
      return reply;
    },
    connect:()=>({...connection.clientPort,
      onDisconnect:{addListener:listener=>disconnectListeners.push(listener)},
      onMessage:{addListener:listener=>connection.clientPort.onMessage.addListener(message=>{
        if((message as {type?:unknown})?.type==='suppress-release-ack'){
          // Firefox queued the acknowledgement in the background. The
          // content side instead observes a broken acknowledgement path.
          for(const disconnected of disconnectListeners)disconnected();
          return;
        }
        listener(message);
      })},
    }),
  });
  await client.bindLease(claim);
  await assert.rejects(client.bindLease(claim),{code:'SCOPE_UNAVAILABLE'});
  assert.equal(bound,1);
  assert.deepEqual(unbinds.map(({leaseToken,release})=>({leaseToken,release})),[{leaseToken:originalToken,release:true}]);
  assert.equal(h.releaseCalls(),1);
  assert.equal(connection.isDisconnected(),true);
});


test('REM-R01 a successful background bind without acknowledged Port ownership retires only its exact token',async()=>{
  for(const fault of ['connect','register-send','register-ack','release-unconfirmed','rebind-connect'] as const){
    const h=harness();
    await h.activation.transition('activate',0,id,ack);
    const install=await h.store.get<string>('perch:installation-id');
    const instance=crypto.randomUUID(),origin='https://gateway.example';
    await h.store.set('perch:pairing',{schemaVersion:1,origin,browserInstallationId:install,
      pairingInstanceId:instance,adminCredential:'a'.repeat(64),executionCredential:'e'.repeat(64)});
    assert.equal((await h.send({type:PAIRING_APPROVAL_CHANNEL,action:'approve',requestId:id,
      expectedOrigin:origin,expectedInstanceId:instance},manager)).ok,true);
    const claim={workspaceId:'ws1',epoch:1,tabInstanceId:'tab',bindingRevision:1,leaseCredential:'q'.repeat(64)};
    const tokens:string[]=[],unbinds:{leaseToken:unknown;release:unknown}[]=[];
    const connections:ReturnType<typeof h.connect>[]=[];
    let recovery=false,reads=0;
    if(fault==='release-unconfirmed')h.setReleaseReply(()=>Response.json({ok:false}));
    const client=new BackgroundStateClient({...h.api.runtime,
      sendMessage:async message=>{
        const request=message as Record<string,unknown>;
        if(recovery&&request.op==='list'){
          reads++;
          if(reads===1)return {ok:false,requestId:request.requestId,code:'SCOPE_UNBOUND'};
        }
        const reply=await h.send(message,editor);
        if(request.action==='bind'&&reply.ok===true)tokens.push(reply.leaseToken as string);
        if(request.action==='unbind')unbinds.push({leaseToken:request.leaseToken,release:request.release});
        return reply;
      },
      connect:()=>{
        if(fault==='connect'||fault==='release-unconfirmed'||fault==='rebind-connect'&&recovery)
          throw Error('Synthetic Port creation failure');
        const connection=h.connect(LEASE_LIFECYCLE_CHANNEL,editor);
        connections.push(connection);
        if(fault==='register-send')return {...connection.clientPort,postMessage:()=>{throw Error('Synthetic registration send failure');}};
        if(fault!=='register-ack')return connection.clientPort;
        const disconnectListeners:Array<()=>void>=[];
        return {...connection.clientPort,
          onDisconnect:{addListener:listener=>disconnectListeners.push(listener)},
          onMessage:{addListener:listener=>connection.clientPort.onMessage.addListener(message=>{
            if((message as {type?:unknown})?.type==='register-ack'){
              // Host accepted the token; the content side lost its ACK.
              for(const disconnected of disconnectListeners)disconnected();
              return;
            }
            listener(message);
          })}};
      },
    });
    if(fault==='rebind-connect'){
      await client.bindLease(claim);
      recovery=true;
      await assert.rejects(client.list(),{code:'SCOPE_UNAVAILABLE'});
      assert.equal(reads,1,'Failed rebind cannot retry the original scoped read');
      assert.equal(tokens.length,2);
      assert.notEqual(tokens[0],tokens[1]);
    }else{
      await assert.rejects(client.bindLease(claim),{code:fault==='release-unconfirmed'?'LEASE_RELEASE_UNCONFIRMED':'SCOPE_UNAVAILABLE'});
      assert.equal(tokens.length,1);
    }
    assert.deepEqual(unbinds,[{leaseToken:tokens.at(-1),release:true}],fault);
    assert.equal(h.releaseCalls(),1,fault);
    assert.ok(connections.every(connection=>connection.isDisconnected()),fault);
    const scoped=await h.send({type:'PERCH_EXTENSION_STORE_V1',requestId:crypto.randomUUID(),op:'list',scopeRequired:true});
    assert.equal(scoped.code,'SCOPE_UNBOUND',fault);
  }
});
