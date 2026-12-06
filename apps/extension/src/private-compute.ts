import {z} from 'zod/v4';
import {canonicalOperationJson,captureElapsedBudget} from '../../../packages/contracts/src/canonical-operation.js';
import {browserToolSchemas,developmentToolArgs} from '../../../packages/contracts/src/development-v2.js';
import {readViewPermitPayload,stagedPublicationPayload,type SegmentWindow,type StagedPublication} from '../../../packages/contracts/src/operations-v2.js';
import {assertNoFilePathConflicts,pathMatchesRules} from '../../../packages/contracts/src/paths.js';
import {encodeTarget,nextGeneration} from '../../../packages/contracts/src/target.js';
import {isCanonicalUuid} from '../../../packages/contracts/src/uuid.js';
import {BoundObjectStore} from './binding-storage.js';
import {
  adoptBoundLocal,computeConflictingJournals,createBoundCheckpointRecord,matchesPlannedFiles,
  observeWorkspaceRevision,planSourceWrites,pruneRetainedCheckpointsAndJournals,publishBoundPrivateFiles,
  readLocalState,readUnresolvedJournals,type Journal,
} from './vfs.js';
import {operationDigestMatches,journalKey,validateJournalRead} from './operation-journal-access.js';
import {
  BrowserError,base64ToBytes,bytesToBase64,canonicalPath,digest,equalBytes,snapshotRevision,utf8,
  type FileWrite,type KeyValueStore,type NativeIdentity,
} from './native-types.js';
import type {VerifiedOperationJournal} from './storage-scope.js';
import type {TransactionFence} from './local-authority.js';

const MiB=1024*1024,MAX_FILE=16*MiB,MAX_CHUNK=192*1024,MAX_STAGED=64*MiB,MAX_SESSIONS=256;
const tokenSchema=z.string().refine(value=>isCanonicalUuid(value,4)),hash=z.string().regex(/^[a-f0-9]{64}$/);
const entry=z.strictObject({path:z.string().min(1).max(512),
  length:z.number().int().min(0).max(MAX_FILE).nullable(),sha256:hash.nullable()})
  .refine(x=>(x.length===null)===(x.sha256===null));
const nativeEntry=z.strictObject({path:z.string().min(1).max(512),
  length:z.number().int().min(0).max(MAX_FILE),sha256:hash});
const nativeIdentitySchema=z.custom<NativeIdentity>(val=>{
  if(!val||typeof val!=='object'||Array.isArray(val))return false;
  const o=val as Record<string,unknown>;
  if(Object.keys(o).some(k=>!['generatorId','slug','publicId','draftId'].includes(k)))return false;
  return typeof o.generatorId==='string'&&o.generatorId.length>=1&&o.generatorId.length<=256&&
    typeof o.slug==='string'&&o.slug.length<=256&&
    typeof o.draftId==='string'&&o.draftId.length<=256&&
    (o.publicId===undefined||(typeof o.publicId==='string'&&o.publicId.length<=256));
});
const nativeSnapshotMetaSchema=z.strictObject({
  revision:hash,
  identity:nativeIdentitySchema,
  files:z.array(nativeEntry).min(1).max(1002),
});
const nativePath= (path:string)=>!path.startsWith('scratch/')&&!path.startsWith('imports/');
const request=z.discriminatedUnion('action',[
  z.strictObject({action:z.literal('prepare'),args:z.unknown(),stepIndex:z.number().int().min(0).max(31).optional(),
    nativePaths:z.array(z.string().min(1).max(512)).max(256).optional()}),
  z.strictObject({action:z.literal('begin'),token:tokenSchema,files:z.array(entry).min(1).max(64),
    native:nativeSnapshotMetaSchema.optional()}),
  z.strictObject({action:z.literal('chunk'),token:tokenSchema,phase:z.enum(['write','native_before','native_after']).optional(),
    index:z.number().int().min(0).max(1001),
    offset:z.number().int().min(0).max(MAX_FILE),data:z.string().min(4).max(MAX_CHUNK/3*4)}),
  z.strictObject({action:z.literal('prepare_native'),token:tokenSchema}),
  z.strictObject({action:z.literal('dispatch_native'),token:tokenSchema}),
  z.strictObject({action:z.literal('fail_native'),token:tokenSchema,noNativeEffect:z.boolean(),
    status:z.enum(['PARTIAL','UNKNOWN']).optional(),
    committed:z.array(z.string().min(1).max(512)).max(64).optional(),
    uncertainPaths:z.array(z.string().min(1).max(512)).max(64).optional()}),
  z.strictObject({action:z.literal('begin_after_native'),token:tokenSchema,native:nativeSnapshotMetaSchema}),
  z.strictObject({action:z.literal('publish'),token:tokenSchema}),
  z.strictObject({action:z.literal('publish_native'),token:tokenSchema,
    allowUncertain:z.enum(['PARTIAL','UNKNOWN']).optional(),
    committed:z.array(z.string().min(1).max(512)).max(64).optional(),
    uncertainPaths:z.array(z.string().min(1).max(512)).max(64).optional()}),
  z.strictObject({action:z.literal('abort'),token:tokenSchema})
]);
export type RestrictedEntry={path:string;length:number|null;sha256:string|null};
export type RestrictedNativeSnapshotStage={revision:string;identity:NativeIdentity;files:Array<z.infer<typeof nativeEntry>&{bytes:Uint8Array;offset:number}>;reserved:number};
export type RestrictedNativePrepared={
  checkpointId:string;journalKey:string;journal:Journal;identity:NativeIdentity;
  beforeNativeRevision:string;plannedHash:string;plannedPaths:Record<string,string|null>;
  expectedNativeHash:string;expectedLocalFiles:Record<string,string>;baseLocalRevision:string;
};
export type RestrictedStage={
  files:Array<RestrictedEntry&{bytes:Uint8Array|null;offset:number}>;digest:string;reserved:number;
  computeSeal?:string;
  segmentWindow?:{issuedAt:number;expiresAt:number;fence:TransactionFence};
  beforePublicationPermit?:true;
  nativeBefore?:RestrictedNativeSnapshotStage;nativePrepared?:RestrictedNativePrepared;
  nativeDispatched?:boolean;nativeAfter?:RestrictedNativeSnapshotStage;
};
export type RestrictedCasState={
  rootKey:string;beforeRoot:unknown;attempted:boolean;allowNativeRecords:boolean;missingCompareAndSet:()=>void;
};

