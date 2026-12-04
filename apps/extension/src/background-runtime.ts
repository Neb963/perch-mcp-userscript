import { BrowserError, type KeyValueStore } from "./native-types.js";
import { ExtensionActivation, ACTIVATION_KEY, INSTALLATION_KEY } from "./activation.js";
import { handleComputeWorkerConnection, type ExtensionWorkerPort, type BridgedComputeWorker } from "./compute-worker-port.js";
import { installExtensionActivationHandler, type OperatorRuntime } from "./activation-handler.js";
import { installExtensionStateBroker, authorizeStorageSender,
  type ExtensionRuntime, type ExtensionSender, type StateRequest } from "./state-broker.js";
import { FirefoxCaptureService, type CaptureRequest, type CaptureServiceResult,
  type CaptureBrowserAPI } from "./capture-service.js";
import { CAPTURE_PROOF_MESSAGE } from "./capture-client.js";
import { decodePngInFirefox } from "./capture-png.js";
import { DOCUMENT_PING_MESSAGE, PAUSE_MESSAGE, PAIRING_SETUP_CHANNEL, NATIVE_RECOVERY_PROOF_MESSAGE, LEASE_LIFECYCLE_CHANNEL, COMPLETION_CHANNEL } from "./protocol.js";
import { FirefoxStorageLeaseAuthority, StorageProofError, SCOPE_CHANNEL,
  PAIRING_APPROVAL_CHANNEL, type LeaseFetcher } from "./storage-lease-authority.js";
import { installExtensionRecoveryReader } from "./recovery-handler.js";
import { installGatewayControl } from './gateway-control.js';
import {isCanonicalUuid} from '../../../packages/contracts/src/uuid.js';
import { StorageQuotaError } from "./binding-physical-usage.js";
import { validNativeRecoveryObservation,type NativeRecoveryReader,type NativeRecoveryObservation } from "./native-recovery-proof.js";
import {CompletionOutbox} from './completion-outbox.js';
import {journalKey,journalOperationId} from './operation-journal-access.js';
import {versionedOperationDigest} from '../../../packages/contracts/src/canonical-operation.js';

export interface PrivilegedBrowser {
  runtime: ExtensionRuntime & OperatorRuntime & {
    openOptionsPage?():Promise<void>;
    getURL?(path:string):string;
    onConnect?:{addListener(listener:(port:ExtensionWorkerPort)=>void):void};
  };
  tabs: {
    get(tabId:number):Promise<{id?:number;url?:string}>;
    sendMessage(tabId:number,message:unknown,
      options:{documentId?:string;frameId?:number}):Promise<unknown>;
    query(query:{url:string[]}):Promise<Array<{id?:number;url?:string}>>;
    captureTab:CaptureBrowserAPI["captureTab"];
  };
  alarms?:{
    create(name:string,options:{when:number}):void|Promise<void>;
    onAlarm:{addListener(listener:(alarm:{name:string})=>void):void};
  };
}
function deny(message:string,code="SENDER_DENIED"):never {
  throw new BrowserError(code,message,
    "No privileged operation was performed; inspect the active editor document and owner activation.");
}
function sameCurrentNavigation(sender:ExtensionSender,
  tab:{id?:number;url?:string}):boolean {
  if(tab.id!==sender.tab?.id || typeof tab.url!=="string" ||
     typeof sender.url!=="string")return false;
  try {
    const old=new URL(sender.url),now=new URL(tab.url);
    return old.origin===now.origin && old.pathname===now.pathname &&
      old.search===now.search && old.hash===now.hash;
  }catch{return false;}
}
/** Active extension page must prove it is still the same browser document
 * after each asynchronous read; no page-world script can supply this proof.
 */
