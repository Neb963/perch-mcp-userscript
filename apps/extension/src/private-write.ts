import {z} from 'zod/v4';
import {browserToolSchemas,developmentToolArgs,type BrowserToolArgs} from '../../../packages/contracts/src/development-v2.js';
import {assertNoFilePathConflicts} from '../../../packages/contracts/src/paths.js';
import {canonicalOperationJson,captureElapsedBudget} from '../../../packages/contracts/src/canonical-operation.js';
import {stagedPublicationPayload,type ResultPublication,type SegmentRequest} from '../../../packages/contracts/src/operations-v2.js';
import {isCanonicalUuid} from '../../../packages/contracts/src/uuid.js';
import {compactImportPublication,matchesImportPublication} from '../../../packages/contracts/src/import-publication.js';
import {encodeTarget} from '../../../packages/contracts/src/target.js';
import {BoundObjectStore} from './binding-storage.js';
import {
  applyRestrictedChunk,createRestrictedBindingStore,isRestrictedNativePath,parseRestrictedNativeMeta,
  pinRestrictedPublicationWindow,restrictedNativeSnapshotMetaSchema,runNativeRestrictedLifecycle,
  sameRestrictedPublicationWindow,verifyRunningBatchStep,type RestrictedCasState,
  type RestrictedStage,
} from './private-compute.js';
import {operationDigestMatches,journalKey} from './operation-journal-access.js';
import {BrowserError,canonicalPath,digest,type KeyValueStore} from './native-types.js';
import type {VerifiedOperationJournal} from './storage-scope.js';
import {adoptBoundLocal,computeConflictingJournals,publishBoundImportedFiles,publishBoundPrivateFiles,readUnresolvedJournals} from './vfs.js';

const MiB=1024*1024,MAX_FILE=16*MiB,MAX_CHUNK=192*1024,MAX_STAGED=64*MiB,MAX_SESSIONS=256;
const tokenSchema=z.string().refine(value=>isCanonicalUuid(value,4)),hash=z.string().regex(/^[a-f0-9]{64}$/);
const entry=z.strictObject({path:z.string().min(1).max(512),length:z.number().int().min(0).max(MAX_FILE),sha256:hash});
const toolName=z.enum(['page_eval','fetch_url','fetch_generator']);
const request=z.discriminatedUnion('action',[
  z.strictObject({action:z.literal('preflight'),tool:toolName,args:z.unknown(),stepIndex:z.number().int().min(0).max(31).optional()}),
  z.strictObject({action:z.literal('begin'),token:tokenSchema,files:z.array(entry).min(1).max(2048),
    native:restrictedNativeSnapshotMetaSchema.optional()}),
  z.strictObject({action:z.literal('chunk'),token:tokenSchema,phase:z.enum(['write','native_before','native_after']).optional(),
    index:z.number().int().min(0).max(2047),offset:z.number().int().min(0).max(MAX_FILE),
    data:z.string().min(4).max(MAX_CHUNK/3*4)}),
  z.strictObject({action:z.literal('validate_local_stage'),token:tokenSchema}),
  z.strictObject({action:z.literal('prepare_native'),token:tokenSchema}),
  z.strictObject({action:z.literal('dispatch_native'),token:tokenSchema}),
  z.strictObject({action:z.literal('fail_native'),token:tokenSchema,noNativeEffect:z.boolean(),
    status:z.enum(['PARTIAL','UNKNOWN']).optional(),
    committed:z.array(z.string().min(1).max(512)).max(64).optional(),
    uncertainPaths:z.array(z.string().min(1).max(512)).max(64).optional()}),
  z.strictObject({action:z.literal('begin_after_native'),token:tokenSchema,native:restrictedNativeSnapshotMetaSchema}),
  z.strictObject({action:z.literal('publish'),token:tokenSchema}),
  z.strictObject({action:z.literal('publish_native'),token:tokenSchema,
    allowUncertain:z.enum(['PARTIAL','UNKNOWN']).optional(),
    committed:z.array(z.string().min(1).max(512)).max(64).optional(),
    uncertainPaths:z.array(z.string().min(1).max(512)).max(64).optional()}),
  z.strictObject({action:z.literal('abort'),token:tokenSchema}),
]);
type WriteTool=z.infer<typeof toolName>;
interface WriteSession{
  kind:WriteTool;token:string;authority:string;operationId:string;remaining:()=>number;
  baseRevision:string;allowsNative:boolean;rules:string[];stepIndex?:number;stepId?:string;
  preflightSequence?:number;requests?:BrowserToolArgs<'fetch_url'>['requests'];generators?:BrowserToolArgs<'fetch_generator'>['generators'];
  predecessor:{kind:SegmentRequest['kind'];digest:string};
  localPreparation?:{segment:SegmentRequest;validated:boolean;resultPublication?:ResultPublication};
  stage?:RestrictedStage;timer:ReturnType<typeof setTimeout>;publishing:boolean;
}
const denied=()=>new BrowserError('SCOPE_DENIED','No exact restricted write publication authority.');
const stale=()=>new BrowserError('STALE_REVISION','Restricted write preparation has expired or changed.');
const scopeKey=(p:VerifiedOperationJournal)=>journalKey(p).split(':epoch:')[0]!;
const authority=(p:VerifiedOperationJournal)=>{
  const s=p.scope;
  return JSON.stringify([journalKey(p),s.pairingInstanceId,s.connectorId,s.bindingRevision,s.tabId,s.documentId,
    [...s.permissions].sort(),p.grantId,p.deadlineMs,p.writePublication?.argsDigest,p.writePublication?.resultPublication]);
};
function exactSegment(a:SegmentRequest,b:SegmentRequest):boolean {
  return a.kind===b.kind&&a.sequence===b.sequence&&a.digest===b.digest;
}
async function validateStagedFiles(stage:RestrictedStage):Promise<void>{
  for(const file of stage.files)if(file.bytes&&(file.offset!==file.bytes.length||await digest(file.bytes)!==file.sha256))
    throw new BrowserError('INVALID_INPUT','Private staged file is incomplete or has a different digest.');
}

