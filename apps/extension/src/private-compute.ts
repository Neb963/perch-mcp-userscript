import {z} from 'zod/v4';
import {browserToolSchemas,developmentToolArgs} from '../../../packages/contracts/src/development-v2.js';
import {assertNoFilePathConflicts,pathMatchesRules} from '../../../packages/contracts/src/paths.js';
import {encodeTarget} from '../../../packages/contracts/src/target.js';
import {BoundObjectStore} from './binding-storage.js';
import {adoptBoundLocal,publishBoundPrivateFiles} from './vfs.js';
import {canonicalOperationValue,journalKey,validateJournalRead} from './operation-journal-access.js';
import {BrowserError,base64ToBytes,bytesToBase64,canonicalPath,digest,equalBytes,type KeyValueStore} from './native-types.js';
import type {VerifiedOperationJournal} from './storage-scope.js';

const MiB=1024*1024,MAX_FILE=16*MiB,MAX_CHUNK=192*1024,MAX_STAGED=64*MiB,MAX_SESSIONS=256;
const tokenSchema=z.string().uuid(),hash=z.string().regex(/^[a-f0-9]{64}$/);
const entry=z.strictObject({path:z.string().min(1).max(512),
  length:z.number().int().min(0).max(MAX_FILE).nullable(),sha256:hash.nullable()})
  .refine(x=>(x.length===null)===(x.sha256===null));
