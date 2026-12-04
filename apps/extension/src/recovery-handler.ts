import { BrowserError,digest,type KeyValueStore } from "./native-types.js";
import { listHistoricalRecoveryScopes,requireHistoricalRecoveryScope,
  readHistoricalJournal,exportHistoricalRecovery,hasHistoricalEpochFence,historicalStageVerifiable,
  unresolvedHistoricalStages,acknowledgeHistoricalStage,historicalJournalPending,type HistoricalJournal } from "./historical-recovery.js";
import {inspectBoundStage} from "./binding-storage.js";
import {ExtensionActivation} from "./activation.js";
import {nativeRecoveryPaths,validNativeRecoveryObservation,type NativeRecoveryReader,type NativeRecoveryObservation} from "./native-recovery-proof.js";
import type { ExtensionSender } from "./state-broker.js";
import type { OperatorRuntime } from "./activation-handler.js";
import {isCanonicalUuid} from '../../../packages/contracts/src/uuid.js';
import {exportLegacyArtifactInventory,listLegacyArtifactInventory} from './legacy-artifact-recovery.js';
import {exportBindingReachability} from './binding-reachability.js';
import type {CompletionOutbox,HistoricalOperationJournalWitness} from './completion-outbox.js';

export const RECOVERY_CHANNEL="PERCH_EXTENSION_RECOVERY_V1" as const;
const sha=/^[a-f0-9]{64}$/;
const journalIdPattern=/^[A-Za-z0-9_-]{1,128}$/;
const nativeJournalEligible=(row:HistoricalJournal)=>historicalJournalPending(row)&&!row.gatewayOperationId&&
  (row.kind===undefined||row.kind==="SOURCE")&&row.paths.length<=64&&nativeRecoveryPaths(row.paths);
function journalObservation(row:HistoricalJournal,proof:NativeRecoveryObservation){
  return {sourceRevision:proof.sourceRevision,paths:row.paths.map(path=>({path,expectedDigest:row.plannedPaths?.[path]??null,
    observedDigest:proof.paths[path]??null}))};
}

/** Operator-only exact historical inspection/export and stage acknowledgement.
 * The content bridge cannot use this channel. Acknowledgement records only
 * a verified historical observation; it cannot rewrite a root, stage or journal.
 */