export async function verifyActiveEditorDocument(
  api:PrivilegedBrowser,sender:ExtensionSender,
  activation:ExtensionActivation,
):Promise<boolean>{
  if(!authorizeStorageSender(sender,api.runtime.id))return false;
  try {
    await activation.assertActive();
    const tab=await api.tabs.get(sender.tab!.id!);
    if(!sameCurrentNavigation(sender,tab))return false;
    const requestId=crypto.randomUUID();
    const evidence=await api.tabs.sendMessage(tab.id!,{
      type:DOCUMENT_PING_MESSAGE,requestId,
    },{documentId:sender.documentId!});
    if(!evidence||typeof evidence!=="object"||Array.isArray(evidence))return false;
    const proof=evidence as {ok?:unknown;requestId?:unknown;origin?:unknown};
    if(proof.ok!==true||proof.requestId!==requestId||
       proof.origin!=="https://perchance.org")return false;
    await activation.assertActive();
    // Navigation could have occurred while the content listener responded.
    return sameCurrentNavigation(sender,await api.tabs.get(tab.id!));
  }catch{return false;}
}
/** Probe only top-frame isolated extension listeners. No page-world reply,
 * source bytes, tab URL or native credential enters historical storage. */
export function nativeRecoveryReader(api:PrivilegedBrowser):NativeRecoveryReader{
  return async(identityDigest,paths)=>{
    const candidates=await api.tabs.query({url:["https://perchance.org/*"]});
    if(candidates.length>50)throw new BrowserError("LIMIT_EXCEEDED","Too many editor tabs for exact offline recovery.");
    const results=await Promise.all(candidates.map(async candidate=>{
      const tabId=candidate.id;
      if(!Number.isSafeInteger(tabId)||tabId!<0)return null;
      let timer:ReturnType<typeof setTimeout>|undefined;
      try{
        const before=await api.tabs.get(tabId!);
        if(!before.url||new URL(before.url).origin!=="https://perchance.org")return null;
        const requestId=crypto.randomUUID();
        const raw=await Promise.race([api.tabs.sendMessage(tabId!,{type:NATIVE_RECOVERY_PROOF_MESSAGE,
          requestId,identityDigest,paths},{frameId:0}),
          new Promise<never>((_,reject)=>{timer=setTimeout(()=>reject(new Error("timeout")),15_000);})]);
        const after=await api.tabs.get(tabId!);
        if(before.id!==tabId||after.id!==tabId||before.url!==after.url||!raw||typeof raw!=="object"||Array.isArray(raw))return null;
        const reply=raw as Record<string,unknown>;
        if(reply.ok!==true||reply.requestId!==requestId||!validNativeRecoveryObservation(reply.proof,paths))return null;
        return reply.proof;
      }catch{return null;}finally{if(timer)clearTimeout(timer);}
    }));
    const verified=results.filter((proof):proof is NativeRecoveryObservation=>proof!==null);
    if(verified.length!==1)throw new BrowserError(verified.length>1?"TAB_BUSY":"SOURCE_READBACK_UNAVAILABLE",
      "Open one idle native editor matching the exact historical Generator and Draft.");
    return verified[0]!;
  };
}
const CAPTURE="PERCH_PREVIEW_CAPTURE_V1";
/** Install only within the privileged extension event page. Never export the
 * IDB handle, tabs API or a generic method/args dispatcher to page code.
 */
