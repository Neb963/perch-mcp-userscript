import { BrowserError,digest } from "./native-types.js";
import { MANAGER_CHANNEL } from "./activation-handler.js";
import type {ActivationView} from './activation.js';
import { PAIRING_APPROVAL_CHANNEL } from "./storage-lease-authority.js";
import { RECOVERY_CHANNEL } from "./recovery-handler.js";
import type { HistoricalOperationJournalWitness } from "./completion-outbox.js";
import {serializeExtensionDebugReport} from "./diagnostic-report.js";

declare const browser: {
  runtime: { sendMessage(message:unknown):Promise<unknown>;
    getManifest():{version:string} };
};
declare const __PERCH_RELEASE_COMMIT__:string;
const sourceId=typeof __PERCH_RELEASE_COMMIT__==="string"?__PERCH_RELEASE_COMMIT__.slice(0,12):"development";
type View=ActivationView;
type Reply={ok:boolean;requestId:string;view?:View;code?:string;
  pauseConfirmed?:boolean;completionTrace?:unknown};
function element<T extends HTMLElement>(id:string):T{
  const target=document.getElementById(id);
  if(!target)throw new Error("Missing manager element: "+id);
  return target as T;
}
const state=element<HTMLElement>("state");
const details=element<HTMLElement>("details");
const errorText=element<HTMLElement>("status-error");
const refresh=element<HTMLButtonElement>("refresh");
const activate=element<HTMLButtonElement>("activate");
const deactivate=element<HTMLButtonElement>("deactivate");
const pairingText=element<HTMLElement>("pairing-details");
const pairingError=element<HTMLElement>("pairing-error");
const pairingRefresh=element<HTMLButtonElement>("pairing-refresh");
const pairingApprove=element<HTMLButtonElement>("pairing-approve");

const recoveryInspect=element<HTMLButtonElement>("recovery-inspect");
const recoveryDetails=element<HTMLElement>("recovery-details");
const recoveryError=element<HTMLElement>("recovery-error");
const recoveryScope=element<HTMLSelectElement>("recovery-scope");
const recoveryExport=element<HTMLButtonElement>("recovery-export");
const recoveryReachability=element<HTMLButtonElement>("recovery-reachability");
const recoveryScopeInspect=element<HTMLButtonElement>("recovery-scope-inspect");
const recoveryOperationId=element<HTMLInputElement>("recovery-operation-id");
const recoveryStageDetails=element<HTMLElement>("recovery-stage-details");
const recoveryStage=element<HTMLSelectElement>("recovery-stage");
const recoveryEvidence=element<HTMLTextAreaElement>("recovery-evidence");
const recoveryAcknowledge=element<HTMLButtonElement>("recovery-acknowledge");
const legacyAttachmentsInspect=element<HTMLButtonElement>("legacy-attachments-inspect");
const legacyAttachmentsScope=element<HTMLSelectElement>("legacy-attachments-scope");
const legacyAttachmentsExport=element<HTMLButtonElement>("legacy-attachments-export");
const legacyAttachmentsStatus=element<HTMLElement>("legacy-attachments-status");
type StageEvidence={id:string;state:string;pending:boolean;expectedDigest:string|null;observedDigest:string|null;inspection:string|null;
  kind?:"stage"|"journal";paths?:Array<{path:string;expectedDigest:string|null;observedDigest:string|null}>;reason?:string|null};
let stageInspection:{scopeId:string;activationRevision:number;stages:Map<string,StageEvidence>}|undefined;
function resetStageInspection(){
  stageInspection=undefined;recoveryStageDetails.textContent="";recoveryStage.replaceChildren();
  recoveryStage.disabled=true;recoveryEvidence.value="";recoveryEvidence.disabled=true;recoveryAcknowledge.disabled=true;
}
function stageEligibility(){
  const selected=stageInspection?.stages.get(recoveryStage.value);
  recoveryAcknowledge.disabled=recoveryBusy||!selected?.inspection||
    stageInspection?.scopeId!==recoveryScope.value||!recoveryEvidence.value.trim();
}
let recoveryScopeIds=new Set<string>();
let recoveryBusy=false;
const debugCopy=element<HTMLButtonElement>("debug-copy");
const debugSave=element<HTMLButtonElement>("debug-save");
const debugText=element<HTMLElement>("debug-output");
const debugStatus=element<HTMLElement>("debug-status");
type FailureStage="activation"|"pairing"|"recovery"|"clipboard";
let lastFailure:{stage:FailureStage;code:string}|undefined;
let recoverySummary:{inspected:boolean;scopes:number;holds:number;
  stagedWrites:number;checkpoints:number}|undefined;
