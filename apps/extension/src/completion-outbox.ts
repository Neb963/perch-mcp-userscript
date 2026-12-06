import {z} from 'zod/v4';
import {completionLifetimeMs,completionReceiptPath,completionRegistrationSchema} from '../../../packages/contracts/src/operations-v2.js';
import {canonicalOperationJson,versionedOperationDigest} from '../../../packages/contracts/src/canonical-operation.js';
import {terminalStatuses,toolResultSchema} from '../../../packages/contracts/src/envelopes.js';
import {isCanonicalUuid} from '../../../packages/contracts/src/uuid.js';
import {backupSigningProof} from './backup-signing.js';
import {BrowserError,digest,utf8,type KeyValueStore} from './native-types.js';
import {journalKey,operationDigestMatches,terminalJournalByteLimit,validateJournalRead,validateJournalWrite} from './operation-journal-access.js';
import type {VerifiedOperationJournal} from './storage-scope.js';
import type {TransactionFence} from './local-authority.js';
import {gatewayOrigin} from './transport.js';
import {boundedProofBody} from './storage-lease-authority.js';
import {diagnosticReasonCode,OperationTrace,type OperationTraceInput} from '../../../packages/contracts/src/operation-diagnostics.js';

const signingKey='perch:extension:completion-signing-v1';
const reserveBytes=terminalJournalByteLimit+2048;
// The two body reservations already include 2 KiB of overhead. Convert
// part of that padding into a separate metadata reserve before releasing
// either body reserve; unrelated ordinary writes must not take ACK capacity.
const metadataReserveBytes=1024;
const summaryLifetime=7*24*60*60*1000;
const entryKey=/^(perch:binding-v2:[A-Za-z0-9_-]{1,128}:([A-Za-z0-9_-]{1,128}):\d{1,16}:\d{1,16}:[a-f0-9]{64}:epoch:([1-9]\d{0,15})):compat:completion:([a-f0-9-]{36})$/;
const finiteTime=z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const hash=z.string().regex(/^[a-f0-9]{64}$/);
const identifier=z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const ordinaryPhases=['SUCCEEDED','REJECTED','CANCELLED'];
const terminalPhase=z.enum(terminalStatuses);
const acceptanceSchema=z.strictObject({phase:terminalPhase,receiptDigest:z.union([hash,z.string().regex(versionedOperationDigest)]),
  terminalAccepted:z.boolean(),acceptedAt:finiteTime});
const originalSchema=completionRegistrationSchema.omit({credentialDigest:true}).extend({
  workspaceId:identifier,epoch:finiteTime.min(1),tabInstanceId:identifier,
  operationId:z.string().refine(value=>isCanonicalUuid(value)),grantId:identifier,
  pairingInstanceId:z.string().refine(value=>isCanonicalUuid(value,4)),
  origin:z.string().max(512),deadlineMs:finiteTime,tool:z.string().min(1).max(64),legacyIntentDigest:hash,
});
const rowSchema=z.strictObject({version:z.union([z.literal(1),z.literal(2),z.literal(3)]),original:originalSchema,credentialDigest:hash,
  attempts:z.number().int().min(0).max(16),dueAt:finiteTime,
  startedAt:finiteTime.optional(),
  reserve:z.string().max(reserveBytes).optional(),
  terminal:z.record(z.string(),z.unknown()).optional(),
  terminalDigest:hash.optional(),
  acceptance:acceptanceSchema.optional(),
  lateReserve:z.string().length(reserveBytes).optional(),
  metadataReserve:z.string().max(metadataReserveBytes).regex(/^0*$/).optional(),
  recovered:z.literal(true).optional(),
  projected:z.literal(true).optional(),
  late:z.strictObject({terminal:z.record(z.string(),z.unknown()),terminalDigest:hash,acceptance:acceptanceSchema.optional()}).optional(),
});
type Row=z.infer<typeof rowSchema>;
type Terminal=Record<string,unknown>;
type FetchReceipt=(url:string,options:RequestInit)=>Promise<Response>;
type SenderIdentity={tabId:number;documentId:string};
export type HistoricalOperationJournalWitness={
  operationId:string;phase:'UNKNOWN'|'PARTIAL';tool:string;deadlineMs:number;receiptDigest:string;
  browserIntentDigest:string;browserDocumentDigest:string;segmentDigest:string;segmentCount:number;
};

