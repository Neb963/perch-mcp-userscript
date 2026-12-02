import { BrowserError, utf8 } from './native-types.js';
import { checkpointRetentionKeys } from './checkpoint-retention.js';
import { readHistoricalJournal, historicalJournalPending } from './historical-recovery.js';
import {checkTransfer,transferState,type Transfer} from './transfer-state.js';

const week = 7 * 86400000;
const resultBudget = 8 * 1024 * 1024;
const ordinary = new Set(['SUCCEEDED','REJECTED','CANCELLED']);
type OperationRecord = Record<string, unknown> & {operationId:string;epoch:number;status:string;createdAt:number;deadlineMs?:number;gatewayAcceptedAt?:number;resultExpiresAt?:number;result?:unknown};
export interface OperationRetentionPlan {deletes:string[];updates:Map<string,unknown>}

export function operationRetentionKeys(keys:readonly string[],bindingPrefix:string,epoch:number):string[]{
  // Reuse exact Binding inventory validation (including future Epoch fence).
  checkpointRetentionKeys(keys,bindingPrefix,epoch);
  const prefix=bindingPrefix+':epoch:';
  return keys.filter(key=>key.startsWith(prefix)&&/^\d+:(?:operation:|journal:|stage:|transfer:[^:]+:meta$)/.test(key.slice(prefix.length)));
}
export function planOperationRetention(records:ReadonlyMap<string,unknown>,bindingPrefix:string,epoch:number,now:number):OperationRetentionPlan {
  if(!Number.isSafeInteger(now)||now<0)throw new BrowserError('INVALID_INPUT','Invalid maintenance clock.');
  const keys=operationRetentionKeys([...records.keys()],bindingPrefix,epoch);
  const prefix=bindingPrefix+':epoch:';
  const protectedIds=new Set<string>();
  let staged=false;
  let ambiguous=false;
  const target='w2.'+bindingPrefix.split(':').slice(3,6).join('.');
  const rows:Array<{key:string;row:OperationRecord;size:number}>=[];
  for(const key of keys){
    const match=/^(\d+):(.+)$/.exec(key.slice(prefix.length))!;
    const owner=Number(match[1]),suffix=match[2]!,value=records.get(key);
    if(suffix.startsWith('stage:')){staged=true;continue;}
    if(suffix.startsWith('journal:')){
      const journal=readHistoricalJournal(value,suffix.slice(8));
      if(!journal)throw new BrowserError('STORAGE_CORRUPT','Malformed retained journal; operation maintenance stopped.');
      if(historicalJournalPending(journal)){
        if(journal.gatewayOperationId)protectedIds.add(journal.gatewayOperationId);
        else ambiguous=true;
      }
      continue;
    }
    if(suffix.startsWith('transfer:')){
      const stage=checkTransfer(value as Transfer|undefined);
      if(stage.target!==target)throw new BrowserError('STORAGE_CORRUPT','Retained transfer scope differs from Binding.');
      for(const operation of [stage.start,stage.commit]){
        if(operation===undefined)continue;
        if(!operation||typeof operation.operationId!=='string'||!/^[A-Za-z0-9_-]{1,128}$/.test(operation.operationId))
          throw new BrowserError('STORAGE_CORRUPT','Malformed retained transfer operation reference.');
        protectedIds.add(operation.operationId);
      }
      const state=transferState(stage,suffix.slice('transfer:'.length,-':meta'.length));
      if((state==='VERIFYING'||state==='DISPATCHED'||state==='HOLD')&&!stage.commit)ambiguous=true;
      continue;
    }
    const id=suffix.slice('operation:'.length);
    if(!value||typeof value!=='object'||Array.isArray(value))throw new BrowserError('STORAGE_CORRUPT','Malformed retained operation.');
    const row=value as OperationRecord;
    if(!/^[A-Za-z0-9_-]{1,128}$/.test(id)||row.operationId!==id||row.epoch!==owner||
      typeof row.status!=='string'||!['RUNNING','UNKNOWN','PARTIAL','SUCCEEDED','REJECTED','CANCELLED'].includes(row.status)||
      !Number.isSafeInteger(row.createdAt)||row.createdAt<0||
      (row.deadlineMs!==undefined&&(!Number.isSafeInteger(row.deadlineMs)||row.deadlineMs<0))||
      (row.gatewayAcceptedAt!==undefined&&(!Number.isSafeInteger(row.gatewayAcceptedAt)||row.gatewayAcceptedAt<row.createdAt))||
      (row.resultExpiresAt!==undefined&&(!Number.isSafeInteger(row.resultExpiresAt)||row.resultExpiresAt<0)))
      throw new BrowserError('STORAGE_CORRUPT','Malformed retained operation metadata.');
    rows.push({key,row,size:row.result===undefined?0:utf8.encode(JSON.stringify(row.result)).length});
  }
  if(rows.some(({row})=>row.gatewayAcceptedAt!==undefined&&row.gatewayAcceptedAt>now))
    throw new BrowserError('CLOCK_SKEW','The maintenance clock precedes a retained acknowledgement. Keep operation evidence intact.');
  const result:OperationRetentionPlan={deletes:[],updates:new Map()};
  if(staged||ambiguous)return result; // No deletion while unresolved evidence lacks an exact operation correlation.
  const eligible=rows.filter(({row})=>ordinary.has(row.status)&&!protectedIds.has(row.operationId)&&
    row.gatewayAcceptedAt!==undefined&&row.gatewayAcceptedAt<=now&&
    row.deadlineMs!==undefined&&row.deadlineMs<=now);
  eligible.sort((a,b)=>b.row.createdAt-a.row.createdAt||a.key.localeCompare(b.key));
  const eligibleKeys=new Set(eligible.map(x=>x.key));
  let retainedBytes=rows.filter(x=>!eligibleKeys.has(x.key)).reduce((sum,x)=>sum+x.size,0);
  for(let i=0;i<eligible.length;i++){
    const {key,row,size}=eligible[i]!;
    if(result.deletes.length+result.updates.size>=32)break;
    if(i>=1000||row.createdAt+week<now){result.deletes.push(key);continue;}
    if(row.result!==undefined&&((row.resultExpiresAt??0)<=now||retainedBytes+size>resultBudget)){
      const next={...row};
      delete next.result;delete next.resultExpiresAt;
      result.updates.set(key,next);
    }else retainedBytes+=size;
  }
  return result;
}