type PairingView={origin:string;pairingInstanceId:string;approved:boolean};
let pairingView:PairingView|undefined;
let pairingPending=false;
const choices=[
  element<HTMLInputElement>("ack-legacy"),
  element<HTMLInputElement>("ack-effects"),
  element<HTMLInputElement>("ack-fresh"),
];
let current:View|undefined;
let completionTrace:unknown;
let pending=false;
function render():void{
  const checked=choices.every(x=>x.checked);
  refresh.disabled=pending;
  activate.disabled=pending||!current||current.enabled||current.mode==='MIGRATION_REQUIRED'||!checked;
  deactivate.disabled=pending||!current||!current.enabled;
  pairingRefresh.disabled=pending||pairingPending||current?.enabled!==true;
  pairingApprove.disabled=pending||pairingPending||current?.enabled!==true||
    pairingView===undefined||pairingView.approved;
  pairingText.textContent=pairingView?
    "HTTPS origin: "+pairingView.origin+"\nPairing instance: "+
      pairingView.pairingInstanceId+"\nApproved: "+(pairingView.approved?"YES":"NO"):
    "Pairing has not been inspected.";
  if(!current)state.textContent="Unavailable — runtime not verified";
  else if(current.mode==='MIGRATION_REQUIRED')state.textContent='Inactive — retained identity requires migration';
  else state.textContent=current.enabled?"Active — open Perchance and inspect gateway pairing":
    "Inactive — activation requires owner consent";
  details.textContent=current?[
    "XPI source commit: "+sourceId,
    "Revision: "+current.revision,
    "Identity: "+(current.hasInstallationId?"extension-owned":"not initialized"),
    "Operational mode: "+current.mode,
  ].join("\n"):"No activation data is available. The extension remains disabled.";
}
async function command(action:"status"|"activate"|"deactivate"):Promise<void>{
  if(pending)return;
  pending=true;errorText.textContent="";render();
  const requestId=crypto.randomUUID();
  const input={type:MANAGER_CHANNEL,action,requestId,
    ...(action==="status"?{}:{
      expectedRevision:current?.revision??0,
      ...(action==="activate"?{acknowledged:{
        legacyUserscriptStopped:choices[0]!.checked,
        existingEffectsReconciled:choices[1]!.checked,
        freshPairingAccepted:choices[2]!.checked,
      }}:{}),
    }),
  };
  try {
    const result=await browser.runtime.sendMessage(input) as Reply;
    if(!result || result.requestId!==requestId||result.ok!==true||
       !result.view || !Number.isSafeInteger(result.view.revision)||
       typeof result.view.enabled!=="boolean")
      throw new BrowserError(typeof result?.code==="string"?
        result.code:"ACTIVATION_UNAVAILABLE",
        "The extension runtime rejected or failed to verify activation.");
    current=result.view;
    completionTrace=result.completionTrace;
    if(action==="deactivate" && result.pauseConfirmed===false)
      errorText.textContent="Browser storage is paused. One or more editor tabs did not acknowledge local Stop; inspect Holds before resuming.";
    if(action!=="status")for(const check of choices)check.checked=false;
  }catch(error){
    // No provider calls or retries on uncertain manager state.
    const code=error instanceof BrowserError?error.code:"ACTIVATION_UNAVAILABLE";
    lastFailure={stage:"activation",code};
    errorText.textContent="Activation not confirmed ("+code+"). Refresh status before retrying.";
  }finally{pending=false;render();}
  if(current?.enabled&&action!=="deactivate")void pairingAction("status");
}
async function pairingAction(action:"status"|"approve"):Promise<void>{
  if(pairingPending||pending)return;
  pairingPending=true;pairingError.textContent="";render();
  const requestId=crypto.randomUUID();
  try{
    const raw=await browser.runtime.sendMessage({
      type:PAIRING_APPROVAL_CHANNEL,requestId,action,
      ...(action==="approve"&&pairingView?{
        expectedOrigin:pairingView.origin,
        expectedInstanceId:pairingView.pairingInstanceId,
      }:{}),
    }) as {ok?:boolean;requestId?:string;code?:string;
      view?:PairingView;origin?:string}|undefined;
    if(!raw||raw.ok!==true||raw.requestId!==requestId)
      throw new BrowserError(raw?.code??"PAIRING_APPROVAL_REQUIRED",
        "Paired gateway authority not verified.");
    if(action==="status"){
      if(!raw.view||typeof raw.view.origin!=="string"||
         typeof raw.view.pairingInstanceId!=="string"||
         typeof raw.view.approved!=="boolean")
        throw new BrowserError("INVALID_RESPONSE","Gateway pairing preview is invalid.");
      pairingView=raw.view;
    }else{
      if(raw.origin!==pairingView?.origin)
        throw new BrowserError("NATIVE_CONFLICT","Pairing changed during approval.");
      // Canonical readback, not optimistic local approval.
      const checkId=crypto.randomUUID();
      const check=await browser.runtime.sendMessage({type:PAIRING_APPROVAL_CHANNEL,requestId:checkId,action:"status"}) as {ok?:boolean;requestId?:string;view?:PairingView};
      if(check?.ok!==true||check.requestId!==checkId||check.view?.approved!==true||
         check.view.origin!==pairingView?.origin||check.view.pairingInstanceId!==pairingView?.pairingInstanceId)
        throw new BrowserError("PAIRING_APPROVAL_REQUIRED","Approval readback did not match the current pairing.");
      pairingView=check.view;
    }
  }catch(error){
    pairingView=undefined;
    const code=error instanceof BrowserError?error.code:"PAIRING_UNAVAILABLE";
    lastFailure={stage:"pairing",code};
    pairingError.textContent="Pairing not verified ("+code+"). If already paired, inspect again. Do not rotate credentials merely to approve this installation.";
  }finally{pairingPending=false;render();}
}
// One explicit approval button on this trusted extension page is sufficient.
// Refresh when returning to Setup after a pairing change.
window.addEventListener("focus",()=>{if(current?.enabled)void pairingAction("status");});
pairingRefresh.addEventListener("click",()=>{void pairingAction("status");});
pairingApprove.addEventListener("click",()=>{void pairingAction("approve");});
async function inspectRecovery():Promise<void>{
  if(recoveryBusy)return;
  recoveryBusy=true;recoveryInspect.disabled=true;recoveryExport.disabled=recoveryReachability.disabled=true;
  recoveryOperationId.disabled=true;recoveryOperationId.value="";
  recoveryScope.disabled=true;recoveryScopeInspect.disabled=true;resetStageInspection();recoveryScope.replaceChildren();recoveryScopeIds.clear();
  recoveryError.textContent="";
  try{
    const requestId=crypto.randomUUID();
    const response=await browser.runtime.sendMessage({
      type:RECOVERY_CHANNEL,action:"list",requestId,
    }) as {ok?:boolean;requestId?:string;code?:string;
      scopes?:Array<{id:string;workspaceId:string;epoch:number;assignmentGeneration:number;bindingGeneration:number;nativeIdentityDigest:string;
        journalCount:number;stageCount:number;checkpointCount:number}>}|undefined;
    if(!response||response.ok!==true||response.requestId!==requestId||
       !Array.isArray(response.scopes))
      throw new BrowserError(response?.code??"STORAGE_UNAVAILABLE",
        "Recovery scope index unavailable.");
    if(response.scopes.length>128||response.scopes.some(scope=>!scope||
       !/^[a-f0-9]{64}$/.test(scope.id)||!Number.isSafeInteger(scope.epoch)||
       !Number.isSafeInteger(scope.assignmentGeneration)||!Number.isSafeInteger(scope.bindingGeneration)||
       !/^[a-f0-9]{64}$/.test(scope.nativeIdentityDigest)||typeof scope.workspaceId!=="string"))
      throw new BrowserError("INVALID_RESPONSE","Historical scope metadata is invalid.");
    const inspected=response.scopes;
    const sum=(key:"journalCount"|"stageCount"|"checkpointCount")=>
      inspected.reduce((total,scope)=>total+(Number.isSafeInteger(scope[key]) &&
        scope[key]>=0 && scope[key]<=1_000_000?scope[key]:0),0);
    recoverySummary={inspected:true,scopes:inspected.length,
      holds:sum("journalCount"),stagedWrites:sum("stageCount"),
      checkpoints:sum("checkpointCount")};
    const lines=inspected.map(scope=>
      "Workspace: "+scope.workspaceId+
      " | Assignment: "+scope.assignmentGeneration+" | Binding: "+scope.bindingGeneration+
      " | Epoch: "+scope.epoch+" | Native digest: "+scope.nativeIdentityDigest+
      " | Holds: "+scope.journalCount+
      " | Stages: "+scope.stageCount+
      " | Checkpoints: "+scope.checkpointCount+
      " | Scope digest: "+scope.id);
    recoveryDetails.textContent=lines.length?lines.join("\n"):"No retained historical scopes found.";
    const placeholder=document.createElement("option");placeholder.value="";placeholder.textContent="Select exact historical scope";
    recoveryScope.append(placeholder);
    for(const scope of inspected){
      const option=document.createElement("option");option.value=scope.id;
      option.textContent=scope.workspaceId+" / A"+scope.assignmentGeneration+" / B"+scope.bindingGeneration+" / E"+scope.epoch+" / "+scope.nativeIdentityDigest.slice(0,12);
      recoveryScope.append(option);recoveryScopeIds.add(scope.id);
    }
  }catch(error){
    recoverySummary=undefined;
    recoveryDetails.textContent="";
    const code=error instanceof BrowserError?error.code:"STORAGE_UNAVAILABLE";
    lastFailure={stage:"recovery",code};
    recoveryError.textContent="Historical inspection unavailable ("+code+
      "); data was not modified.";
  }finally{recoveryBusy=false;recoveryInspect.disabled=false;recoveryScope.disabled=recoveryScopeIds.size===0;recoveryExport.disabled=recoveryReachability.disabled=true;}
}
recoveryInspect.addEventListener("click",event=>{if(event.isTrusted)void inspectRecovery();});