function exactKey(key:string):{scope:string;workspaceId:string;epoch:number;operationId:string}|null {
  const parsed=entryKey.exec(key);
  if(!parsed||!isCanonicalUuid(parsed[4])||!Number.isSafeInteger(Number(parsed[3])))return null;
  return {scope:parsed[1]!,workspaceId:parsed[2]!,epoch:Number(parsed[3]),operationId:parsed[4]};
}
function denied():never {
  throw new BrowserError('SCOPE_DENIED','The original completion evidence is unavailable or does not match.');
}
function authority(original:Row['original']) {
  return {scope:{epoch:original.epoch},operationId:original.operationId,tool:original.tool,
    deadlineMs:original.deadlineMs,phase:'RUNNING' as const,mayProgress:false,terminalDigest:null};
}
function originalJournalKey(key:string):string {
  const identity=exactKey(key);
  if(!identity)return denied();
  return identity.scope+':operation:'+identity.operationId;
}
function rowFrom(key:string,raw:unknown):Row {
  const stored=rowSchema.safeParse(raw),identity=exactKey(key);
  if(!stored.success||!identity||stored.data.original.workspaceId!==identity.workspaceId||
    stored.data.original.epoch!==identity.epoch||stored.data.original.operationId!==identity.operationId||
    gatewayOrigin(stored.data.original.origin)!==stored.data.original.origin||
    stored.data.acceptance===undefined&&stored.data.reserve===undefined||
    stored.data.acceptance!==undefined&&stored.data.reserve!==undefined||
    stored.data.terminalDigest!==undefined&&stored.data.terminal===undefined&&stored.data.acceptance===undefined||
    stored.data.terminal===undefined&&stored.data.acceptance!==undefined&&
      (!stored.data.acceptance.terminalAccepted||!ordinaryPhases.includes(stored.data.acceptance.phase))||
    (stored.data.version===3)!==(stored.data.metadataReserve!==undefined)||
    stored.data.version===1&&(stored.data.lateReserve!==undefined||stored.data.recovered||stored.data.projected||stored.data.late)||
    stored.data.recovered&&(!stored.data.terminal||!stored.data.terminalDigest||stored.data.startedAt===undefined||
      !['UNKNOWN','PARTIAL'].includes(String(stored.data.terminal.status)))||
    stored.data.projected&&(!stored.data.recovered||!stored.data.acceptance)||
    stored.data.late&&(!stored.data.recovered||stored.data.lateReserve!==undefined)||
    stored.data.late?.acceptance&&!stored.data.projected)
    throw new BrowserError('STORAGE_CORRUPT','The retained completion record requires exact recovery.');
  return raw as Row;
}

// Every post-admission metadata mutation must fit within the exact retained
// allocation. JSON padding contains ASCII zeroes, so slicing one character
// releases exactly one UTF-8 byte without touching receipt bytes or digests.
// Legacy rows migrate only when existing body padding pays for the new field.
function fitCompletionMetadata(previous:Row,next:Row,convert=false,release=false):Row {
  const size=(row:Row)=>utf8.encode(JSON.stringify(row)).byteLength;
  const before=size(previous),padding=previous.metadataReserve;
  if(padding!==undefined){
    if(release){
      const {metadataReserve:_,...rest}=next;
      const settled:Row={...rest,version:next.recovered||next.late||next.lateReserve!==undefined?2:1};
      if(size(settled)<=before)return settled;
    }
    const candidate:Row={...next,version:3,metadataReserve:padding};
    const growth=size(candidate)-before;
    if(growth<=0)return candidate;
    if(growth>padding.length)throw new BrowserError('STORAGE_QUOTA','Retained completion metadata reserve is insufficient.');
    return {...candidate,metadataReserve:padding.slice(growth)};
  }
  if(convert){
    const candidate:Row={...next,version:3,metadataReserve:'0'.repeat(metadataReserveBytes)};
    if(size(candidate)<=before)return candidate;
  }
  // An admitted v1/v2 receipt still has its original body padding. The
  // bounded retry counters and clock digits can consume that padding until
  // the primary ACK or late body converts the independent metadata reserve.
  if(previous.reserve!==undefined&&next.reserve!==undefined){
    const growth=size(next)-before;
    if(growth>0&&growth<=next.reserve.length)return {...next,reserve:next.reserve.slice(growth)};
  }
  return next;
}

