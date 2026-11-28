import { BrowserError,type KeyValueStore } from "../../userscript/src/native-types.js";
import { listHistoricalRecoveryScopes,requireHistoricalRecoveryScope,
  readHistoricalJournal } from "../../userscript/src/historical-recovery.js";
import type { ExtensionSender } from "./state-broker.js";
import type { OperatorRuntime } from "./activation-handler.js";

export const RECOVERY_CHANNEL="PERCH_EXTENSION_RECOVERY_V1" as const;
const uuid=/^[a-f0-9-]{36}$/;
const sha=/^[a-f0-9]{64}$/;

/** Operator-only, read-only inspection. The active Perchance content bridge
 * cannot list foreign historical Holds or invoke this handler. No set/delete,
 * raw source-byte export or recovery acknowledgement is available here.
 */
export function installExtensionRecoveryReader(runtime:OperatorRuntime,
  store:KeyValueStore):void {
  runtime.onMessage.addListener((message,sender:ExtensionSender)=>{
    if(!message||typeof message!=="object"||Array.isArray(message)||
      (message as {type?:unknown}).type!==RECOVERY_CHANNEL)return undefined;
    const raw=message as Record<string,unknown>;
    const requestId=typeof raw.requestId==="string"&&uuid.test(raw.requestId)
      ? raw.requestId:"";
    if(sender.id!==runtime.id||sender.frameId!==0||
       sender.url!==runtime.getURL("manager.html")||
       (sender.origin!==undefined&&
         sender.origin!==runtime.getURL("").replace(/\/$/,"")))
      return Promise.resolve({ok:false,requestId,code:"SENDER_DENIED"});
    return (async()=>{
      try{
        if(!requestId||!["list","inspect"].includes(String(raw.action))||
           Object.keys(raw).some(k=>!["type","requestId","action","scopeId"].includes(k))||
           (raw.action==="list"&&"scopeId" in raw)||
           (raw.action==="inspect"&&
             (typeof raw.scopeId!=="string"||!sha.test(raw.scopeId))))
          throw new BrowserError("INVALID_INPUT","Invalid owner recovery command.");
        if(raw.action==="list"){
          const scopes=await listHistoricalRecoveryScopes(store);
          if(scopes.length>128)throw new BrowserError("LIMIT_EXCEEDED",
            "Too many historical scopes for a single manager view.");
          return {ok:true,requestId,scopes};
        }
        const selected=await requireHistoricalRecoveryScope(store,raw.scopeId as string);
        if(selected.journalKeys.length>128||selected.stageKeys.length>128)
          throw new BrowserError("LIMIT_EXCEEDED","Historical evidence exceeds display limit.");
        const journals=[];
        for(const key of selected.journalKeys){
          const id=key.slice(key.lastIndexOf(":")+1);
          const record=readHistoricalJournal(await store.get(key),id);
          journals.push({
            id, state:record?.state??"CORRUPT_OR_UNAVAILABLE",
            kind:record?.kind??null,createdAt:record?.createdAt??null,
            pathCount:record?.paths.length??null,
          });
        }
        return {ok:true,requestId,scope:selected.scope,journals,
          stages:selected.stageKeys.length,checkpoints:selected.scope.checkpointCount,
          readOnly:true};
      }catch(error){return {ok:false,requestId,
        code:error instanceof BrowserError?error.code:"STORAGE_UNAVAILABLE"};}
    })();
  });
}
