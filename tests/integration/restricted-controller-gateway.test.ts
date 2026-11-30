import test from 'node:test';
import assert from 'node:assert/strict';
import {createCapacityHarness,type CapacityFixture} from './gateway-capacity-harness.js';
import {issueSyntheticToken,syntheticMcp,developmentFixtureFlags} from '../fixtures/optimization-client.js';
import {digest} from '../../apps/extension/src/native-types.js';
import {NativeAdapter} from '../../apps/extension/src/adapter.js';
import {BrowserController} from '../../apps/extension/src/controller.js';
import {GatewayTransport} from '../../apps/extension/src/transport.js';
import {MemoryStore} from '../../apps/extension/src/storage.js';
import {BackgroundStateClient,type ExtensionSender} from '../../apps/extension/src/state-broker.js';
import {installPrivilegedExtensionServices,type PrivilegedBrowser} from '../../apps/extension/src/background-runtime.js';
import {DOCUMENT_PING_MESSAGE,PAIRING_APPROVAL_CHANNEL} from '../../apps/extension/src/protocol.js';
import {executeDevelopment} from '../../apps/extension/src/development-v2.js';
import {executeCompute} from '../../apps/extension/src/compute.js';
import {encodeTarget} from '../../packages/contracts/src/target.js';

for(const profile of ['COMPUTE','WRITE_SOURCE','COMPUTE_WRITE'] as const)
test(profile+'-only XPI controller executes exact admitted work through SDK without source authority',{timeout:60000},async()=>{
 const installationId=crypto.randomUUID(),pairingInstanceId=crypto.randomUUID();
 const h=await createCapacityHarness(0,developmentFixtureFlags,{installationId});
 const store=new MemoryStore();
 const id='perch-mcp@neb963.local',url='https://perchance.org/restricted-fixture#edit';
 const sender:ExtensionSender={id,frameId:0,documentId:crypto.randomUUID(),documentLifecycle:'active',url,origin:'https://perchance.org',tab:{id:7,url}};
 const listeners:((message:unknown,sender:ExtensionSender)=>Promise<unknown>|undefined)[]=[];
 const privateCalls:{action:string;ok:boolean;code?:string}[]=[];
 let losePublicationAck=false;
 const dispatch=async(message:unknown,from:ExtensionSender)=>{
   for(const listener of listeners){const reply=listener(message,from);if(reply!==undefined){
     const response=await reply;
     const row=message as {op?:string;value?:{action?:string}};
     if(row.op==='compute_private'){
       const result=response as {ok?:boolean;code?:string};
       privateCalls.push({action:String(row.value?.action),ok:result.ok===true,code:result.code});
       if(losePublicationAck&&row.value?.action==='publish'&&result.ok===true){
         losePublicationAck=false;
         throw Error('fixture lost successful privileged publication response');
       }
     }
     return response;
   }}
   throw Error('No fixture background listener');
 };
 const api:PrivilegedBrowser={
   runtime:{id,getURL:path=>'moz-extension://fixture/'+path,onMessage:{addListener:handler=>listeners.push(handler)},sendMessage:message=>dispatch(message,sender)},
   tabs:{get:async()=>({id:7,url}),query:async()=>[],captureTab:async()=>{throw Error('Unexpected capture');},
     sendMessage:async(tabId,message,options)=>{
       assert.equal(tabId,7);assert.equal(options.documentId,sender.documentId);
       const request=message as {type:string;requestId:string};assert.equal(request.type,DOCUMENT_PING_MESSAGE);
       return {ok:true,requestId:request.requestId,origin:'https://perchance.org'};
     }},
 };
 const fetcher=((url:Parameters<typeof fetch>[0],init?:Parameters<typeof fetch>[1])=>h.mf.dispatchFetch(String(url),init as never)) as unknown as typeof fetch;
 let controller:BrowserController|undefined;
 try{
   await store.set('perch:installation-id',installationId);
   await store.set('perch:pairing',{...h.syntheticPairing(),pairingInstanceId});
   const activation=installPrivilegedExtensionServices(api,store,undefined,fetcher);
   await activation.transition('activate',0,crypto.randomUUID(),{legacyUserscriptStopped:true,existingEffectsReconciled:true,freshPairingAccepted:true});
   const approval=await dispatch({type:PAIRING_APPROVAL_CHANNEL,action:'approve',requestId:crypto.randomUUID(),expectedOrigin:'https://capacity.test',expectedInstanceId:pairingInstanceId},{id,frameId:0,url:api.runtime.getURL('manager.html')});
   assert.equal((approval as {ok:boolean}).ok,true,JSON.stringify(approval));
   const permissions=profile==='COMPUTE_WRITE'?['COMPUTE','WRITE_SOURCE']:[profile];
   const connector=await h.request('/api/v1/admin/connectors',{expectedRevision:(await h.get('/api/v1/admin/state')).revision,label:'Restricted',permissionCeiling:permissions});
   const w=await h.request('/api/v1/admin/workspaces',{label:'Restricted',contractVersion:2,connectorId:connector.id,expectedConnectorRevision:connector.revision,permissions});
   const binding={generatorId:'restricted-fixture',slug:'restricted-fixture',draftId:'',browserInstallationId:installationId};
   const rebind=await h.executionRequest('/api/v1/tab/rebind-proof',{workspaceId:w.id,expectedRevision:w.revision,binding,tabInstanceId:'restricted-fixture',adapterVersion:'2'});
   const bound=await h.request('/api/v1/admin/workspaces/'+w.id+'/rebind',{expectedRevision:w.revision,expectedConnectorRevision:connector.revision,binding,bindingProof:rebind.proof});
   const client=new BackgroundStateClient(api.runtime);
   const transport=new GatewayTransport(client,fetcher);
   await transport.initialize();
   const adapter=new NativeAdapter({
     app:{data:{generator:{id:binding.generatorId,name:binding.slug}}},
     modelTextEditor:{state:{readOnly:false},getValue:()=> 'private fixture source',setValue:()=>{throw Error('Unexpected mutation');}},
     outputTemplateEditor:{state:{readOnly:false},getValue:()=>'',setValue:()=>{throw Error('Unexpected mutation');}},
     srcState:{ready:async()=>undefined,idle:async()=>undefined,getDraftId:()=>'',list:()=>[],readFile:()=>{throw Error('Unexpected asset read');},writeFile:()=>{throw Error('Unexpected mutation');},deleteFile:()=>{throw Error('Unexpected mutation');}},
     __editorReady:true,__draftChoiceSettled:true,currentInterfaceMode:'edit',
     aiAgentActivityState:()=>({active:false,unknown:false,reason:''}),__aiGeneratorGuard:{blocked:()=>false},
   });
   // Real QuickJS engine and development execution, in a synthetic host rather
   // than the packaged dedicated Firefox Worker (which is a separate gate).
   controller=new BrowserController(adapter,client,transport,{supports:name=>name===(profile==='WRITE_SOURCE'?'write':'execute_js'),call:async()=>{throw Error('Unexpected retired tool');},callDevelopment:context=>executeDevelopment(context,{execute:executeCompute})},()=>{},undefined,undefined,client);
   await controller.attach(bound);
   assert.equal(controller.diagnostics().connection,'connected');
   assert.equal(controller.diagnostics().sourceReadback.code,'SCOPE_DENIED');
   const f:CapacityFixture={workspaceId:String(w.id),agentId:String(connector.id),binding,lease:{},props:{},permissions};
   const token=await issueSyntheticToken(h,f);
   const target=encodeTarget({workspaceId:f.workspaceId,assignmentGeneration:Number(bound.assignmentGeneration),bindingGeneration:Number(bound.bindingGeneration)});
   if(profile==='COMPUTE_WRITE'){
     const operationKey='k2.'+Date.now()+'.'+crypto.randomUUID();
     const args={target,operationKey,js:'await fs.writeTextFile("scratch/restricted.txt", "private result"); return 42;',
       access:{write:['scratch/restricted.txt']},waitMs:10000};
     const admitted=await syntheticMcp(h,f,token,'execute_js',args);
     const final=admitted.phase==='SUCCEEDED'?admitted:await syntheticMcp(h,f,token,'operation_status',{target,operationKey,waitMs:10000});
     assert.equal(final.phase,'SUCCEEDED',JSON.stringify({final,controller:controller.diagnostics(),privateCalls,rootPresent:(await store.list()).some(k=>k.endsWith(':root:local'))}));
     assert.equal(final.effectState,'KNOWN');
     const {BoundObjectStore,resolveBindingStorage}=await import('../../apps/extension/src/binding-storage.js');
     const root=(await store.list()).find(k=>k.endsWith(':root:local'));
     assert.ok(root);
     const epoch=Number(root.split(':epoch:')[1]!.split(':')[0]);
     const scope=await resolveBindingStorage({workspaceId:f.workspaceId,installationId,assignmentGeneration:Number(bound.assignmentGeneration),
       bindingGeneration:Number(bound.bindingGeneration),epoch,generatorId:binding.generatorId,draftId:''},()=>undefined,true);
     const view=await new BoundObjectStore(store,scope,64*1024*1024).localView();
     assert.equal(new TextDecoder().decode(await view.read('scratch/restricted.txt')),'private result');
     assert.equal(view.files.length,1);
     const receipt=(final.data as {data:{result:unknown;filesWritten:string[];effects:{kind:string;paths:string[];revision:string;outcome:string}[]}}).data;
     assert.equal(receipt.result,42);
     assert.deepEqual(receipt.filesWritten,['scratch/restricted.txt']);
     assert.deepEqual(receipt.effects,[{kind:'files',paths:['scratch/restricted.txt'],revision:view.revision.value,outcome:'verified'}]);
     await assert.rejects(client.get(root));
     assert.ok(!(await client.list()).includes(root));
     assert.equal((await syntheticMcp(h,f,token,'execute_js',args)).operationId,final.operationId);
     assert.equal((await new BoundObjectStore(store,scope,64*1024*1024).localView()).revision.value,view.revision.value);
     const batchKey='k2.'+Date.now()+'.'+crypto.randomUUID();
     const batchArgs={target,operationKey:batchKey,waitMs:10000,actions:[
       {tool:'execute_js',args:{js:'return 7;',access:{}}},
       {tool:'execute_js',args:{js:'await fs.writeTextFile("scratch/batch-a.txt", "a");',access:{write:['scratch/batch-a.txt']}}},
       {tool:'execute_js',args:{js:'await fs.writeTextFile("scratch/batch-b.txt", "b");',access:{write:['scratch/batch-b.txt']}}}]};
     const batchFirst=await syntheticMcp(h,f,token,'batch',batchArgs);
     const batchFinal=batchFirst.phase==='SUCCEEDED'?batchFirst:await syntheticMcp(h,f,token,'operation_status',{target,operationKey:batchKey,waitMs:10000});
     assert.equal(batchFinal.phase,'SUCCEEDED',JSON.stringify(batchFinal));
     assert.equal(batchFinal.effectState,'KNOWN');
     const batchView=await new BoundObjectStore(store,scope,64*1024*1024).localView();
     assert.equal(new TextDecoder().decode(await batchView.read('scratch/batch-a.txt')),'a');
     assert.equal(new TextDecoder().decode(await batchView.read('scratch/batch-b.txt')),'b');
     assert.equal((await syntheticMcp(h,f,token,'batch',batchArgs)).operationId,batchFinal.operationId);
     assert.equal((await new BoundObjectStore(store,scope,64*1024*1024).localView()).revision.value,batchView.revision.value);
     // Inject transport failure only after the privileged publisher has committed.
     // The SDK must not report a known rejection or replay the operation.
     losePublicationAck=true;
     const uncertainKey='k2.'+Date.now()+'.'+crypto.randomUUID();
     const uncertainArgs={target,operationKey:uncertainKey,js:'await fs.writeTextFile("scratch/restricted.txt", "committed without acknowledgement");',
       access:{write:['scratch/restricted.txt']},waitMs:10000};
     const first=await syntheticMcp(h,f,token,'execute_js',uncertainArgs);
     const uncertain=first.phase==='UNKNOWN'?first:await syntheticMcp(h,f,token,'operation_status',{target,operationKey:uncertainKey,waitMs:10000});
     assert.equal(uncertain.phase,'UNKNOWN',JSON.stringify(uncertain));
     assert.equal(uncertain.effectState,'UNKNOWN');
     assert.equal(losePublicationAck,false);
     const committed=await new BoundObjectStore(store,scope,64*1024*1024).localView();
     assert.equal(new TextDecoder().decode(await committed.read('scratch/restricted.txt')),'committed without acknowledgement');
     assert.notEqual(committed.revision.value,view.revision.value);
     assert.equal((await syntheticMcp(h,f,token,'execute_js',uncertainArgs)).operationId,uncertain.operationId);
     assert.equal((await new BoundObjectStore(store,scope,64*1024*1024).localView()).revision.value,committed.revision.value);
     assert.equal(privateCalls.filter(call=>call.action==='publish'&&call.ok).length,4);
     await assert.rejects(client.get(root));
     return;
   }
   if(profile==='WRITE_SOURCE'){
     const run=async(args:Record<string,unknown>)=>{
       const operationKey='k2.'+Date.now()+'.'+crypto.randomUUID();
       const request={target,operationKey,waitMs:10000,...args};
       const first=await syntheticMcp(h,f,token,'write',request);
       const result=first.phase==='SUCCEEDED'?first:await syntheticMcp(h,f,token,'operation_status',{target,operationKey,waitMs:10000});
       assert.equal(result.phase,'SUCCEEDED',JSON.stringify({result,controller:controller!.diagnostics()}));
       assert.equal((await syntheticMcp(h,f,token,'write',request)).operationId,result.operationId);
       return (result.data as {data:Record<string,unknown>}).data;
     };
     const bytes=new TextEncoder().encode('abc');
     const begun=await run({mode:'start',path:'scratch/restricted.txt',totalBytes:bytes.length,
       sha256:await digest(bytes),encoding:'utf8',ifAbsent:true});
     assert.equal(begun.offset,0);
     const transferId=String(begun.transferId);
     assert.match(transferId,/^[a-f0-9-]{36}$/);
     assert.deepEqual(await run({mode:'chunk',transferId,offset:0,data:'YWJj'}),{offset:3});
     const keys=await store.list(),stageKey=keys.find(k=>k.endsWith(':transfer:'+transferId+':meta'));
     assert.ok(stageKey);
     assert.equal(await store.get(stageKey!.replace(/:meta$/,':chunk:0')),'YWJj');
     await assert.rejects(()=>client.get(stageKey!));
     assert.ok(!(await client.list()).includes(stageKey!));
     const denied=await h.mf.dispatchFetch('https://capacity.test/mcp/'+f.agentId,{method:'POST',
       headers:{Authorization:'Bearer '+token,'Content-Type':'application/json',Accept:'application/json, text/event-stream',
         'MCP-Protocol-Version':'2025-11-25'},
       body:JSON.stringify({jsonrpc:'2.0',id:crypto.randomUUID(),method:'tools/call',params:{name:'write',
         arguments:{target,operationKey:'k2.'+Date.now()+'.'+crypto.randomUUID(),mode:'commit',transferId,waitMs:0}}})});
     const rejected=await denied.json() as {result:{isError:boolean;structuredContent:{error?:{code:string}}}};
     assert.equal(rejected.result.isError,true);
     assert.equal(rejected.result.structuredContent.error?.code,'SCOPE_DENIED');
     assert.deepEqual(await run({mode:'abort',transferId}),{aborted:true});
     assert.equal((await store.get<{state:string}>(stageKey!))?.state,'ABORTED');
     assert.ok(!(await store.list()).some(k=>k.endsWith(':root:local')));
     return;
   }
   const operationKey='k2.'+Date.now()+'.'+crypto.randomUUID();
   const args={target,operationKey,js:'return 6*7;',access:{},waitMs:10000};
   const admitted=await syntheticMcp(h,f,token,'execute_js',args);
   const final=admitted.phase==='SUCCEEDED'?admitted:await syntheticMcp(h,f,token,'operation_status',{target,operationKey,waitMs:10000});
   assert.equal(final.phase,'SUCCEEDED',JSON.stringify({final,controller:controller.diagnostics()}));
   assert.equal(final.effectState,'NONE');
   const key=(await store.list()).find(k=>k.endsWith(':operation:'+final.operationId));
   assert.ok(key);
   let row:Record<string,unknown>|undefined;
   for(let i=0;i<100;i++){
     row=await store.get<Record<string,unknown>>(key);
     if(typeof row?.gatewayAcceptedAt==='number')break;
     await new Promise(resolve=>setTimeout(resolve,20));
   }
   assert.equal(row?.status,'SUCCEEDED');
   assert.equal(((row?.result as {data:{result:unknown}}).data).result,42);
   assert.equal(typeof row?.gatewayAcceptedAt,'number');
   const privateKey=key.replace(/:operation:[^:]+$/,':root:local');
   await store.set(privateKey,{private:'not visible'});
   await assert.rejects(client.get(privateKey),/authority|denied|SCOPE_DENIED/i);
   assert.ok(!(await client.list()).includes(privateKey));
   assert.equal((await syntheticMcp(h,f,token,'execute_js',args)).operationId,final.operationId);
   // Exercise the actual controller -> privileged journal -> Gateway path
   // for both a completed batch and a rejected child with skipped successors.
   // No source permission, native mutation or simulated journal shortcut.
   const batchAction=(id:string,js:string)=>({id,tool:'execute_js',args:{js,access:{}}});
   const runBatch=async(actions:ReturnType<typeof batchAction>[])=>{
     const operationKey='k2.'+Date.now()+'.'+crypto.randomUUID();
     const args={target,operationKey,actions,waitMs:10000};
     const first=await syntheticMcp(h,f,token,'batch',args);
     const result=['SUCCEEDED','REJECTED','CANCELLED','PARTIAL','UNKNOWN'].includes(String(first.phase))
       ? first:await syntheticMcp(h,f,token,'operation_status',{target,operationKey,waitMs:10000});
     const journalKey=(await store.list()).find(k=>k.endsWith(':operation:'+result.operationId));
     assert.ok(journalKey,JSON.stringify(result));
     let row:Record<string,unknown>|undefined;
     for(let i=0;i<100;i++){
       row=await store.get<Record<string,unknown>>(journalKey);
       if(typeof row?.gatewayAcceptedAt==='number')break;
       await new Promise(resolve=>setTimeout(resolve,20));
     }
     assert.equal(row?.status,result.phase,JSON.stringify(result));
     assert.equal(typeof row?.gatewayAcceptedAt,'number');
     assert.equal(result.effectState,'NONE');
     const steps=row?.steps as {index:number;stepId:string;id:string;tool:string;status:string;effectState:string}[];
     assert.deepEqual(steps.map(s=>[s.index,s.stepId,s.id,s.tool,s.effectState]),
       actions.map((a,i)=>[i,result.operationId+':'+i,a.id,'execute_js','NONE']));
     assert.equal((await syntheticMcp(h,f,token,'batch',args)).operationId,result.operationId);
     return {result,steps,row};
   };
   const completed=await runBatch([batchAction('first','return 7;'),batchAction('second','return 11;')]);
   assert.equal(completed.result.phase,'SUCCEEDED');
   assert.deepEqual(completed.steps.map(s=>s.status),['SUCCEEDED','SUCCEEDED']);
   const completedReceipt=completed.row?.result as {data:{steps:{result:{result:unknown}}[]}};
   assert.deepEqual(completedReceipt.data.steps.map(s=>s.result.result),[7,11]);
   const rejected=await runBatch([batchAction('first','return 13;'),batchAction('failure','throw new Error("synthetic child failure");'),
     batchAction('skipped','throw new Error("must not execute");')]);
   assert.equal(rejected.result.phase,'REJECTED');
   assert.deepEqual(rejected.steps.map(s=>s.status),['SUCCEEDED','REJECTED','SKIPPED']);
   const rejectedReceipt=rejected.row?.result as {data:{skipped:number;steps:{status:string}[]}};
   assert.equal(rejectedReceipt.data.skipped,1);
   assert.deepEqual(rejectedReceipt.data.steps.map(s=>s.status),['SUCCEEDED','REJECTED','SKIPPED']);

 }finally{await controller?.pause();await h.close();}
});