recoveryScope.addEventListener("change",()=>{
  resetStageInspection();
  recoveryOperationId.value="";
  recoveryOperationId.disabled=recoveryExport.disabled=recoveryReachability.disabled=recoveryScopeInspect.disabled=
    recoveryBusy||!recoveryScopeIds.has(recoveryScope.value);
});
recoveryScopeInspect.addEventListener("click",event=>{
  if(!event.isTrusted||recoveryBusy||!recoveryScopeIds.has(recoveryScope.value))return;
  const scopeId=recoveryScope.value,operationId=recoveryOperationId.value.trim();
  resetStageInspection();recoveryBusy=true;
  recoveryOperationId.disabled=recoveryScopeInspect.disabled=recoveryInspect.disabled=
    recoveryExport.disabled=recoveryReachability.disabled=recoveryScope.disabled=true;
  void (async()=>{
    try{
      const requestId=crypto.randomUUID();
      const reply=await browser.runtime.sendMessage({type:RECOVERY_CHANNEL,action:"inspect",scopeId,requestId,
        ...(operationId?{operationId}:{})}) as
        {ok?:boolean;requestId?:string;code?:string;scope?:{id:string};stageEvidence?:StageEvidence[];journalEvidence?:StageEvidence[];activationRevision?:number;
          journals?:Array<{id:string;state:string;kind:string|null}>;operationJournalWitnesses?:HistoricalOperationJournalWitness[];
          operationJournalWitnessesTruncated?:boolean}|undefined;
      if(reply?.ok!==true||reply.requestId!==requestId||reply.scope?.id!==scopeId||
         !Number.isSafeInteger(reply.activationRevision)||!Array.isArray(reply.stageEvidence)||reply.stageEvidence.length>128||
         !Array.isArray(reply.journalEvidence)||reply.journalEvidence.length>128)
        throw new BrowserError(reply?.code??"INVALID_RESPONSE","Exact historical inspection unavailable.");
      const sha=/^[a-f0-9]{64}$/;
      const stages=new Map<string,StageEvidence>();
      for(const item of [...reply.stageEvidence.map(row=>({...row,kind:"stage" as const})),
        ...reply.journalEvidence.map(row=>({...row,kind:"journal" as const}))]){
        if(!item||typeof item.id!=="string"||typeof item.state!=="string"||typeof item.pending!=="boolean"||
           [item.expectedDigest,item.observedDigest,item.inspection].some(v=>v!==null&&(typeof v!=="string"||!sha.test(v))))
          throw new BrowserError("INVALID_RESPONSE","Invalid historical stage evidence.");
        stages.set(item.kind+":"+item.id,item);
      }
      stageInspection={scopeId,activationRevision:reply.activationRevision!,stages};

      const lines=[...stages.values()].map(row=>(row.kind==="journal"?"Journal ":"Stage ")+row.id+" | "+row.state+" | "+(row.pending?"pending":"acknowledged")+
          "\nStored: "+(row.expectedDigest??"unavailable")+"\nObserved: "+(row.observedDigest??"unavailable")+
          (row.reason?"\n"+row.reason:"")+(row.paths??[]).map(path=>"\n"+path.path+": stored "+(path.expectedDigest??"unavailable")+" / observed "+(path.observedDigest??"missing")).join(""));
      const operations=reply.operationJournalWitnesses??[];
      if(!Array.isArray(operations)||operations.length>16||operations.some(row=>!row||
        typeof row.operationId!=='string'||!['UNKNOWN','PARTIAL'].includes(row.phase)||
        !/^(v2:)?[a-f0-9]{64}$/.test(row.receiptDigest)||!/^v2:[a-f0-9]{64}$/.test(row.browserIntentDigest)||
        !/^[a-f0-9]{64}$/.test(row.browserDocumentDigest)||!/^v2:[a-f0-9]{64}$/.test(row.segmentDigest)||
        !Number.isSafeInteger(row.segmentCount)||row.segmentCount<0||row.segmentCount>128))
        throw new BrowserError("INVALID_RESPONSE","Invalid historical Operation journal evidence.");
      for(const row of operations)lines.push(`Operation journal ${row.operationId} | ${row.phase}\nReceipt ${row.receiptDigest}\nIntent ${row.browserIntentDigest}\nDocument ${row.browserDocumentDigest}\nSegments (${row.segmentCount}) ${row.segmentDigest}`);
      if(reply.operationJournalWitnessesTruncated===true)lines.push("Enter an Operation ID to inspect an exact retained journal.");
      if(operationId&&!operations.length)lines.push("Verified original journal evidence is unavailable for this Operation.");
      recoveryStageDetails.textContent=lines.join("\n");
      const placeholder=document.createElement("option");placeholder.value="";placeholder.textContent="Select verified retained evidence";recoveryStage.append(placeholder);
      for(const [key,row] of stages)if(row.inspection){
        const option=document.createElement("option");option.value=key;option.textContent=row.kind+" "+row.id+" | "+row.state;recoveryStage.append(option);
      }
      recoveryStage.disabled=recoveryStage.options.length<=1;
      recoveryEvidence.disabled=recoveryStage.disabled;
      recoveryError.textContent=recoveryStage.disabled?"No eligible acknowledgement. Retain the evidence; native journals require exact idle readback or original Gateway recovery.":"Inspect the stored and observed digests before acknowledgement. Original effect remains unchanged.";
    }catch(error){resetStageInspection();recoveryError.textContent="Historical scope inspection failed ("+(error instanceof BrowserError?error.code:"STORAGE_UNAVAILABLE")+").";}
    finally{recoveryBusy=false;recoveryOperationId.disabled=recoveryScopeInspect.disabled=recoveryInspect.disabled=
      recoveryExport.disabled=recoveryReachability.disabled=recoveryScope.disabled=false;stageEligibility();}
  })();
});
recoveryStage.addEventListener("change",stageEligibility);
recoveryEvidence.addEventListener("input",stageEligibility);
recoveryAcknowledge.addEventListener("click",event=>{
  const inspected=stageInspection;
  const stage=inspected?.stages.get(recoveryStage.value);
  const evidence=recoveryEvidence.value.trim();
  if(!event.isTrusted||recoveryBusy||!inspected||!stage?.inspection||!evidence||
     inspected.scopeId!==recoveryScope.value)return;
  recoveryBusy=true;recoveryAcknowledge.disabled=recoveryScopeInspect.disabled=recoveryInspect.disabled=recoveryExport.disabled=recoveryReachability.disabled=recoveryScope.disabled=true;
  void (async()=>{
    try{
      const requestId=crypto.randomUUID();
      const reply=await browser.runtime.sendMessage({type:RECOVERY_CHANNEL,action:stage.kind==="journal"?"acknowledge-journal":"acknowledge-stage",requestId,
        scopeId:inspected.scopeId,...(stage.kind==="journal"?{journalId:stage.id}:{stageId:stage.id}),
        inspection:stage.inspection,activationRevision:inspected.activationRevision,evidence}) as
        {ok?:boolean;requestId?:string;scopeId?:string;stageId?:string;journalId?:string;acknowledged?:boolean;code?:string}|undefined;
      if(reply?.ok!==true||reply.requestId!==requestId||reply.scopeId!==inspected.scopeId||(stage.kind==="journal"?reply.journalId:reply.stageId)!==stage.id||reply.acknowledged!==true)
        throw new BrowserError(reply?.code??"EFFECT_UNKNOWN","Acknowledgement not verified.");
      recoveryError.textContent="Verified historical acknowledgement recorded. Original source, stage, root and effect remain unchanged.";
    }catch(error){recoveryError.textContent="Acknowledgement not verified ("+(error instanceof BrowserError?error.code:"EFFECT_UNKNOWN")+"). Inspect the original evidence again; do not replay automatically.";}
    finally{resetStageInspection();recoveryBusy=false;recoveryScopeInspect.disabled=recoveryInspect.disabled=recoveryExport.disabled=recoveryReachability.disabled=recoveryScope.disabled=false;}
  })();
});
recoveryExport.addEventListener("click",event=>downloadRecovery(event,"export"));
recoveryReachability.addEventListener("click",event=>downloadRecovery(event,"export-reachability"));
function downloadRecovery(event:Event,action:"export"|"export-reachability"):void{
  if(!event.isTrusted||recoveryBusy||!recoveryScopeIds.has(recoveryScope.value))return;
  const scopeId=recoveryScope.value;
  recoveryBusy=true;recoveryInspect.disabled=true;recoveryScope.disabled=true;recoveryExport.disabled=recoveryReachability.disabled=true;recoveryScopeInspect.disabled=true;resetStageInspection();
  recoveryError.textContent="";
  void (async()=>{
    try{
      const requestId=crypto.randomUUID();
      const response=await browser.runtime.sendMessage({type:RECOVERY_CHANNEL,action,requestId,scopeId}) as
        {ok?:boolean;requestId?:string;scopeId?:string;archive?:string;sha256?:string;code?:string}|undefined;
      if(!response||response.ok!==true||response.requestId!==requestId||response.scopeId!==scopeId||
         typeof response.archive!=="string"||typeof response.sha256!=="string"||
         response.archive.length>64*1024*1024||await digest(response.archive)!==response.sha256)
        throw new BrowserError(response?.code??"INVALID_RESPONSE","Historical export not verified.");
      const url=URL.createObjectURL(new Blob([response.archive],{type:"application/json"}));
      const label=action==="export"?"historical":"binding-reachability";
      const link=document.createElement("a");link.href=url;link.download="perch-"+label+"-"+scopeId.slice(0,16)+".json";
      try{document.body.append(link);link.click();}finally{link.remove();setTimeout(()=>URL.revokeObjectURL(url),60_000);}
      recoveryError.textContent=(action==="export"?"Archive":"Retention report")+" prepared for download. SHA-256: "+response.sha256;
    }catch(error){
      const code=error instanceof BrowserError?error.code:"STORAGE_UNAVAILABLE";
      lastFailure={stage:"recovery",code};recoveryError.textContent="Historical export unavailable ("+code+"). Stored evidence was not modified.";
    }finally{recoveryBusy=false;recoveryInspect.disabled=false;recoveryScope.disabled=false;recoveryExport.disabled=recoveryReachability.disabled=recoveryScopeInspect.disabled=!recoveryScopeIds.has(recoveryScope.value);}
  })();
}

