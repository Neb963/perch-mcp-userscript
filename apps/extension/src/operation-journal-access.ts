import {BrowserError,digest} from './native-types.js';
import {segmentRequestSchema} from '../../../packages/contracts/src/operations-v2.js';
import {toolResultSchema} from '../../../packages/contracts/src/envelopes.js';
import type {VerifiedOperationJournal,VerifiedStorageScope} from './storage-scope.js';
import {canonicalOperationJson,legacyOperationJson} from '../../../packages/contracts/src/canonical-operation.js';
import {isCanonicalUuid} from '../../../packages/contracts/src/uuid.js';
import type {PublicationProgress} from './native-types.js';

export const terminalJournalByteLimit=384*1024;
// The ordinary journal command includes a bounded key and an IPC envelope.
export const terminalJournalBodyLimit=terminalJournalByteLimit-1024;

export function journalOperationId(key:string):string|null{
  const id=key.slice(key.lastIndexOf(':')+1);
  return key.startsWith('perch:binding-v2:')&&key.endsWith(':operation:'+id)&&isCanonicalUuid(id)?id:null;
}
export function journalKey(p:VerifiedOperationJournal):string{
  const s=p.scope;
  return ['perch:binding-v2',s.installationId,s.workspaceId,s.assignmentGeneration,s.bindingGeneration,
    s.nativeIdentityDigest,'epoch',s.epoch,'operation',p.operationId].join(':');
}
type RecordValue=Record<string,unknown>;
type JournalAuthority=Pick<VerifiedOperationJournal,
  'operationId'|'deadlineMs'|'tool'|'phase'|'mayProgress'|'terminalDigest'|'terminalCanonicalDigest'>&
  {scope:Pick<VerifiedStorageScope,'epoch'>};
const object=(x:unknown):x is RecordValue=>!!x&&typeof x==='object'&&!Array.isArray(x);
const same=(a:unknown,b:unknown)=>JSON.stringify(a)===JSON.stringify(b);
const ordinary=['SUCCEEDED','REJECTED','CANCELLED'];
const active=(p:JournalAuthority)=>p.phase==='DISPATCHED'||p.phase==='RUNNING';
const stepPending=['RUNNING','STAGED'];
const stepTerminal=['SUCCEEDED','REJECTED','CANCELLED','UNKNOWN','PARTIAL','DISCARDED','SKIPPED'];
const stepFields=['index','stepId','id','tool','status','effectState','code','paths','revision'];
export interface PostResponseReceipt {sequence:number;status:number}
export interface BatchPublicationReceipt {
  sequence:number;
  firstStep:number;
  stepCount:number;
  state:Exclude<PublicationProgress['state'],'NOT_INVOKED'>;
  committed:number[];
  uncertain:number[];
  revision?:string;
}
const validStep=(s:unknown,i:number,p:JournalAuthority):boolean=>
  object(s)&&Object.keys(s).every(k=>stepFields.includes(k))&&s.index===i&&s.stepId===p.operationId+':'+i&&
  typeof s.tool==='string'&&s.tool.length>0&&s.tool.length<=100&&
  (s.id===undefined||typeof s.id==='string')&&
  [...stepPending,...stepTerminal].includes(String(s.status))&&
  ['NONE','KNOWN','UNKNOWN','PARTIAL'].includes(String(s.effectState))&&
  (!stepPending.includes(String(s.status))||s.effectState==='NONE');
const fields=['operationId','digest','epoch','tool','status','createdAt','deadlineMs','segments','steps','result','resultExpiresAt',
  'gatewayAcceptedAt','postResponse','batchPublications'];
