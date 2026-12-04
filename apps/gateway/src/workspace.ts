import { withSqlUsage } from "./sql-meter.js";
import { createHash, timingSafeEqual } from 'node:crypto';
import { Buffer } from 'node:buffer';
import {isCanonicalUuid} from '../../../packages/contracts/src/uuid.js';
import { DeliveryWaiters } from "./delivery-wait.js";
import { ImageTransferHandler, isImageTransferTool } from "./image-transfer.js";
import {hasBatchImageResults} from './image-result-shape.js';
import { HistoricalMusicArchive } from "./media-catalog.js";
import type { DurableObjectState, WebSocket as DurableSocket } from "@cloudflare/workers-types";
import {
  ApiError,
  bearer,
  canonical,
  dailySqlQuotaRetry,
  digest,
  errorResponse,
  id,
  json,
  omitDevelopmentResult,
  parseBody,
  operationTimeoutMs,
  randomSecret,
  registry,
  rpc,
  str,
  type Env,
} from "./common.js";
import { SqlRecords } from "./sql.js";
import { OperationStore, operationReceiptDigest, versionedReceiptDigest } from "./operation-store.js";
import {OperationEvidence,operationEvidenceCapacity} from './operation-evidence.js';
import { MAX_ACTIVE_WORKSPACE_OPERATIONS, MAX_QUEUED_WORKSPACE_OPERATIONS, MAX_PENDING_WORKSPACE_TERMINALS,
  TERMINAL_NOTICE_VERSION_HEADER } from './operation-limits.js';
import { terminalAcceptanceMatches, terminalDeliveryDigest, terminalDeliverySequence,
  type TerminalDeliveryAcceptance } from './terminal-delivery.js';
import { captureElapsedDeadline, digestVersion } from '../../../packages/contracts/src/canonical-operation.js';
import { deriveEffectPlan, dispatchIdentityPayload, effectPlanBoundary, effectPlanSteps, effectRiskForPlan,
  filePublicationTool, publicationMatchesPlan, resultPublicationMatchesPlan, type DispatchIntent, type EffectPlan } from '../../../packages/contracts/src/effect-plan.js';
import {blocksNewMutation,type EffectRisk} from '../../../packages/contracts/src/effect-policy.js';
import { OperationTrace, type OperationTraceStage } from '../../../packages/contracts/src/operation-diagnostics.js';
import { ACTIVE_ARGUMENT_BYTES, RETAINED_RESULT_BYTES, serializedBytes } from "./serialized-bytes.js";
import {writerKind,canSupersedeLiveBrowserLease,
  type BrowserWriterKind} from "./writer-exclusion.js";
import { MaintenanceIndex } from "./maintenance-index.js";
import { WorkspaceAlarmGeneration } from "./workspace-alarm-generation.js";
import { PushNotifications } from "./push-notifications.js";
import { reserveAdmission, admissionBudgetPolicy, admissionBudgetSnapshot, type BudgetVector, type RetainedCleanupSummary } from "./admission-budget.js";
import { ToolError,toolResultSchema } from "../../../packages/contracts/src/index.js";
import { capturePermitPayload, captureProofSchema, completionLifetimeMs, completionReceiptPath, completionReceiptRequestSchema,
  completionRegistrationSchema, filePublicationPayload, operationKeySchema, segmentActionSchema, segmentRequestSchema, segmentWindowSchema,
  stagedPublicationPayload, stagedPublicationSealSchema, type PreviewIntent } from '../../../packages/contracts/src/operations-v2.js';
import { keyScope,OperationKeys,type RetiredReceipt } from './operation-keys.js';
import { encodeTarget, parseTarget } from '../../../packages/contracts/src/target.js';
import type { AuthProps, HistoricalHoldDispatchCheck, HistoricalHoldDispatchReview, WorkspaceRecord } from "./registry.js";
import {operationResultMs,operationRetentionStart,operationSummaryMs} from './operation-retention.js';
interface TransitionFence { id: string; bindingRevision: number; epoch: number; serial: number; aborted?: true }
const operatorRestoreTool = 'operator_source_restore';
const operatorRestoreKey = 'operator-restore/v1';
const legacyEvidenceMigrationKey='late-evidence-migration/v1';
const terminalReconciliationKey='terminal-reconciliation/v1';
type TerminalReconciliationReason='TERMINAL_RECONCILIATION_REQUIRED'|'TERMINAL_SEQUENCE_SETTLED';
type TerminalReconciliationRecord={workspaceId:string;operationId:string;phase:string;observedAt:number;
  reason:TerminalReconciliationReason;receiptDigest?:string};