export function installPrivilegedExtensionServices(api:PrivilegedBrowser,
  store:KeyValueStore,
  decoder:typeof decodePngInFirefox=decodePngInFirefox,
  leaseFetcher?:LeaseFetcher,
  createComputeWorker?:()=>BridgedComputeWorker):ExtensionActivation{
  const leaseAuthority=new FirefoxStorageLeaseAuthority(api.runtime.id,store,leaseFetcher);
  const activation=new ExtensionActivation(store,()=>leaseAuthority.clearAll());
  const alarms=api.alarms;
  const outbox=alarms?new CompletionOutbox(store,leaseFetcher?(url,init)=>leaseFetcher(url,init):undefined):undefined;
  if(alarms&&outbox){
    const name='perch-operation-completion';
    let active=false,requested=false;
    let armedAt:number|undefined;
    let alarmWrite=Promise.resolve();
    const arm=(due:number|null,retry=true)=>{
      if(due===null)return;
      const when=Math.max(Date.now()+1000,due);
      if(armedAt!==undefined&&armedAt<=when)return;
      armedAt=when;
      // Older writes must finish before an earlier replacement is installed.
      // A lost alarm acknowledgement can repeat this name and deadline once.
      alarmWrite=alarmWrite.then(async()=>{
        if(armedAt===when)await alarms.create(name,{when});
      }).catch(()=>{
        if(armedAt!==when)return;
        armedAt=undefined;
        if(retry)arm(when,false);
      });
    };
    const wake=()=>{
      requested=true;
      if(active)return;
      active=true;
      void (async()=>{
        while(requested){
          requested=false;
          const due=await outbox.drain();
          if(!requested)arm(due);
        }
      })().catch(()=>arm(Date.now()+60_000))
        .finally(()=>{active=false;if(requested)wake();});
    };
    alarms.onAlarm.addListener(alarm=>{if(alarm.name===name){armedAt=undefined;wake();}});
    api.runtime.onMessage.addListener((message,sender)=>{
      if(!message||typeof message!=='object'||Array.isArray(message)||
        (message as {type?:unknown}).type!==COMPLETION_CHANNEL)return undefined;
      const raw=message as Record<string,unknown>;
      const requestId=isCanonicalUuid(raw.requestId,4)?raw.requestId:'';
      return (async()=>{
        try{
          if(!requestId||!authorizeStorageSender(sender,api.runtime.id)||typeof raw.journalKey!=='string'||raw.journalKey.length>512)
            return {ok:false,requestId,code:'SENDER_DENIED'};
          if(raw.action==='record'){
            if(Object.keys(raw).sort().join(',')!=='action,journalKey,requestId,terminal,type')
              return {ok:false,requestId,code:'INVALID_INPUT'};
            const key=await outbox.record(raw.journalKey,{tabId:sender.tab!.id!,documentId:sender.documentId!},raw.terminal,requestId);
            arm(Date.now()+1000);
            void outbox.deliverRecorded(key).then(arm,()=>arm(Date.now()+60_000));
            return {ok:true,requestId};
          }
          const id=journalOperationId(raw.journalKey);
          const start=raw.action==='confirm-start';
          if(!id||!start&&raw.action!=='reserve'||typeof raw.intentDigest!=='string'||!versionedOperationDigest.test(raw.intentDigest)||
            Object.keys(raw).sort().join(',')!==(start?'action,intentDigest,journalKey,requestId,type':
              'action,intentDigest,journalKey,legacyIntentDigest,requestId,type')||
            !await verifyActiveEditorDocument(api,sender,activation))return {ok:false,requestId,code:'SENDER_DENIED'};
          const ctx=await leaseAuthority.completionContext(sender,id);
          if(!ctx||journalKey(ctx.proof)!==raw.journalKey||!await verifyActiveEditorDocument(api,sender,activation))
            return {ok:false,requestId,code:'SCOPE_DENIED'};
          if(start){
            await outbox.confirmStart(ctx.proof,raw.intentDigest,ctx.fence);
            return {ok:true,requestId};
          }
          if(typeof raw.legacyIntentDigest!=='string'||!/^[a-f0-9]{64}$/.test(raw.legacyIntentDigest))
            return {ok:false,requestId,code:'INVALID_INPUT'};
          const registration=await outbox.reserve(ctx.proof,ctx.tabInstanceId,ctx.origin,raw.intentDigest,raw.legacyIntentDigest,ctx.fence);
          arm(ctx.proof.deadlineMs);
          return {ok:true,requestId,registration};
        }catch(error){
          return {ok:false,requestId,code:error instanceof BrowserError?error.code:'STORAGE_EFFECT_UNKNOWN'};
        }
      })();
    });
    wake();
  }
  installGatewayControl(api.runtime,store,sender=>verifyActiveEditorDocument(api,sender,activation),
    ()=>leaseAuthority.clearAll(),leaseFetcher?(input,init)=>leaseFetcher(String(input),init??{}):undefined);
  api.runtime.onConnect?.addListener((port)=>{
    if(port.name===LEASE_LIFECYCLE_CHANNEL){
      const sender=port.sender;
      if(!sender||!authorizeStorageSender(sender,api.runtime.id)){
        try{port.disconnect();}catch{ /* Ignore. */ }
        return;
      }
      let disconnected=false;
      let suppressed=false;
      let leaseToken:string|undefined;
      const verified=verifyActiveEditorDocument(api,sender,activation);
      port.onMessage.addListener((raw)=>{
        if(!raw||typeof raw!=='object'||Array.isArray(raw))return;
        const {type,requestId,token}=raw as Record<string,unknown>;
        if(!isCanonicalUuid(requestId,4)||!isCanonicalUuid(token,4))return;
        if(type==='register'){
          void verified.then(ok=>{
            if(!ok||disconnected||leaseToken!==undefined||leaseAuthority.lifecycleToken(sender)!==token)return;
            leaseToken=token;
            try{port.postMessage({type:'register-ack',requestId,token});}catch{/* Exact disconnect remains authoritative. */}
          }).catch(()=>{});
        }else if(type==='suppress-release'&&token===leaseToken&&!disconnected){
          try{
            port.postMessage({type:'suppress-release-ack',requestId,token});
            suppressed=true;
          }catch{/* This Port retains its original release obligation. */}
        }
      });
      port.onDisconnect.addListener(()=>{
        disconnected=true;
        if(!suppressed&&leaseToken)void leaseAuthority.unbind(sender,true,leaseToken).catch(()=>{ /* Ignore. */ });
      });
      void verified.then((ok)=>{
        if(!ok&&!disconnected){
          suppressed=true;
          try{port.disconnect();}catch{ /* Ignore. */ }
        }
      }).catch(()=>{ /* Ignore. */ });
      return;
    }
    handleComputeWorkerConnection(
      port,
      (sender)=>sender?verifyActiveEditorDocument(api,sender,activation):Promise.resolve(false),
      createComputeWorker??(()=>{
        if(typeof Worker!=="function"||typeof api.runtime.getURL!=="function")
          throw new Error("Extension compute Worker unavailable.");
        return new Worker(api.runtime.getURL("compute-worker.js")) as unknown as BridgedComputeWorker;
      }),
    );
  });
  installExtensionRecoveryReader(api.runtime,store,activation,nativeRecoveryReader(api),outbox);
  installExtensionActivationHandler(api.runtime,activation,async()=>{
    leaseAuthority.clearAll();
    let pages:Array<{id?:number;url?:string}>;
    try { pages=await api.tabs.query({url:["https://perchance.org/*"]}); }
    catch{return false;}
    const results=await Promise.allSettled(pages.filter(page=>
      Number.isSafeInteger(page.id) && (page.id??-1)>=0).map(async page=>{
      const requestId=crypto.randomUUID();
      const response=await api.tabs.sendMessage(page.id!,{
        type:PAUSE_MESSAGE,requestId,
      },{frameId:0});
      return !!response&&typeof response==="object"&&!Array.isArray(response)&&
        (response as {ok?:unknown}).ok===true &&
        (response as {requestId?:unknown}).requestId===requestId;
    }));
    // Admission is already disabled even if a tab could not acknowledge.
    return results.every(r=>r.status==="fulfilled"&&r.value===true);
  },()=>outbox?.diagnostics());
  installExtensionStateBroker(api.runtime,store,
    async(sender:ExtensionSender,request:StateRequest)=>{
      // Operator authority is never accessible through the content storage
      // RPC, even if the content script is running in an authorized tab.
      if(request.key===ACTIVATION_KEY ||
         request.key?.startsWith("perch:extension:") ||
         (request.key===INSTALLATION_KEY && request.op!=="get"))return false;
      return verifyActiveEditorDocument(api,sender,activation);
    },sender=>leaseAuthority.current(sender),
    async()=>{
      try{return await leaseAuthority.operatorReceiptPrefix();}
      catch{return null;} // Missing/rotated approval never grants receipt access.
    },(sender,operationId)=>leaseAuthority.operationJournalCurrent(sender,operationId),
    sender=>leaseAuthority.mutationAuthority(sender));
  // Fixed, internal-only session binding. Browser-supplied tab/document
  // identity is checked independently; the gateway derives the scope.
  api.runtime.onMessage.addListener((raw,sender)=>{
    if(!raw||typeof raw!=="object"||Array.isArray(raw)||
      (raw as {type?:unknown}).type!==SCOPE_CHANNEL)return undefined;
    return (async()=>{
      const row=raw as Record<string,unknown>;
      const requestId=isCanonicalUuid(row.requestId,4)?row.requestId:"";
      try{
        if(!requestId ||
           !["bind","unbind"].includes(String(row.action))||
           Object.keys(row).some(key=>
             !["type","requestId","action","lease","release","leaseToken"].includes(key))||
           !authorizeStorageSender(sender,api.runtime.id))
          return {ok:false,requestId,code:"SENDER_DENIED"};
        if(row.action==="unbind"){
          if("lease" in row||!isCanonicalUuid(row.leaseToken,4)||("release" in row&&row.release!==true))
            return {ok:false,requestId,code:"INVALID_INPUT"};
          await leaseAuthority.unbind(sender,row.release===true,row.leaseToken);
          return {ok:true,requestId};
        }
        if("release" in row||"leaseToken" in row)return {ok:false,requestId,code:"INVALID_INPUT"};
        if(!await verifyActiveEditorDocument(api,sender,activation))return {ok:false,requestId,code:"SENDER_DENIED"};
        const scope=await leaseAuthority.bind(sender,row.lease);
        const leaseToken=leaseAuthority.lifecycleToken(sender,scope);
        if(!leaseToken)return {ok:false,requestId,code:"STALE_EPOCH"};
        const epochPrefix=["perch","binding-v2",scope.installationId,
          scope.workspaceId,scope.assignmentGeneration,scope.bindingGeneration,
          scope.nativeIdentityDigest,"epoch",scope.epoch].join(":");
        return {ok:true,requestId,epochPrefix,epoch:scope.epoch,leaseToken};
      }catch(error){
        return {ok:false,requestId,
          code:error instanceof BrowserError?error.code:"SCOPE_UNAVAILABLE",
          ...(error instanceof StorageQuotaError?{quotaScope:error.scope}:{}),
          ...(error instanceof StorageProofError?{proof:{status:error.status,elapsedMs:error.elapsedMs,
            ...(error.traceId?{traceId:error.traceId}:{})}}:{})};
      }
    })();
  });
  // Content may read the current readiness bit or navigate to the fixed
  // extension-owned Setup page; only the trusted manager.html may approve.
  api.runtime.onMessage.addListener((raw,sender)=>{
    if(!raw||typeof raw!=="object"||Array.isArray(raw)||
       (raw as {type?:unknown}).type!==PAIRING_SETUP_CHANNEL)return undefined;
    return (async()=>{
      const row=raw as Record<string,unknown>;
      const requestId=isCanonicalUuid(row.requestId,4)?row.requestId:"";
      try{
        if(!requestId||
           !["status","open"].includes(String(row.action))||
           Object.keys(row).some(k=>!["type","requestId","action"].includes(k))||
           !await verifyActiveEditorDocument(api,sender,activation))
          return {ok:false,requestId,code:"SENDER_DENIED"};
        if(row.action==="open"){
          if(!api.runtime.openOptionsPage)
            return {ok:false,requestId,code:"PAIRING_SETUP_UNAVAILABLE"};
          await api.runtime.openOptionsPage();
          return {ok:true,requestId};
        }
        const view=await leaseAuthority.pairingSummary();
        return {ok:true,requestId,approved:view.approved};
      }catch(error){return {ok:false,requestId,
        code:error instanceof BrowserError?error.code:"PAIRING_SETUP_UNAVAILABLE"};}
    })();
  });
  // A distinct manager-only approval pins the paired gateway identity in
  // privileged storage. A content script cannot re-pin a hostile origin.
  api.runtime.onMessage.addListener((raw,sender)=>{
    if(!raw||typeof raw!=="object"||Array.isArray(raw)||
      (raw as {type?:unknown}).type!==PAIRING_APPROVAL_CHANNEL)return undefined;
    return (async()=>{
      const row=raw as Record<string,unknown>;
      const requestId=isCanonicalUuid(row.requestId,4)?row.requestId:"";
      try{
        if(!requestId||
           !["status","approve"].includes(String(row.action))||
           Object.keys(row).some(k=>!["type","requestId","action",
             "expectedOrigin","expectedInstanceId"].includes(k))||
           sender.id!==api.runtime.id||sender.frameId!==0||
           sender.url!==api.runtime.getURL("manager.html"))
          return {ok:false,requestId,code:"SENDER_DENIED"};
        if(row.action==='approve'&&!isCanonicalUuid(row.expectedInstanceId,4))
          return {ok:false,requestId,code:'INVALID_INPUT'};
        await activation.assertActive();
        if(row.action==="status"){
          if("expectedOrigin" in row||"expectedInstanceId" in row)
            return {ok:false,requestId,code:"INVALID_INPUT"};
          return {ok:true,requestId,view:await leaseAuthority.pairingSummary()};
        }
        if(typeof row.expectedOrigin!=="string"||
           typeof row.expectedInstanceId!=="string")
          return {ok:false,requestId,code:"INVALID_INPUT"};
        const value=await leaseAuthority.approveCurrentPairing(
          row.expectedOrigin,row.expectedInstanceId);
        return {ok:true,requestId,origin:value.origin};
      }catch(error){return {ok:false,requestId,
        code:error instanceof BrowserError?error.code:"PAIRING_APPROVAL_REQUIRED"};}
    })();
  });
  const service=new FirefoxCaptureService(api.runtime.id,{
    captureTab:(tabId,options)=>api.tabs.captureTab(tabId,options),
  },{
    revalidate:async(request:CaptureRequest,sender:ExtensionSender,phase)=>{
      if(!await verifyActiveEditorDocument(api,sender,activation))return null;
      let raw:unknown;
      try {
        raw=await api.tabs.sendMessage(sender.tab!.id!,{
          type:CAPTURE_PROOF_MESSAGE,requestId:request.requestId,
        },{documentId:sender.documentId!});
      }catch{return null;}
      if(!raw||typeof raw!=="object"||Array.isArray(raw))return null;
      const proof=raw as Record<string,unknown>;
      if(proof.ok!==true||proof.requestId!==request.requestId||
         !proof.scope||!proof.region)return null;
      const expiresAt=await leaseAuthority.captureCurrent(sender,{scope:request.scope,maxDimension:request.maxDimension??1024,
        ...(request.captureSequence===undefined?{}:{flight:{id:request.requestId,sequence:request.captureSequence,phase}})});
      if(expiresAt===null||!await verifyActiveEditorDocument(api,sender,activation)||expiresAt<=Date.now())return null;
      return {
        scope:proof.scope as CaptureRequest["scope"],
        region:proof.region as CaptureRequest["region"],
        tabId:sender.tab!.id!,documentId:sender.documentId!,
        permitted:true,expiresAt,
      };
    },
  },decoder);
  api.runtime.onMessage.addListener((raw,sender)=>{
    if(!raw||typeof raw!=="object"||Array.isArray(raw)||
      (raw as {type?:unknown}).type!==CAPTURE)return undefined;
    return service.captureCurrentPreview(raw,sender).catch(error=>{
      // Never send screenshot bytes, raw exception, storage keys or source.
      return {ok:false,requestId:
        typeof (raw as {requestId?:unknown}).requestId==="string"?
          (raw as {requestId:string}).requestId:"",
        code:error instanceof BrowserError?error.code:"CAPTURE_DENIED"};
    });
  });
  return activation;
}