const same=(a:unknown,b:unknown)=>JSON.stringify(a)===JSON.stringify(b);
const documentDigest=(sender:SenderIdentity)=>digest(JSON.stringify([sender.tabId,sender.documentId]));
const matchesReceipt=(result:unknown,receiptDigest:string)=>versionedOperationDigest.test(receiptDigest)
  ?operationDigestMatches(result,null,receiptDigest):operationDigestMatches(result,receiptDigest);

/** Durable receipt delivery owned by the extension background. No generic
 * storage RPC can address this namespace or use its signing material. */
export class CompletionOutbox {
  private draining?:Promise<number|null>;
  private readonly delivery=new Map<string,Promise<number>>();
  private readonly trace=new OperationTrace();
  constructor(private readonly store:KeyValueStore,
    private readonly send:FetchReceipt=(url,options)=>fetch(url,options),private readonly now=()=>Date.now()){}

  diagnostics(){return this.trace.snapshot();}
  private observe(original:Row['original'],stage:OperationTraceInput['stage'],
      details:Pick<OperationTraceInput,'requestId'|'receiptId'|'started'|'causeCode'>={}):void {
    this.trace.record({stage,operationId:original.operationId,sessionGeneration:original.epoch,
      scopeFingerprint:original.documentDigest,...details});
  }

  private async credential(key:string,original:Row['original'],create=false):Promise<string> {
    if(await this.store.get(signingKey)===undefined&&
      (!create||(await this.store.list()).some(candidate=>exactKey(candidate)!==null)))return denied();
    const seed=await digest(canonicalOperationJson([key,original]));
    const proof=await backupSigningProof(this.store,signingKey,seed,undefined,create);
    if(!proof.signature)return denied();
    return proof.signature.replaceAll('+','-').replaceAll('/','_').replace(/=$/,'');
  }

  async reserve(proof:VerifiedOperationJournal,tabInstanceId:string,origin:string,
    intentDigest:string,legacyIntentDigest:string,fence:TransactionFence) {
    if(proof.phase!=='DISPATCHED'||!proof.mayProgress||proof.deadlineMs<=this.now()||
      !this.store.setIfAbsent||!this.store.compareAndSet)return denied();
    const scope=proof.scope;
    const key=journalKey(proof).replace(/:operation:[^:]+$/,':compat:completion:'+proof.operationId);
    const original=originalSchema.parse({workspaceId:scope.workspaceId,epoch:scope.epoch,tabInstanceId,
      operationId:proof.operationId,grantId:proof.grantId,pairingInstanceId:scope.pairingInstanceId,
      origin:gatewayOrigin(origin),deadlineMs:proof.deadlineMs,tool:proof.tool,
      documentDigest:await documentDigest(scope),intentDigest,legacyIntentDigest});
    const journal=await this.store.get<Terminal>(originalJournalKey(key));
    validateJournalRead(journal,proof);
    if(!journal||journal.digest!==legacyIntentDigest||journal.status!=='RUNNING')return denied();
    fence.check();
    const credentialDigest=await digest(await this.credential(key,original,true));
    const row:Row={version:2,original,credentialDigest,attempts:0,dueAt:original.deadlineMs,
      reserve:'0'.repeat(reserveBytes),lateReserve:'0'.repeat(reserveBytes)};
    const inserted=await this.store.setIfAbsent(key,row,fence);
    if(!inserted){
      const current=rowFrom(key,await this.store.get(key));
      if(!same(current.original,original)||current.credentialDigest!==credentialDigest||current.terminal)return denied();
    }
    if(inserted)this.observe(original,'INTENT_PERSISTED');
    fence.check();
    return {credentialDigest,documentDigest:original.documentDigest,intentDigest};
  }

  async record(journal:string,sender:SenderIdentity,terminal:unknown,requestId?:string):Promise<string> {
    const started=performance.now();
    const {key,row}=await this.exactDocument(journal,sender);
    await this.append(key,row,terminal);
    this.observe(row.original,'TERMINAL_PERSISTED',{requestId,started});
    return key;
  }