const legacyAttachmentScopes=new Set<string>();
let legacyAttachmentsBusy=false;
function renderLegacyAttachmentActions():void{
  legacyAttachmentsInspect.disabled=legacyAttachmentsBusy;
  legacyAttachmentsScope.disabled=legacyAttachmentsBusy||legacyAttachmentScopes.size===0;
  legacyAttachmentsExport.disabled=legacyAttachmentsBusy||!legacyAttachmentScopes.has(legacyAttachmentsScope.value);
}
legacyAttachmentsScope.addEventListener("change",renderLegacyAttachmentActions);
legacyAttachmentsInspect.addEventListener("click",event=>{
  if(event.isTrusted&&!legacyAttachmentsBusy)void legacyAttachmentAction(false);
});
legacyAttachmentsExport.addEventListener("click",event=>{
  if(event.isTrusted&&!legacyAttachmentsBusy&&legacyAttachmentScopes.has(legacyAttachmentsScope.value))
    void legacyAttachmentAction(true);
});
async function legacyAttachmentAction(exporting:boolean):Promise<void>{
  const scopeId=legacyAttachmentsScope.value;
  legacyAttachmentsBusy=true;
  renderLegacyAttachmentActions();
  legacyAttachmentsStatus.textContent="";
  try{
    const requestId=crypto.randomUUID();
    const response=await browser.runtime.sendMessage({type:RECOVERY_CHANNEL,requestId,
      action:exporting?"legacy-artifact-export":"legacy-artifact-list",...(exporting?{scopeId}:{})}) as
      {ok?:boolean;requestId?:string;code?:string;scopeId?:string;archive?:string;sha256?:string;
        inventory?:{scopeId:string;artifactId:string|null;records:number}[]}|undefined;
    if(response?.ok!==true||response.requestId!==requestId)
      throw new BrowserError(response?.code??"INVALID_RESPONSE","Legacy attachment recovery is unavailable.");
    if(exporting){
      if(response.scopeId!==scopeId||typeof response.archive!=="string"||response.archive.length>16*1024*1024||
         typeof response.sha256!=="string"||await digest(response.archive)!==response.sha256)
        throw new BrowserError("INVALID_RESPONSE","Legacy attachment archive digest could not be verified.");
      const url=URL.createObjectURL(new Blob([response.archive],{type:"application/json"}));
      const link=document.createElement("a");link.href=url;link.download="perch-legacy-attachment-"+scopeId.slice(0,16)+".json";
      try{document.body.append(link);link.click();}finally{link.remove();setTimeout(()=>URL.revokeObjectURL(url),60_000);}
      legacyAttachmentsStatus.textContent="Archive prepared for download. SHA-256: "+response.sha256;
    }else{
      const items=response.inventory;
      if(!Array.isArray(items)||items.length>4096||items.some(item=>!item||!/^[a-f0-9]{64}$/.test(item.scopeId)||
         (item.artifactId!==null&&(typeof item.artifactId!=="string"||!/^[a-f0-9-]{36}$/.test(item.artifactId)))||
         !Number.isSafeInteger(item.records)||item.records<1||item.records>4096)||
         new Set(items.map(item=>item.scopeId)).size!==items.length)
        throw new BrowserError("INVALID_RESPONSE","Legacy attachment inventory could not be verified.");
      legacyAttachmentScopes.clear();legacyAttachmentsScope.replaceChildren();
      legacyAttachmentsScope.append(new Option("Select retained attachment records",""));
      for(const item of items){
        legacyAttachmentScopes.add(item.scopeId);
        legacyAttachmentsScope.append(new Option((item.artifactId??"Unattributed records")+" · "+item.records+" records",item.scopeId));
      }
      if(!items.length)legacyAttachmentsStatus.textContent="No legacy attachment records found.";
    }
  }catch(error){
    if(!exporting){legacyAttachmentScopes.clear();legacyAttachmentsScope.replaceChildren();}
    const code=error instanceof BrowserError?error.code:"STORAGE_UNAVAILABLE";
    legacyAttachmentsStatus.textContent="Legacy attachment recovery unavailable ("+code+").";
  }finally{legacyAttachmentsBusy=false;renderLegacyAttachmentActions();}
}

