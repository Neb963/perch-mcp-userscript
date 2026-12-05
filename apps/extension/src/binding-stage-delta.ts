import type {FileRef,ObjectRoot,StagingRoot} from './binding-storage.js';
import {BrowserError,canonicalPath,digest,utf8} from './native-types.js';
import {isCanonicalUuid} from '../../../packages/contracts/src/uuid.js';

/** Only ordered file references travel in a delta. Old metadata and the
 * adoption inventory are resolved from exact privileged records. */
export type StageDelta={reuse:[number,number]}|{file:[string,FileRef]};
export type StageBegin={action:'begin';stageId:string;name:string;digest:string;operationId?:string;
  previous?:{epoch:number;digest:string};header:Omit<ObjectRoot,'files'>;count:number};
export type StageCommand=StageBegin|{action:'append';stageId:string;offset:number;deltas:StageDelta[]}|
  {action:'seal';stageId:string}|{action:'mark';stageId:string;before:string;after:string};
const MAX_FILES=1000, PAGE_BYTES=192*1024, MAX_BYTES=16*1024*1024;
const MAX_ASSEMBLIES=16, MAX_SCOPE_ASSEMBLIES=4, ASSEMBLY_MS=120_000;
const hash=(v:unknown):v is string=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v);
const object=(v:unknown):v is Record<string,unknown>=>!!v&&typeof v==='object'&&!Array.isArray(v);
const keys=(v:Record<string,unknown>,allowed:readonly string[])=>Object.keys(v).every(k=>allowed.includes(k));
const natural=(v:unknown,max=Number.MAX_SAFE_INTEGER):v is number=>typeof v==='number'&&Number.isSafeInteger(v)&&v>=0&&v<=max;
const size=(v:unknown)=>utf8.encode(JSON.stringify(v)).length;
const invalid=()=>new BrowserError('INVALID_INPUT','Invalid Binding stage delta.');
const changed=()=>new BrowserError('STALE_REVISION','Exact Binding stage assembly changed or expired.');
function validDelta(v:unknown):v is StageDelta {
  if(!object(v)||Object.keys(v).length!==1)return false;
  if(Array.isArray(v.reuse)&&v.reuse.length===2)
    return natural(v.reuse[0],MAX_FILES-1)&&natural(v.reuse[1],MAX_FILES)&&v.reuse[1]>0&&v.reuse[0]+v.reuse[1]<=MAX_FILES;
  if(!Array.isArray(v.file)||v.file.length!==2||typeof v.file[0]!=='string'||v.file[0].length>512)return false;
  try{if(canonicalPath(v.file[0])!==v.file[0])return false;}catch{return false;}
  const f=v.file[1];
  if(!object(f)||!keys(f,['sha256','bytes','chunks'])||!hash(f.sha256)||!natural(f.bytes,16*1024*1024)||
    !Array.isArray(f.chunks)||f.chunks.length!==Math.ceil(f.bytes/PAGE_BYTES))return false;
  return f.chunks.every((c,i)=>object(c)&&keys(c,['sha256','bytes','epoch'])&&hash(c.sha256)&&
    c.bytes===Math.min(PAGE_BYTES,Number(f.bytes)-i*PAGE_BYTES)&&natural(c.epoch)&&c.epoch>0);
}
export function validStageCommand(v:unknown):v is StageCommand {
  if(!object(v)||!isCanonicalUuid(v.stageId,4))return false;
  switch(v.action){
    case 'begin': {
      if(!keys(v,['action','stageId','name','digest','operationId','previous','header','count'])||
        typeof v.name!=='string'||!(v.name==='local'||/^checkpoint:[a-f0-9-]{36}$/.test(v.name))||
        !hash(v.digest)||!natural(v.count,MAX_FILES)||v.operationId!==undefined&&!isCanonicalUuid(v.operationId))return false;
      if(v.previous!==undefined&&(!object(v.previous)||!keys(v.previous,['epoch','digest'])||
        !natural(v.previous.epoch)||v.previous.epoch===0||!hash(v.previous.digest)))return false;
      const h=v.header;
      return object(h)&&keys(h,['version','sourceHash','sourceBytes','fields','publication','manifestDigest'])&&
        h.version===3&&hash(h.sourceHash)&&natural(h.sourceBytes,64*1024*1024)&&object(h.fields)&&
        h.fields.files===null&&typeof h.manifestDigest==='string'&&/^v1:[a-f0-9]{64}$/.test(h.manifestDigest)&&
        object(h.publication)&&keys(h.publication,['version','stageId','epoch'])&&h.publication.version===1&&
        h.publication.stageId===v.stageId&&natural(h.publication.epoch)&&h.publication.epoch>0&&size(v)<=PAGE_BYTES;
    }
    case 'append':return keys(v,['action','stageId','offset','deltas'])&&natural(v.offset,MAX_FILES-1)&&
      Array.isArray(v.deltas)&&v.deltas.length>0&&v.deltas.length<=MAX_FILES-v.offset&&v.deltas.every(validDelta)&&size(v)<=PAGE_BYTES;
    case 'seal':return keys(v,['action','stageId']);
    case 'mark':return keys(v,['action','stageId','before','after'])&&hash(v.before)&&hash(v.after);
    default:return false;
  }
}
export async function planBindingStage(stageId:string,stage:StagingRoot):Promise<{begin:StageBegin;deltas:StageDelta[]}>{
  const {files,...header}=stage.root;
  if(stage.phase!=='STAGING'||!stage.objectName||stage.adoption!==undefined)throw invalid();
  const prior=new Map(Object.entries(stage.previous?.files??{}).map(([path,ref],index)=>[path,{index,ref}]));
  const deltas:StageDelta[]=[];
  for(const [path,ref] of Object.entries(files)){
    const old=prior.get(path);
    if(old&&JSON.stringify(old.ref)===JSON.stringify(ref)){
      const last=deltas.at(-1);
      if(last&&'reuse' in last&&last.reuse[0]+last.reuse[1]===old.index)last.reuse[1]++;
      else deltas.push({reuse:[old.index,1]});
    }else deltas.push({file:[path,ref]});
  }
  const begin:StageBegin={action:'begin',stageId,name:stage.objectName,digest:await digest(JSON.stringify(stage)),
    ...(stage.operationId?{operationId:stage.operationId}:{}),
    ...(stage.previous?{previous:{epoch:stage.previousEpoch??stage.root.publication!.epoch,digest:await digest(JSON.stringify(stage.previous))}}:{}),
    header,count:deltas.length};
  if(!validStageCommand(begin))throw invalid();
  return {begin,deltas};
}
export function stageDeltaPages(stageId:string,deltas:StageDelta[]):StageCommand[]{
  const pages:StageCommand[]=[];
  let offset=0, batch:StageDelta[]=[],bytes=128;
  const flush=()=>{if(batch.length){const page:StageCommand={action:'append',stageId,offset,deltas:batch};
    if(!validStageCommand(page))throw invalid();
    pages.push(page);offset+=batch.length;batch=[];bytes=128;}};
  for(const delta of deltas){
    const length=size(delta)+1;
    if(bytes+length>PAGE_BYTES)flush();
    if(bytes+length>PAGE_BYTES)throw invalid();
    batch.push(delta);bytes+=length;
  }
  flush();return pages;
}
export function applyStageDeltas(previous:ObjectRoot|undefined,deltas:readonly StageDelta[]):Record<string,FileRef>{
  const old=Object.entries(previous?.files??{});
  const files:Record<string,FileRef>=Object.create(null);
  let count=0;
  const insert=(path:string,file:FileRef)=>{
    if(Object.hasOwn(files,path)||++count>MAX_FILES)throw invalid();
    files[path]=file;
  };
  for(const delta of deltas){
    if(!validDelta(delta))throw invalid();
    if('file' in delta)insert(...delta.file);
    else {
      const [start,length]=delta.reuse;
      if(start+length>old.length)throw invalid();
      for(let index=start;index<start+length;index++)insert(...old[index]!);
    }
  }
  return files;
}
interface Assembly {scope:string;begin:StageBegin;deltas:StageDelta[];bytes:number;expires:number;sealed:boolean}
/** Volatile, bounded metadata only; losing an assembly cannot publish a
 * root, modify an existing stage, or make its partial files reachable. */