  async inspectHistoricalReceipt(key:string):Promise<HistoricalOperationJournalWitness|undefined> {
    const identity=exactKey(key);
    if(!identity)return;
    const stored=await this.store.get(key);
    if(stored===undefined)return;
    const row=rowFrom(key,stored),phase=row.acceptance?.phase,terminal=row.terminal;
    if(!terminal||row.startedAt===undefined||row.recovered||row.late||row.acceptance?.terminalAccepted!==true||
      phase!=='UNKNOWN'&&phase!=='PARTIAL'||terminal.status!==phase)return;
    const receiptDigest=row.acceptance.receiptDigest;
    if(await digest(JSON.stringify(terminal))!==row.terminalDigest||
      terminal.digest!==row.original.legacyIntentDigest||!await matchesReceipt(terminal.result,receiptDigest)||
      await digest(await this.credential(key,row.original))!==row.credentialDigest)return;
    const journalKey=originalJournalKey(key);
    const journal=await this.store.get<Terminal>(journalKey);
    const proof=authority(row.original);
    validateJournalRead(terminal,proof);
    validateJournalRead(journal,proof);
    if(!journal||journal.digest!==row.original.legacyIntentDigest||
      journal.status!=='RUNNING'&&!same(journal,terminal))return;
    const segments=terminal.segments as Array<{kind:string}>;
    if(segments.some(segment=>segment.kind!=='read-view'&&segment.kind!=='capture')||
      terminal.postResponse!==undefined||terminal.batchPublications!==undefined)return;
    const segmentDigest='v2:'+await digest(canonicalOperationJson(segments));
    if(!same(stored,await this.store.get(key))||!same(journal,await this.store.get(journalKey)))return;
    return {operationId:identity.operationId,phase,tool:row.original.tool,deadlineMs:row.original.deadlineMs,receiptDigest,
      browserIntentDigest:row.original.intentDigest,browserDocumentDigest:row.original.documentDigest,
      segmentDigest,segmentCount:segments.length};
  }

  async confirmStart(proof:VerifiedOperationJournal,intentDigest:string,fence:TransactionFence):Promise<void> {
    if(proof.phase!=='RUNNING'||!proof.mayProgress||proof.deadlineMs<=this.now()||!this.store.compareAndSet)return denied();
    const {key,row}=await this.exactDocument(journalKey(proof),proof.scope);
    if(row.original.intentDigest!==intentDigest||row.original.grantId!==proof.grantId||
      row.original.pairingInstanceId!==proof.scope.pairingInstanceId||row.terminal||row.acceptance||row.reserve===undefined)return denied();
    fence.check();
    if(row.startedAt===undefined){
      if(!await this.store.compareAndSet(key,row,fitCompletionMetadata(row,{...row,startedAt:this.now(),reserve:row.reserve.slice(128)}),fence))return denied();
      this.observe(row.original,'EXECUTION_STARTED');
    }
    fence.check();
  }

  private async exactDocument(journal:string,sender:SenderIdentity):Promise<{key:string;row:Row}> {
    const operationId=journal.slice(journal.lastIndexOf(':')+1);
    const key=journal.replace(/:operation:[^:]+$/,':compat:completion:'+operationId);
    if(!exactKey(key)||originalJournalKey(key)!==journal)return denied();
    const raw=await this.store.get(key);
    if(raw===undefined)return denied();
    const row=rowFrom(key,raw);
    if(row.original.documentDigest!==await documentDigest(sender))return denied();
    return {key,row};
  }