const request=z.discriminatedUnion('action',[
  z.strictObject({action:z.literal('prepare'),args:z.unknown(),stepIndex:z.number().int().min(0).max(31).optional()}),
  z.strictObject({action:z.literal('begin'),token:tokenSchema,files:z.array(entry).min(1).max(64)}),
  z.strictObject({action:z.literal('chunk'),token:tokenSchema,index:z.number().int().min(0).max(63),
    offset:z.number().int().min(0).max(MAX_FILE),data:z.string().min(4).max(MAX_CHUNK/3*4)}),
  z.strictObject({action:z.literal('publish'),token:tokenSchema}),
  z.strictObject({action:z.literal('abort'),token:tokenSchema})
]);
type Entry=z.infer<typeof entry>;
type Stage={files:Array<Entry&{bytes:Uint8Array|null;offset:number}>;digest:string;reserved:number};
interface Session{
  token:string;authority:string;operationId:string;deadlineMs:number;rules:string[];
  baseRevision:string;version:string;maxBytes:number;maxWrites:number;
  stepIndex?:number;readSequence:number;stepId?:string;
  stage?:Stage;timer:ReturnType<typeof setTimeout>;publishing:boolean;
}
const denied=()=>new BrowserError('SCOPE_DENIED','No exact restricted compute publication authority.');
const stale=()=>new BrowserError('STALE_REVISION','Restricted compute preparation has expired or changed.');
function scopeKey(p:VerifiedOperationJournal):string{return journalKey(p).split(':epoch:')[0]!;}
function authority(p:VerifiedOperationJournal):string{
  const s=p.scope;
  return JSON.stringify([journalKey(p),s.pairingInstanceId,s.connectorId,s.bindingRevision,s.tabId,s.documentId,
    [...s.permissions].sort(),p.grantId,p.deadlineMs,p.computePublication?.argsDigest]);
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
    clearTimeout(s.timer);this.reserved-=s.stage?.reserved??0;this.sessions.delete(key);
  }
  private prune(){
    for(const [key,s] of this.sessions)if(!s.publishing&&s.deadlineMs<=Date.now())this.drop(key,s);
  }
  async run(proof:VerifiedOperationJournal,raw:unknown,verify:(mutated:boolean)=>Promise<void>):Promise<unknown>{
    const parsed=request.safeParse(raw);
    if(!parsed.success)throw new BrowserError('INVALID_INPUT','Invalid restricted compute staging request.');
    const req=parsed.data,p=proof.computePublication;
    if(!p||!['execute_js','batch'].includes(proof.tool)||proof.phase!=='RUNNING'||!proof.mayProgress||
      !['COMPUTE','WRITE_SOURCE'].every(x=>proof.scope.permissions.includes(x))||
      proof.scope.permissions.includes('READ_SOURCE')||proof.deadlineMs<=Date.now()||proof.scope.expiresAt<=Date.now())
      throw denied();
    const bindingPrefix=scopeKey(proof),epoch=proof.scope.epoch,epochPrefix=bindingPrefix+':epoch:'+epoch;
    const key=bindingPrefix,auth=authority(proof);
    this.prune();
    const current=this.sessions.get(key);
    const batchStep=async(index:number|undefined,id:string|undefined,mutated:boolean)=>{
      if(proof.tool!=='batch')return;
      const row=await this.store.get(journalKey(proof));
      validateJournalRead(row,proof);
      const journal=row as {status?:string;steps?:{index:number;stepId:string;id?:string;tool:string;status:string}[];segments?:unknown[]}|undefined;
      const step=index===undefined?undefined:journal?.steps?.[index];
      if(!journal||journal.status!=='RUNNING'||!step||journal.steps!.length!==index!+1||
        step.stepId!==proof.operationId+':'+index||step.id!==id||step.tool!=='execute_js'||step.status!=='RUNNING'||
        journal.steps!.slice(0,index).some(s=>s.status!=='SUCCEEDED')||
        JSON.stringify(journal.segments?.at(-1))!==JSON.stringify(p.segment))
        throw new BrowserError(mutated?'STORAGE_EFFECT_UNKNOWN':'SCOPE_DENIED','Exact running batch step or segment is unavailable.');
    };
    let stepIndex=req.action==='prepare'?req.stepIndex:current?.stepIndex;
    let stepId=current?.stepId;
    const fence=async(mutated=false)=>{
      if(proof.deadlineMs<=Date.now())throw new BrowserError(mutated?'STORAGE_EFFECT_UNKNOWN':'TIMEOUT','Compute publication deadline expired.');
      await verify(mutated);
      await batchStep(stepIndex,stepId,mutated);
      if(proof.deadlineMs<=Date.now())throw new BrowserError(mutated?'STORAGE_EFFECT_UNKNOWN':'TIMEOUT','Compute publication deadline expired during authorization.');
      if(req.action!=='prepare'&&this.sessions.get(key)!==current)
        throw new BrowserError(mutated?'STORAGE_EFFECT_UNKNOWN':'STALE_REVISION','Compute preparation was reclaimed during authorization.');
    };
    if(req.action==='prepare'){
      if(await digest(canonicalOperationValue(req.args))!==p.argsDigest)throw denied();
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
        !args.data.access.write?.length||!args.data.access.write.every(rule=>rule.startsWith('scratch/'))||
        p.segment.kind!=='read-view'||
        await digest(JSON.stringify([encodeTarget(proof.scope),args.data.access,args.data.modules??[],...(stepIndex===undefined?[]:[stepIndex])]))!==p.segment.digest)
        throw denied();
      await fence();
      const objects=new BoundObjectStore(this.store,{bindingPrefix,epochPrefix,epoch,readOnly:true,assertCurrent:()=>fence()},64*MiB);
      await adoptBoundLocal(objects);
      const view=await objects.localView();
      if(view.files.filter(file=>pathMatchesRules(file.path,args.data.access.write!)).length>256)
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
      const version='view:'+await digest(JSON.stringify([encodeTarget(proof.scope),token,[]]));
      await fence();
      if(this.sessions.has(key))throw stale();
      if(this.sessions.size>=MAX_SESSIONS)throw new BrowserError('QUOTA_EXCEEDED','Private compute preparation capacity exhausted.');
      const session:Session={token,authority:auth,operationId:proof.operationId,deadlineMs:proof.deadlineMs,
        rules:[...args.data.access.write],baseRevision:view.revision.value,version,
        maxBytes:args.data.access.maxBytes??MAX_FILE,maxWrites:args.data.access.maxWrites??64,
        stepIndex,stepId,readSequence:p.segment.sequence,
        publishing:false,timer:setTimeout(()=>{if(!session.publishing)this.drop(key,session);},Math.max(0,proof.deadlineMs-Date.now()))};
      (session.timer as unknown as {unref?:()=>void}).unref?.();
      this.sessions.set(key,session);
      return {token};
    }
    if(!current||current.token!==req.token||current.authority!==auth||current.publishing)throw stale();
    // Fresh proof is asynchronous. Check ownership again synchronously at each
    // session mutation: another request may have claimed publication meanwhile.
    const assertIdle=()=>{
      if(this.sessions.get(key)!==current||current.publishing)throw stale();
    };
    if(req.action==='abort'){
      await fence();assertIdle();this.drop(key,current);return {aborted:true};
    }
    if(p.segment.sequence!==current.readSequence+1||p.segment.kind!=='source-publication')throw denied();
    if(req.action==='begin'){
      if(req.files.length>current.maxWrites)throw new BrowserError('LIMIT_EXCEEDED','Private write count exceeds the admitted limit.');
      try{assertNoFilePathConflicts(req.files.map(file=>file.path));}catch{throw new BrowserError('PATH_DENIED','Invalid private write set.');}
      if(req.files.some(file=>canonicalPath(file.path)!==file.path||!file.path.startsWith('scratch/')||
        !pathMatchesRules(file.path,current.rules)))throw denied();
      const total=req.files.reduce((sum,file)=>sum+(file.length??0),0);
      if(total>current.maxBytes)throw new BrowserError('LIMIT_EXCEEDED','Private staged bytes exceed the admitted limit.');
      const writeSet=req.files.map(file=>[file.path,file.sha256]);
      const writeDigest=await digest(JSON.stringify([current.version,null,current.token,writeSet]));
      if(writeDigest!==p.segment.digest)throw denied();
      await fence();assertIdle();
      if(current.stage){
        if(current.stage.digest!==writeDigest||JSON.stringify(current.stage.files.map(({path,length,sha256})=>({path,length,sha256})))!==JSON.stringify(req.files))
          throw denied();
        return {staged:true};
      }
      if(this.reserved+total>MAX_STAGED)throw new BrowserError('QUOTA_EXCEEDED','Private compute staging capacity exhausted.');
      const files=req.files.map(file=>({...file,bytes:file.length===null?null:new Uint8Array(file.length),offset:0}));
      current.stage={files,digest:writeDigest,reserved:total};this.reserved+=total;
      return {staged:true};
    }
    const stage=current.stage;
    if(!stage||stage.digest!==p.segment.digest)throw denied();
    if(req.action==='chunk'){
      const file=stage.files[req.index],bytes=base64ToBytes(req.data);
      if(!file?.bytes||!bytes.length||bytes.length>MAX_CHUNK||bytesToBase64(bytes)!==req.data||
        req.offset+bytes.length>file.bytes.length)throw new BrowserError('INVALID_INPUT','Invalid private staged chunk.');
      await fence();assertIdle();
      if(req.offset<file.offset){
        if(req.offset+bytes.length>file.offset||!equalBytes(file.bytes.subarray(req.offset,req.offset+bytes.length),bytes))
          throw new BrowserError('CONFLICT','Private staged chunk conflicts with the acknowledged prefix.');
        return {offset:file.offset};
      }
      if(req.offset!==file.offset)throw new BrowserError('CONFLICT','Private staged chunk is not contiguous.');
      file.bytes.set(bytes,req.offset);file.offset+=bytes.length;return {offset:file.offset};
    }
    for(const file of stage.files)if(file.bytes&&(file.offset!==file.bytes.length||await digest(file.bytes)!==file.sha256))
      throw new BrowserError('INVALID_INPUT','Private staged file is incomplete or has a different digest.');
    await fence();assertIdle();
    // Consume before awaiting publication: no retry after an uncertain effect.
    current.publishing=true;
    let attempted=false;
    try{
      if(!this.store.compareAndSet)throw new BrowserError('STORAGE_UNSUPPORTED','Atomic Binding publication unavailable.');
      const rootKey=epochPrefix+':root:local';
      const before=await this.store.get(rootKey);
      const within=(k:string)=>k.startsWith(bindingPrefix+':epoch:');
      const writable=(k:string)=>k===rootKey||k===epochPrefix+':adoptable'||
        ['stage:','journal:','chunk:'].some(prefix=>k.startsWith(epochPrefix+':'+prefix));
      const guard=()=>fence(attempted);
      // No generic storage RPC. All writes remain internal and Binding-local.
      // Chunk writes stage bytes only; publication and journal boundaries
      // recheck fresh original-Operation proof independently.
      const store:KeyValueStore={
        get:async<T>(k:string)=>{if(!within(k))throw denied();return this.store.get<T>(k);},
        list:async()=>{const keys=(await this.store.list()).filter(within);if(keys.length>4096)throw new BrowserError('QUOTA_EXCEEDED','Binding record limit exceeded.');return keys;},
        set:async<T>(k:string,v:T)=>{
          if(!writable(k))throw denied();
          if(k===rootKey){
            await guard();attempted=true;
            if(!await this.store.compareAndSet!(k,before,v)){
              attempted=false;throw stale();
            }
            await guard();
          }else{
            if(!k.startsWith(epochPrefix+':chunk:'))await guard();
            else if(proof.deadlineMs<=Date.now())throw new BrowserError('TIMEOUT','Private staging deadline expired.');
            await this.store.set(k,v);
          }
        },
        delete:async(k:string)=>{if(!k.startsWith(epochPrefix+':stage:'))throw denied();await guard();await this.store.delete(k);}
      };
      const objects=new BoundObjectStore(store,{bindingPrefix,epochPrefix,epoch,readOnly:false,assertCurrent:guard},64*MiB);
      await adoptBoundLocal(objects);
      if((await objects.localView()).revision.value!==current.baseRevision||
        JSON.stringify(await this.store.get(rootKey))!==JSON.stringify(before))throw stale();
      const result=await publishBoundPrivateFiles(objects,stage.files.map(({path,bytes})=>({path,bytes})),
        current.baseRevision,proof.operationId,'SOURCE',guard);
      await fence(true);
      return {revision:result.value};
    }finally{this.drop(key,current);}
  }
}