const publicationFields=['sequence','firstStep','stepCount','state','committed','uncertain','revision'];
const mutationTools=['write','rename','delete'];
function validBatchPublication(receipt:unknown,steps:unknown[],segments:unknown[]):receipt is BatchPublicationReceipt{
  if(!object(receipt)||Object.keys(receipt).some(key=>!publicationFields.includes(key)))return false;
  const {sequence,firstStep,stepCount,state,committed,uncertain,revision}=receipt;
  if(typeof sequence!=='number'||!Number.isSafeInteger(sequence)||sequence<0||
    (segments[sequence] as {kind?:string}|undefined)?.kind!=='source-publication'||
    typeof firstStep!=='number'||!Number.isSafeInteger(firstStep)||firstStep<0||
    typeof stepCount!=='number'||!Number.isSafeInteger(stepCount)||stepCount<1||firstStep+stepCount>steps.length||
    !['INVOKED_UNSETTLED','COMMITTED_VERIFIED','PARTIAL_PREFIX'].includes(String(state))||
    !Array.isArray(committed)||!Array.isArray(uncertain)||
    revision!==undefined&&(typeof revision!=='string'||revision.length>512))return false;
  const paths=new Set<string>();
  for(const step of steps.slice(firstStep,firstStep+stepCount)){
    if(!object(step)||!mutationTools.includes(String(step.tool))||!Array.isArray(step.paths)||!step.paths.length)return false;
    for(const entry of step.paths){
      if(!object(entry)||typeof entry.path!=='string'||!entry.path.length||entry.path.length>512)return false;
      paths.add(entry.path);
      if(paths.size>4096)return false;
    }
  }
  const indexes=[...committed,...uncertain];
  if(indexes.some(index=>!Number.isSafeInteger(index)||index<0||index>=paths.size)||new Set(indexes).size!==indexes.length)return false;
  return state==='INVOKED_UNSETTLED'?committed.length===0&&uncertain.length>0:
    committed.length>0&&(state!=='COMMITTED_VERIFIED'||uncertain.length===0);
}
function valid(value:unknown,p:JournalAuthority,allowCompacted=false):value is RecordValue{
  if(!object(value)||Object.keys(value).some(k=>!fields.includes(k))||
    value.operationId!==p.operationId||value.epoch!==p.scope.epoch||value.tool!==p.tool||
    value.deadlineMs!==p.deadlineMs||typeof value.digest!=='string'||!/^[a-f0-9]{64}$/.test(value.digest)||
    typeof value.createdAt!=='number'||!Number.isSafeInteger(value.createdAt)||value.createdAt<0||value.createdAt>p.deadlineMs||
    !Array.isArray(value.segments)||value.segments.length>128||
    !Array.from(value.segments).every((s,i)=>segmentRequestSchema.safeParse(s).success&&s.sequence===i)||
    !Array.isArray(value.steps)||value.steps.length>32||
    (p.tool!=='batch'&&value.steps.length!==0)||
    !Array.from(value.steps).every((s,i)=>validStep(s,i,p)))return false;
  const post=value.postResponse;
  if(post!==undefined&&(p.tool!=='fetch_url'||!object(post)||Object.keys(post).sort().join(',')!=='sequence,status'||
    typeof post.sequence!=='number'||!Number.isSafeInteger(post.sequence)||value.segments[post.sequence]?.kind!=='public-post'||
    typeof post.status!=='number'||!Number.isSafeInteger(post.status)||post.status<200||post.status>299))return false;
  const publications=value.batchPublications;
  if(publications!==undefined){
    if(p.tool!=='batch'||!Array.isArray(publications)||publications.length>32||
      !Array.from(publications).every((receipt,index)=>validBatchPublication(receipt,value.steps as unknown[],value.segments as unknown[])&&
        (index===0||receipt.firstStep>=publications[index-1].firstStep+publications[index-1].stepCount&&
          receipt.sequence>publications[index-1].sequence)))return false;
  }
  if(value.status==='RUNNING')return value.result===undefined&&value.resultExpiresAt===undefined&&value.gatewayAcceptedAt===undefined;
  // Retention removes ordinary acknowledged result bytes, not the terminal
  // metadata. Only read this compacted record under matching authoritative
  // terminal proof; never admit a caller-supplied compacted journal write.
  if(allowCompacted&&ordinary.includes(String(value.status))&&value.status===p.phase&&
    !p.mayProgress&&typeof p.terminalDigest==='string'&&/^[a-f0-9]{64}$/.test(p.terminalDigest)&&
    value.result===undefined&&value.resultExpiresAt===undefined&&
    typeof value.gatewayAcceptedAt==='number'&&Number.isSafeInteger(value.gatewayAcceptedAt)&&
    value.gatewayAcceptedAt>=value.createdAt)return true;
  return [...ordinary,'UNKNOWN','PARTIAL'].includes(String(value.status))&&
    object(value.result)&&value.result.operationId===p.operationId&&value.result.status===value.status&&
    typeof value.resultExpiresAt==='number'&&Number.isSafeInteger(value.resultExpiresAt)&&value.resultExpiresAt>=value.createdAt&&
    (value.gatewayAcceptedAt===undefined||ordinary.includes(String(value.status))&&
      typeof value.gatewayAcceptedAt==='number'&&Number.isSafeInteger(value.gatewayAcceptedAt)&&value.gatewayAcceptedAt>=value.createdAt);
}
/** Receipt digest uses the same canonical JSON ordering as the Gateway.
 * This is comparison of a local result to the canonical terminal receipt,
 * not a signature or an alternative source of operation authority. */
