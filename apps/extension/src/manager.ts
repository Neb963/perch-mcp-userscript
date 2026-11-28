import { BrowserError } from "../../userscript/src/native-types.js";
import { MANAGER_CHANNEL } from "./activation-handler.js";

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
for(const choice of choices)choice.addEventListener("change",render);
refresh.addEventListener("click",()=>{void command("status");});
activate.addEventListener("click",()=>{void command("activate");});
deactivate.addEventListener("click",()=>{void command("deactivate");});
render();
void command("status");