export function pinPublicationWindow(window:SegmentWindow|undefined,ceilingMs=Number.MAX_SAFE_INTEGER):RestrictedStage['segmentWindow'] {
  if(!window)return undefined;
  const {issuedAt,expiresAt}=window;
  const now=Date.now(),remaining=captureElapsedBudget(Math.min(expiresAt,now+Math.floor(Math.min(expiresAt-issuedAt,ceilingMs))),now);
  const check=()=>{
    if(!remaining())throw new BrowserError('TIMEOUT','The original publication permit expired.');
  };
  return {issuedAt,expiresAt,fence:{check,watch(abort){
    check();
    let timer:ReturnType<typeof setTimeout>;
    const expire=()=>{
      const left=remaining();
      if(left)timer=setTimeout(expire,left);
      else abort();
    };
    timer=setTimeout(expire,remaining());
    return ()=>clearTimeout(timer);
  }}};
}

export function sameRestrictedPublicationWindow(stage:RestrictedStage,window:SegmentWindow|undefined):boolean {
  return stage.segmentWindow?.issuedAt===window?.issuedAt&&stage.segmentWindow?.expiresAt===window?.expiresAt;
}
export {nativeIdentitySchema as restrictedNativeIdentitySchema,nativeSnapshotMetaSchema as restrictedNativeSnapshotMetaSchema,nativePath as isRestrictedNativePath};
interface Session{
  token:string;authority:string;operationId:string;remaining:()=>number;rules:string[];nativeRules:string[];
  allowsNative:boolean;baseRevision:string;version:string;maxBytes:number;maxWrites:number;
  stepIndex?:number;readSequence:number;stepId?:string;
  stage?:RestrictedStage;timer:ReturnType<typeof setTimeout>;publishing:boolean;
}
const denied=()=>new BrowserError('SCOPE_DENIED','No exact restricted compute publication authority.');
const stale=()=>new BrowserError('STALE_REVISION','Restricted compute preparation has expired or changed.');
function scopeKey(p:VerifiedOperationJournal):string{return journalKey(p).split(':epoch:')[0]!;}
function authority(p:VerifiedOperationJournal):string{
  const s=p.scope;
  return JSON.stringify([journalKey(p),s.pairingInstanceId,s.connectorId,s.bindingRevision,s.tabId,s.documentId,
    [...s.permissions].sort(),p.grantId,p.deadlineMs,p.computePublication?.argsDigest]);
}

export function createRestrictedBindingStore(
  baseStore:KeyValueStore,bindingPrefix:string,epochPrefix:string,epoch:number,
  guard:()=>Promise<void>,assertDeadline:()=>void,casState:RestrictedCasState,publicationFence?:TransactionFence,
):KeyValueStore{
  const within=(k:string)=>k.startsWith(bindingPrefix+':epoch:');
  const writable=(k:string)=>k===casState.rootKey||k===epochPrefix+':adoptable'||
    ['stage:','journal:','chunk:'].some(prefix=>k.startsWith(epochPrefix+':'+prefix))||
    (casState.allowNativeRecords&&(k===epochPrefix+':observation'||
      k.startsWith(epochPrefix+':checkpoint:')||k.startsWith(epochPrefix+':root:checkpoint:')));
  return {
    get:async<T>(k:string)=>{if(!within(k))throw denied();return baseStore.get<T>(k);},
    list:async()=>{const keys=(await baseStore.list()).filter(within);if(keys.length>4096)throw new BrowserError('QUOTA_EXCEEDED','Binding record limit exceeded.');return keys;},
    set:async<T>(k:string,v:T)=>{
      if(!writable(k))throw denied();
      if(k===casState.rootKey){
        casState.missingCompareAndSet();
        await guard();publicationFence?.check();casState.attempted=true;
        if(!await baseStore.compareAndSet!(k,casState.beforeRoot,v,publicationFence)){
          casState.attempted=false;throw stale();
        }
        await guard();
      }else{
        if(!k.startsWith(epochPrefix+':chunk:'))await guard();
        else assertDeadline();
        await baseStore.set(k,v);
      }
    },
    delete:async(k:string)=>{
      const deletable=k.startsWith(epochPrefix+':stage:')||
        (casState.allowNativeRecords&&(
          k.startsWith(epochPrefix+':journal:')||
          (within(k)&&(k.includes(':checkpoint:')||k.includes(':root:checkpoint:')))));
      if(!deletable)throw denied();
      await guard();await baseStore.delete(k);
    },
    ...(baseStore.publishBindingRoot?{
      publishBindingRoot:async(prefix:string,targetEpoch:number,name:string,stageId:string,digest:string)=>{
        if(prefix!==bindingPrefix||targetEpoch!==epoch||
          (name!=='local'&&!casState.allowNativeRecords))throw denied();
        await guard();
        if(name==='local'){
          if(JSON.stringify(await baseStore.get(casState.rootKey))!==JSON.stringify(casState.beforeRoot))return false;
          publicationFence?.check();
          casState.attempted=true;
        }
        const committed=await baseStore.publishBindingRoot!(prefix,targetEpoch,name,stageId,digest,name==='local'?publicationFence:undefined);
        if(!committed&&name==='local')casState.attempted=false;
        return committed;
      },
    }:{}),
    ...(baseStore.checkBindingRoom?{
      checkBindingRoom:async(prefix:string,targetEpoch:number,bytes:number,records:number,max:number)=>{
        if(prefix!==bindingPrefix||targetEpoch!==epoch)throw denied();
        await guard();
        await baseStore.checkBindingRoom!(prefix,targetEpoch,bytes,records,max);
      },
    }:{}),
    ...(casState.allowNativeRecords&&baseStore.pruneBindingCheckpoints?{
      pruneBindingCheckpoints:async(prefix:string,targetEpoch:number)=>{
        if(prefix!==bindingPrefix||targetEpoch!==epoch)throw denied();
        await guard();return baseStore.pruneBindingCheckpoints!(prefix,targetEpoch);
      },
    }:{}),
    ...(casState.allowNativeRecords&&baseStore.collectBindingOrphans?{
      collectBindingOrphans:async(prefix:string,targetEpoch:number)=>{
        if(prefix!==bindingPrefix||targetEpoch!==epoch)throw denied();
        await guard();return baseStore.collectBindingOrphans!(prefix,targetEpoch);
      },
    }:{}),
  };
}