type TerminalReconciliation={records:TerminalReconciliationRecord[];drainOnly:boolean};
type LegacyEvidenceProgress={
  version:1;
  stage:'BACKFILL'|'READY';
  cursor:string;
  examinedRows:number;
  examinedBytes:number;
  verifiedObservations:number;
  verifiedObservationBytes:number;
};
interface Lease {
  contractVersion?: 2;
  assignmentGeneration?: number;
  bindingGeneration?: number;
  workspaceId: string;
  epoch: number;
  bindingRevision: number;
  tabInstanceId: string;
  secretHash: string;
  claimedAt?: number;
  expiresAt: number;
  credentialEpoch: number;
  permissions: string[];
  clientKind?: "firefox-xpi";
  segmentActionVersion?: 2;
  captureFlightVersion?:1;
  previewIntentVersion?:1;
  filePublicationVersion?:1;
  resultPublicationVersion?:1;
  rootPublicationFenceVersion?:1;
  terminalAckVersion?:1;
  completionReceiptVersion?:1;
}
interface Operation {
  operationId: string;
  target?: string;
  operationKey?: string;
  policyRevision?: number;
  permissionRevision?: number;
  cancelRequested?: true;
  transferRecoveryOnly?: true;
  sequence: number;
  argsDigest: string;
  argsCanonicalDigest?: string;
  effectPlan?: EffectPlan;
  effectPlanDigest?: string;
  effectRisk?:EffectRisk;
  dispatchExposure?:'UNEXPOSED'|'POSSIBLY_EXPOSED';
  dispatchBlockedReason?: 'UNRESOLVED_EFFECT'|'WRITER_BUSY';
  dispatchBackoffUntil?: number;
  segmentActionVersion?: 2;
  captureFlightVersion?:1;
  previewIntentVersion?:1;
  filePublicationVersion?:1;
  resultPublicationVersion?:1;
  workspaceId: string;
  epoch: number;
  bindingRevision: number;
  tabInstanceId: string;
  deadlineMs: number;
  tool: string;
  args?: Record<string, unknown>;
  permissions: string[];
  requiredPermissions: string[];
  mutating: boolean;
  props: AuthProps;
  agentId: string;
  traceId: string;
  phase: string;
  result?: unknown;
  createdAt: number;
  terminalAt?: number;
  terminalNotified?: boolean;
  terminalNoticeVersion?: 1;
  terminalDeliverySequence?: number;
  terminalDeliveryAccepted?: TerminalDeliveryAcceptance;
  terminalErrorCode?: string;
  terminalEffectState?: 'NONE' | 'KNOWN';
  resolution?: unknown;
  lateObservation?: unknown;
  evidenceReserved?:true;
  lateEvidenceTracked?:true;
  terminalCanonicalDigest?: string;
  terminalCanonicalizationFailed?: true;
  resultUnavailableReason?: 'RETENTION_CAPACITY'|'ADAPTER_LIMIT'|'EXPIRED'|'EXECUTION_TIMEOUT';
  terminalResultDigest?: string;
  completion?:{credentialDigest:string;documentDigest:string;intentDigest:string;expiresAt:number};
  dispatchAttempt?: {id:string;reconcileAt:number;intent?:DispatchIntent};
  budgetReservation?: BudgetVector;
}
interface WorkspaceRequest {
  settled:boolean;
  operationEffect?:true;
  operation?:Operation;
  requestId:ReturnType<typeof crypto.randomUUID>;
  started:number;
}
function definitelyUnexposed(op:Operation):boolean {
  return op.phase==='ADMITTED'&&
    (op.dispatchExposure===undefined?op.dispatchAttempt===undefined:op.dispatchExposure==='UNEXPOSED');
}
function exposedReadTimeout(op:Operation):boolean {
  return !op.mutating&&op.effectRisk==='READ_ONLY'&&op.dispatchExposure==='POSSIBLY_EXPOSED'&&
    op.resultUnavailableReason==='EXECUTION_TIMEOUT';
}
export class Workspace {
  private readonly operationTrace=new OperationTrace();
  private db: SqlRecords;
  private operations: OperationStore<Operation>;
  private readonly operationEvidence:OperationEvidence;
  private journal: OperationStore<Operation>;
  private maintenance: MaintenanceIndex;
  private music: HistoricalMusicArchive;
  private push: PushNotifications;
  private mediaPreparing=false;
  private images: ImageTransferHandler<Operation>;
  private terminalDrain?: Promise<void>;
  private terminalReconciliation?: TerminalReconciliation;
  private alarmReconciliation:Promise<void>=Promise.resolve();
  private readonly alarmGeneration:WorkspaceAlarmGeneration;
  private scheduledAlarm?:{at:number;generation:number;mediaPending:boolean};
  private readonly keysV2: OperationKeys;
  private hasRetainedOperationKeys:boolean;
  private readonly deliveryWaiters=new DeliveryWaiters();
  private readonly activeDeadlines=new Map<string,()=>boolean>();
  private operationExpired(op:Operation):boolean {
    if(op.deadlineMs<=Date.now()){
      this.activeDeadlines.set(op.operationId,()=>true);
      return true;
    }
    let expired=this.activeDeadlines.get(op.operationId);
    if(!expired){
      expired=captureElapsedDeadline(op.deadlineMs);
      this.activeDeadlines.set(op.operationId,expired);
    }
    return expired();
  }
  private traceOperation(op:Operation,stage:OperationTraceStage,causeCode?:string,
      request?:Pick<WorkspaceRequest,'requestId'|'started'>,segmentSequence?:number):void {
    try {
      this.operationTrace.record({stage,causeCode,operationId:op.operationId,traceId:op.traceId,
        requestId:request?.requestId,started:request?.started,
        receiptId:op.terminalCanonicalDigest??op.terminalResultDigest,sessionGeneration:op.epoch,segmentSequence,
        ...(stage==='TERMINAL_PROJECTED'?{retry:'READ_ONLY' as const}:{}),
        scopeFingerprint:operationReceiptDigest([op.target??op.workspaceId,op.epoch,op.bindingRevision])});
    } catch { /* Optional trace work cannot affect committed state. */ }
  }
  private putOperation(key:string,op:Operation):void {
    if(op.evidenceReserved&&op.terminalAt&&!['UNKNOWN','PARTIAL'].includes(op.phase)&&!op.lateEvidenceTracked){
      this.db.transaction(()=>{
        this.operationEvidence.releaseUnused(op.operationId);
        delete op.evidenceReserved;
        this.operations.put(key,op);
      });
    }else this.operations.put(key,op);
    // Admission and Operator restore bound the live rows. Track the original
    // deadline until their authoritative terminal transition commits.
    if(op.terminalAt!==undefined||!this.activeDeadlines.has(op.operationId))
      this.db.afterCommit(()=>{
        if(op.terminalAt!==undefined)this.activeDeadlines.delete(op.operationId);
        else this.operationExpired(op);
      });
    if((op.terminalAt!==undefined||op.cancelRequested)&&this.deliveryWaiters.has(op.operationId))
      this.db.afterCommit(()=>this.deliveryWaiters.notify(op.operationId));
  }
  private reserveTerminalDelivery():{terminalDeliverySequence?:number}{
    if(this.env.TERMINAL_DELIVERY_V2_ENABLED!=='true')return {};
    const sequence=terminalDeliverySequence(this.db.get<number>('terminal-delivery-sequence/v1',0)+1);
    this.db.put('terminal-delivery-sequence/v1',sequence);
    return {terminalDeliverySequence:sequence};
  }
  constructor(
    private state: DurableObjectState,
    private env: Env,
  ) {
    this.db = new SqlRecords(state.storage);
    const schema = this.db.get<number>("schema");
    const nativeMarker = schema===2 && this.db.query("SELECT name FROM sqlite_master WHERE type='table' AND name='operation_migration_v2'").length &&
      this.db.query<{stage:string}>("SELECT stage FROM operation_migration_v2 WHERE id=1")[0]?.stage==='NATIVE';
    if (schema !== undefined && schema !== 1 && schema !== 3 && !nativeMarker)
      throw new ApiError(
        "INCOMPATIBLE_VERSION",
        "Workspace schema is newer than this Worker.",
        409,
      );
    if (schema === undefined) this.db.put("schema", 1);
    this.operations = new OperationStore<Operation>(this.db, env.CANONICAL_STORAGE_MODE ?? "legacy");
    this.journal = this.operations;
    // Key retention is an independent scheduling source, even on a cold
    // Workspace that no longer admits scoped operations.
    this.keysV2=new OperationKeys(this.db);
    this.operationEvidence=new OperationEvidence(this.db);
    this.hasRetainedOperationKeys=this.keysV2.nextDue()!==undefined;
    this.push=new PushNotifications(this.db,this.state,{
      enabled:env.PUSH_NOTIFICATIONS_ENABLED==="true",getLease:()=>this.db.get<Lease|undefined>("lease"),
      allowedOrigins:["https://perchance.org",...(env.ALLOWED_ORIGINS??"").split(",").map(s=>s.trim()).filter(Boolean),...(env.ISSUER_URL?[env.ISSUER_URL]:[])],
    });
    if(this.db.query("SELECT name FROM sqlite_master WHERE type='table' AND name='media_prepare_v1'").length)
      this.mediaPreparing=this.db.query(`SELECT 1 AS pending WHERE EXISTS(SELECT 1 FROM media_prepare_v1 WHERE complete=0 LIMIT 1)
        OR EXISTS(SELECT 1 FROM media_dirty_v1 LIMIT 1)`).length>0;
    this.maintenance = new MaintenanceIndex(this.db,undefined,()=>this.operations.native);
    this.images = new ImageTransferHandler(this.db, {
      getLease: () => this.db.get<Lease>("lease"),
      getOperation: (operationId) =>
        this.operations.get("operation/" + operationId),
      binaryPayloadsEnabled:()=>this.env.BINARY_PAYLOADS_ENABLED==="true"&&this.operations.native,
      onStoragePreparationPending:()=>this.requestMediaPreparation(),
      authorize: async (op) => {
        const fresh = await rpc<{ workspace: WorkspaceRecord }>(
          registry(this.env),
          "/internal/authorize",
          {
            props: op.props,
            agentId: op.agentId,
            ...(op.target ? { target: op.target } : {}),
            permissions: op.requiredPermissions,
            mutating: false,
          },
        );
        if (
          fresh.workspace.epoch !== op.epoch ||
          fresh.workspace.bindingRevision !== op.bindingRevision
        )
          throw new ApiError(
            "STALE_EPOCH",
            "Image operation binding changed.",
            409,
          );
      },
    });
    this.music = new HistoricalMusicArchive(this.db);
    this.alarmGeneration = new WorkspaceAlarmGeneration(this.db);
  }
  async fetch(request: Request): Promise<Response> {
    return withSqlUsage(this.env.SQL_TELEMETRY_ENABLED==="true","workspace",new URL(request.url).pathname,()=>this.fetchMetered(request),this.env.SQL_TELEMETRY_DETAIL_ENABLED==="true");
  }
  private async fetchMetered(request: Request): Promise<Response> {
    let response: Response;
    const path = new URL(request.url).pathname;
    const maintenance: WorkspaceRequest = {settled:false,requestId:crypto.randomUUID(),started:performance.now()};
    try {
      response = await this.route(request, maintenance);
    } catch (error) {
      response = errorResponse(error,maintenance.requestId);
      if(maintenance.operation){
        const cause=error instanceof ApiError||error instanceof ToolError?error.code:
          dailySqlQuotaRetry(error)!==undefined?'GATEWAY_DEGRADED':'INTERNAL_ERROR';
        this.traceOperation(maintenance.operation,'FAILURE',cause,maintenance);
      }
      if((path==='/internal/admit'||path==='/internal/cancel')&&!maintenance.operationEffect&&error instanceof ApiError)
        response.headers.set('X-Perch-Operation-Outcome','PRE_EFFECT_REJECTED');
    }
    // Invalid public requests must not amplify maintenance work. An alarm or
    // next authorized request drains any pending canonical terminal state.
    if(path==='/internal/operation-diagnostics'||path==='/internal/terminal-reconciliation')return response;
    if (response.ok && this.operations.migrating && path !== "/internal/sql-usage" && path !== "/internal/migration") {
      try { this.operations.prepareStep(); await this.scheduleAlarm(); }
      catch { console.error(JSON.stringify({kind:"workspace-migration-deferred"})); }
    }
    if (!this.operations.accountingReady && !["/internal/sql-usage", "/internal/status", "/internal/migration"].includes(path) &&
        (response.ok || path === "/internal/admit" ||
         ((path === "/api/v1/tab/reply" || path===completionReceiptPath) && response.status === 503))) {
      try { this.operations.prepareAccounting(); }
      catch { console.error(JSON.stringify({kind:"workspace-byte-accounting-deferred"})); }
      try { await this.scheduleAlarm(); }
      catch { console.error(JSON.stringify({kind:"workspace-migration-alarm-deferred"})); }
    }
    const deniedResultLookup=!response.ok&&(path==='/internal/status'||path==='/internal/cancel');
    // A rejected lookup cannot advance unrelated terminal evidence. Authorized
    // traffic and the durable alarm still recover pending delivery.
    if (this.operations.journalReady && !maintenance.settled && !deniedResultLookup &&
        path !== "/internal/sql-usage" && (response.ok || path.startsWith("/internal/"))) {
      try {await this.drainTerminalOutbox();}
      catch {console.error(JSON.stringify({kind:"workspace-maintenance-deferred"}));}
    }
    return response;
  }
  async alarm(): Promise<void> {
    return withSqlUsage(this.env.SQL_TELEMETRY_ENABLED==="true","workspace","alarm",async()=>{
      // The alarm callback consumes the prior observation. Reconcile from
      // the obligations that survive this pass, including the empty case.
      this.scheduledAlarm=undefined;
      if(this.operations.migrating)this.operations.prepareStep();
      if(!this.operations.accountingReady) {
        try { this.operations.prepareAccounting(); }
        catch { console.error(JSON.stringify({kind:"workspace-byte-accounting-deferred"})); }
      }
      if(this.mediaPreparing){
        const imagesReady=this.images.prepareStorage(),musicReady=this.music.prepareStorage();
        this.mediaPreparing=!(imagesReady&&musicReady);
      }
      if(!this.operations.journalReady){await this.scheduleAlarm();return;}
      this.expire();
      this.db.transaction(() => this.keysV2.maintain(Date.now(),
        operationId => this.operations.get('operation/' + operationId) !== undefined));
      await this.drainTerminalOutbox();
      // Failed alarm reconciliation must be retried by the Durable Object.
      await this.scheduleAlarm();
    });
  }
  webSocketMessage(socket:DurableSocket,message:string|ArrayBuffer):void {this.push.webSocketMessage(socket,message);}
  webSocketClose(socket:DurableSocket,code:number,_reason:string,_wasClean:boolean):void {this.push.webSocketClose(socket,code);}
  webSocketError(socket:DurableSocket,_error:unknown):void {this.push.webSocketError(socket);}
  private scheduleAlarm():Promise<void>{
    const pending=this.alarmReconciliation.then(()=>this.reconcileAlarm());
    this.alarmReconciliation=pending.catch(()=>undefined);
    return pending;
  }
  private alarmDeadlines(now:number,mediaPending:boolean):number[]{
    const deadlines:number[]=[];
    if(this.operations.migrating||!this.operations.accountingReady||mediaPending)deadlines.push(now+1000);
    const keyDue=this.keysV2.nextDue();
    this.hasRetainedOperationKeys=keyDue!==undefined;
    if(keyDue!==undefined)deadlines.push(keyDue);
    if(this.operations.journalReady){
      const due=this.journal.nextDue();
      if(due!==undefined)deadlines.push(due);
      const {hasPending,excessRetention}=this.journal.maintenanceBacklog();
      if(hasPending){
        const reconciliation=this.terminalReconciliationStatus();
        if(!reconciliation.drainOnly&&(!reconciliation.records.length||
          this.journal.pendingKeys(reconciliation.records.map(row=>'operation/'+row.operationId)).length))
          deadlines.push(this.db.get<number>('outbox-retry-at',now+1000));
      }
      if(excessRetention)deadlines.push(now);
      const maintenanceDue=this.maintenance.nextDue();
      if(maintenanceDue!==undefined)deadlines.push(maintenanceDue);
    }
    return deadlines;
  }
  private async reconcileAlarm():Promise<void>{
    for(let attempt=0;attempt<3;attempt++){
      const existing=await this.state.storage.getAlarm();
      const now=Date.now();
      // Reconciliation schedules new work at least one second ahead. The
      // imminent existing alarm already covers every possible earlier due.
      if(this.operations.native&&existing!==null&&existing>now&&existing<=now+1000)return;
      const mediaPending=this.mediaPreparing;
      const observed=this.alarmGeneration.read();
      const cached=this.scheduledAlarm;
      // Reuse a verified alarm only while storage still reports it and no
      // durable source has introduced earlier work since that observation.
      if(existing!==null&&existing>now&&cached?.at===existing&&cached.generation===observed&&cached.mediaPending===mediaPending)
        return;
      const deadlines=this.alarmDeadlines(now,mediaPending);
      const next=deadlines.length?Math.max(now+1000,Math.min(...deadlines)):undefined;
      if(next===undefined?existing===null:existing!==null&&existing>now&&existing<=next){
        this.scheduledAlarm=existing===null?undefined:{at:existing,generation:observed,mediaPending};
        return;
      }
      if(next===undefined)await this.state.storage.deleteAlarm();
      else await this.state.storage.setAlarm(next);
      if(this.alarmGeneration.read()===observed&&this.mediaPreparing===mediaPending){
        this.scheduledAlarm=next===undefined?undefined:{at:next,generation:observed,mediaPending};
        return;
      }
    }
    // Keep an early alarm under sustained writes without making reconciliation
    // itself unbounded. Never extend an already scheduled earlier alarm.
    const existing=await this.state.storage.getAlarm(),now=Date.now(),retry=now+1000;
    if(existing===null||existing<=now||existing>retry)await this.state.storage.setAlarm(retry);
    this.scheduledAlarm=undefined;
  }
  private drainTerminalOutbox(): Promise<void> {
    // Requests may interleave at RPC awaits. Receipt dedup remains durable;
    // this promise only prevents duplicate concurrent drain attempts in one instance.
    if (this.terminalDrain) return this.terminalDrain;
    const pending = this.drainTerminalOutboxOnce();
    this.terminalDrain = pending;
    void pending.finally(() => { if (this.terminalDrain === pending) this.terminalDrain = undefined; }).catch(() => {});
    return pending;
  }
  private terminalReconciliationStatus():TerminalReconciliation {
    if(this.terminalReconciliation)return this.terminalReconciliation;
    const saved=this.db.get<TerminalReconciliation>(terminalReconciliationKey,{records:[],drainOnly:false});
    if(!saved||!Array.isArray(saved.records)||saved.records.length>MAX_PENDING_WORKSPACE_TERMINALS||
      typeof saved.drainOnly!=='boolean'||saved.records.some(row=>!row||
        typeof row.workspaceId!=='string'||!/^[A-Za-z0-9_-]{1,128}$/.test(row.workspaceId)||
        typeof row.operationId!=='string'||!/^[A-Za-z0-9_-]{1,128}$/.test(row.operationId)||
        !Number.isSafeInteger(row.observedAt)||
        !['TERMINAL_RECONCILIATION_REQUIRED','TERMINAL_SEQUENCE_SETTLED'].includes(row.reason)||
        !['SUCCEEDED','REJECTED','UNKNOWN','PARTIAL','CANCELLED'].includes(row.phase)||
        row.receiptDigest!==undefined&&(typeof row.receiptDigest!=='string'||!/^(v2:)?[a-f0-9]{64}$/.test(row.receiptDigest))))
      throw new Error('SQLITE_RECORD_CORRUPT');
    return this.terminalReconciliation=saved;
  }
  private retainTerminalForReconciliation(op:Operation,reason:TerminalReconciliationReason,receiptDigest?:string):void {
    const {records,drainOnly}=this.terminalReconciliationStatus();
    if(drainOnly||records.some(row=>row.operationId===op.operationId))return;
    const atCapacity=records.length>=MAX_PENDING_WORKSPACE_TERMINALS;
    const next={drainOnly:atCapacity,records:atCapacity?records:[...records,{
      workspaceId:op.workspaceId,operationId:op.operationId,phase:op.phase,observedAt:Date.now(),reason,
      ...(receiptDigest?{receiptDigest}:{}),
    }]};
    this.db.transaction(()=>{
      this.db.put(terminalReconciliationKey,next);
      this.db.afterCommit(()=>{this.terminalReconciliation=next;});
    });
  }
  private async drainTerminalOutboxOnce(): Promise<void> {
    let failed = false;
    let pending = this.journal.pendingKeys();
    if(pending.length){
      const reconciliation=this.terminalReconciliationStatus();
      if(reconciliation.drainOnly)pending=[];
      else if(reconciliation.records.length)
        pending=this.journal.pendingKeys(reconciliation.records.map(row=>'operation/'+row.operationId));
    }
    const retryAt = pending.length ? this.db.get<number>("outbox-retry-at", 0) : 0;
    if (retryAt > Date.now()) {
      // Ordinary traffic must not bypass a durable outage backoff.
      try { await this.scheduleAlarm(); } catch { /* Retain durable outbox. */ }
      return;
    }
    for (const {key} of pending) {
      const op=this.operations.get(key);
      if(!op?.terminalAt||op.terminalNotified)continue;
      const error = (op.result as { error?: { code?: unknown } } | undefined)
        ?.error;
      const errorCode =
        op.terminalErrorCode ??
        (typeof error?.code === "string" &&
        /^[A-Z][A-Z0-9_]{0,63}$/.test(error.code)
          ? error.code
          : op.phase === "UNKNOWN"
            ? "EFFECT_UNKNOWN"
            : op.phase === "PARTIAL"
              ? "PARTIAL_EFFECT"
              : op.phase === "CANCELLED"
                ? "CANCELLED"
                : undefined);
      const requestTrace={requestId:crypto.randomUUID(),started:performance.now()};
      const receiptDigest=op.terminalCanonicalDigest??op.terminalResultDigest;
      try {
        const notice={
          workspaceId: op.workspaceId,
          operationId: op.operationId,
          tool: op.tool,
          status: op.phase,
          epoch: op.epoch,
          bindingRevision: op.bindingRevision,
          traceId: op.traceId,
          timestamp: op.terminalAt,
          durationMs: Math.max(0, op.terminalAt! - op.createdAt),
          ...(receiptDigest?{receiptDigest}:{}),
          ...(['UNKNOWN','PARTIAL'].includes(op.phase)&&op.target&&op.effectPlanDigest&&receiptDigest?
            {target:op.target,grantId:op.props.grantId,connectorId:op.agentId,planDigest:op.effectPlanDigest}:{}),
          ...(op.effectRisk?{effectRisk:op.effectRisk}:{}),
          ...(errorCode ? { errorCode } : {}),
          ...(op.resolution ? { resolution: op.resolution } : {}),
          ...(op.terminalDeliverySequence===undefined?{}:{deliverySequence:op.terminalDeliverySequence}),
        };
        const originalScope=registry(this.env);
        const delivery=op.terminalDeliverySequence===undefined?undefined:
          {sequence:op.terminalDeliverySequence,digest:terminalDeliveryDigest(notice)};
        if(!op.terminalDeliveryAccepted){
          const headers:HeadersInit=op.terminalNoticeVersion===1?{[TERMINAL_NOTICE_VERSION_HEADER]:'1'}:{};
          type NoticeReply={ok?:unknown;receiptDigest?:unknown;delivery?:unknown};
          const acceptance=await rpc<NoticeReply>(originalScope,'/internal/terminal',notice,headers).catch(error=>{
            if(!(error instanceof ApiError)||error.code!=='TERMINAL_SCOPE_RETIRED')throw error;
            return rpc<NoticeReply>(originalScope,'/internal/terminal/retired',notice,headers);
          });
          if(acceptance?.ok!==true||acceptance.receiptDigest!==undefined&&acceptance.receiptDigest!==receiptDigest||
            delivery&&!terminalAcceptanceMatches(acceptance.delivery,delivery))
            throw new ApiError('CONFLICT','Registry did not acknowledge the original terminal receipt.',409);
          if(delivery)this.db.transaction(()=>{
            const key='operation/'+op.operationId;
            const current=this.operations.get(key);
            if(!current||current.terminalNotified||current.phase!==op.phase||current.terminalAt!==op.terminalAt||
              (current.terminalCanonicalDigest??current.terminalResultDigest)!==receiptDigest||
              current.terminalDeliverySequence!==delivery.sequence)
              throw new ApiError('CONFLICT','The original Workspace terminal receipt changed before acknowledgement.',409);
            current.terminalDeliveryAccepted=delivery;
            this.putOperation(key,current);
          });
        }else if(!delivery||!terminalAcceptanceMatches(op.terminalDeliveryAccepted,delivery)){
          throw new ApiError('CONFLICT','The retained Workspace acknowledgement differs from the original terminal receipt.',409);
        }
        if(delivery){
          const confirmation=await rpc<{ok?:unknown;delivery?:unknown;compactedSequence?:unknown}>(originalScope,'/internal/terminal-ack',{
            workspaceId:op.workspaceId,operationId:op.operationId,delivery,
          });
          const confirmed=confirmation?.delivery===undefined?confirmation?.compactedSequence===delivery.sequence:
            confirmation.compactedSequence===undefined&&terminalAcceptanceMatches(confirmation.delivery,delivery);
          if(confirmation?.ok!==true||!confirmed)
            throw new ApiError('CONFLICT','Registry did not confirm the durable terminal acknowledgement.',409);
        }
        this.db.transaction(() => {
          const current = this.operations.get("operation/" + op.operationId);
          if (current && current.phase === op.phase && current.terminalAt === op.terminalAt &&
              (current.terminalCanonicalDigest??current.terminalResultDigest)===receiptDigest&&
              (!delivery||terminalAcceptanceMatches(current.terminalDeliveryAccepted,delivery))&&
              canonical(current.resolution) === canonical(op.resolution) && !current.terminalNotified) {
            current.terminalNotified = true;
            this.putOperation("operation/" + current.operationId, current);
            this.db.afterCommit(()=>this.traceOperation(current,'ACK_PERSISTED',undefined,requestTrace));
            if (current.tool === operatorRestoreTool && !['UNKNOWN', 'PARTIAL'].includes(current.phase) &&
                this.db.get(operatorRestoreKey) === current.operationId)
              this.db.delete(operatorRestoreKey);
          }
        });
      } catch(error) {
        const cause=error instanceof ApiError?error.code:'GATEWAY_DEGRADED';
        this.traceOperation(op,'FAILURE',cause,requestTrace);
        if(cause==='TERMINAL_RECONCILIATION_REQUIRED'||cause==='TERMINAL_SEQUENCE_SETTLED'){
          this.retainTerminalForReconciliation(op,cause,receiptDigest);
          continue;
        }
        failed = true;
        break;
      }
    }
    if (failed) {
      this.db.transaction(() => {
        const delay = Math.min(60000, this.db.get<number>("outbox-backoff", 500) * 2);
        this.db.put("outbox-backoff", delay);
        this.db.put("outbox-retry-at", Date.now() + delay);
      });
    } else if (this.db.query("SELECT 1 FROM records WHERE key>='outbox-' AND key<'outbox-\uffff' LIMIT 1").length) {
      // Clear historical backoff only once; idle polling never rewrites it.
      this.db.transaction(() => {
        this.db.delete("outbox-backoff");
        this.db.delete("outbox-retry-at");
      });
    }
    try {
      await this.scheduleAlarm();
    } catch {
      /* Persistent terminal rows remain the outbox for the next request/alarm. */
    }
  }
  private expire(): void {
    this.db.transaction(() => {
      const now = Date.now();
      const maintenance=this.maintenance.due(now);
      for(const {key,kind} of maintenance)if(kind==="retired"){
        const lease=this.db.get<Lease>(key);
        if(lease&&lease.expiresAt+86400000<now)this.db.delete(key);
      }
      const imageKeys=maintenance.filter(row=>row.kind==="image").map(row=>row.key);
      const musicKeys=maintenance.filter(row=>row.kind==="music").map(row=>row.key);
      if(imageKeys.length)this.images.expire(imageKeys);
      if(musicKeys.length)this.music.expire(musicKeys);
      for(const op of this.journal.due(now)){
        if(!this.expireOperation(op,now)&&op.terminalAt)
          this.journal.refreshTerminalRetention('operation/'+op.operationId,op);
      }
      const candidates=this.journal.excessRetention().map(({key,retention})=>{
        const op=this.operations.get(key);
        if(!op)throw new Error('SQLITE_RECORD_CORRUPT');
        const start=operationRetentionStart(op);
        return {key,op,current:start!==null&&start+operationSummaryMs===retention};
      });
      // The old clock was based on creation. A stale boundary can only
      // move forward or lose eligibility. Repair that frontier before
      // deleting any row previously selected by the old order.
      if(candidates.every(candidate=>candidate.current)){
        for(const {key,op} of candidates)this.retireOperation(key,op);
      }else for(const {key,op,current} of candidates){
        if(!current)this.journal.refreshTerminalRetention(key,op);
      }
    });
  }
  private retireOperation(key:string,op=this.operations.get(key)):void {
    if(op?.target&&op.operationKey&&op.terminalAt){
      const phase=op.phase as RetiredReceipt['phase'];
      const effectState=phase==='SUCCEEDED'?this.successfulEffect(op):phase==='UNKNOWN'?'UNKNOWN':phase==='PARTIAL'?'PARTIAL':'NONE';
      this.keysV2.rememberTerminal(keyScope(op.agentId,op.props.grantId,op.target),op.operationKey,op.operationId,{phase,effectState});
    }
    if(op?.evidenceReserved)this.operationEvidence.retire(op.operationId);
    this.operations.delete(key);
  }
  /** Expire exactly one canonical record. Returns true only when retention deleted it. */
  private expireOperation(op: Operation, now: number, elapsedExpired=false,
      request?:Pick<WorkspaceRequest,'requestId'|'started'>): boolean {
    const retentionStart=operationRetentionStart(op);
    const terminalCode = (
      op.result as { error?: { code?: unknown } } | undefined
    )?.error?.code;
    if (
      op.terminalAt &&
      !op.terminalErrorCode &&
      typeof terminalCode === "string" &&
      /^[A-Z][A-Z0-9_]{0,63}$/.test(terminalCode)
    ) {
      op.terminalErrorCode = terminalCode;
      this.putOperation("operation/" + op.operationId, op);
    }
    if (
      ![
        "SUCCEEDED",
        "REJECTED",
        "UNKNOWN",
        "PARTIAL",
        "CANCELLED",
      ].includes(op.phase) &&
      (elapsedExpired || this.operationExpired(op) || (op.dispatchAttempt && op.dispatchAttempt.reconcileAt <= now))
    ) {
      const started=performance.now();
      const readTimeout=!op.mutating&&op.effectRisk==='READ_ONLY'&&op.dispatchExposure==='POSSIBLY_EXPOSED';
      op.phase=definitelyUnexposed(op)||readTimeout?'REJECTED':'UNKNOWN';
      if(readTimeout)op.resultUnavailableReason='EXECUTION_TIMEOUT';
      op.result = {
        operationId: op.operationId,
        status: op.phase,
        effectState: op.phase === "UNKNOWN" ? "POSSIBLE" : "NONE",
        error: {
          retryable: false,
          recovery:
            op.phase === "UNKNOWN"
              ? "Inspect native source and reconcile the exact operation; do not replay."
              :readTimeout?'Inspect the original result availability before starting a new read.':
                'No dispatch occurred; inspect current status before retry.',
          code: op.phase === "UNKNOWN" ? "EFFECT_UNKNOWN" : "TIMEOUT",
          message:
            op.phase === "UNKNOWN"
              ? "Dispatched effect requires reconciliation."
              :readTimeout?'The read-only execution exceeded its deadline.':'Deadline expired before dispatch.',
        },
      };
      op.terminalAt = Math.max(op.createdAt, now);
      op.terminalErrorCode = op.phase === "UNKNOWN" ? "EFFECT_UNKNOWN" : "TIMEOUT";
      this.stampTerminalDigest(op,op.result);
      delete op.args;
      this.putOperation("operation/" + op.operationId, op);
      this.db.afterCommit(()=>this.traceOperation(op,'TERMINAL_PERSISTED',op.terminalErrorCode,
        request??{requestId:crypto.randomUUID(),started}));
    }else if(retentionStart!==null&&retentionStart+operationResultMs<=now&&op.result!==undefined){
      op.terminalResultDigest ??= operationReceiptDigest(op.result);
      if (op.target && op.phase === 'SUCCEEDED')
        op.terminalEffectState ??= this.successfulEffect(op);
      op.resultUnavailableReason??='EXPIRED';
      delete op.result;
      this.putOperation("operation/" + op.operationId, op);
    }
    if(retentionStart!==null&&retentionStart+operationSummaryMs<=now)
      { this.retireOperation('operation/'+op.operationId,op); return true; }
    return false;
  }
  private stampTerminalDigest(op:Operation,result:unknown):void {
    op.terminalResultDigest=operationReceiptDigest(result);
    if(op.argsCanonicalDigest){
      try { op.terminalCanonicalDigest=versionedReceiptDigest(result); }
      catch(error) {
        if(!(error instanceof TypeError))throw error;
        // The effect may already have happened. Preserve the exact submitted
        // result under the compatibility digest and mark its missing v2 stamp.
        op.terminalCanonicalizationFailed=true;
      }
    }
  }
  private lease(
    hash: string,
    b: Record<string, unknown>,
    allowRetired = false,
  ): Lease {
    let l = this.db.get<Lease>("lease");
    if (
      allowRetired &&
      (!l || l.epoch !== b.epoch || l.tabInstanceId !== b.tabInstanceId)
    )
      l = this.db.get<Lease>(
        "retired/" + String(b.epoch) + "/" + String(b.tabInstanceId),
      );
    if (
      !l ||
      hash !== l.secretHash ||
      l.expiresAt + (allowRetired ? 86400000 : 0) <= Date.now() ||
      b.workspaceId !== l.workspaceId ||
      b.epoch !== l.epoch ||
      b.tabInstanceId !== l.tabInstanceId
    )
      throw new ApiError(
        "STALE_EPOCH",
        "Lease invalid, expired or belongs to another document.",
        409,
      );
    return l;
  }
  private async operatorRestore(body: Record<string, unknown>, lease: Lease): Promise<Response> {
    if (lease.contractVersion !== 2 || !lease.permissions.includes('WRITE_SOURCE') ||
        !['acquire', 'check'].includes(String(body.action)))
      throw new ApiError('SCOPE_DENIED', 'An exact v2 editor lease and Operator restore action are required.', 403);
    const operationId = id(body.operationId);
    const operationKey = 'operation/' + operationId;
    const acquiring = body.action === 'acquire';
    let newlyCreated = false;
    const sameLease = () => {
      const current = this.db.get<Lease>('lease');
      return current?.epoch === lease.epoch && current.secretHash === lease.secretHash &&
        current.tabInstanceId === lease.tabInstanceId && current.expiresAt > Date.now();
    };
    const matching = (op: Operation | undefined) => op?.tool === operatorRestoreTool &&
      op.phase === 'RUNNING' && op.epoch === lease.epoch && op.tabInstanceId === lease.tabInstanceId &&
      op.bindingRevision === lease.bindingRevision && !this.operationExpired(op) &&
      this.db.get<string>(operatorRestoreKey) === operationId;
    if (acquiring) {
      const digest = str(body.archiveSha256, 'archiveSha256', 64);
      if (!/^[a-f0-9]{64}$/.test(digest))
        throw new ApiError('INVALID_INPUT', 'A verified archive digest is required.');
      this.db.transaction(() => {
        const existing = this.operations.get(operationKey);
        if (existing) {
          if (!sameLease() || !matching(existing) || existing.argsDigest !== digest)
            throw new ApiError('CONFLICT', 'The Operator restore is already settled or its intent differs.', 409);
          return;
        }
        if (!sameLease() || !this.operations.journalReady || this.db.get(operatorRestoreKey) ||
            this.journal.activeStats().length || this.journal.leaseBlocked() || this.journal.pendingExists())
          throw new ApiError('TAB_BUSY', 'Settle pending or unresolved operations before native restore.', 409);
        const sequence = this.db.get<number>('sequence', 0) + 1, now = Date.now();
        if(!this.operationEvidence.reserve(operationId,true))throw operationEvidenceCapacity();
        this.db.put('sequence', sequence);
        this.db.put(operatorRestoreKey, operationId);
        this.putOperation(operationKey, {
          operationId, sequence, argsDigest:digest, workspaceId:lease.workspaceId, epoch:lease.epoch,
          bindingRevision:lease.bindingRevision, tabInstanceId:lease.tabInstanceId, deadlineMs: now + 120_000,
          tool:operatorRestoreTool, permissions:['WRITE_SOURCE'], requiredPermissions:['WRITE_SOURCE'], mutating:true,
          props:{grantId:'operator',agentId:'operator',workspaceId:lease.workspaceId,bindingRevision:lease.bindingRevision},
          agentId:'operator', traceId:crypto.randomUUID(), phase:'RUNNING', createdAt:now,evidenceReserved:true,
          terminalNoticeVersion:1,...this.reserveTerminalDelivery(),
        });
        newlyCreated = true;
      });
      // A browser or Gateway restart must leave a recoverable timed receipt.
      await this.scheduleAlarm();
    }
    if (!sameLease() || !matching(this.operations.get(operationKey)))
      throw new ApiError('STALE_EPOCH', 'The exact Operator restore intent has expired or changed.', 409);
    const response = await rpc(registry(this.env), '/internal/operator-restore-fence', {
      action:body.action, operationId, workspaceId:lease.workspaceId, epoch:lease.epoch,
      bindingRevision:lease.bindingRevision, credentialEpoch:lease.credentialEpoch,
    }).catch(error => {
      if (newlyCreated && error instanceof ApiError && error.status >= 400 && error.status < 500)
        this.db.transaction(() => {
          const op = this.operations.get(operationKey);
          if (!op || !matching(op)) return;
          op.phase = 'REJECTED'; op.terminalAt = Date.now(); op.terminalErrorCode = error.code;
          this.putOperation(operationKey, op);
        });
      throw error;
    });
    if (!sameLease() || !matching(this.operations.get(operationKey)) || response.operationId !== operationId)
      throw new ApiError('EFFECT_UNKNOWN', 'Reconcile the exact Operator restore reservation before retrying.', 409);
    return json({operationId});
  }
  private cancelUndispatched(op: Operation, message: string): void {
    if(!definitelyUnexposed(op))
      throw new ApiError('EFFECT_UNKNOWN','The original dispatch must be reconciled before cancellation.',409);
    op.phase = 'CANCELLED';
    op.result = {
      operationId: op.operationId,
      status: 'CANCELLED',
      effectState: 'NONE',
      error: { code: 'CANCELLED', message, retryable: false,
        recovery: 'No effect occurred. Inspect current source before starting new work.' },
    };
    op.terminalAt = Math.max(op.createdAt,Date.now());
    op.terminalErrorCode='CANCELLED';
    this.stampTerminalDigest(op,op.result);
    delete op.args;
    delete op.dispatchAttempt;
    this.putOperation('operation/' + op.operationId, op);
  }
  private async authorizeScopedResult(op: Pick<Operation,'target'|'props'|'agentId'|'requiredPermissions'|'bindingRevision'>,
      b: Record<string, unknown>): Promise<number> {
    const props = b.props as AuthProps | undefined;
    if (!op.target || op.props.contractVersion !== 2 || props?.contractVersion !== 2 ||
        op.target !== b.target || op.props.grantId !== props.grantId || op.agentId !== b.agentId)
      throw new ApiError('NOT_FOUND', 'Operation not found in this scope.', 404);
    const authority = await rpc<{workspace:{bindingRevision:number}}>(registry(this.env), '/internal/authorize', {
      props, agentId: op.agentId, target: op.target, permissions: op.requiredPermissions, resultAccess: true,
    });
    // Preserve the previous Worker-side bindingRevision fence without its
    // separate Registry request. Target generations and original Grant are
    // checked above; this additionally rejects revision drift.
    if (authority.workspace.bindingRevision !== op.bindingRevision)
      throw new ApiError('NOT_FOUND', 'Operation not found in this scope.', 404);
    return authority.workspace.bindingRevision;
  }
  private successfulEffect(op: Operation): 'NONE' | 'KNOWN' {
    const retained = op.result as {effectState?: unknown} | undefined;
    return op.terminalEffectState ?? (op.mutating && retained?.effectState !== 'NONE' ? 'KNOWN' : 'NONE');
  }
  private summary(op: Operation): Record<string, unknown> {
    const now = Date.now();
    const retentionStart=operationRetentionStart(op);
    const expiredResult=retentionStart!==null&&retentionStart+operationResultMs<=now;
    const result = op.result as {data?:{resultAvailability?:unknown};error?:unknown}|undefined;
    const inFlightEffect = op.mutating && op.terminalAt === undefined && !definitelyUnexposed(op) &&
      (op.phase==='DISPATCHED'||op.phase==='RUNNING'||op.dispatchAttempt!==undefined||op.dispatchExposure==='POSSIBLY_EXPOSED');
    const resultUnavailableReason=op.resultUnavailableReason??
      (op.terminalAt!==undefined&&result===undefined?'HISTORICAL_UNKNOWN':
       result?.data?.resultAvailability==='TOO_LARGE'?'ADAPTER_LIMIT':expiredResult?'EXPIRED':undefined);
    const resultAvailability=resultUnavailableReason==='EXPIRED'?'EXPIRED':
      resultUnavailableReason==='RETENTION_CAPACITY'||resultUnavailableReason==='ADAPTER_LIMIT'?'TOO_LARGE':
      resultUnavailableReason?'UNAVAILABLE':undefined;
    const evidence=op.lateEvidenceTracked?this.operationEvidence.read(op.operationId):undefined;
    const receipt = {
      operationId: op.operationId,
      ...(op.target ? {contractVersion: 2, target: op.target, operationKey: op.operationKey,
        traceId: op.traceId, serverTimeMs: now, phase: op.phase,
        effectState: op.phase === 'UNKNOWN' || inFlightEffect ? 'UNKNOWN' : op.phase === 'PARTIAL' ? 'PARTIAL' :
          op.phase === 'SUCCEEDED' ? this.successfulEffect(op) : 'NONE',
        ...(resultAvailability ? {resultAvailability,resultUnavailableReason} : {}),
        ...(op.effectRisk?{effectRisk:op.effectRisk}:{}),
        ...(op.cancelRequested ? {cancelRequested: true} : {}),
        ...(op.terminalAt===undefined ? {recommendedPollMs:1000} : {})} : {}),
      status: op.phase,
      workspaceId: op.workspaceId,
      tool: op.tool,
      createdAt: op.createdAt,
      argsDigest: op.argsDigest,
      epoch: op.epoch,
      bindingRevision: op.bindingRevision,
      ...(exposedReadTimeout(op)&&result?.error?{executionError:result.error}:{}),
      ...(op.resolution ? { resolution: op.resolution } : {}),
      ...(op.phase==='ADMITTED'&&op.dispatchBlockedReason ? {dispatchBlockedReason:op.dispatchBlockedReason} : {}),
      ...(evidence?{lateEvidence:{observations:evidence.observations,
        verifiedOutcome:evidence.observations.some(observation=>observation.phase==='SUCCEEDED'),
        verifiedEffect:op.mutating&&evidence.observations.some(observation=>observation.effectState==='VERIFIED'),
        contradictory:new Set(evidence.observations.map(observation=>observation.phase+':'+observation.effectState)).size>1,
        ...(evidence.rejected?{rejected:evidence.rejected}:{})}}:{}),
      ...(op.target&&resultAvailability?{result:null}:
        op.result === undefined || expiredResult
        ? op.terminalAt
          ? {
              error: {
                code: "RESULT_EXPIRED",
                message:
                  "Transient result expired; operation was not re-executed.",
              },
            }
          : {}
        : { data: op.result }),
    };
    return op.target&&resultAvailability?omitDevelopmentResult(receipt,resultAvailability):receipt;
  }
  /** Read-only shortcut; never reconcile, authorize or dispatch from a derived snapshot.
   * Dirty records, active work, outbox, expired deadlines, missing alarm or
   * retention backlog fall through to the normal bounded maintenance path. */
  private async idlePollState(): Promise<{ lastActivityAt: number } | undefined> {
    if(this.mediaPreparing)return undefined;
    const keyDue=this.hasRetainedOperationKeys?'(SELECT retainUntil FROM operation_key_v2 ORDER BY retainUntil LIMIT 1)':'NULL';
    const preparationCheck=this.maintenance.prepared?'':
      'AND NOT EXISTS(SELECT 1 FROM workspace_maintenance_prepare_v2 WHERE complete=0 LIMIT 1)';
    const row = this.db.query<{ operationDue: number | null; maintenanceDue: number | null; keyDue: number | null; lastActivity: number | null }>(
      this.operations.native ? `SELECT
        (SELECT due FROM operation_native_v2 WHERE due IS NOT NULL ORDER BY due LIMIT 1) AS operationDue,
        (SELECT due FROM workspace_maintenance_v2 WHERE due IS NOT NULL ORDER BY due LIMIT 1) AS maintenanceDue,
        ${keyDue} AS keyDue,
        lastTerminal AS lastActivity FROM operation_native_stats_v2 WHERE id=1 AND eligible<=1000
        AND activeCount=0 AND pendingCount=0
        AND NOT EXISTS(SELECT 1 FROM workspace_maintenance_dirty_v2 LIMIT 1)
        AND NOT EXISTS(SELECT 1 FROM records WHERE key>='outbox-' AND key<'outbox-\uffff' LIMIT 1)
        ${preparationCheck}` :
      `SELECT (SELECT due FROM operation_index_v1 WHERE due IS NOT NULL ORDER BY due LIMIT 1) AS operationDue,
        (SELECT due FROM workspace_maintenance_v2 WHERE due IS NOT NULL ORDER BY due LIMIT 1) AS maintenanceDue,
        ${keyDue} AS keyDue,
        (SELECT terminal FROM operation_index_v1 ORDER BY terminal DESC LIMIT 1) AS lastActivity
       FROM operation_index_state_v1 WHERE id=1 AND eligible<=1000
        AND NOT EXISTS(SELECT 1 FROM operation_dirty_v1 LIMIT 1)
        AND NOT EXISTS(SELECT 1 FROM workspace_maintenance_dirty_v2 LIMIT 1)
        AND NOT EXISTS(SELECT 1 FROM operation_index_v1 WHERE active=1 LIMIT 1)
        AND NOT EXISTS(SELECT 1 FROM operation_index_v1 WHERE pending=1 LIMIT 1)
        AND NOT EXISTS(SELECT 1 FROM records WHERE key>='outbox-' AND key<'outbox-\uffff' LIMIT 1)
        ${preparationCheck}`
    )[0];
    if(!row)return undefined;
    const due=Math.min(row.operationDue??Infinity,row.maintenanceDue??Infinity,row.keyDue??Infinity);
    if(due<=Date.now())return undefined;
    if(Number.isFinite(due)){
      const alarm=await this.state.storage.getAlarm();
      // Never replace an alarm using a potentially stale snapshot after await.
      // A missing/late alarm is repaired by ordinary maintenance instead.
      if(alarm===null||alarm<=Date.now()||alarm>due+1000||due<=Date.now())return undefined;
    }
    return {lastActivityAt:row.lastActivity??0};
  }
  private requestMediaPreparation():void {
    this.mediaPreparing=true;
    // The caller may be a failed admission transaction. Schedule only after
    // that synchronous transaction has committed or rolled back.
    const prepare=Promise.resolve().then(()=>this.scheduleAlarm()).catch(()=>{});
    if(typeof this.state.waitUntil==="function")this.state.waitUntil(prepare);
    else void prepare;
  }
  /** Rollover-only conservative cleanup allocation; never reads artifact bodies. */
  private retainedCleanupSummary():RetainedCleanupSummary {
    const retained=this.operations.retainedOperationSummary();
    const metadata=(status:Record<string,unknown>,prefix:string):{count:number;bytes:number}=>{
      const value=status.metadata;
      if(value&&typeof value==="object"&&!Array.isArray(value)) {
        const m=value as Record<string,unknown>;
        if(m.stage==="READY"&&Number.isSafeInteger(m.indexedCount)&&Number(m.indexedCount)>=0&&Number.isSafeInteger(m.indexedReservedBytes)&&Number(m.indexedReservedBytes)>=0)
          return {count:Number(m.indexedCount),bytes:Number(m.indexedReservedBytes)};
      }
      if(!this.db.query("SELECT key FROM records WHERE key>=? AND key<? LIMIT 1",prefix,prefix+"\uffff").length)return {count:0,bytes:0};
      this.requestMediaPreparation();
      throw new ApiError("GATEWAY_DEGRADED","Retained media accounting is preparing; no new operation was admitted.",503,"Preserve pending results and wait for bounded storage preparation.");
    };
    const image=metadata(this.images.storageStatus(),"image/manifest/"),music=metadata(this.music.storageStatus(),"music/journal/");
    const retired=this.db.query<{key:string}>("SELECT key FROM records WHERE key>=? AND key<? AND part=0 ORDER BY key LIMIT 4097","retired/","retired/\uffff");
    if(retired.length>4096)throw new ApiError("GATEWAY_DEGRADED","Retained lease accounting exceeds its bounded verification window.",503);
    return {nativeOperations:this.operations.native,...retained,imageBytes:image.bytes,imageManifests:image.count,musicBytes:music.bytes,musicJournals:music.count,retiredLeases:retired.length};
  }
  private lateEvidenceScope(op:Operation):string {
    return versionedReceiptDigest([op.workspaceId,op.operationId,op.target??null,op.agentId,
      op.props.grantId,op.bindingRevision,op.epoch,op.tabInstanceId,op.completion?.documentDigest??null,
      op.completion?.intentDigest??null]);
  }
  private legacyEvidenceProgress():LegacyEvidenceProgress {
    return this.db.get<LegacyEvidenceProgress>(legacyEvidenceMigrationKey,{
      version:1,stage:'BACKFILL',cursor:'',examinedRows:0,examinedBytes:0,verifiedObservations:0,verifiedObservationBytes:0,
    });
  }
  private backfillLateEvidence(workspaceId:string):LegacyEvidenceProgress {
    if(!this.operations.accountingReady)
      throw new ApiError('GATEWAY_DEGRADED','Wait for bounded operation accounting before importing historical observations.',503);
    const progress=this.legacyEvidenceProgress();
    if(progress.stage==='READY')return progress;
    const page=this.operations.visitRetainedPage(progress.cursor,(key,op)=>{
      if(op.lateObservation===undefined)return;
      if(op.workspaceId!==workspaceId||key!=='operation/'+op.operationId||!op.terminalAt)
        throw new Error('OPERATION_EVIDENCE_SCOPE_UNVERIFIED');
      if(!this.operationEvidence.retainLegacy(op.operationId,this.lateEvidenceScope(op),op.lateObservation,true))
        throw operationEvidenceCapacity();
      if(!op.lateEvidenceTracked||!op.evidenceReserved){
        op.lateEvidenceTracked=true;
        op.evidenceReserved=true;
        this.putOperation(key,op);
      }
      progress.verifiedObservations++;
      progress.verifiedObservationBytes+=serializedBytes(JSON.stringify(op.lateObservation));
    });
    progress.examinedRows+=page.rows;
    progress.examinedBytes+=page.bytes;
    progress.cursor=page.cursor;
    if(page.done)progress.stage='READY';
    this.db.put(legacyEvidenceMigrationKey,progress);
    return progress;
  }
  private async historicalHoldReview(b:Record<string,unknown>):Promise<Record<string,unknown>> {
    const workspaceId=id(b.workspaceId,'workspaceId');
    const after=b.after===undefined?'':'operation/'+id(b.after,'after');
    type JournalWitness=HistoricalHoldDispatchCheck&{deadlineMs:number;dispatchIdentity:string;
      segmentCount:number;segmentDigest:string;browserIntentDigest:string|null;browserDocumentDigest:string|null};
    const holds:{operationId:string;phase:'UNKNOWN'|'PARTIAL';reason:string;journalWitness?:JournalWitness}[]=[];
    const checks:HistoricalHoldDispatchCheck[]=[];
    const page=this.db.transaction(()=>this.operations.visitRetainedPage(after,(key,op)=>{
      if(!['UNKNOWN','PARTIAL'].includes(op.phase)||!blocksNewMutation(op))return;
      if(op.workspaceId!==workspaceId||key!=='operation/'+id(op.operationId,'operationId')||!op.terminalAt)
        throw new Error('OPERATION_EVIDENCE_SCOPE_UNVERIFIED');
      const reason=this.historicalHoldReason(op);
      holds.push({operationId:op.operationId,phase:op.phase as 'UNKNOWN'|'PARTIAL',reason});
      if(reason==='DISPATCH_AND_JOURNAL_PROOF_REQUIRED'&&op.target&&op.effectPlanDigest&&op.terminalResultDigest&&op.props?.grantId){
        checks.push({operationId:op.operationId,phase:op.phase,tool:op.tool,epoch:op.epoch,bindingRevision:op.bindingRevision,
          target:op.target,connectorId:op.agentId,grantId:op.props.grantId,planDigest:op.effectPlanDigest,
          receiptDigest:op.terminalCanonicalDigest??op.terminalResultDigest});
      }
    }));
    if(checks.length){
      const {reviews}=await rpc<{reviews:({operationId:string}&HistoricalHoldDispatchReview)[]}>(
        registry(this.env),'/internal/historical-hold-proof',{workspaceId,checks});
      if(!Array.isArray(reviews)||reviews.length!==checks.length||reviews.some((review,index)=>
        review.operationId!==checks[index]!.operationId||!['MATCHED','UNAVAILABLE','CONTRADICTORY'].includes(review.verdict)||
        review.verdict==='MATCHED'&&(!Number.isSafeInteger(review.segmentCount)||review.segmentCount<0||review.segmentCount>128||
          !/^v2:[a-f0-9]{64}$/.test(review.segmentDigest)||!/^v2:[a-f0-9]{64}$/.test(review.dispatchIdentity))))
        throw new ApiError('GATEWAY_DEGRADED','The Registry review could not be verified.',503);
      this.db.transaction(()=>{
        for(const [index,review]of reviews.entries()){
          const row=holds.find(item=>item.operationId===review.operationId)!;
          if(review.verdict!=='MATCHED'){
            row.reason=`REGISTRY_PROOF_${review.verdict}`;
            continue;
          }
          const original=this.operations.get('operation/'+review.operationId),check=checks[index]!;
          if(!original||original.operationId!==check.operationId||original.workspaceId!==workspaceId||
            original.phase!==check.phase||original.epoch!==check.epoch||original.bindingRevision!==check.bindingRevision||
            original.tool!==check.tool||original.target!==check.target||original.agentId!==check.connectorId||
            original.props.grantId!==check.grantId||original.effectPlanDigest!==check.planDigest||
            (original.terminalCanonicalDigest??original.terminalResultDigest)!==check.receiptDigest||
            !blocksNewMutation(original)||this.historicalHoldReason(original)!=='DISPATCH_AND_JOURNAL_PROOF_REQUIRED'){
            row.reason='LOCAL_HOLD_PROOF_CHANGED';
            continue;
          }
          row.reason='ORIGINAL_BROWSER_JOURNAL_REQUIRED';
          row.journalWitness={...check,deadlineMs:original.deadlineMs,dispatchIdentity:review.dispatchIdentity,
            segmentCount:review.segmentCount,segmentDigest:review.segmentDigest,
            browserIntentDigest:original.completion?.intentDigest??null,browserDocumentDigest:original.completion?.documentDigest??null};
        }
      });
    }
    return {version:1,dryRun:true,examinedRows:page.rows,examinedBytes:page.bytes,
      nextAfter:page.done?null:page.cursor.slice('operation/'.length),holds};
  }
  private historicalHoldReason(op:Operation):string {
    if(!op.args)return 'IMMUTABLE_ARGS_UNAVAILABLE';
    if(!op.target||!op.effectPlan||!op.effectPlanDigest||![1,2].includes(op.effectPlan.version))
      return 'SEALED_PLAN_UNAVAILABLE';
    try {
      if(parseTarget(op.target).workspaceId!==op.workspaceId)return 'SEALED_SCOPE_MISMATCH';
      if(operationReceiptDigest(op.args)!==op.argsDigest||
        op.argsCanonicalDigest!==undefined&&versionedReceiptDigest(op.args)!==op.argsCanonicalDigest)
        return 'ARGS_DIGEST_MISMATCH';
      const digestBytes=op.effectPlan.version===2?(value:string|Uint8Array)=>createHash('sha256').update(value).digest('hex'):undefined;
      const plan=deriveEffectPlan({tool:op.tool,args:op.args,target:op.target,epoch:op.epoch,
        permissions:op.effectPlan.permissions,recoveryOnly:op.transferRecoveryOnly},versionedReceiptDigest,digestBytes,digestBytes);
      if(versionedReceiptDigest(plan)!==op.effectPlanDigest||versionedReceiptDigest(op.effectPlan)!==op.effectPlanDigest)
        return 'PLAN_DIGEST_MISMATCH';
      if(effectRiskForPlan(plan)!=='READ_ONLY')return 'RECONSTRUCTED_PLAN_HAS_EFFECTS';
      if(op.result===undefined||!op.terminalResultDigest)return 'ORIGINAL_RECEIPT_UNAVAILABLE';
      const receipt=toolResultSchema.safeParse(op.result);
      if(!receipt.success||receipt.data.operationId!==op.operationId||receipt.data.status!==op.phase)
        return 'RECEIPT_SCOPE_MISMATCH';
      if(operationReceiptDigest(op.result)!==op.terminalResultDigest||
        op.terminalCanonicalDigest!==undefined&&versionedReceiptDigest(op.result)!==op.terminalCanonicalDigest)
        return 'RECEIPT_DIGEST_MISMATCH';
    }catch { return 'CANONICAL_EVIDENCE_UNVERIFIABLE'; }
    // Both the Registry's consumed permit and the browser journal still need proof.
    return 'DISPATCH_AND_JOURNAL_PROOF_REQUIRED';
  }
  /** Only the Worker admin router may call this fixed migration surface. */
  private migrationAction(b:Record<string,unknown>):Record<string,unknown> {
    const action=b.action??"status";
    if(action==="status") {
      let maintenanceReady:boolean|null=null;
      try{maintenanceReady=this.maintenance.idleReady();}catch{ /* Unknown readiness is explicit. */ }
      const status=(read:()=>Record<string,unknown>):Record<string,unknown>=>{try{return read();}catch{return {metadata:{stage:"UNAVAILABLE"}};}};
      return {...this.operations.progress(),accounting:this.operations.accountingProgress(),maintenanceReady,
        lateEvidence:this.legacyEvidenceProgress(),media:{image:status(()=>this.images.storageStatus()),music:status(()=>this.music.storageStatus())}};
    }
    const migrateEvidence=action==='backfill-late-evidence';
    if(action!=="step"&&action!=="resume"&&!migrateEvidence)throw new ApiError("INVALID_INPUT","Unknown storage migration action.");
    if(!migrateEvidence&&this.operations.progress().stage==="LEGACY")throw new ApiError("INCOMPATIBLE_VERSION","Set CANONICAL_STORAGE_MODE to prepare or native before starting migration.",409);
    const key=id(b.idempotencyKey,"idempotencyKey"),workspaceId=id(b.workspaceId,"workspaceId");
    const requestDigest=operationReceiptDigest({workspaceId,action});
    this.db.query("CREATE TABLE IF NOT EXISTS operation_migration_actions_v2 (key TEXT PRIMARY KEY,digest TEXT NOT NULL,response TEXT NOT NULL,expires INTEGER NOT NULL) WITHOUT ROWID");
    this.db.query("CREATE INDEX IF NOT EXISTS operation_migration_actions_expiry_v2 ON operation_migration_actions_v2(expires)");
    try {
      return this.db.transaction(()=>{
        const now=Date.now();
        const prior=this.db.query<{digest:string;response:string;expires:number}>("SELECT digest,response,expires FROM operation_migration_actions_v2 WHERE key=?",key)[0];
        if(prior&&prior.expires>now) {
          if(prior.digest!==requestDigest)throw new ApiError("CONFLICT","Migration idempotency key has a different action.",409);
          return JSON.parse(prior.response) as Record<string,unknown>;
        }
        if(prior)this.db.query("DELETE FROM operation_migration_actions_v2 WHERE key=?",key);
        for(const row of this.db.query<{key:string}>("SELECT key FROM operation_migration_actions_v2 WHERE expires<=? ORDER BY expires LIMIT 16",now))
          this.db.query("DELETE FROM operation_migration_actions_v2 WHERE key=?",row.key);
        if(this.db.query<{count:number}>("SELECT COUNT(*) AS count FROM operation_migration_actions_v2")[0]!.count>=128)
          throw new ApiError("QUOTA_EXCEEDED","Migration action receipts are full; wait for their 24-hour expiry.",429);
        const result=migrateEvidence?{lateEvidence:this.backfillLateEvidence(workspaceId)}:
          action==="step"?this.operations.prepareStep():this.operations.resumeMigration();
        this.db.query("INSERT INTO operation_migration_actions_v2 VALUES(?,?,?,?)",key,requestDigest,JSON.stringify(result),now+86400000);
        return result;
      });
    } catch(error) {
      // A failure writing the idempotency receipt also rolls back cutover.
      // Restore the cache from durable authority before serving another call.
      this.operations.refreshMigrationState();
      if(!migrateEvidence&&error instanceof Error&&error.message==="SQLITE_RECORD_CORRUPT")this.operations.blockMigration();
      throw error;
    }
  }
  private async route(request: Request, maintenance: WorkspaceRequest): Promise<Response> {
    const path = new URL(request.url).pathname;
    if(path==="/api/v1/tab/socket"){
      maintenance.settled=true;
      const minimum=request.headers.get('X-Perch-Registry-Recovery-Epoch');
      return this.push.upgrade(request,minimum===null?undefined:Number(minimum));
    }
    const b=await parseBody(request);
    if(path===completionReceiptPath){
      const completion=completionReceiptRequestSchema.safeParse(b);
      const credential=bearer(request);
      if(!completion.success||!/^[A-Za-z0-9_-]{43}$/.test(credential))
        throw new ApiError('INVALID_INPUT','An exact completion receipt is required.');
      return this.tabReply(b,maintenance,{completionHash:await digest(credential)});
    }
    if(path==='/internal/operation-diagnostics')return json(this.operationTrace.snapshot());
    if(path==='/internal/terminal-reconciliation'){
      const workspaceId=id(b.workspaceId);
      const {records,drainOnly}=this.terminalReconciliationStatus();
      return json({workspaceId,drainOnly,records:records.filter(row=>row.workspaceId===workspaceId)});
    }
    if (path === "/internal/sql-usage") return json(this.db.snapshotUsage());
    if (path === "/internal/migration") {
      maintenance.settled=true;
      if(b.action==='review-historical-holds')return json(await this.historicalHoldReview(b));
      const result=this.migrationAction(b);
      if(b.action==="step"||b.action==="resume") {
        try {await this.scheduleAlarm();}catch{console.error(JSON.stringify({kind:"workspace-migration-alarm-deferred"}));}
      }
      return json(result);
    }
    if (path.startsWith("/internal/") && !["/internal/status", "/internal/cancel"].includes(path) &&
        (path!=="/internal/recovery"||this.operations.journalReady)) this.expire();
    if (path === '/internal/settle-transition') {
      if (!this.operations.journalReady)
        throw new ApiError('TRANSITION_BLOCKED', 'Operation journal is preparing its authority.', 409);
      const transitionId = id(b.transitionId);
      const epoch = b.epoch;
      const generation = b.bindingRevision;
      const serial = b.serial;
      if (typeof epoch !== 'number' || !Number.isSafeInteger(epoch) || epoch < 0 ||
          typeof generation !== 'number' || !Number.isSafeInteger(generation) || generation < 0 ||
          typeof serial !== 'number' || !Number.isSafeInteger(serial) || serial < 1)
        throw new ApiError('INVALID_INPUT', 'Exact transition fence required.');
      this.db.transaction(() => {
        const prior = this.db.get<TransitionFence | undefined>('binding-transition/v2');
        if (prior && (prior.serial > serial || (prior.serial === serial &&
            (prior.id !== transitionId || prior.epoch !== epoch || prior.bindingRevision !== generation || (prior.aborted && b.abort !== true)))))
          throw new ApiError('TRANSITION_BLOCKED', 'A newer or different Workspace fence exists.', 409);
        if (!prior || prior.serial < serial)
          this.db.put('binding-transition/v2', { id: transitionId, bindingRevision: generation, epoch, serial });
      });
      this.db.transaction(() => {
        if (this.journal.leaseBlocked() || this.journal.holds() || this.journal.running())
          throw new ApiError('TRANSITION_BLOCKED', 'Workspace has an unsettled dispatch or held effect.', 409);
        for (let i = 0; i < MAX_QUEUED_WORKSPACE_OPERATIONS; i++) {
          const queued = this.journal.nextAdmitted();
          if (!queued) break;
          if (queued.dispatchAttempt)
            throw new ApiError('TRANSITION_BLOCKED', 'Dispatch outcome requires reconciliation.', 409);
          this.cancelUndispatched(queued, 'Workspace transition cancelled the undispatched operation.');
        }
      });
      await this.drainTerminalOutbox();
      if (this.journal.pendingExists() || this.journal.leaseBlocked() || this.journal.activeStats().length !== 0)
        throw new ApiError('TRANSITION_BLOCKED', 'Workspace has an unacknowledged terminal receipt or active operation.', 409);
      if (b.abort === true) this.db.transaction(() => {
        const fence = this.db.get<TransitionFence>('binding-transition/v2');
        if (fence?.id !== transitionId || fence.serial !== serial)
          throw new ApiError('TRANSITION_BLOCKED', 'Workspace fence changed before cancellation.', 409);
        this.db.put('binding-transition/v2', { ...fence, aborted: true });
      });
      maintenance.settled = true;
      return json({ settled: true });
    }
    if (path === "/internal/admit") {
      if(this.operations.blocked)throw new ApiError("GATEWAY_DEGRADED", "Operation migration is blocked; inspect storage-migration status and repair the recorded fixture before resuming.",503);
      let w = b.workspace as WorkspaceRecord;
      const l = this.db.get<Lease>("lease");
      let permissions=b.permissions as string[];
      let policyRevision=Number(b.policyRevision);
      // Reject a pre-cutover Worker request that reached this Durable Object
      // after v2 execution was enabled. Existing journal readers and terminal
      // acknowledgements remain independent of new admission.
      if (this.env.DEVELOPMENT_CONTRACT_V2_EXECUTION_ENABLED === 'true' && w.contractVersion !== 2)
        throw new ApiError('UPGRADE_REQUIRED', 'Legacy operation admission is retired.', 409);
      const tool = str(b.tool, "tool", 100), args = b.args as Record<string, unknown>;
      if (!args || typeof args !== "object" || Array.isArray(args))
        throw new ApiError("INVALID_INPUT", "Tool arguments required.");
      const props = b.props as AuthProps;
      const activityAdmission=this.env.CANONICAL_STORAGE_MODE==='prepare'||this.env.CANONICAL_STORAGE_MODE==='native';
      let target: string | undefined, operationKey: string | undefined, scope: string | undefined;
      let requestDigest: string | undefined;
      let keys: OperationKeys | undefined;
      const canonicalRequestDigest=()=>{
        try { return requestDigest??=versionedReceiptDigest([tool,args]); }
        catch { throw new ApiError('INVALID_INPUT','Operation arguments cannot be serialized as canonical JSON.'); }
      };
      const replay = () => {
        if (!keys || !scope || !operationKey) return undefined;
        const found = keys.get(scope, operationKey);
        if (!found) return undefined;
        const stored=found.canonicalDigest??found.digest;
        const expected=digestVersion(stored)===2?canonicalRequestDigest():operationReceiptDigest([tool,args]);
        if (stored !== expected)
          throw new ApiError('IDEMPOTENCY_CONFLICT', 'Operation key was used for a different request.', 409);
        const retained = this.operations.get('operation/' + found.operationId);
        if (!retained) return {contractVersion:2,target,operationKey,operationId:found.operationId,
          serverTimeMs:Date.now(),...(found.terminalReceipt?{...found.terminalReceipt,status:found.terminalReceipt.phase}:{}),
          resultAvailability:'EXPIRED',resultUnavailableReason:'SUMMARY_RETIRED',
          error: {code: 'RESULT_EXPIRED', message: 'Operation receipt retention expired. Do not replay the intent.'}};
        return this.summary(retained);
      };
      if (w.contractVersion === 2) {
        if (!w.binding || w.assignmentGeneration === undefined || w.bindingGeneration === undefined ||
            props.contractVersion !== 2)
          throw new ApiError('UPGRADE_REQUIRED', 'Matching v2 Grant required.', 409);
        target = encodeTarget({workspaceId: w.id, assignmentGeneration: w.assignmentGeneration, bindingGeneration: w.bindingGeneration});
        if (b.target !== target || w.connectorId !== b.agentId)
          throw new ApiError('STALE_TARGET', 'V2 admission lost its authorized Target.', 409);
        const selected = operationKeySchema.safeParse(b.operationKey);
        if (!selected.success) throw new ApiError('INVALID_INPUT', 'Canonical v2 operationKey required.');
        operationKey = selected.data;
        scope = keyScope(String(b.agentId), props.grantId, target);
        keys = this.keysV2;
        const existing = replay();
        if (existing) {
          if (await rpc(registry(this.env), '/internal/authorize', {
            props, agentId: b.agentId, target, permissions: b.requiredPermissions, resultAccess: true,
          })) return json(existing);
        }
        const currentAuthority=await rpc<{workspace:WorkspaceRecord;grant:{permissions:string[]};policyRevision:number}>(registry(this.env), '/internal/authorize', {
          props, agentId: b.agentId, target, permissions: b.requiredPermissions, mutating:b.mutating, tool,
          ...(activityAdmission?{admitting:true}:{}),
        });
        const current=currentAuthority.workspace;
        if(!current?.binding||current.id!==w.id||current.assignmentGeneration!==w.assignmentGeneration||
           current.bindingGeneration!==w.bindingGeneration||current.bindingRevision!==w.bindingRevision||
           current.epoch!==w.epoch||!Array.isArray(currentAuthority.grant?.permissions)||!Number.isSafeInteger(currentAuthority.policyRevision))
          throw new ApiError('STALE_TARGET','The current execution authority differs from the routed Binding.',409);
        w=current;
        permissions=currentAuthority.grant.permissions.filter(permission=>current.permissions.includes(permission));
        policyRevision=currentAuthority.policyRevision;
        if (l?.contractVersion !== 2 || l.assignmentGeneration !== w.assignmentGeneration ||
            l.bindingGeneration !== w.bindingGeneration)
          throw new ApiError('TAB_OFFLINE', 'A matching adapter lease is unavailable.', 503);
      } else if (props.contractVersion !== undefined || b.target !== undefined) {
        throw new ApiError('UPGRADE_REQUIRED', 'V2 admission requires an assigned Workspace.', 409);
      }
      if (!l || l.expiresAt <= Date.now() || l.epoch !== w.epoch || l.bindingRevision !== w.bindingRevision)
        throw new ApiError("TAB_OFFLINE", "Assigned editor is offline.", 503);
      if(activityAdmission&&w.contractVersion!==2)
        await rpc(registry(this.env),'/internal/authorize',{props,agentId:b.agentId,permissions:b.requiredPermissions,
          mutating:b.mutating,tool,admitting:true});
      if(operationKey)canonicalRequestDigest();
      const argsDigest=await digest(canonical(args));
      const createdAt=Date.now();
      const op: Operation = {
        operationId: crypto.randomUUID(),
        ...(target ? { target, operationKey, policyRevision,
          permissionRevision: w.permissionRevision ?? 1 } : {}),
        sequence: 0,
        argsDigest,
        ...(target?{argsCanonicalDigest:versionedReceiptDigest(args)}:{}),
        workspaceId: w.id,
        epoch: l.epoch,
        bindingRevision: w.bindingRevision,
        tabInstanceId: l.tabInstanceId,
        deadlineMs: createdAt + operationTimeoutMs(tool, args),
        tool,
        args,
        permissions,
        requiredPermissions: b.requiredPermissions as string[],
        mutating: b.mutating === true,
        props,
        agentId: String(b.agentId),
        traceId: crypto.randomUUID(),
        phase: "ADMITTED",
        createdAt,
        terminalNoticeVersion: 1,
      };
      const admission = this.db.transaction(() => {
        const existing = replay();
        if (existing) return {existing} as const;
        // Argument hashing yields. The initially observed lease cannot authorize
        // a commit after release, expiry, or a replacement document's claim.
        const current = this.db.get<Lease>("lease");
        if (!current || current.expiresAt <= Date.now() || current.workspaceId !== l.workspaceId ||
            current.epoch !== l.epoch || current.bindingRevision !== l.bindingRevision ||
            current.tabInstanceId !== l.tabInstanceId || current.secretHash !== l.secretHash)
          throw new ApiError("STALE_EPOCH", "Lease changed during admission.", 409);
        const fence = this.env.DEVELOPMENT_CONTRACT_V2_ENABLED === 'true' ? this.db.get<TransitionFence>('binding-transition/v2') : undefined;
        if (fence && !fence.aborted && fence.bindingRevision === w.bindingRevision)
          throw new ApiError('TRANSITION_BLOCKED', 'Workspace is fenced for a Binding change.', 409);
        const all = this.journal.activeStats();
        if (this.db.get(operatorRestoreKey))
          throw new ApiError('TRANSITION_BLOCKED', 'An Operator restore owns the Workspace writer reservation.', 409);
        // Each committed slot includes the versioned notice byte allowance.
        // Terminal commit converts that same reservation into pending delivery.
        const admissionCaps=this.journal.admissionCaps(all.length);
        if (admissionCaps.pendingFull)
          throw new ApiError(
            "QUOTA_EXCEEDED",
            "Terminal notice outbox is full; restore Registry communication before new work.",
            429,
          );
        if (admissionCaps.holdsFull)
          throw new ApiError(
            "QUOTA_EXCEEDED",
            "Unresolved-operation metadata budget reached; reconcile held operations.",
            429,
          );
        if (op.mutating && admissionCaps.holds) {
          if (op.target && op.tool === 'write' && (args.mode === 'commit' || args.mode === 'abort'))
            op.transferRecoveryOnly = true;
          else throw new ApiError('EFFECT_UNKNOWN', 'Workspace holds an unresolved effect.', 409);
        }
        // Retain the original version for in-flight admissions.
        if(target&&(b.effectPlanVersion===1||b.effectPlanVersion===2)){
          try {
            const hash=b.effectPlanVersion===2?(payload:string|Uint8Array)=>createHash('sha256').update(payload).digest('hex'):undefined;
            op.effectPlan=deriveEffectPlan({tool,args,target,epoch:op.epoch,permissions,
              recoveryOnly:op.transferRecoveryOnly},versionedReceiptDigest,hash,hash);
            op.effectPlanDigest=versionedReceiptDigest(op.effectPlan);
            op.effectRisk=effectRiskForPlan(op.effectPlan);
          } catch {
            throw new ApiError('INVALID_INPUT','Canonical effect planning failed before admission.');
          }
        }
        const active=all.filter(row=>row.executionSlot===1).length;
        if(active>MAX_ACTIVE_WORKSPACE_OPERATIONS)
          throw new ApiError('GATEWAY_DEGRADED','Workspace has overlapping dispatch state. Reconcile retained Operations.',503);
        if (all.length-active >= MAX_QUEUED_WORKSPACE_OPERATIONS)
          throw new ApiError(
            "QUEUE_FULL",
            "Workspace already has eight undispatched Operations.",
            429,
          );
        if(admissionCaps.holds&&this.journal.holdReservationsFull(op))
          throw new ApiError('QUOTA_EXCEEDED','Unresolved-operation slots are reserved for admitted operations.',429);
        if (
          all.reduce((n,o)=>n+o.argSize,0) +
            serializedBytes(JSON.stringify(args)) >
          ACTIVE_ARGUMENT_BYTES
        )
          throw new ApiError(
            "QUOTA_EXCEEDED",
            "Workspace queue byte budget exhausted.",
            429,
          );
        const retained = this.operations.payloadUsage();
        if (!retained) throw new ApiError("GATEWAY_DEGRADED", "Workspace payload accounting is being verified.", 503);
        if (retained.resultBytes + retained.lateBytes > RETAINED_RESULT_BYTES)
          throw new ApiError("QUOTA_EXCEEDED", "Workspace retained payloads exceed the byte budget. Await ordinary expiry or reconcile protected results.", 429);
        if(!this.operationEvidence.reserve(op.operationId,op.mutating))throw operationEvidenceCapacity();
        op.evidenceReserved=true;
        op.dispatchExposure='UNEXPOSED';
        const budget=reserveAdmission(this.db,admissionBudgetPolicy(this.env),op,()=>this.operations.budgetObligations(),Date.now(),()=>this.retainedCleanupSummary());
        if(budget)op.budgetReservation=budget.reservation;
        op.sequence = this.db.get<number>("sequence", 0) + 1;
        this.db.put("sequence", op.sequence);
        Object.assign(op,this.reserveTerminalDelivery());
        this.putOperation("operation/" + op.operationId, op);
        if (keys && scope && operationKey && requestDigest) {
          keys.add(scope, operationKey, operationReceiptDigest([tool,args]), op.operationId, op.createdAt, requestDigest);
          this.db.afterCommit(()=>{this.hasRetainedOperationKeys=true;});
        }
        this.db.afterCommit(()=>{maintenance.operationEffect=true;this.traceOperation(op,'ADMITTED',undefined,maintenance);});
        return {committedLease: current} as const;
      });
      if ('existing' in admission) {
        await rpc(registry(this.env), '/internal/authorize', {
          props, agentId: b.agentId, target, permissions: b.requiredPermissions, resultAccess: true,
        });
        return json(admission.existing);
      }
      // No await separates the transaction's current lease from this hint.
      try{this.push.notify(admission.committedLease);}catch{ /* A missed hint is recovered by authoritative heartbeat. */ }
      return json(this.summary(op));
    }
    if (path === "/internal/status" || path === "/internal/cancel") {
      let operationId: string;
      if (b.operationId === undefined && typeof b.operationKey === 'string') {
        const props = b.props as AuthProps | undefined;
        if (typeof b.agentId !== 'string' || typeof b.target !== 'string' || props?.contractVersion !== 2)
          throw new ApiError('NOT_FOUND', 'Operation not found in this scope.', 404);
        const found = this.keysV2?.get(keyScope(b.agentId, props.grantId, b.target), b.operationKey);
        if (!found) throw new ApiError('NOT_FOUND', 'Operation key was not retained for this scope.', 404);
        operationId = id(found.operationId);
      } else {
        operationId = id(b.operationId);
      }
      const props=b.props as AuthProps|undefined;
      const key='operation/'+operationId;
      const exact=typeof b.agentId==='string'&&typeof b.workspaceId==='string'&&typeof b.target==='string'&&props?.contractVersion===2
        ? {agentId:b.agentId,workspaceId:b.workspaceId,target:b.target,props}:undefined;
      const policy=exact?this.operations.scopedResultAuthority(key,exact.workspaceId,exact.agentId,exact.target,exact.props.grantId):undefined;
      let authorizedBindingRevision: number|undefined;
      if(exact){
        if(!policy)throw new ApiError('NOT_FOUND','Operation not found in this scope.',404);
        authorizedBindingRevision=await this.authorizeScopedResult({...exact,...policy},b);
      }
      let op=this.operations.get(key);
      if (
        !op ||
        op.workspaceId !== b.workspaceId ||
        (op.target && typeof b.agentId === 'string' && b.target !== op.target) ||
        (!op.target && b.target !== undefined) ||
        (b.bindingRevision !== undefined &&
          op.bindingRevision !== b.bindingRevision) ||
        (b.agentId !== undefined && op.agentId !== b.agentId) ||
        (!!exact&&(!policy||op.props?.contractVersion!==2||op.props.grantId!==exact.props.grantId||
          op.bindingRevision!==policy.bindingRevision||canonical(op.requiredPermissions)!==canonical(policy.requiredPermissions)))
      )
        throw new ApiError(
          "NOT_FOUND",
          "Operation not found in this Workspace.",
          404,
        );
      const scoped = !!op.target && typeof b.agentId === 'string';
      if (scoped&&!exact) {
        authorizedBindingRevision = await this.authorizeScopedResult(op, b);
        const current = this.operations.get('operation/' + operationId);
        if (!current || current.props.grantId !== op.props.grantId || current.target !== op.target)
          throw new ApiError('NOT_FOUND', 'Operation not found in this scope.', 404);
        op = current;
      }
      maintenance.operation=op;
      if(b.waitMs!==undefined&&(!scoped||path!=='/internal/status'||
          !Number.isInteger(b.waitMs)||Number(b.waitMs)<0||Number(b.waitMs)>10000))
        throw new ApiError('INVALID_INPUT','Invalid scoped delivery wait.');
      const waitMs=Number(b.waitMs??0);
      if(waitMs>0&&!op.terminalAt&&!op.cancelRequested&&!this.operationExpired(op)&&
          (!op.dispatchAttempt||op.dispatchAttempt.reconcileAt>Date.now())) {
        const original=op;
        const end=Math.min(Date.now()+waitMs,op.deadlineMs,op.dispatchAttempt?.reconcileAt??Infinity);
        await this.deliveryWaiters.wait(operationId,end-Date.now(),request.signal,()=>{
          const current=this.operations.get('operation/'+operationId);
          return !current||!!current.terminalAt||!!current.cancelRequested;
        });
        // No authority cached across the wait, including a capacity fallback
        // or disconnect. Recheck the original Grant before any projection.
        authorizedBindingRevision=await this.authorizeScopedResult(original,b);
        const current=this.operations.get('operation/'+operationId);
        if(!current||current.props.grantId!==original.props.grantId||current.target!==original.target||
            current.bindingRevision!==original.bindingRevision)
          throw new ApiError('NOT_FOUND','Operation not found in this scope.',404);
        op=current;
      }
      const authorizedOperation = op;
      // Ordinary status has no history maintenance dependency. Only this
      // operation's exact deadline/result TTL may change its canonical state.
      if (this.db.transaction(() => this.expireOperation(authorizedOperation, Date.now(), false, maintenance)))
        throw new ApiError("NOT_FOUND", "Operation retention expired.", 404);
      if (path === "/internal/cancel") {
        if (definitelyUnexposed(op) && (!op.dispatchAttempt || !scoped || op.dispatchBlockedReason==='UNRESOLVED_EFFECT')) {
          this.db.transaction(() => this.cancelUndispatched(authorizedOperation, 'Queued operation cancelled before dispatch.'));
          maintenance.operationEffect=true;
        } else if (!op.terminalAt && scoped) {
          op.cancelRequested = true;
          this.putOperation('operation/' + operationId, op);
          maintenance.operationEffect=true;
        } else if (!op.terminalAt)
          throw new ApiError(
            "EFFECT_UNKNOWN",
            "Dispatched operation cannot be claimed cancelled. Reconcile its result.",
            409,
          );
      }
      const summary = this.summary(op);
      // A pending receipt still gets the normal durable retry path. Clean
      // active/already-notified status reads do not enumerate outbox/history.
      maintenance.settled = !op.terminalAt || op.terminalNotified === true;
      let data: unknown = summary;
      // Source, text, compute and ordinary cancellation status need no async
      // image hydration. After the first fresh scoped authorization there is
      // no await before serialization, hence no opportunity for a concurrent
      // Registry revocation. Never omit the second check if async image I/O
      // could occur. Image tools preserve the existing post-hydration fence.
      // Status/cancel no longer performs a duplicate Worker-side Registry
      // read. Hydrate images using the binding revision from this operation's
      // already-fresh Registry authorization, preserving both the image's
      // binding fence and the post-hydration revocation check. Legacy callers
      // retain their explicit bindingRevision.
      const imageBindingRevision = authorizedBindingRevision ??
        (typeof b.bindingRevision === 'number' ? b.bindingRevision : undefined);
      const mightHydrateImage = (path === '/internal/status'||(scoped&&!!op.terminalAt)) &&
        typeof b.agentId === 'string' && imageBindingRevision !== undefined &&
        (isImageTransferTool(op.tool)||hasBatchImageResults(summary));
      if (mightHydrateImage) {
        try {
          data = await this.images.hydrate(summary, {workspaceId: op.workspaceId, operationId,
            agentId: b.agentId as string, bindingRevision: imageBindingRevision});
        } catch (error) {
          if (!scoped) throw error;
          const code = error instanceof ApiError ? error.code : undefined;
          data = omitDevelopmentResult(summary,
            code === 'RESULT_EXPIRED' ? 'EXPIRED' : code === 'LIMIT_EXCEEDED' ? 'TOO_LARGE' : 'UNAVAILABLE');
        }
      }
      if (scoped && mightHydrateImage) await this.authorizeScopedResult(op, b);
      if(scoped&&op.terminalAt)this.traceOperation(op,'TERMINAL_PROJECTED',undefined,maintenance);
      return json(data);
    }
    // Admin-only read-only diagnostic path. Exposed by the top-level Worker
    // only after its regular Registry admin authentication succeeds. Never
    // disclose lease secrets, request arguments, provider content or tokens.
    if (path === "/internal/recovery") {
      const workspaceId = id(b.workspaceId);
      if(b.operationId!==undefined||b.receiptDigest!==undefined){
        const operationId=id(b.operationId),receiptDigest=b.receiptDigest;
        if(typeof receiptDigest!=='string'||!/^(v2:)?[a-f0-9]{64}$/.test(receiptDigest))
          throw new ApiError('INVALID_INPUT','An exact late receipt digest is required.');
        const op=this.operations.get('operation/'+operationId);
        const entry=op?.workspaceId===workspaceId&&op.lateEvidenceTracked
          ?this.operationEvidence.readAcknowledgedEntry(operationId,receiptDigest,this.lateEvidenceScope(op),op.lateObservation):undefined;
        if(!entry)throw new ApiError('NOT_FOUND','Late receipt is unavailable in this Workspace.',404);
        return json({workspaceId,operationId,epoch:op!.epoch,bindingRevision:op!.bindingRevision,...entry});
      }
      const current = this.db.get<Lease>("lease");
      const now = Date.now();
      const active = current && current.workspaceId === workspaceId && current.expiresAt > now
        ? {epoch:current.epoch,bindingRevision:current.bindingRevision,expiresAt:current.expiresAt}
        : null;
      const claiming = this.db.get<{expiresAt:number}>("claiming");
      const pendingClaimUntil = claiming && claiming.expiresAt > now ? claiming.expiresAt : null;
      const operations = (this.operations.journalReady?this.journal.leaseBlockers():[])
        .filter(op=>op.workspaceId === workspaceId)
        .sort((a,z)=>a.createdAt-z.createdAt)
        .slice(0,128)
        .map(op=>({
          operationId:op.operationId,tool:op.tool,phase:op.phase,
          epoch:op.epoch,bindingRevision:op.bindingRevision,
          createdAt:op.createdAt,deadlineMs:op.deadlineMs,
          terminalAt:op.terminalAt??null,
          resolvable:blocksNewMutation(op),
          ...(op.lateEvidenceTracked?{lateEvidence:this.operationEvidence.read(op.operationId).observations.length}:{}),
        }));
      let budget:ReturnType<typeof admissionBudgetSnapshot>;
      try{budget=admissionBudgetSnapshot(this.db,admissionBudgetPolicy(this.env));}
      catch{budget={enabled:this.env.ADMISSION_BUDGET_ENABLED==="true",known:false,scope:"workspace",reason:"ACCOUNTING_UNAVAILABLE"};}
      return json({schemaVersion:1,workspaceId,observedAt:now,admissionBudget:budget,
        activeLease:active,pendingClaimUntil,blockingOperations:operations,
        storageMigration:this.operations.progress(),storagePreparing:!this.operations.journalReady,
        blockingOperationsKnown:this.operations.journalReady,
        leaseClaimAvailable:this.operations.journalReady&&!active&&!pendingClaimUntil&&!operations.length,
        action: !this.operations.journalReady ? 'WAIT_FOR_STORAGE' : operations.some(op=>op.resolvable) ? 'RECONCILE' :
          operations.length ? 'WAIT_FOR_TERMINAL' :
          active||pendingClaimUntil ? 'WAIT_FOR_LEASE' : 'RECONNECT',
      });
    }
    if (path === "/api/v1/tab/claim") {
      const workspaceId = id(b.workspaceId),
        tabInstanceId = id(b.tabInstanceId),
        credential = bearer(request);
      if (b.adapterVersion !== "1" && b.adapterVersion !== "2")
        throw new ApiError("INCOMPATIBLE_VERSION", "Unsupported adapter protocol version.", 409);
      if(b.segmentActionVersion!==undefined&&(b.segmentActionVersion!==2||b.adapterVersion!=='2'))
        throw new ApiError('INCOMPATIBLE_VERSION','Unsupported browser segment action contract.',409);
      if(b.captureFlightVersion!==undefined&&(b.captureFlightVersion!==1||b.segmentActionVersion!==2))
        throw new ApiError('INCOMPATIBLE_VERSION','Unsupported browser capture flight contract.',409);
      if(b.previewIntentVersion!==undefined&&(b.previewIntentVersion!==1||b.segmentActionVersion!==2))
        throw new ApiError('INCOMPATIBLE_VERSION','Unsupported browser preview intent contract.',409);
      if(b.filePublicationVersion!==undefined&&(b.filePublicationVersion!==1||b.segmentActionVersion!==2))
        throw new ApiError('INCOMPATIBLE_VERSION','Unsupported browser file publication contract.',409);
      if(b.resultPublicationVersion!==undefined&&(b.resultPublicationVersion!==1||b.filePublicationVersion!==1))
        throw new ApiError('INCOMPATIBLE_VERSION','Unsupported browser result publication contract.',409);
      if(b.rootPublicationFenceVersion!==undefined&&(b.rootPublicationFenceVersion!==1||b.segmentActionVersion!==2||b.clientKind!=='firefox-xpi'))
        throw new ApiError('INCOMPATIBLE_VERSION','Unsupported browser root publication fence.',409);
      if(b.terminalAckVersion!==undefined&&(b.terminalAckVersion!==1||b.adapterVersion!=='2'))
        throw new ApiError('INCOMPATIBLE_VERSION','Unsupported browser terminal acknowledgment contract.',409);
      if(b.completionReceiptVersion!==undefined&&(b.completionReceiptVersion!==1||b.adapterVersion!=='2'||
        b.clientKind!=='firefox-xpi'||b.terminalAckVersion!==1))
        throw new ApiError('INCOMPATIBLE_VERSION','Scoped completion requires the Firefox writer and exact terminal acknowledgement.',409);
      let incomingKind:BrowserWriterKind;
      try { incomingKind=writerKind(b.clientKind); }
      catch { throw new ApiError("INVALID_INPUT","Unknown browser writer kind.",400); }
      if(incomingKind==="firefox-xpi"&&b.adapterVersion!=="2")
        throw new ApiError("INCOMPATIBLE_VERSION",
          "Firefox XPI requires v2 lease and storage fencing.",409);
      // Authenticate installation and binding before writing a claim guard or
      // running expiry. Recheck local ownership after the asynchronous RPC.
      const approved = await rpc<{
        workspace: WorkspaceRecord;
        credentialEpoch: number;
      }>(registry(this.env), "/internal/claim", {
        workspaceId,
        binding: b.binding,
        credential,
        adapterVersion: b.adapterVersion,
        clientKind:incomingKind,
      });
      const guard = crypto.randomUUID();
      this.db.transaction(() => {
        this.expire();
        const current = this.db.get<Lease>("lease");
        if(this.journal.leaseBlocked())
          throw new ApiError("EFFECT_UNKNOWN","Previous document has an unresolved operation. Reconciliation required before reconnect.",409);
        if (current && current.expiresAt > Date.now()) {
          if(!canSupersedeLiveBrowserLease(incomingKind,
              current.clientKind??"legacy",approved.workspace.contractVersion===2,
              current.bindingRevision,approved.workspace.bindingRevision))
            throw new ApiError("TAB_BUSY","Another document has an active lease.",409);
          this.db.put('retired/' + current.epoch + '/' + current.tabInstanceId, current);
          this.db.delete('lease');
        }
        const claiming = this.db.get<{ expiresAt: number }>("claiming");
        if(claiming&&claiming.expiresAt>Date.now())
          throw new ApiError("TAB_BUSY","Lease claim already in progress.",409);
        this.db.put("claiming",{guard,expiresAt:Date.now()+30000});
      });
      try {
        const fresh = await rpc<{ epoch: number }>(
          registry(this.env),
          "/internal/epoch",
          { workspaceId, expectedEpoch: approved.workspace.epoch,
            expectedBindingRevision: approved.workspace.bindingRevision },
        );
        const secret = randomSecret(),
          secretHash = await digest(secret);
        const l: Lease = {
          workspaceId,
          ...(approved.workspace.contractVersion === 2 ? {
            contractVersion: 2, assignmentGeneration: approved.workspace.assignmentGeneration,
            bindingGeneration: approved.workspace.bindingGeneration,
            ...(b.segmentActionVersion===2?{segmentActionVersion:2 as const}:{}),
            ...(b.captureFlightVersion===1?{captureFlightVersion:1 as const}:{}),
            ...(b.previewIntentVersion===1?{previewIntentVersion:1 as const}:{}),
            ...(b.filePublicationVersion===1?{filePublicationVersion:1 as const}:{}),
            ...(b.resultPublicationVersion===1?{resultPublicationVersion:1 as const}:{}),
            ...(b.rootPublicationFenceVersion===1?{rootPublicationFenceVersion:1 as const}:{}),
            ...(b.terminalAckVersion===1?{terminalAckVersion:1 as const}:{}),
            ...(b.completionReceiptVersion===1?{completionReceiptVersion:1 as const}:{}),
          } : {}),
          epoch: fresh.epoch,
          bindingRevision: approved.workspace.bindingRevision,
          tabInstanceId,
          secretHash,
          ...(incomingKind==="firefox-xpi"?{clientKind:"firefox-xpi" as const}:{}),
          claimedAt: Date.now(),
          expiresAt: Date.now() + 180000,
          credentialEpoch: approved.credentialEpoch,
          permissions: approved.workspace.permissions,
        };
        this.db.transaction(() => {
          const claim=this.db.get<{guard:string;expiresAt:number}>("claiming");
          if(claim?.guard!==guard||claim.expiresAt<=Date.now())
            throw new ApiError("STALE_EPOCH","Claim was superseded or expired.",409);
          this.db.put("lease", l);
          this.db.delete("claiming");
        });
        this.push.close();
        return json({
          workspaceId,
          ...(l.contractVersion === 2 ? { contractVersion: 2,
            connectorId: approved.workspace.connectorId, assignmentGeneration: l.assignmentGeneration,
            bindingGeneration: l.bindingGeneration, installationId: approved.workspace.binding?.browserInstallationId,
            generatorId: approved.workspace.binding?.generatorId, draftId: approved.workspace.binding?.draftId,
            ...(l.segmentActionVersion===2?{segmentActionVersion:2}:{}),
            ...(l.captureFlightVersion===1?{captureFlightVersion:1}:{}),
            ...(l.previewIntentVersion===1?{previewIntentVersion:1}:{}),
            ...(l.filePublicationVersion===1?{filePublicationVersion:1}:{}),
            ...(l.resultPublicationVersion===1?{resultPublicationVersion:1}:{}),
            ...(l.rootPublicationFenceVersion===1?{rootPublicationFenceVersion:1}:{}),
            ...(l.terminalAckVersion===1?{terminalAckVersion:1}:{}),
            ...(l.completionReceiptVersion===1?{completionReceiptVersion:1}:{}),
          } : {}),
          ...(this.push.enabled?{notifications:{version:1}}:{}),
          epoch: l.epoch,
          bindingRevision: l.bindingRevision,
          tabInstanceId,
          leaseCredential: secret,
          ...(incomingKind==="firefox-xpi"?{xpiWriterExclusionVersion:1}:{}),
          expiresAt: l.expiresAt,
          permissions: l.permissions,
        });
      } catch (error) {
        this.db.transaction(()=>{
          if(this.db.get<{guard:string}>("claiming")?.guard===guard)this.db.delete("claiming");
        });
        throw error;
      }
    }
    if (path === "/internal/resolve") {
      const resolution=b.resolution as Record<string,unknown>|null|undefined;
      if(!resolution||resolution.resolvedByOperator!==true||!Number.isSafeInteger(resolution.timestamp)||
        resolution.epoch!==b.epoch||resolution.bindingRevision!==b.bindingRevision)
        throw new ApiError('APPROVAL_REQUIRED','An original Registry resolution is required.',409);
      const key='operation/'+id(b.operationId);
      const op=this.db.transaction(()=>{
        const currentOp=this.operations.get(key);
        if(!currentOp||currentOp.workspaceId!==b.workspaceId||currentOp.epoch!==b.epoch||
          currentOp.bindingRevision!==b.bindingRevision||!['UNKNOWN','PARTIAL'].includes(currentOp.phase))
          throw new ApiError('APPROVAL_REQUIRED','Exact unresolved operation, epoch and binding required.',409);
        if(currentOp.resolution){
          if(canonical(currentOp.resolution)!==canonical(resolution))
            throw new ApiError('CONFLICT','A different original resolution is already retained.',409);
        }else{
          currentOp.resolution=resolution;
          if(currentOp.evidenceReserved)this.operationEvidence.resolve(currentOp.operationId);
          this.putOperation(key,currentOp);
        }
        if(currentOp.tool===operatorRestoreTool&&this.db.get(operatorRestoreKey)===currentOp.operationId)
          this.db.delete(operatorRestoreKey);
        const current = this.db.get<Lease>("lease");
        if(current&&current.workspaceId===currentOp.workspaceId&&current.epoch===currentOp.epoch&&
          current.bindingRevision===currentOp.bindingRevision&&current.tabInstanceId===currentOp.tabInstanceId){
          this.db.put(
            "retired/" + current.epoch + "/" + current.tabInstanceId,
            current,
          );
          this.db.delete("lease");
          this.db.afterCommit(()=>this.push.close());
        }
        return currentOp;
      });
      return json(this.summary(op));
    }
    // Hash asynchronously before reading and validating the current lease.
    // There is no asynchronous gap between the validated read and poll renewal.
    const release = path === '/api/v1/tab/release';
    const l = this.lease(
      await digest(bearer(request)),
      b,
      release || path === "/api/v1/tab/reply" && b.phase !== "RUNNING",
    );
    if(release){
      const current=this.db.get<Lease>('lease');
      // The exact retained lease can confirm a lost release response without
      // touching a replacement lease or its connection.
      if(!current||current.epoch!==l.epoch||current.tabInstanceId!==l.tabInstanceId||current.secretHash!==l.secretHash){
        maintenance.settled=true;
        return json({ok:true});
      }
      this.db.transaction(()=>{
        this.expire();
        this.db.put('retired/'+l.epoch+'/'+l.tabInstanceId,l);
        this.db.delete('lease');
      });
      this.push.close();
      return json({ok:true});
    }
    if(path==="/api/v1/tab/storage-scope"){
      // Privileged extension IDB authorization only. Do NOT renew the lease,
      // run expiration/cleanup, read unrelated operation history, or dispatch
      // work. The browser client repeats this fresh Registry proof after
      // every asynchronous local storage effect.
      maintenance.settled=true;
      if(l.contractVersion!==2 || l.clientKind!=="firefox-xpi")
        throw new ApiError("UPGRADE_REQUIRED",
          "Only the exact single-XPI v2 writer may request scoped storage authority.",409);
      if(b.operationJournal!==undefined){
        // Fixed control-plane proof: no source bytes, receipt contents,
        // dispatch, renewal, or caller-selected permission ceiling.
        if(Object.keys(b).some(k=>!['workspaceId','epoch','tabInstanceId','operationJournal'].includes(k))||
          !isCanonicalUuid(b.operationJournal))
          throw new ApiError('INVALID_INPUT','Exact operation journal identity required.');
        const operationId=id(b.operationJournal);
        const eligible=(o:Operation|undefined):o is Operation=>!!o&&
          o.target===encodeTarget({workspaceId:l.workspaceId,assignmentGeneration:l.assignmentGeneration!,bindingGeneration:l.bindingGeneration!})&&
          o.workspaceId===l.workspaceId&&o.epoch===l.epoch&&o.tabInstanceId===l.tabInstanceId&&
          o.bindingRevision===l.bindingRevision&&o.props.contractVersion===2&&
          (['DISPATCHED','RUNNING'].includes(o.phase)&&o.deadlineMs+600_000>Date.now()||
           ['SUCCEEDED','REJECTED','CANCELLED','UNKNOWN','PARTIAL'].includes(o.phase)&&o.terminalAt!==undefined&&
           o.terminalAt+600_000>Date.now()&&!!o.terminalResultDigest);
        const op=this.operations.get('operation/'+operationId);
        if(!eligible(op))throw new ApiError('SCOPE_DENIED','No exact authorized operation journal.',403);
        // Recording a late local terminal observation is not permission to
        // progress execution. Preserve evidence after cancellation/deadline
        // while the original Grant, exact lease and scope remain valid.
        const mayProgress=(o:Operation)=>['DISPATCHED','RUNNING'].includes(o.phase)&&
          !o.cancelRequested&&!this.operationExpired(o);
        const phase=op.phase,terminalDigest=op.terminalResultDigest??null,progress=mayProgress(op);
        const proof=await rpc<{operationId:string;grantId:string;storageScope:unknown;permissions:string[];
          computeSegment?:unknown;computeSeal?:unknown;segmentWindow?:unknown;writeAuthority?:boolean;writeSegment?:unknown;writeSeal?:unknown;rootSegment?:unknown}>(registry(this.env),
          '/internal/v2/operation-journal-proof',{props:op.props,agentId:op.agentId,target:op.target,
            operationId,phase,epoch:l.epoch,bindingRevision:l.bindingRevision,credentialEpoch:l.credentialEpoch,
            permissions:op.requiredPermissions,mutating:op.mutating,tool:op.tool});
        const active=this.db.get<Lease>('lease'),current=this.operations.get('operation/'+operationId);
        if(!active||active.secretHash!==l.secretHash||active.epoch!==l.epoch||
          active.tabInstanceId!==l.tabInstanceId||active.expiresAt<=Date.now()||
          !eligible(current)||current.phase!==phase||(current.terminalResultDigest??null)!==terminalDigest||
          current.terminalCanonicalDigest!==op.terminalCanonicalDigest||current.argsCanonicalDigest!==op.argsCanonicalDigest||mayProgress(current)!==progress||
          proof.operationId!==operationId||proof.grantId!==op.props.grantId)
          throw new ApiError('REVOKED','Operation journal authority changed.',403);
        const expiresAt=Math.min(active.expiresAt,Date.now()+5000,
          current.terminalAt===undefined?current.deadlineMs+(progress?0:600_000):current.terminalAt+600_000);
        const {computeSegment,computeSeal,segmentWindow,writeAuthority,writeSegment,writeSeal,rootSegment,...journalProof}=proof;
        const segment=segmentRequestSchema.safeParse(computeSegment);
        const seal=stagedPublicationSealSchema.safeParse(computeSeal);
        const window=segmentWindowSchema.safeParse(segmentWindow);
        const publicationWindow=op.segmentActionVersion===2&&window.success&&window.data.expiresAt<=op.deadlineMs
          ?window.data:undefined;
        const computePublication=progress&&phase==='RUNNING'&&['execute_js','batch'].includes(op.tool)&&op.mutating&&
          !op.transferRecoveryOnly&&current.argsDigest===op.argsDigest&&
          ['COMPUTE','WRITE_SOURCE'].every(p=>op.requiredPermissions.includes(p)&&proof.permissions.includes(p))&&
          !proof.permissions.includes('READ_SOURCE')&&segment.success&&
          (segment.data.kind==='read-view'||segment.data.kind==='source-publication'&&
            (op.segmentActionVersion!==2||publicationWindow&&seal.success&&seal.data.planDigest===op.effectPlanDigest))
          ?{argsDigest:op.argsDigest,segment:segment.data,...(seal.success?{seal:seal.data}:{}),
            ...(op.segmentActionVersion===2?{prestage:true}:{}),
            ...(segment.data.kind==='source-publication'&&publicationWindow?{window:publicationWindow}:{})}:undefined;
        const parsedWriteSeg=segmentRequestSchema.safeParse(writeSegment);
        const resultSeal=stagedPublicationSealSchema.safeParse(writeSeal);
        const writePublication=progress&&phase==='RUNNING'&&['page_eval','fetch_url','fetch_generator','batch'].includes(op.tool)&&op.mutating&&
          !op.transferRecoveryOnly&&current.argsDigest===op.argsDigest&&writeAuthority===true&&
          op.requiredPermissions.includes('WRITE_SOURCE')&&proof.permissions.includes('WRITE_SOURCE')&&
          !proof.permissions.includes('READ_SOURCE')&&
          (writeSegment===undefined||(parsedWriteSeg.success&&
            ['preview-effect','public-get','public-post','source-publication'].includes(parsedWriteSeg.data.kind)&&
            (parsedWriteSeg.data.kind!=='source-publication'||op.segmentActionVersion!==2||publicationWindow)))
          ?{argsDigest:op.argsDigest,segment:parsedWriteSeg.success?parsedWriteSeg.data:null,
            ...(parsedWriteSeg.data?.kind==='source-publication'&&publicationWindow?{window:publicationWindow}:{}),
            ...(op.resultPublicationVersion===1?{resultPublication:true,
              ...(parsedWriteSeg.data?.kind==='source-publication'&&resultSeal.success&&resultSeal.data.planDigest===op.effectPlanDigest
                ?{seal:resultSeal.data}:{})}:{})}:undefined;
        const root=segmentRequestSchema.safeParse(rootSegment);
        const rootPublication=l.rootPublicationFenceVersion===1&&progress&&phase==='RUNNING'&&op.mutating&&
          !op.transferRecoveryOnly&&root.success&&root.data.kind==='source-publication'&&publicationWindow
          ?{operationId,segment:root.data,window:publicationWindow}:undefined;
        const commitTransferId=progress&&current.args?.mode==='commit'&&isCanonicalUuid(current.args.transferId)
          ?current.args.transferId:undefined;
        return json({...journalProof,phase,tool:op.tool,deadlineMs:op.deadlineMs,terminalDigest,mayProgress:progress,expiresAt,
          ...(l.rootPublicationFenceVersion===1?{rootPublicationFenceVersion:1}:{}),
          ...(rootPublication?{rootPublication,rootPublicationObservedAt:Date.now()}:{}),
          ...(op.argsCanonicalDigest?{argsCanonicalDigest:op.argsCanonicalDigest}:{}),
          ...(op.terminalCanonicalDigest?{terminalCanonicalDigest:op.terminalCanonicalDigest}:{}),
          ...(computePublication?{computePublication}:{}),
          ...(writePublication?{writePublication}:{}),
          ...(op.tool==='write'&&op.operationKey?{staging:{argsDigest:op.argsDigest,operationKey:op.operationKey,
            recoveryOnly:op.transferRecoveryOnly===true,...(commitTransferId?{commitTransferId}:{})}}:{})});
      }
      if(b.capture!==undefined){
        // A claim fences one acquisition. Verification never consumes another
        // segment, renews the lease or exposes source or operation results.
        if(Object.keys(b).some(k=>!['workspaceId','epoch','tabInstanceId','capture'].includes(k)))
          throw new ApiError('INVALID_INPUT','Exact capture proof required.');
        const parsed=captureProofSchema.safeParse(b.capture);
        if(!parsed.success)throw new ApiError('INVALID_INPUT','Invalid capture proof.');
        const {scope,flight}=parsed.data;
        const op=this.operations.get('operation/'+id(scope.operationId));
        const captureExpired=captureElapsedDeadline(scope.deadlineMs);
        const running=(o:Operation|undefined)=>!!o&&o.phase==='RUNNING'&&!o.cancelRequested&&!o.transferRecoveryOnly&&
          o.workspaceId===l.workspaceId&&o.epoch===l.epoch&&o.tabInstanceId===l.tabInstanceId&&
          o.target===scope.target&&o.agentId===scope.connectorId&&o.props.grantId===scope.grantId&&
          o.bindingRevision===scope.bindingRevision&&o.policyRevision===scope.policyRevision&&
          o.permissionRevision===scope.permissionRevision&&o.deadlineMs>=scope.deadlineMs&&!captureExpired()&&!this.operationExpired(o)&&
          (o.tool==='capture_page_image'||o.tool==='batch')&&
          ['PREVIEW_CONTROL','CAPTURE_PREVIEW'].every(p=>o.requiredPermissions.includes(p));
        if(!running(op)||!!flight!==(op?.captureFlightVersion===1)||scope.workspaceId!==l.workspaceId||scope.epoch!==l.epoch||
          scope.tabInstanceId!==l.tabInstanceId||scope.assignmentGeneration!==l.assignmentGeneration||
          scope.bindingGeneration!==l.bindingGeneration||scope.bindingRevision!==l.bindingRevision)
          throw new ApiError('SCOPE_DENIED','Capture has no current running operation.',403);
        const proof=await rpc<{operationId:string;digest:string;expiresAt:number;flightId?:string;segmentSequence?:number}>(registry(this.env),
          '/internal/v2/capture-proof',{props:op!.props,agentId:op!.agentId,target:op!.target,capture:parsed.data});
        const active=this.db.get<Lease>('lease');
        if(!active||active.secretHash!==l.secretHash||active.epoch!==l.epoch||active.tabInstanceId!==l.tabInstanceId||
          active.expiresAt<=Date.now()||!running(this.operations.get('operation/'+scope.operationId))||
          proof.operationId!==scope.operationId||proof.expiresAt<=Date.now()||proof.expiresAt>scope.deadlineMs||
          flight&&(proof.flightId!==flight.id||proof.segmentSequence!==flight.sequence))
          throw new ApiError('REVOKED','Capture operation changed during authorization.',403);
        return json(proof);
      }
      const valid=await rpc<{
        permissions:string[];
        storageScope?:{
          workspaceId:string;connectorId:string|null;
          assignmentGeneration:number;bindingGeneration:number;bindingRevision:number;
          epoch:number;installationId:string;generatorId:string;draftId:string;
        };
      }>(registry(this.env),"/internal/lease-check",{
        workspaceId:l.workspaceId,epoch:l.epoch,
        bindingRevision:l.bindingRevision,credentialEpoch:l.credentialEpoch,
        adapterVersion:"2",
      });
      const current=this.db.get<Lease>("lease");
      if(!current||current.contractVersion!==2||
         current.clientKind!=="firefox-xpi" ||
         current.workspaceId!==l.workspaceId||current.epoch!==l.epoch||
         current.bindingRevision!==l.bindingRevision||
         current.tabInstanceId!==l.tabInstanceId||
         current.secretHash!==l.secretHash||current.expiresAt<=Date.now() ||
         !valid.storageScope ||
         valid.storageScope.workspaceId!==current.workspaceId||
         valid.storageScope.epoch!==current.epoch||
         valid.storageScope.bindingRevision!==current.bindingRevision||
         valid.storageScope.assignmentGeneration!==current.assignmentGeneration||
         valid.storageScope.bindingGeneration!==current.bindingGeneration)
        throw new ApiError("REVOKED",
          "Current XPI writer or Registry Binding changed during storage authorization.",403);
      return json({expiresAt:Math.min(current.expiresAt,Date.now()+10000),
        permissions:valid.permissions,storageScope:valid.storageScope,
        ...(current.rootPublicationFenceVersion===1?{rootPublicationFenceVersion:1}:{})});
    }
    if(path==="/api/v1/tab/ticket"){maintenance.settled=true;return json(await this.push.issue(l));}
    // V2 browser receipts are bound to exactly one operation. Global
    // expiration/GC is handled by the durable alarm, polling and heartbeat.
    // For both RUNNING and terminal replies, expire the *exact* operation
    // synchronously under its canonical transaction below. This prevents
    // unrelated index scans without changing a late/expired effect's state.
    // Legacy receipts retain the original maintenance path.
    const directV2Reply=path==="/api/v1/tab/reply" && l.contractVersion===2;
    if (path !== "/api/v1/tab/poll" && !directV2Reply) this.expire();
    if (path === '/api/v1/tab/operator-restore')
      return this.operatorRestore(b, l);
    if (path === "/api/v1/tab/image")
      return json(await this.images.handle(b, l));
    if (path === "/api/v1/tab/heartbeat") {
      let valid:{permissions:string[];storageScope?:{
        workspaceId:string;connectorId:string|null;
        assignmentGeneration:number;bindingGeneration:number;bindingRevision:number;
        epoch:number;installationId:string;generatorId:string;draftId:string;
      }};
      try {valid = await rpc<{ permissions: string[] }>(
        registry(this.env),
        "/internal/lease-check",
        {
          workspaceId: l.workspaceId,
          epoch: l.epoch,
          bindingRevision: l.bindingRevision,
          credentialEpoch: l.credentialEpoch,
          ...(l.contractVersion === 2 ? { adapterVersion: '2', dirty: b.dirty, capabilities:b.capabilities } : {}),
        },
      );}catch(error){
        const active=this.db.get<Lease>("lease");
        if(active&&active.epoch===l.epoch&&active.bindingRevision===l.bindingRevision&&active.tabInstanceId===l.tabInstanceId&&active.secretHash===l.secretHash)this.push.close();
        throw error;
      }
      const current = this.db.get<Lease>("lease");
      if (
        !current ||
        current.epoch !== l.epoch ||
        current.tabInstanceId !== l.tabInstanceId || current.bindingRevision !== l.bindingRevision ||
        current.secretHash !== l.secretHash || current.expiresAt <= Date.now()
      )
        throw new ApiError("STALE_EPOCH", "Lease changed during renewal.", 409);
      const permissionsChanged = canonical(current.permissions) !== canonical(valid.permissions);
      const renewalDue = current.expiresAt - Date.now() <= 120000;
      if (renewalDue) current.expiresAt = Date.now() + 180000;
      current.permissions = valid.permissions;
      if (renewalDue || permissionsChanged) this.db.put("lease", current);
      const controlled = current.contractVersion === 2 && typeof b.activeOperationId === 'string'
        ? this.operations.get('operation/' + id(b.activeOperationId)) : undefined;
      const cancellation = controlled?.cancelRequested === true && controlled.target &&
        ['DISPATCHED', 'RUNNING'].includes(controlled.phase) && controlled.workspaceId === current.workspaceId &&
        controlled.epoch === current.epoch && controlled.bindingRevision === current.bindingRevision &&
        controlled.tabInstanceId === current.tabInstanceId && controlled.target === encodeTarget({
          workspaceId: current.workspaceId, assignmentGeneration: current.assignmentGeneration!,
          bindingGeneration: current.bindingGeneration!,
        });
      return json({
        expiresAt: current.expiresAt,
        permissions: current.permissions,
        // Only current exact Registry authority (not caller-supplied data).
        ...(current.contractVersion===2 && valid.storageScope ?
          {storageScope:valid.storageScope} : {}),
        ...(cancellation ? {cancelRequestedOperationId: controlled.operationId} : {}),
        ...(this.push.enabled?{workAvailable:this.journal.workAvailable()}:{}),
      });
    }
    if (path === "/api/v1/tab/poll") {
      const fence = l.contractVersion === 2 ? this.db.get<TransitionFence>('binding-transition/v2') : undefined;
      if (fence && !fence.aborted && fence.bindingRevision === l.bindingRevision)
        return json({ operations: [], expiresAt: l.expiresAt, idleWaitMs: 5000 });
      if(!this.operations.journalReady)throw new ApiError("GATEWAY_DEGRADED","Operation storage migration is preparing its counter authority. Preserve pending browser results and retry after migration.",503);
      // Recheck registry policy through an execution credential-independent lease revision probe at dispatch.
      // Never sleep inside a Durable Object. The outer Worker paces empty responses.
      const refreshed = l;
      if (l.expiresAt - Date.now() <= 120000 || !refreshed.claimedAt) {
        refreshed.claimedAt ??= Date.now();
        refreshed.expiresAt = l.expiresAt = Date.now() + 180000;
        this.db.put("lease", refreshed);
      }
      const idle=await this.idlePollState();
      if(idle){
        // No work was eligible at the snapshot. A concurrent admission is
        // independently persisted and observed by the next ordinary poll.
        maintenance.settled=true;
        const idleFor=Date.now()-Math.max(refreshed.claimedAt??Date.now(),idle.lastActivityAt);
        return json({operations:[],expiresAt:l.expiresAt,idleWaitMs:idleFor>=120000?15000:5000});
      }
      this.expire();
      const emptyPoll=()=>json({operations:[],expiresAt:l.expiresAt,idleWaitMs:5000});
      const transitionBlocked=()=>{
        const current=l.contractVersion===2?this.db.get<TransitionFence>('binding-transition/v2'):undefined;
        return current&&!current.aborted&&current.bindingRevision===l.bindingRevision;
      };
      const matchesLease=(active:Lease|undefined)=>active&&active.workspaceId===l.workspaceId&&active.epoch===l.epoch&&
        active.bindingRevision===l.bindingRevision&&active.tabInstanceId===l.tabInstanceId&&
        active.secretHash===l.secretHash&&active.expiresAt>Date.now();
      const selected=this.db.transaction(()=>{
        if(!matchesLease(this.db.get<Lease>('lease')))
          throw new ApiError('STALE_EPOCH','Lease changed before choosing a dispatch.',409);
        if(this.journal.running())return null;
        const op=this.journal.nextAdmitted();
        if(!op)return undefined;
        if(op.dispatchAttempt||transitionBlocked())return null;
        if(op.mutating&&!op.transferRecoveryOnly&&this.journal.holds()){
          if(op.dispatchBlockedReason!=='UNRESOLVED_EFFECT'){
            op.dispatchBlockedReason='UNRESOLVED_EFFECT';
            this.putOperation('operation/'+op.operationId,op);
          }
          return null;
        }
        if(op.dispatchBackoffUntil!==undefined&&op.dispatchBackoffUntil>Date.now())return null;
        const attempt:NonNullable<Operation['dispatchAttempt']>={id:crypto.randomUUID(),reconcileAt:Date.now()+5000};
        let dispatchIdentity:string|undefined;
        if(op.effectPlan||op.effectPlanDigest){
          if(!op.target||!op.effectPlan||![1,2].includes(op.effectPlan.version)||op.effectPlan.target!==op.target||
             op.effectPlan.epoch!==op.epoch||versionedReceiptDigest(op.effectPlan)!==op.effectPlanDigest||
             (op.effectRisk!==undefined&&op.effectRisk!==effectRiskForPlan(op.effectPlan))||
             op.policyRevision===undefined||op.permissionRevision===undefined)
            throw new ApiError('GATEWAY_DEGRADED','The retained effect plan could not be verified.',503);
          const dispatch={attemptId:attempt.id,reconcileAt:attempt.reconcileAt,deadlineMs:op.deadlineMs,
            planDigest:op.effectPlanDigest,permissions:[...op.effectPlan.permissions],
            policyRevision:op.policyRevision,permissionRevision:op.permissionRevision};
          attempt.intent=op.effectPlan.version===2?l.segmentActionVersion===2
            ?{...dispatch,version:4,steps:effectPlanSteps(op.effectPlan,{captureFlightVersion:l.captureFlightVersion,
              previewIntentVersion:op.effectPlan.previewIntentVersion===1?l.previewIntentVersion:undefined,
              filePublicationVersion:op.effectPlan.filePublicationVersion===1?l.filePublicationVersion:undefined,
              resultPublicationVersion:l.resultPublicationVersion}),
              ...(l.captureFlightVersion===1?{captureFlightVersion:1 as const}:{})}
            :{...dispatch,version:3,boundary:effectPlanBoundary(op.effectPlan)}:
            {...dispatch,version:2,
              allowedKinds:[...new Set(op.effectPlan.actions.flatMap(action=>action.segments.map(segment=>segment.kind)))].sort()};
          dispatchIdentity=versionedReceiptDigest(dispatchIdentityPayload({operationId:op.operationId,target:op.target,
            workspaceId:op.workspaceId,connectorId:op.agentId,grantId:op.props.grantId,bindingRevision:op.bindingRevision,
            epoch:op.epoch},attempt.intent));
        }
        if(!definitelyUnexposed(op))
          throw new ApiError('CONFLICT','A prior dispatch exposure needs reconciliation.',409);
        delete op.dispatchBlockedReason;
        delete op.dispatchBackoffUntil;
        // A retained scoped predecessor must keep its missing exposure stamp
        // until this exact attempt has a positive local boundary observation.
        // Unscoped writers still need a stamp for pre-permit cancellation.
        if(op.dispatchExposure!==undefined||!op.target)op.dispatchExposure='UNEXPOSED';
        op.dispatchAttempt=attempt;
        this.putOperation('operation/'+op.operationId,op);
        return {op,attempt,dispatchIdentity};
      });
      if(selected===null)return emptyPoll();
      if(!selected){
        const idleFor=Date.now()-Math.max(refreshed.claimedAt??Date.now(),this.journal.lastActivityAt());
        return json({operations:[],expiresAt:l.expiresAt,idleWaitMs:idleFor>=120000?15000:5000});
      }
      const {op,attempt,dispatchIdentity}=selected;
      maintenance.operation=op;
      const dispatchExpired=captureElapsedDeadline(Math.min(op.deadlineMs,attempt.reconcileAt,l.expiresAt));
      let dispatchPermissions=op.permissions;
      try {
        // Persisted recovery precedes permit consumption. A crash after the
        // permit RPC can never turn this ADMITTED row into a replayable intent.
        await this.scheduleAlarm();
        const before=this.operations.get("operation/"+op.operationId),lease=this.db.get<Lease>("lease");
        if(!before||before.phase!=="ADMITTED"||before.dispatchAttempt?.id!==attempt.id||
            !matchesLease(lease)||lease?.epoch!==op.epoch||transitionBlocked())
          throw new ApiError("STALE_EPOCH","Dispatch was cancelled or its lease changed.",409);
        if(before.cancelRequested){
          this.db.transaction(()=>{
            if(definitelyUnexposed(before))
              this.cancelUndispatched(before,'Operation was cancelled before the browser received dispatch.');
            else this.expireOperation(before,Date.now(),true,maintenance);
          });
          return emptyPoll();
        }
        if(dispatchExpired()||this.operationExpired(before))
          throw new ApiError('TIMEOUT','The elapsed dispatch deadline expired before permit issuance.',409);
        const requestAuthority={
          props: op.props,
          agentId: op.agentId,
          ...(op.target ? { target: op.target } : {}),
          permissions: op.requiredPermissions,
          mutating: op.mutating,
          tool: op.tool,
        };
        type DispatchAuthority={
          workspace:{id:string;epoch:number;bindingRevision:number;permissionRevision?:number;permissions:string[]};
          grant:{id:string;permissions:string[]};
          policyRevision?:number;
          dispatchIdentity?:string;
        };
        const authority=await rpc<DispatchAuthority>(registry(this.env), "/internal/dispatch", {
          ...requestAuthority,
          workspaceId: l.workspaceId,
          bindingRevision: l.bindingRevision,
          epoch: l.epoch,
          operationId: op.operationId,
          ...(op.effectRisk?{effectRisk:op.effectRisk}:{}),
          ...(attempt.intent ? {dispatchIntent:attempt.intent} : {}),
          ...(op.transferRecoveryOnly ? {transferRecoveryOnly: true} : {}),
        });
        if(!Array.isArray(authority.workspace?.permissions)||!Array.isArray(authority.grant?.permissions)||
           authority.dispatchIdentity!==dispatchIdentity)
          throw new ApiError("GATEWAY_DEGRADED","Registry dispatch authority has an invalid shape.",503);
        dispatchPermissions=op.permissions.filter(p=>authority.workspace.permissions.includes(p)&&authority.grant.permissions.includes(p));
        if(op.target&&op.mutating){
          const current=await rpc<DispatchAuthority>(registry(this.env),'/internal/authorize',requestAuthority);
          if(current.workspace.id!==op.workspaceId||current.workspace.epoch!==op.epoch||
            current.workspace.bindingRevision!==op.bindingRevision||current.grant.id!==op.props.grantId||
            current.policyRevision!==authority.policyRevision||
            (current.workspace.permissionRevision??1)!==(authority.workspace.permissionRevision??1))
            throw new ApiError('STALE_EPOCH','The original dispatch authority changed after permit issuance.',409);
          dispatchPermissions=dispatchPermissions.filter(p=>current.workspace.permissions.includes(p)&&current.grant.permissions.includes(p));
        }
      } catch (error) {
        this.db.transaction(() => {
          const current = this.operations.get("operation/" + op.operationId);
          // A second poll, deadline, cancel, or terminal reply may have won
          // while Registry authorization was in flight. Never overwrite it.
          if (!current || current.phase !== "ADMITTED" || current.epoch !== op.epoch ||
              current.tabInstanceId !== op.tabInstanceId || current.bindingRevision !== op.bindingRevision || current.dispatchAttempt?.id!==attempt.id) return;
          if(error instanceof ApiError&&error.code==='TAB_BUSY'&&error.status===409&&definitelyUnexposed(current)){
            // Registry reports contention only after its transaction has
            // rolled back, so this exact attempt has no parent permit.
            if(current.cancelRequested){
              this.cancelUndispatched(current,'Operation was cancelled before the browser received dispatch.');
              return;
            }
            if(this.operationExpired(current)){
              this.expireOperation(current,Date.now(),true,maintenance);
              return;
            }
            delete current.dispatchAttempt;
            current.dispatchBlockedReason='WRITER_BUSY';
            current.dispatchBackoffUntil=Math.min(current.deadlineMs,Date.now()+1000);
            this.putOperation('operation/'+current.operationId,current);
            return;
          }
          const knownRejection=definitelyUnexposed(current)||
            current.dispatchExposure===undefined&&error instanceof ApiError&&error.status>=400&&error.status<500;
          current.phase = knownRejection ? "REJECTED" : "UNKNOWN";
          current.terminalAt = Math.max(current.createdAt,Date.now());
          current.terminalErrorCode=current.phase==='UNKNOWN'?'EFFECT_UNKNOWN':error instanceof ApiError?error.code:'GATEWAY_DEGRADED';
          current.result = {operationId:current.operationId,status:current.phase,effectState:current.phase==="UNKNOWN"?"POSSIBLE":"NONE",error:{
            code:current.terminalErrorCode,message:current.phase==="UNKNOWN"?"Dispatch authority outcome requires reconciliation.":"Dispatch rejected after authorization changed.",
            retryable:false,recovery:"Inspect the exact operation; do not replay an uncertain dispatch.",
          }};
          this.stampTerminalDigest(current,current.result);
          delete current.args;
          this.putOperation("operation/" + current.operationId, current);
        });
        return json({ operations: [], expiresAt: l.expiresAt });
      }
      // The permit RPC yields. Commit against fresh canonical phase, lease,
      // binding and deadline in one synchronous transaction before exposure.
      const dispatched = this.db.transaction(() => {
        const active = this.db.get<Lease>("lease");
        const fresh = this.operations.get("operation/" + op.operationId);
        if (!matchesLease(active) || active?.epoch!==op.epoch || transitionBlocked() ||
            canonical(active.permissions)!==canonical(l.permissions))
          throw new ApiError("STALE_EPOCH", "Lease changed before dispatch.", 409);
        if (!fresh || fresh.phase !== "ADMITTED" || fresh.epoch !== op.epoch ||
            fresh.bindingRevision !== op.bindingRevision || fresh.tabInstanceId !== op.tabInstanceId || fresh.dispatchAttempt?.id!==attempt.id)
          throw new ApiError("CONFLICT", "Operation already consumed.", 409);
        if (fresh.cancelRequested) {
          if(definitelyUnexposed(fresh))
            this.cancelUndispatched(fresh,'Operation was cancelled before the browser received dispatch.');
          else this.expireOperation(fresh,Date.now(),true,maintenance);
          return;
        }
        if (dispatchExpired() || this.operationExpired(fresh) || attempt.reconcileAt<=Date.now()) {
          this.expireOperation(fresh, Date.now(), true, maintenance);
          return;
        }
        if(fresh.mutating&&!fresh.transferRecoveryOnly&&this.journal.holds()){
          // Registry may already own the exact permit. Keep that identity
          // until a truthful cancellation or the original Operation deadline.
          fresh.dispatchBlockedReason='UNRESOLVED_EFFECT';
          fresh.dispatchExposure='UNEXPOSED';
          fresh.dispatchAttempt={...fresh.dispatchAttempt,reconcileAt:fresh.deadlineMs};
          this.putOperation('operation/'+fresh.operationId,fresh);
          return;
        }
        fresh.phase = "DISPATCHED";
        fresh.dispatchExposure='POSSIBLY_EXPOSED';
        fresh.permissions=dispatchPermissions;
        if(attempt.intent?.version===4){
          fresh.segmentActionVersion=2;
          if(attempt.intent.captureFlightVersion===1)fresh.captureFlightVersion=1;
          if(attempt.intent.steps.some(step=>step.previewIntentDigest!==undefined))fresh.previewIntentVersion=1;
          if(attempt.intent.steps.some(step=>step.filePublication===true))fresh.filePublicationVersion=1;
          if(attempt.intent.steps.some(step=>step.resultPublication===true))fresh.resultPublicationVersion=1;
        }
        delete fresh.dispatchAttempt;
        this.putOperation("operation/" + fresh.operationId, fresh);
        return fresh;
      });
      if (!dispatched || dispatched.phase !== "DISPATCHED")
        return json({ operations: [], expiresAt: l.expiresAt });
      this.traceOperation(dispatched,'DISPATCH_EXPOSED',undefined,maintenance);
      return json({operations:[this.browserEnvelope(dispatched,l)],expiresAt:l.expiresAt});
    }
    if (path === '/api/v1/tab/segment') {
      const op = this.operations.get('operation/' + id(b.operationId));
      if (op?.transferRecoveryOnly)
        throw new ApiError('SCOPE_DENIED', 'Transfer recovery may inspect scoped retained state only.', 403);
      if (!op?.target || op.phase !== 'RUNNING' || op.epoch !== l.epoch || op.tabInstanceId !== l.tabInstanceId ||
          this.operationExpired(op) || op.cancelRequested)
        throw new ApiError('CANCELLED', 'V2 operation is ended, cancelled or fenced.', 409);
      maintenance.operation=op;
      const parsed = segmentRequestSchema.safeParse(b.segment);
      if (!parsed.success) throw new ApiError('INVALID_INPUT', 'Exact bounded segment required.');
      const segment = parsed.data;
      let actionIndex:number|undefined,stageSeal:string|undefined;
      let captureIdentity:{generatorId:string;draftId:string}|undefined;
      let previewIntent:PreviewIntent|undefined;
      if(op.segmentActionVersion===2){
        const action=segmentActionSchema.safeParse(b.action);
        const planDigest=op.effectPlanDigest;
        if(!action.success||!op.effectPlan||!planDigest||versionedReceiptDigest(op.effectPlan)!==planDigest)
          throw new ApiError('SCOPE_DENIED','The segment lacks its original admitted action.',403);
        actionIndex=action.data.index;
        const planned=op.effectPlan.actions[actionIndex];
        const computePublication=segment.kind==='source-publication'&&planned?.tool==='execute_js';
        if(computePublication){
          if(!publicationMatchesPlan(op.effectPlan,action.data))
            throw new ApiError('SCOPE_DENIED','Staged compute writes exceed the admitted publication set.',403);
          stageSeal=versionedReceiptDigest(stagedPublicationPayload({planDigest,
            target:op.target,operationId:op.operationId},segment,action.data));
        }else if(action.data.publication!==undefined)
          throw new ApiError('SCOPE_DENIED','This segment does not accept a staged compute publication.',403);
        const files=action.data.filePublication;
        if(files){
          const tool=segment.kind==='source-publication'&&op.filePublicationVersion===1?filePublicationTool(op.effectPlan,action.data):undefined;
          if(!tool||createHash('sha256').update(filePublicationPayload(tool,files)).digest('hex')!==segment.digest)
            throw new ApiError('SCOPE_DENIED','The file publication does not match the admitted paths and bytes.',403);
          stageSeal=versionedReceiptDigest(stagedPublicationPayload({planDigest,target:op.target,operationId:op.operationId},segment,action.data));
        }
        if(action.data.resultPublication){
          if(segment.kind!=='source-publication'||op.resultPublicationVersion!==1||!resultPublicationMatchesPlan(op.effectPlan,action.data))
            throw new ApiError('SCOPE_DENIED','The result publication exceeds the admitted destinations.',403);
          stageSeal=versionedReceiptDigest(stagedPublicationPayload({planDigest,target:op.target,operationId:op.operationId},segment,action.data));
        }
        if(op.captureFlightVersion===1&&segment.kind==='capture'){
          const capture=action.data.capture,expected=planned?.segments.find(entry=>entry.kind==='capture')?.capture;
          if(!capture||!expected||capture.maxDimension!==expected.maxDimension||
            expected.expectedPreviewRevision!==undefined&&expected.expectedPreviewRevision!==capture.scope.previewRevision)
            throw new ApiError('SCOPE_DENIED','The capture does not match the admitted dimensions or revision.',403);
          const {scope,maxDimension}=capture;
          if(scope.target!==op.target||scope.workspaceId!==op.workspaceId||scope.operationId!==op.operationId||
            scope.connectorId!==op.agentId||scope.grantId!==op.props.grantId||scope.epoch!==op.epoch||
            scope.bindingRevision!==op.bindingRevision||scope.assignmentGeneration!==l.assignmentGeneration||
            scope.bindingGeneration!==l.bindingGeneration||scope.tabInstanceId!==l.tabInstanceId||
            scope.policyRevision!==op.policyRevision||scope.permissionRevision!==op.permissionRevision||
            scope.deadlineMs!==op.deadlineMs||createHash('sha256').update(capturePermitPayload(scope,maxDimension)).digest('hex')!==segment.digest)
            throw new ApiError('SCOPE_DENIED','The capture does not identify the original operation and intent.',403);
          captureIdentity={generatorId:scope.generatorId,draftId:scope.draftId};
        }else if(action.data.capture)
          throw new ApiError('SCOPE_DENIED','This segment does not accept a capture intent.',403);
        if(op.previewIntentVersion===1&&segment.kind==='preview-effect'){
          if(!action.data.preview)throw new ApiError('SCOPE_DENIED','Exact preview intent is required.',403);
          previewIntent=action.data.preview;
        }else if(action.data.preview)
          throw new ApiError('SCOPE_DENIED','This segment does not accept a preview intent.',403);
      }
      const elapsedExpired = captureElapsedDeadline(Math.min(op.deadlineMs,l.expiresAt));
      const granted = await rpc<{issuedAt:unknown;expiresAt:unknown}>(registry(this.env), '/internal/v2/segment', {
        props: op.props, agentId: op.agentId, target: op.target, workspaceId: l.workspaceId,
        epoch: l.epoch, bindingRevision: l.bindingRevision, operationId: op.operationId,
        permissions: op.requiredPermissions, mutating: op.mutating, tool: op.tool, segment,
        operationDeadlineMs:op.deadlineMs,leaseExpiresAt:l.expiresAt,
        ...(captureIdentity?{captureIdentity}:{}),
        ...(previewIntent?{previewIntent}:{}),
        ...(actionIndex===undefined?{}:{actionIndex,...(stageSeal===undefined?{}:{stageSeal})}),
      });
      const latest = this.operations.get('operation/' + op.operationId);
      const active = this.db.get<Lease>('lease');
      const window=segmentWindowSchema.safeParse({issuedAt:granted.issuedAt,expiresAt:granted.expiresAt});
      if(!window.success||window.data.expiresAt>Math.min(l.expiresAt,op.deadlineMs))
        throw new ApiError('GATEWAY_DEGRADED','Registry returned an invalid segment deadline.',503);
      if (latest?.phase !== 'RUNNING' || latest.cancelRequested || !active ||
          active.epoch !== l.epoch || active.secretHash !== l.secretHash ||
          active.expiresAt <= Date.now() || elapsedExpired() || this.operationExpired(latest)||window.data.expiresAt<=Date.now())
        throw new ApiError('CANCELLED', 'Operation authority changed before segment delivery.', 409);
      this.traceOperation(latest,'SEGMENT_ISSUED',undefined,maintenance,segment.sequence);
      const prestage=segment.kind==='read-view'&&op.segmentActionVersion===2&&actionIndex!==undefined&&
        op.effectPlan?.actions[actionIndex]?.tool==='execute_js'&&
        op.effectPlan.actions[actionIndex]!.segments.some(entry=>entry.kind==='source-publication');
      return json({...granted,...(segment.kind==='capture'&&op.captureFlightVersion===1?{captureFlightVersion:1}:{}),
        ...(prestage?{prestageCompute:true}:{})});
    }
    if(path==='/api/v1/tab/reply')return this.tabReply(b,maintenance,{lease:l});
    throw new ApiError("NOT_FOUND", "Route not found.", 404);
  }
  private browserEnvelope(op:Operation,lease:Lease) {
    return {
      ...(op.target?{
        version:2,target:op.target,operationKey:op.operationKey,
        connectorId:op.agentId,grantId:op.props.grantId,
        assignmentGeneration:lease.assignmentGeneration,bindingGeneration:lease.bindingGeneration,
        policyRevision:op.policyRevision,permissionRevision:op.permissionRevision,
        ...(op.transferRecoveryOnly?{transferRecoveryOnly:true}:{}),
        ...(op.previewIntentVersion===1?{previewIntentVersion:1}:{}),
        ...(op.filePublicationVersion===1?{filePublicationVersion:1}:{}),
        ...(op.resultPublicationVersion===1?{resultPublicationVersion:1}:{}),
      }:{version:1}),
      operationId:op.operationId,workspaceId:op.workspaceId,epoch:op.epoch,bindingRevision:op.bindingRevision,
      tabInstanceId:op.tabInstanceId,deadlineMs:op.deadlineMs,tool:op.tool,args:op.args,traceId:op.traceId,
      permissions:op.permissions,
    };
  }
  private tabReply(b:Record<string,unknown>,maintenance:WorkspaceRequest,
    authority:{lease:Lease;completionHash?:never}|{lease?:never;completionHash:string}):Response {
    const {lease,completionHash}=authority;
    const scoped=completionHash!==undefined||lease?.contractVersion===2;
    const operationId = id(b.operationId),
      phase = String(b.phase);
    if (
      ![
        "RUNNING",
        "SUCCEEDED",
        "REJECTED",
        "UNKNOWN",
        "PARTIAL",
        "CANCELLED",
      ].includes(phase)
    )
      throw new ApiError("INVALID_INPUT", "Invalid operation phase.");
    if (phase !== "RUNNING") {
      const parsed = toolResultSchema.safeParse(b.result);
      if (
        !parsed.success ||
        parsed.data.operationId !== b.operationId ||
        parsed.data.status !== phase
      )
        throw new ApiError(
          "INVALID_INPUT",
          "Terminal result must match operation and phase.",
        );
    }
    const registration=b.completion===undefined?undefined:completionRegistrationSchema.safeParse(b.completion);
    if(registration&&(phase!=='RUNNING'||lease?.completionReceiptVersion!==1||!registration.success||
        Object.keys(b).some(key=>!['workspaceId','epoch','tabInstanceId','operationId','phase','completion'].includes(key))))
      throw new ApiError('INVALID_INPUT','Malformed completion registration.');
    if(phase==='RUNNING'&&lease?.completionReceiptVersion===1&&!registration?.success)
      throw new ApiError('INVALID_INPUT','An exact completion registration is required before execution.');
    let refusedLateRunningAck=false, refusedExpiredTerminalReply=false, refusedEvidenceCapacity=false;
    let exactTerminalAccepted=false;
    let acceptedReceiptDigest:string|undefined;
    let acceptedObservationDigest:string|undefined;
    let runningControl:{cancelRequested:boolean;deadlineMs:number}|undefined;
    this.db.transaction(() => {
      const op = this.operations.get("operation/" + operationId);
      if(completionHash!==undefined){
        const proof=op?.completion;
        if(!op?.target||!proof||op.workspaceId!==b.workspaceId||op.epoch!==b.epoch||op.tabInstanceId!==b.tabInstanceId||
          !Number.isSafeInteger(proof.expiresAt)||proof.expiresAt<=Date.now()||
          proof.intentDigest!==b.intentDigest||proof.documentDigest!==b.documentDigest||
          !/^[a-f0-9]{64}$/.test(proof.credentialDigest)||
          !timingSafeEqual(Buffer.from(proof.credentialDigest,'hex'),Buffer.from(completionHash,'hex')))
          throw new ApiError('SCOPE_DENIED','The original completion authority could not be verified.',403);
      }else if(!op||!lease||op.workspaceId!==lease.workspaceId||op.epoch!==lease.epoch||
               op.tabInstanceId!==lease.tabInstanceId||op.bindingRevision!==lease.bindingRevision)
        throw new ApiError(
          "STALE_EPOCH",
          "Operation belongs to another lease.",
          409,
        );
      if(!op)throw new ApiError('SCOPE_DENIED','The original completion authority could not be verified.',403);
      if(op.completion&&completionHash===undefined&&phase!=='RUNNING')
        throw new ApiError('SCOPE_DENIED','The original completion credential is required.',403);
      if(registration?.success&&lease){
        const proof=registration.data;
        if(!op.target||proof.credentialDigest===lease.secretHash)
          throw new ApiError('SCOPE_DENIED','Completion registration does not identify the original execution intent.',403);
        if(op.completion){
          if(op.completion.credentialDigest!==proof.credentialDigest||op.completion.documentDigest!==proof.documentDigest||
            op.completion.intentDigest!==proof.intentDigest)
            throw new ApiError('CONFLICT','A different completion authority was already registered.',409);
        }else{
          if(op.phase!=='DISPATCHED')
            throw new ApiError('CONFLICT','A retained execution cannot acquire new completion authority.',409);
          if(proof.intentDigest!==versionedReceiptDigest(this.browserEnvelope(op,lease)))
            throw new ApiError('SCOPE_DENIED','Completion registration does not identify the original execution intent.',403);
        }
      }
      maintenance.operation=op;
      // Verify exact identity before any expiry mutation. Do not throw
      // *inside* transactionSync after expireOperation has changed state:
      // that would roll back the durable UNKNOWN/REJECTED receipt. Instead
      // commit the outcome and reject the stale RUNNING ack afterwards.
      if (scoped) {
        const removed=this.expireOperation(op,Date.now(),false,maintenance);
        if (phase==="RUNNING" && (removed || op.terminalAt)) {
          refusedLateRunningAck=true;
          return;
        }
        if (removed) {
          refusedExpiredTerminalReply=true;
          return;
        }
      }
      if (op.terminalAt) {
        const receiptDigest = phase === "RUNNING" ? undefined : operationReceiptDigest(b.result);
        const matchesTerminal=()=>{
          if(op.terminalCanonicalDigest){
            try{return versionedReceiptDigest(b.result)===op.terminalCanonicalDigest;}catch{return false;}
          }
          return canonical(op.result)===canonical(b.result)||
            (op.terminalResultDigest??this.operations.receiptDigest("operation/"+operationId))===receiptDigest;
        };
        if (op.phase === phase && matchesTerminal()) {
          exactTerminalAccepted=true;
          acceptedReceiptDigest=op.terminalCanonicalDigest??op.terminalResultDigest??receiptDigest;
          return;
        }
        if ((['UNKNOWN','PARTIAL'].includes(op.phase)||exposedReadTimeout(op))&&phase!=='RUNNING') {
          const scopeDigest=this.lateEvidenceScope(op);
          const stored=this.operationEvidence.append(operationId,scopeDigest,completionHash===undefined?'LEASE':'COMPLETION',
            b.result,Date.now(),op.lateObservation,op.resolution!==undefined);
          if(stored.status==='CLOSED')throw new ApiError('CONFLICT','The exact Operation has already been resolved.',409);
          if(!op.lateEvidenceTracked&&stored.status!=='UNRESERVED'){
            op.lateEvidenceTracked=true;
            op.evidenceReserved=true;
            this.putOperation('operation/'+operationId,op);
          }
          if(stored.status==='ACCEPTED')acceptedObservationDigest=stored.digest;
          else refusedEvidenceCapacity=true;
          return;
        }
        throw new ApiError(
          "CONFLICT",
          "Terminal operation cannot be rewritten.",
          409,
        );
      }
      if (!["DISPATCHED", "RUNNING"].includes(op.phase))
        throw new ApiError("CONFLICT", "Operation not dispatched.", 409);
      // Scoped controllers can attest a known pre-effect stop. The parsed
      // terminal receipt already requires effectState NONE for CANCELLED.
      if (!op.target && phase === "CANCELLED" && op.phase === "RUNNING" && op.mutating)
        throw new ApiError(
          "EFFECT_UNKNOWN",
          "Running mutation cannot be reported cancelled.",
          409,
        );
      if(phase==='RUNNING'&&op.target)runningControl={cancelRequested:op.cancelRequested===true,deadlineMs:op.deadlineMs};
      if (phase === "RUNNING" && op.phase === "RUNNING") return;
      if(registration?.success)
        op.completion={...registration.data,expiresAt:op.deadlineMs+completionLifetimeMs};
      op.phase = phase;
      if (op.target && phase === "SUCCEEDED") {
        const verifiedEffect = (b.result as {effectState: unknown}).effectState;
        if (verifiedEffect !== 'NONE' && verifiedEffect !== 'VERIFIED')
          throw new ApiError('INVALID_INPUT', 'A successful operation requires a verified effect state.');
        op.terminalEffectState = op.mutating && verifiedEffect === 'VERIFIED' ? 'KNOWN' : 'NONE';
      }
      if (phase !== "RUNNING") {
        this.stampTerminalDigest(op,b.result);
        const errorCode=(b.result as {error?:{code?:unknown}})?.error?.code;
        if(typeof errorCode==='string'&&/^[A-Z][A-Z0-9_]{0,63}$/.test(errorCode))op.terminalErrorCode=errorCode;
        const retained = this.operations.payloadUsage();
        const resultBytes = serializedBytes(JSON.stringify(b.result));
        const protectedResult = phase === "UNKNOWN" || phase === "PARTIAL";
        if (!protectedResult && !retained)
          throw new ApiError("GATEWAY_DEGRADED", "Workspace payload accounting is being verified. Retain and retry the terminal reply.", 503);
        op.result = protectedResult ||
          (retained && retained.resultBytes + retained.lateBytes + resultBytes <= RETAINED_RESULT_BYTES)
          ? b.result : undefined;
        if(op.result===undefined)op.resultUnavailableReason='RETENTION_CAPACITY';
        else if((b.result as {data?:{resultAvailability?:unknown}})?.data?.resultAvailability==='TOO_LARGE')
          op.resultUnavailableReason='ADAPTER_LIMIT';
        op.terminalAt = Math.max(op.createdAt,Date.now());
        delete op.args;
        exactTerminalAccepted=true;
        acceptedReceiptDigest=op.terminalCanonicalDigest??op.terminalResultDigest;
      }
      this.putOperation("operation/" + operationId, op);
      this.db.afterCommit(()=>this.traceOperation(op,phase==='RUNNING'?'EXECUTION_STARTED':'TERMINAL_PERSISTED',op.terminalErrorCode,maintenance));
    });
    if(refusedLateRunningAck)
      throw new ApiError("CONFLICT","Operation expired or finished before RUNNING acknowledgement.",409,
        "Inspect the exact retained operation status; never replay a possibly dispatched effect.");
    if(refusedExpiredTerminalReply)
      throw new ApiError("NOT_FOUND","Retained operation expired.",404,
        "The original retained receipt exceeded its retention window.");
    if(refusedEvidenceCapacity)throw operationEvidenceCapacity();
    // A late observation of an UNKNOWN operation is not acceptance of
    // the submitted terminal phase. Only an exact canonical commit (or
    // identical repeat) permits browser-side ordinary retention cleanup.
    if(registration?.success)return json({ok:true,operationId,phase,intentDigest:registration.data.intentDigest,...runningControl});
    return json({ ok: true,...runningControl,...(scoped && phase!=="RUNNING" ? {
      terminalAccepted:exactTerminalAccepted,operationId,phase,
      ...((lease?.terminalAckVersion===1||completionHash!==undefined)&&acceptedReceiptDigest?{receiptDigest:acceptedReceiptDigest}:{}),
      ...(completionHash!==undefined&&acceptedObservationDigest?{observationAccepted:true,receiptDigest:acceptedObservationDigest}:{}),
    } : {}) });
  }
}
