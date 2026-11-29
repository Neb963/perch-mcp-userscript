import { BrowserError,digest,type KeyValueStore } from "./native-types.js";
import { listHistoricalRecoveryScopes,requireHistoricalRecoveryScope,
  readHistoricalJournal,exportHistoricalRecovery,hasHistoricalEpochFence,historicalStageVerifiable,
  unresolvedHistoricalStages,acknowledgeHistoricalStage } from "./historical-recovery.js";
import {inspectBoundStage} from "./binding-storage.js";
import {ExtensionActivation} from "./activation.js";
import type { ExtensionSender } from "./state-broker.js";
import type { OperatorRuntime } from "./activation-handler.js";

export const RECOVERY_CHANNEL="PERCH_EXTENSION_RECOVERY_V1" as const;
const uuid=/^[a-f0-9-]{36}$/;
const sha=/^[a-f0-9]{64}$/;

/** Operator-only exact historical inspection/export and stage acknowledgement.
 * The content bridge cannot use this channel. Acknowledgement records only
 * a verified historical observation; it cannot rewrite a root, stage or journal.
 */
export function installExtensionRecoveryReader(runtime:OperatorRuntime,
  store:KeyValueStore,activation=new ExtensionActivation(store)):void {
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

        const acknowledging=raw.action==="acknowledge-stage";
        const fields=["type","requestId","action",...(raw.action==="list"?[]:["scopeId"]),
          ...(acknowledging?["stageId","inspection","activationRevision","evidence"]:[])];
        if(!requestId||!["list","inspect","export","acknowledge-stage"].includes(String(raw.action))||
           Object.keys(raw).length!==fields.length||Object.keys(raw).some(k=>!fields.includes(k))||
           (raw.action!=="list"&&(typeof raw.scopeId!=="string"||!sha.test(raw.scopeId)))||
           (acknowledging&&(typeof raw.stageId!=="string"||!uuid.test(raw.stageId)||
             typeof raw.inspection!=="string"||!sha.test(raw.inspection)||
             !Number.isSafeInteger(raw.activationRevision)||Number(raw.activationRevision)<0||
             typeof raw.evidence!=="string"||!raw.evidence.trim()||raw.evidence.length>512)))
          throw new BrowserError("INVALID_INPUT","Invalid owner recovery command.");
        if(acknowledging){
          return activation.runWhileInactive(Number(raw.activationRevision),async()=>{
            const selected=await requireHistoricalRecoveryScope(store,raw.scopeId as string);
            const stageId=raw.stageId as string;
            const key=selected.prefix+":stage:"+stageId;
            if(!selected.stageKeys.includes(key)||
               !await hasHistoricalEpochFence(store,selected.prefix,selected.scope.epoch))
              throw new BrowserError("SCOPE_DENIED","Historical Epoch has no verified supersession fence.");
            const stage=await inspectBoundStage(store,selected.prefix,stageId);
            const token=await digest(JSON.stringify([selected.scope.id,stage,raw.activationRevision]));
            if(token!==raw.inspection||!historicalStageVerifiable(stage))
              throw new BrowserError("STALE_REVISION","Historical stage evidence changed.");
            if((await unresolvedHistoricalStages(store,selected.prefix,[key])).length)
              await acknowledgeHistoricalStage(store,selected.prefix,stage,(raw.evidence as string).trim());
            if((await unresolvedHistoricalStages(store,selected.prefix,[key])).length||
              await store.get("perch:installation-id")!==selected.scope.installationId)
              throw new BrowserError("EFFECT_UNKNOWN","Historical acknowledgement could not be verified.");
            return {ok:true,requestId,scopeId:selected.scope.id,stageId,acknowledged:true};
          });
        }
        if(raw.action==="list"){
          const scopes=await listHistoricalRecoveryScopes(store);
          if(scopes.length>128)throw new BrowserError("LIMIT_EXCEEDED",
            "Too many historical scopes for a single manager view.");
          return {ok:true,requestId,scopes};
        }
        if(raw.action==="export"){
          const scopeId=raw.scopeId as string;
          const archive=await exportHistoricalRecovery(store,scopeId);
          return {ok:true,requestId,scopeId,archive,sha256:await digest(archive)};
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

        const view=await activation.status();
        const fenced=await hasHistoricalEpochFence(store,selected.prefix,selected.scope.epoch).catch(()=>false);
        const stageEvidence=[];
        for(const key of selected.stageKeys){
          const id=key.slice((selected.prefix+":stage:").length);
          try{
            const stage=await inspectBoundStage(store,selected.prefix,id);
            const pending=(await unresolvedHistoricalStages(store,selected.prefix,[key])).length>0;
            const eligible=uuid.test(id)&&!view.enabled&&fenced&&pending&&historicalStageVerifiable(stage);
            stageEvidence.push({id,state:stage.observedState,pending,
              expectedDigest:stage.stagedSourceHash,observedDigest:stage.observedSourceHash,
              inspection:eligible?await digest(JSON.stringify([selected.scope.id,stage,view.revision])):null});
          }catch{
            stageEvidence.push({id,state:"CORRUPT_OR_UNAVAILABLE",pending:true,
              expectedDigest:null,observedDigest:null,inspection:null});
          }
        }
        return {ok:true,requestId,scope:selected.scope,journals,
          stages:selected.stageKeys.length,stageEvidence,activationRevision:view.revision,
          checkpoints:selected.scope.checkpointCount,readOnly:true};
      }catch(error){return {ok:false,requestId,
        code:error instanceof BrowserError?error.code:"STORAGE_UNAVAILABLE"};}
    })();
  });
}