export class BindingStageAssemblies {
  private entries=new Map<string,Assembly>();
  private bytes=0;
  constructor(private readonly elapsed=()=>performance.now()){}
  private remove(key:string){const entry=this.entries.get(key);if(entry){this.bytes-=entry.bytes;this.entries.delete(key);}}
  private expire(){const now=this.elapsed();for(const [key,entry] of this.entries)if(!entry.sealed&&now>=entry.expires)this.remove(key);}
  begin(key:string,scope:string,begin:StageBegin){
    this.expire();
    if(!validStageCommand(begin))throw invalid();
    if(this.entries.has(key))throw changed();
    const bytes=size(begin);
    if(this.entries.size>=MAX_ASSEMBLIES||[...this.entries.values()].filter(entry=>entry.scope===scope).length>=MAX_SCOPE_ASSEMBLIES||this.bytes+bytes>MAX_BYTES)
      throw new BrowserError('LIMIT_EXCEEDED','Binding stage assembly capacity is full.');
    this.entries.set(key,{scope,begin:structuredClone(begin),deltas:[],bytes,expires:this.elapsed()+ASSEMBLY_MS,sealed:false});
    this.bytes+=bytes;
  }
  append(key:string,scope:string,command:Extract<StageCommand,{action:'append'}>){
    this.expire();
    if(!validStageCommand(command))throw invalid();
    const entry=this.entries.get(key);
    if(!entry||entry.sealed||entry.scope!==scope||command.stageId!==entry.begin.stageId||command.offset!==entry.deltas.length||
      entry.deltas.length+command.deltas.length>entry.begin.count)throw changed();
    const bytes=size(command);
    if(this.bytes+bytes>MAX_BYTES)throw new BrowserError('LIMIT_EXCEEDED','Binding stage assembly capacity is full.');
    entry.deltas.push(...structuredClone(command.deltas));entry.bytes+=bytes;this.bytes+=bytes;
  }
  seal(key:string,scope:string,stageId:string):{begin:StageBegin;deltas:StageDelta[];release:()=>void}{
    this.expire();
    const entry=this.entries.get(key);
    if(!entry||entry.sealed||entry.scope!==scope||entry.begin.stageId!==stageId||entry.deltas.length!==entry.begin.count)throw changed();
    // Keep in-flight metadata charged to the global budget through the
    // durable insert. A concurrent seal cannot consume the same assembly.
    entry.sealed=true;
    return {begin:entry.begin,deltas:entry.deltas,release:()=>{if(this.entries.get(key)===entry)this.remove(key);}};
  }
}