export async function verifyRunningBatchStep(
  store:KeyValueStore,proof:VerifiedOperationJournal,expectedTool:string,
  index:number|undefined,id:string|undefined,segment:unknown,mutated:boolean,
):Promise<void>{
  if(proof.tool!=='batch')return;
  const row=await store.get(journalKey(proof));
  validateJournalRead(row,proof);
  const journal=row as {status?:string;steps?:{index:number;stepId:string;id?:string;tool:string;status:string}[];segments?:unknown[]}|undefined;
  const step=index===undefined?undefined:journal?.steps?.[index];
  if(!journal||journal.status!=='RUNNING'||!step||journal.steps!.length!==index!+1||
    step.stepId!==proof.operationId+':'+index||step.id!==id||step.tool!==expectedTool||step.status!=='RUNNING'||
    journal.steps!.slice(0,index).some(s=>s.status!=='SUCCEEDED')||
    (segment!==undefined&&JSON.stringify(journal.segments?.at(-1))!==JSON.stringify(segment)))
    throw new BrowserError(mutated?'STORAGE_EFFECT_UNKNOWN':'SCOPE_DENIED','Exact running batch step or segment is unavailable.');
}

export async function parseRestrictedNativeMeta(
  meta:z.infer<typeof nativeSnapshotMetaSchema>,nativeIdentityDigest:string,
):Promise<number>{
  if(await digest(JSON.stringify([meta.identity.generatorId,meta.identity.draftId]))!==nativeIdentityDigest)
    throw new BrowserError('BINDING_MISMATCH','Native generator identity differs from current Binding.');
  try{assertNoFilePathConflicts(meta.files.map(file=>file.path));}
  catch{throw new BrowserError('PATH_DENIED','Invalid native snapshot paths.');}
  const seen=new Set<string>();
  let total=0;
  for(const file of meta.files){
    if(canonicalPath(file.path)!==file.path||!nativePath(file.path)||seen.has(file.path.toLowerCase()))
      throw new BrowserError('PATH_DENIED','Invalid native snapshot file path.');
    seen.add(file.path.toLowerCase());
    total+=file.length;
    if(total>MAX_STAGED)throw new BrowserError('QUOTA_EXCEEDED','Native snapshot exceeds staging capacity.');
  }
  return total;
}

export async function applyRestrictedChunk(
  target:Array<{bytes:Uint8Array|null;offset:number}>|undefined,
  index:number,offset:number,data:string,
  beforeChunk:()=>Promise<void>,
):Promise<{offset:number}>{
  const file=target?.[index],bytes=base64ToBytes(data);
  if(!file?.bytes||!bytes.length||bytes.length>MAX_CHUNK||bytesToBase64(bytes)!==data||
    offset+bytes.length>file.bytes.length)throw new BrowserError('INVALID_INPUT','Invalid private staged chunk.');
  await beforeChunk();
  if(offset<file.offset){
    if(offset+bytes.length>file.offset||!equalBytes(file.bytes.subarray(offset,offset+bytes.length),bytes))
      throw new BrowserError('CONFLICT','Private staged chunk conflicts with the acknowledged prefix.');
    return {offset:file.offset};
  }
  if(offset!==file.offset)throw new BrowserError('CONFLICT','Private staged chunk is not contiguous.');
  file.bytes.set(bytes,offset);file.offset+=bytes.length;return {offset:file.offset};
}

export type RestrictedNativeAction=
  | {action:'prepare_native';token:string}
  | {action:'dispatch_native';token:string}
  | {action:'fail_native';token:string;noNativeEffect:boolean;status?:'PARTIAL'|'UNKNOWN';committed?:string[];uncertainPaths?:string[]}
  | {action:'begin_after_native';token:string;native:z.infer<typeof nativeSnapshotMetaSchema>}
  | {action:'publish_native';token:string;allowUncertain?:'PARTIAL'|'UNKNOWN';committed?:string[];uncertainPaths?:string[]};