export const canonicalOperationValue=legacyOperationJson;
export async function operationDigestMatches(value:unknown,legacy:string|null,versioned?:string):Promise<boolean>{
  try {
    if(versioned!==undefined)return 'v2:'+await digest(canonicalOperationJson(value))===versioned;
    return legacy!==null&&await digest(legacyOperationJson(value))===legacy;
  } catch {return false;}
}
export function validateJournalRead(value:unknown,p:JournalAuthority):void{
  if(value!==undefined&&!valid(value,p,true))throw new BrowserError('STORAGE_CORRUPT','Exact local operation journal is malformed.');
}
export async function validateJournalWrite(previous:unknown,next:unknown,p:JournalAuthority):Promise<void>{
  const denied=()=>new BrowserError('SCOPE_DENIED','Invalid exact operation journal transition.');
  if(!valid(next,p))throw denied();
  if(previous===undefined){
    if(p.phase!=='DISPATCHED'||!p.mayProgress||next.status!=='RUNNING'||(next.segments as unknown[]).length||
      (next.steps as unknown[]).length||(next.batchPublications as unknown[]|undefined)?.length)throw denied();
    return;
  }
  if(!valid(previous,p))throw new BrowserError('STORAGE_CORRUPT','Exact local operation journal is malformed.');
  if([previous.gatewayAcceptedAt,next.gatewayAcceptedAt].some(value=>typeof value==='number'&&value>Date.now()))
    throw new BrowserError('CLOCK_SKEW','The local clock precedes a retained acknowledgement. Preserve the journal and retry after the clock is corrected.');
  if(!['operationId','digest','epoch','tool','createdAt','deadlineMs'].every(k=>same(previous[k],next[k])))throw denied();
  if(previous.postResponse!==undefined&&!same(previous.postResponse,next.postResponse))throw denied();
  if(!active(p)&&previous.status!=='RUNNING'){
    if(!ordinary.includes(p.phase)||previous.status!==p.phase||next.status!==p.phase||previous.gatewayAcceptedAt!==undefined||
      next.gatewayAcceptedAt===undefined||!await operationDigestMatches(previous.result,p.terminalDigest,p.terminalCanonicalDigest))throw denied();
    const {gatewayAcceptedAt:_,...rest}=next;
    if(!same(previous,rest))throw denied();
    return;
  }
  if(previous.status!=='RUNNING'||next.gatewayAcceptedAt!==undefined||same(previous,next)||
    (!active(p)&&next.status==='RUNNING'))throw denied();
  if(p.phase==='DISPATCHED'){
    const receipt=toolResultSchema.safeParse(next.result);
    if(!receipt.success||!['REJECTED','CANCELLED'].includes(receipt.data.status)||receipt.data.effectState!=='NONE'||
      receipt.data.data!==undefined||receipt.data.revision!==undefined||receipt.data.error?.retryable!==false||
      (previous.segments as unknown[]).length||(next.segments as unknown[]).length||
      (previous.steps as unknown[]).length||(next.steps as unknown[]).length||
      previous.postResponse!==undefined||next.postResponse!==undefined||
      previous.batchPublications!==undefined||next.batchPublications!==undefined)throw denied();
    return;
  }
  if(!active(p)&&p.phase!=='UNKNOWN'&&
    (next.status!==p.phase||!await operationDigestMatches(next.result,p.terminalDigest,p.terminalCanonicalDigest)))throw denied();
  const oldSegments=previous.segments as unknown[],newSegments=next.segments as unknown[];
  if(oldSegments.length>newSegments.length||!oldSegments.every((v,i)=>same(v,newSegments[i]))||
    !p.mayProgress&&oldSegments.length!==newSegments.length)throw denied();
  if(previous.postResponse===undefined&&object(next.postResponse)&&
    (oldSegments[next.postResponse.sequence as number] as {kind?:string}|undefined)?.kind!=='public-post')throw denied();
  const oldSteps=previous.steps as RecordValue[],newSteps=next.steps as RecordValue[];
  if(oldSteps.length>newSteps.length||!oldSteps.every((v,i)=>{
    const n=newSteps[i];
    return same(v,n)||!!n&&stepPending.includes(String(v.status))&&
      stepTerminal.includes(String(n.status))&&v.stepId===n.stepId&&v.tool===n.tool&&v.id===n.id;
  }))throw denied();
  const oldPublications=(previous.batchPublications??[]) as BatchPublicationReceipt[];
  const newPublications=(next.batchPublications??[]) as BatchPublicationReceipt[];
  if(oldPublications.length>newPublications.length||!oldPublications.every((receipt,index)=>same(receipt,newPublications[index]))||
    newPublications.length>oldPublications.length+1)throw denied();
  if(next.status!=='RUNNING'&&(next.postResponse!==undefined||newPublications.some(receipt=>receipt.committed.length>0))){
    const outcome=next.result as RecordValue;
    if(!(next.status==='SUCCEEDED'&&outcome.effectState==='VERIFIED')&&
       !(next.status==='PARTIAL'&&outcome.effectState==='PARTIAL'))throw denied();
  }
  const appended=newPublications[oldPublications.length];
  if(appended&&(appended.sequence>=oldSegments.length||appended.firstStep+appended.stepCount>oldSteps.length||
    !oldSteps.slice(appended.firstStep,appended.firstStep+appended.stepCount).every((step,index)=>step.status==='STAGED'&&
      same(step,newSteps[appended.firstStep+index]))))throw denied();
  for(const receipt of oldPublications){
    for(let index=receipt.firstStep;index<receipt.firstStep+receipt.stepCount;index++){
      const pathNames=(step:RecordValue)=>Array.isArray(step.paths)?step.paths.map(path=>path.path):undefined;
      if(!same(pathNames(oldSteps[index]!),pathNames(newSteps[index]!)))throw denied();
    }
  }
  // Cancelled/expired execution may finish recording already-started step
  // outcomes and skipped successors, but cannot create new executable intent.
  if(!p.mayProgress&&newSteps.slice(oldSteps.length).some(s=>
    !['SKIPPED','DISCARDED','CANCELLED','REJECTED'].includes(String(s.status))||s.effectState!=='NONE'))throw denied();
  if(!p.mayProgress&&next.status==='RUNNING'&&
    (p.tool!=='batch'||same(oldSteps,newSteps)&&!appended))throw denied();
}
