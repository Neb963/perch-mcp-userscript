import { createHash } from 'node:crypto';
import { AUTHORIZATION_CODE_TTL_MS, DEFAULT_ACCESS_TOKEN_TTL_SECONDS, LEGACY_ACCESS_TOKEN_TTL_SECONDS,
  LEGACY_CONSENT_TTL_SECONDS, MAX_PENDING_AUTHORIZATION_CODES, grantCleanupDue, grantEpochStatus, grantLifecycleState, grantLifetimeValid, grantSdkSealValid,
  persistentAccessTokenTTL } from './oauth-lifetime.js';
import { withSqlUsage } from "./sql-meter.js";
import { validateRegistryCore, type RegistryCore } from "./registry-core.js";
import { appendOAuthDiagnostic, readOAuthDiagnostics } from "./oauth-diagnostics.js";
import { inspectSdkExchange, removeRevokedSdkRecords } from './oauth-lifecycle-evidence.js';
import { approvalHandle, OAUTH_APPROVAL_ADMISSION_KEY, reserveOAuthApproval, type OAuthApprovalAdmissionState } from './oauth-approval-admission.js';
import { versionedOperationDigest } from '../../../packages/contracts/src/canonical-operation.js';
import {serializedBytes} from './serialized-bytes.js';
import { isCanonicalUuid } from '../../../packages/contracts/src/uuid.js';
import { resourceStorageMaintenance, resourceStorageNeedsMaintenance, resourceStorageStatus, resourceLibraryIsNative, resourceLibraryRevision } from "./resource-storage.js";
import { ResourceError } from "../../../packages/resource-library/src/index.js";
import type { DurableObjectState } from "@cloudflare/workers-types";
import {
  permitsHarNativeAction,
  ApiError,
  DEFAULT_PERMISSIONS,
  VERSION,
  bearer,
  binding,
  canonical,
  configuredBudget,
  digest,
  errorResponse,
  fields,
  id,
  json,
  origin,
  parseBody,
  permissions,
  randomSecret,
  revision,
  str,
  workspace,
  rpc,
  type Binding,
  type Env,
} from "./common.js";
import { SqlRecords } from "./sql.js";
import { RegistryIndex } from "./registry-index.js";
import { incident, incidentSummary, persistIncident, registryFailureReason, registryQuotaDimension, registryFailureSignal } from "./incident.js";
import {activityBlocksMutation,isEffectRisk,requiresGeneratorReservation,type EffectRisk} from '../../../packages/contracts/src/effect-policy.js';
import { resourceAdmin } from "./resources.js";
import {
  assignmentCount, changeAssignmentIndex, discoverAssignments, initializeAssignments, permissionCeiling,
  projectAssignment, projectWorkspaceCapabilities, currentAssignmentObservation, requireAssignment, resolveTarget,
} from './assignments.js';
import { capturePermitPayload, captureProofSchema, MAX_SEGMENT_LIFETIME_MS, previewEffectExecutionPayload, previewIntentSchema,
  segmentRequestSchema, segmentWindowSchema,
  type SegmentRequest, type SegmentWindow } from '../../../packages/contracts/src/operations-v2.js';
import { carriesAdmittedIntent, dispatchIdentityPayload, dispatchIntentSchema, type DispatchIntent } from '../../../packages/contracts/src/effect-plan.js';
import { versionedReceiptDigest } from './operation-store.js';
import { operationSummaryMs } from './operation-retention.js';
import { MAX_QUEUED_WORKSPACE_OPERATIONS, TERMINAL_NOTICE_BYTES, TERMINAL_NOTICE_VERSION_HEADER } from './operation-limits.js';
import { acknowledgeTerminalSequence, terminalAcceptanceMatches, terminalDeliveryDigest, terminalDeliverySequence,
  terminalFrontier, terminalSequenceSettled, type TerminalDeliveryAcceptance } from './terminal-delivery.js';
import { capabilityObservationSchema, type CapabilityObservation, nextGeneration, v2DefaultPermissions, workspaceStatusV2Schema } from '../../../packages/contracts/src/target.js';

import {
  bindingOwnerKey, bindingProofKey, matchBindingTransition, parseTransitionInput,
  type BindingAction, type EditorProof, type TransitionInput, type WorkspaceTransition,
} from './binding-transition.js';

export interface WorkspaceRecord {
  contractVersion?: 2;
  connectorId?: string | null;
  assignmentGeneration?: number;
  bindingGeneration?: number;
  permissionRevision?: number;
  transition?: WorkspaceTransition;
  transitionSerial?: number;
  observation?: { epoch: number; assignmentGeneration?: number; bindingGeneration?: number; dirty: boolean | null; observedAt: number; capabilities?:CapabilityObservation };
  id: string;
  label: string;
  revision: number;
  bindingRevision: number;
  permissions: string[];
  paused: boolean;
  binding: Binding | null;
  recoveryBinding?: { binding: Binding; bindingRevision: number };
  recoveryMinimumLeaseEpoch?:number;
  agentId?: string;
  epoch: number;
}
export interface AgentRecord {
  contractVersion?: 2;
  permissionCeiling?: string[];
  id: string;
  label: string;
  workspaceId: string;
  revision: number;
  suspended: boolean;
  endpoint: string;
}
export interface GrantRecord {
  /** Set before SDK token issuance after its one-time code checks pass.
   * Once observed, never offer the potentially consumed callback again. */
  authorizationCodeExchangeStarted?: boolean;
  /** Authoritative deadline from the first sealed callback publication, not a token lifetime. */
  authorizationCodeExpiresAt?: number;
  /** Bounds consent capacity before calling the SDK to issue a code. */
  authorizationReservationExpiresAt?:number;
  sdkGrantId?:string;
  sdkTokenGeneration?:string;
  sdkTokenSealedAt?:number;
  sdkCleanupPending?:true;
  sdkReconcileAt?:number;
  revocationCause?:'SDK_REFRESH_TOKEN'|'SDK_AUTHORIZATION_CODE_REPLAY'|'CREDENTIAL_RECOVERY'|'SUPERSEDED_CREDENTIAL_EPOCH';
  sdkCleanupCheckedAt?:number;
  contractVersion?: 2;
  audience?: string;
  credentialEpoch?: number;
  credentialEpochQuarantined?:true;
  id: string;
  agentId: string;
  workspaceId: string;
  bindingRevision: number;
  permissions: string[];
  state: "active" | "revoked";
  clientId: string;
  expiresAt: number | null;
  revokedAt?: number;
  revision: number;
}
function exactGrantScope(key:string,grant:GrantRecord):boolean {
  return key==='grant/'+grant.id&&typeof grant.id==='string'&&grant.id.length>0&&
    typeof grant.agentId==='string'&&grant.agentId.length>0&&
    typeof grant.clientId==='string'&&grant.clientId.length>0&&grantLifetimeValid(grant)&&
    Number.isSafeInteger(grant.revision)&&grant.revision>0&&
    (grant.contractVersion===2?grant.workspaceId===''&&grant.bindingRevision===0:
      typeof grant.workspaceId==='string'&&grant.workspaceId.length>0&&
      Number.isSafeInteger(grant.bindingRevision)&&grant.bindingRevision>0);
}
function projectGrant(grant:GrantRecord,currentEpoch:number) {
  const {sdkGrantId:_,sdkTokenGeneration:_generation,sdkReconcileAt:_next,sdkCleanupCheckedAt:_check,
    authorizationCodeExchangeStarted,...visible}=grant;
  const credentialStatus=grant.state==='active'?grantEpochStatus(grant,currentEpoch):undefined;
  return {...visible,...(authorizationCodeExchangeStarted===true?{authorizationCodeExchangeStarted:true}:{}),
    ...(credentialStatus?{credentialStatus}:{})};
}
const GRANT_RECOVERY_PATH='/api/v1/admin/grants/recovery-metadata';
const GRANT_RECOVERY_KEY='grant-credential-recovery-progress/v1';
const GRANT_RECOVERY_BATCH=64;
type GrantRecoveryProgress={credentialEpoch:number;cursor:string|null;scanned:number;revoked:number};
interface Approval {
  contractVersion?: 2;
  connectorRevision?: number;
  credentialEpoch?: number;
  audience?: string;
  id: string;
  code: string;
  kind: "oauth" | "effect";
  digest: string;
  agentId: string;
  workspaceId: string;
  clientId: string;
  redirectUri: string;
  scope: string[];
  expiresAt: number;
  state: "pending" | "approved" | "denied" | "consumed";
  revision: number;
  bindingRevision: number;
  permissionSnapshot: string[];
  policyRevision: number;
  request?: unknown;
  handleHash: string;
  /** Sealed only after the OAuth SDK issued the callback. Private; never exported. */
  completionRedirect?: string;
  completionGrantId?: string;
  completionFailed?: boolean;
  effect?: {
    tool: string;
    argsDigest: string;
    epoch: number;
    sourceRevision?: string;
  };
}
type Core = RegistryCore;
type SegmentBoundary = Pick<Extract<DispatchIntent,{version:3}>,'deadlineMs'|'policyRevision'|'permissionRevision'|'boundary'>;
type SegmentActionBoundary = Pick<Extract<DispatchIntent,{version:4}>,'deadlineMs'|'policyRevision'|'permissionRevision'|'planDigest'|'steps'|'captureFlightVersion'>;
type SegmentActionReceipt = {actionIndex:number;stageSeal?:string;planDigest?:string};
export type HistoricalHoldDispatchCheck = {
  operationId:string; phase:string; tool:string; epoch:number; bindingRevision:number;
  target:string; connectorId:string; grantId:string; planDigest:string; receiptDigest:string;
};
export type HistoricalHoldDispatchReview={verdict:'UNAVAILABLE'|'CONTRADICTORY'}|
  {verdict:'MATCHED';dispatchIdentity:string;segmentDigest:string;segmentCount:number};
type ResolutionIntent = {
  idempotencyKey: string;
  expectedRevision: number;
  submittedRevision?: string;
  submittedEvidence?: string;
};
type ResolutionRecord={resolvedByOperator:boolean;observedRevision:string;observedDigest:string;evidence:string;
  epoch?:number;bindingRevision?:number;timestamp:number;workspaceAppliedAt?:number;intent?:ResolutionIntent};