  private async append(key:string,row:Row,terminal:unknown,recovered=false):Promise<void> {
    if(!terminal||typeof terminal!=='object'||Array.isArray(terminal))return denied();
    const serialized=JSON.stringify(terminal);
    const bytes=utf8.encode(serialized).byteLength;
    if(bytes>terminalJournalByteLimit)return denied();
    const terminalDigest=await digest(serialized);
    if(row.acceptance||row.terminal){
      if(row.terminal?same(row.terminal,terminal):row.terminalDigest===terminalDigest)return;
      if(!recovered&&row.recovered)return this.appendObservation(key,row,terminal as Terminal,terminalDigest);
      return denied();
    }
    if(!this.store.compareAndSet||row.reserve===undefined)return denied();
    const value=terminal as Terminal;
    const previous=await this.store.get<Terminal>(originalJournalKey(key));
    if(!previous||previous.digest!==row.original.legacyIntentDigest)return denied();
    const receipt=toolResultSchema.safeParse(value.result);
    if(!receipt.success||value.status!==receipt.data.status||value.digest!==row.original.legacyIntentDigest||
      row.startedAt===undefined&&(!['REJECTED','CANCELLED'].includes(receipt.data.status)||receipt.data.effectState!=='NONE'||
        receipt.data.data!==undefined||receipt.data.revision!==undefined||receipt.data.error?.retryable!==false))return denied();
    await validateJournalWrite(previous,value,authority(row.original));
    const reserve=row.reserve.slice(bytes+128);
    const {lateReserve,...retained}=row;
    const pending:Row={...retained,reserve,terminal:value,terminalDigest,dueAt:this.now(),
      ...(recovered&&row.startedAt!==undefined&&lateReserve!==undefined?{recovered:true,lateReserve}:{version:1})};
    if(!await this.store.compareAndSet(key,row,fitCompletionMetadata(row,pending))){
      const current=rowFrom(key,await this.store.get(key));
      if(current.terminal?same(current.terminal,value):current.acceptance&&current.terminalDigest===terminalDigest)return;
      if(!recovered&&current.recovered)return this.appendObservation(key,current,value,terminalDigest);
      return denied();
    }
  }

  private async appendObservation(key:string,row:Row,terminal:Terminal,terminalDigest:string):Promise<void> {
    if(!row.terminal||!this.store.compareAndSet||await digest(JSON.stringify(row.terminal))!==row.terminalDigest)return denied();
    if(row.late){
      if(row.late.terminalDigest!==terminalDigest||!same(row.late.terminal,terminal))return denied();
      return;
    }
    if(row.lateReserve===undefined||row.original.deadlineMs+completionLifetimeMs<=this.now())return denied();
    const submitted=toolResultSchema.safeParse(terminal.result);
    if(!submitted.success||submitted.data.status!==terminal.status)return denied();
    const {result:_,resultExpiresAt:__,...intent}=row.terminal;
    await validateJournalWrite({...intent,status:'RUNNING'},terminal,authority(row.original));
    const {lateReserve:___,...current}=row;
    const late={terminal,terminalDigest};
    if(!await this.store.compareAndSet(key,row,fitCompletionMetadata(row,{...current,late,attempts:0,dueAt:this.now()},true))){
      const observed=rowFrom(key,await this.store.get(key));
      if(observed.late?.terminalDigest!==terminalDigest||!same(observed.late.terminal,terminal))
        throw new BrowserError('SCOPE_UNAVAILABLE','The completion record changed during exact observation retention.');
    }
  }

  drain():Promise<number|null> {
    if(this.draining)return this.draining;
    const pending=this.drainPending().finally(()=>{if(this.draining===pending)this.draining=undefined;});
    this.draining=pending;
    return pending;
  }

  async deliverRecorded(key:string):Promise<number|null> {
    const raw=await this.store.get(key);
    if(raw===undefined)return null;
    const row=rowFrom(key,raw),now=this.now();
    if(!row.terminal||row.dueAt===Number.MAX_SAFE_INTEGER||
      !row.acceptance&&row.original.deadlineMs+completionLifetimeMs<=now)return null;
    const due=row.dueAt<=now?await this.deliverOne(key,row):row.dueAt;
    return due===Infinity?null:due;
  }

  private deliverOne(key:string,row:Row):Promise<number> {
    const inFlight=this.delivery.get(key);
    if(inFlight)return inFlight;
    const pending=(row.projected?this.deliverObservation(key,row):
      row.acceptance?this.project(key,row):this.relay(key,row)).finally(()=>{
      if(this.delivery.get(key)===pending)this.delivery.delete(key);
    });
    this.delivery.set(key,pending);
    return pending;
  }

