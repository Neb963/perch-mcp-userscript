import test from 'node:test';
import assert from 'node:assert/strict';
import {createCapacityHarness,type CapacityFixture} from './gateway-capacity-harness.js';
import {issueSyntheticToken,syntheticMcp,syntheticMcpResult,developmentFixtureFlags} from '../fixtures/optimization-client.js';
import {digest} from '../../apps/extension/src/native-types.js';
import {NativeAdapter} from '../../apps/extension/src/adapter.js';
import {BrowserController} from '../../apps/extension/src/controller.js';
import {BackgroundGatewayClient} from '../../apps/extension/src/gateway-control.js';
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
   const transport=new BackgroundGatewayClient(api.runtime);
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
   controller=new BrowserController(adapter,client,transport,{callDevelopment:context=>executeDevelopment(context,{execute:executeCompute})},()=>{},undefined,undefined,client);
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
     const {structuredContent:first,isError}=await syntheticMcpResult(h,f,token,'execute_js',uncertainArgs);
     assert.equal(isError,first.phase==='UNKNOWN',JSON.stringify(first));
     const uncertain=first.phase==='UNKNOWN'?first:await syntheticMcp(h,f,token,'operation_status',{target,operationKey:uncertainKey,waitMs:10000});
     assert.equal(uncertain.phase,'UNKNOWN',JSON.stringify(uncertain));
     assert.equal(uncertain.effectState,'UNKNOWN');
     assert.equal(losePublicationAck,false);
     const committed=await new BoundObjectStore(store,scope,64*1024*1024).localView();
     assert.equal(new TextDecoder().decode(await committed.read('scratch/restricted.txt')),'committed without acknowledgement');
     assert.notEqual(committed.revision.value,view.revision.value);
     assert.equal((await syntheticMcp(h,f,token,'execute_js',uncertainArgs,true)).operationId,uncertain.operationId);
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
   const runBatch=async(actions:ReturnType<typeof batchAction>[],expectedPhase:'SUCCEEDED'|'REJECTED')=>{
     const operationKey='k2.'+Date.now()+'.'+crypto.randomUUID();
     const args={target,operationKey,actions,waitMs:10000};
     const {structuredContent:first,isError}=await syntheticMcpResult(h,f,token,'batch',args);
     assert.equal(isError,expectedPhase==='REJECTED'&&first.phase===expectedPhase,JSON.stringify(first));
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
     assert.equal((await syntheticMcp(h,f,token,'batch',args,expectedPhase==='REJECTED')).operationId,result.operationId);
     return {result,steps,row};
   };
   const completed=await runBatch([batchAction('first','return 7;'),batchAction('second','return 11;')],'SUCCEEDED');
   assert.equal(completed.result.phase,'SUCCEEDED');
   assert.deepEqual(completed.steps.map(s=>s.status),['SUCCEEDED','SUCCEEDED']);
   const completedReceipt=completed.row?.result as {data:{steps:{result:{result:unknown}}[]}};
   assert.deepEqual(completedReceipt.data.steps.map(s=>s.result.result),[7,11]);
   const rejected=await runBatch([batchAction('first','return 13;'),batchAction('failure','throw new Error("synthetic child failure");'),
     batchAction('skipped','throw new Error("must not execute");')],'REJECTED');
   assert.equal(rejected.result.phase,'REJECTED');
   assert.deepEqual(rejected.steps.map(s=>s.status),['SUCCEEDED','REJECTED','SKIPPED']);
   const rejectedReceipt=rejected.row?.result as {data:{skipped:number;steps:{status:string}[]}};
   assert.equal(rejectedReceipt.data.skipped,1);
   assert.deepEqual(rejectedReceipt.data.steps.map(s=>s.status),['SUCCEEDED','REJECTED','SKIPPED']);

 }finally{await controller?.pause();await h.close();}
});