/** Background-only publication for WRITE_SOURCE tools running without READ_SOURCE.
 * Holds preflight preconditions behind an opaque token and publishes after
 * independent source-publication segment authorization. */
export class RestrictedPrivateWrite{
  private readonly sessions=new Map<string,WriteSession>();
  private reserved=0;
  constructor(private readonly store:KeyValueStore){}
  private drop(key:string,s:WriteSession){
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
    if(this.reserved+bytes>MAX_STAGED)throw new BrowserError('QUOTA_EXCEEDED','Private write staging capacity exhausted.');
    this.reserved+=bytes;
  }
  private prune(){
    for(const [key,s] of this.sessions)if(!s.publishing&&!s.remaining())this.drop(key,s);
  }
  async run(proof:VerifiedOperationJournal,raw:unknown,verify:(mutated:boolean)=>Promise<void>,baseStore:KeyValueStore=this.store):Promise<unknown>{
    const parsed=request.safeParse(raw);
    if(!parsed.success)throw new BrowserError('INVALID_INPUT','Invalid restricted private write request.');
    const req=parsed.data,p=proof.writePublication;
    if(!p||!['page_eval','fetch_url','fetch_generator','batch'].includes(proof.tool)||proof.phase!=='RUNNING'||!proof.mayProgress||
      !proof.scope.permissions.includes('WRITE_SOURCE')||proof.scope.permissions.includes('READ_SOURCE')||
      proof.deadlineMs<=Date.now()||proof.scope.expiresAt<=Date.now())
      throw denied();
    const bindingPrefix=scopeKey(proof),epoch=proof.scope.epoch,epochPrefix=bindingPrefix+':epoch:'+epoch;
    const key=bindingPrefix,auth=authority(proof);
    const previous=this.sessions.get(key);
    const remaining=previous?.authority===auth?previous.remaining:captureElapsedBudget(proof.deadlineMs);
    const assertDeadline=(mutated=false)=>{
      if(!remaining())throw new BrowserError(mutated?'STORAGE_EFFECT_UNKNOWN':'TIMEOUT','Restricted write deadline expired.');
    };
    this.prune();
    const current=this.sessions.get(key);
    const kind=req.action==='preflight'?req.tool:current?.kind;
    const stepIndex=req.action==='preflight'?req.stepIndex:current?.stepIndex;
    const stepId=current?.stepId;
    const fence=async(mutated=false)=>{
      assertDeadline(mutated);
      await verify(mutated);
      if(kind)await verifyRunningBatchStep(baseStore,proof,kind,stepIndex,stepId,
        req.action==='preflight'?undefined:p.segment,mutated);
      assertDeadline(mutated);
      if(req.action!=='preflight'&&this.sessions.get(key)!==current)
        throw new BrowserError(mutated?'STORAGE_EFFECT_UNKNOWN':'STALE_REVISION','Restricted write preparation was reclaimed during authorization.');
    };
    if(req.action==='preflight'){
      if(!await operationDigestMatches(req.args,p.argsDigest,proof.argsCanonicalDigest))throw denied();
      let actionArgs=req.args;
      if(proof.tool==='batch'){
        const batch=developmentToolArgs.batch.safeParse(req.args);
        const step=batch.success&&stepIndex!==undefined?batch.data.actions[stepIndex]:undefined;
        if(!step||step.tool!==req.tool)throw denied();
        actionArgs=step.args;
        await fence();
      }else{
        if(stepIndex!==undefined||proof.tool!==req.tool)throw denied();
        await fence();
      }
      const objects=new BoundObjectStore(baseStore,{bindingPrefix,epochPrefix,epoch,readOnly:true,assertCurrent:()=>fence()},64*MiB);
      await adoptBoundLocal(objects);
      const view=await objects.localView();
      const unresolved=await readUnresolvedJournals(baseStore,epochPrefix);
      let allowsNative=false,rules:string[]=[];
      const preflightSequence=p.segment?.sequence;
      let predecessor:WriteSession['predecessor'];
      let requests:WriteSession['requests'],generators:WriteSession['generators'];
      if(req.tool==='page_eval'){
        const args=browserToolSchemas.page_eval.safeParse(actionArgs);
        const resultPath=args.success?args.data.resultPath:undefined;
        if(!args.success||args.data.path!==undefined||!resultPath?.startsWith('scratch/')||
          p.segment?.kind!=='preview-effect')throw denied();
        predecessor=p.segment;
        if(computeConflictingJournals(unresolved,[resultPath]).length)
          throw new BrowserError('NATIVE_CONFLICT','Reconcile the conflicting retained destination effect before evaluation.');
        try{assertNoFilePathConflicts([...new Set([...view.files.map(file=>file.path),resultPath])]);}
        catch{throw new BrowserError('PATH_DENIED','Preview result destination conflicts with existing files.');}
        rules=[resultPath];
      }else if(req.tool==='fetch_url'){
        const args=browserToolSchemas.fetch_url.safeParse(actionArgs);
        if(!args.success)throw denied();
        requests=args.data.requests;
        predecessor={kind:requests[0]?.method==='POST'?'public-post':'public-get',digest:await digest(JSON.stringify(requests))};
        const destinations=requests.map(r=>r.path);
        if(destinations.some(path=>canonicalPath(path)!==path||(!path.startsWith('scratch/')&&!path.startsWith('src/'))))
          throw denied();
        try{assertNoFilePathConflicts(destinations);}catch{throw new BrowserError('PATH_DENIED','Invalid fetch destinations.');}
        if(computeConflictingJournals(unresolved,destinations).length)
          throw new BrowserError('NATIVE_CONFLICT','Reconcile the conflicting retained destination effect before retrieval.');
        const scratch=requests.filter(r=>r.path.startsWith('scratch/'));
        try{assertNoFilePathConflicts([...new Set([...view.files.map(file=>file.path),...scratch.map(r=>r.path)])]);}
        catch{throw new BrowserError('PATH_DENIED','Fetch destination conflicts with existing private files.');}
        for(const r of scratch){
          const existing=view.files.find(file=>file.path===r.path);
          if(r.ifAbsent?!!existing:existing?.sha256!==r.ifSha256)
            throw new BrowserError('STALE_REVISION','Retrieval destination precondition failed.');
        }
        allowsNative=destinations.some(path=>path.startsWith('src/'));
        rules=destinations;
      }else{
        const args=browserToolSchemas.fetch_generator.safeParse(actionArgs);
        if(!args.success)throw denied();
        generators=args.data.generators;
        predecessor={kind:'public-get',digest:await digest(JSON.stringify(generators))};
        const slugs=generators.map(g=>g.slug);
        if(new Set(slugs).size!==slugs.length)throw new BrowserError('INVALID_INPUT','Duplicate public generator.');
        if(unresolved.some(j=>j.kind==='IMPORT'&&j.paths.some(path=>slugs.some(slug=>path.startsWith('imports/'+slug+'/')))))
          throw new BrowserError('NATIVE_CONFLICT','This import is still settling. Recheck its cache before replacing it.');
      }
      await fence();
      if(current&&this.sessions.get(key)!==current)throw stale();
      if(current?.authority===auth){
        if(current.stage||current.publishing||current.kind!==req.tool||current.baseRevision!==view.revision.value||
          current.stepIndex!==stepIndex||current.preflightSequence!==preflightSequence)throw stale();
        return {token:current.token};
      }
      if(current){
        if(current.publishing||current.operationId===proof.operationId)throw denied();
        this.drop(key,current);
      }
      if(this.sessions.size>=MAX_SESSIONS)throw new BrowserError('QUOTA_EXCEEDED','Private write preparation capacity exhausted.');
      const token=crypto.randomUUID();
      const stepIdValue=proof.tool==='batch'&&stepIndex!==undefined
        ? developmentToolArgs.batch.parse(req.args).actions[stepIndex]!.id : undefined;
      await fence();
      if(this.sessions.has(key))throw stale();
      const session:WriteSession={
        kind:req.tool,token,authority:auth,operationId:proof.operationId,remaining,
        baseRevision:view.revision.value,allowsNative,rules,stepIndex,stepId:stepIdValue,
        preflightSequence,predecessor,requests,generators,publishing:false,
        timer:setTimeout(()=>{if(!session.publishing)this.drop(key,session);},remaining()),
      };
      (session.timer as unknown as {unref?:()=>void}).unref?.();
      this.sessions.set(key,session);
      return {token};
    }
    if(!current||current.token!==req.token||current.authority!==auth||current.publishing)throw stale();
    const assertIdle=()=>{if(this.sessions.get(key)!==current||current.publishing)throw stale();};
    if(req.action==='abort'){
      await fence();assertIdle();
      if(current.stage?.nativeDispatched)throw stale();
      if(current.stage?.nativePrepared){
        current.stage.nativePrepared.journal.state='REJECTED';
        await baseStore.set(current.stage.nativePrepared.journalKey,current.stage.nativePrepared.journal).catch(()=>undefined);
      }
      this.drop(key,current);return {aborted:true};
    }
    const segment=p.segment;
    if(!segment)throw denied();
    const publication=segment.kind==='source-publication';
    const localPreparation=current.localPreparation;
    if(!publication){
      if(current.allowsNative||segment.kind!==current.predecessor.kind||segment.digest!==current.predecessor.digest||
        (current.kind==='page_eval'?segment.sequence!==current.preflightSequence:segment.sequence<=(current.preflightSequence??-1))||
        (localPreparation&&!exactSegment(segment,localPreparation.segment))||
        (req.action!=='begin'&&req.action!=='validate_local_stage'&&
          (req.action!=='chunk'||req.phase!==undefined&&req.phase!=='write')))throw denied();
    }
    if(req.action==='begin'){
      if(!publication&&req.native||publication&&p.resultPublication)throw denied();
      const writeSet=req.files.map(({path,sha256}):ResultPublication['writes'][number]=>[path,sha256]);
      let resultPublication:ResultPublication|undefined;
      try{assertNoFilePathConflicts(req.files.map(file=>file.path));}catch{throw new BrowserError('PATH_DENIED','Invalid private write set.');}
      if(req.files.some(file=>canonicalPath(file.path)!==file.path))throw denied();
      if(current.kind==='page_eval'){
        if((publication&&segment.sequence!==current.preflightSequence!+1)||req.files.length!==1||
          req.files[0]!.path!==current.rules[0]||req.native)throw denied();
      }else if(current.kind==='fetch_url'){
        if(req.files.length!==current.requests!.length||
          req.files.some((file,i)=>file.path!==current.requests![i]!.path))throw denied();
        const hasNative=req.files.some(file=>isRestrictedNativePath(file.path));
        if(hasNative&&(!current.allowsNative||!req.native))throw denied();
        if(!hasNative&&req.native)throw denied();
      }else{
        if(req.native)throw denied();
        if(p.resultPublication){
          resultPublication=compactImportPublication(current.generators!,writeSet);
          if(!resultPublication)throw denied();
        }else if(!matchesImportPublication(current.generators!,writeSet))throw denied();
      }
      if(p.resultPublication)resultPublication??={writes:writeSet};
      const total=req.files.reduce((sum,file)=>sum+file.length,0);
      if(total>MAX_FILE&&current.kind!=='fetch_generator')throw new BrowserError('LIMIT_EXCEEDED','Private write exceeds 16 MiB budget.');
      if(total>MAX_STAGED)throw new BrowserError('QUOTA_EXCEEDED','Private write staging capacity exhausted.');
      const nativeBytes=req.native?await parseRestrictedNativeMeta(req.native,proof.scope.nativeIdentityDigest):0;
      const writeDigest=await digest(JSON.stringify([current.kind,req.native?.revision??null,current.token,writeSet]));
      if(publication&&writeDigest!==segment.digest)throw denied();
      await fence();assertIdle();
      if(current.stage){
        if(publication===!!current.localPreparation||current.stage.digest!==writeDigest||!sameRestrictedPublicationWindow(current.stage,p.window)||
          JSON.stringify(current.stage.files.map(({path,length,sha256})=>({path,length,sha256})))!==JSON.stringify(req.files)||
          (!!current.stage.nativeBefore!==!!req.native))
          throw denied();
        return {staged:true};
      }
      this.reserveStageBytes(total+nativeBytes);
      const files=req.files.map(file=>({...file,bytes:new Uint8Array(file.length),offset:0}));
      const nativeBefore=req.native?{
        revision:req.native.revision,identity:req.native.identity,
        files:req.native.files.map(file=>({...file,bytes:new Uint8Array(file.length),offset:0})),
        reserved:nativeBytes,
      }:undefined;
      current.stage={files,digest:writeDigest,reserved:total,nativeBefore,segmentWindow:pinRestrictedPublicationWindow(p.window)};
      if(!publication)current.localPreparation={segment,validated:false,resultPublication};
      return {staged:true};
    }
    const stage=current.stage;
    if(!stage)throw denied();
    if(req.action==='validate_local_stage'){
      if(publication||!localPreparation)throw denied();
      if(!localPreparation.validated)await validateStagedFiles(stage);
      await fence();assertIdle();
      localPreparation.validated=true;
      return {validated:true};
    }
    if(localPreparation){
      if(publication){
        if(req.action!=='publish'||!localPreparation.validated||stage.digest!==segment.digest||
          segment.sequence!==localPreparation.segment.sequence+1||!p.window)throw denied();
        if(p.resultPublication){
          const seal=p.seal,index=current.stepIndex??0,resultPublication=localPreparation.resultPublication;
          if(!seal||seal.actionIndex!==index||!resultPublication)throw denied();
          const payload=stagedPublicationPayload({planDigest:seal.planDigest,target:encodeTarget(proof.scope),
            operationId:proof.operationId},segment,{index,resultPublication});
          if(seal.stageSeal!=='v2:'+await digest(canonicalOperationJson(payload)))throw denied();
        }
        stage.segmentWindow??=pinRestrictedPublicationWindow(p.window);
        if(!sameRestrictedPublicationWindow(stage,p.window))throw denied();
      }else if(localPreparation.validated)throw denied();
    }else if(!publication||stage.digest!==segment.digest||!sameRestrictedPublicationWindow(stage,p.window))throw denied();
    if(req.action==='chunk'){
      const target=req.phase==='native_before'?stage.nativeBefore?.files:req.phase==='native_after'?stage.nativeAfter?.files:stage.files;
      return applyRestrictedChunk(target,req.index,req.offset,req.data,async()=>{await fence();assertIdle();});
    }
    if(current.allowsNative&&current.kind==='fetch_url'){
      const nativeOutcome=await runNativeRestrictedLifecycle({
        req,proof,baseStore,bindingPrefix,epochPrefix,epoch,baseRevision:current.baseRevision,stage,fence,assertDeadline,assertIdle,
        markPublishing:()=>{current.publishing=true;},
        dropSession:()=>{this.drop(key,current);},
        releaseNativeBefore:()=>{if(stage.nativeBefore){this.reserved-=stage.nativeBefore.reserved;stage.nativeBefore=undefined;}},
        reserveBytes:bytes=>this.reserveStageBytes(bytes),
      });
      if(nativeOutcome!==undefined)return nativeOutcome;
    }else if(['prepare_native','dispatch_native','fail_native','begin_after_native','publish_native'].includes(req.action)){
      throw denied();
    }
    if(req.action!=='publish'||stage.nativeBefore)throw stale();
    if(!localPreparation)await validateStagedFiles(stage);
    await fence();assertIdle();
    stage.segmentWindow?.fence.check();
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
      if(current.kind==='fetch_generator'){
        const fileMap:Record<string,Uint8Array>=Object.create(null);
        for(const file of stage.files)fileMap[file.path]=file.bytes!;
        const result=await publishBoundImportedFiles(objects,current.generators!.map(({slug})=>slug),fileMap,
          current.baseRevision,proof.operationId,guard);
        await fence(true);
        return {revision:result.value};
      }
      const result=await publishBoundPrivateFiles(objects,stage.files.map(({path,bytes})=>({path,bytes})),
        current.baseRevision,proof.operationId,'SOURCE',guard);
      await fence(true);
      return {revision:result.value};
    }finally{this.drop(key,current);}
  }
}