  private async drainPending():Promise<number|null> {
    let earliest:number|null=null,remaining=8;
    const now=this.now();
    for(const key of (await this.store.list()).filter(candidate=>exactKey(candidate)!==null)){
      let raw:unknown;
      try{raw=await this.store.get(key);}catch{
        earliest=Math.min(earliest??Infinity,now+60_000);
        continue;
      }
      if(raw===undefined)continue;
      let row:Row;
      try{row=rowFrom(key,raw);}catch{continue; /* Keep damaged evidence for explicit owner recovery. */}
      if(row.dueAt===Number.MAX_SAFE_INTEGER||!row.acceptance&&row.original.deadlineMs+completionLifetimeMs<=now)continue;
      let due=row.dueAt;
      if(due<=now&&remaining>0){
        remaining--;
        try{
          if(row.terminal)due=await this.deliverOne(key,row);
          else if(row.acceptance)due=await this.retireSummary(key,row);
          else due=await this.recoverRetained(key,row);
        }catch{due=now+60_000;}
      }
      if(due!==Infinity)earliest=earliest===null?due:Math.min(earliest,due);
    }
    return earliest;
  }

  private async recoverRetained(key:string,row:Row):Promise<number> {
    const previous=await this.store.get<Terminal>(originalJournalKey(key));
    if(!previous||previous.status!=='RUNNING'||previous.digest!==row.original.legacyIntentDigest)return this.holdForOwner(key,row);
    try{validateJournalRead(previous,authority(row.original));}
    catch(error){if(error instanceof BrowserError&&error.code==='STORAGE_CORRUPT')return this.holdForOwner(key,row);throw error;}
    const {operationId}=row.original;
    const neverStarted=row.startedAt===undefined;
    if(neverStarted&&((previous.segments as unknown[]).length||(previous.steps as unknown[]).length))return this.holdForOwner(key,row);
    const post=previous.postResponse as {status:number}|undefined;
    const publications=previous.batchPublications as {committed:unknown[]}[]|undefined;
    const verifiedEffect=!!post||publications?.some(receipt=>receipt.committed.length>0);
    const result={operationId,status:neverStarted?'CANCELLED':verifiedEffect?'PARTIAL':'UNKNOWN',
      effectState:neverStarted?'NONE':verifiedEffect?'PARTIAL':'POSSIBLE',
      ...(post?{data:{postResponse:{status:post.status}}}:{}),
      error:{code:neverStarted?'CANCELLED':verifiedEffect?'PARTIAL_EFFECT':'EFFECT_UNKNOWN',
      message:verifiedEffect?'The original journal retained a verified effect without a complete terminal reply.':
        'The original execution ended without a retained terminal reply.',retryable:false,
      recovery:'Inspect the original local operation evidence before resolving the hold.'}};
    try{
      await this.append(key,row,{...previous,status:result.status,result,resultExpiresAt:this.now()+600_000},true);
      this.observe(row.original,'RECOVERY_DECISION',{causeCode:result.error.code});
      return this.now();
    }catch{return this.defer(key,row);}
  }

  private async relay(key:string,row:Row):Promise<number> {
    if(!row.terminal||!this.store.compareAndSet)return Infinity;
    const {terminal}=row;
    try{
      if(row.terminalDigest!==undefined&&await digest(JSON.stringify(terminal))!==row.terminalDigest)return this.holdForOwner(key,row);
      const acceptance=await this.submit(key,row,terminal);
      const {reserve:_,...pending}=row;
      const accepted=fitCompletionMetadata(row,{...pending,dueAt:this.now(),acceptance},true);
      if(!await this.store.compareAndSet(key,row,accepted))return this.now();
      this.observe(row.original,'ACK_PERSISTED',{receiptId:acceptance.receiptDigest});
      return this.project(key,accepted);
    }catch(error){
      if(error instanceof BrowserError&&error.code==='SCOPE_DENIED')return this.holdForOwner(key,row);
      return this.defer(key,row);
    }
  }

