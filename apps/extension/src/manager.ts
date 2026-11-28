import { BrowserError } from "../../userscript/src/native-types.js";
import { MANAGER_CHANNEL } from "./activation-handler.js";
import { PAIRING_APPROVAL_CHANNEL } from "./storage-lease-authority.js";
import { RECOVERY_CHANNEL } from "./recovery-handler.js";

declare const browser: {
  runtime: { sendMessage(message:unknown):Promise<unknown> };
};
type View={revision:number;enabled:boolean;hasInstallationId:boolean;
  mode:"UNINITIALIZED"|"INACTIVE"|"ACTIVE"};
type Reply={ok:boolean;requestId:string;view?:View;code?:string;
  pauseConfirmed?:boolean};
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
const pairingCheck=element<HTMLInputElement>("ack-pairing");
const recoveryInspect=element<HTMLButtonElement>("recovery-inspect");
const recoveryDetails=element<HTMLElement>("recovery-details");
const recoveryError=element<HTMLElement>("recovery-error");
type PairingView={origin:string;pairingInstanceId:string;approved:boolean};
let pairingView:PairingView|undefined;
let pairingPending=false;
const choices=[
  element<HTMLInputElement>("ack-legacy"),
  element<HTMLInputElement>("ack-effects"),
  element<HTMLInputElement>("ack-fresh"),
];
let current:View|undefined;
let pending=false;
function render():void{
  const checked=choices.every(x=>x.checked);
  refresh.disabled=pending;
  activate.disabled=pending||!current||current.enabled||!checked;
  deactivate.disabled=pending||!current||!current.enabled;
  pairingRefresh.disabled=pending||pairingPending||current?.enabled!==true;
  pairingApprove.disabled=pending||pairingPending||current?.enabled!==true||
    pairingView===undefined||pairingView.approved||!pairingCheck.checked;
  pairingText.textContent=pairingView?
    "HTTPS origin: "+pairingView.origin+"\nPairing instance: "+
      pairingView.pairingInstanceId+"\nApproved: "+(pairingView.approved?"YES":"NO"):
    "Pairing has not been inspected.";
  if(!current)state.textContent="Unavailable — runtime not verified";
  else state.textContent=current.enabled?"Active — fresh pairing required":
    "Inactive (EX1) — activation requires owner consent";
  details.textContent=current?[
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
    if(action==="deactivate" && result.pauseConfirmed===false)
      errorText.textContent="Browser storage is paused. One or more editor tabs did not acknowledge local Stop; inspect Holds before resuming.";
    if(action!=="status")for(const check of choices)check.checked=false;
  }catch(error){
    // No provider calls or retries on uncertain manager state.
    const code=error instanceof BrowserError?error.code:"ACTIVATION_UNAVAILABLE";
    errorText.textContent="Activation not confirmed ("+code+"). Refresh status before retrying.";
  }finally{pending=false;render();}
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
      pairingView={...pairingView!,approved:true};
    }
    pairingCheck.checked=false;
  }catch(error){
    pairingView=undefined;pairingCheck.checked=false;
    pairingError.textContent="Pairing not approved ("+
      (error instanceof BrowserError?error.code:"PAIRING_UNAVAILABLE")+
      "). Pair inside the editor, then inspect again.";
  }finally{pairingPending=false;render();}
}
pairingCheck.addEventListener("change",render);
pairingRefresh.addEventListener("click",()=>{void pairingAction("status");});
pairingApprove.addEventListener("click",()=>{void pairingAction("approve");});
async function inspectRecovery():Promise<void>{
  recoveryInspect.disabled=true;recoveryError.textContent="";
  try{
    const requestId=crypto.randomUUID();
    const response=await browser.runtime.sendMessage({
      type:RECOVERY_CHANNEL,action:"list",requestId,
    }) as {ok?:boolean;requestId?:string;code?:string;
      scopes?:Array<{id:string;workspaceId:string;epoch:number;
        journalCount:number;stageCount:number;checkpointCount:number}>}|undefined;
    if(!response||response.ok!==true||response.requestId!==requestId||
       !Array.isArray(response.scopes))
      throw new BrowserError(response?.code??"STORAGE_UNAVAILABLE",
        "Recovery scope index unavailable.");
    const lines=response.scopes.slice(0,128).map(scope=>
      "Workspace: "+scope.workspaceId+
      " | Epoch: "+scope.epoch+
      " | Holds: "+scope.journalCount+
      " | Stages: "+scope.stageCount+
      " | Checkpoints: "+scope.checkpointCount+
      " | Scope digest: "+scope.id);
    recoveryDetails.textContent=lines.length?lines.join("\n"):"No retained historical scopes found.";
  }catch(error){
    recoveryDetails.textContent="";
    recoveryError.textContent="Historical inspection unavailable ("+
      (error instanceof BrowserError?error.code:"STORAGE_UNAVAILABLE")+
      "); data was not modified.";
  }finally{recoveryInspect.disabled=false;}
}
recoveryInspect.addEventListener("click",()=>{void inspectRecovery();});
for(const choice of choices)choice.addEventListener("change",render);
refresh.addEventListener("click",()=>{void command("status");});
activate.addEventListener("click",()=>{void command("activate");});
deactivate.addEventListener("click",()=>{void command("deactivate");});
render();
void command("status");