export async function runNativeRestrictedLifecycle(ctx:{
  req:z.infer<typeof request>|RestrictedNativeAction;
  proof:VerifiedOperationJournal;
  baseStore:KeyValueStore;
  bindingPrefix:string;epochPrefix:string;epoch:number;
  baseRevision:string;
  stage:RestrictedStage;
  fence:(mutated?:boolean)=>Promise<void>;
  assertDeadline:(mutated?:boolean)=>void;
  assertIdle:()=>void;
  markPublishing:()=>void;
  dropSession:()=>void;
  releaseNativeBefore:()=>void;
  reserveBytes:(bytes:number)=>void;
}):Promise<unknown>{
  const {req,proof,baseStore,bindingPrefix,epochPrefix,epoch,baseRevision,stage,fence,assertDeadline,assertIdle,markPublishing,dropSession,releaseNativeBefore,reserveBytes}=ctx;
  if(req.action==='prepare_native'){
    if(!stage.nativeBefore||stage.nativePrepared||stage.nativeDispatched)throw stale();
    for(const file of stage.files)if(file.bytes&&(file.offset!==file.bytes.length||await digest(file.bytes)!==file.sha256))
      throw new BrowserError('INVALID_INPUT','Private staged file is incomplete or has a different digest.');
    for(const file of stage.nativeBefore.files)if(file.offset!==file.bytes.length||await digest(file.bytes)!==file.sha256)
      throw new BrowserError('INVALID_INPUT','Native snapshot file is incomplete or has a different digest.');
    const beforeNativeFiles:Record<string,Uint8Array>=Object.create(null);
    for(const file of stage.nativeBefore.files)beforeNativeFiles[file.path]=file.bytes;
    const identity=stage.nativeBefore.identity;
    const verifiedNativeRevision=await snapshotRevision(identity,beforeNativeFiles);
    if(verifiedNativeRevision!==stage.nativeBefore.revision)
      throw new BrowserError('STALE_REVISION','Staged native snapshot does not match its declared revision.');
    await fence();assertIdle();
    const rootKey=epochPrefix+':root:local';
    const casState:RestrictedCasState={
      rootKey,beforeRoot:await baseStore.get(rootKey),attempted:false,allowNativeRecords:true,
      missingCompareAndSet:()=>{if(!baseStore.compareAndSet)throw new BrowserError('STORAGE_UNSUPPORTED','Atomic Binding publication unavailable.');},
    };
    const guard=()=>fence(false);
    const store=createRestrictedBindingStore(baseStore,bindingPrefix,epochPrefix,epoch,guard,assertDeadline,casState);
    const objects=new BoundObjectStore(store,{bindingPrefix,epochPrefix,epoch,readOnly:false,assertCurrent:guard},64*MiB);
    await adoptBoundLocal(objects);
    const localView=await objects.localView();
    if(localView.revision.value!==baseRevision)throw stale();
    const unresolved=await readUnresolvedJournals(store,epochPrefix);
    const conflicting=computeConflictingJournals(unresolved,stage.files.map(file=>file.path));
    if(conflicting.length)throw new BrowserError('NATIVE_CONFLICT',
      `A recent source operation may still be settling (${conflicting.map(j=>j.paths.join(', ')).join('; ')}). `+
      'Refresh Workspace status and retry after the native editor has settled.',
      'The agent can continue reading, previewing, and modifying unaffected paths. Do not repeat the uncertain operation.');
    const localState=await readLocalState(objects);
    const beforeWorkspaceFiles:Record<string,Uint8Array>={...beforeNativeFiles};
    for(const [path,value] of Object.entries(localState.files))beforeWorkspaceFiles[path]=base64ToBytes(value);
    const observedBefore=await observeWorkspaceRevision(store,epochPrefix,localState,identity,beforeWorkspaceFiles,true);
    const writes:FileWrite[]=stage.files.map(({path,bytes})=>({path,bytes}));
    const {planned,plannedPaths}=await planSourceWrites(beforeWorkspaceFiles,writes,64*MiB);
    const plannedHash=await snapshotRevision(identity,planned);
    const expectedNativeFiles:Record<string,Uint8Array>={...beforeNativeFiles};
    for(const write of writes){
      if(!nativePath(write.path))continue;
      if(write.bytes===null)delete expectedNativeFiles[write.path];
      else expectedNativeFiles[write.path]=write.bytes;
    }
    const expectedNativeHash=await snapshotRevision(identity,expectedNativeFiles);
    const expectedLocalFiles={...localState.files};
    for(const write of writes){
      if(nativePath(write.path))continue;
      if(write.bytes===null)delete expectedLocalFiles[write.path];
      else expectedLocalFiles[write.path]=bytesToBase64(write.bytes);
    }
    const checkpoint=await createBoundCheckpointRecord(store,objects,epochPrefix,
      {identity,files:beforeWorkspaceFiles,revision:observedBefore.revision},'Before source mutation',false,guard);
    const journal:Journal={
      id:crypto.randomUUID(),state:'INTENT',kind:'SOURCE',
      paths:writes.map(write=>write.path),baseRevision:observedBefore.revision,
      checkpointId:checkpoint.id,createdAt:Date.now(),plannedHash,plannedPaths,identity,
      gatewayOperationId:proof.operationId,
    };
    const journalEntryKey=`${epochPrefix}:journal:${journal.id}`;
    await fence();assertIdle();
    await store.set(journalEntryKey,journal);
    stage.nativePrepared={
      checkpointId:checkpoint.id,journalKey:journalEntryKey,journal,identity,
      beforeNativeRevision:verifiedNativeRevision,plannedHash,plannedPaths,expectedNativeHash,
      expectedLocalFiles,baseLocalRevision:localView.revision.value,
    };
    releaseNativeBefore();
    return {prepared:true};
  }
  if(req.action==='dispatch_native'){
    const prepared=stage.nativePrepared;
    if(!prepared||stage.nativeDispatched||stage.nativeAfter||prepared.journal.state!=='INTENT')throw stale();
    await fence();assertIdle();
    stage.segmentWindow?.fence.check();
    const dispatched:Journal={...prepared.journal,state:'DISPATCHED'};
    if(!baseStore.compareAndSet)throw new BrowserError('STORAGE_UNSUPPORTED','Atomic native dispatch journal unavailable.');
    if(!await baseStore.compareAndSet(prepared.journalKey,prepared.journal,dispatched,stage.segmentWindow?.fence))throw stale();
    prepared.journal=dispatched;
    stage.nativeDispatched=true;
    // The dispatched journal survives a failed proof. Only a current
    // postflight may release the native invocation to the caller.
    await fence(true);
    assertIdle();
    stage.segmentWindow?.fence.check();
    return {dispatched:true};
  }
  if(req.action==='fail_native'){
    const prepared=stage.nativePrepared;
    if(!prepared)throw stale();
    if(req.noNativeEffect){
      if(stage.nativeAfter)throw stale();
      await fence();assertIdle();
      markPublishing();
      try{
        const rejected:Journal={...prepared.journal,state:'REJECTED'};
        await baseStore.set(prepared.journalKey,rejected);
        return {status:'REJECTED'};
      }finally{dropSession();}
    }
    await fence(true);assertIdle();
    markPublishing();
    try{
      const nextState=req.status??'UNKNOWN';
      const held:Journal={...prepared.journal,state:nextState,
        ...(req.committed?{committed:req.committed}:{}),
        ...(req.uncertainPaths?{uncertainPaths:req.uncertainPaths}:{})};
      await baseStore.set(prepared.journalKey,held).catch(()=>undefined);
      await fence(true);
      return {status:nextState};
    }finally{dropSession();}
  }
  if(req.action==='begin_after_native'){
    const prepared=stage.nativePrepared;
    if(!prepared||!stage.nativeDispatched)throw stale();
    if(JSON.stringify(req.native.identity)!==JSON.stringify(prepared.identity))
      throw new BrowserError('BINDING_MISMATCH','Native identity changed during restricted compute commit.');
    const nativeBytes=await parseRestrictedNativeMeta(req.native,proof.scope.nativeIdentityDigest);
    await fence(true);assertIdle();
    if(stage.nativeAfter){
      if(stage.nativeAfter.revision!==req.native.revision||
        JSON.stringify(stage.nativeAfter.files.map(({path,length,sha256})=>({path,length,sha256})))!==JSON.stringify(req.native.files))
        throw denied();
      return {staged:true};
    }
    reserveBytes(nativeBytes);
    stage.nativeAfter={
      revision:req.native.revision,identity:req.native.identity,
      files:req.native.files.map(file=>({...file,bytes:new Uint8Array(file.length),offset:0})),
      reserved:nativeBytes,
    };
    return {staged:true};
  }
  if(req.action==='publish_native'){
    const prepared=stage.nativePrepared,afterNative=stage.nativeAfter;
    if(!prepared||!stage.nativeDispatched||!afterNative)throw stale();
    for(const file of afterNative.files)if(file.offset!==file.bytes.length||await digest(file.bytes)!==file.sha256)
      throw new BrowserError('INVALID_INPUT','Post-commit native snapshot file is incomplete or has a different digest.');
    const afterNativeFiles:Record<string,Uint8Array>=Object.create(null);
    for(const file of afterNative.files)afterNativeFiles[file.path]=file.bytes;
    const verifiedAfterNativeRevision=await snapshotRevision(prepared.identity,afterNativeFiles);
    if(verifiedAfterNativeRevision!==afterNative.revision)
      throw new BrowserError('STALE_REVISION','Post-commit native snapshot does not match its declared revision.');
    const scratchWrites=stage.files.filter(file=>file.path.startsWith('scratch/'));
    await fence(true);assertIdle();
    markPublishing();
    const rootKey=epochPrefix+':root:local';
    const casState:RestrictedCasState={
      rootKey,beforeRoot:await baseStore.get(rootKey),attempted:false,allowNativeRecords:true,
      missingCompareAndSet:()=>{if(!baseStore.compareAndSet)throw new BrowserError('STORAGE_UNSUPPORTED','Atomic Binding publication unavailable.');},
    };
    const guard=()=>fence(casState.attempted||true);
    try{
      const store=createRestrictedBindingStore(baseStore,bindingPrefix,epochPrefix,epoch,guard,()=>assertDeadline(true),casState,
        stage.segmentWindow?.fence);
      const objects=new BoundObjectStore(store,{bindingPrefix,epochPrefix,epoch,readOnly:false,assertCurrent:guard},64*MiB);
      await adoptBoundLocal(objects);
      const scratchChanged=verifiedAfterNativeRevision===prepared.expectedNativeHash;
      if(!scratchChanged&&(!req.allowUncertain||scratchWrites.length>0)){
        const state=scratchWrites.length?'PARTIAL':(req.allowUncertain??'PARTIAL');
        const held:Journal={...prepared.journal,state,
          ...(req.committed?{committed:req.committed}:{}),
          ...(req.uncertainPaths?{uncertainPaths:req.uncertainPaths}:{})};
        await baseStore.set(prepared.journalKey,held).catch(()=>undefined);
        return {status:state,committed:req.committed??[],
          ...(req.uncertainPaths?{uncertainPaths:req.uncertainPaths}:{})};
      }
      let scratchPublished=false,scratchAttempted=false;
      try{
        if(scratchWrites.length>0){
          if((await objects.localView()).revision.value!==prepared.baseLocalRevision||
            JSON.stringify(await baseStore.get(rootKey))!==JSON.stringify(casState.beforeRoot))
            throw stale();
          const currentLocal=await readLocalState(objects);
          for(const write of scratchWrites){
            if(write.bytes===null)delete currentLocal.files[write.path];
            else currentLocal.files[write.path]=bytesToBase64(write.bytes);
          }
          const nextGen=nextGeneration(currentLocal.generation);
          const nextLocal={...currentLocal,generation:nextGen};
          const encoded=utf8.encode(JSON.stringify(nextLocal));
          await objects.put('local',encoded,async()=>{
            await guard();
            if((await objects.localView()).revision.value!==prepared.baseLocalRevision)throw stale();
            scratchAttempted=true;
          });
          scratchPublished=true;
        }
        const finalLocal=await readLocalState(objects);
        const finalWorkspaceFiles:Record<string,Uint8Array>={...afterNativeFiles};
        for(const [path,value] of Object.entries(finalLocal.files))finalWorkspaceFiles[path]=base64ToBytes(value);
        const observed=await observeWorkspaceRevision(store,epochPrefix,finalLocal,prepared.identity,finalWorkspaceFiles,true);
        if(observed.hash!==prepared.plannedHash||
          !await matchesPlannedFiles(finalWorkspaceFiles,prepared.plannedPaths,prepared.plannedHash)){
          const state=req.allowUncertain??'PARTIAL';
          const held:Journal={...prepared.journal,state,
            ...(req.committed?{committed:req.committed}:{}),
            ...(req.uncertainPaths?{uncertainPaths:req.uncertainPaths}:{})};
          await baseStore.set(prepared.journalKey,held).catch(()=>undefined);
          return {status:state,revision:observed.revision,committed:req.committed??[],
            ...(req.uncertainPaths?{uncertainPaths:req.uncertainPaths}:{})};
        }
        const settled:Journal={...prepared.journal,state:'SUCCEEDED',resolvedByReadback:true,
          resolutionMode:'VERIFIED_INTENDED_BYTES',inspectedRevision:observed.revision,
          verifiedNativeRevision:verifiedAfterNativeRevision,resolvedAt:Date.now()};
        await store.set(prepared.journalKey,settled);
        await pruneRetainedCheckpointsAndJournals(store,objects,epochPrefix,{bindingPrefix,epoch},guard).catch(()=>undefined);
        await fence(true);
        return {status:'SUCCEEDED',revision:observed.revision,nativeRevision:verifiedAfterNativeRevision};
      }catch{
        const state=scratchWrites.length?'PARTIAL':(req.allowUncertain??'UNKNOWN');
        const held:Journal={...prepared.journal,state,
          committed:req.committed??(scratchPublished?stage.files.map(f=>f.path):[]),
          ...(req.uncertainPaths?{uncertainPaths:req.uncertainPaths}:
            scratchAttempted&&!scratchPublished?{uncertainPaths:scratchWrites.map(w=>w.path)}:{})};
        await baseStore.set(prepared.journalKey,held).catch(()=>undefined);
        return {status:state,committed:held.committed,
          ...(held.uncertainPaths?{uncertainPaths:held.uncertainPaths}:{})};
      }
    }finally{dropSession();}
  }
  return undefined;
}
/** Privileged-only scratch publication. No existing path, manifest, bytes or
 * revision leaves preparation. Lost process state is not a replay permit.
 * Staging is bounded in memory; durable publication uses the canonical VFS
 * journal and exact Binding root CAS. One current session per Binding. */