  private async submit(key:string,row:Row,terminal:Terminal):Promise<z.infer<typeof acceptanceSchema>> {
    const {original}=row;
    const started=performance.now();
    let credential:string;
    try{
      credential=await this.credential(key,original);
      if(await digest(credential)!==row.credentialDigest)return denied();
    }catch(error){
      this.observe(original,'FAILURE',{started,causeCode:diagnosticReasonCode(
        error instanceof BrowserError?error.code:undefined)??'STORAGE_UNAVAILABLE'});
      throw error;
    }
    const {workspaceId,epoch,tabInstanceId,operationId,documentDigest,intentDigest}=original;
    const parsedPhase=terminalPhase.safeParse(terminal.status);
    if(!parsedPhase.success)return denied();
    const phase=parsedPhase.data,result=terminal.result;
    const response=await this.send(original.origin+completionReceiptPath,{
      method:'POST',credentials:'omit',cache:'no-store',redirect:'error',signal:AbortSignal.timeout(10_000),
      headers:{Authorization:'Bearer '+credential,'Content-Type':'application/json','X-Perch-Firefox-Control':'1'},
      body:JSON.stringify({workspaceId,epoch,tabInstanceId,operationId,documentDigest,intentDigest,phase,result}),
    }).catch(error=>{
      this.observe(original,'FAILURE',{started,causeCode:'NETWORK_ERROR'});
      throw error;
    });
    const ack=await boundedProofBody(response).catch(()=>null) as {ok?:unknown;phase?:unknown;operationId?:unknown;receiptDigest?:unknown;
      terminalAccepted?:unknown;observationAccepted?:unknown;code?:unknown}|null;
    if(!response.ok){
      this.observe(original,'FAILURE',{started,causeCode:diagnosticReasonCode(ack?.code)??`SCOPE_HTTP_${response.status}`});
      // This fixed route checks the original completion credential and
      // document. Preserve a denied receipt for recovery without resending it.
      // An absent route may be an older compatible package and stays retryable.
      if(response.status===403&&ack?.code==='SCOPE_DENIED')return denied();
      throw new BrowserError('SCOPE_UNAVAILABLE','Completion delivery was unconfirmed.');
    }
    this.observe(original,'TERMINAL_DELIVERED',{started});
    const invalid=()=>{
      this.observe(original,'FAILURE',{started,causeCode:'INVALID_RESPONSE'});
      return new BrowserError('SCOPE_UNAVAILABLE','Completion acknowledgement did not identify the original receipt.');
    };
    // A terminal commit and a late observation are mutually exclusive. Older
    // compatible terminal acknowledgements omit observationAccepted entirely.
    const dispositionAccepted=(ack?.terminalAccepted===true&&
      (ack.observationAccepted===undefined||ack.observationAccepted===false))||
      (ack?.terminalAccepted===false&&ack.observationAccepted===true);
    if(ack?.ok!==true||ack.phase!==phase||ack.operationId!==operationId||typeof ack.receiptDigest!=='string'||
      !dispositionAccepted)throw invalid();
    if(!await matchesReceipt(result,ack.receiptDigest))
      throw invalid();
    this.observe(original,'ACK_RECEIVED',{started,receiptId:ack.receiptDigest});
    return {phase,receiptDigest:ack.receiptDigest,terminalAccepted:ack.terminalAccepted===true,acceptedAt:this.now()};
  }

  private async project(key:string,row:Row):Promise<number> {
    if(!row.terminal||!row.acceptance||!this.store.compareAndSet)return Infinity;
    const journalKey=originalJournalKey(key);
    const {terminal,acceptance}=row;
    const ordinary=acceptance.terminalAccepted&&ordinaryPhases.includes(acceptance.phase);
    const updated=ordinary?{...terminal,gatewayAcceptedAt:Math.max(Number(terminal.createdAt),acceptance.acceptedAt)}:terminal;
    try{
      if(terminal.status!==acceptance.phase||terminal.digest!==row.original.legacyIntentDigest||
        row.terminalDigest!==undefined&&await digest(JSON.stringify(terminal))!==row.terminalDigest||
        !await matchesReceipt(terminal.result,acceptance.receiptDigest))
        throw new BrowserError('STORAGE_CORRUPT','The retained body no longer matches the original acknowledgement.');
      const current=await this.store.get<Terminal>(journalKey);
      if(!current||current.digest!==row.original.legacyIntentDigest){
        this.observe(row.original,'FAILURE',{causeCode:current?'STORAGE_CORRUPT':'STORAGE_UNAVAILABLE',receiptId:acceptance.receiptDigest});
        return await this.holdForOwner(key,row);
      }
      if(!same(current,updated)){
        if(!same(current,terminal))await validateJournalWrite(current,terminal,authority(row.original));
        if(!await this.store.compareAndSet(journalKey,current,updated))return this.now();
      }
      if(row.recovered){
        const dueAt=row.late?this.now():row.lateReserve!==undefined
          ?row.original.deadlineMs+completionLifetimeMs:Number.MAX_SAFE_INTEGER;
        if(!await this.store.compareAndSet(key,row,fitCompletionMetadata(row,{...row,projected:true,attempts:0,dueAt})))return this.now();
        return dueAt===Number.MAX_SAFE_INTEGER?Infinity:dueAt;
      }
      if(ordinary&&this.store.compareAndDelete){
        const {terminal:_,...summary}=row;
        const dueAt=this.now()+summaryLifetime;
        if(!await this.store.compareAndSet(key,row,fitCompletionMetadata(row,{...summary,dueAt})))return this.now();
        return dueAt;
      }else if(!await this.store.compareAndSet(key,row,fitCompletionMetadata(row,{...row,dueAt:Number.MAX_SAFE_INTEGER},false,true)))
        return this.now();
      return Infinity;
    }catch(error){
      if(error instanceof BrowserError&&['STORAGE_CORRUPT','SCOPE_DENIED'].includes(error.code)){
        this.observe(row.original,'FAILURE',{causeCode:error.code,receiptId:acceptance.receiptDigest});
        return this.holdForOwner(key,row);
      }
      return this.defer(key,row);
    }
  }