export function installExtensionRecoveryReader(runtime:OperatorRuntime,
  store:KeyValueStore,activation=new ExtensionActivation(store),readNative?:NativeRecoveryReader,
  completion?:Pick<CompletionOutbox,'inspectHistoricalReceipt'>):void {
  runtime.onMessage.addListener((message,sender:ExtensionSender)=>{
    if(!message||typeof message!=="object"||Array.isArray(message)||
      (message as {type?:unknown}).type!==RECOVERY_CHANNEL)return undefined;
    const raw=message as Record<string,unknown>;
    const requestId=isCanonicalUuid(raw.requestId,4)
      ? raw.requestId:"";
    if(sender.id!==runtime.id||sender.frameId!==0||
       sender.url!==runtime.getURL("manager.html")||
       (sender.origin!==undefined&&
         sender.origin!==runtime.getURL("").replace(/\/$/,"")))
      return Promise.resolve({ok:false,requestId,code:"SENDER_DENIED"});
    return (async()=>{
      try{
        if(raw.action==="legacy-artifact-list"||raw.action==="legacy-artifact-export"){
          const exporting=raw.action==="legacy-artifact-export";
          const keys=["type","requestId","action",...(exporting?["scopeId"]:[])];
          if(!requestId||Object.keys(raw).length!==keys.length||Object.keys(raw).some(key=>!keys.includes(key))||
             exporting&&(typeof raw.scopeId!=="string"||!sha.test(raw.scopeId)))
            throw new BrowserError("INVALID_INPUT","Invalid legacy attachment recovery command.");
          if(!exporting)return {ok:true,requestId,inventory:await listLegacyArtifactInventory(store)};
          const scopeId=raw.scopeId as string;
          const archive=await exportLegacyArtifactInventory(store,scopeId);
          return {ok:true,requestId,scopeId,archive,sha256:await digest(archive)};
        }

        const acknowledging=raw.action==="acknowledge-stage"||raw.action==="acknowledge-journal";
        const journalAck=raw.action==="acknowledge-journal";
        const exactOperation=raw.action==='inspect'&&raw.operationId!==undefined;
        const fields=["type","requestId","action",...(raw.action==="list"?[]:["scopeId"]),
          ...(exactOperation?['operationId']:[]),
          ...(acknowledging?[journalAck?"journalId":"stageId","inspection","activationRevision","evidence"]:[])];
        if(!requestId||!["list","inspect","export","export-reachability","acknowledge-stage","acknowledge-journal"].includes(String(raw.action))||
           Object.keys(raw).length!==fields.length||Object.keys(raw).some(k=>!fields.includes(k))||
           (raw.action!=="list"&&(typeof raw.scopeId!=="string"||!sha.test(raw.scopeId)))||
           exactOperation&&!isCanonicalUuid(raw.operationId)||
           (acknowledging&&((journalAck?(typeof raw.journalId!=="string"||!journalIdPattern.test(raw.journalId)):
             !isCanonicalUuid(raw.stageId,4))||
             typeof raw.inspection!=="string"||!sha.test(raw.inspection)||
             !Number.isSafeInteger(raw.activationRevision)||Number(raw.activationRevision)<0||
             typeof raw.evidence!=="string"||!raw.evidence.trim()||raw.evidence.length>512)))
          throw new BrowserError("INVALID_INPUT","Invalid owner recovery command.");
        if(acknowledging){
          return await activation.runWhileInactive(Number(raw.activationRevision),async()=>{
            const selected=await requireHistoricalRecoveryScope(store,raw.scopeId as string);
            if(journalAck){
              const journalId=raw.journalId as string;
              const key=selected.prefix+":journal:"+journalId;
              if(!readNative||!selected.journalKeys.includes(key)||
                 !await hasHistoricalEpochFence(store,selected.prefix,selected.scope.epoch))
                throw new BrowserError("SCOPE_DENIED","Historical journal requires an exact supersession fence and native readback.");
              const original=await store.get(key);
              const row=readHistoricalJournal(original,journalId);
              if(!row||!nativeJournalEligible(row))
                throw new BrowserError("SCOPE_DENIED","Journal requires original Gateway recovery or a different retained evidence reader.");
              if(!store.compareAndSet)
                throw new BrowserError("STORAGE_UNSUPPORTED","Atomic historical journal acknowledgement is unavailable.");
              const rootKey=selected.prefix+':root:local',root=await store.get(rootKey);
              const fingerprint=await digest(JSON.stringify(original));
              const proof=await readNative(selected.scope.nativeIdentityDigest,row.paths);
              if(!validNativeRecoveryObservation(proof,row.paths))
                throw new BrowserError("SOURCE_READBACK_UNAVAILABLE","Native recovery proof is unavailable.");
              const observation=journalObservation(row,proof);
              const token=await digest(JSON.stringify([selected.scope.id,journalId,fingerprint,observation,raw.activationRevision,
                [root!==undefined,root]]));
              const current=await store.get(key);
              if(token!==raw.inspection||current===undefined||await digest(JSON.stringify(current))!==fingerprint||
                 await store.get("perch:installation-id")!==selected.scope.installationId)
                throw new BrowserError("STALE_REVISION","Historical journal or native revision changed.");
              const settled={...row,resolvedByOperator:true,inspectedRevision:proof.sourceRevision,
                inspectedNativeRevision:proof.sourceRevision,resolvedAt:Date.now(),operatorEvidence:(raw.evidence as string).trim()};
              let failure:unknown,committed:boolean|undefined;
              try{committed=await store.compareAndSet(key,original,settled,undefined,{key:rootKey,expected:root});}
              catch(error){failure=error;}
              if(committed===false)
                throw new BrowserError("STALE_REVISION","Historical journal or local root changed before acknowledgement.");
              const observed=await store.get(key);
              if(observed===undefined||await digest(JSON.stringify(observed))!==await digest(JSON.stringify(settled)))
                throw new BrowserError("EFFECT_UNKNOWN","Historical journal acknowledgement could not be verified.",String(failure?"Storage acknowledgement unavailable.":"Inspect retained evidence."));
              return {ok:true,requestId,scopeId:selected.scope.id,journalId,acknowledged:true};
            }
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
        if(raw.action==="export"||raw.action==="export-reachability"){
          const scopeId=raw.scopeId as string;
          const archive=raw.action==="export"?await exportHistoricalRecovery(store,scopeId):await exportBindingReachability(store,scopeId);
          return {ok:true,requestId,scopeId,archive,sha256:await digest(archive)};
        }
        const selected=await requireHistoricalRecoveryScope(store,raw.scopeId as string);
        if(selected.journalKeys.length>128||selected.stageKeys.length>128)
          throw new BrowserError("LIMIT_EXCEEDED","Historical evidence exceeds display limit.");

        const view=await activation.status();
        const rootKey=selected.prefix+':root:local',root=await store.get(rootKey);
        const fenced=await hasHistoricalEpochFence(store,selected.prefix,selected.scope.epoch).catch(()=>false);
        const rows=await Promise.all(selected.journalKeys.map(async key=>{
          const id=key.slice(key.lastIndexOf(":")+1);
          const original=await store.get(key);
          return {id,original,record:readHistoricalJournal(original,id)};
        }));
        const eligible=rows.filter(row=>row.record&&nativeJournalEligible(row.record));
        const selectedPaths=[...new Set(eligible.flatMap(row=>row.record!.paths))].sort();
        let proof:NativeRecoveryObservation|undefined;
        if(readNative&&!view.enabled&&fenced&&nativeRecoveryPaths(selectedPaths)){
          try{const candidate=await readNative(selected.scope.nativeIdentityDigest,selectedPaths);
            if(validNativeRecoveryObservation(candidate,selectedPaths))proof=candidate;
          }catch{/* No native evidence is not an acknowledgement. */}
        }
        const journals=[],journalEvidence=[];
        for(const {id,original,record} of rows){
          journals.push({id,state:record?.state??"CORRUPT_OR_UNAVAILABLE",
            kind:record?.kind??null,createdAt:record?.createdAt??null,pathCount:record?.paths.length??null});
          const observation=record&&proof&&nativeJournalEligible(record)?journalObservation(record,proof):null;
          const token=observation?await digest(JSON.stringify([selected.scope.id,id,await digest(JSON.stringify(original)),observation,
            view.revision,[root!==undefined,root]])):null;
          journalEvidence.push({id,state:record?.state??"CORRUPT_OR_UNAVAILABLE",
            pending:record?historicalJournalPending(record):true,expectedDigest:record?.plannedHash??null,
            observedDigest:observation?.sourceRevision??null,paths:observation?.paths??[],inspection:token,
            reason:record?.gatewayOperationId?"Original Gateway recovery required.":token?null:"Exact idle native readback or supersession fence unavailable."});
        }
        const stageEvidence=[];
        for(const key of selected.stageKeys){
          const id=key.slice((selected.prefix+":stage:").length);
          try{
            const stage=await inspectBoundStage(store,selected.prefix,id);
            const pending=(await unresolvedHistoricalStages(store,selected.prefix,[key])).length>0;
            const eligible=isCanonicalUuid(id,4)&&!view.enabled&&fenced&&pending&&historicalStageVerifiable(stage);
            stageEvidence.push({id,state:stage.observedState,pending,
              expectedDigest:stage.stagedSourceHash,observedDigest:stage.observedSourceHash,
              inspection:eligible?await digest(JSON.stringify([selected.scope.id,stage,view.revision])):null});
          }catch{
            stageEvidence.push({id,state:"CORRUPT_OR_UNAVAILABLE",pending:true,
              expectedDigest:null,observedDigest:null,inspection:null});
          }
        }
        const completionPrefix=selected.prefix+':compat:completion:';
        const completionKeys=exactOperation?[completionPrefix+raw.operationId]:
          selected.keys.filter(key=>key.startsWith(completionPrefix));
        const operationJournalWitnesses:HistoricalOperationJournalWitness[]=[];
        if(completion){
          for(const key of completionKeys.slice(0,16)){
            try{
              const verified=await completion.inspectHistoricalReceipt(key);
              if(verified)operationJournalWitnesses.push(verified);
            }catch{/* Corrupt or incomplete records stay available through exact recovery export. */}
          }
        }
        if(await store.get('perch:installation-id')!==selected.scope.installationId)
          throw new BrowserError('SCOPE_DENIED','Installation identity changed during historical inspection.');
        return {ok:true,requestId,scope:selected.scope,journals,
          stages:selected.stageKeys.length,stageEvidence,journalEvidence,activationRevision:view.revision,
          checkpoints:selected.scope.checkpointCount,readOnly:true,operationJournalWitnesses,
          operationJournalWitnessesTruncated:completionKeys.length>16};
      }catch(error){return {ok:false,requestId,
        code:error instanceof BrowserError?error.code:"STORAGE_UNAVAILABLE"};}
    })();
  });
}
