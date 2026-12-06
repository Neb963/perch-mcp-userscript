import {ApiError} from './common.js';
import {operationReceiptDigest,versionedReceiptDigest} from './operation-store.js';
import {MAX_LIVE_WORKSPACE_OPERATIONS,MAX_PENDING_WORKSPACE_TERMINALS,MAX_WORKSPACE_HOLDS} from './operation-limits.js';
import {serializedBytes} from './serialized-bytes.js';
import type {SqlRecords} from './sql.js';

const maxWorkspaceReservations=MAX_LIVE_WORKSPACE_OPERATIONS+MAX_PENDING_WORKSPACE_TERMINALS+MAX_WORKSPACE_HOLDS;
export const lateEvidenceBodyBytes=512*1024;
const maxObservations=8;
type SenderKind='LEASE'|'COMPLETION'|'LEGACY';
type Metadata=Record<string,string|number|null>&{
  digest:string;scopeDigest:string;source:SenderKind;phase:string;effectState:string|null;recordedAt:number|null;
};
type Entry=Metadata&{ordinal:number};
type AppendResult={status:'ACCEPTED';digest:string}|{status:'CAPACITY'|'UNRESERVED'|'CLOSED'};
type RetainedObservation={observation:Metadata;result:unknown};

function observationOutcome(result:unknown):{phase:string;effectState:string|null} {
  const row=result as {status?:unknown;effectState?:unknown}|null;
  return {
    phase:typeof row?.status==='string'&&['SUCCEEDED','REJECTED','PARTIAL','UNKNOWN','CANCELLED'].includes(row.status)
      ?row.status:'UNKNOWN',
    effectState:typeof row?.effectState==='string'&&['NONE','VERIFIED','PARTIAL','POSSIBLE'].includes(row.effectState)
      ?row.effectState:null,
  };
}

function corruptEvidence():ApiError {
  return new ApiError('STORAGE_CORRUPT','The retained late observation could not be verified.',503,
    'Preserve the original receipt and retained evidence for authorized recovery. Do not replay the effect.');
}

export function evidenceDigest(value:unknown):string {
  try{return versionedReceiptDigest(value);}
  catch(error){
    if(!(error instanceof TypeError))throw error;
    return operationReceiptDigest(value);
  }
}

/** Protected bodies and the first rejected digest have dedicated capacity in
 * the original Workspace. Earlier binaries cannot update this collection. */
export class OperationEvidence {
  constructor(private readonly db:SqlRecords){}

  private ensure():void {
    if(this.db.query("SELECT 1 FROM sqlite_master WHERE name='operation_evidence_usage_v1'").length)return;
    this.db.query(`CREATE TABLE operation_evidence_usage_v1 (
      id INTEGER PRIMARY KEY CHECK(id=1), reservations INTEGER NOT NULL CHECK(reservations>=0))`);
    this.db.query('INSERT INTO operation_evidence_usage_v1 VALUES (1,0)');
    this.db.query(`CREATE TABLE operation_evidence_scope_v1 (
      operationId TEXT PRIMARY KEY, bodyBytes INTEGER NOT NULL DEFAULT 0 CHECK(bodyBytes>=0),
      observations INTEGER NOT NULL DEFAULT 0 CHECK(observations>=0),
      blocked INTEGER NOT NULL DEFAULT 0 CHECK(blocked IN (0,1))) WITHOUT ROWID`);
    this.db.query('CREATE INDEX operation_evidence_blocked_v1 ON operation_evidence_scope_v1(blocked) WHERE blocked=1');
    this.db.query(`CREATE TRIGGER operation_evidence_reserve_v1 AFTER INSERT ON operation_evidence_scope_v1
      BEGIN UPDATE operation_evidence_usage_v1 SET reservations=reservations+1 WHERE id=1; END`);
    this.db.query(`CREATE TRIGGER operation_evidence_release_v1 AFTER DELETE ON operation_evidence_scope_v1
      BEGIN UPDATE operation_evidence_usage_v1 SET reservations=reservations-1 WHERE id=1; END`);
    this.db.query(`CREATE TABLE operation_evidence_entry_v1 (
      operationId TEXT NOT NULL, digest TEXT NOT NULL, ordinal INTEGER NOT NULL,
      scopeDigest TEXT NOT NULL, source TEXT NOT NULL, phase TEXT NOT NULL,
      effectState TEXT, recordedAt INTEGER, body TEXT,
      PRIMARY KEY(operationId,digest), UNIQUE(operationId,ordinal)) WITHOUT ROWID`);
  }

  reserve(operationId:string,newEffect=false):boolean {
    if(!this.db.inTransaction)throw new Error('OPERATION_EVIDENCE_TRANSACTION_REQUIRED');
    this.ensure();
    if(newEffect&&this.db.query('SELECT 1 FROM operation_evidence_scope_v1 WHERE blocked=1 LIMIT 1').length)return false;
    const added=this.db.query<{operationId:string}>(`INSERT INTO operation_evidence_scope_v1(operationId)
      SELECT ? FROM operation_evidence_usage_v1 WHERE id=1 AND reservations<?
      ON CONFLICT(operationId) DO NOTHING RETURNING operationId`,operationId,maxWorkspaceReservations);
    return added.length===1||this.db.query('SELECT 1 FROM operation_evidence_scope_v1 WHERE operationId=?',operationId).length===1;
  }