type TerminalResolutionClock={
  expires?:number;
  resolutionRetentionUntil?:number;
  delivery?:TerminalDeliveryAcceptance;
  sourceAcknowledgedAt?:number;
};
function resolutionNoticeClock<T extends TerminalResolutionClock>(notice:T,retainUntil:number,awaitingApplication:boolean):T {
  const deadline=Math.max(notice.expires??0,notice.resolutionRetentionUntil??0,retainUntil);
  if(awaitingApplication||notice.delivery&&notice.sourceAcknowledgedAt===undefined)
    return {...notice,expires:undefined,resolutionRetentionUntil:deadline};
  return {...notice,expires:deadline,resolutionRetentionUntil:undefined};
}
const resolutionAdminPath=/^\/api\/v1\/admin\/workspaces\/([A-Za-z0-9_-]{1,128})\/resolve$/;
function resolutionEvidence(record:ResolutionRecord):Omit<ResolutionRecord,'workspaceAppliedAt'|'intent'> {
  const {workspaceAppliedAt:_,intent:__,...original}=record;
  return original;
}
function resolutionText(value: unknown, field: string, limit: number): string {
  const normalized = str(value, field, limit).trim();
  if (!normalized) throw new ApiError('INVALID_INPUT', 'Resolution text must contain non-whitespace evidence.');
  return normalized;
}
export interface AuthProps {
  contractVersion?: 2;
  audience?: string;
  clientId?: string;
  credentialEpoch?: number;
  grantId: string;
  agentId: string;
  workspaceId: string;
  bindingRevision: number;
}
export class Registry {
  private records?: SqlRecords;
  private cleanupScheduling:Promise<void>=Promise.resolve();
  private derived?: RegistryIndex;
  private storageWakeScheduled = false;
  private get catalog():RegistryIndex {
    if(this.derived)return this.derived;
    const index=new RegistryIndex(this.db,{activityStorageMode:this.env.CANONICAL_STORAGE_MODE});
    // An enclosing transaction may roll back DDL. Cache only committed initialization.
    if(!this.db.inTransaction)this.derived=index;
    return index;
  }
  constructor(
    private state: DurableObjectState,
    private env: Env,
  ) {}
  private get db(): SqlRecords {
    // Initialization failures must cross the same redacted fetch error boundary.
    return this.records ??= new SqlRecords(this.state.storage);
  }
  private core(): Core {
    // Do not evaluate deployment defaults for an existing paired installation.
    // A malformed optional ISSUER_URL must not hide the persisted authority.
    const stored = this.db.get<Core>("core");
    const c: Core = stored === undefined ? {
      schemaVersion: 1,
      revision: 1,
      policyRevision: 1,
      paused: false,
      issuer: this.env.ISSUER_URL ? origin(this.env.ISSUER_URL) : null,
      paired: false,
      credentialEpoch: 1,
    } : stored;
    validateRegistryCore(c);
    return c;
  }
  private cleanup(): void {
    const now = Date.now();
    let epoch:number|undefined;
    const currentEpoch=()=>epoch??=this.core().credentialEpoch;
    for (const key of this.catalog.due("approval",now))
      if (this.db.get<{ expiresAt: number }>(key).expiresAt < now)
        this.db.delete(key);
    for (const key of this.catalog.dueGrants(now,currentEpoch)) {
      const grant = this.db.get<GrantRecord>(key);
      if(grant&&grantCleanupDue(grant,now)&&
          (grant.state==='revoked'||grantEpochStatus(grant,currentEpoch())===undefined)){
        this.db.delete(key);
        this.catalog.recordGrantLifecycleChange(key);
      }
      else if(grant)this.catalog.refreshGrantProjection(key);
    }
    for (const key of this.catalog.due("permit",now)) {
      const row = this.db.get<{ state: string; createdAt?: number }>(key);
      if (
        row.state === "terminal" &&
        row.createdAt !== undefined &&
        row.createdAt + 7 * 86400000 < now
      )
        this.db.delete(key);
    }
    for (const key of this.catalog.due("terminal-notice",now)) {
      const notice = this.db.get<TerminalResolutionClock&{
        phase: string;
        event?: { resolution?: unknown; tool?: unknown;
          workspaceId?: unknown; operationId?: unknown; bindingRevision?: unknown;
          phase?: unknown; epoch?: unknown;effectRisk?:unknown;timestamp?:unknown };
      }>(key);
      if (
        notice.expires!==undefined&&notice.expires < now &&
        !activityBlocksMutation({...notice.event,phase:notice.phase})
      ) {
        const resolutionKey=key.replace('terminal-notice/','resolution/');
        const resolution=notice.event?.resolution?this.db.get<ResolutionRecord>(resolutionKey):undefined;
        if(resolution&&resolution.workspaceAppliedAt===undefined){
          // A predecessor may already have scheduled this notice. Remove the
          // expired due entry until exact Workspace evidence is acknowledged.
          this.db.put(key,resolutionNoticeClock(notice,resolution.timestamp+operationSummaryMs,true));
          continue;
        }
        // Retention must not erase the only evidence needed to release a
        // v0.1.4 legacy viewport reservation. Reap by exact identity first.
        const event=notice.event;
        if (event?.tool==="set_viewport_size" &&
            ["PARTIAL","UNKNOWN"].includes(notice.phase) &&
            event.phase===notice.phase &&
            typeof event.workspaceId==="string" &&
            typeof event.operationId==="string" &&
            Number.isSafeInteger(event.bindingRevision) &&
            Number.isSafeInteger(event.epoch)) {
          const w=this.db.get<WorkspaceRecord>("workspace/"+event.workspaceId);
          const key="reservation/"+(w?.binding?.generatorId??"");
          const held=this.db.get<{workspaceId:string;operationId:string}>(key);
          if(w?.binding && w.bindingRevision===event.bindingRevision &&
             held?.workspaceId===w.id && held.operationId===event.operationId)
            this.db.delete(key);
        }
        this.db.delete(key);
        if (resolution)this.db.delete(resolutionKey);
      }
    }
    for (const key of this.catalog.due("idempotency",now))
      if (this.db.get<{ expires: number }>(key).expires < now)
        this.db.delete(key);
  }
  async alarm():Promise<void> {
    return withSqlUsage(this.env.SQL_TELEMETRY_ENABLED==="true","registry","alarm",async()=>{
      this.db.transaction(()=>this.cleanup());
      try{if(this.catalog.grantQuotaProjectionPending())this.catalog.advanceGrantQuotaProjection();}
      catch{ /* OAuth allocation fails closed independently of receipt and storage maintenance. */ }
      try{if(this.catalog.grantDueProjectionPending())this.catalog.advanceGrantDueProjection();}
      catch{ /* Compatibility cleanup retains canonical authority while projection resumes. */ }
      await this.advanceOAuthLifecycle();
      this.advanceStorage();
      await this.scheduleCleanup();
    });
  }
  private storeSdkSeal(grant:GrantRecord,sdkGrantId:string,generation:string):void {
    const sealed=versionedReceiptDigest(['sdk-token-generation',sdkGrantId,generation]);
    if(grant.sdkTokenGeneration===sealed)return;
    const {sdkReconcileAt:_,...original}=grant;
    const key='grant/'+grant.id;
    this.db.put(key,{...original,sdkGrantId,sdkTokenGeneration:sealed,sdkTokenSealedAt:Date.now()});
    if(!grantSdkSealValid(grant))this.catalog.recordGrantLifecycleChange(key);
  }
  private async advanceOAuthLifecycle():Promise<void> {
    const now=Date.now();
    const currentEpoch=this.core().credentialEpoch;
    const pending=this.catalog.dueGrants(now,()=>currentEpoch,true).map(key=>this.db.get<GrantRecord|undefined>(key)).filter(
      (grant):grant is GrantRecord&{sdkGrantId:string;sdkReconcileAt:number}=>!!grant?.sdkGrantId&&
        Number.isSafeInteger(grant.sdkReconcileAt)&&grant.sdkReconcileAt!<=now&&
        (grant.state==='revoked'?grant.sdkCleanupPending===true:grantEpochStatus(grant,currentEpoch)===undefined&&
          grant.authorizationCodeExchangeStarted===true&&grantLifecycleState(grant,now)==='exchanging')).slice(0,4);
    for(const grant of pending){
      let generation:string|undefined, cleanup:{complete:boolean;removed:number}|undefined;
      try {
        if(grant.state==='active')
          generation=await inspectSdkExchange(this.env,grant,now);
        if(grant.state==='revoked'&&grant.sdkCleanupPending)
          cleanup=await removeRevokedSdkRecords(this.env,grant);
      }catch{ /* Ambiguous SDK storage stays pending. */ }
      this.db.transaction(()=>{
        const key='grant/'+grant.id,current=this.db.get<GrantRecord|undefined>(key);
        if(!current||current.revision!==grant.revision||current.sdkGrantId!==grant.sdkGrantId||
           current.sdkReconcileAt!==grant.sdkReconcileAt||current.state!==grant.state)return;
        if(current.state==='active'&&(grantEpochStatus(current,this.core().credentialEpoch)!==undefined||
            grantLifecycleState(current)!=='exchanging'))return;
        if(generation){this.storeSdkSeal(current,grant.sdkGrantId,generation);return;}
        if(cleanup?.complete&&cleanup.removed===0&&current.sdkCleanupCheckedAt!==undefined&&
           now>=current.sdkCleanupCheckedAt+60_000){
          const {sdkCleanupPending:_,sdkCleanupCheckedAt:_checked,sdkReconcileAt:_next,...retained}=current;
          this.putGrant(key,retained);
          return;
        }
        const {sdkCleanupCheckedAt:_old,...retained}=current;
        const checkedAt=cleanup?.complete?now:undefined;
        this.putGrant(key,{...retained,sdkReconcileAt:now+(cleanup?.complete?60_000:5000),
          ...(checkedAt===undefined?{}:{sdkCleanupCheckedAt:checkedAt})});
      });
    }
  }
  private scheduleCleanup():Promise<void> {
    const pending=this.cleanupScheduling.then(()=>this.reconcileCleanupAlarm());
    this.cleanupScheduling=pending.catch(()=>undefined);
    return pending;
  }
  private async reconcileCleanupAlarm():Promise<void> {
    const existing=await this.state.storage.getAlarm();
    const now=Date.now();
    const due=Math.min(this.catalog.nextDue(()=>this.core().credentialEpoch)??Infinity,
      this.storagePending()||this.catalog.grantQuotaProjectionPending()||this.catalog.grantDueProjectionPending()?now+1000:Infinity);
    if(!Number.isFinite(due)){if(existing!==null)await this.state.storage.deleteAlarm();return;}
    const next=Math.max(now+1000,due+1);
    if(existing===null||existing<=now||next<existing)await this.state.storage.setAlarm(next);
  }
  private async prepareGrantQuota():Promise<void>{
    if(this.catalog.advanceGrantQuotaProjection(true))return;
    try{await this.scheduleCleanup();}catch{ /* The next verified issuance request can retry bounded preparation. */ }
    throw new ApiError('GATEWAY_DEGRADED','The OAuth quota index is being prepared. Retry this original authorization.',503);
  }
  private storagePending(): boolean {
    const mode=this.env.CANONICAL_STORAGE_MODE??"legacy";
    return this.catalog.activityMigrationPending()||resourceStorageNeedsMaintenance(this.db,mode);
  }
  private advanceStorage(): unknown {
    const mode=this.env.CANONICAL_STORAGE_MODE??"legacy";
    if(!["legacy","prepare","native"].includes(mode))
      throw new ApiError("INCOMPATIBLE_VERSION","Unrecognized canonical storage mode.",409);
    const activity=this.catalog.advanceActivityMigration(32);
    const resources=resourceStorageMaintenance(this.db,mode,4);
    return {activity,resources};
  }
  private bump(c: Core): void {
    c.revision = nextGeneration(c.revision);
    this.db.put("core", c);
  }
  private getWorkspace(workspaceId: string): WorkspaceRecord {
    const w = this.db.get<WorkspaceRecord>("workspace/" + workspaceId);
    if (!w) throw new ApiError("NOT_FOUND", "Workspace does not exist.", 404);
    return w;
  }
  private getAgent(agentId: string): AgentRecord {
    const a = this.db.get<AgentRecord>("agent/" + agentId);
    if (!a) throw new ApiError("NOT_FOUND", "Agent does not exist.", 404);
    return a;
  }
  private putGrant(key:string,grant:GrantRecord):void {
    this.db.transaction(()=>{
      this.db.put(key,grant);
      this.catalog.recordGrantLifecycleChange(key);
    });
  }
  private revokeRecoveredGrant(key:string,grant:GrantRecord,cause:'CREDENTIAL_RECOVERY'|'SUPERSEDED_CREDENTIAL_EPOCH',now:number):void {
    this.putGrant(key,{...grant,state:'revoked',revokedAt:now,revocationCause:cause,revision:nextGeneration(grant.revision),
      ...(cause==='CREDENTIAL_RECOVERY'&&grant.sdkGrantId?{sdkCleanupPending:true,sdkReconcileAt:now+1000}:{})});
    this.catalog.recordGrantRecovery(key);
  }
  private grantRecoveryProgress(core:Core):GrantRecoveryProgress {
    const stored=this.db.get<GrantRecoveryProgress|undefined>(GRANT_RECOVERY_KEY);
    if(stored?.credentialEpoch===core.credentialEpoch)return stored;
    return {credentialEpoch:core.credentialEpoch,cursor:core.credentialEpoch>1?'grant/':null,scanned:0,revoked:0};
  }
  private repairGrantRecovery(core:Core,expectedEpoch:unknown,expectedScanned:unknown):GrantRecoveryProgress {
    const progress=this.grantRecoveryProgress(core);
    if(expectedEpoch!==core.credentialEpoch||typeof expectedScanned!=='number'||!Number.isSafeInteger(expectedScanned)||
        expectedScanned<0||expectedScanned>progress.scanned)
      throw new ApiError('STALE_REVISION','Read the current Grant recovery metadata progress before resuming.',409);
    if(progress.cursor===null||expectedScanned<progress.scanned)return progress;
    const candidates=this.db.query<{key:string}>('SELECT DISTINCT key FROM records WHERE key>? AND key<? ORDER BY key LIMIT ?',
      progress.cursor,'grant/\uffff',GRANT_RECOVERY_BATCH+1);
    const now=Date.now(),originalRevoked=progress.revoked;
    for(const {key} of candidates.slice(0,GRANT_RECOVERY_BATCH)){
      const grant=this.db.get<GrantRecord>(key);
      if(grant?.state==='active'&&exactGrantScope(key,grant)&&grantEpochStatus(grant,core.credentialEpoch)==='SUPERSEDED'){
        this.revokeRecoveredGrant(key,grant,'SUPERSEDED_CREDENTIAL_EPOCH',now);
        progress.revoked++;
      }
    }
    progress.scanned+=Math.min(candidates.length,GRANT_RECOVERY_BATCH);
    progress.cursor=candidates.length>GRANT_RECOVERY_BATCH?candidates[GRANT_RECOVERY_BATCH-1]!.key:null;
    this.db.put(GRANT_RECOVERY_KEY,progress);
    if(progress.revoked!==originalRevoked)this.bump(core);
    return progress;
  }
  private revokeWorkspace(workspaceId: string): void {
    for (const key of this.catalog.grants(workspaceId)) {
      const g = this.db.get<GrantRecord>(key);
      if (g.workspaceId === workspaceId && g.state === "active") {
        g.state = "revoked";
        g.revokedAt = Date.now();
        if(g.sdkGrantId){g.sdkCleanupPending=true;g.sdkReconcileAt=g.revokedAt+1000;}
        g.revision++;
        this.putGrant(key,g);
      }
    }
  }
  private auth(hash: string, execution = false): Core {
    const c = this.core();
    if (!c.paired || hash !== (execution ? c.executionHash : c.adminHash))
      throw new ApiError(
        "AUTH_REQUIRED",
        "Credential is invalid or revoked.",
        401,
      );
    return c;
  }
  private historicalHoldDispatchReview(workspaceId:string,check:HistoricalHoldDispatchCheck):HistoricalHoldDispatchReview {
    const notice=this.db.get<{phase:string;event:Record<string,unknown>;dispatchWitness?:{
      version:number;receiptDigest:string;permit?:{workspaceId:string;epoch:number;state:string;target?:string;
        grantId?:string;planDigest?:string;dispatchIdentity?:string;effectRisk?:EffectRisk;
        dispatchScope?:{connectorId:string;bindingRevision:number}; dispatchPlanVersion?:2|3|4;
        allowedKinds?:SegmentRequest['kind'][];intentBoundary?:SegmentBoundary;actionBoundary?:SegmentActionBoundary;
        segments?:SegmentRequest[]};
    }}>('terminal-notice/'+workspaceId+'/'+check.operationId);
    const witness=notice?.dispatchWitness;
    if(!witness)return {verdict:'UNAVAILABLE'};
    const {permit}=witness,event=notice?.event;
    if(witness.version!==1||witness.receiptDigest!==check.receiptDigest||!event||notice?.phase!==check.phase||
      event.operationId!==check.operationId||event.workspaceId!==workspaceId||event.tool!==check.tool||
      event.epoch!==check.epoch||event.bindingRevision!==check.bindingRevision||permit?.state!=='consumed'||
      permit.workspaceId!==workspaceId||permit.epoch!==check.epoch||permit.target!==check.target||
      permit.grantId!==check.grantId||permit.planDigest!==check.planDigest||
      !versionedOperationDigest.test(permit.dispatchIdentity??'')||
      permit.dispatchScope?.connectorId!==check.connectorId||permit.dispatchScope.bindingRevision!==check.bindingRevision||
      permit.effectRisk!==undefined&&permit.effectRisk!=='READ_ONLY')return {verdict:'CONTRADICTORY'};
    const limits=permit.intentBoundary?.boundary?.limits;
    const kinds=permit.dispatchPlanVersion===2?permit.allowedKinds:
      permit.dispatchPlanVersion===3&&limits&&typeof limits==='object'&&!Array.isArray(limits)?Object.keys(limits):
      permit.dispatchPlanVersion===4&&Array.isArray(permit.actionBoundary?.steps)&&permit.actionBoundary.planDigest===check.planDigest?
        permit.actionBoundary.steps.map(step=>step?.kind):undefined;
    if(!Array.isArray(kinds)||kinds.some(kind=>kind!=='read-view'&&kind!=='capture'))return {verdict:'CONTRADICTORY'};
    const segments=permit.segments===undefined?[]:permit.segments;
    if(!Array.isArray(segments)||segments.length>128||segments.some((segment,index)=>
      !segmentRequestSchema.safeParse(segment).success||segment.sequence!==index||!kinds.includes(segment.kind)))
      return {verdict:'CONTRADICTORY'};
    return {verdict:'MATCHED',dispatchIdentity:permit.dispatchIdentity!,
      segmentCount:segments.length,segmentDigest:versionedReceiptDigest(segments)};
  }
  async fetch(request: Request): Promise<Response> {
    return withSqlUsage(this.env.SQL_TELEMETRY_ENABLED==="true","registry",new URL(request.url).pathname,()=>this.fetchMetered(request),this.env.SQL_TELEMETRY_DETAIL_ENABLED==="true");
  }
  private async fetchMetered(request: Request): Promise<Response> {
    let healthStage = "SQL_INIT";
    try {
      if (new URL(request.url).pathname === "/internal/health") {
        // Track the exact failure boundary without reading or exposing unrelated data.
        void this.db;
        healthStage = "CORE_READ";
      }
      const response = await this.route(request);
      const path = new URL(request.url).pathname;
      if(path==='/internal/historical-hold-proof'||
        request.method==='GET'&&path.startsWith('/api/v1/admin/workspaces/')&&path.endsWith('/terminal-reconciliation'))
        return response;
      if(response.ok && ((path.startsWith("/api/v1/admin/")&&request.method!=="GET") ||
         (path==='/internal/oauth/pending'&&!response.headers.has('X-Perch-Approval-Reused')) ||
         ["/internal/oauth/consume","/internal/oauth/redirect-commit","/internal/oauth/abort-completion",
          "/internal/oauth/revoke-before","/internal/oauth/revoke-after","/internal/terminal","/internal/terminal-ack","/internal/resolution-applied"].includes(path) ||
         (path==='/internal/oauth/token-authorize'&&response.headers.has('X-Perch-Sdk-Reconcile')) ||
         (this.env.CANONICAL_STORAGE_MODE!==undefined&&this.env.CANONICAL_STORAGE_MODE!=="legacy"&&
           !this.storageWakeScheduled))) {
        // A committed request must not be reported failed merely because scheduling failed.
        try {await this.scheduleCleanup();this.storageWakeScheduled=true;} catch { /* Next authenticated mutation retries scheduling. */ }
      }
      return response;
    } catch (error) {
      const traceId = crypto.randomUUID();
      const response = errorResponse(
        error instanceof ResourceError
          ? new ApiError(error.code, error.message,
              error.code === "RESOURCE_NOT_FOUND" ? 404 : 409)
          : error,
        traceId,
      );
      if (response.status >= 500) {
        const event = incident("registry", new URL(request.url).pathname, response.status, error, traceId);
        // Preserve the root error even when Registry admin/diagnostics is unavailable.
        await persistIncident(this.env, event);
      }
      if (new URL(request.url).pathname === "/internal/health") {
        const headers = new Headers(response.headers);
        headers.set("X-Perch-Registry-Failure", registryFailureReason(error));
        headers.set("X-Perch-Registry-Quota", registryQuotaDimension(error));
        headers.set("X-Perch-Registry-Stage", healthStage);
        headers.set("X-Perch-Registry-Signal", registryFailureSignal(error));
        return new Response(response.body, { status: response.status, headers });
      }
      return response;
    }
  }
  private async route(request: Request): Promise<Response> {
    const url = new URL(request.url),
      path = url.pathname;
    if(path==="/internal/sql-usage")return json(this.db.snapshotUsage());
    if(path==='/internal/historical-hold-proof'){
      const b=await parseBody(request,16*1024),workspaceId=id(b.workspaceId,'workspaceId');
      if(!Array.isArray(b.checks)||b.checks.length<1||b.checks.length>16||b.checks.some(check=>
        !check||typeof check!=='object'||!['UNKNOWN','PARTIAL'].includes(check.phase)||typeof check.tool!=='string'||
        !Number.isSafeInteger(check.epoch)||!Number.isSafeInteger(check.bindingRevision)||
        !versionedOperationDigest.test(check.planDigest??'')||!/^(v2:)?[a-f0-9]{64}$/.test(check.receiptDigest??'')))
        throw new ApiError('INVALID_INPUT','An exact bounded historical Hold review is required.');
      const checks=b.checks as HistoricalHoldDispatchCheck[];
      const reviews=this.db.transaction(()=>checks.map(check=>({
        operationId:id(check.operationId,'operationId'),...this.historicalHoldDispatchReview(workspaceId,check),
      })));
      return json({reviews});
    }
    if (path === "/internal/diagnostic-event") {
      // Called only through the private Durable Object binding by the Worker.
      // No URLs, HTTP headers, OAuth tokens, form fields or source are stored.
      const b = await parseBody(request, 1024);
      fields(b, ["route", "method", "originClass", "status", "code", "traceId"]);
      const route = str(b.route, "route", 32),
        method = str(b.method, "method", 8),
        originClass = str(b.originClass, "originClass", 20),
        code = str(b.code, "code", 40);
      if (
        !["authorize", "authorize_complete", "token", "register","mcp_initialize","mcp_initialized","mcp_discover","mcp_tools_list","mcp_get","mcp_unknown"].includes(route) ||
        !["GET", "POST"].includes(method) ||
        !["missing", "null", "same", "perchance", "chatgpt", "other"].includes(originClass) ||
        typeof b.status !== "number" || !Number.isInteger(b.status) || b.status < 200 || b.status > 599 ||
        !isCanonicalUuid(b.traceId,4)
      ) throw new ApiError("INVALID_INPUT", "Invalid bounded diagnostic event.");
      appendOAuthDiagnostic(this.db,b);
      return json({ ok: true });
    }
    if (path === "/internal/registration-budget") {
      return json(
        this.db.transaction(() => {
          const limit = configuredBudget(
              this.env.OAUTH_REGISTRATIONS_PER_HOUR,
              100,
              10000,
            ),
            window = Math.floor(Date.now() / 3600000),
            old = this.db.get<{ window: number; count: number }>(
              "registration-budget",
              { window, count: 0 },
            );
          const count = old.window === window ? old.count : 0;
          if (count >= limit)
            throw new ApiError(
              "QUOTA_EXCEEDED",
              "OAuth registration budget reached; retry after the current hour.",
              429,
            );
          this.db.put("registration-budget", { window, count: count + 1 });
          return { remaining: limit - count - 1 };
        }),
      );
    }
    if (path === "/internal/tab-active") {
      if (request.method !== "POST")
        throw new ApiError("INVALID_INPUT", "POST required.", 405);
      const body=await parseBody(request,256);
      fields(body,["workspaceId"]);
      const workspaceId=id(body.workspaceId,"workspaceId");
      // Canonical Registry existence is the deletion/revocation barrier for
      // already-issued browser leases. No cached Workspace DO lease can
      // outlive an explicit legacy retirement and continue to poll/reply.
      const current=this.db.get<WorkspaceRecord|undefined>("workspace/"+workspaceId);
      return json({active:current!==undefined,recoveryMinimumLeaseEpoch:current?.recoveryMinimumLeaseEpoch});
    }
    if (path === "/internal/config") {
      const c = this.core();
      const scope = request.method === "POST" ? await request.json() as {agentId?:unknown} : undefined;
      if (scope && (typeof scope.agentId !== "string" || !/^[a-zA-Z0-9_-]{1,128}$/.test(scope.agentId)))
        throw new ApiError("INVALID_INPUT","Invalid internal configuration scope.",400);
      const keys = scope ? ["agent/"+scope.agentId] : this.db.keys("agent/");
      return json({
        issuer: c.issuer,
        paired: c.paired,
        assignmentContractVersion:c.assignmentContractVersion??1,
        resources: keys
          .map((k) => this.db.get<AgentRecord|undefined>(k))
          .filter((a):a is AgentRecord => !!a && (!a.suspended || a.contractVersion === 2))
          .map((a) => a.endpoint),
        version: VERSION,
        schemaVersion: 1,
      });
    }
    if (path === "/internal/health") {
      const c = this.core();
      return json({
        ok: true,
        version: VERSION,
        schemaVersion: 1,
        automaticRetirementSupported:true,
        storageSchemaVersion: c.schemaVersion,
        paired: c.paired,
        configured: !!c.issuer,
        providerWritesEnabled: this.env.PROVIDER_WRITES_ENABLED === "true",
        nativeActionsEnabled: this.env.NATIVE_ACTIONS_ENABLED === "true",
        protocolVersions: ["2026-07-28", "2025-11-25", "2025-06-18", "2025-03-26"],
      });
    }
    if (path === "/api/v1/admin/pair") {
      if (request.method !== "POST")
        throw new ApiError("INVALID_INPUT", "POST required.", 405);
      const b = await parseBody(request);
      fields(b, ["bootstrapSecret", "browserInstallationId", "issuer"]);
      const secret = str(b.bootstrapSecret, "bootstrapSecret", 256);
      if (
        secret.length < 43 ||
        !this.env.BOOTSTRAP_SECRET ||
        (await digest(secret)) !== (await digest(this.env.BOOTSTRAP_SECRET))
      )
        throw new ApiError("AUTH_REQUIRED", "Invalid bootstrap secret.", 401);
      const installation = id(b.browserInstallationId, "browserInstallationId"),
        admin = randomSecret(),
        execution = randomSecret(),
        adminHash = await digest(admin),
        executionHash = await digest(execution);
      this.db.transaction(() => {
        const c = this.core();
        if (c.paired)
          throw new ApiError(
            "BOOTSTRAP_CONSUMED",
            "Already paired. Use dashboard recovery.",
            409,
          );
        c.issuer = c.issuer ?? origin(str(b.issuer, "issuer", 2000));
        c.paired = true;
        c.adminHash = adminHash;
        c.executionHash = executionHash;
        c.browserInstallationId = installation;
        this.bump(c);
      });
      return json({
        adminCredential: admin,
        executionCredential: execution,
        browserInstallationId: installation,
      });
    }
    if (path === "/api/v1/admin/recover") {
      if (request.method !== "POST")
        throw new ApiError("INVALID_INPUT", "POST required.", 405);
      const b = await parseBody(request);
      fields(b, ["recoverySecret", "browserInstallationId"]);
      const s = str(b.recoverySecret, "recoverySecret", 256);
      if (
        s.length < 43 ||
        !this.env.RECOVERY_SECRET ||
        (await digest(s)) !== (await digest(this.env.RECOVERY_SECRET))
      )
        throw new ApiError("AUTH_REQUIRED", "Invalid recovery secret.", 401);
      const h = await digest(s), evidenceKey='credential-recovery/'+h;
      const checkUnused = (core:Core)=>{
        if(core.recoveryHash===h||this.db.get(evidenceKey)!==undefined)
          throw new ApiError('RECOVERY_CONSUMED','Rotate the dashboard recovery secret before another recovery.',409);
      };
      checkUnused(this.core());
      const admin = randomSecret(),
        execution = randomSecret(),
        ah = await digest(admin),
        eh = await digest(execution),
        installation = id(b.browserInstallationId, "browserInstallationId");
      void this.catalog;
      this.db.transaction(() => {
        const c = this.core();
        checkUnused(c);
        const now=Date.now(), nextEpoch=nextGeneration(c.credentialEpoch);
        this.db.put(evidenceKey,{credentialEpoch:c.credentialEpoch,browserInstallationId:c.browserInstallationId,
          adminHash:c.adminHash,executionHash:c.executionHash,previousRecoveryHash:c.recoveryHash,recoveredAt:now});
        if(c.recoveryHash!==undefined){
          const previousKey='credential-recovery/'+c.recoveryHash;
          if(this.db.get(previousKey)===undefined)this.db.put(previousKey,{consumedBeforeCurrentRecovery:true});
        }
        for(const key of this.catalog.activeGrantKeys()){
          const grant=this.db.get<GrantRecord>(key);
          if(grant?.state!=='active'||!exactGrantScope(key,grant))continue;
          const status=grantEpochStatus(grant,c.credentialEpoch);
          if(status!=='UNVERIFIED')this.revokeRecoveredGrant(key,grant,
            status==='SUPERSEDED'?'SUPERSEDED_CREDENTIAL_EPOCH':'CREDENTIAL_RECOVERY',now);
          else if(grant.credentialEpoch===nextEpoch){
            // An unverified future record cannot acquire authority when the
            // installation happens to reach the epoch stored in that record.
            this.putGrant(key,{...grant,credentialEpochQuarantined:true});
            this.catalog.recordGrantRecovery(key);
          }
        }
        c.recoveryHash = h;
        c.adminHash = ah;
        c.executionHash = eh;
        c.browserInstallationId = installation;
        c.paired = true;
        c.credentialEpoch=nextEpoch;
        c.paused = true;
        c.policyRevision=nextGeneration(c.policyRevision);
        for (const key of this.db.keys("workspace/")) {
          const w = this.db.get<WorkspaceRecord>(key);
          if (w.binding)
            w.recoveryBinding = {
              binding: w.binding,
              bindingRevision: w.bindingRevision,
            };
          if (w.contractVersion === 2) {
            if (w.binding) this.db.delete(bindingOwnerKey(w.binding.generatorId));
            w.bindingGeneration = nextGeneration(requireAssignment(w).bindingGeneration);
            delete w.transition;
            delete w.observation;
          }
          w.binding = null;
          w.bindingRevision = nextGeneration(w.bindingRevision);
          w.epoch = nextGeneration(w.epoch);
          w.recoveryMinimumLeaseEpoch=w.epoch;
          w.revision = nextGeneration(w.revision);
          w.paused = true;
          this.db.put(key, w);
        }
        this.bump(c);
      });
      return json({
        adminCredential: admin,
        executionCredential: execution,
        browserInstallationId: installation,
        paused: true,
      });
    }
    if (path === "/internal/oauth/pending") {
      const b = await parseBody(request),
        auth = b.request as Record<string, unknown>;
      if (!auth || typeof auth.resource !== "string"||typeof auth.clientId!=='string'||auth.clientId.length===0||auth.clientId.length>256)
        throw new ApiError(
          "INVALID_INPUT",
          "Validated OAuth request required.",
        );
      const baseline = this.core();
      const prefix = baseline.issuer + '/mcp/';
      if (!baseline.issuer||!auth.resource.startsWith(prefix)) throw new ApiError('INVALID_TARGET', 'Unknown Connector resource.');
      const a = this.db.get<AgentRecord | undefined>('agent/' + id(auth.resource.slice(prefix.length)));
      if (!a || a.endpoint !== auth.resource || a.suspended)
        throw new ApiError('INVALID_TARGET', 'Unknown Connector resource.');
      const isV2 = a.contractVersion === 2;
      const w = isV2 ? null : this.getWorkspace(a.workspaceId);
      if (isV2) this.requireDevelopmentContract(baseline);
      if (w && !w.binding)
        throw new ApiError(
          "BINDING_MISMATCH",
          "Attach the Workspace before authorization.",
          409,
        );
      if (w?.paused || baseline.paused)
        throw new ApiError("PAUSED", "Execution is paused.", 403);
      const ceiling = isV2 ? permissionCeiling(a.permissionCeiling) : w!.permissions;
      const requestDigest = createHash('sha256').update(
          canonical({
            request: auth,
            contractVersion: isV2 ? 2 : 1,
            bindingRevision: w?.bindingRevision ?? 0,
            connectorRevision: a.revision,
            credentialEpoch: baseline.credentialEpoch,
            permissions: ceiling,
            policyRevision: baseline.policyRevision,
          }),
        ).digest('hex');
      const originalOrigin=b.origin===undefined||b.origin===''?'':str(b.origin,'origin',2048);
      const intent=createHash('sha256').update(canonical([requestDigest,baseline.issuer,originalOrigin])).digest('hex');
      const clientId=auth.clientId;
      const pending=this.db.transaction(() => {
        const c = this.core();
        const now=Date.now();
        const admission=this.db.get<OAuthApprovalAdmissionState|undefined>(OAUTH_APPROVAL_ADMISSION_KEY)??{
          handleKey:randomSecret(),pending:{},
        };
        const link=admission.pending[intent];
        if(link&&link.expiresAt>now){
          const previous=this.db.get<Approval|undefined>('approval/'+link.id);
          if(previous?.kind==='oauth'&&previous.state==='pending'&&previous.digest===requestDigest&&previous.expiresAt===link.expiresAt){
            const handle=approvalHandle(admission.handleKey,previous.id,intent);
            if(createHash('sha256').update(handle).digest('hex')===previous.handleHash){
              this.verifyApprovalScope(previous,c);
              return {approval:previous,handle,reused:true};
            }
          }
        }
        this.cleanup();
        const retryAfter=this.catalog.approvalRetryAfter(now);
        if(retryAfter!==undefined)
          throw new ApiError(
            "QUEUE_FULL",
            "Too many pending authorizations.",
            429,
            'Wait for Retry-After before starting a new authorization.',undefined,false,retryAfter,
          );
        reserveOAuthApproval(admission,clientId,b.originClass,now);
        for(const [key,entry] of Object.entries(admission.pending))if(entry.expiresAt<=now)delete admission.pending[key];
        const approvalId=crypto.randomUUID();
        const handle=approvalHandle(admission.handleKey,approvalId,intent);
        const approval:Approval={
          id:approvalId,
          code:crypto.randomUUID().slice(0,8).toUpperCase(),
          kind:'oauth',
          digest:requestDigest,
          agentId:a.id,
          workspaceId:w?.id??'',
          ...(isV2?{contractVersion:2,connectorRevision:a.revision,credentialEpoch:baseline.credentialEpoch,audience:a.endpoint}:{}),
          clientId,
          redirectUri:String(auth.redirectUri),
          scope:Array.isArray(auth.scope)?auth.scope as string[]:[],
          expiresAt:now+300_000,
          state:'pending',
          revision:1,
          bindingRevision:w?.bindingRevision??0,
          permissionSnapshot:[...ceiling],
          policyRevision:baseline.policyRevision,
          request:auth,
          handleHash:createHash('sha256').update(handle).digest('hex'),
        };
        this.verifyApprovalScope(approval,c);
        admission.pending[intent]={id:approvalId,expiresAt:approval.expiresAt};
        this.db.put(OAUTH_APPROVAL_ADMISSION_KEY,admission);
        this.db.put("approval/" + approvalId, approval);
        this.bump(c);
        return {approval,handle,reused:false};
      });
      const response=json({
        id: pending.approval.id,
        code: pending.approval.code,
        handle:pending.handle,
        agentLabel: a.label,
        workspaceLabel: w?.label ?? null,
        contractVersion: isV2 ? 2 : 1,
        permissionCeiling: isV2 ? ceiling : undefined,
        clientId: pending.approval.clientId,
        redirectUri: pending.approval.redirectUri,
        scope: pending.approval.scope,
        expiresAt: pending.approval.expiresAt,
      });
      if(pending.reused)response.headers.set('X-Perch-Approval-Reused','1');
      return response;
    }
    if (path === "/internal/oauth/consume") {
      const b = await parseBody(request),
        approvalId = id(b.id),
        hash = await digest(str(b.handle, "handle", 128));
      const approval=this.db.get<Approval|undefined>('approval/'+approvalId);
      if(approval?.state==='approved'&&approval.handleHash===hash&&approval.expiresAt>Date.now())
        await this.prepareGrantQuota();
      return json(
        this.db.transaction(() => {
          const a = this.db.get<Approval>("approval/" + approvalId);
          if (!a || a.handleHash !== hash)
            throw new ApiError(
              "AUTH_REQUIRED",
              "Invalid authorization handle.",
              401,
            );
          if (a.expiresAt <= Date.now())
            throw new ApiError("EXPIRED", "Authorization expired.", 410);
          if (a.state === "pending") return { state: a.state,redirectUri:a.redirectUri };
          if (a.state === "denied") {
            a.state = "consumed";
            this.db.put("approval/" + a.id, a);
            return { state: "denied", request: a.request };
          }
          if (a.state === "consumed") {
            if (a.completionRedirect) {
              const grant = a.completionGrantId
                ? this.db.get<GrantRecord>("grant/" + a.completionGrantId) : null;
              const phase=grantLifecycleState(grant);
              if(phase==='provisional')return {state:'completed',redirectTo:a.completionRedirect};
              return phase?{state:'exchange_started'}:{state:'revoked'};
            }
            return { state: a.completionFailed ? "failed" : a.completionGrantId ? "processing" : "consumed",redirectUri:a.redirectUri };
          }
          if (a.state !== "approved") return { state: a.state };
          const c = this.core();
          this.verifyApprovalScope(a, c);
          this.cleanup();
          const quota=this.catalog.grantQuota(Date.now(),c.credentialEpoch);
          if (quota.active>=configuredBudget(this.env.REGISTRY_GRANT_BUDGET,1000))
            throw new ApiError(
              "QUOTA_EXCEEDED",
              "Active Grant budget reached; explicitly revoke an unused Grant before authorizing another.",
              429,
            );
          if(quota.pending>=MAX_PENDING_AUTHORIZATION_CODES)
            throw new ApiError('QUOTA_EXCEEDED','Pending authorization code capacity is full. Wait for old codes to expire.',429);
          const g: GrantRecord = {
            id: crypto.randomUUID(),
            agentId: a.agentId,
            workspaceId: a.workspaceId,
            bindingRevision: a.bindingRevision,
            permissions: [...a.permissionSnapshot],
            ...(a.contractVersion === 2 ? { contractVersion: 2 as const,
              audience: a.audience } : {}),
            credentialEpoch:c.credentialEpoch,
            state: "active",
            clientId: a.clientId,
            authorizationCodeExchangeStarted:false,
            authorizationReservationExpiresAt:a.expiresAt,
            expiresAt: a.contractVersion === 2 ? null : Date.now() + LEGACY_CONSENT_TTL_SECONDS * 1000,
            revision: 1,
          };
          a.state = "consumed";
          a.completionGrantId = g.id;
          this.db.put("approval/" + a.id, a);
          this.putGrant('grant/'+g.id,g);
          return {
            state: "approved",
            request: a.request,
            grant: g,
            props: {
              grantId: g.id,
              agentId: g.agentId,
              workspaceId: g.workspaceId,
              bindingRevision: g.bindingRevision,
              ...(g.contractVersion === 2 ? { contractVersion: 2 as const,
                audience: g.audience, clientId: g.clientId, credentialEpoch: g.credentialEpoch } : {}),
            },
          };
        }),
      );
    }
    if (path === "/internal/oauth/redirect-commit") {
      const b = await parseBody(request, 8192);
      fields(b, ["id", "handle", "grantId", "redirectTo"]);
      const approvalId = id(b.id),
        handleHash = await digest(str(b.handle, "handle", 128)),
        grantId = id(b.grantId),
        redirectTo = str(b.redirectTo, "redirectTo", 4096);
      return json(this.db.transaction(() => {
        const a = this.db.get<Approval>("approval/" + approvalId);
        if (!a || a.handleHash !== handleHash)
          throw new ApiError("AUTH_REQUIRED", "Invalid authorization handle.", 401);
        if (a.expiresAt <= Date.now())
          throw new ApiError("EXPIRED", "Authorization window expired before callback issuance.", 410);
        if (a.state !== "consumed" || a.completionGrantId !== grantId || a.completionFailed)
          throw new ApiError("CONFLICT", "Authorization is not awaiting this redirect.", 409);
        if (a.completionRedirect) {
          if (a.completionRedirect !== redirectTo)
            throw new ApiError("CONFLICT", "Authorization redirect cannot change.", 409);
          return { ok: true };
        }
        // Defense in depth: SDK validated redirect URI, but reject any
        // off-client callback. It contains a PKCE authorization code:
        // never include it in logs, audit events or admin projections.
        const expected = new URL(a.redirectUri), received = new URL(redirectTo);
        if (
          expected.protocol !== received.protocol ||
          expected.host !== received.host ||
          expected.origin !== received.origin ||
          expected.pathname !== received.pathname ||
          received.username || received.password || received.hash ||
          !received.searchParams.get("code") ||
          [...expected.searchParams].some(([key, value]) =>
            received.searchParams.get(key) !== value)
        ) throw new ApiError("INVALID_INPUT", "OAuth callback redirect does not match the approved client.");
        const g = this.db.get<GrantRecord>("grant/" + grantId);
        if (grantLifecycleState(g)!=='provisional' || g.agentId !== a.agentId ||
            g.workspaceId !== a.workspaceId || g.clientId !== a.clientId)
          throw new ApiError("REVOKED", "OAuth grant was invalidated.", 403);
        a.completionRedirect = redirectTo;
        this.db.put("approval/" + a.id, a);
        // The pinned SDK retains an unredeemed code for 600 seconds. Apply
        // the shorter contract deadline at the authoritative exchange
        // boundary; never edit the SDK's encrypted KV records.
        this.putGrant('grant/'+g.id,{...g,authorizationCodeExpiresAt:
          Math.min(Date.now()+AUTHORIZATION_CODE_TTL_MS,g.authorizationReservationExpiresAt??Infinity)});
        return { ok: true };
      }));
    }
    if (path === "/internal/oauth/abort-completion") {
      const b = await parseBody(request, 1024);
      fields(b, ["id", "handle", "grantId"]);
      const approvalId = id(b.id),
        handleHash = await digest(str(b.handle, "handle", 128)),
        grantId = id(b.grantId);
      return json(this.db.transaction(() => {
        const a = this.db.get<Approval>("approval/" + approvalId);
        if (!a || a.handleHash !== handleHash)
          throw new ApiError("AUTH_REQUIRED", "Invalid authorization handle.", 401);
        if (a.state !== "consumed" || a.completionGrantId !== grantId)
          throw new ApiError("CONFLICT", "Authorization cannot be aborted.", 409);
        if (a.completionRedirect)
          return { ok: false, alreadyCompleted: true };
        a.completionFailed = true;
        this.db.put("approval/" + a.id, a);
        const g = this.db.get<GrantRecord>("grant/" + grantId);
        if (g && g.state === "active") {
          g.state = "revoked";
          g.revokedAt = Date.now();
          g.revision++;
          this.putGrant('grant/'+g.id,g);
        }
        return { ok: true };
      }));
    }
    if(['/internal/oauth/exchange-seal','/internal/oauth/revoke-before','/internal/oauth/revoke-after'].includes(path)){
      const b=await parseBody(request,2048);
      fields(b,['userId','sdkGrantId','registryGrantId','clientId',
        ...(path==='/internal/oauth/exchange-seal'?['generation','grantType']:
          path==='/internal/oauth/revoke-before'?['cause']:[])]);
      const grantId=id(b.registryGrantId),sdkGrantId=id(b.sdkGrantId),key='grant/'+grantId;
      return json(this.db.transaction(()=>{
        const grant=this.db.get<GrantRecord|undefined>(key);
        if(!grant||b.userId!=='operator'||grant.clientId!==b.clientId||grant.sdkGrantId&&grant.sdkGrantId!==sdkGrantId)
          throw new ApiError('REVOKED','The original SDK Grant identity is unavailable.',403);
        if(path==='/internal/oauth/exchange-seal'){
          const phase=grantLifecycleState(grant);
          if((phase!=='active'&&(phase!=='exchanging'||b.grantType!=='authorization_code'))||
              grantEpochStatus(grant,this.core().credentialEpoch)!==undefined||
              b.grantType==='authorization_code'&&!grant.authorizationCodeExchangeStarted)
            throw new ApiError('REVOKED','The original Grant cannot accept a token seal.',403);
          if(typeof b.generation!=='string'||!/^[a-f0-9]{64}$/.test(b.generation)||
             !['authorization_code','refresh_token'].includes(String(b.grantType)))
            throw new ApiError('INVALID_INPUT','Verified SDK token generation is required.');
          this.storeSdkSeal(grant,sdkGrantId,b.generation);
        }else if(path==='/internal/oauth/revoke-before'){
          if(b.cause!=='refresh_token'&&b.cause!=='authorization_code_replay')
            throw new ApiError('INVALID_INPUT','Verified OAuth revocation cause required.');
          const cause=b.cause==='refresh_token'?'SDK_REFRESH_TOKEN':'SDK_AUTHORIZATION_CODE_REPLAY';
          if(grant.state!=='revoked'||!grant.sdkGrantId||!grant.sdkCleanupPending)
            this.putGrant(key,{...grant,state:'revoked',revokedAt:grant.revokedAt??Date.now(),revocationCause:grant.revocationCause??cause,
              revision:grant.state==='revoked'?grant.revision:nextGeneration(grant.revision),sdkGrantId,sdkCleanupPending:true,
              sdkReconcileAt:Date.now()+1000});
        }else {
          if(grant.state!=='revoked'||grant.sdkGrantId!==sdkGrantId)
            throw new ApiError('CONFLICT','SDK cleanup requires a committed revocation fence.',409);
          if(grant.sdkCleanupPending){
            const now=Date.now();
            this.putGrant(key,{...grant,sdkCleanupCheckedAt:now,sdkReconcileAt:now+60_000});
          }
        }
        return {ok:true};
      }));
    }
    // Token renewal authenticates consent, not current execution eligibility.
    if (path === "/internal/oauth/token-authorize") {
      const b = await parseBody(request);
      if(b.authorizationCodeExchange===true)await this.prepareGrantQuota();
      const decision=this.db.transaction(() => {
        const props=b.props as AuthProps|undefined;
        // Only this internal route receives the pinned SDK's decrypted
        // props after its PKCE, client, redirect and audience validation.
        const original=b.authorizationCodeExchange===true&&props
          ?this.db.get<GrantRecord|undefined>("grant/"+id(props.grantId)):undefined;
        if(b.authorizationCodeExchange===true&&original){
          if(original.authorizationCodeExchangeStarted===true)
            throw new ApiError('OAUTH_CODE_REPLAYED','Authorization code exchange already started.',403);
          if(!Number.isSafeInteger(original.authorizationCodeExpiresAt)||
              original.authorizationCodeExpiresAt!<=Date.now())
            throw new ApiError('OAUTH_CODE_EXPIRED','Authorization code expired or has no current issuance proof.',403);
        }
        const initial=b.authorizationCodeExchange===true;
        const auth=props?.contractVersion === 2
          ?this.authenticateConnector(b,true,initial)
          :this.authorize(b,{initialExchange:initial,renewal:!initial});
        const sdkGrantId=b.sdkGrantId===undefined?undefined:id(b.sdkGrantId);
        if(sdkGrantId&&(b.sdkUserId!=='operator'||auth.grant.clientId!==b.authenticatedClientId||
           auth.grant.sdkGrantId&&auth.grant.sdkGrantId!==sdkGrantId))
          throw new ApiError('REVOKED','The original SDK Grant identity changed.',403);
        if(b.authorizationCodeExchange===true){
          if(!original||original.id!==auth.grant.id)
            throw new ApiError('REVOKED','Authorization code Grant is unavailable.',403);
          const quota=this.catalog.grantQuota(Date.now(),this.core().credentialEpoch);
          if(quota.active+quota.exchanging>=configuredBudget(this.env.REGISTRY_GRANT_BUDGET,1000))
            throw new ApiError('QUOTA_EXCEEDED','No active OAuth consent slot is currently available.',429);
          // Never persist a projected/intersected permission snapshot here.
          this.putGrant('grant/'+original.id,{...original,authorizationCodeExchangeStarted:true,
            ...(sdkGrantId?{sdkGrantId,sdkReconcileAt:Date.now()+1000}:{})});
        }
        return {reconcile:initial&&sdkGrantId!==undefined,contractVersion:auth.grant.contractVersion??1,
          consentExpiresAt:auth.grant.expiresAt};
      });
      const {reconcile,...lifetime}=decision;
      const response=json({ok:true,...lifetime});
      if(reconcile)response.headers.set('X-Perch-Sdk-Reconcile','scheduled');
      return response;
    }
    if (path === "/internal/authorize") {
      const b = await parseBody(request);
      if(b.admitting!==undefined&&(b.admitting!==true||b.resultAccess===true))
        throw new ApiError('INVALID_INPUT','New admission and result access require distinct authorization purposes.');
      if ((b.props as AuthProps | undefined)?.contractVersion === 2 && b.target === undefined)
        return json(this.db.transaction(() => {
          const { agent, grant } = this.authenticateConnector(b);
          return { agent, grant };
        }));
      const admission=this.db.transaction(()=>{
        const authority=this.authorize(b);
        return {authority,allowed:b.admitting!==true||this.catalog.allowActivityAdmission()};
      });
      if(!admission.allowed){
        try{await this.scheduleCleanup();}catch{ /* Existing alarms and the next admission retry the bounded migration. */ }
        throw new ApiError('GATEWAY_DEGRADED','New operations are temporarily paused while Activity drains admitted completions.',503);
      }
      return json(admission.authority);
    }
    if (path === "/internal/v2/discover") {
      const b = await parseBody(request);
      const parsed = workspaceStatusV2Schema.safeParse(b.args);
      if (!parsed.success) throw new ApiError("INVALID_INPUT", "Invalid workspace_status arguments.");
      const args = parsed.data;
      return json(this.db.transaction(() => {
        const { agent, grant } = this.authenticateConnector(b);
        const common = { contractVersion: 2, connectorId: agent.id, serverTimeMs: Date.now() };
        if (!('target' in args))
          return { ...common, ...discoverAssignments(this.db, agent.id, grant.permissions, args.limit ?? 50, args.cursor) };
        const w = resolveTarget(this.db, agent.id, args.target);
        if (args.verifySource)
          throw new ApiError("UPGRADE_REQUIRED", "Verified browser source is unavailable during contract preparation.", 409);
        const readable = grant.permissions.includes('READ_SOURCE') && w.permissions.includes('READ_SOURCE');
        const observed = currentAssignmentObservation(w);
        const reason = readable ? 'NOT_VERIFIED_IN_REGISTRY' : 'SCOPE_DENIED';
        const revision = {value:null,verified:false,reason};
        const projection=projectAssignment(w,grant.permissions);
        return { ...common, ...projection,
          sourceRevision:revision,localRevision:revision,previewRevision:revision,savedRevision:revision,
          ...(args.detail === true ? {
            diagnostics: {
              observationEpoch:readable?observed?.epoch??null:null,
              bindingEpoch:readable?w.epoch:null,
              observationAgeMs:observed?Math.max(0,Date.now()-observed.observedAt):null,
              observationVerification:'HEARTBEAT_ONLY',
              blockers:[...(!w.binding?['UNBOUND']:[]),...(w.paused?['PAUSED']:[]),
                ...(w.transition?['TRANSITION_PENDING']:[]),
                ...(!observed?['NO_OBSERVATION']:observed.observedAt+60_000<Date.now()?['STALE_HEARTBEAT']:[])],
            },
            negotiatedLimits: {maxWorkspaces:50,maxFiles:1000,maxBatchActions:32,
              maxInlineResultBytes:256*1024,maxStagedFileBytes:16*1024*1024},
          } : {}) };
      }));
    }
    if (path === '/api/v1/tab/rebind-proof') {
      if (request.method !== 'POST') throw new ApiError('INVALID_INPUT', 'POST required.', 405);
      const body = await parseBody(request, 4096);
      fields(body, ['workspaceId', 'expectedRevision', 'binding', 'tabInstanceId', 'adapterVersion']);
      id(body.tabInstanceId, 'tabInstanceId');
      if (body.adapterVersion !== '2') throw new ApiError('UPGRADE_REQUIRED', 'Adapter protocol version 2 required.', 409);
      const hash = await digest(bearer(request));
      const proof = Array.from(crypto.getRandomValues(new Uint8Array(32)), (byte) => byte.toString(16).padStart(2, '0')).join('');
      const proofDigest = await digest(proof);
      const candidate = binding(body.binding);
      return json(this.db.transaction(() => {
        const core = this.auth(hash, true);
        this.requireDevelopmentContract(core);
        const w = requireAssignment(this.getWorkspace(id(body.workspaceId)));
        revision(body.expectedRevision, w.revision);
        if (candidate.browserInstallationId !== core.browserInstallationId)
          throw new ApiError('BINDING_MISMATCH', 'Destination editor installation differs.', 409);
        const row: EditorProof = { digest: proofDigest, binding: candidate, workspaceRevision: w.revision,
          credentialEpoch: core.credentialEpoch, expiresAt: Date.now() + 30_000 };
        this.db.put(bindingProofKey(w.id), row);
        return { proof, expiresAt: row.expiresAt };
      }));
    }
    if (path === '/internal/operator-restore-fence') {
      const b = await parseBody(request, 4096);
      return json(this.db.transaction(() => {
        const core = this.core(), w = requireAssignment(this.getWorkspace(id(b.workspaceId)));
        this.requireDevelopmentContract(core);
        if (!w.binding || w.transition || core.paused || w.paused || w.epoch !== b.epoch ||
            w.bindingRevision !== b.bindingRevision || core.credentialEpoch !== b.credentialEpoch ||
            !w.permissions.includes('WRITE_SOURCE'))
          throw new ApiError('SCOPE_DENIED', 'Exact Operator restore authority changed.', 403);
        const operationId = id(b.operationId);
        if (this.db.get('terminal-notice/' + w.id + '/' + operationId) ||
            this.db.get('resolution/' + w.id + '/' + operationId))
          throw new ApiError('CONFLICT', 'The exact Operator restore is already terminal.', 409);
        const key = 'reservation/' + w.binding.generatorId;
        const current = this.db.get<{operationId: string; workspaceId: string; epoch?: number; operatorRestore?: boolean}>(key);
        if (current?.operatorRestore && current.operationId === operationId &&
            current.workspaceId === w.id && current.epoch === w.epoch) return {operationId};
        if (current || b.action !== 'acquire')
          throw new ApiError('TRANSITION_BLOCKED', 'An exact Operator restore writer reservation is unavailable.', 409);
        this.db.put(key, {operationId, workspaceId: w.id, epoch: w.epoch, operatorRestore: true});
        return {operationId};
      }));
    }
    if (path === "/internal/lease-check") {
      const b = await parseBody(request),
        c = this.core(),
        w = this.getWorkspace(id(b.workspaceId));
      if (
        c.credentialEpoch !== b.credentialEpoch ||
        c.paused ||
        w.paused ||
        w.epoch !== b.epoch ||
        w.bindingRevision !== b.bindingRevision ||
        !w.binding
      )
        throw new ApiError("REVOKED", "Lease binding or policy changed.", 403);
      if (w.contractVersion === 2) {
        this.requireDevelopmentContract(c);
        // A clean, unassigned Workspace still needs browser lease validation
        // for the owner's manager rebind. It has no Connector storage grant.
        // Only a current, active assigned v2 Connector may receive the
        // privileged storageScope projection below.
        const assignment=requireAssignment(w);
        if(assignment.connectorId){
          const connector=this.getAgent(assignment.connectorId);
          if(connector.contractVersion!==2||connector.suspended||
             assignment.transition)
            throw new ApiError("REVOKED",
              "Active Connector/Assignment authority is unavailable.",403);
        }
        if (b.adapterVersion !== '2') throw new ApiError('UPGRADE_REQUIRED', 'Adapter protocol version 2 required.', 409);
        if (b.dirty === null || typeof b.dirty === 'boolean') {
          const now = Date.now();
          const parsed=capabilityObservationSchema.safeParse(b.capabilities);
          if(b.capabilities!==undefined&&!parsed.success)
            throw new ApiError('INVALID_INPUT','Invalid fixed capability observation.');
          const capabilities=parsed.success?parsed.data:undefined;
          if (!currentAssignmentObservation(assignment) || !w.observation ||
              w.observation.dirty !== b.dirty ||
              canonical(w.observation.capabilities??null)!==canonical(capabilities??null) ||
              w.observation.observedAt + 60_000 <= now) {
            w.observation = { epoch: w.epoch, assignmentGeneration:assignment.assignmentGeneration,
              bindingGeneration:assignment.bindingGeneration, dirty: b.dirty, observedAt: now,
              ...(capabilities?{capabilities}:{}) };
            this.db.put('workspace/' + w.id, w);
            if (capabilities?.capture && w.contractVersion === 2 && !w.paused && !w.transition && w.connectorId)
              this.db.put('rollout/pixel-capture', { workspaceId: w.id });
          }
        }
      }
      return json({ permissions: w.permissions,
        // Authoritative browser-lease storage scope. This is derived from the
        // Registry's current Binding/Assignment, not from a content message.
        ...(w.contractVersion === 2 && w.connectorId ? { storageScope: {
          workspaceId: w.id, connectorId: w.connectorId,
          assignmentGeneration: w.assignmentGeneration,
          bindingGeneration: w.bindingGeneration,
          bindingRevision: w.bindingRevision, epoch: w.epoch,
          installationId: w.binding.browserInstallationId,
          generatorId: w.binding.generatorId, draftId: w.binding.draftId,
        }} : {}),
      });
    }
    if (path === "/internal/claim") {
      const b = await parseBody(request),
        hash = await digest(str(b.credential, "credential", 1024)),
        proposed = binding(b.binding),
        workspaceId = id(b.workspaceId);
      return json(
        this.db.transaction(() => {
          const c = this.auth(hash, true),
            w = this.getWorkspace(workspaceId);
          if (c.paused || w.paused)
            throw new ApiError("PAUSED", "Execution is paused.", 403);
          if (w.transition) throw new ApiError('TRANSITION_BLOCKED', 'Workspace transition is pending.', 409);
          if (w.contractVersion === 2) {
            this.requireDevelopmentContract(c);
            const assignment=requireAssignment(w);
            if(b.clientKind==="firefox-xpi"){
              if(!assignment.connectorId)
                throw new ApiError("CONNECTOR_REQUIRED","Assign a Connector before claiming an XPI storage lease.",409);
              const connector=this.getAgent(assignment.connectorId);
              if(connector.contractVersion!==2||connector.suspended)
                throw new ApiError("REVOKED","Active Connector authority is unavailable.",403);
            }
            if (b.adapterVersion !== '2')
              throw new ApiError('UPGRADE_REQUIRED', 'Adapter protocol version 2 required.', 409);
          } else if (b.adapterVersion === '2') {
            throw new ApiError('UPGRADE_REQUIRED', 'Workspace uses adapter protocol version 1.', 409);
          }
          if (
            !w.binding ||
            canonical(w.binding) !== canonical(proposed) ||
            w.binding.browserInstallationId !== c.browserInstallationId
          )
            throw new ApiError(
              "BINDING_MISMATCH",
              "Workspace binding differs from current editor.",
              409,
            );
          // Legacy (v0.1.4) incorrectly held the generator writer on
          // a terminal CSS-only viewport reset. Release only when a matched,
          // authenticated Durable Object terminal notice proves its scope.
          // No outcome is rewritten or claimed successful.
          const reservationKey = "reservation/" + w.binding.generatorId;
          const held = this.db.get<{workspaceId:string;operationId:string}>(reservationKey);
          if (held?.workspaceId === w.id) {
            const notice = this.db.get<{
              phase:string; event?:{
                operationId:string;workspaceId:string;tool:string;phase:string;
                bindingRevision:number;epoch:number;
              };
            }>("terminal-notice/" + w.id + "/" + held.operationId);
            const ev = notice?.event;
            if (ev && ev.operationId === held.operationId &&
                ev.workspaceId === w.id && ev.tool === "set_viewport_size" &&
                (notice?.phase === "PARTIAL" || notice?.phase === "UNKNOWN") &&
                ev.phase === notice.phase && ev.bindingRevision === w.bindingRevision &&
                Number.isSafeInteger(ev.epoch) && ev.epoch <= w.epoch)
              this.db.delete(reservationKey);
          }
          return { workspace: w, credentialEpoch: c.credentialEpoch };
        }),
      );
    }
    if(path==='/internal/v2/operation-journal-proof'){
      const b=await parseBody(request,8192),operationId=id(b.operationId);
      return json(this.db.transaction(()=>{
        const {workspace:w,grant,agent}=this.authorize(b);
        const core=this.core();
        const parent=this.db.get<{workspaceId:string;epoch:number;state:string;target?:string;grantId?:string;
          segments?:SegmentRequest[];segmentWindows?:(SegmentWindow|null)[];
          transferRecoveryOnly?:true;segmentActions?:SegmentActionReceipt[];actionBoundary?:SegmentActionBoundary}>('permit/'+operationId);
        const active=['DISPATCHED','RUNNING'].includes(String(b.phase));
        const terminal=['SUCCEEDED','REJECTED','CANCELLED','UNKNOWN','PARTIAL'].includes(String(b.phase));
        if(!w.binding||w.contractVersion!==2||core.credentialEpoch!==b.credentialEpoch||
          w.epoch!==b.epoch||w.bindingRevision!==b.bindingRevision||!parent||
          parent.workspaceId!==w.id||parent.epoch!==w.epoch||
          !(parent.state==='consumed'&&parent.target===b.target&&parent.grantId===grant.id||
            terminal&&parent.state==='terminal')||!(active||terminal))
          throw new ApiError('SCOPE_DENIED','Exact operation journal authority unavailable.',403);
        const permissions=grant.permissions.filter(p=>w.permissions.includes(p));
        const segment=parent.segments?.at(-1);
        const required=Array.isArray(b.permissions)?b.permissions:[];
        // This is evidence of an already-consumed segment, not a new permit.
        // Do not extend journal-only authority into a source-read capability.
        const computeSegment=['execute_js','batch'].includes(String(b.tool))&&b.phase==='RUNNING'&&
          parent.state==='consumed'&&!parent.transferRecoveryOnly&&
          ['COMPUTE','WRITE_SOURCE'].every(p=>required.includes(p)&&permissions.includes(p))&&
          !permissions.includes('READ_SOURCE')&&
          (segment?.kind==='read-view'||segment?.kind==='source-publication')?segment:undefined;
        const writeAuthority=['page_eval','fetch_url','fetch_generator','batch'].includes(String(b.tool))&&b.phase==='RUNNING'&&
          parent.state==='consumed'&&!parent.transferRecoveryOnly&&
          required.includes('WRITE_SOURCE')&&permissions.includes('WRITE_SOURCE')&&
          !permissions.includes('READ_SOURCE');
        const writeSegment=writeAuthority&&segment&&
          ['preview-effect','public-get','public-post','source-publication'].includes(segment.kind)?segment:undefined;
        const action=computeSegment?.kind==='source-publication'?parent.segmentActions?.[computeSegment.sequence]:undefined;
        const writeAction=writeSegment?.kind==='source-publication'?parent.segmentActions?.[writeSegment.sequence]:undefined;
        const writeSeal=writeAction?.stageSeal&&parent.actionBoundary?.steps.some(step=>step.index===writeAction.actionIndex&&
          step.kind==='source-publication'&&step.resultPublication)?writeAction:undefined;
        const rootSegment=segment?.kind==='source-publication'&&b.phase==='RUNNING'&&parent.state==='consumed'&&
          !parent.transferRecoveryOnly&&required.includes('WRITE_SOURCE')&&
          ['READ_SOURCE','WRITE_SOURCE'].every(permission=>permissions.includes(permission))?segment:undefined;
        const segmentWindow=segment?.kind==='source-publication'&&(computeSegment||writeSegment||rootSegment)
          ?parent.segmentWindows?.[segment.sequence]:undefined;
        return {operationId,grantId:grant.id,permissions,...(computeSegment?{computeSegment}:{}),
          ...(action?.stageSeal?{computeSeal:action}:{}),
          ...(segmentWindow?{segmentWindow}:{}),
          ...(writeAuthority?{writeAuthority:true}:{}),...(writeSegment?{writeSegment}:{}),
          ...(writeSeal?{writeSeal}:{}),
          ...(rootSegment?{rootSegment}:{}),
          storageScope:{workspaceId:w.id,connectorId:agent.id,assignmentGeneration:w.assignmentGeneration,
            bindingGeneration:w.bindingGeneration,bindingRevision:w.bindingRevision,epoch:w.epoch,
            installationId:w.binding.browserInstallationId,generatorId:w.binding.generatorId,draftId:w.binding.draftId}};
      }));
    }
    if(path==='/internal/v2/capture-proof'){
      const b=await parseBody(request,8192),parsed=captureProofSchema.safeParse(b.capture);
      if(!parsed.success)throw new ApiError('INVALID_INPUT','Exact capture scope required.');
      const {scope,maxDimension,flight}=parsed.data;
      const proofDigest=await digest(capturePermitPayload(scope,maxDimension));
      return json(this.db.transaction(()=>{
        const {workspace:w,grant,agent,policyRevision}=this.authorize({...b,
          permissions:['PREVIEW_CONTROL','CAPTURE_PREVIEW'],mutating:false,tool:'capture_page_image'});
        const parent=this.db.get<{workspaceId:string;epoch:number;state:string;target?:string;grantId?:string;
          segments?:SegmentRequest[];segmentWindows?:(SegmentWindow|null)[];transferRecoveryOnly?:true;
          actionBoundary?:SegmentActionBoundary;captureFlights?:Record<number,string>}|undefined>('permit/'+id(scope.operationId));
        const segment=parent?.segments?.at(-1);
        if(scope.deadlineMs<=Date.now()||scope.target!==b.target||scope.workspaceId!==w.id||
          scope.connectorId!==agent.id||scope.grantId!==grant.id||scope.assignmentGeneration!==w.assignmentGeneration||
          scope.bindingGeneration!==w.bindingGeneration||scope.bindingRevision!==w.bindingRevision||
          scope.epoch!==w.epoch||scope.policyRevision!==policyRevision||scope.permissionRevision!==(w.permissionRevision??1)||
          !w.binding||scope.generatorId!==w.binding.generatorId||scope.draftId!==w.binding.draftId||
          !parent||parent.state!=='consumed'||parent.transferRecoveryOnly||parent.workspaceId!==w.id||
          parent.epoch!==w.epoch||parent.target!==scope.target||parent.grantId!==grant.id||
          segment?.kind!=='capture'||segment.digest!==proofDigest)
          throw new ApiError('SCOPE_DENIED','Capture has no exact current consumed segment.',403);
        const window=segmentWindowSchema.safeParse(parent.segmentWindows?.[segment.sequence]);
        if(!window.success||window.data.expiresAt<=Date.now())
          throw new ApiError('TIMEOUT','The original capture segment expired.',409);
        if(parent.actionBoundary?.captureFlightVersion===1){
          if(!flight||flight.sequence!==segment.sequence)
            throw new ApiError('SCOPE_DENIED','The exact original capture flight is required.',403);
          const claimed=parent.captureFlights?.[flight.sequence];
          if(flight.phase==='claim'){
            if(claimed!==undefined)
              throw new ApiError('CONFLICT','The capture segment already has an acquisition.',409);
            this.db.put('permit/'+scope.operationId,{...parent,captureFlights:{...parent.captureFlights,[flight.sequence]:flight.id}});
          }else if(claimed!==flight.id)
            throw new ApiError('SCOPE_DENIED','The original capture acquisition could not be verified.',403);
        }else if(flight)
          throw new ApiError('INCOMPATIBLE_VERSION','The original capture segment has no flight contract.',409);
        return {operationId:scope.operationId,digest:proofDigest,issuedAt:window.data.issuedAt,
          expiresAt:Math.min(scope.deadlineMs,window.data.expiresAt),
          ...(flight?{flightId:flight.id,segmentSequence:flight.sequence}:{})};
      }));
    }
    if (path === '/internal/v2/segment') {
      const b = await parseBody(request, 8192);
      const parsed = segmentRequestSchema.safeParse(b.segment);
      if (!parsed.success || (b.props as AuthProps | undefined)?.contractVersion !== 2)
        throw new ApiError('INVALID_INPUT', 'Exact v2 segment required.');
      const segment = parsed.data;
      const {operationDeadlineMs,leaseExpiresAt}=b;
      if(typeof operationDeadlineMs!=='number'||typeof leaseExpiresAt!=='number'||
         !Number.isSafeInteger(operationDeadlineMs)||!Number.isSafeInteger(leaseExpiresAt))
        throw new ApiError('INVALID_INPUT','The original segment deadlines are required.');
      return json(this.db.transaction(() => {
        const {workspace: w, grant,policyRevision} = this.authorize({...b,resultAccess:false});
        const operationId = id(b.operationId);
        const key = 'permit/' + operationId;
        const parent = this.db.get<{workspaceId: string; epoch: number; state: string; target?: string;
          grantId?: string; segments?: SegmentRequest[]; transferRecoveryOnly?: true;
          dispatchScope?:{connectorId:string;bindingRevision:number;requiredPermissions:string[]};
          dispatchPlanVersion?:2|3|4; allowedKinds?:SegmentRequest['kind'][]; intentBoundary?:SegmentBoundary;
          actionBoundary?:SegmentActionBoundary;actionCursor?:{step:number;used:number};
          segmentActions?:SegmentActionReceipt[];segmentWindows?:(SegmentWindow|null)[];deadlineMs?:number;planDigest?:string} | undefined>(key);
        if (!parent || parent.state !== 'consumed' || parent.workspaceId !== w.id || parent.grantId !== grant.id ||
            parent.target !== b.target || parent.epoch !== w.epoch || b.epoch !== w.epoch ||
            b.bindingRevision !== w.bindingRevision)
          throw new ApiError('STALE_EPOCH', 'Segment has no current consumed parent authority.', 409);
        const dispatchScope=parent.dispatchScope;
        if(dispatchScope&&(dispatchScope.connectorId!==grant.agentId||dispatchScope.bindingRevision!==w.bindingRevision||
          !Array.isArray(b.permissions)||JSON.stringify([...b.permissions].sort())!==JSON.stringify(dispatchScope.requiredPermissions)))
          throw new ApiError('SCOPE_DENIED','The segment scope differs from the original dispatch authority.',403);
        if (parent.transferRecoveryOnly)
          throw new ApiError('SCOPE_DENIED', 'Transfer recovery has no effect-capable segment authority.', 403);
        if(parent.dispatchPlanVersion===2&&!parent.allowedKinds?.includes(segment.kind))
          throw new ApiError('SCOPE_DENIED','The segment kind is outside the admitted effect plan.',403);
        const previous = parent.segments ?? [];
        if (segment.sequence !== previous.length || previous.length >= 128)
          throw new ApiError('CONFLICT', 'Segment permit is already consumed or out of sequence.', 409);
        const issuedAt=Date.now(),expiresAt=Math.min(issuedAt+MAX_SEGMENT_LIFETIME_MS,leaseExpiresAt,operationDeadlineMs,
          parent.deadlineMs??parent.actionBoundary?.deadlineMs??parent.intentBoundary?.deadlineMs??Infinity);
        if(expiresAt<=issuedAt)
          throw new ApiError('TIMEOUT','The lease or operation expired before the segment was issued.',409);
        if(parent.dispatchPlanVersion===3){
          if(!parent.intentBoundary)
            throw new ApiError('GATEWAY_DEGRADED','The retained segment boundary is unavailable.',503);
          const {boundary,deadlineMs,permissionRevision,policyRevision:originalPolicy}=parent.intentBoundary;
          if(deadlineMs<=Date.now()||(w.permissionRevision??1)!==permissionRevision||policyRevision!==originalPolicy)
            throw new ApiError('STALE_EPOCH','The admitted segment authority expired or changed.',409);
          const used=previous.filter(entry=>entry.kind===segment.kind).length;
          if(used>=(boundary.limits[segment.kind]??0))
            throw new ApiError('SCOPE_DENIED','The segment exceeds the admitted effect plan.',403);
          if(carriesAdmittedIntent(segment.kind)){
            const expected=boundary.intents[previous.filter(entry=>carriesAdmittedIntent(entry.kind)).length];
            if(expected?.kind!==segment.kind||expected.digest!==segment.digest)
              throw new ApiError('SCOPE_DENIED','The segment intent is outside the admitted action order.',403);
          }
        }
        let actionCursor=parent.actionCursor;
        let actionReceipt:SegmentActionReceipt|undefined;
        if(parent.dispatchPlanVersion===4){
          const plan=parent.actionBoundary;
          if(!plan||(parent.segmentActions?.length??0)!==previous.length)
            throw new ApiError('GATEWAY_DEGRADED','The retained action boundary is unavailable.',503);
          if(plan.deadlineMs<=Date.now()||(w.permissionRevision??1)!==plan.permissionRevision||policyRevision!==plan.policyRevision)
            throw new ApiError('STALE_EPOCH','The admitted action authority expired or changed.',409);
          if(plan.captureFlightVersion===1&&segment.kind==='capture'){
            const identity=b.captureIdentity as {generatorId?:unknown;draftId?:unknown}|undefined;
            if(!identity||!w.binding||identity.generatorId!==w.binding.generatorId||identity.draftId!==w.binding.draftId)
              throw new ApiError('SCOPE_DENIED','The original capture Binding does not match.',403);
          }
          let {step,used}=actionCursor??{step:0,used:0};
          let expected=plan.steps[step];
          while(used===0&&expected?.omittable&&(b.actionIndex!==expected.index||segment.kind!==expected.kind))
            expected=plan.steps[++step];
          if(!expected||expected.index!==b.actionIndex||expected.kind!==segment.kind||used>=expected.invocations||
             expected.digest!==undefined&&expected.digest!==segment.digest||used>0&&previous.at(-1)?.digest!==segment.digest)
            throw new ApiError('SCOPE_DENIED','The segment is outside the admitted action or its prerequisites.',403);
          if(expected.previewIntentDigest!==undefined){
            const preview=previewIntentSchema.safeParse(b.previewIntent);
            if(segment.kind!=='preview-effect'||typeof parent.target!=='string'||!preview.success||
              preview.data.intentDigest!==expected.previewIntentDigest||
              expected.previewSourceRevision!==undefined&&preview.data.sourceRevision!==expected.previewSourceRevision||
              createHash('sha256').update(previewEffectExecutionPayload({target:parent.target,operationId},expected.index,preview.data))
                .digest('hex')!==segment.digest)
              throw new ApiError('SCOPE_DENIED','The preview invocation does not match the admitted intent.',403);
          }else if(b.previewIntent!==undefined)
            throw new ApiError('SCOPE_DENIED','The admitted action has no preview invocation.',403);
          const stageSeal=b.stageSeal;
          if(expected.stagedCompute||expected.filePublication||expected.resultPublication?
            (typeof stageSeal!=='string'||!versionedOperationDigest.test(stageSeal)):stageSeal!==undefined)
            throw new ApiError('SCOPE_DENIED','The segment has no exact staged publication seal.',403);
          actionCursor=++used===expected.invocations?{step:step+1,used:0}:{step,used};
          actionReceipt={actionIndex:expected.index,...(typeof stageSeal==='string'?{stageSeal,planDigest:plan.planDigest}:{})};
        }
        const window={issuedAt,expiresAt};
        const segmentWindows=parent.segmentWindows??previous.map(()=>null);
        if(segmentWindows.length!==previous.length)
          throw new ApiError('GATEWAY_DEGRADED','The retained segment windows are inconsistent.',503);
        this.db.put(key, {...parent, segments: [...previous, segment],segmentWindows:[...segmentWindows,window],
          ...(actionCursor?{actionCursor}:{}),
          ...(actionReceipt?{segmentActions:[...parent.segmentActions??[],actionReceipt]}:{})});
        return {operationId, sequence: segment.sequence,kind:segment.kind,digest:segment.digest,target:b.target,
          workspaceId:w.id,connectorId:grant.agentId,grantId:grant.id,bindingRevision:w.bindingRevision,epoch:w.epoch,
          ...(parent.planDigest?{planDigest:parent.planDigest}:{}),...window,...actionReceipt};
      }));
    }
    if (path === "/internal/dispatch") {
      const b = await parseBody(request);
      return json(
        this.db.transaction(() => {
          const result = this.authorize({...b,resultAccess:false}),
            w = result.workspace;
          revision(b.bindingRevision, w.bindingRevision);
          if (b.epoch !== w.epoch)
            throw new ApiError("STALE_EPOCH", "Workspace epoch changed.", 409);
          const operationId = id(b.operationId);
          const effectRisk=isEffectRisk(b.effectRisk)?b.effectRisk:undefined;
          if(b.effectRisk!==undefined&&(!effectRisk||b.dispatchIntent===undefined))
            throw new ApiError('INVALID_INPUT','Effect risk requires the exact sealed dispatch plan.');
          let dispatchIdentity:string|undefined;
          let allowedKinds:SegmentRequest['kind'][]|undefined;
          let intentBoundary:SegmentBoundary|undefined;
          let actionBoundary:SegmentActionBoundary|undefined;
          let deadlineMs:number|undefined;
          let planDigest:string|undefined;
          let dispatchScope:{connectorId:string;bindingRevision:number;requiredPermissions:string[]}|undefined;
          if(b.dispatchIntent!==undefined){
            const parsed=dispatchIntentSchema.safeParse(b.dispatchIntent);
            if(!parsed.success||result.grant.contractVersion!==2||typeof b.target!=='string')
              throw new ApiError('INVALID_INPUT','Exact versioned dispatch attempt required.');
            const intent=parsed.data,now=Date.now();
            const kinds=intent.version===2?intent.allowedKinds:intent.version===3?Object.keys(intent.boundary.limits):
              intent.version===4?intent.steps.map(step=>step.kind):undefined;
            if(effectRisk&&effectRisk!=='MUTATION'&&(!kinds||kinds.some(kind=>kind!=='read-view'&&kind!=='capture'&&
              (effectRisk!=='TRANSIENT_VIEWPORT'||kind!=='preview-effect'))))
              throw new ApiError('SCOPE_DENIED','The sealed dispatch kinds exceed the declared effect risk.',403);
            deadlineMs=intent.deadlineMs;
            planDigest=intent.planDigest;
            if(intent.version===2)allowedKinds=intent.allowedKinds;
            if(intent.version===3)intentBoundary={boundary:intent.boundary,deadlineMs:intent.deadlineMs,
              permissionRevision:intent.permissionRevision,policyRevision:intent.policyRevision};
            if(intent.version===4)actionBoundary={planDigest:intent.planDigest,steps:intent.steps,deadlineMs:intent.deadlineMs,
              permissionRevision:intent.permissionRevision,policyRevision:intent.policyRevision,
              ...(intent.captureFlightVersion===1?{captureFlightVersion:1}:{})};
            if(intent.deadlineMs<=now||intent.reconcileAt<=now)
              throw new ApiError('TIMEOUT','The original dispatch attempt expired.',409);
            if(b.workspaceId!==w.id||intent.policyRevision!==result.policyRevision||intent.permissionRevision!==(w.permissionRevision??1)||
               !Array.isArray(b.permissions)||!b.permissions.every(permission=>intent.permissions.includes(permission)))
              throw new ApiError('STALE_EPOCH','The admitted dispatch scope or permission revision changed.',409);
            dispatchIdentity=versionedReceiptDigest(dispatchIdentityPayload({operationId,target:b.target,workspaceId:w.id,
              connectorId:result.agent.id,grantId:result.grant.id,bindingRevision:w.bindingRevision,epoch:w.epoch},intent));
            dispatchScope={connectorId:result.agent.id,bindingRevision:w.bindingRevision,requiredPermissions:[...b.permissions].sort()};
          }
          const authority=dispatchIdentity?{...result,dispatchIdentity}:result;
          // Cancellation/expiry may publish before a delayed dispatch RPC.
          // A receipt is terminal authority even without a consumed permit.
          if(this.db.get("terminal-notice/"+w.id+"/"+operationId)!==undefined)
            throw new ApiError("CONFLICT","Operation already has a terminal receipt.",409);
          const prior = this.db.get<{
            workspaceId: string;
            epoch: number;
            state: string;
            dispatchIdentity?:string;
            dispatchScope?:typeof dispatchScope;
            target?:string;
            grantId?:string;
            effectRisk?:EffectRisk;
          }>("permit/" + operationId);
          if (prior) {
            if (
              prior.workspaceId !== w.id ||
              prior.epoch !== w.epoch ||
              prior.state !== "consumed" ||
              prior.dispatchIdentity!==dispatchIdentity||
              prior.effectRisk!==effectRisk||
              (prior.dispatchScope!==undefined&&JSON.stringify(prior.dispatchScope)!==JSON.stringify(dispatchScope))||
              (result.grant.contractVersion===2&&(prior.target!==b.target||prior.grantId!==result.grant.id))
            )
              throw new ApiError(
                "CONFLICT",
                "Dispatch permit is terminal or belongs to a different attempt.",
                409,
              );
            return authority;
          }
          const transferRecoveryOnly = b.transferRecoveryOnly === true && w.contractVersion === 2 && b.tool === 'write';
          this.db.put("permit/" + operationId, {
            workspaceId: w.id,
            epoch: w.epoch,
            createdAt: Date.now(),
            state: "consumed",
            ...(result.grant.contractVersion === 2 ? {target: b.target, grantId: result.grant.id} : {}),
            ...(dispatchIdentity ? {dispatchIdentity,dispatchScope} : {}),
            ...(effectRisk?{effectRisk}:{}),
            ...(allowedKinds ? {dispatchPlanVersion:2,allowedKinds} : {}),
            ...(intentBoundary ? {dispatchPlanVersion:3,intentBoundary} : {}),
            ...(actionBoundary ? {dispatchPlanVersion:4,actionBoundary} : {}),
            ...(deadlineMs===undefined?{}:{deadlineMs}),
            ...(planDigest===undefined?{}:{planDigest}),
            ...(transferRecoveryOnly ? {transferRecoveryOnly: true} : {}),
          });
          if (!transferRecoveryOnly && requiresGeneratorReservation(String(b.tool ?? ''), b.mutating === true) && w.binding) {
            const key = "reservation/" + w.binding.generatorId,
              existing = this.db.get<{
                workspaceId: string;
                operationId: string;
              }>(key);
            if (
              existing &&
              (existing.workspaceId !== w.id ||
                existing.operationId !== b.operationId)
            )
              throw new ApiError(
                "TAB_BUSY",
                "Another Workspace owns the generator writer reservation.",
                409,
              );
            this.db.put(key, {
              workspaceId: w.id,
              operationId: id(b.operationId),
              epoch: w.epoch,
            });
          }
          return authority;
        }),
      );
    }
    if (path === "/internal/epoch") {
      const b = await parseBody(request);
      return json(
        this.db.transaction(() => {
          const w = this.getWorkspace(id(b.workspaceId));
          if (b.expectedEpoch !== w.epoch || w.transition ||
              (b.expectedBindingRevision !== undefined && b.expectedBindingRevision !== w.bindingRevision))
            throw new ApiError("STALE_EPOCH", "Epoch or Binding changed.", 409);
          w.epoch = nextGeneration(w.epoch);
          this.db.put("workspace/" + w.id, w);
          return { epoch: w.epoch };
        }),
      );
    }
    if(path==='/internal/resolution-applied'){
      const b=await parseBody(request,1024);
      fields(b,['workspaceId','operationId','epoch','bindingRevision','resolutionDigest']);
      const workspaceId=id(b.workspaceId),operationId=id(b.operationId);
      if(!Number.isSafeInteger(b.epoch)||!Number.isSafeInteger(b.bindingRevision)||
        typeof b.resolutionDigest!=='string'||!versionedOperationDigest.test(b.resolutionDigest))
        throw new ApiError('INVALID_INPUT','An exact Workspace resolution acknowledgement is required.');
      this.db.transaction(()=>{
        const key='resolution/'+workspaceId+'/'+operationId;
        const stored=this.db.get<ResolutionRecord>(key);
        if(!stored||stored.epoch!==b.epoch||stored.bindingRevision!==b.bindingRevision||
          versionedReceiptDigest(resolutionEvidence(stored))!==b.resolutionDigest)
          throw new ApiError('CONFLICT','Workspace acknowledgement differs from the original Registry resolution.',409);
        if(stored.workspaceAppliedAt===undefined){
          this.db.put(key,{...stored,workspaceAppliedAt:Date.now()});
          const noticeKey='terminal-notice/'+workspaceId+'/'+operationId;
          const notice=this.db.get<TerminalResolutionClock>(noticeKey);
          if(notice)this.db.put(noticeKey,resolutionNoticeClock(notice,stored.timestamp+operationSummaryMs,false));
        }
      });
      return json({ok:true});
    }
    if(path==='/internal/terminal-ack'){
      const b=await parseBody(request,1024);
      fields(b,['workspaceId','operationId','delivery']);
      const workspaceId=id(b.workspaceId),operationId=id(b.operationId);
      const candidate=b.delivery as Partial<TerminalDeliveryAcceptance>|undefined;
      const sequence=terminalDeliverySequence(candidate?.sequence);
      const hash=candidate?.digest;
      if(typeof hash!=='string'||!/^v2:[a-f0-9]{64}$/.test(hash))
        throw new ApiError('INVALID_INPUT','An exact delivery acknowledgement digest is required.');
      const delivery={sequence,digest:hash};
      return json(this.db.transaction(()=>{
        const key='terminal-notice/'+workspaceId+'/'+operationId;
        const notice=this.db.get<TerminalResolutionClock&{event?:{resolution?:unknown}}>(key);
        if(!notice&&terminalSequenceSettled(terminalFrontier(this.db,workspaceId),sequence))
          return {ok:true,compactedSequence:sequence};
        if(!notice||!terminalAcceptanceMatches(notice.delivery,delivery))
          throw new ApiError('TERMINAL_RECONCILIATION_REQUIRED','The original terminal delivery could not be verified.',409);
        if(notice.sourceAcknowledgedAt===undefined){
          const reservation='terminal-sequence/v1/'+workspaceId+'/'+sequence;
          if(this.db.get(reservation)!==operationId)
            throw new ApiError('TERMINAL_RECONCILIATION_REQUIRED','The original delivery sequence requires reconciliation.',409);
          acknowledgeTerminalSequence(this.db,workspaceId,sequence);
          const now=Date.now();
          const resolution=notice.event?.resolution?this.db.get<ResolutionRecord>('resolution/'+workspaceId+'/'+operationId):undefined;
          const acknowledged={...notice,sourceAcknowledgedAt:now};
          this.db.put(key,resolutionNoticeClock(acknowledged,now+operationSummaryMs,
            resolution!==undefined&&resolution.workspaceAppliedAt===undefined));
          this.db.delete(reservation);
        }
        return {ok:true,delivery};
      }));
    }
    if (path === "/internal/terminal"||path==='/internal/terminal/retired') {
      // Earlier Workspace writers may still need to deliver their original
      // unversioned notices. The byte allowance applies to new reservations.
      const noticeVersion = request.headers.get(TERMINAL_NOTICE_VERSION_HEADER);
      if(noticeVersion!==null&&noticeVersion!=='1')
        throw new ApiError('INVALID_INPUT','Terminal notice version is unsupported.');
      const b = await parseBody(request,noticeVersion==='1'?TERMINAL_NOTICE_BYTES:undefined);
      const digest=b.receiptDigest;
      if(digest!==undefined&&(typeof digest!=='string'||!/^(v2:)?[a-f0-9]{64}$/.test(digest)))
        throw new ApiError('INVALID_INPUT','Terminal notice receipt digest is malformed.');
      const delivery=b.deliverySequence===undefined?undefined:
        {sequence:terminalDeliverySequence(b.deliverySequence),digest:terminalDeliveryDigest(b)};
      if(delivery&&noticeVersion!=='1')
        throw new ApiError('INVALID_INPUT','Sequenced terminal delivery requires the bounded notice contract.');
      const workspaceId=id(b.workspaceId),operationId=id(b.operationId);
      const acceptedDigest=this.db.transaction(() => {
        if (
          ![
            "SUCCEEDED",
            "REJECTED",
            "UNKNOWN",
            "PARTIAL",
            "CANCELLED",
          ].includes(String(b.status))
        )
          throw new ApiError(
            "INVALID_INPUT",
            "Terminal notice status required.",
          );
        const key = "terminal-notice/" + workspaceId + "/" + operationId,
          prior = this.db.get<{phase:string;receiptDigest?:string;dispatchWitness?:{receiptDigest:string};delivery?:TerminalDeliveryAcceptance;
            event?:{epoch?:unknown;bindingRevision?:unknown;tool?:unknown;traceId?:unknown}}>(key);
        const w=this.db.get<WorkspaceRecord>('workspace/'+workspaceId);
        const matchingScope=prior?.event!==undefined&&prior.event.epoch===b.epoch&&
          prior.event.bindingRevision===b.bindingRevision&&prior.event.tool===b.tool&&prior.event.traceId===b.traceId;
        if(path==='/internal/terminal/retired'){
          const retainedDigest=prior?.receiptDigest??prior?.dispatchWitness?.receiptDigest;
          if(w||!prior||!matchingScope||prior.phase!==b.status||retainedDigest===undefined||retainedDigest!==digest||
            (delivery?!terminalAcceptanceMatches(prior.delivery,delivery):prior.delivery!==undefined))
            throw new ApiError('TERMINAL_RECONCILIATION_REQUIRED','Retired Workspace has no verified exact terminal delivery.',409);
          return retainedDigest;
        }
        if(!w){
          if(prior)throw new ApiError('TERMINAL_SCOPE_RETIRED','The original Workspace is retired.',409);
          throw new ApiError('TERMINAL_RECONCILIATION_REQUIRED','The original Workspace requires terminal reconciliation.',409);
        }
        if(w.id!==workspaceId)throw new Error('SQLITE_RECORD_CORRUPT');
        if (prior) {
          const retainedDigest=prior.receiptDigest??prior.dispatchWitness?.receiptDigest;
          // A predecessor may have stored only the terminal projection. It
          // cannot attest a new digest; retain its original representations.
          if (prior.phase !== b.status||retainedDigest!==undefined&&retainedDigest!==digest||
              prior.event&&!matchingScope)
            throw new ApiError(
              "CONFLICT",
              "Terminal notice differs from the original receipt.",
              409,
            );
          if(delivery?!terminalAcceptanceMatches(prior.delivery,delivery):prior.delivery!==undefined)
            throw new ApiError('TERMINAL_RECONCILIATION_REQUIRED','Terminal notice differs from the original delivery identity.',409);
          return retainedDigest;
        }
        if(delivery){
          if(terminalSequenceSettled(terminalFrontier(this.db,w.id),delivery.sequence))
            throw new ApiError('TERMINAL_SEQUENCE_SETTLED','The terminal delivery sequence is already settled.',409);
          const reservation='terminal-sequence/v1/'+w.id+'/'+delivery.sequence;
          if(this.db.get(reservation)!==undefined)
            throw new ApiError('TERMINAL_RECONCILIATION_REQUIRED','The terminal delivery sequence requires reconciliation.',409);
          this.db.put(reservation,operationId);
        }
        const terminalBinding=w.binding??w.recoveryBinding?.binding;
        const proposedRisk=isEffectRisk(b.effectRisk)?b.effectRisk:undefined;
        const uncertain=['UNKNOWN','PARTIAL'].includes(String(b.status));
        const hasReceiptDigest=digest!==undefined;
        const parent=uncertain&&(proposedRisk||hasReceiptDigest)?this.db.get<{
          workspaceId:string;epoch:number;state:string;effectRisk?:EffectRisk;dispatchIdentity?:string;
          target?:string;grantId?:string;planDigest?:string;dispatchScope?:{bindingRevision:number;connectorId:string};
        }>('permit/'+operationId):undefined;
        const effectRisk=uncertain&&(!parent||parent.workspaceId!==w.id||parent.epoch!==b.epoch||
          parent.dispatchScope?.bindingRevision!==b.bindingRevision||parent.effectRisk!==proposedRisk)?undefined:proposedRisk;
        // The terminal permit cannot issue any more segments. Preserve its
        // exact prior witness with the receipt, outside the Activity projection.
        const dispatchWitness=hasReceiptDigest&&parent?.state==='consumed'&&parent.workspaceId===w.id&&parent.epoch===b.epoch&&
          parent.dispatchScope&&parent.dispatchScope.bindingRevision===b.bindingRevision&&parent.dispatchScope.connectorId===b.connectorId&&
          typeof parent.target==='string'&&parent.target===b.target&&typeof parent.grantId==='string'&&parent.grantId===b.grantId&&parent.planDigest===b.planDigest&&
          versionedOperationDigest.test(parent.planDigest??'')&&versionedOperationDigest.test(parent.dispatchIdentity??'')&&
          serializedBytes(JSON.stringify(parent))<=64*1024?{version:1,receiptDigest:digest,permit:parent}:undefined;
        if(terminalBinding&&!activityBlocksMutation({phase:b.status,tool:b.tool,effectRisk,timestamp:b.timestamp??Date.now()})){
          const reservedKey = "reservation/" + terminalBinding.generatorId,
            existing=this.db.get<{operationId:string;workspaceId:string;epoch:number}>(reservedKey);
          if(existing?.operationId===operationId&&existing.workspaceId===w.id&&existing.epoch===b.epoch)
            this.db.delete(reservedKey);
        }
        this.db.put("permit/" + operationId, {
          workspaceId: w.id,
          epoch: b.epoch,
          createdAt: Date.now(),
          state: "terminal",
        });
        const storedResolution=this.db.get<ResolutionRecord>('resolution/'+w.id+'/'+operationId);
        const resolution=storedResolution?resolutionEvidence(storedResolution):b.resolution;
        const event = {
          operationId,
          workspaceId: w.id,
          tool: b.tool,
          phase: b.status,
          epoch: b.epoch,
          bindingRevision: b.bindingRevision,
          traceId: b.traceId,
          timestamp: b.timestamp ?? Date.now(),
          durationMs: b.durationMs ?? 0,
          ...(effectRisk?{effectRisk}:{}),
          ...(b.errorCode ? { errorCode: b.errorCode } : {}),
          ...(resolution?{resolution}:{}),
        };
        const terminal = {
          phase: b.status,
          event,
          ...(delivery?{delivery}:{expires:Date.now()+operationSummaryMs}),
          ...(digest===undefined?{}:{receiptDigest:digest}),
          ...(dispatchWitness?{dispatchWitness}:{}),
        };
        this.db.put(key,storedResolution&&storedResolution.workspaceAppliedAt===undefined
          ?resolutionNoticeClock(terminal,storedResolution.timestamp+operationSummaryMs,true):terminal);
        this.catalog.appendActivity(event);
        this.bump(this.core());
        return digest;
      });
      return json({ok:true,...(acceptedDigest===undefined?{}:{receiptDigest:acceptedDigest}),...(delivery?{delivery}:{})});
    }
    if (!path.startsWith("/api/v1/admin/"))
      throw new ApiError("NOT_FOUND", "Route not found.", 404);
    const hash = await digest(bearer(request));
    this.auth(hash);
    if(path===GRANT_RECOVERY_PATH){
      let progress:GrantRecoveryProgress;
      if(request.method==='GET')progress=this.grantRecoveryProgress(this.auth(hash));
      else if(request.method==='POST'){
        const body=await parseBody(request,1024);
        fields(body,['expectedCredentialEpoch','expectedScanned']);
        this.auth(hash);
        void this.catalog;
        progress=this.db.transaction(()=>this.repairGrantRecovery(this.auth(hash),body.expectedCredentialEpoch,body.expectedScanned));
      }else throw new ApiError('INVALID_INPUT','GET or POST required.',405);
      const {cursor,...status}=progress;
      return json({...status,complete:cursor===null});
    }
    if (path.startsWith("/api/v1/admin/resources")) {
      // Active Resource authoring is retired. Retain only explicit read-only
      // export when a pre-existing historical archive is stored.
      if (path !== "/api/v1/admin/resources/export" || request.method !== "GET")
        throw new ApiError("UPGRADE_REQUIRED", "The legacy Resource interface is retired.", 410);
      if (this.db.get("library") === undefined && !resourceLibraryIsNative(this.db))
        throw new ApiError("NOT_FOUND", "No historical Resource archive is stored.", 404);
      return resourceAdmin(request, this.db, () => {
        this.auth(hash);
      });
    }
    if (request.method === "GET") return this.readAdmin(path, url);
    const expectedMethod =
      /^\/api\/v1\/admin\/(workspaces|agents|connectors)\/[^/]+$/.test(path)
        ? "PATCH"
        : "POST";
    if (request.method !== expectedMethod)
      throw new ApiError("INVALID_INPUT", expectedMethod + " required.", 405);
    const raw=await parseBody(request),resolving=resolutionAdminPath.test(path);
    const b=resolving?{...raw,observedRevision:resolutionText(raw.observedRevision,'observedRevision',256),
      evidence:resolutionText(raw.evidence,'evidence',512)}:raw;
    const key=id(request.headers.get('Idempotency-Key'),'Idempotency-Key');
    const requestHash=await digest(canonical({path,method:request.method,body:b}));
    const rawResolutionHash=resolving&&(b.observedRevision!==raw.observedRevision||b.evidence!==raw.evidence)
      ?await digest(canonical({path,method:request.method,body:raw})):undefined;
    const resolutionIntent=resolving?{idempotencyKey:key,expectedRevision:Number(b.expectedRevision),
      ...(rawResolutionHash&&b.observedRevision!==raw.observedRevision?{submittedRevision:raw.observedRevision as string}:{}),
      ...(rawResolutionHash&&b.evidence!==raw.evidence?{submittedEvidence:raw.evidence as string}:{})}:undefined;
    const upgrade = request.method === 'POST' && /^\/api\/v1\/admin\/connectors\/([A-Za-z0-9_-]{1,128})\/upgrade$/.exec(path);
    if (upgrade) {
      this.assertManagementKey(key);
      return json(await this.upgradeConnector(hash,path,upgrade[1]!,key,requestHash,b));
    }
    const abort = request.method === 'POST' && /^\/api\/v1\/admin\/workspaces\/([A-Za-z0-9_-]{1,128})\/abort-transition$/.exec(path);
    if (abort) {
      this.assertManagementKey(key);
      return json(await this.abortBindingChange(hash, abort[1]!, key, requestHash, b));
    }
    const action = request.method === 'POST' ? matchBindingTransition(path) : null;
    if (action && this.getWorkspace(action.workspaceId).contractVersion === 2) {
      this.assertManagementKey(key);
      return json(await this.changeBinding(hash, path, action.workspaceId, action.action, key, requestHash, b));
    }
    return this.db.transaction(() => {
      const c = this.auth(hash),
        idem = this.db.get<{ hash: string; result: unknown; expires: number }>(
          "idempotency/" + key,
        );
      if (idem && idem.expires > Date.now()) {
        if (idem.hash !== requestHash&&(!rawResolutionHash||idem.hash!==rawResolutionHash))
          throw new ApiError(
            "IDEMPOTENCY_CONFLICT",
            "Idempotency key was used for a different request.",
            409,
          );
        return json(idem.result);
      }
      this.cleanup();
      if (this.catalog.count("idempotency") >= 1024)
        throw new ApiError(
          "QUOTA_EXCEEDED",
          "Management idempotency budget reached; wait for expiration.",
          429,
        );
      const result = this.writeAdmin(path,b,c,resolutionIntent);
      // Migration may atomically fence old binaries. Preserve its newer
      // persisted schema marker when bumping the management revision.
      if(path==="/api/v1/admin/storage/step")c.schemaVersion=this.core().schemaVersion;
      this.db.put("idempotency/" + key, {
        hash: requestHash,
        result,
        expires: Date.now() + 86400000,
      });
      this.bump(c);
      return json(result);
    });
  }
  private async upgradeConnector(authHash: string, path: string, connectorId: string, key: string, requestHash: string,
      body: Record<string,unknown>): Promise<unknown> {
    fields(body,['expectedRevision','expectedWorkspaceRevision','acknowledgeReauthorization']);
    if (body.acknowledgeReauthorization !== true)
      throw new ApiError('APPROVAL_REQUIRED','Confirm replacement of the fixed-scope v1 Grant.',409);
    if (this.env.DEVELOPMENT_CONTRACT_V2_ENABLED !== 'true')
      throw new ApiError('UPGRADE_REQUIRED','The v2 assignment contract is disabled.',409);
    const resultKey='idempotency/'+key;
    const previous=()=>{
      const receipt=this.db.get<{hash:string;result:unknown;expires:number}|undefined>(resultKey);
      if (!receipt || receipt.expires<=Date.now()) return undefined;
      if (receipt.hash!==requestHash) throw new ApiError('IDEMPOTENCY_CONFLICT','Management key belongs to a different request.',409);
      return receipt;
    };
    const started=this.db.transaction(()=>{
      const core=this.auth(authHash);
      const receipt=previous();
      if (receipt) return {receipt} as const;
      const a=this.getAgent(connectorId);
      if (a.contractVersion!==undefined || a.suspended)
        throw new ApiError('CONFLICT','Connector is not an active fixed-scope v1 Connector.',409);
      const w=this.getWorkspace(a.workspaceId);
      if (w.contractVersion!==undefined || w.agentId!==a.id || !w.binding)
        throw new ApiError('BINDING_MISMATCH','A matching existing v1 Binding is required.',409);
      revision(body.expectedRevision,a.revision);
      revision(body.expectedWorkspaceRevision,w.revision);
      if (w.transition && (w.transition.id!==key || w.transition.requestHash!==requestHash || w.transition.path!==path))
        throw new ApiError('TRANSITION_BLOCKED','A different Workspace transition is pending.',409);
      if (!w.transition) {
        if (this.catalog.bindingBlocked(w.id) || this.db.get('reservation/'+w.binding.generatorId))
          throw new ApiError('TRANSITION_BLOCKED','Settle old dispatched effects before Connector upgrade.',409);
        this.cleanup();
        if (this.catalog.count('idempotency')>=1024) throw new ApiError('QUOTA_EXCEEDED','Management idempotency budget reached.',429);
        if (w.binding.browserInstallationId!==core.browserInstallationId)
          throw new ApiError('BINDING_MISMATCH','Legacy Binding belongs to a different installation.',409);
        w.transitionSerial=nextGeneration(w.transitionSerial??0);
        w.transition={id:key,requestHash,path,startedAt:Date.now(),serial:w.transitionSerial};
        this.db.put('workspace/'+w.id,w);
      }
      return {current:w} as const;
    });
    if ('receipt' in started && started.receipt) return started.receipt.result;
    const before=started.current!;
    await rpc(workspace(this.env,before.id),'/internal/settle-transition',{
      workspaceId:before.id,transitionId:key,serial:before.transition!.serial,
      epoch:before.epoch,bindingRevision:before.bindingRevision,
    });
    return this.db.transaction(()=>{
      const core=this.auth(authHash);
      const receipt=previous();
      if (receipt) return receipt.result;
      const a=this.getAgent(connectorId),w=this.getWorkspace(before.id);
      revision(body.expectedRevision,a.revision);
      revision(body.expectedWorkspaceRevision,w.revision);
      if (a.contractVersion!==undefined || a.suspended || a.workspaceId!==w.id || w.agentId!==a.id ||
          w.transition?.id!==key || w.transition.requestHash!==requestHash || w.transition.aborting || w.epoch!==before.epoch ||
          w.bindingRevision!==before.bindingRevision || !w.binding ||
          this.catalog.bindingBlocked(w.id) || this.db.get('reservation/'+w.binding.generatorId))
        throw new ApiError('TRANSITION_BLOCKED','Matching v1 scope did not remain settled.',409);
      const bindingOwner=this.db.get<{workspaceId:string}|undefined>(bindingOwnerKey(w.binding.generatorId));
      if (bindingOwner && bindingOwner.workspaceId!==w.id)
        throw new ApiError('TAB_BUSY','Another v2 Workspace owns this Generator.',409);
      const retainedPermissions=w.permissions.filter(permission=>permission!=='READ_RESOURCES' &&
        !['CREATE','RENAME','DUPLICATE','LISTING','DELETE','MEDIA','UPLOAD_PUBLIC','PRODUCTION_READ','PRODUCTION_RESTORE','EXPORT_ARTIFACT'].includes(permission));
      w.permissions=permissionCeiling(retainedPermissions);
      w.contractVersion=2;
      w.connectorId=a.id;
      w.assignmentGeneration=1;
      w.bindingGeneration=nextGeneration(w.bindingRevision);
      w.bindingRevision=w.bindingGeneration;
      w.epoch=nextGeneration(w.epoch);
      w.revision=nextGeneration(w.revision);
      w.permissionRevision=1;
      delete w.transition;
      delete w.agentId;
      a.contractVersion=2;
      a.workspaceId='';
      a.revision=nextGeneration(a.revision);
      a.permissionCeiling=w.permissions;
      initializeAssignments(this.db,a.id);
      changeAssignmentIndex(this.db,a.id,w.id,true);
      this.revokeWorkspace(w.id);
      this.db.put(bindingOwnerKey(w.binding.generatorId),{workspaceId:w.id});
      this.db.put('workspace/'+w.id,w);
      this.db.put('agent/'+a.id,a);
      core.schemaVersion=3;
      core.assignmentContractVersion=2;
      const result={connector:a,workspace:w,reauthorizationRequired:true};
      this.db.put(resultKey,{hash:requestHash,result,expires:Date.now()+86_400_000});
      this.bump(core);
      return result;
    });
  }
  private assertManagementKey(key: string): void {
    if (!/^(?:[0-9a-f]{32}|[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})$/.test(key))
      throw new ApiError('INVALID_INPUT', 'Use a randomly generated management key.');
  }
  private async abortBindingChange(authHash: string, workspaceId: string, key: string, requestHash: string,
    body: Record<string, unknown>): Promise<unknown> {
    fields(body, ['expectedRevision', 'transitionId']);
    const transitionId = id(body.transitionId, 'transitionId');
    const resultKey = 'idempotency/' + key;
    const prior = () => {
      const receipt = this.db.get<{hash: string; result: unknown; expires: number} | undefined>(resultKey);
      if (!receipt || receipt.expires <= Date.now()) return undefined;
      if (receipt.hash !== requestHash) throw new ApiError('IDEMPOTENCY_CONFLICT', 'Management key belongs to a different request.', 409);
      return receipt;
    };
    const started = this.db.transaction(() => {
      const core = this.auth(authHash);
      if (this.env.DEVELOPMENT_CONTRACT_V2_ENABLED !== 'true')
        throw new ApiError('UPGRADE_REQUIRED','The v2 assignment contract is disabled.',409);
      const receipt = prior();
      if (receipt) return { receipt } as const;
      const w = this.getWorkspace(workspaceId);
      revision(body.expectedRevision, w.revision);
      if (!w.transition || w.transition.id !== transitionId)
        throw new ApiError('NOT_FOUND', 'Transition is unavailable.', 404);
      if (!w.transition.aborting) {
        this.cleanup();
        if (this.catalog.count('idempotency') >= 1024)
          throw new ApiError('QUOTA_EXCEEDED', 'Management idempotency budget reached.', 429);
        w.transition.aborting = true;
        this.db.put('workspace/' + w.id, w);
      }
      return { current: w } as const;
    });
    if ('receipt' in started && started.receipt) return started.receipt.result;
    const current = started.current!;
    await rpc(workspace(this.env, workspaceId), '/internal/settle-transition', {
      workspaceId, transitionId, serial: current.transition!.serial, abort: true,
      epoch: current.epoch, bindingRevision: current.bindingRevision,
    });
    return this.db.transaction(() => {
      const core = this.auth(authHash);
      if (this.env.DEVELOPMENT_CONTRACT_V2_ENABLED !== 'true')
        throw new ApiError('UPGRADE_REQUIRED','The v2 assignment contract is disabled.',409);
      const receipt = prior();
      if (receipt) return receipt.result;
      const w = this.getWorkspace(workspaceId);
      if (w.transition?.id !== transitionId || !w.transition.aborting ||
          w.epoch !== current.epoch || w.bindingRevision !== current.bindingRevision)
        throw new ApiError('TRANSITION_BLOCKED', 'Transition fence changed.', 409);
      if (this.catalog.bindingBlocked(w.id) || (w.binding && this.db.get('reservation/' + w.binding.generatorId)))
        throw new ApiError('TRANSITION_BLOCKED', 'Reconcile the existing effect before cancelling the transition.', 409);
      delete w.transition;
      w.revision = nextGeneration(w.revision);
      this.db.put('workspace/' + w.id, w);
      this.db.put(resultKey, { hash: requestHash, result: w, expires: Date.now() + 86_400_000 });
      this.bump(core);
      return w;
    });
  }
  private validateTransition(w: WorkspaceRecord, action: BindingAction, input: TransitionInput, c: Core): void {
    const current = requireAssignment(w);
    revision(input.expectedRevision, current.revision);
    if (current.connectorId)
      revision(input.expectedConnectorRevision, this.getAgent(current.connectorId).revision);
    else if (input.expectedConnectorRevision !== undefined)
      throw new ApiError('INVALID_INPUT', 'Workspace has no current Connector.');
    if (action === 'assign' && current.connectorId)
      throw new ApiError('CONFLICT', 'Workspace already has a Connector.', 409);
    if ((action === 'transfer' || action === 'unassign') && !current.connectorId)
      throw new ApiError('CONFLICT', 'Workspace has no assigned Connector.', 409);
    if (input.connectorId) {
      const target = this.getAgent(input.connectorId);
      if (target.contractVersion !== 2 || target.suspended || target.id === current.connectorId)
        throw new ApiError('SCOPE_DENIED', 'Destination Connector is unavailable.', 403);
      revision(input.expectedDestinationConnectorRevision, target.revision);
    }
    if (input.retainBinding && (!current.binding || canonical(input.binding) !== canonical(current.binding)))
      throw new ApiError('BINDING_MISMATCH', 'Retained Binding must match the verified editor.', 409);
    if (input.binding && input.binding.browserInstallationId !== c.browserInstallationId)
      throw new ApiError('BINDING_MISMATCH', 'Destination editor installation differs.', 409);
    if (input.binding) {
      const generatorId = input.binding.generatorId;
      const owner = this.db.get<{workspaceId: string} | undefined>(bindingOwnerKey(generatorId));
      const reservation = this.db.get<{workspaceId: string} | undefined>('reservation/' + generatorId);
      if ((owner && owner.workspaceId !== current.id) || (reservation && reservation.workspaceId !== current.id))
        throw new ApiError('TAB_BUSY', 'Destination Generator is already reserved.', 409);
      // Existing v1 bindings predate the owner record. Inspect bounded
      // management pages before first publication; dispatch never scans them.
      for (let offset = 0; offset < 1000; offset += 100) {
        const keys = this.catalog.page('workspace', offset, Date.now());
        for (const key of keys) {
          const other = this.db.get<WorkspaceRecord>(key);
          if (other.id !== current.id && other.binding?.generatorId === generatorId)
            throw new ApiError('TAB_BUSY', 'Destination Generator is already bound.', 409);
        }
        if (keys.length < 100) break;
        if (offset === 900)
          throw new ApiError('LIMIT_EXCEEDED', 'Cannot verify all existing Generator bindings.', 409);
      }
    }
  }
  private async changeBinding(
    authHash: string, path: string, workspaceId: string, action: BindingAction, key: string,
    requestHash: string, body: Record<string, unknown>,
  ): Promise<unknown> {
    const input = parseTransitionInput(action, body);
    const proofDigest = input.bindingProof ? await digest(input.bindingProof) : undefined;
    const resultKey = 'idempotency/' + key;
    const priorReceipt = () => {
      const receipt = this.db.get<{hash: string; result: unknown; expires: number} | undefined>(resultKey);
      if (!receipt || receipt.expires <= Date.now()) return undefined;
      if (receipt.hash !== requestHash)
        throw new ApiError('IDEMPOTENCY_CONFLICT', 'Management key belongs to a different request.', 409);
      return receipt;
    };
    const started = this.db.transaction(() => {
      const core = this.auth(authHash);
      this.requireDevelopmentContract(core);
      const receipt = priorReceipt();
      if (receipt) return { receipt } as const;
      const current = requireAssignment(this.getWorkspace(workspaceId));
      if (current.transition) {
        if (current.transition.aborting)
          throw new ApiError('TRANSITION_BLOCKED', 'Transition cancellation is awaiting settlement.', 409);
        if (current.transition.id !== key || current.transition.path !== path)
          throw new ApiError('TRANSITION_BLOCKED', 'Another transition is awaiting reconciliation.', 409);
        if (current.transition.requestHash !== requestHash)
          throw new ApiError('IDEMPOTENCY_CONFLICT', 'Management key belongs to a different transition.', 409);
        return { current } as const;
      }
      this.validateTransition(current, action, input, core);
      if (current.binding && this.db.get<{operatorRestore?: boolean}>(
          'reservation/' + current.binding.generatorId)?.operatorRestore)
        throw new ApiError('TRANSITION_BLOCKED', 'The exact Operator restore must settle before the Binding changes.', 409);
      if (current.binding && !input.acknowledgeDirty &&
          !(current.observation?.epoch === current.epoch && current.observation.dirty === false &&
            current.observation.observedAt + 60_000 > Date.now()))
        throw new ApiError('APPROVAL_REQUIRED', 'Confirm leaving the current draft in place.', 409);
      if (input.binding) {
        const proof = this.db.get<EditorProof | undefined>(bindingProofKey(current.id));
        if (!proof || proof.digest !== proofDigest || proof.expiresAt <= Date.now() ||
            proof.credentialEpoch !== core.credentialEpoch || proof.workspaceRevision !== current.revision ||
            canonical(proof.binding) !== canonical(input.binding))
          throw new ApiError('BINDING_MISMATCH', 'Destination editor proof expired or changed.', 409);
      }
      this.cleanup();
      if (this.catalog.count('idempotency') >= 1024)
        throw new ApiError('QUOTA_EXCEEDED', 'Management idempotency budget reached.', 429);
      current.transitionSerial = nextGeneration(current.transitionSerial ?? 0);
      current.transition = { id: key, requestHash, path, startedAt: Date.now(), serial: current.transitionSerial };
      this.db.put('workspace/' + current.id, current);
      return { current } as const;
    });
    if ('receipt' in started && started.receipt) return started.receipt.result;
    const current = started.current!;
    await rpc(workspace(this.env, workspaceId), '/internal/settle-transition', {
      workspaceId, transitionId: key, serial: current.transition!.serial,
      epoch: current.epoch, bindingRevision: current.bindingRevision,
    });
    return this.db.transaction(() => {
      const core = this.auth(authHash);
      this.requireDevelopmentContract(core);
      const receipt = priorReceipt();
      if (receipt) return receipt.result;
      const latest = requireAssignment(this.getWorkspace(workspaceId));
      if (latest.transition?.id !== key || latest.transition.requestHash !== requestHash || latest.transition.aborting ||
          latest.epoch !== current.epoch || latest.bindingRevision !== current.bindingRevision)
        throw new ApiError('TRANSITION_BLOCKED', 'Transition fence changed.', 409);
      this.validateTransition(latest, action, input, core);
      if (this.catalog.bindingBlocked(latest.id) ||
          (latest.binding && this.db.get('reservation/' + latest.binding.generatorId)))
        throw new ApiError('TRANSITION_BLOCKED', 'Reconcile the exact old effect before retrying this transition.', 409);
      const previousBinding = latest.binding;
      const previousConnector = latest.connectorId;
      if (action === 'assign' || action === 'transfer') latest.connectorId = input.connectorId!;
      if (action === 'unassign') latest.connectorId = null;
      if (action === 'rebind') latest.binding = input.binding!;
      if (action === 'detach' || action === 'unassign' || (action === 'transfer' && !input.retainBinding))
        latest.binding = null;
      if (previousConnector !== latest.connectorId) {
        if (previousConnector) changeAssignmentIndex(this.db, previousConnector, latest.id, false);
        if (latest.connectorId) changeAssignmentIndex(this.db, latest.connectorId, latest.id, true);
        latest.assignmentGeneration = nextGeneration(latest.assignmentGeneration);
      }
      if (previousBinding && previousBinding.generatorId !== latest.binding?.generatorId)
        this.db.delete(bindingOwnerKey(previousBinding.generatorId));
      if (latest.binding) this.db.put(bindingOwnerKey(latest.binding.generatorId), { workspaceId });
      latest.bindingGeneration = nextGeneration(latest.bindingGeneration);
      latest.bindingRevision = latest.bindingGeneration;
      latest.epoch = nextGeneration(latest.epoch);
      latest.revision = nextGeneration(latest.revision);
      delete latest.observation;
      delete latest.transition;
      delete latest.recoveryBinding;
      this.db.delete(bindingProofKey(latest.id));
      this.db.put('workspace/' + latest.id, latest);
      this.db.put(resultKey, { hash: requestHash, result: latest, expires: Date.now() + 86_400_000 });
      this.bump(core);
      return latest;
    });
  }
  private authorize(b: Record<string, unknown>,options: {initialExchange?:boolean;renewal?:boolean} = {}): {
    workspace: WorkspaceRecord;
    grant: GrantRecord;
    agent: AgentRecord;
    policyRevision?: number;
  } {
    const props = b.props as AuthProps;
    if (props?.contractVersion === 2) {
      const { agent, grant, core } = this.authenticateConnector(b);
      const w = resolveTarget(this.db, agent.id, b.target);
      if (w.transition && b.resultAccess !== true)
        throw new ApiError('TRANSITION_BLOCKED', 'Workspace is changing its Binding or Assignment.', 409);
      if ((core.paused || w.paused) && b.resultAccess !== true)
        throw new ApiError('PAUSED', 'Execution is paused.', 403);
      this.requireToolPermissions(b, w, grant);
      return { workspace: w, grant, agent, policyRevision: core.policyRevision };
    }
    if (!props || props.contractVersion !== undefined || b.target !== undefined)
      throw new ApiError("AUTH_REQUIRED", "Grant context required.", 401);
    const c = this.core(),
      g = this.db.get<GrantRecord>("grant/" + id(props.grantId));
    if (!g || g.contractVersion !== undefined || grantEpochStatus(g,c.credentialEpoch)!==undefined ||
        grantLifecycleState(g)!==(options.initialExchange?'provisional':'active'))
      throw new ApiError("REVOKED", "Grant is revoked or expired.", 403);
    const a = this.getAgent(g.agentId),
      w = this.getWorkspace(g.workspaceId);
    if (!options.renewal && (c.paused || w.paused))
      throw new ApiError("PAUSED", "Execution is paused.", 403);
    if (
      props.agentId !== a.id ||
      b.agentId !== a.id ||
      props.workspaceId !== w.id ||
      props.bindingRevision !== w.bindingRevision ||
      g.bindingRevision !== w.bindingRevision ||
      a.workspaceId !== w.id ||
      a.contractVersion !== undefined ||
      w.contractVersion !== undefined ||
      a.suspended ||
      w.transition ||
      !w.binding
    )
      throw new ApiError(
        "REVOKED",
        "Assignment, binding or execution policy changed.",
        403,
      );
    this.requireToolPermissions(b, w, g);
    return { workspace: w, grant: g, agent: a };
  }
  private requireToolPermissions(b: Record<string, unknown>, w: WorkspaceRecord, g: GrantRecord): void {
    const needed = Array.isArray(b.permissions) ? b.permissions : [];
    if (
      !needed.every(
        (p) =>
          typeof p === "string" &&
          g.permissions.includes(p) &&
          w.permissions.includes(p),
      )
    )
      throw new ApiError(
        "SCOPE_DENIED",
        "Required permission was not granted.",
        403,
      );
    if (
      b.mutating === true &&
      [
        "SAVE",
        "CREATE",
        "RENAME",
        "DUPLICATE",
        "LISTING",
        "DELETE",
        "UPLOAD_PUBLIC",
        "MEDIA",
        "PRODUCTION_RESTORE",
      ].some((p) => needed.includes(p)) &&
      this.env.PROVIDER_WRITES_ENABLED !== "true" &&
      !permitsHarNativeAction(this.env,b.tool,needed)
    )
      throw new ApiError(
        "UNSUPPORTED_INTERFACE",
        "External provider effects remain disabled until live adapter acceptance.",
        409,
      );
  }
  private requireDevelopmentContract(core: Core): void {
    if (this.env.DEVELOPMENT_CONTRACT_V2_ENABLED !== 'true' || core.assignmentContractVersion !== 2)
      throw new ApiError('UPGRADE_REQUIRED', 'The v2 assignment contract is disabled.', 409);
  }
  private authenticateConnector(b: Record<string, unknown>, renewal = false, initialExchange=false): { agent: AgentRecord; grant: GrantRecord; core: Core } {
    const props = b.props as AuthProps | undefined;
    const core = this.core();
    if (!renewal) this.requireDevelopmentContract(core);
    else if (core.assignmentContractVersion !== 2)
      throw new ApiError('UPGRADE_REQUIRED', 'Connector authority is unavailable.', 409);
    if (!props || props.contractVersion !== 2)
      throw new ApiError('AUTH_REQUIRED', 'A v2 Grant is required.', 401);
    const grant = this.db.get<GrantRecord | undefined>('grant/' + id(props.grantId));
    if (!grant || grant.contractVersion !== 2 || grantLifecycleState(grant)!==(initialExchange?'provisional':'active') ||
        grant.agentId !== props.agentId || grant.agentId !== b.agentId ||
        grant.credentialEpoch !== core.credentialEpoch || grant.credentialEpoch !== props.credentialEpoch ||
        grant.clientId !== props.clientId || grant.audience !== props.audience ||
        (b.authenticatedClientId !== undefined && b.authenticatedClientId !== grant.clientId) ||
        (b.resource !== undefined && b.resource !== grant.audience) ||
        props.workspaceId !== '' || props.bindingRevision !== 0 ||
        grant.workspaceId !== '' || grant.bindingRevision !== 0)
      throw new ApiError('REVOKED', 'Connector Grant is unavailable.', 403);
    const agent = this.getAgent(grant.agentId);
    if (agent.contractVersion !== 2 || agent.endpoint !== grant.audience ||
        agent.endpoint !== core.issuer + '/mcp/' + agent.id)
      throw new ApiError('REVOKED', 'Connector Grant is unavailable.', 403);
    if (agent.suspended && !renewal)
      throw new ApiError('PAUSED', 'Connector execution is suspended; authorization is retained.', 403);
    const ceiling = permissionCeiling(agent.permissionCeiling);
    const granted = permissionCeiling(grant.permissions);
    return { agent, grant: { ...grant, permissions: granted.filter((value) => ceiling.includes(value)) }, core };
  }
  private verifyApprovalScope(approval: Approval, core: Core): void {
    const connector = this.getAgent(approval.agentId);
    let matches = false;
    if (approval.contractVersion === 2 && connector.contractVersion === 2) {
      this.requireDevelopmentContract(core);
      matches = connector.endpoint === approval.audience &&
        connector.revision === approval.connectorRevision &&
        core.credentialEpoch === approval.credentialEpoch &&
        canonical(permissionCeiling(connector.permissionCeiling)) === canonical(approval.permissionSnapshot);
    } else if (approval.contractVersion === undefined && connector.contractVersion === undefined) {
      const w = this.getWorkspace(approval.workspaceId);
      matches = !!w.binding && !w.paused && !w.transition && w.contractVersion === undefined &&
        w.id === connector.workspaceId && w.bindingRevision === approval.bindingRevision &&
        canonical(w.permissions) === canonical(approval.permissionSnapshot);
    }
    if (!matches || connector.suspended || core.paused || core.policyRevision !== approval.policyRevision)
      throw new ApiError('REVOKED', 'Connector approval no longer matches current authorization.', 403);
  }
  private observedPixelCapture(now = Date.now()): 'UNQUALIFIED' | 'READY' | 'NOT_SUPPORTED' | 'TEMPORARY_FAILURE' {
    const ref = this.db.get<{ workspaceId?: string } | undefined>('rollout/pixel-capture');
    if (!ref?.workspaceId) return 'UNQUALIFIED';
    const w = this.db.get<WorkspaceRecord | undefined>('workspace/' + ref.workspaceId);
    if (!w || w.contractVersion !== 2 || !w.connectorId || !w.binding || w.paused || w.transition) return 'UNQUALIFIED';
    const obs = currentAssignmentObservation(w);
    if (!obs || obs.observedAt > now || obs.observedAt + 60_000 <= now) return 'UNQUALIFIED';
    return obs.capabilities?.capture ?? 'UNQUALIFIED';
  }
  private projectAdminWorkspace(
    w: WorkspaceRecord,
    connectors = new Map<string, AgentRecord | undefined>(),
  ): Record<string, unknown> {
    if (w.contractVersion !== 2) return w as unknown as Record<string, unknown>;
    let connector: AgentRecord | undefined;
    if (w.connectorId) {
      if (connectors.has(w.connectorId)) connector = connectors.get(w.connectorId);
      else {
        connector = this.db.get<AgentRecord | undefined>('agent/' + w.connectorId);
        connectors.set(w.connectorId, connector);
      }
    }
    const projection = projectWorkspaceCapabilities(w, connector ? permissionCeiling(connector.permissionCeiling) : []);
    return {
      ...w,
      capabilities: projection.capabilities,
      developmentProfile: projection.developmentProfile,
      effectivePermissions: projection.effective,
      readinessReason: projection.readinessReason,
      freshness: projection.fresh,
    };
  }
  private async readAdmin(path: string, url: URL): Promise<Response> {
    // OAuth, Workspace and credential management must not materialize, clone,
    // hash or validate the entire Resource library on every admin GET. The
    // Resource endpoints initialize/validate their library independently.
    const c = this.core(),
      prefix = "/api/v1/admin/";
    if(path===prefix+"storage")return json({mode:this.env.CANONICAL_STORAGE_MODE??"legacy",
      revision:c.revision,activity:this.catalog.activityMigrationStatus(),resources:resourceStorageStatus(this.db),
      rollback:"After any native cutover use this compatible candidate; old binaries cannot read new authority."});
    if (path === prefix + "diagnostics")
      return json({
        schemaVersion: 1,
        gatewayVersion: VERSION,
        events: readOAuthDiagnostics(this.db),
        incidents: incidentSummary(),
      });
    if (path === prefix + "state")
      return json({
        revision: c.revision,
        policyRevision: c.policyRevision,
        assignmentContractVersion: c.assignmentContractVersion ?? 1,
        rollout: {
          developmentContractV2Enabled: this.env.DEVELOPMENT_CONTRACT_V2_ENABLED === 'true',
          developmentContractV2ExecutionEnabled: this.env.DEVELOPMENT_CONTRACT_V2_EXECUTION_ENABLED === 'true',
          canonicalStorageMode: this.env.CANONICAL_STORAGE_MODE ?? 'legacy',
          pushNotificationsEnabled: this.env.PUSH_NOTIFICATIONS_ENABLED === 'true',
          binaryPayloadsEnabled: this.env.BINARY_PAYLOADS_ENABLED === 'true',
          admissionBudgetEnabled: this.env.ADMISSION_BUDGET_ENABLED === 'true',
          actualPixelCapture: this.observedPixelCapture(),
          accountQuotaKnown: false,
          oauthGrantPersistence: c.assignmentContractVersion===2?'UNTIL_REVOKED':'LEGACY_FINITE',
          oauthAccessTokenTtlSeconds: c.assignmentContractVersion===2 ?
            persistentAccessTokenTTL(this.env.OAUTH_ACCESS_TOKEN_TTL_SECONDS) : LEGACY_ACCESS_TOKEN_TTL_SECONDS,
          oauthAccessTokenQualification: this.env.OAUTH_ACCESS_TOKEN_TTL_SECONDS===undefined?
            'DEFAULT_BROWSER_TIMER_SAFE' :
            persistentAccessTokenTTL(this.env.OAUTH_ACCESS_TOKEN_TTL_SECONDS)>DEFAULT_ACCESS_TOKEN_TTL_SECONDS?
            'EXPERIMENTAL_EXTERNAL_CLIENT_REQUIRED':'EXPLICIT_TIMER_SAFE',
        },
        paused: c.paused,
        paired: c.paired,
        version: VERSION,
        schemaVersion: 1,
        limits: {
          workspaces: configuredBudget(
            this.env.REGISTRY_WORKSPACE_BUDGET,
            1000,
          ),
          grants: configuredBudget(this.env.REGISTRY_GRANT_BUDGET, 1000),
          oauthRegistrationsPerHour: configuredBudget(
            this.env.OAUTH_REGISTRATIONS_PER_HOUR,
            100,
            10000,
          ),
          workspaceQueue: MAX_QUEUED_WORKSPACE_OPERATIONS,
          leaseMs: 180000,
          pollMs: 25000,
          inlineMcpBytes: 262144,
          workspaceTransientBytes: 8 * 1024 * 1024,
        },
        libraryRevision: resourceLibraryIsNative(this.db)?resourceLibraryRevision(this.db):this.catalog.libraryRevision(),
        workspaces: this.catalog.count("workspace"),
        agents: this.catalog.count("agent"),
      });
    if (path === prefix + 'legacy') {
      // Read-only reset preview: never return raw bindings, credentials,
      // OAuth client details or source. All counts are computed from current
      // Registry records rather than a cached list from an earlier UI view.
      const old = this.db.keys('workspace/').map(key => this.db.get<WorkspaceRecord>(key))
        .filter(w => w.contractVersion !== 2);
      const agents = this.db.keys('agent/').map(key => this.db.get<AgentRecord>(key))
        .filter(a => a.contractVersion !== 2);
      const blocked = old.filter(w => !!w.transition ||
        this.catalog.bindingBlocked(w.id) ||
        (!!w.binding && !!this.db.get('reservation/' + w.binding.generatorId)));
      return json({ schemaVersion: 1, expectedRevision: c.revision,
        legacyWorkspaces: old.length, legacyConnectors: agents.length,
        blockedWorkspaces: blocked.length, canDelete: true,
        automaticRetirementSupported: true,
        currentAssignmentContract: c.assignmentContractVersion ?? 1,
      });
    }
    if (path === prefix + 'connectors') {
      if (this.env.DEVELOPMENT_CONTRACT_V2_ENABLED !== 'true')
        throw new ApiError('UPGRADE_REQUIRED', 'The v2 assignment contract is disabled.', 409);
      const offset = Number(url.searchParams.get('cursor') ?? 0);
      if (!Number.isSafeInteger(offset) || offset < 0)
        throw new ApiError('INVALID_INPUT', 'Invalid Connector cursor.');
      const keys = this.catalog.page('agent', offset, Date.now());
      const items = keys.map((key) => this.db.get<AgentRecord>(key)).map((connector) => ({
        ...connector,
        contractVersion: connector.contractVersion ?? 1,
        assignmentCount: connector.contractVersion === 2 ? assignmentCount(this.db, connector.id) : 1,
      }));
      return json({ items, cursor: keys.length === 100 ? String(offset + 100) : null, revision: c.revision });
    }
    const receipt = /^\/api\/v1\/admin\/receipts\/([a-z0-9-]{32,36})$/.exec(path);
    if (receipt) {
      const row = this.db.get<{result: unknown; expires: number} | undefined>('idempotency/' + receipt[1]);
      if (!row || row.expires <= Date.now()) throw new ApiError('NOT_FOUND', 'Management receipt unavailable.', 404);
      return json({ result: row.result });
    }
    const operationResolution=/^\/api\/v1\/admin\/workspaces\/([A-Za-z0-9_-]{1,128})\/resolutions\/([A-Za-z0-9_-]{1,128})$/.exec(path);
    if(operationResolution){
      const [,workspaceId,operationId]=operationResolution;
      const stored=this.db.get<ResolutionRecord>('resolution/'+workspaceId+'/'+operationId);
      if(!stored)throw new ApiError('NOT_FOUND','The original Workspace resolution is unavailable.',404);
      return json({workspaceId,operationId,resolution:resolutionEvidence(stored),workspaceApplied:stored.workspaceAppliedAt!==undefined,
        ...(stored.intent?{intent:{idempotencyKey:stored.intent.idempotencyKey,expectedRevision:stored.intent.expectedRevision}}:{})});
    }
    const terminalRecovery=/^\/api\/v1\/admin\/workspaces\/([A-Za-z0-9_-]{1,128})\/terminal-reconciliation$/.exec(path);
    if(terminalRecovery){
      const workspaceId=terminalRecovery[1]!,notice='terminal-notice/'+workspaceId+'/';
      if(this.db.get('workspace/'+workspaceId)===undefined&&this.db.get('legacy-retired/'+workspaceId)===undefined&&
        this.db.get('terminal-frontier/v1/'+workspaceId)===undefined&&
        !this.db.query("SELECT 1 FROM records WHERE key>=? AND key<? LIMIT 1",notice,notice+'\uffff').length)
        throw new ApiError('NOT_FOUND','The original Workspace identity could not be verified.',404);
      return json({workspaceId});
    }
    const entity =
      /^\/api\/v1\/admin\/(workspaces|agents)\/([a-zA-Z0-9_-]+)$/.exec(path);
    if (entity)
      return json(
        entity[1] === "workspaces"
          ? this.projectAdminWorkspace(this.getWorkspace(entity[2]!))
          : this.getAgent(entity[2]!),
      );
    const lists: Record<string, string> = {
      workspaces: "workspace/",
      agents: "agent/",
      grants: "grant/",
      approvals: "approval/",
    };
    const list = lists[path.slice(prefix.length)];
    if (list) {
      const offset = Number(url.searchParams.get("cursor") ?? 0);
      if (!Number.isSafeInteger(offset) || offset < 0)
        throw new ApiError("INVALID_INPUT", "Invalid cursor.");
      const connectors = new Map<string, AgentRecord | undefined>();
      const items = this.catalog.page(list.slice(0,-1) as "workspace"|"agent"|"grant"|"approval",offset,Date.now())
        .map((k) => this.db.get<Record<string, unknown>>(k))
        .map((v) => {
          const { handleHash: _, request: __, completionRedirect: ___, ...safe } = v;
          if(list==='workspace/')return this.projectAdminWorkspace(safe as unknown as WorkspaceRecord,connectors);
          if(list==='grant/')return projectGrant(safe as unknown as GrantRecord,c.credentialEpoch);
          return safe;
        });
      return json({
        items,
        revision: c.revision,
        cursor: items.length === 100 ? String(offset + 100) : null,
      });
    }
    if (path === prefix + "activity") {
      return json(this.catalog.activityPage(url.searchParams.get("cursor"),
        url.searchParams.get("status"),url.searchParams.get("workspaceId"),c.revision,url.searchParams.has('offset')));
    }
    if(path===prefix+'activity/legacy-recovery'){
      if([...url.searchParams.keys()].some(key=>key!=='cursor')||url.searchParams.getAll('cursor').length>1)
        throw new ApiError('INVALID_INPUT','Legacy Activity recovery accepts only its exact cursor.');
      return json(this.catalog.legacyActivityRecovery(url.searchParams.get('cursor'),c.revision));
    }
    throw new ApiError("NOT_FOUND", "Route not found.", 404);
  }
  private writeAdmin(
    path: string,
    b: Record<string, unknown>,
    c: Core,
    resolutionIntent?:ResolutionIntent,
  ): unknown {
    const prefix = "/api/v1/admin/";
    if (path === prefix + 'legacy/reset') {
      if (this.env.DEVELOPMENT_CONTRACT_V2_ENABLED !== 'true')
        throw new ApiError('UPGRADE_REQUIRED', 'Enable the v2 contract before resetting old configuration.', 409);
      // The paired operator has authorized retiring all legacy management.
      // The optimistic revision and management idempotency token still fence
      // duplicate/concurrent requests; no additional prompt or confirmation.
      fields(b, ['expectedRevision']);
      revision(b.expectedRevision, c.revision);
      const old = this.db.keys('workspace/').map(key => this.db.get<WorkspaceRecord>(key))
        .filter(w => w.contractVersion !== 2);
      const oldIds = new Set(old.map(w => w.id));
      const agents = this.db.keys('agent/').map(key => this.db.get<AgentRecord>(key))
        .filter(a => a.contractVersion !== 2);
      // Only v1 entities are deleted. Any malformed historical relationship
      // must never authorize deletion of an unrelated v2 entity.
      let retiredUncertainWorkspaces=0;
      for (const w of old) {
        const uncertain=!!w.transition || this.catalog.bindingBlocked(w.id) ||
          (!!w.binding && !!this.db.get('reservation/' + w.binding.generatorId));
        if (uncertain) {
          // Preserve exact pre-retirement identity and transition evidence in
          // the authenticated Registry transaction. No native effect is replayed,
          // acknowledged as successful, or physically deleted here.
          this.db.put('legacy-retired/' + w.id, {
            schemaVersion:1, workspaceId:w.id, recordRevision:w.revision,
            binding:w.binding, epoch:w.epoch, bindingRevision:w.bindingRevision,
            transition:w.transition??null,
            writerReservation:w.binding?
              this.db.get('reservation/' + w.binding.generatorId)??null:null,
            retiredAt:Date.now(),
            effectState:'UNKNOWN', resolution:'NOT_RECONCILED',
          });
          retiredUncertainWorkspaces++;
        }
      }
      for (const w of old) {
        this.revokeWorkspace(w.id);
        if (w.binding) {
          const owner = this.db.get<{workspaceId:string}|undefined>(bindingOwnerKey(w.binding.generatorId));
          if (owner?.workspaceId === w.id) this.db.delete(bindingOwnerKey(w.binding.generatorId));
          // Preserve uncertain-effect evidence before freeing this legacy
          // writer. No reservation owned by another Workspace is removed.
          const key='reservation/'+w.binding.generatorId;
          const held=this.db.get<{workspaceId:string}|undefined>(key);
          if (held?.workspaceId===w.id) this.db.delete(key);
        }
      }
      const oldAgentIds = new Set(agents.map(a => a.id));
      let deletedGrants = 0, deletedApprovals = 0;
      for (const key of this.db.keys('grant/')) {
        const grant = this.db.get<GrantRecord>(key);
        if (oldIds.has(grant.workspaceId) || oldAgentIds.has(grant.agentId)) {
          this.db.delete(key); deletedGrants++;
        }
      }
      for (const key of this.db.keys('approval/')) {
        const approval = this.db.get<Approval>(key);
        if (oldIds.has(approval.workspaceId) || oldAgentIds.has(approval.agentId)) {
          this.db.delete(key); deletedApprovals++;
        }
      }
      for (const w of old) this.db.delete('workspace/' + w.id);
      for (const a of agents) this.db.delete('agent/' + a.id);
      // Registry authority is removed transactionally. Historical Workspace
      // Durable Object bytes may remain inaccessible until separate GC. Such
      // bytes do not authorize an old MCP client or editor to resume.
      c.schemaVersion = 3;
      c.assignmentContractVersion = 2;
      return {schemaVersion:1, deletedWorkspaces:old.length,
        deletedConnectors:agents.length, deletedGrants, deletedApprovals,
        retiredUncertainWorkspaces,
        assignmentContractVersion:2, historicalOperationEvidenceRetained:true};
    }
    // Operator removes accidental empty v2 records without leaving ghost
    // assignments or destroying unexamined native effects. This is not a
    // generic destructive workspace-data RPC.
    const removeWorkspace = /^\/api\/v1\/admin\/workspaces\/([A-Za-z0-9_-]+)\/delete$/.exec(path);
    if (removeWorkspace) {
      this.requireDevelopmentContract(c);
      fields(b, ['expectedRevision','confirm']);
      if (b.confirm !== 'DELETE_WORKSPACE')
        throw new ApiError('APPROVAL_REQUIRED', 'Confirm removing this Workspace.', 409);
      const w = requireAssignment(this.getWorkspace(removeWorkspace[1]!));
      revision(b.expectedRevision, w.revision);
      if (w.binding || w.connectorId || w.transition || this.catalog.bindingBlocked(w.id))
        throw new ApiError('TRANSITION_BLOCKED',
          'Disconnect, unassign and reconcile any uncertain operation before deleting this Workspace.', 409);
      this.revokeWorkspace(w.id);
      this.db.delete('workspace/' + w.id);
      return {deleted:true, workspaceId:w.id};
    }
    const removeConnector = /^\/api\/v1\/admin\/connectors\/([A-Za-z0-9_-]+)\/delete$/.exec(path);
    if (removeConnector) {
      this.requireDevelopmentContract(c);
      fields(b, ['expectedRevision','confirm']);
      if (b.confirm !== 'DELETE_CONNECTOR')
        throw new ApiError('APPROVAL_REQUIRED', 'Confirm removing this Connector.', 409);
      const a = this.getAgent(removeConnector[1]!);
      if (a.contractVersion !== 2)
        throw new ApiError('UPGRADE_REQUIRED', 'Use the legacy reset for previous-version records.', 409);
      revision(b.expectedRevision, a.revision);
      if (assignmentCount(this.db,a.id)>0)
        throw new ApiError('TRANSITION_BLOCKED','Unassign all Workspaces before removing the Connector.',409);
      for (const key of this.db.keys('grant/')) {
        const g = this.db.get<GrantRecord>(key);
        if (g.agentId===a.id) this.db.delete(key);
      }
      for (const key of this.db.keys('approval/')) {
        const request = this.db.get<Approval>(key);
        if (request.agentId===a.id) this.db.delete(key);
      }
      this.db.delete('agent/'+a.id);
      return {deleted:true,connectorId:a.id};
    }
    if(path===prefix+"storage/restart-activity") {
      fields(b,["expectedRevision"]);revision(b.expectedRevision,c.revision);
      return this.catalog.restartActivityMigration();
    }
    if(path===prefix+"storage/step") {
      fields(b,["expectedRevision"]);revision(b.expectedRevision,c.revision);
      return this.advanceStorage();
    }
    if (path === prefix + 'connectors') {
      if (this.env.DEVELOPMENT_CONTRACT_V2_ENABLED !== 'true')
        throw new ApiError('UPGRADE_REQUIRED', 'The v2 assignment contract is disabled.', 409);
      fields(b, ['expectedRevision', 'label', 'permissionCeiling']);
      revision(b.expectedRevision, c.revision);
      if (this.db.keys('agent/').filter(key =>
        this.db.get<AgentRecord>(key).contractVersion===2).length >= 50)
        throw new ApiError('QUOTA_EXCEEDED', 'Connector count exceeds v2 installation budget.', 429);
      const connectorId = crypto.randomUUID();
      const connector: AgentRecord = {
        id: connectorId, label: str(b.label, 'label'), revision: 1, suspended: false,
        endpoint: c.issuer + '/mcp/' + connectorId, workspaceId: '', contractVersion: 2,
        permissionCeiling: permissionCeiling(b.permissionCeiling ?? v2DefaultPermissions),
      };
      initializeAssignments(this.db, connectorId);
      this.db.put('agent/' + connectorId, connector);
      c.schemaVersion = 3;
      c.assignmentContractVersion = 2;
      return { ...connector, assignmentCount: 0 };
    }
    const connectorEdit = /^\/api\/v1\/admin\/connectors\/([A-Za-z0-9_-]+)$/.exec(path);
    if (connectorEdit) {
      this.requireDevelopmentContract(c);
      fields(b, ['expectedRevision', 'label', 'suspended', 'permissionCeiling']);
      const connector = this.getAgent(connectorEdit[1]!);
      if (connector.contractVersion !== 2) throw new ApiError('UPGRADE_REQUIRED', 'Connector still uses v1.', 409);
      revision(b.expectedRevision, connector.revision);
      if (b.label !== undefined) connector.label = str(b.label, 'label');
      if (b.permissionCeiling !== undefined) connector.permissionCeiling = permissionCeiling(b.permissionCeiling);
      if (b.suspended !== undefined) {
        if (typeof b.suspended !== 'boolean') throw new ApiError('INVALID_INPUT', 'suspended must be boolean.');
        connector.suspended = b.suspended;
      }
      connector.revision = nextGeneration(connector.revision);
      this.db.put('agent/' + connector.id, connector);
      return { ...connector, assignmentCount: assignmentCount(this.db, connector.id) };
    }
    if (path === prefix + "workspaces") {
      fields(b, ["label", "permissions", "contractVersion", "connectorId", "expectedConnectorRevision"]);
      const isV2 = b.contractVersion === 2;
      if (!isV2 && (b.contractVersion !== undefined || b.connectorId !== undefined || b.expectedConnectorRevision !== undefined))
        throw new ApiError('INVALID_INPUT', 'Assignment fields require contractVersion 2.');
      if (isV2 && this.env.DEVELOPMENT_CONTRACT_V2_ENABLED !== 'true')
        throw new ApiError('UPGRADE_REQUIRED','The v2 assignment contract is disabled.',409);
      if (
        (isV2 ? this.db.keys("workspace/").filter(key =>
          this.db.get<WorkspaceRecord>(key).contractVersion===2).length
          : this.catalog.count("workspace")) >=
        configuredBudget(this.env.REGISTRY_WORKSPACE_BUDGET, isV2 ? 50 : 1000)
      )
        throw new ApiError(
          "QUOTA_EXCEEDED",
          "Workspace count exceeds installation budget.",
          429,
        );
      const w: WorkspaceRecord = {
        id: crypto.randomUUID(),
        label: str(b.label, "label"),
        revision: 1,
        bindingRevision: 0,
        permissions: isV2 ? permissionCeiling(b.permissions ?? v2DefaultPermissions) :
          b.permissions === undefined
            ? [...DEFAULT_PERMISSIONS]
            : permissions(b.permissions),
        paused: false,
        binding: null,
        epoch: 0,
      };
      if (isV2) {
        c.schemaVersion=3;
        c.assignmentContractVersion=2;
        w.contractVersion = 2;
        w.connectorId = null;
        w.assignmentGeneration = 0;
        w.bindingGeneration = 0;
        w.permissionRevision = 1;
        if (b.connectorId !== undefined) {
          const connector = this.getAgent(id(b.connectorId));
          if (connector.contractVersion !== 2 || connector.suspended)
            throw new ApiError('SCOPE_DENIED', 'Connector is unavailable for assignment.', 403);
          revision(b.expectedConnectorRevision, connector.revision);
          changeAssignmentIndex(this.db, connector.id, w.id, true);
          w.connectorId = connector.id;
          w.assignmentGeneration = 1;
        } else if (b.expectedConnectorRevision !== undefined) {
          throw new ApiError('INVALID_INPUT', 'Connector revision requires a Connector.');
        }
      }
      this.db.put("workspace/" + w.id, w);
      return w;
    }
    if (path === prefix + "agents") {
      fields(b, ["label", "workspaceId"]);
      const w = this.getWorkspace(id(b.workspaceId));
      if (w.agentId || w.contractVersion !== undefined)
        throw new ApiError("CONFLICT", "Workspace already has an Agent.", 409);
      const a: AgentRecord = {
        id: crypto.randomUUID(),
        label: str(b.label, "label"),
        workspaceId: w.id,
        revision: 1,
        suspended: false,
        endpoint: c.issuer + "/mcp/",
      };
      a.endpoint += a.id;
      w.agentId = a.id;
      w.revision++;
      this.db.put("agent/" + a.id, a);
      this.db.put("workspace/" + w.id, w);
      return a;
    }
    const resolutionMatch=resolutionAdminPath.exec(path);
    if (resolutionMatch) {
      fields(b, [
        "expectedRevision",
        "operationId",
        "epoch",
        "bindingRevision",
        "observedRevision",
        "observedDigest",
        "evidence",
        "acknowledgeUncertainty",
      ]);
      const w = this.getWorkspace(resolutionMatch[1]!);
      const operationId = id(b.operationId);
      const prior = this.db.get<ResolutionRecord>("resolution/"+w.id+"/"+operationId);
      if(prior){
        // The Registry can commit before the Workspace DO acknowledges.
        // A lost acknowledgement must be repairable without incrementing
        // the epoch again or treating a second request as a new resolution.
        if(b.acknowledgeUncertainty!==true || prior.epoch!==b.epoch ||
           prior.bindingRevision!==b.bindingRevision ||
           (prior.intent!==undefined&&prior.intent.expectedRevision!==b.expectedRevision) ||
           prior.observedRevision.trim()!==b.observedRevision ||
           prior.observedDigest!==b.observedDigest || prior.evidence.trim()!==b.evidence)
          throw new ApiError("CONFLICT","Prior resolution differs; inspect authoritative state.",409);
        return {workspaceId:w.id,operationId,epoch:b.epoch,
          bindingRevision:b.bindingRevision,resolution:resolutionEvidence(prior),workspaceRevision:w.revision};
      }
      revision(b.expectedRevision, w.revision);
      if (
        b.acknowledgeUncertainty !== true ||
        (b.bindingRevision !== w.bindingRevision &&
          b.bindingRevision !== w.recoveryBinding?.bindingRevision) ||
        !Number.isSafeInteger(b.epoch)
      )
        throw new ApiError(
          "APPROVAL_REQUIRED",
          "Exact binding and acknowledged uncertainty required.",
          409,
        );
      const observedRevision = str(b.observedRevision, "observedRevision", 256),
        observedDigest = str(b.observedDigest, "observedDigest", 64),
        evidence = str(b.evidence, "evidence", 512);
      if (!/^[a-f0-9]{64}$/.test(observedDigest))
        throw new ApiError(
          "INVALID_INPUT",
          "Observed source SHA-256 required.",
        );
      const resolution = {
        resolvedByOperator: true,
        observedRevision,
        observedDigest,
        evidence,
        epoch:b.epoch as number,bindingRevision:b.bindingRevision as number,
        timestamp: Date.now(),
      };
      w.epoch++;
      w.revision++;
      this.db.put("workspace/" + w.id, w);
      const resolutionBinding =
        w.recoveryBinding &&
        b.bindingRevision === w.recoveryBinding.bindingRevision
          ? w.recoveryBinding.binding
          : w.binding;
      if (resolutionBinding) {
        const key = "reservation/" + resolutionBinding.generatorId;
        const reserved = this.db.get<{ operationId: string }>(key);
        if (reserved?.operationId === operationId) this.db.delete(key);
      }
      this.db.put("resolution/" + w.id + "/" + operationId,{...resolution,intent:resolutionIntent});
      this.catalog.resolveActivity(w.id,operationId,resolution);
      const noticeKey = "terminal-notice/" + w.id + "/" + operationId,
        notice = this.db.get<TerminalResolutionClock&{
          phase: string;
          event?: Record<string, unknown>;
        }>(noticeKey);
      if (notice?.event) {
        notice.event.resolution = resolution;
        this.db.put(noticeKey,resolutionNoticeClock(notice,resolution.timestamp+operationSummaryMs,true));
      }
      return {
        workspaceId: w.id,
        operationId,
        epoch: b.epoch,
        bindingRevision: b.bindingRevision,
        resolution,
        workspaceRevision: w.revision,
      };
    }
    if (path === prefix + "pause") {
      fields(b, ["expectedRevision", "paused"]);
      revision(b.expectedRevision, c.policyRevision);
      if (typeof b.paused !== "boolean")
        throw new ApiError("INVALID_INPUT", "paused must be boolean.");
      c.paused = b.paused;
      c.policyRevision++;
      return { paused: c.paused, policyRevision: c.policyRevision };
    }
    let m =
      /^\/api\/v1\/admin\/workspaces\/([a-zA-Z0-9_-]+)(?:\/(bind|detach))?$/.exec(
        path,
      );
    if (m) {
      const w = this.getWorkspace(m[1]!);
      if (m[2] && w.contractVersion === 2)
        throw new ApiError('UPGRADE_REQUIRED', 'Use the v2 binding transition for this Workspace.', 409);
      if (w.transition)
        throw new ApiError('TRANSITION_BLOCKED', 'Workspace transition is awaiting reconciliation.', 409);
      revision(b.expectedRevision, w.revision);
      if (
        m[2] &&
        w.binding &&
        this.db.get("reservation/" + w.binding.generatorId)
      )
        throw new ApiError(
          "EFFECT_UNKNOWN",
          "Wait for or reconcile the generator writer before changing its binding.",
          409,
        );
      if (
        m[2] &&
        this.catalog.bindingBlocked(w.id)
      )
        throw new ApiError(
          "EFFECT_UNKNOWN",
          "Settle or resolve every dispatched operation before changing the binding.",
          409,
        );
      if (m[2] === "bind") {
        fields(b, ["expectedRevision", "binding", "replace"]);
        const proposed = binding(b.binding);
        if (proposed.browserInstallationId !== c.browserInstallationId)
          throw new ApiError(
            "BINDING_MISMATCH",
            "Unknown browser installation.",
            409,
          );
        if (w.binding && !b.replace)
          throw new ApiError(
            "BINDING_MISMATCH",
            "Explicit replacement required.",
            409,
          );
        const reservation = this.db.get<{ workspaceId: string }>(
          "reservation/" + proposed.generatorId,
        );
        const owner = this.db.get<{ workspaceId: string }>(bindingOwnerKey(proposed.generatorId));
        if ((reservation && reservation.workspaceId !== w.id) || (owner && owner.workspaceId !== w.id))
          throw new ApiError(
            "TAB_BUSY",
            "Generator has an unresolved writer.",
            409,
          );
        w.binding = proposed;
        delete w.recoveryBinding;
        w.bindingRevision++;
        w.epoch++;
        this.revokeWorkspace(w.id);
      } else if (m[2] === "detach") {
        fields(b, ["expectedRevision"]);
        w.binding = null;
        w.bindingRevision++;
        w.epoch++;
        this.revokeWorkspace(w.id);
      } else {
        fields(b, ["expectedRevision", "label", "paused", "permissions"]);
        if (b.label !== undefined) w.label = str(b.label, "label");
        if (b.paused !== undefined) {
          if (typeof b.paused !== "boolean")
            throw new ApiError("INVALID_INPUT", "paused must be boolean.");
          w.paused = b.paused;
        }
        if (b.permissions !== undefined) {
          if (w.contractVersion === 2) {
            w.permissions = permissionCeiling(b.permissions);
            w.permissionRevision = nextGeneration(w.permissionRevision ?? 1);
          } else {
            w.permissions = permissions(b.permissions);
            this.revokeWorkspace(w.id);
          }
        }
      }
      w.revision++;
      this.db.put("workspace/" + w.id, w);
      return w;
    }
    m = /^\/api\/v1\/admin\/agents\/([a-zA-Z0-9_-]+)$/.exec(path);
    if (m) {
      fields(b, ["expectedRevision", "label", "suspended"]);
      const a = this.getAgent(m[1]!);
      if (a.contractVersion !== undefined)
        throw new ApiError('UPGRADE_REQUIRED', 'Use Connector management for this record.', 409);
      revision(b.expectedRevision, a.revision);
      if (b.label !== undefined) a.label = str(b.label, "label");
      if (b.suspended !== undefined) {
        if (typeof b.suspended !== "boolean")
          throw new ApiError("INVALID_INPUT", "suspended must be boolean.");
        a.suspended = b.suspended;
      }
      a.revision++;
      this.db.put("agent/" + a.id, a);
      return a;
    }
    m = /^\/api\/v1\/admin\/grants\/([a-zA-Z0-9_-]+)\/revoke$/.exec(path);
    if (m) {
      fields(b, ["expectedRevision"]);
      const g = this.db.get<GrantRecord>("grant/" + m[1]);
      if (!g) throw new ApiError("NOT_FOUND", "Grant not found.", 404);
      revision(b.expectedRevision, g.revision);
      g.state = "revoked";
      g.revokedAt = Date.now();
      if(g.sdkGrantId){g.sdkCleanupPending=true;g.sdkReconcileAt=g.revokedAt+1000;}
      g.revision++;
      this.putGrant('grant/'+g.id,g);
      return projectGrant(g,c.credentialEpoch);
    }
    m = /^\/api\/v1\/admin\/approvals\/([a-zA-Z0-9_-]+)\/decision$/.exec(path);
    if (m) {
      fields(b, ["expectedRevision", "digest", "decision"]);
      const a = this.db.get<Approval>("approval/" + m[1]);
      if (!a) throw new ApiError("NOT_FOUND", "Approval not found.", 404);
      revision(b.expectedRevision, a.revision);
      if (
        a.state !== "pending" ||
        a.expiresAt <= Date.now() ||
        b.digest !== a.digest
      )
        throw new ApiError(
          "APPROVAL_REQUIRED",
          "Approval changed, expired or consumed.",
          409,
        );
      if (b.decision === "approve") {
        try { this.verifyApprovalScope(a, c); }
        catch (error) {
          if (error instanceof ApiError && [403, 404, 409].includes(error.status))
            throw new ApiError('APPROVAL_REQUIRED', 'Connector or policy changed; restart authorization.', 409);
          throw error;
        }
      }
      if (!["approve", "deny"].includes(String(b.decision)))
        throw new ApiError(
          "INVALID_INPUT",
          "Decision must be approve or deny.",
        );
      a.state = b.decision === "approve" ? "approved" : "denied";
      a.revision++;
      this.db.put("approval/" + a.id, a);
      const { handleHash: _, request: __, completionRedirect: ___, ...safe } = a;
      return safe;
    }
    throw new ApiError("NOT_FOUND", "Route not found.", 404);
  }
}
