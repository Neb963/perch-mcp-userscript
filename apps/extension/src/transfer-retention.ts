import {BrowserError} from './native-types.js';
import {checkpointRetentionKeys} from './checkpoint-retention.js';
import {readHistoricalJournal,historicalJournalPending} from './historical-recovery.js';
import {checkTransfer,transferState,type Transfer} from './transfer-state.js';
import type {OperationRetentionPlan} from './operation-retention.js';

const transferKey=/^([1-9][0-9]*):transfer:([a-f0-9-]{36}):meta$/;
const operationId=/^[A-Za-z0-9_-]{1,128}$/;
const uuid=/^[a-f0-9-]{36}$/;
const sha256=/^[a-f0-9]{64}$/;
const validId=(value:unknown):value is string=>typeof value==='string'&&operationId.test(value);

export function transferRetentionKeys(keys:readonly string[],bindingPrefix:string,epoch:number):string[]{
  checkpointRetentionKeys(keys,bindingPrefix,epoch);
  const prefix=bindingPrefix+':epoch:';
  const metadata=keys.filter(key=>{
    if(!key.startsWith(prefix))return false;
    const match=transferKey.exec(key.slice(prefix.length));
    return !!match&&Number(match[1])<epoch;
  });
  if(!metadata.length)return [];
  return [...metadata,...keys.filter(key=>key.startsWith(prefix)&&/^\d+:(?:journal:|stage:)/.test(key.slice(prefix.length)))];
}

/** Prior Epoch only. The same strict transaction selects and applies the
 * plan. A caller cannot supply transfer IDs or deletion targets. */
export function planTransferRetention(keys:readonly string[],records:ReadonlyMap<string,unknown>,
  bindingPrefix:string,epoch:number,now:number):OperationRetentionPlan{
  if(!Number.isSafeInteger(now)||now<0)throw new BrowserError('INVALID_INPUT','Invalid transfer maintenance clock.');
  const selected=transferRetentionKeys(keys,bindingPrefix,epoch);
  const prefix=bindingPrefix+':epoch:';
  const scope=bindingPrefix.split(':');
  const target='w2.'+scope[3]+'.'+scope[4]+'.'+scope[5];
  const result:OperationRetentionPlan={deletes:[],updates:new Map()};
  const protectedIds=new Set<string>();
  for(const key of selected){
    const suffix=key.slice(prefix.length);
    if(/^\d+:stage:/.test(suffix))return result;
    const journalMatch=/^\d+:journal:(.+)$/.exec(suffix);
    if(journalMatch){
      const journal=readHistoricalJournal(records.get(key),journalMatch[1]!);
      if(!journal)throw new BrowserError('STORAGE_CORRUPT','Malformed transfer-associated journal.');
      if(historicalJournalPending(journal)){
        if(!journal.gatewayOperationId)return result;
        protectedIds.add(journal.gatewayOperationId);
      }
    }
  }
  for(const key of selected.sort()){
    if(!transferKey.test(key.slice(prefix.length)))continue;
    const stage=checkTransfer(records.get(key) as Transfer|undefined);
    if(stage.target!==target||!validId(stage.grantId))
      throw new BrowserError('STORAGE_CORRUPT','Transfer scope does not match its retained Binding.');
    // Legacy or ambiguous transition metadata is not deletion authority.
    if(stage.version!==2||typeof stage.transitionId!=='string'||!uuid.test(stage.transitionId)||
      !stage.start||!validId(stage.start.operationId)||typeof stage.start.digest!=='string'||!sha256.test(stage.start.digest)||
      (stage.commit&&!validId(stage.commit.operationId)))continue;
    if(protectedIds.has(stage.start.operationId)||stage.commit&&protectedIds.has(stage.commit.operationId))continue;
    const state=transferState(stage,transferKey.exec(key.slice(prefix.length))![2]!);
    const ordinary=state==='OPEN'&&!stage.commit&&!stage.result||
      (state==='ABORTED'||state==='REJECTED')&&!stage.result||
      state==='COMMITTED'&&stage.commit!==undefined&&stage.result?.status==='SUCCEEDED'&&
        stage.result.commitOperationId===stage.commit.operationId;
    if(!ordinary||(stage.retainUntil??stage.expiresAt)>now)continue;
    const remaining=32-result.deletes.length-result.updates.size;
    if(remaining<1)break;
    const stem=key.slice(0,-5)+':chunk:';
    const chunks=keys.filter(k=>k.startsWith(stem));
    if(chunks.some(k=>! /^(?:0|[1-9][0-9]*)$/.test(k.slice(stem.length))))
      throw new BrowserError('STORAGE_CORRUPT','Malformed transfer chunk inventory.');
    const remove=chunks.slice(0,remaining-1);
    result.deletes.push(...remove);
    if(remove.length===chunks.length){result.deletes.push(key);}
    else if(remove.length){
      const removed=new Set(remove);
      result.updates.set(key,{...stage,chunks:stage.chunks.filter(chunk=>!removed.has(stem+chunk.offset))});
    }
  }
  return result;
}
