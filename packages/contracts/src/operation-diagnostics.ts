import {errorCodes} from './errors.js';
import {versionedOperationDigest} from './canonical-operation.js';

const codes = new Set<string>([...errorCodes,
  'ABORTED','ACTIVATION_REQUIRED','ACTIVATION_EFFECT_UNKNOWN','ACTIVATION_IDENTITY_MISMATCH',
  'AUTH_EXPIRED','AUTH_INVALID','AUTH_REVOKED','BINDING_UNBOUND','BOOTSTRAP_CONSUMED','CONFLICT',
  'CONNECTION_CANCELLED','CONNECTION_FAILED','CONNECTOR_REQUIRED','DOCUMENT_UNLOADED','EVIDENCE_CAPACITY','EXPIRED',
  'GATEWAY_DEGRADED','HEARTBEAT_FAILED','HTTP_ERROR','IDEMPOTENCY_CONFLICT','IDENTITY_MIGRATION_REQUIRED',
  'INTERNAL_ERROR','INVALID_RESPONSE','INVALID_TARGET','LEASE_EXPIRED','LEASE_RELEASE_UNCONFIRMED','LOCAL_STOPPED',
  'NATIVE_DRAFT_TIMEOUT','NATIVE_EFFECT_UNSETTLED','NATIVE_READ_TIMEOUT','NETWORK_ERROR','NOT_CONFIGURED',
  'OAUTH_CODE_EXPIRED','OAUTH_CODE_REPLAYED','OPERATION_KEY_EXPIRED','PAIRING_APPROVAL_REQUIRED',
  'PAIRING_REQUIRED','PAIRING_SETUP_UNAVAILABLE','PAUSED','POLL_FAILED','PROVIDER_UNAVAILABLE','RECOVERY_CONSUMED',
  'SCOPE_MESSAGE_FAILED','SCOPE_UNAVAILABLE','SCOPE_UNBOUND','SENDER_DENIED','SESSION_REPLACED','SETUP_REQUIRED',
  'SOURCE_READBACK_UNAVAILABLE','STALE_CURSOR','STALE_TARGET',
  'STORAGE_EFFECT_UNKNOWN','STORAGE_KEY_INVALID','STORAGE_UNAVAILABLE','STORAGE_UNSUPPORTED',
  'STORAGE_RELEASE_UNCONFIRMED','STORAGE_VALUE_INVALID','TARGET_NOT_FOUND','TRANSITION_BLOCKED','UNCLASSIFIED','UPGRADE_REQUIRED',
]);
export function diagnosticReasonCode(value:unknown):string|null {
  return typeof value==='string'&&(codes.has(value)||/^SCOPE_HTTP_[45][0-9]{2}$/.test(value))?value:null;
}

const stages = ['ADMITTED','DISPATCH_EXPOSED','INTENT_PERSISTED','SEGMENT_ISSUED','SEGMENT_INVOKED','EXECUTION_STARTED',
  'EFFECT_PROGRESS','TERMINAL_PERSISTED','TERMINAL_PROJECTED','TERMINAL_DELIVERED','ACK_RECEIVED','ACK_PERSISTED',
  'SESSION_LOST','RECOVERY_DECISION','FAILURE'] as const;
export type OperationTraceStage = typeof stages[number];
export type OperationTraceInput = {
  stage:OperationTraceStage; operationId?:string; requestId?:string; traceId?:string; receiptId?:string;
  sessionGeneration?:number; scopeFingerprint?:string; segmentSequence?:number; started?:number; causeCode?:string;
  retry?:'NEVER'|'READ_ONLY'|'AFTER_RECONCILIATION';
};
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const hash = /^[a-f0-9]{64}$/;
const identifier = (value:unknown,pattern:RegExp) => typeof value==='string'&&pattern.test(value)?value:null;
const scalar = (value:unknown) => Number.isSafeInteger(value)&&Number(value)>=0?Number(value):null;
const encoder = new TextEncoder();
const maxEvents = 100;
const maxBytes = 48 * 1024;

function project(row:Record<string,unknown>) {
  if(!stages.includes(row.stage as OperationTraceStage))return null;
  return {
    at:scalar(row.at), stage:row.stage as OperationTraceStage,
    operationId:identifier(row.operationId,uuid), requestId:identifier(row.requestId,uuid),
    traceId:identifier(row.traceId,uuid),
    receiptId:identifier(row.receiptId,versionedOperationDigest)??identifier(row.receiptId,hash)??identifier(row.receiptId,uuid),
    sessionGeneration:scalar(row.sessionGeneration), scopeFingerprint:identifier(row.scopeFingerprint,hash),
    segmentSequence:scalar(row.segmentSequence),
    durationMs:scalar(row.durationMs), causeCode:diagnosticReasonCode(row.causeCode),
    retry:row.retry==='NEVER'||row.retry==='READ_ONLY'||row.retry==='AFTER_RECONCILIATION'?row.retry:null,
  };
}
type Event = NonNullable<ReturnType<typeof project>>;

/** Diagnostic evidence is optional. Its storage never participates in an
 * operation commit. Only fixed scalar projections leave the component. */
export class OperationTrace {
  private rows: {event:Event; bytes:number}[]=[];
  private bytes=0;
  private dropped=0;
  record(input:OperationTraceInput):void {
    try {
      const event=project({...input,at:Date.now(),
        durationMs:input.started===undefined?null:Math.max(0,Math.round(performance.now()-input.started))});
      if(!event)return;
      const bytes=encoder.encode(JSON.stringify(event)).byteLength+1;
      this.rows.push({event,bytes});this.bytes+=bytes;
      while(this.rows.length>maxEvents||this.bytes>maxBytes){this.bytes-=this.rows.shift()!.bytes;this.dropped++;}
    }catch { /* Optional observation never changes an operation result. */ }
  }
  snapshot() {
    return {schemaVersion:1,observedAt:Date.now(),dropped:this.dropped,events:this.rows.map(({event})=>({...event}))};
  }
}

export function redactOperationTrace(value:unknown) {
  const input=value&&typeof value==='object'?value as Record<string,unknown>:{};
  const events:Event[]=[];
  let bytes=0;
  const raw=input.schemaVersion===1&&Array.isArray(input.events)?input.events.slice(-maxEvents):[];
  for(const entry of raw){
    if(!entry||typeof entry!=='object'||Array.isArray(entry))continue;
    const event=project(entry as Record<string,unknown>);
    if(!event)continue;
    bytes+=encoder.encode(JSON.stringify(event)).byteLength+1;
    if(bytes>maxBytes)break;
    events.push(event);
  }
  return {schemaVersion:1,observedAt:scalar(input.observedAt),dropped:scalar(input.dropped),events,
    missing:input.schemaVersion!==1?'TRACE_UNAVAILABLE':events.length===0?'NO_OBSERVED_EVENTS':null};
}