test('restricted controller publishes native/mixed execute_js and write-only page_eval/fetch_url/fetch_generator without READ_SOURCE',{timeout:60000},async()=>{
 const installationId=crypto.randomUUID(),pairingInstanceId=crypto.randomUUID();
 const h=await createCapacityHarness(0,developmentFixtureFlags,{installationId});
 const store=new MemoryStore();
 await store.set('perch:fetch-approved-hosts',['cdn.perchance.org']);
 const id='perch-mcp@neb963.local',url='https://perchance.org/restricted-write#edit';
 const sender:ExtensionSender={id,frameId:0,documentId:crypto.randomUUID(),documentLifecycle:'active',url,origin:'https://perchance.org',tab:{id:9,url}};
 const listeners:((message:unknown,sender:ExtensionSender)=>Promise<unknown>|undefined)[]=[];
 const publicationOrder:string[]=[];
 const dispatch=async(message:unknown,from:ExtensionSender)=>{
   const row=message as {op?:string;value?:{action?:string};command?:{path?:string;body?:{segment?:{kind:string}}}};
   const segment=row.command?.path==='/api/v1/tab/segment'?row.command.body?.segment:undefined;
   if(segment)publicationOrder.push(segment.kind);
   for(const listener of listeners){const reply=listener(message,from);if(reply!==undefined){
     const result=await reply;
     if(row.op==='write_private'&&(result as {ok?:boolean}).ok)publicationOrder.push(String(row.value?.action));
     return result;
   }}
   throw Error('No fixture background listener');
 };
 const api:PrivilegedBrowser={
   runtime:{id,getURL:path=>'moz-extension://fixture/'+path,onMessage:{addListener:handler=>listeners.push(handler)},sendMessage:message=>dispatch(message,sender)},
   tabs:{get:async()=>({id:9,url}),query:async()=>[],captureTab:async()=>{throw Error('Unexpected capture');},
     sendMessage:async(_tabId,message)=>{const req=message as {requestId:string};return {ok:true,requestId:req.requestId,origin:'https://perchance.org'};}},
 };
 const fetcher=((url:Parameters<typeof fetch>[0],init?:Parameters<typeof fetch>[1])=>h.mf.dispatchFetch(String(url),init as never)) as unknown as typeof fetch;
 const publicId='b95e4473dace29730b4433ad33b4c64c';
 const {JSDOM}=await import('jsdom');
 const dom=new JSDOM(`<iframe id="outputIframeEl" src="https://${publicId}.perchance.org/restricted-write"></iframe>`,{url:'https://perchance.org/restricted-write#edit'});
 const frame=dom.window.document.querySelector('#outputIframeEl')! as unknown as HTMLIFrameElement;
 let modelText='initial main',templateText='<p>initial</p>',throwNativeSetter=false,generation:string|null=null,epoch=0,sourceReads=0;
 const srcMap=new Map<string,Uint8Array>();
 const page:Record<string,unknown>={
   generatorPublicId:publicId,
   app:{data:{generator:{id:'restricted-write',name:'restricted-write'}}},
   modelTextEditor:{state:{readOnly:false},getValue:()=>{sourceReads++;return modelText;},setValue:(v:string)=>{if(throwNativeSetter)throw Error('native setter fault');modelText=v;}},
   outputTemplateEditor:{state:{readOnly:false},getValue:()=>templateText,setValue:(v:string)=>{templateText=v;}},
   hardReloadOutputIframe:async()=>{generation=/generation:"([^"]+)"/.exec(String(page.__aiAgentPreambleJs))?.[1]??null;epoch++;},
   srcState:{ready:async()=>undefined,idle:async()=>undefined,getDraftId:()=>'',
     list:()=>{sourceReads++;return [...srcMap.keys()].sort();},
     readFile:(k:string)=>{sourceReads++;return srcMap.get(k)?.slice();},
     writeFile:(k:string,b:Uint8Array)=>{srcMap.set(k,b.slice());},
     deleteFile:(k:string)=>{srcMap.delete(k);},
     manifestForIframe:()=>Object.fromEntries([...srcMap.entries()].map(([k,v])=>[k,{key:k,size:v.length}])),
     hasPending:()=>false},
   __editorReady:true,__draftChoiceSettled:true,currentInterfaceMode:'edit',
   aiAgentActivityState:()=>({active:false,unknown:false,reason:''}),__aiGeneratorGuard:{blocked:()=>false},
 };
 const adapter=new NativeAdapter(page as never);
 const {DevelopmentPreview}=await import('../../apps/extension/src/development-preview.js');
 frame.contentWindow!.postMessage=((req:Record<string,unknown>)=>{
   queueMicrotask(async()=>{
     const isDiag=String(req.js).startsWith('return (() => { const p=document.__perchanceInternal');
     const panelHash=await digest(JSON.stringify(['restricted-write',modelText,templateText]));
     const srcHash=await digest(JSON.stringify([...srcMap.entries()].sort(([a],[b])=>a<b?-1:a>b?1:0).map(([k,v])=>[k,k])));
     const payload=isDiag?{receipt:{revision:panelHash,srcRevision:srcHash,epoch,srcHasPending:false,srcChangedDuringRender:false},
       generation,consoleOutput:[],errors:[],warnings:[],preambleRan:!!generation}
       :req.js==='return 6 * 7;'?42:'data:text/plain;base64,ZXZhbC1vayE=';
     dom.window.dispatchEvent(new dom.window.MessageEvent('message',{source:frame.contentWindow as unknown as Window,
       origin:`https://${publicId}.perchance.org`,data:{type:'evaluateJsResponse',callerId:req.callerId,result:payload,error:null}}));
   });
 }) as Window['postMessage'];
 let preview:InstanceType<typeof DevelopmentPreview>|undefined;
 const toolRequests:string[]=[];
 const toolFetch=(async(urlInput:Parameters<typeof fetch>[0],init?:Parameters<typeof fetch>[1])=>{
   const raw=String(urlInput);
   toolRequests.push(raw);
   if(raw==='https://cdn.perchance.org/data.txt')
     return new Response(init?.method==='POST'?'posted:'+(init.body??''):'fetched-scratch',{status:200,headers:{'Content-Type':'text/plain'}});
   if(raw==='https://cdn.perchance.org/src.txt')
     return new Response('fetched-src',{status:200,headers:{'Content-Type':'text/plain'}});
   if(raw==='https://perchance.org/api/getGeneratorPageData')
     return new Response(JSON.stringify({generator:{id:'g-pub',name:'public-demo',modelText:'pub\n  item',outputTemplate:'<p>pub</p>',srcManifest:{}}}),
       {status:200,headers:{'Content-Type':'application/json'}});
   throw Error('Unexpected fetch URL: '+raw);
 }) as unknown as typeof fetch;
 let controller:BrowserController|undefined;
 try{
   await store.set('perch:installation-id',installationId);
   await store.set('perch:pairing',{...h.syntheticPairing(),pairingInstanceId});
   const activation=installPrivilegedExtensionServices(api,store,undefined,fetcher);
   await activation.transition('activate',0,crypto.randomUUID(),{legacyUserscriptStopped:true,existingEffectsReconciled:true,freshPairingAccepted:true});
   const approval=await dispatch({type:PAIRING_APPROVAL_CHANNEL,action:'approve',requestId:crypto.randomUUID(),expectedOrigin:'https://capacity.test',expectedInstanceId:pairingInstanceId},{id,frameId:0,url:api.runtime.getURL('manager.html')});
   assert.equal((approval as {ok:boolean}).ok,true);
   const permissions=['COMPUTE','WRITE_SOURCE','PREVIEW_CONTROL','PREVIEW_EXECUTE','FETCH_PUBLIC','FETCH_POST'];
   const connector=await h.request('/api/v1/admin/connectors',{expectedRevision:(await h.get('/api/v1/admin/state')).revision,label:'WriteOnlyAll',permissionCeiling:permissions});
   const w=await h.request('/api/v1/admin/workspaces',{label:'WriteOnlyAll',contractVersion:2,connectorId:connector.id,expectedConnectorRevision:connector.revision,permissions});
   const binding={generatorId:'restricted-write',slug:'restricted-write',draftId:'',browserInstallationId:installationId};
   const rebind=await h.executionRequest('/api/v1/tab/rebind-proof',{workspaceId:w.id,expectedRevision:w.revision,binding,tabInstanceId:'restricted-write',adapterVersion:'2'});
   const bound=await h.request('/api/v1/admin/workspaces/'+w.id+'/rebind',{expectedRevision:w.revision,expectedConnectorRevision:connector.revision,binding,bindingProof:rebind.proof});
   const client=new BackgroundStateClient(api.runtime);
   const transport=new BackgroundGatewayClient(api.runtime);
   await transport.initialize();
   controller=new BrowserController(adapter,client,transport,{callDevelopment:context=>executeDevelopment({
     ...context,additional:(name,args,scope,stepIndex)=>{
       preview??=new DevelopmentPreview(page,dom.window.document,async()=>(await adapter.snapshot()).revision);
       return preview.run(name,args,context,scope,stepIndex);
     },
   },{execute:executeCompute},toolFetch)},()=>{},undefined,undefined,client);
   await controller.attach(bound);
   const f:CapacityFixture={workspaceId:String(w.id),agentId:String(connector.id),binding,lease:{},props:{},permissions};
   const token=await issueSyntheticToken(h,f);
   const target=encodeTarget({workspaceId:f.workspaceId,assignmentGeneration:Number(bound.assignmentGeneration),bindingGeneration:Number(bound.bindingGeneration)});
   const callTool=async(tool:string,extra:Record<string,unknown>,expectedPhase:'SUCCEEDED'|'UNKNOWN'='SUCCEEDED')=>{
     const operationKey='k2.'+Date.now()+'.'+crypto.randomUUID();
     const args={target,operationKey,waitMs:10000,...extra};
     const {structuredContent:first,isError}=await syntheticMcpResult(h,f,token,tool,args);
     assert.equal(isError,expectedPhase==='UNKNOWN'&&first.phase===expectedPhase,JSON.stringify(first));
     return ['SUCCEEDED','REJECTED','CANCELLED','PARTIAL','UNKNOWN'].includes(String(first.phase))
       ? first : syntheticMcp(h,f,token,'operation_status',{target,operationKey,waitMs:10000});
   };
   const mixed=await callTool('execute_js',{js:'await fs.writeTextFile("main.pjs","native via compute"); await fs.writeTextFile("scratch/mixed.txt","mixed-ok"); return 99;',access:{write:['main.pjs','scratch/mixed.txt']}});
   assert.equal(mixed.phase,'SUCCEEDED',JSON.stringify(mixed));
   assert.equal(modelText,'native via compute');

   const refreshRes=await callTool('page_refresh',{});
   assert.equal(refreshRes.phase,'SUCCEEDED',JSON.stringify(refreshRes));

   const assertStagedBeforePublication=(start:number,predecessor:string)=>{
     const observed=publicationOrder.slice(start).filter(event=>![ 'preflight','chunk' ].includes(event));
     assert.deepEqual(observed,[predecessor,'begin','validate_local_stage','source-publication','publish']);
   };
   let start=publicationOrder.length;
   const evalRes=await callTool('page_eval',{js:'return "data:text/plain;base64,ZXZhbC1vayE=";',resultPath:'scratch/eval.txt'});
   assert.equal(evalRes.phase,'SUCCEEDED',JSON.stringify(evalRes));
   assertStagedBeforePublication(start,'preview-effect');

   const beforeDeniedReads=sourceReads,beforeDeniedRequests=toolRequests.length;
   for(const requests of [[
     {url:'https://cdn.perchance.org/data.txt',path:'scratch/fetched.txt',ifAbsent:true},
     {url:'https://cdn.perchance.org/src.txt',path:'src/fetched.txt',ifAbsent:true},
   ],[{method:'POST',url:'https://cdn.perchance.org/src.txt',path:'src/fetched.txt',body:'synthetic',ifAbsent:true}]]){
     const denied=await syntheticMcp(h,f,token,'fetch_url',{
       target,operationKey:'k2.'+Date.now()+'.'+crypto.randomUUID(),requests,
     },true);
     assert.equal(denied.admissionOutcome,'REJECTED');
     assert.equal(denied.operationId,null);
     assert.equal((denied.error as {code:string}).code,'SCOPE_DENIED');
     assert.equal(JSON.stringify(denied).includes('fetched.txt'),false);
   }
   assert.equal(sourceReads,beforeDeniedReads);
   assert.equal(toolRequests.length,beforeDeniedRequests);
   assert.equal(srcMap.has('fetched.txt'),false);
   start=publicationOrder.length;
   const fetchGet=await callTool('fetch_url',{requests:[
     {url:'https://cdn.perchance.org/data.txt',path:'scratch/fetched.txt',ifAbsent:true},
   ],timeoutMs:5000});
   assert.equal(fetchGet.phase,'SUCCEEDED',JSON.stringify(fetchGet));
   assertStagedBeforePublication(start,'public-get');

   start=publicationOrder.length;
   const fetchPost=await callTool('fetch_url',{requests:[
     {method:'POST',url:'https://cdn.perchance.org/data.txt',body:'hi',path:'scratch/posted.txt',ifAbsent:true},
   ],timeoutMs:5000});
   assert.equal(fetchPost.phase,'SUCCEEDED',JSON.stringify(fetchPost));
   assertStagedBeforePublication(start,'public-post');

   const localPostKey=(await store.list()).find(path=>path.endsWith(':operation:'+String(fetchPost.operationId)))!;
   const localPost=await store.get<{postResponse:{status:number;sequence:number}}>(localPostKey);
   assert.deepEqual(localPost?.postResponse,{sequence:0,status:200});

   start=publicationOrder.length;
   const fetchGen=await callTool('fetch_generator',{generators:[{slug:'public-demo'}],timeoutMs:5000});
   assert.equal(fetchGen.phase,'SUCCEEDED',JSON.stringify(fetchGen));
   assertStagedBeforePublication(start,'public-get');

   const {BoundObjectStore,resolveBindingStorage}=await import('../../apps/extension/src/binding-storage.js');
   const root=(await store.list()).find(k=>k.endsWith(':root:local'))!;
   const epoch=Number(root.split(':epoch:')[1]!.split(':')[0]);
   const readScope=await resolveBindingStorage({workspaceId:f.workspaceId,installationId,assignmentGeneration:Number(bound.assignmentGeneration),
     bindingGeneration:Number(bound.bindingGeneration),epoch,generatorId:binding.generatorId,draftId:''},()=>undefined,true);
   const view=await new BoundObjectStore(store,readScope,64*1024*1024).localView();
   assert.equal(new TextDecoder().decode(await view.read('scratch/mixed.txt')),'mixed-ok');
   assert.equal(new TextDecoder().decode(await view.read('scratch/eval.txt')),'eval-ok!');
   assert.equal(new TextDecoder().decode(await view.read('scratch/fetched.txt')),'fetched-scratch');
   assert.equal(new TextDecoder().decode(await view.read('scratch/posted.txt')),'posted:hi');
   assert.ok(view.files.some(file=>file.path==='imports/public-demo/main.pjs'));
   await assert.rejects(client.get(root));
   assert.ok(!(await client.list()).includes(root));

   // Post-dispatch native throw retains unresolved Hold & checkpoint and blocks new mutating work.
   throwNativeSetter=true;
   const faultRes=await callTool('execute_js',{js:'await fs.writeTextFile("main.pjs","should hold");',access:{write:['main.pjs']}},'UNKNOWN');
   assert.equal(faultRes.phase,'UNKNOWN',JSON.stringify(faultRes));
   assert.equal(faultRes.effectState,'UNKNOWN');
   const journals=await Promise.all((await store.list()).filter(k=>k.includes(':journal:')).map(k=>store.get<{state:string;checkpointId?:string;gatewayOperationId?:string}>(k)));
   assert.ok(journals.some(j=>j?.gatewayOperationId===faultRes.operationId&&j?.state==='UNKNOWN'&&j?.checkpointId));
   throwNativeSetter=false;
   const heldResp=await h.mf.dispatchFetch('https://capacity.test/mcp/'+f.agentId,{method:'POST',
     headers:{Authorization:'Bearer '+token,'Content-Type':'application/json',Accept:'application/json, text/event-stream','MCP-Protocol-Version':'2025-11-25'},
     body:JSON.stringify({jsonrpc:'2.0',id:crypto.randomUUID(),method:'tools/call',params:{name:'execute_js',
       arguments:{target,operationKey:'k2.'+Date.now()+'.'+crypto.randomUUID(),js:'await fs.writeTextFile("main.pjs","blocked");',access:{write:['main.pjs']},waitMs:10000}}})});
   const heldJson=await heldResp.json() as {result:{isError:boolean;structuredContent:{phase:string;error?:{code:string}}}};
   assert.equal(heldJson.result.isError,true);
   assert.equal(heldJson.result.structuredContent.phase,'REJECTED');
   assert.equal(heldJson.result.structuredContent.error?.code,'EFFECT_UNKNOWN');
 }finally{await controller?.pause();await h.close();}
});