/** No network, IndexedDB access, page inspection or activation on debug export.
 * Only known scalars are passed to the allowlisting serializer.
 */
function optionsDebugJson():string{
  let version="unknown";
  try{version=browser.runtime.getManifest().version;}catch{/* offline/unavailable */}
  const match=/Firefox\/(\d{1,3})(?:\.|$)/.exec(navigator.userAgent);
  return serializeExtensionDebugReport({
    generatedAt:new Date().toISOString(),
    version,firefoxMajor:match?Number(match[1]):null,
    activation:current,requestPending:pending||pairingPending||recoveryInspect.disabled,
    pairingInspected:pairingView!==undefined,
    pairingApproved:pairingView?.approved===true,
    recovery:recoverySummary,lastFailure,completionTrace,
  });
}
function showReport():string{
  const report=optionsDebugJson();
  debugText.textContent=report;
  return report;
}
debugCopy.addEventListener("click",()=>{
  const report=showReport();
  debugStatus.textContent="";
  // Clipboard access from a direct user click; no new extension permission.
  if(!navigator.clipboard?.writeText){
    lastFailure={stage:"clipboard",code:"CLIPBOARD_UNAVAILABLE"};
    debugStatus.textContent="Clipboard unavailable. Select the JSON below or save it.";
    return;
  }
  void navigator.clipboard.writeText(report).then(()=>{
    debugStatus.textContent="Copied sanitized options diagnostics.";
  }).catch(()=>{
    lastFailure={stage:"clipboard",code:"CLIPBOARD_UNAVAILABLE"};
    debugStatus.textContent="Clipboard unavailable. Select the JSON below or save it.";
  });
});
debugSave.addEventListener("click",()=>{
  const report=showReport();
  try{
    const url=URL.createObjectURL(new Blob([report],{type:"application/json"}));
    const link=document.createElement("a");
    link.href=url;link.download="perch-mcp-xpi-debug.json";
    document.body.append(link);link.click();link.remove();
    // Firefox may start a download asynchronously after the synthetic click.
    setTimeout(()=>URL.revokeObjectURL(url),60_000);
    debugStatus.textContent="Saved sanitized options diagnostics.";
  }catch{
    debugStatus.textContent="Download unavailable. Select the JSON below and copy it.";
  }
});
for(const choice of choices)choice.addEventListener("change",render);
refresh.addEventListener("click",()=>{void command("status");});
activate.addEventListener("click",()=>{void command("activate");});
deactivate.addEventListener("click",()=>{void command("deactivate");});
render();
void command("status");
