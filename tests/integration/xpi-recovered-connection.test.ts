import test from "node:test";
import assert from "node:assert/strict";
import {createCapacityHarness} from "./gateway-capacity-harness.js";
import {issueSyntheticToken,syntheticMcp,type Harness} from "../fixtures/optimization-client.js";
import {BackgroundGatewayClient} from "../../apps/extension/src/gateway-control.js";
import {BrowserController} from "../../apps/extension/src/controller.js";
import {MemoryStore} from "../../apps/extension/src/storage.js";
import {NativeAdapter} from "../../apps/extension/src/adapter.js";
import {digest} from "../../apps/extension/src/native-types.js";
import {installPrivilegedExtensionServices,type PrivilegedBrowser} from "../../apps/extension/src/background-runtime.js";
import {BackgroundStateClient,type ExtensionSender} from "../../apps/extension/src/state-broker.js";
import {PAIRING_APPROVAL_CHANNEL,PAIRING_SETUP_CHANNEL,DOCUMENT_PING_MESSAGE} from "../../apps/extension/src/protocol.js";

test("recovered XPI: real gateway, privileged document broker, exact lease admission, OAuth/MCP handshake and local write",{timeout:60000},async()=>{
  const origin="https://capacity.test",admin="/api/v1/admin";
  const recoverySecret="synthetic-recovery-".padEnd(64,"r");
  const h=await createCapacityHarness(0,{
    RECOVERY_SECRET:recoverySecret,DEVELOPMENT_CONTRACT_V2_ENABLED:"true",
    DEVELOPMENT_CONTRACT_V2_EXECUTION_ENABLED:"true",BINARY_PAYLOADS_ENABLED:"true",
  });
  const durable=new MemoryStore({atomicBindingRoots:true});
  const listeners:Array<(raw:unknown,sender:ExtensionSender)=>Promise<unknown>|undefined>=[];
  const manager:ExtensionSender={id:"perch-mcp@neb963.local",frameId:0,
    url:"moz-extension://fixture/manager.html",origin:"moz-extension://fixture"};
  const editor:ExtensionSender={id:manager.id,frameId:0,
    documentId:"77777777-7777-4777-8777-777777777777",
    tab:{id:31,url:"https://perchance.org/fixture#edit"},
    url:"https://perchance.org/fixture#edit",origin:"https://perchance.org",documentLifecycle:"active"};
  const send=async(raw:unknown,sender=editor):Promise<Record<string,any>>=>{
    for(const handler of listeners){
      const result=handler(raw,sender);
      if(result!==undefined)return await result as Record<string,any>;
    }
    throw new Error("No privileged handler accepted the message");
  };
  const api:PrivilegedBrowser={
    runtime:{id:manager.id!,getURL:path=>"moz-extension://fixture/"+path,
      onMessage:{addListener:f=>{listeners.push(f);}},sendMessage:raw=>send(raw)},
    tabs:{get:async id=>({id,url:editor.url}),query:async()=>[{id:31,url:editor.url}],
      sendMessage:async(id,raw,options)=>{
        assert.equal(id,31);assert.equal(options.documentId,editor.documentId);
        const msg=raw as {type:string;requestId:string};
        assert.equal(msg.type,DOCUMENT_PING_MESSAGE);
        return {ok:true,requestId:msg.requestId,origin:editor.origin};
      },
      captureTab:async()=>{throw new Error("No capture in this fixture");}},
  };
  const fetcher=((url:Parameters<typeof fetch>[0],init?:Parameters<typeof fetch>[1])=>
    h.mf.dispatchFetch(String(url),init as never)) as unknown as typeof fetch;
  const activation=installPrivilegedExtensionServices(api,durable,undefined,fetcher);
  const store=new BackgroundStateClient(api.runtime);
  const transport=new BackgroundGatewayClient(api.runtime);
  const adapter=new NativeAdapter({
    app:{data:{generator:{id:"fixture-generator",name:"fixture"}}},
    modelTextEditor:{state:{readOnly:false},getValue:()=>"output = original",setValue:()=>assert.fail("Unexpected native mutation")},
    outputTemplateEditor:{state:{readOnly:false},getValue:()=>"<p>[output]</p>",setValue:()=>assert.fail("Unexpected native mutation")},
    srcState:{ready:async()=>undefined,idle:async()=>undefined,getDraftId:()=>"",list:()=>[],
      readFile:()=>new Uint8Array(),writeFile:()=>assert.fail("Unexpected native mutation"),deleteFile:()=>assert.fail("Unexpected native mutation")},
    __editorReady:true,__draftChoiceSettled:true,currentInterfaceMode:"edit",
    aiAgentActivityState:()=>({active:false,unknown:false,reason:""}),__aiGeneratorGuard:{blocked:()=>false},
  });
  const controller=new BrowserController(adapter,store,transport,undefined,undefined,undefined,undefined,store);
  try{
    await activation.transition("activate",0,crypto.randomUUID(),{
      legacyUserscriptStopped:true,existingEffectsReconciled:true,freshPairingAccepted:true});
    await transport.initialize();
    await transport.recover(origin,recoverySecret);
    const installation=await transport.installationId();
    const status=()=>send({type:PAIRING_SETUP_CHANNEL,action:"status",requestId:crypto.randomUUID()});
    assert.equal((await status()).approved,false);
    const hash=await digest(JSON.stringify([origin,installation]));
    await assert.rejects(store.operatorTransition(hash,{action:'retain',receipt:{key:crypto.randomUUID(),
      action:'rebind',workspaceId:'fixture'}}),/approval|approve/i);
    const view=(await send({type:PAIRING_APPROVAL_CHANNEL,action:"status",requestId:crypto.randomUUID()},manager)).view;
    assert.equal(view.origin,origin);
    const approval=await send({type:PAIRING_APPROVAL_CHANNEL,action:"approve",requestId:crypto.randomUUID(),
      expectedOrigin:origin,expectedInstanceId:view.pairingInstanceId},manager);
    assert.equal(approval.ok,true,JSON.stringify(approval));
    assert.equal((await status()).approved,true);
    const get=async(path:string)=>await transport.request("GET",path) as Record<string,unknown>;
    const request=async(path:string,body:unknown,_credential?:string,method="POST",idempotencyKey?:string)=>
      await transport.request(method,path,body,{idempotencyKey}) as Record<string,unknown>;
    const recovered={...h,get,request} satisfies Harness;
    const state=await get(admin+"/state");
    await request(admin+"/pause",{expectedRevision:state.policyRevision,paused:false});
    const connector=await request(admin+"/connectors",{expectedRevision:(await get(admin+"/state")).revision,label:"ChatGPT"});
    const workspace=await request(admin+"/workspaces",{contractVersion:2,label:"Recovered editor",
      connectorId:connector.id,expectedConnectorRevision:connector.revision});
    const binding={...await adapter.identity(),browserInstallationId:installation};
    const wpath=admin+"/workspaces/"+workspace.id;
    const proof=await transport.tab("/api/v1/tab/rebind-proof",{workspaceId:workspace.id,
      expectedRevision:workspace.revision,binding,tabInstanceId:controller.tabInstanceId,adapterVersion:"2"}) as {proof:string};
    const key=crypto.randomUUID();
    const receipt={key,workspaceId:String(workspace.id),action:"rebind"};
    await store.operatorTransition(hash,{action:'retain',receipt});
    assert.deepEqual(await store.operatorTransition(hash,{action:'list'}),[receipt]);
    const liveConnector=await get(admin+"/agents/"+connector.id);
    const bound=await request(wpath+"/rebind",{expectedRevision:workspace.revision,
      expectedConnectorRevision:liveConnector.revision,binding,bindingProof:proof.proof},undefined,"POST",key);
    await store.operatorTransition(hash,{action:'retire',id:key});
    assert.deepEqual(await store.operatorTransition(hash,{action:'list'}),[]);
    await store.operatorStop(hash,String(workspace.id),'stop');
    assert.equal(await store.operatorStop(hash,String(workspace.id),'read'),true);
    await store.operatorStop(hash,String(workspace.id),'clear');
    await controller.attach(bound);
    assert.equal(controller.diagnostics().connection,"connected",JSON.stringify(controller.diagnostics()));
    assert.equal(controller.diagnostics().leasePresent,true);
    const f={workspaceId:String(workspace.id),agentId:String(connector.id),binding,lease:{},props:{},permissions:[]};
    const token=await issueSyntheticToken(recovered,f);
    async function rpc(method:string,params?:unknown){
      const r=await h.mf.dispatchFetch(origin+"/mcp/"+f.agentId,{method:"POST",headers:{
        Authorization:"Bearer "+token,"Content-Type":"application/json",Accept:"application/json, text/event-stream",
        "MCP-Protocol-Version":"2025-11-25"},body:JSON.stringify({jsonrpc:"2.0",id:crypto.randomUUID(),method,params})});
      const body=await r.json() as {result?:any;error?:unknown};
      assert.equal(r.status,200,JSON.stringify(body));assert.ok(body.result,JSON.stringify(body));
      return body.result;
    }
    assert.ok((await rpc("initialize",{protocolVersion:"2025-11-25",capabilities:{},
      clientInfo:{name:"ChatGPT fixture",version:"1.0"}})).serverInfo?.name);
    assert.equal((await rpc("tools/list")).tools.length,19);
    const target="w2."+bound.id+"."+bound.assignmentGeneration+"."+bound.bindingGeneration;
    const operationKey="k2."+Date.now()+"."+crypto.randomUUID();
    const args={target,operationKey,files:[{path:"scratch/fixture.txt",encoding:"utf8",content:"fixture",ifAbsent:true}]};
    const admitted=await syntheticMcp(recovered,f,token,"write",args);
    assert.ok(admitted.operationId);
    let last:Record<string,unknown>={};
    for(let attempt=0;attempt<120;attempt++){
      last=await syntheticMcp(recovered,f,token,"operation_status",{target,operationKey});
      if(["SUCCEEDED","REJECTED","PARTIAL","UNKNOWN"].includes(String(last.phase)))break;
      await new Promise(resolve=>setTimeout(resolve,100));
    }
    assert.equal(last.phase,"SUCCEEDED",JSON.stringify({last,controller:controller.diagnostics()}));
    assert.equal((await syntheticMcp(recovered,f,token,"write",args)).operationId,admitted.operationId);
    const keys=await durable.list();
    assert.ok(keys.some(k=>k.includes(":binding-v2:")&&k.endsWith(":root:local")));
    await controller.pause();
    await store.operatorStop(hash,String(workspace.id),'stop');
    const reloaded=new BackgroundStateClient(api.runtime);
    assert.equal(await reloaded.operatorStop(hash,String(workspace.id),'read'),true);
    await reloaded.operatorStop(hash,String(workspace.id),'clear');
    await controller.attach(await get(wpath));
    assert.equal(controller.diagnostics().connection,"connected",JSON.stringify(controller.diagnostics()));
  }finally{await controller.pause();await h.close();}
});
