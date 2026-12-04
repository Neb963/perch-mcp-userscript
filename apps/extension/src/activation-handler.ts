import { BrowserError } from "./native-types.js";
import { ExtensionActivation,type ActivationAcknowledgment } from "./activation.js";
import { authorizeStorageSender,type ExtensionSender } from "./state-broker.js";
import {isCanonicalUuid} from '../../../packages/contracts/src/uuid.js';

export const MANAGER_CHANNEL="PERCH_EXTENSION_OWNER_V1" as const;
export const BOOT_CHANNEL="PERCH_EXTENSION_BOOTSTRAP_V1" as const;
export interface OperatorRuntime {
  id:string;
  getURL(path:string):string;
  onMessage:{
    addListener(handler:(message:unknown,sender:ExtensionSender)=>
      Promise<unknown>|undefined):void;
  };
}
interface ManagerCommand {
  type:typeof MANAGER_CHANNEL;
  action:"status"|"activate"|"deactivate";
  requestId:string;
  expectedRevision?:number;
  acknowledged?:ActivationAcknowledgment;
}
function parseManager(raw:Record<string,unknown>):ManagerCommand {
  const allowed=["type","action","requestId","expectedRevision","acknowledged"];
  if(raw.type!==MANAGER_CHANNEL || !["status","activate","deactivate"].includes(String(raw.action))||
     !isCanonicalUuid(raw.requestId,4) ||
     Object.keys(raw).some(k=>!allowed.includes(k)))
    throw new BrowserError("INVALID_INPUT","Malformed extension manager operation.");
  const action=raw.action as ManagerCommand["action"];
  if(action==="status") {
    if("expectedRevision" in raw||"acknowledged" in raw)
      throw new BrowserError("INVALID_INPUT","Status request must not mutate state.");
  }else{
    if(!Number.isSafeInteger(raw.expectedRevision) ||
       (raw.expectedRevision as number)<0 || (raw.expectedRevision as number)>1_000_000 ||
       (action==="deactivate"&&"acknowledged" in raw))
      throw new BrowserError("INVALID_INPUT","Activation transition revision or arguments invalid.");
  }
  return raw as unknown as ManagerCommand;
}
function managerSender(sender:ExtensionSender,runtime:OperatorRuntime):boolean {
  return sender.id===runtime.id&&sender.frameId===0 &&
    sender.url===runtime.getURL("manager.html") &&
    (sender.origin===undefined ||
       sender.origin===runtime.getURL("").replace(/\/$/,""));
}
/** Install only in the privileged extension background event page. A
 * Perchance content script cannot invoke owner activation; the content
 * bootstrap is read-only and never receives stored identities or credentials.
 */
export function installExtensionActivationHandler(
  runtime:OperatorRuntime,activation:ExtensionActivation,
  onDeactivation:()=>Promise<boolean>,
  completionDiagnostics?:()=>unknown,
):void {
  runtime.onMessage.addListener((message,sender)=>{
    if(!message||typeof message!=="object"||Array.isArray(message))
      return undefined;
    const raw=message as Record<string,unknown>;
    if(raw.type!==MANAGER_CHANNEL&&raw.type!==BOOT_CHANNEL)
      return undefined;
    const requestId=isCanonicalUuid(raw.requestId,4)
      ?raw.requestId:"00000000-0000-0000-0000-000000000000";
    if(raw.type===BOOT_CHANNEL) {
      if(Object.keys(raw).sort().join(",")!=="requestId,type" ||
         !authorizeStorageSender(sender,runtime.id))
        return Promise.resolve({ok:false,requestId,code:"SENDER_DENIED"});
      if(!isCanonicalUuid(raw.requestId,4))return Promise.resolve({ok:false,requestId,code:'INVALID_INPUT'});
      return activation.status().then(view=>({
        ok:true,requestId,active:view.enabled,mode:view.mode,
      })).catch(()=>({ok:false,requestId,code:"STORAGE_UNAVAILABLE"}));
    }
    if(!managerSender(sender,runtime))
      return Promise.resolve({ok:false,requestId,code:"SENDER_DENIED"});
    return (async()=>{
      try{
        const command=parseManager(raw);
        const view=command.action==="status"
          ?await activation.status()
          :await activation.transition(command.action,command.expectedRevision!,
            command.requestId,command.acknowledged);
        const pauseConfirmed=command.action==="deactivate" ?
          await onDeactivation().catch(()=>false) : undefined;
        let completionTrace:unknown;
        try{completionTrace=completionDiagnostics?.();}catch{ /* Optional diagnostics cannot affect activation. */ }
        return {ok:true,requestId,view,
          ...(completionTrace===undefined?{}:{completionTrace}),
          ...(pauseConfirmed===undefined?{}:{pauseConfirmed})};
      }catch(error){
        // Never expose a stored installation ID, local key/value, exception
        // stack or credential to an options-page response.
        return {ok:false,requestId,
          code:error instanceof BrowserError?error.code:"ACTIVATION_EFFECT_UNKNOWN"};
      }
    })();
  });
}