  releaseUnused(operationId:string):void {
    this.db.query(`DELETE FROM operation_evidence_scope_v1 WHERE operationId=? AND observations=0
      AND NOT EXISTS(SELECT 1 FROM operation_evidence_entry_v1 WHERE operationId=?)`,operationId,operationId);
  }

  retire(operationId:string):void {
    this.db.query('DELETE FROM operation_evidence_entry_v1 WHERE operationId=?',operationId);
    this.db.query('DELETE FROM operation_evidence_scope_v1 WHERE operationId=?',operationId);
  }

  resolve(operationId:string):void {
    this.db.query('UPDATE operation_evidence_scope_v1 SET blocked=0 WHERE operationId=? AND blocked=1',operationId);
  }

  /** Preserve a predecessor's original body and its independent recovery copy.
   * Its write time was never stored, so imported metadata keeps it unknown. */
  retainLegacy(operationId:string,scopeDigest:string,legacy:unknown,materialize=false):string|undefined {
    if(!this.reserve(operationId))return undefined;
    const digest=evidenceDigest(legacy);
    const stored=this.db.query<{ordinal:number;body:string|null;source:SenderKind;scopeDigest:string}>(`SELECT ordinal,body,source,scopeDigest
      FROM operation_evidence_entry_v1 WHERE operationId=? AND digest=?`,operationId,digest)[0];
    if(stored&&stored.scopeDigest!==scopeDigest)throw new Error('OPERATION_EVIDENCE_SCOPE_UNVERIFIED');
    if(stored?.ordinal===0)return undefined;
    // Only a predecessor reference legitimately has no independent body.
    // Backfill must not overwrite missing/corrupt modern evidence.
    if(stored?.body===null&&stored.source!=='LEGACY')throw corruptEvidence();
    if(!stored||(materialize&&stored.body===null)){
      const {observations,bodyBytes}=this.db.query<{observations:number;bodyBytes:number}>(
        'SELECT observations,bodyBytes FROM operation_evidence_scope_v1 WHERE operationId=?',operationId)[0]!;
      const body=materialize?JSON.stringify(legacy):null;
      const bytes=body===null?0:serializedBytes(body);
      if(bodyBytes+bytes>lateEvidenceBodyBytes||(!stored&&observations>maxObservations))return undefined;
      if(stored)this.db.query(`UPDATE operation_evidence_entry_v1 SET body=?
        WHERE operationId=? AND digest=? AND body IS NULL`,body,operationId,digest);
      else if(!this.insert(operationId,digest,observations+1,scopeDigest,'LEGACY',legacy,null,body))
        throw new Error('SQLITE_OPERATION_CONFLICT');
      this.db.query(`UPDATE operation_evidence_scope_v1 SET bodyBytes=bodyBytes+?,observations=observations+?
        WHERE operationId=?`,bytes,stored?0:1,operationId);
    }
    const entry=this.readEntry(operationId,digest,legacy);
    if(!entry||entry.observation.scopeDigest!==scopeDigest||JSON.stringify(entry.result)!==JSON.stringify(legacy))
      throw new Error('SQLITE_RECORD_CORRUPT');
    return digest;
  }

  append(operationId:string,scopeDigest:string,source:Exclude<SenderKind,'LEGACY'>,
      result:unknown,now:number,legacy?:unknown,closed=false):AppendResult {
    if(!this.db.inTransaction)throw new Error('OPERATION_EVIDENCE_TRANSACTION_REQUIRED');
    if(legacy===undefined?!this.reserve(operationId):!this.retainLegacy(operationId,scopeDigest,legacy))
      return {status:'UNRESERVED'};
    const write=this.db.query<{bodyBytes:number;observations:number}>(`SELECT bodyBytes,observations
      FROM operation_evidence_scope_v1 WHERE operationId=?`,operationId)[0];
    if(!write)throw new Error('SQLITE_RECORD_CORRUPT');
    const digest=evidenceDigest(result);
    const prior=this.db.query<{ordinal:number;scopeDigest:string}>(`SELECT ordinal,scopeDigest
      FROM operation_evidence_entry_v1 WHERE operationId=? AND digest=?`,operationId,digest)[0];
    if(prior&&prior.scopeDigest!==scopeDigest)throw new Error('OPERATION_EVIDENCE_SCOPE_UNVERIFIED');
    if(prior&&prior.ordinal>0){
      // A digest index hit is not proof that the original body is retained.
      // Verify the exact entry before returning an acknowledgement, including
      // when the original Operation is resolved or the allocation is full.
      const retained=this.readEntry(operationId,digest,legacy);
      if(!retained||retained.observation.scopeDigest!==scopeDigest)throw corruptEvidence();
      return {status:'ACCEPTED',digest};
    }
    if(closed)return {status:'CLOSED'};
    const body=JSON.stringify(result);
    const bytes=serializedBytes(body);
    // Ordinal zero is a permanent marker. Its digest never shares the slot
    // for an accepted observation, even if a later request repeats it.
    if(prior||write.observations>=maxObservations||write.bodyBytes+bytes>lateEvidenceBodyBytes){
      this.insert(operationId,digest,0,scopeDigest,source,result,now,null);
      this.db.query('UPDATE operation_evidence_scope_v1 SET blocked=1 WHERE operationId=? AND blocked=0',operationId);
      return {status:'CAPACITY'};
    }
    if(!this.insert(operationId,digest,write.observations+1,scopeDigest,source,result,now,body))
      throw new Error('SQLITE_OPERATION_CONFLICT');
    this.db.query('UPDATE operation_evidence_scope_v1 SET bodyBytes=bodyBytes+?,observations=observations+1 WHERE operationId=?',bytes,operationId);
    return {status:'ACCEPTED',digest};
  }