export class RestrictedPrivateCompute{
  private readonly sessions=new Map<string,Session>();
  private reserved=0;
  constructor(private readonly store:KeyValueStore){}
  private drop(key:string,s:Session){
    if(this.sessions.get(key)!==s)return;
    clearTimeout(s.timer);
    if(s.stage){
      this.reserved-=s.stage.reserved;
      if(s.stage.nativeBefore)this.reserved-=s.stage.nativeBefore.reserved;
      if(s.stage.nativeAfter)this.reserved-=s.stage.nativeAfter.reserved;
    }
    this.sessions.delete(key);
  }
  private reserveStageBytes(bytes:number){
    if(this.reserved+bytes>MAX_STAGED)throw new BrowserError('QUOTA_EXCEEDED','Private compute staging capacity exhausted.');
    this.reserved+=bytes;
  }
  private releaseNativeBefore(stage:RestrictedStage){
    if(!stage.nativeBefore)return;
    this.reserved-=stage.nativeBefore.reserved;
    stage.nativeBefore=undefined;
  }
  private prune(){
    for(const [key,s] of this.sessions)if(!s.publishing&&!s.remaining())this.drop(key,s);
  }
  async run(proof:VerifiedOperationJournal,raw:unknown,verify:(mutated:boolean)=>Promise<void>,baseStore:KeyValueStore=this.store):Promise<unknown>{
    const parsed=request.safeParse(raw);
    if(!parsed.success)throw new BrowserError('INVALID_INPUT','Invalid restricted compute staging request.');
    const req=parsed.data,p=proof.computePublication;
    if(!p||!['execute_js','batch'].includes(proof.tool)||proof.phase!=='RUNNING'||!proof.mayProgress||
      !['COMPUTE','WRITE_SOURCE'].every(x=>proof.scope.permissions.includes(x))||
      proof.scope.permissions.includes('READ_SOURCE')||proof.deadlineMs<=Date.now()||proof.scope.expiresAt<=Date.now())
      throw denied();
    const bindingPrefix=scopeKey(proof),epoch=proof.scope.epoch,epochPrefix=bindingPrefix+':epoch:'+epoch;
    const key=bindingPrefix,auth=authority(proof);
    const previous=this.sessions.get(key);
    const remaining=previous?.authority===auth?previous.remaining:captureElapsedBudget(proof.deadlineMs);
    const assertDeadline=(mutated=false)=>{
      if(!remaining())throw new BrowserError(mutated?'STORAGE_EFFECT_UNKNOWN':'TIMEOUT','Compute publication deadline expired.');
    };
    this.prune();
    const current=this.sessions.get(key);
    let stepIndex=req.action==='prepare'?req.stepIndex:current?.stepIndex;
    let stepId=current?.stepId;
    const fence=async(mutated=false)=>{
      assertDeadline(mutated);
      await verify(mutated);
      await verifyRunningBatchStep(baseStore,proof,'execute_js',stepIndex,stepId,p.segment,mutated);
      assertDeadline(mutated);
      if(req.action!=='prepare'&&this.sessions.get(key)!==current)
        throw new BrowserError(mutated?'STORAGE_EFFECT_UNKNOWN':'STALE_REVISION','Compute preparation was reclaimed during authorization.');
    };
    if(req.action==='prepare'){
      if(!await operationDigestMatches(req.args,p.argsDigest,proof.argsCanonicalDigest))throw denied();
      let actionArgs=req.args;
      if(proof.tool==='batch'){
        const batch=developmentToolArgs.batch.safeParse(req.args);
        const step=batch.success&&stepIndex!==undefined?batch.data.actions[stepIndex]:undefined;
        if(!step||step.tool!=='execute_js')throw denied();
        actionArgs=step.args;stepId=step.id;
      }else if(stepIndex!==undefined||p.segment.sequence!==0)throw denied();
      const args=browserToolSchemas.execute_js.safeParse(actionArgs);
      if(!args.success||
        args.data.access.read?.length||args.data.modules?.length||
        !args.data.access.write?.length||args.data.access.write.some(rule=>rule.startsWith('imports/'))||
        p.segment.kind!=='read-view'||
        await digest(readViewPermitPayload(encodeTarget(proof.scope),args.data.access,args.data.modules??[],stepIndex))!==p.segment.digest)
        throw denied();
      const writeRules=[...args.data.access.write];
      const nativeRules=writeRules.filter(nativePath);
      const declaredNativePaths=req.nativePaths??[];
      if(declaredNativePaths.length){
        if(!nativeRules.length)throw denied();
        const seen=new Set<string>();
        let prev='';
        for(const path of declaredNativePaths){
          if(canonicalPath(path)!==path||!nativePath(path)||!pathMatchesRules(path,nativeRules)||
            seen.has(path.toLowerCase())||(prev&&prev>=path))throw denied();
          seen.add(path.toLowerCase());prev=path;
        }
      }
      await fence();
      const objects=new BoundObjectStore(baseStore,{bindingPrefix,epochPrefix,epoch,readOnly:true,assertCurrent:()=>fence()},64*MiB);
      await adoptBoundLocal(objects);
      const view=await objects.localView();
      if(view.files.filter(file=>pathMatchesRules(file.path,writeRules)).length+declaredNativePaths.length>256)
        throw new BrowserError('LIMIT_EXCEEDED','Declared private write view exceeds the selected file bound.');
      await fence();
      if(current&&this.sessions.get(key)!==current)throw stale();
      if(current?.authority===auth){
        if(current.stage||current.publishing||current.baseRevision!==view.revision.value||
          current.stepIndex!==stepIndex||current.readSequence!==p.segment.sequence)throw stale();
        return {token:current.token};
      }
      if(current){
        if(current.publishing||current.operationId===proof.operationId)throw denied();
        this.drop(key,current);
      }
      if(this.sessions.size>=MAX_SESSIONS)throw new BrowserError('QUOTA_EXCEEDED','Private compute preparation capacity exhausted.');
      const token=crypto.randomUUID();
      const version='view:'+await digest(JSON.stringify([encodeTarget(proof.scope),token,declaredNativePaths]));
      await fence();
      if(this.sessions.has(key))throw stale();
      if(this.sessions.size>=MAX_SESSIONS)throw new BrowserError('QUOTA_EXCEEDED','Private compute preparation capacity exhausted.');
      const session:Session={token,authority:auth,operationId:proof.operationId,remaining,
        rules:writeRules,nativeRules,allowsNative:nativeRules.length>0,baseRevision:view.revision.value,version,
        maxBytes:args.data.access.maxBytes??MAX_FILE,maxWrites:args.data.access.maxWrites??64,
        stepIndex,stepId,readSequence:p.segment.sequence,
        publishing:false,timer:setTimeout(()=>{if(!session.publishing)this.drop(key,session);},remaining())};
      (session.timer as unknown as {unref?:()=>void}).unref?.();
      this.sessions.set(key,session);
      return {token};
    }
    if(!current||current.token!==req.token||current.authority!==auth||current.publishing)throw stale();
    const assertIdle=()=>{
      if(this.sessions.get(key)!==current||current.publishing)throw stale();
    };
    if(req.action==='abort'){
      await fence();assertIdle();
      if(current.stage?.nativeDispatched)throw stale();
      if(current.stage?.nativePrepared){
        current.stage.nativePrepared.journal.state='REJECTED';
        await baseStore.set(current.stage.nativePrepared.journalKey,current.stage.nativePrepared.journal).catch(()=>undefined);
      }
      this.drop(key,current);return {aborted:true};
    }
    const prestaging=p.prestage===true&&p.segment.kind==='read-view'&&p.segment.sequence===current.readSequence;
    if(prestaging){
      if(req.action!=='begin'&&req.action!=='prepare_native'&&
        (req.action!=='chunk'||req.phase==='native_after'))throw denied();
    }else if(p.segment.sequence!==current.readSequence+1||p.segment.kind!=='source-publication'||
        p.prestage===true&&(!p.seal||!p.window))throw denied();
    const verifySeal=async(writes:StagedPublication['writes'])=>{
      if(!p.seal)return;
      const index=current.stepIndex??0;
      const payload=stagedPublicationPayload({planDigest:p.seal.planDigest,target:encodeTarget(proof.scope),
        operationId:proof.operationId},p.segment,{index,publication:{writes}});
      if(p.seal.actionIndex!==index||p.seal.stageSeal!=='v2:'+await digest(canonicalOperationJson(payload)))throw denied();
    };
    if(req.action==='begin'){
      if(req.files.length>current.maxWrites)throw new BrowserError('LIMIT_EXCEEDED','Private write count exceeds the admitted limit.');
      try{assertNoFilePathConflicts(req.files.map(file=>file.path));}catch{throw new BrowserError('PATH_DENIED','Invalid private write set.');}
      if(req.files.some(file=>canonicalPath(file.path)!==file.path||file.path.startsWith('imports/')||
        !pathMatchesRules(file.path,current.rules)))throw denied();
      const hasNativeWrites=req.files.some(file=>nativePath(file.path));
      if(hasNativeWrites&&(!current.allowsNative||!req.native))throw denied();
      if(!hasNativeWrites&&req.native)throw denied();
      if(req.files.some(file=>file.length===null&&(file.path==='main.pjs'||file.path==='index.html')))
        throw new BrowserError('PATH_DENIED','Native panels cannot be deleted.');
      const total=req.files.reduce((sum,file)=>sum+(file.length??0),0);
      if(total>current.maxBytes)throw new BrowserError('LIMIT_EXCEEDED','Private staged bytes exceed the admitted limit.');
      const nativeBytes=req.native?await parseRestrictedNativeMeta(req.native,proof.scope.nativeIdentityDigest):0;
      const writeSet=req.files.map((file):StagedPublication['writes'][number]=>[file.path,file.sha256]);
      const writeDigest=await digest(JSON.stringify([current.version,req.native?.revision??null,current.token,writeSet]));
      if(!prestaging&&writeDigest!==p.segment.digest)throw denied();
      await verifySeal(writeSet);
      await fence();assertIdle();
      if(current.stage){
        if(current.stage.digest!==writeDigest||!!current.stage.beforePublicationPermit!==prestaging||
          current.stage.computeSeal!==p.seal?.stageSeal||!sameRestrictedPublicationWindow(current.stage,p.window)||
          JSON.stringify(current.stage.files.map(({path,length,sha256})=>({path,length,sha256})))!==JSON.stringify(req.files)||
          (!!current.stage.nativeBefore!==!!req.native)||
          (req.native&&current.stage.nativeBefore&&(current.stage.nativeBefore.revision!==req.native.revision||
            JSON.stringify(current.stage.nativeBefore.files.map(({path,length,sha256})=>({path,length,sha256})))!==JSON.stringify(req.native.files))))
          throw denied();
        return {staged:true};
      }
      this.reserveStageBytes(total+nativeBytes);
      const files=req.files.map(file=>({...file,bytes:file.length===null?null:new Uint8Array(file.length),offset:0}));
      const nativeBefore=req.native?{
        revision:req.native.revision,
        identity:req.native.identity,
        files:req.native.files.map(file=>({...file,bytes:new Uint8Array(file.length),offset:0})),
        reserved:nativeBytes,
      }:undefined;
      current.stage={files,digest:writeDigest,reserved:total,nativeBefore,computeSeal:p.seal?.stageSeal,
        segmentWindow:pinPublicationWindow(p.window),...(prestaging?{beforePublicationPermit:true}:{})};
      return {staged:true};
    }
    const stage=current.stage;
    if(!stage||prestaging&&!stage.beforePublicationPermit)throw denied();
    if(!prestaging){
      if(stage.digest!==p.segment.digest)throw denied();
      if(stage.beforePublicationPermit){
        if(p.prestage!==true||!p.seal||!p.window)throw denied();
        await verifySeal(stage.files.map(file=>[file.path,file.sha256]));
        await fence();assertIdle();
        stage.segmentWindow=pinPublicationWindow(p.window);
        stage.computeSeal=p.seal?.stageSeal;
        delete stage.beforePublicationPermit;
      }
      if(stage.computeSeal!==p.seal?.stageSeal||!sameRestrictedPublicationWindow(stage,p.window))throw denied();
    }
    if(req.action==='chunk'){
      const target=req.phase==='native_before'?stage.nativeBefore?.files:req.phase==='native_after'?stage.nativeAfter?.files:stage.files;
      return applyRestrictedChunk(target,req.index,req.offset,req.data,async()=>{await fence();assertIdle();});
    }
    const nativeOutcome=await runNativeRestrictedLifecycle({
      req,proof,baseStore,bindingPrefix,epochPrefix,epoch,baseRevision:current.baseRevision,stage,fence,assertDeadline,assertIdle,
      markPublishing:()=>{current.publishing=true;},
      dropSession:()=>{this.drop(key,current);},
      releaseNativeBefore:()=>{this.releaseNativeBefore(stage);},
      reserveBytes:bytes=>this.reserveStageBytes(bytes),
    });
    if(nativeOutcome!==undefined)return nativeOutcome;
    if(stage.nativeBefore)throw stale();
    for(const file of stage.files)if(file.bytes&&(file.offset!==file.bytes.length||await digest(file.bytes)!==file.sha256))
      throw new BrowserError('INVALID_INPUT','Private staged file is incomplete or has a different digest.');
    await fence();assertIdle();
    // Consume before awaiting publication: no retry after an uncertain effect.
    current.publishing=true;
    const rootKey=epochPrefix+':root:local';
    const casState:RestrictedCasState={
      rootKey,beforeRoot:await baseStore.get(rootKey),attempted:false,allowNativeRecords:false,
      missingCompareAndSet:()=>{if(!baseStore.compareAndSet)throw new BrowserError('STORAGE_UNSUPPORTED','Atomic Binding publication unavailable.');},
    };
    const guard=()=>fence(casState.attempted);
    try{
      casState.missingCompareAndSet();
      const store=createRestrictedBindingStore(baseStore,bindingPrefix,epochPrefix,epoch,guard,()=>assertDeadline(casState.attempted),casState,
        stage.segmentWindow?.fence);
      const objects=new BoundObjectStore(store,{bindingPrefix,epochPrefix,epoch,readOnly:false,assertCurrent:guard},64*MiB);
      await adoptBoundLocal(objects);
      if((await objects.localView()).revision.value!==current.baseRevision||
        JSON.stringify(await baseStore.get(rootKey))!==JSON.stringify(casState.beforeRoot))throw stale();
      const result=await publishBoundPrivateFiles(objects,stage.files.map(({path,bytes})=>({path,bytes})),
        current.baseRevision,proof.operationId,'SOURCE',guard);
      await fence(true);
      return {revision:result.value};
    }finally{this.drop(key,current);}
  }
}
