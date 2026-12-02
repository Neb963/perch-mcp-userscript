import {BrowserError} from './native-types.js';
import {checkpointRootReceipt} from './binding-storage.js';
import {readHistoricalJournal,historicalJournalPending} from './historical-recovery.js';

const scopePattern=/^perch:binding-v2:[A-Za-z0-9_-]{1,128}:[A-Za-z0-9_-]{1,128}:(0|[1-9][0-9]{0,15}):(0|[1-9][0-9]{0,15}):[a-f0-9]{64}$/;
const uuid=/^[a-f0-9-]{36}$/;
const hash=/^[a-f0-9]{64}$/;
const bad=()=>new BrowserError('STORAGE_CORRUPT','Checkpoint retention metadata is malformed; no evidence was removed.');
type Row={key:string;epoch:number;id:string;createdAt:number;pinned:boolean;sha256:string|undefined;bytes:number};

export function checkpointRetentionKeys(keys:readonly string[],bindingPrefix:string,epoch:number):string[]{
  const match=scopePattern.exec(bindingPrefix);
  if(!match||!Number.isSafeInteger(Number(match[1]))||!Number.isSafeInteger(Number(match[2]))||
    !Number.isSafeInteger(epoch)||epoch<1)throw new BrowserError('BINDING_MISMATCH','Exact Binding required for checkpoint retention.');
  const prefix=bindingPrefix+':epoch:';
  return keys.filter(key=>{
    if(!key.startsWith(prefix))return false;
    const parts=/^([1-9][0-9]{0,15}):(.+)$/.exec(key.slice(prefix.length));
    if(!parts||!Number.isSafeInteger(Number(parts[1])))throw bad();
    if(Number(parts[1])>epoch)throw new BrowserError('STALE_EPOCH','A newer Binding writer exists.');
    return /^(?:checkpoint:|root:checkpoint:|journal:|stage:)/.test(parts[2]!);
  });
}

/** The current writer may intentionally change only the pin of an existing,
 * structurally verified checkpoint in its exact Binding. */
export function checkpointPinKeys(bindingPrefix:string,epoch:number,ownerEpoch:number,id:string):[string,string]{
  checkpointRetentionKeys([],bindingPrefix,epoch);
  if(!Number.isSafeInteger(ownerEpoch)||ownerEpoch<1||ownerEpoch>epoch||!uuid.test(id))
    throw new BrowserError('BINDING_MISMATCH','Checkpoint pin requires an exact retained Epoch and checkpoint ID.');
  const prefix=bindingPrefix+':epoch:'+ownerEpoch;
  return [prefix+':checkpoint:'+id,prefix+':root:checkpoint:'+id];
}
export function checkpointPinValue(metadata:unknown,root:unknown,ownerEpoch:number,id:string,pinned:boolean):Record<string,unknown>{
  if(!metadata||typeof metadata!=='object'||Array.isArray(metadata)||typeof pinned!=='boolean')throw bad();
  const row=metadata as Record<string,unknown>;
  if(row.id!==id||typeof row.revision!=='string'||typeof row.label!=='string'||
    typeof row.createdAt!=='number'||!Number.isSafeInteger(row.createdAt)||row.createdAt<0||
    typeof row.pinned!=='boolean'||typeof row.bytes!=='number'||!Number.isSafeInteger(row.bytes)||row.bytes<0||
    (row.sha256!==undefined&&(typeof row.sha256!=='string'||!hash.test(row.sha256))))throw bad();
  const receipt=checkpointRootReceipt(root,ownerEpoch);
  if(receipt.bytes!==row.bytes||(row.sha256!==undefined&&receipt.sha256!==row.sha256))throw bad();
  return {...row,pinned};
}

/** Select at most eight ordinary checkpoints beyond the five newest.
 * The caller reads all selected metadata and applies this plan inside
 * one strict IDB transaction. It never selects a chunk, journal or stage. */
export function planCheckpointRetirement(records:ReadonlyMap<string,unknown>,bindingPrefix:string,epoch:number):string[]{
  const keys=checkpointRetentionKeys([...records.keys()],bindingPrefix,epoch);
  const prefix=bindingPrefix+':epoch:';
  const rows:Row[]=[];
  const seen=new Set<string>(),held=new Set<string>(),staged=new Set<string>();
  let unclassifiedStage=false;
  for(const key of keys){
    const parts=/^([1-9][0-9]{0,15}):(.+)$/.exec(key.slice(prefix.length))!;
    const owner=Number(parts[1]),suffix=parts[2]!,value=records.get(key);
    if(suffix.startsWith('journal:')){
      const journal=readHistoricalJournal(value,suffix.slice(8));
      if(!journal)throw bad();
      if(journal.checkpointId!==undefined&&
          (typeof journal.checkpointId!=='string'||!uuid.test(journal.checkpointId)))throw bad();
      if(historicalJournalPending(journal)&&typeof journal.checkpointId==='string')held.add(journal.checkpointId);
    }else if(suffix.startsWith('stage:')){
      // Never retire a root that is needed to interpret retained staged
      // evidence. An older unattributed stage protects all checkpoints.
      if(!value||typeof value!=='object'||Array.isArray(value))throw bad();
      const stage=value as {objectName?:unknown};
      if(stage.objectName===undefined)unclassifiedStage=true;
      else if(typeof stage.objectName!=='string')throw bad();
      else if(stage.objectName.startsWith('checkpoint:')&&uuid.test(stage.objectName.slice(11)))
        staged.add(stage.objectName.slice(11));
      else if(stage.objectName!=='local')throw bad();
      if(owner===epoch)unclassifiedStage=true;
    }else if(suffix.startsWith('root:checkpoint:')){
      if(!uuid.test(suffix.slice(16)))throw bad();
      checkpointRootReceipt(value,owner);
    }else{
      const id=suffix.slice(11);
      if(!uuid.test(id)||seen.has(id)||!value||typeof value!=='object'||Array.isArray(value))throw bad();
      const row=value as Record<string,unknown>;
      if(typeof row.pinned!=='boolean')throw bad();
      const rootKey=prefix+owner+':root:checkpoint:'+id;
      checkpointPinValue(row,records.get(rootKey),owner,id,row.pinned);
      seen.add(id);
      rows.push({key,epoch:owner,id,createdAt:row.createdAt as number,pinned:row.pinned,sha256:row.sha256 as string|undefined,bytes:row.bytes as number});
    }
  }
  if(unclassifiedStage)return [];
  const ordinary=rows.filter(row=>!row.pinned&&!held.has(row.id)&&!staged.has(row.id))
    .sort((a,b)=>b.createdAt-a.createdAt||a.id.localeCompare(b.id));
  return ordinary.slice(5,13).filter(row=>row.sha256!==undefined)
    .flatMap(row=>[row.key,prefix+row.epoch+':root:checkpoint:'+row.id]);
}