  private insert(operationId:string,digest:string,ordinal:number,scopeDigest:string,source:SenderKind,
      result:unknown,recordedAt:number|null,body:string|null):boolean {
    const {phase,effectState}=observationOutcome(result);
    return this.db.query<{ordinal:number}>(`INSERT INTO operation_evidence_entry_v1
      VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING RETURNING ordinal`,
      operationId,digest,ordinal,scopeDigest,source,phase,effectState,recordedAt,body).length===1;
  }

  read(operationId:string):{observations:Metadata[];rejected?:Metadata} {
    const rows=this.db.query<Entry>(`SELECT digest,ordinal,scopeDigest,source,phase,effectState,recordedAt
      FROM operation_evidence_entry_v1 WHERE operationId=? ORDER BY ordinal LIMIT ?`,operationId,maxObservations+3);
    if(rows.length>maxObservations+2)throw new Error('SQLITE_RECORD_CORRUPT');
    const observations:Metadata[]=[];
    let rejected:Metadata|undefined;
    for(const {ordinal,...metadata} of rows){
      if(!ordinal)rejected=metadata;
      else observations.push(metadata);
    }
    return {observations,...(rejected?{rejected}:{})};
  }

  readEntry(operationId:string,digest:string,legacy?:unknown):RetainedObservation|undefined {
    const row=this.db.query<Metadata&{body:string|null}>(`SELECT digest,scopeDigest,source,phase,effectState,recordedAt,body
      FROM operation_evidence_entry_v1 WHERE operationId=? AND digest=? AND ordinal>0`,operationId,digest)[0];
    if(!row)return undefined;
    const {body,...observation}=row;
    if(!['LEGACY','LEASE','COMPLETION'].includes(observation.source)||
      body===null&&observation.source!=='LEGACY')throw corruptEvidence();
    let result:unknown;
    try{
      result=body===null?legacy:JSON.parse(body);
      if(result===undefined||evidenceDigest(result)!==digest)throw corruptEvidence();
    }catch{throw corruptEvidence();}
    const {phase,effectState}=observationOutcome(result);
    if(observation.phase!==phase||observation.effectState!==effectState)throw corruptEvidence();
    return {observation,result};
  }

  /** Older completion acknowledgements used the v1 digest for v2 entries. */
  readAcknowledgedEntry(operationId:string,receiptDigest:string,scopeDigest:string,legacy?:unknown) {
    const exact=this.readEntry(operationId,receiptDigest,legacy);
    if(exact){
      if(exact.observation.scopeDigest!==scopeDigest)throw new Error('OPERATION_EVIDENCE_SCOPE_UNVERIFIED');
      return exact;
    }
    if(!/^[a-f0-9]{64}$/.test(receiptDigest))return undefined;
    let matched:RetainedObservation|undefined;
    // At most eight accepted bodies under their protected byte allocation,
    // plus a retained predecessor fallback. Never return an ambiguous alias.
    for(const observation of this.read(operationId).observations){
      if(observation.scopeDigest!==scopeDigest)throw new Error('OPERATION_EVIDENCE_SCOPE_UNVERIFIED');
      const entry=this.readEntry(operationId,observation.digest,legacy);
      if(!entry)throw new Error('SQLITE_RECORD_CORRUPT');
      if(operationReceiptDigest(entry.result)!==receiptDigest)continue;
      if(matched)throw new ApiError('CONFLICT','Use the exact observation digest from Operation status.',409);
      matched=entry;
    }
    return matched;
  }
}

export function operationEvidenceCapacity():ApiError {
  return new ApiError('EVIDENCE_CAPACITY','Capacity for the original Operation evidence is exhausted.',429,
    'Retain the unacknowledged receipt for authorized recovery. Reconcile retained Operations before starting another effect.');
}