  private async deliverObservation(key:string,row:Row):Promise<number> {
    if(!this.store.compareAndSet)return Infinity;
    const {late,original}=row;
    const expiresAt=original.deadlineMs+completionLifetimeMs;
    if(this.now()>=expiresAt){
      if(late)return this.holdForOwner(key,row);
      const {lateReserve:_,projected:__,recovered:___,...retained}=row;
      return this.holdForOwner(key,row,{...retained,version:1});
    }
    if(!late||late.acceptance)return late?Infinity:expiresAt;
    try{
      if(await digest(JSON.stringify(late.terminal))!==late.terminalDigest)return this.holdForOwner(key,row);
      const acceptance=await this.submit(key,row,late.terminal);
      const due=await this.holdForOwner(key,row,{...row,late:{...late,acceptance}});
      if(due===Infinity)this.observe(original,'ACK_PERSISTED',{receiptId:acceptance.receiptDigest});
      return due;
    }catch(error){
      if(error instanceof BrowserError&&error.code==='SCOPE_DENIED')return this.holdForOwner(key,row);
      return this.defer(key,row);
    }
  }

  private async retireSummary(key:string,row:Row):Promise<number> {
    if(!this.store.compareAndDelete||!this.store.compareAndSet)return Infinity;
    if(!row.terminalDigest)return this.holdForOwner(key,row);
    // The digest remains available as long as the original journal invokes
    // its retention or protection policy.
    if(await this.store.get(originalJournalKey(key))!==undefined){
      const dueAt=this.now()+summaryLifetime;
      return await this.store.compareAndSet(key,row,fitCompletionMetadata(row,{...row,dueAt}))?dueAt:this.now();
    }
    return await this.store.compareAndDelete(key,row)?Infinity:this.now();
  }

  private async holdForOwner(key:string,row:Row,retained:Row=row):Promise<number> {
    // Keep the entire receipt and its provenance. A permanently ambiguous
    // due row cannot take a delivery slot from independent receipts at every wake.
    // Only an explicit settled observation or expired late window may
    // release its metadata allocation. A held damaged receipt remains exact
    // recovery evidence; its unused padding cannot be reassigned to writes.
    const release=retained!==row&&(retained.late?.acceptance!==undefined||
      !retained.recovered&&retained.acceptance!==undefined);
    return await this.store.compareAndSet?.(key,row,fitCompletionMetadata(row,
      {...retained,dueAt:Number.MAX_SAFE_INTEGER},false,release))?Infinity:this.now();
  }

  private async defer(key:string,row:Row):Promise<number> {
    const attempts=Math.min(row.attempts+1,16);
    const dueAt=this.now()+Math.min(60_000,1000*2**Math.min(6,attempts-1));
    return await this.store.compareAndSet?.(key,row,fitCompletionMetadata(row,{...row,attempts,dueAt}))?dueAt:this.now();
  }
}
