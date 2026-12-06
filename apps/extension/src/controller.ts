import { browserEnvelopeV2, MAX_SEGMENT_LIFETIME_MS, segmentWindowSchema, stagedPublicationPayload, type SegmentRequest,
  type CompletionRegistration } from '../../../packages/contracts/src/operations-v2.js';
import { retainSegmentPermit } from './segment-invocation.js';
import { parseTarget, v2Permissions, type CapabilityObservation } from '../../../packages/contracts/src/target.js';
import { executeDevelopment, successfulDevelopmentEffect, type DevelopmentContext } from './development-v2.js';
import { ExecutionError } from './compute.js';
import { operationDigestMatches,terminalJournalBodyLimit,type BatchPublicationReceipt,type PostResponseReceipt } from './operation-journal-access.js';
import type { NotificationChannel } from "./notifications.js";
import { isRetryableGatewayFailure, waitForConnectionRetry } from "./connection-failures.js";
import { uploadCaptureImageResult } from "./image-transfer.js";
import { errorCodes, permissions, ToolError } from "../../../packages/contracts/src/index.js";
import { canonicalOperationJson, captureElapsedDeadline, versionedOperationDigest } from '../../../packages/contracts/src/canonical-operation.js';
import {diagnosticReasonCode,OperationTrace,type OperationTraceStage} from '../../../packages/contracts/src/operation-diagnostics.js';
import { NativeAdapter } from "./adapter.js";
import { listCheckpointMetadata, readHistoricalCheckpoint, VirtualFileSystem, type CheckpointSummary } from "./vfs.js";
import { createSourceArchive, inspectSourceArchive, sameBackupBinding,
  type RestoreIntent, type RestoreMode, type RestorePreview } from './operator-backup.js';
import { OperatorPrivateFiles, type PrivateFileStageSummary } from './operator-private-files.js';
import { inspectBoundStage, resolveBindingStorage } from './binding-storage.js';
import {
  acknowledgeHistoricalStage, exportHistoricalRecovery, fenceHistoricalRecoveryEpochs,
  hasHistoricalEpochFence, historicalJournalPending, historicalStageVerifiable, listHistoricalRecoveryScopes, nativeRecoveryDigest,
  readHistoricalJournal, requireHistoricalRecoveryScope, unresolvedHistoricalStages,
  type HistoricalRecoveryInspection, type HistoricalRecoveryRecord, type HistoricalRecoveryScope,
} from './historical-recovery.js';
import { NativeLifecycle } from "./lifecycle.js";
import { requireLeaseReleaseAcknowledgement, TransportError,type GatewaySessionTransport } from "./transport.js";
import type { ClaimedLease } from "./storage-lease-authority.js";
import { isCanonicalUuid } from "../../../packages/contracts/src/uuid.js";
import { ArtifactStore } from "./artifacts.js";
import {
  BrowserError,
  bytesToBase64,
  digest,
  equalBytes,
  equalIdentity,
  utf8,
  type FileWrite,
  type KeyValueStore,
  type NativeIdentity,
  type PublicationProgress,
} from "./native-types.js";

function verifiedPublication(progress:PublicationProgress|undefined):boolean {
  return progress!==undefined&&(progress.state==='COMMITTED_VERIFIED'||progress.committed.length>0);
}
function unsettledPublication(progress:PublicationProgress|undefined):boolean {
  return progress!==undefined&&(progress.state==='INVOKED_UNSETTLED'||progress.uncertain.length>0);
}
function publicationFailure(error:unknown,progress:PublicationProgress|undefined):'PARTIAL'|'UNKNOWN'|'REJECTED' {
  const code=error instanceof BrowserError?error.code:undefined;
  if(verifiedPublication(progress)||code==='PARTIAL_EFFECT')return 'PARTIAL';
  if(unsettledPublication(progress)||code==='EFFECT_UNKNOWN'||code==='STORAGE_EFFECT_UNKNOWN')return 'UNKNOWN';
  return 'REJECTED';
}

interface Lease {
  contractVersion?: 2;
  connectorId?: string | null;
  assignmentGeneration?: number;
  bindingGeneration?: number;
  installationId?: string;
  generatorId?: string;
  draftId?: string;
  xpiWriterExclusionVersion?: number;
  segmentActionVersion?: 2;
  captureFlightVersion?:1;
  previewIntentVersion?:1;
  filePublicationVersion?:1;
  resultPublicationVersion?:1;
  rootPublicationFenceVersion?:1;
  terminalAckVersion?:1;
  completionReceiptVersion?:1;
  workspaceId: string;
  epoch: number;
  bindingRevision: number;
  tabInstanceId: string;
  leaseCredential: string;
  expiresAt: number;
  permissions: string[];
  notifications?: { version: 1 };
}
function leasePermissions(values:unknown,scoped:boolean):values is string[]{
  const allowed:readonly string[]=scoped?v2Permissions:permissions;
  return Array.isArray(values)&&values.length<=allowed.length&&
    values.every(value=>typeof value==='string'&&allowed.includes(value))&&new Set(values).size===values.length;
}
const ACTIVE_OPERATION_HEARTBEAT_MS = 5000;
interface ScopedOperationControl {
  lease: Lease;
  operationId: string;
  abort: AbortController;
  deadlineTimer: ReturnType<typeof setTimeout>;
  heartbeatTimer: ReturnType<typeof setInterval>;
  recordSessionLoss(causeCode:string):void;
}
interface LocalOperation {
  operationId: string;
  digest: string;
  epoch: number;
  tool: string;
  status: string;
  createdAt: number;
  result?: Record<string, unknown>;
  resultExpiresAt?: number;
  deadlineMs?: number;
  gatewayAcceptedAt?: number;
  resolvedByOperator?: boolean;
  postResponse?:PostResponseReceipt;
  batchPublications?:BatchPublicationReceipt[];
}
export interface ControllerStatus {
  connection: "unpaired" | "connecting" | "connected" | "degraded" | "paused" | "offline" | "blocked";
  workspace?: string;
  dirty?: boolean;
  revision?: string;
  reason?: string;
}
export interface AdditionalTools {
  dispose?(): void;
  callDevelopment?(context: DevelopmentContext): Promise<unknown>;
  developmentCapabilities?(vfs:VirtualFileSystem):Pick<CapabilityObservation,'preview'|'capture'|'compute'>;
}
export interface BrowserStorageLease {
  bindLease(lease:ClaimedLease):Promise<void>;
  unbindLease(releaseGateway?:boolean):Promise<void>;
  supportsCompletion?:boolean;
  reserveCompletion?(journalKey:string,intentDigest:string,legacyIntentDigest:string):Promise<CompletionRegistration>;
  confirmCompletionStart?(journalKey:string,intentDigest:string):Promise<void>;
  recordCompletion?(journalKey:string,terminal:unknown):Promise<void>;
}
export class BrowserController {
  private readonly operationTrace=new OperationTrace();
  readonly tabInstanceId = crypto.randomUUID();
  readonly artifacts: ArtifactStore;
  private lease?: Lease;
  private readonly leasePairings = new WeakMap<Lease,{origin:string;pairingInstanceId?:string}>();
  private provisionalLease?: Lease;
  private identity?: NativeIdentity;
  private vfs?: VirtualFileSystem;
  private heartbeat?: ReturnType<typeof setInterval>;
  private pollAbort?: AbortController;
  private push?: NotificationChannel;
  private renewingLease?:Lease;
  private lastCapabilityKey?: string;
  private capabilityRefreshPending = false;
  private consecutivePollFailures = 0;
  private lastPollSuccessAt?: number;
  private lastFailureCode?: string;
  private lastFailureConnectivityRetryable?: boolean;
  private currentStatus: ControllerStatus = { connection: "offline" };
  private stopped = true;
  /** Monotonic attachment generation. A late claim must never undo Pause. */
  private connectionGeneration = 0;
  private attachGeneration = 0;
  private lastAttachStage: string | null = null;
  private lastAttachCode: string | null = null;
  private executing = false;
  private operatorWork?: Promise<unknown>;
  private localRecoveryWarning: string | null = null;
  private localPendingHolds: number | null = null;
  private sourceReadback: {state: 'not-checked'|'checking'|'verified'|'unavailable';code?:string;observedAt?:number} = {state:'not-checked'};
  private sourceReadbackElapsed?:number;
  private running?: Promise<void>;
  private abort?: AbortController;
  private scopedControl?: ScopedOperationControl;
  constructor(
    readonly adapter: NativeAdapter,
    readonly store: KeyValueStore,
    readonly transport: GatewaySessionTransport,
    readonly tools?: AdditionalTools,
    readonly status: (state: ControllerStatus) => void = () => {},
    readonly lifecycle?: NativeLifecycle,
    readonly confirmNativeAction?: (message: string) => boolean,
    private readonly storageLease?: BrowserStorageLease,
  ) {
    this.artifacts = new ArtifactStore(store);
  }
  private updateStatus(next: ControllerStatus): void {
    this.currentStatus = next;
    this.status(next);
  }
  diagnostics() {
    return {
      connection: this.currentStatus.connection,
      workspaceId: this.currentStatus.workspace ?? null,
      reasonCode: this.lastFailureCode ?? null,
      connectivityRetryable: this.lastFailureConnectivityRetryable ?? null,
      consecutivePollFailures: this.consecutivePollFailures,
      lastPollSuccessAt: this.lastPollSuccessAt ?? null,
      leasePresent: !!this.lease,
      bindingGeneration: this.lease?.bindingGeneration ?? null,
      assignmentGeneration: this.lease?.assignmentGeneration ?? null,
      leaseRemainingMs: this.lease ? Math.max(0, this.lease.expiresAt - Date.now()) : 0,
      stopped: this.stopped,
      notifications: this.push?.diagnostics() ?? {state: "http"},
      failureStage: this.lastAttachStage,
      attachFailureCode: this.lastAttachCode,
      statusReason: this.currentStatus.reason ?? null,
      localPendingHolds: this.localPendingHolds,
      localRecoveryWarning: this.localRecoveryWarning,
      sourceReadback: {...this.sourceReadback},
      operationTrace:this.operationTrace.snapshot(),
    };
  }
  async attach(workspace: Record<string, unknown>,signal?:AbortSignal): Promise<void> {
    if(signal?.aborted)return;
    const workspaceId = typeof workspace.id === "string" ? workspace.id : "";
    if (this.executing || this.operatorWork)
      throw Object.assign(new Error("Finish the active operation before changing the editor connection."), {code: "TAB_BUSY"});
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(workspaceId))
      throw Object.assign(new Error("Choose a valid Workspace."), {code: "INVALID_INPUT"});
    const working=this.lease,workingIdentity=this.identity;
    const attempt = ++this.attachGeneration;
    let claimGeneration=this.connectionGeneration;
    let provisional:Lease|undefined;
    let published=false;
    const currentAttempt=()=>!signal?.aborted&&attempt===this.attachGeneration&&this.connectionGeneration===claimGeneration;
    let stage = "NATIVE_EDITOR";
    this.lastAttachCode = null;
    this.lastAttachStage = stage;
    if(!working)this.updateStatus({connection: "connecting", workspace: workspaceId,
      reason: "Checking current native editor before acquiring its lease."});
    try {
      // Read-only preflight BEFORE releasing any existing lease: a missing
      // native editor must not silently replace the UI with `paused`.
      const probe = await this.adapter.probe();
      if(!currentAttempt())return;
      if(working&&this.lease===working&&workingIdentity&&probe.identity&&!equalIdentity(workingIdentity,probe.identity)){
        claimGeneration=this.connectionGeneration+1;
        this.lastFailureCode='BINDING_MISMATCH';
        await this.retireConnection(false,{connection:'blocked',workspace:working.workspaceId,
          reason:'Native editor identity changed. Inspect the original operation before reconnecting.'});
        if(!currentAttempt())return;
      }
      if (!probe.ready || !probe.identity)
        throw Object.assign(new Error("This page is not a ready Perchance editor. Open your generator's Edit view and reconnect."),
          {code:"NATIVE_EDITOR_NOT_READY"});
      const identity = probe.identity;
      const binding = workspace.binding;
      if (!binding || typeof binding !== "object" || Array.isArray(binding) ||
          !equalIdentity(binding as NativeIdentity, identity))
        throw Object.assign(new Error("This Workspace targets a different generator or draft. Use its explicit Bind action; connection cannot replace it."),
          {code:"BINDING_MISMATCH"});
      const installationId = await this.transport.installationId();
      if(!currentAttempt())return;
      if ((binding as {browserInstallationId?:unknown}).browserInstallationId !== installationId)
        throw Object.assign(new Error("This Workspace belongs to another browser installation. Rebind explicitly to revoke old Grants."),
          {code:"BINDING_MISMATCH"});
      const scoped = workspace.contractVersion === 2;
      if(this.storageLease&&!scoped)
        throw new BrowserError('UPGRADE_REQUIRED','Firefox extension requires a current v2 Workspace.');
      let candidateVfs = scoped ? undefined : new VirtualFileSystem(this.adapter, this.store, workspaceId);
      stage = "LOCAL_JOURNAL";
      this.lastAttachStage = stage;
      // Local intent concerns source writes only. Never fail the entire agent
      // connection because one old journal requires native /src byte readback.
      // The VFS and Save path independently fence any unresolved mutation.
      let candidateHolds:number|null=null;
      let candidateWarning:string|null=null;
      try { if (candidateVfs) candidateHolds = (await candidateVfs.unresolved()).length; }
      catch (error) {
        candidateWarning = error instanceof Error ? error.name : 'LOCAL_STORE_UNAVAILABLE';
      }
      if(!currentAttempt())return;
      if(this.executing||this.operatorWork)
        throw new BrowserError('TAB_BUSY','The working connection started an operation during preflight.');
      // Pause is only reached after a complete native and local preflight.
      // Its intermediate status must not be mistaken for a requested Stop.
      claimGeneration=this.connectionGeneration+1;
      await this.retireConnection(false,null);
      if(!currentAttempt())return;
      this.updateStatus({connection:"connecting",workspace:workspaceId,
        reason:"Requesting the verified editor lease."});
      const claimBinding = {...identity,browserInstallationId:installationId};
      stage = "GATEWAY_CLAIM";
      this.lastAttachStage = stage;
      if(this.storageLease)await this.transport.requireXpiWriterFence();
      if(!currentAttempt())return;
      const claimPairing=this.transport.configuration();
      const claim = (await this.transport.tab("/api/v1/tab/claim", {
        workspaceId, binding: claimBinding, tabInstanceId: this.tabInstanceId,
        adapterVersion: scoped ? "2" : "1",
        ...(scoped?{segmentActionVersion:2,captureFlightVersion:1,previewIntentVersion:1,filePublicationVersion:1,resultPublicationVersion:1,terminalAckVersion:1}:{}),
        ...(scoped&&this.storageLease?.supportsCompletion===true?{completionReceiptVersion:1}:{}),
        ...(this.storageLease?{clientKind:"firefox-xpi",...(scoped?{rootPublicationFenceVersion:1}:{})}:{}),
      })) as Lease;
      if (!claim || claim.workspaceId !== workspaceId ||
          claim.tabInstanceId !== this.tabInstanceId ||
          !Number.isSafeInteger(claim.epoch) || claim.epoch < 1 ||
          !Number.isSafeInteger(claim.bindingRevision) || claim.bindingRevision<0 ||
          !Number.isSafeInteger(claim.expiresAt) || claim.expiresAt<=Date.now() ||
          typeof claim.leaseCredential!=='string'||!/^[A-Za-z0-9._~-]{1,256}$/.test(claim.leaseCredential)||
          !leasePermissions(claim.permissions,scoped) ||
          (claim.notifications!==undefined&&(!claim.notifications||claim.notifications.version!==1)) ||
          (claim.segmentActionVersion!==undefined&&claim.segmentActionVersion!==2) ||
          (claim.captureFlightVersion!==undefined&&(claim.captureFlightVersion!==1||claim.segmentActionVersion!==2)) ||
          (claim.previewIntentVersion!==undefined&&(claim.previewIntentVersion!==1||claim.segmentActionVersion!==2)) ||
          (claim.filePublicationVersion!==undefined&&(claim.filePublicationVersion!==1||claim.segmentActionVersion!==2)) ||
          (claim.resultPublicationVersion!==undefined&&(claim.resultPublicationVersion!==1||claim.filePublicationVersion!==1)) ||
          (claim.rootPublicationFenceVersion!==undefined&&(claim.rootPublicationFenceVersion!==1||claim.segmentActionVersion!==2)) ||
          (claim.terminalAckVersion!==undefined&&(claim.terminalAckVersion!==1||claim.contractVersion!==2)) ||
          (claim.completionReceiptVersion!==undefined&&(claim.completionReceiptVersion!==1||claim.terminalAckVersion!==1||
            this.storageLease?.supportsCompletion!==true||!this.storageLease.reserveCompletion||
            !this.storageLease.confirmCompletionStart||!this.storageLease.recordCompletion)) ||
          (this.storageLease && claim.xpiWriterExclusionVersion!==1) ||
          (scoped ? claim.contractVersion !== 2 || claim.installationId !== installationId ||
            typeof claim.connectorId!=='string'||!/^[A-Za-z0-9_-]{1,128}$/.test(claim.connectorId)||
            (workspace.connectorId!==undefined&&claim.connectorId!==workspace.connectorId)||
            claim.generatorId !== identity.generatorId || claim.draftId !== identity.draftId ||
            !Number.isSafeInteger(claim.assignmentGeneration)||claim.assignmentGeneration!<1||
            !Number.isSafeInteger(claim.bindingGeneration)||claim.bindingGeneration!<1||
            claim.assignmentGeneration !== workspace.assignmentGeneration || claim.bindingGeneration !== workspace.bindingGeneration :
            claim.contractVersion !== undefined))
        throw Object.assign(new Error("Gateway lease response is invalid."),{code:"INVALID_RESPONSE"});
      this.leasePairings.set(claim,claimPairing);
      // Pause/Stop may race a slow claim reply. Never revive the old tab;
      // retire only that exact claim, including an unconfirmed release.
      if (!currentAttempt()) {
        const releaseGeneration=this.connectionGeneration,releaseAttempt=this.attachGeneration;
        try { await this.confirmLeaseRelease(claim); }
        catch {
          const causeCode='LEASE_RELEASE_UNCONFIRMED';
          this.operationTrace.record({stage:'FAILURE',sessionGeneration:claim.epoch,causeCode,retry:'AFTER_RECONCILIATION'});
          const current=this.currentStatus;
          if(releaseGeneration===this.connectionGeneration&&releaseAttempt===this.attachGeneration&&this.stopped&&
            !this.provisionalLease&&(current.connection!=='connecting'||attempt===releaseAttempt)){
            this.localRecoveryWarning=causeCode;
            this.updateStatus({...current,reason:[current.reason,'The Gateway could not confirm the original lease release.'].filter(Boolean).join(' ')});
          }
        }
        return;
      }
      if(!this.matchesLeasePairing(claim))
        throw new TransportError('PAIRING_APPROVAL_REQUIRED','The Gateway pairing changed while claiming the editor lease.');
      provisional=this.provisionalLease=claim;
      // Never expose current-Binding IDB bytes before a distinct privileged
      // background verifies this exact browser lease against the Registry.
      // A rejected/unknown bind releases the newly obtained lease; no
      // implicit local storage fallback or old-scope adoption.
      if(scoped&&this.storageLease){
        stage="STORAGE_SCOPE";this.lastAttachStage=stage;
        await this.storageLease.bindLease({
          workspaceId:claim.workspaceId,epoch:claim.epoch,
          tabInstanceId:claim.tabInstanceId,leaseCredential:claim.leaseCredential,
          bindingRevision:claim.bindingRevision,
          ...(claimPairing.pairingInstanceId===undefined?{}:{pairingInstanceId:claimPairing.pairingInstanceId}),
        });
        if(!currentAttempt()){
          await this.releaseProvisionalLease(claim);
          return;
        }
        this.requireLeasePairing(claim);
      }
      this.adapter.bind(identity);
      if (scoped) {
        stage = 'BINDING_STORAGE';
        this.lastAttachStage = stage;
        const storageIdentity = {workspaceId, installationId, assignmentGeneration: claim.assignmentGeneration!,
          bindingGeneration: claim.bindingGeneration!, epoch: claim.epoch,
          generatorId: identity.generatorId, draftId: identity.draftId};
        try {
          const storageScope = await resolveBindingStorage(storageIdentity, () => undefined, true);
          if(!currentAttempt())throw new BrowserError('STALE_EPOCH','The attach attempt was replaced.');
          const canRead=claim.permissions.includes('READ_SOURCE');
          const canWrite=canRead&&claim.permissions.includes('WRITE_SOURCE');
          const ownsStorage=()=>claimGeneration===this.connectionGeneration&&claim.expiresAt>Date.now()&&this.matchesLeasePairing(claim)&&
            (published?this.lease===claim&&!this.stopped:this.provisionalLease===claim&&currentAttempt());
          candidateVfs = await VirtualFileSystem.openBound(this.adapter, this.store, storageIdentity, {
            readOnly:!canWrite,attachReadOnly:canRead&&!canWrite,assertCurrent: async () => {
            if (!ownsStorage())
              throw new BrowserError('STALE_EPOCH', 'Binding storage writer has lost its lease.');
            await this.adapter.assertIdentity();
            if(!ownsStorage())throw new BrowserError('STALE_EPOCH','Binding storage writer changed during native identity verification.');
            if ((canRead&&await hasHistoricalEpochFence(this.store, storageScope.epochPrefix, claim.epoch)) ||
                !ownsStorage())
              throw new BrowserError('STALE_EPOCH', 'Binding storage writer changed during native identity verification.');
          } });
          if(!ownsStorage())throw new BrowserError('STALE_EPOCH','The attach lease expired or was replaced.');
          candidateHolds = canRead ? (await candidateVfs.unresolved()).length : null;
          if(!ownsStorage())throw new BrowserError('STALE_EPOCH','The attach lease expired or was replaced.');
        } catch (error) {
          let failure = error;
          if (currentAttempt()&&error instanceof BrowserError && error.code === 'EFFECT_UNKNOWN') {
            try {
              await fenceHistoricalRecoveryEpochs(this.store, storageIdentity);
            } catch (fenceError) {
              failure = fenceError;
            }
          }
          throw failure;
        }
        if(this.provisionalLease!==claim||!currentAttempt())return;
      }
      const connectedVfs = candidateVfs!;
      published=true;
      this.provisionalLease=undefined;
      this.lease=claim;
      this.identity=identity;
      this.vfs = connectedVfs;
      this.stopped = false;
      this.localPendingHolds=candidateHolds;
      this.localRecoveryWarning=candidateWarning;
      this.sourceReadback={state:'not-checked'};
      this.lastFailureCode = undefined;
      this.lastFailureConnectivityRetryable = undefined;
      this.lastCapabilityKey = undefined;
      this.capabilityRefreshPending = false;
      this.lastAttachCode = null;
      this.lastAttachStage = null;
      this.consecutivePollFailures = 0;
      this.pollAbort = new AbortController();
      if (claim.notifications?.version === 1 && typeof this.transport.notifications === "function")
        this.push = this.transport.notifications(claim);
      if (scoped) void this.renew(claim);
      this.heartbeat = setInterval(() => {void this.renew(claim);}, 60000);
      (this.heartbeat as unknown as {unref?:()=>void}).unref?.();
      this.updateStatus({connection:"connected",workspace:workspaceId,dirty:probe.dirty,
        ...(this.localPendingHolds ? {reason:`${this.localPendingHolds} local source operation(s) need review. The agent connection stays online; source writes remain fenced.`} :
          this.localRecoveryWarning ? {reason:'Local storage inspection unavailable. The agent connection stays online; writes remain fail-closed.'} : {})});
      if(this.lease!==claim||this.stopped)return;
      if(scoped&&claim.permissions.includes('WRITE_SOURCE'))connectedVfs.scheduleRetentionMaintenance(1000);
      // Probe actual complete native bytes after obtaining the lease, without
      // turning readback failure into a transport failure. Agent status must be
      // truthful even when a platform-specific source bridge is unavailable.
      if(scoped&&!claim.permissions.includes('READ_SOURCE'))this.sourceReadback={state:'unavailable',code:'SCOPE_DENIED'};
      else {
      this.sourceReadback = {state:'checking'};
      void connectedVfs.snapshot().then(()=>{
        if(this.lease!==claim || this.stopped)return;
        this.sourceReadback = {state:'verified',observedAt:Date.now()};
        this.sourceReadbackElapsed=performance.now();
      }).catch(error=>{
        if(this.lease!==claim || this.stopped)return;
        const code=error && typeof error==='object' && 'code' in error
          ? String((error as {code:unknown}).code) : 'SOURCE_READBACK_UNAVAILABLE';
        this.sourceReadback = {state:'unavailable',code};
        this.updateStatus({connection:'connected',workspace:workspaceId,dirty:probe.dirty,
          reason:'Source readback is unavailable ('+code+'). The agent stays connected; source writes remain disabled.'});
      });
      }
      // Reconcile retained local source intents against two independent native
      // snapshots before consulting exact Gateway resolutions. Old local UUIDs are not
      // gateway Operation IDs. Neither readback nor storage outages drop the lease.
      if (this.localPendingHolds&&!connectedVfs.scope?.readOnly) void connectedVfs.reconcileRetained()
        .then(()=>this.syncResolvedLocal(connectedVfs,workspaceId,()=>this.lease===claim&&!this.stopped))
        .then(async()=>{
          if (this.lease !== claim || this.stopped) return;
          const remaining = (await connectedVfs.unresolved()).length;
          if (this.lease !== claim || this.stopped) return;
          this.localPendingHolds = remaining;
          if (!remaining) this.updateStatus({connection:'connected',workspace:workspaceId,dirty:probe.dirty});
        }).catch(error=>{
          if (this.lease !== claim || this.stopped) return;
          this.localRecoveryWarning = error && typeof error==='object' && 'code' in error
            ? String((error as {code:unknown}).code) : 'LOCAL_READBACK_UNAVAILABLE';
        });
      this.running = this.poll().catch(async (error:unknown) => {
        if (this.lease !== claim || this.stopped) return;
        const code=error instanceof TransportError?error.code:'POLL_FAILED';
        this.lastFailureCode = code;
        this.lastFailureConnectivityRetryable = error instanceof TransportError ? error.connectivityRetryable : undefined;
        await this.retireConnection(false,{connection:this.lastFailureConnectivityRetryable===false?"blocked":"offline",workspace:workspaceId,
          reason:this.lastFailureConnectivityRetryable===false
            ? "Gateway storage or configuration needs repair. Automatic connection retries stopped; inspect readiness and diagnostics."
            : `Poll stopped (${code}). Read-only reconnect will check the lease and any pending effects.`});
      });
    } catch (error) {
      if(provisional)await this.releaseProvisionalLease(provisional);
      if(!currentAttempt())return;
      const code=error && typeof error==="object" && "code" in error &&
        typeof error.code==="string" ? error.code : "CONNECTION_FAILED";
      this.lastFailureCode = code;
      this.lastFailureConnectivityRetryable = error instanceof TransportError ? error.connectivityRetryable : undefined;
      this.lastAttachCode = code;
      this.lastAttachStage = stage;
      const blocked=this.lastFailureConnectivityRetryable===false || ["BINDING_MISMATCH","EFFECT_UNKNOWN","TAB_BUSY","PAUSED","SCOPE_DENIED","PAIRING_APPROVAL_REQUIRED"].includes(code);
      const reason=`Connection failed at ${stage} (${code}). ${error instanceof Error ? error.message : "Inspect the editor and Workspace before retrying."}`;
      // A failed preflight never evicts an unrelated healthy lease.
      const failedStatus:ControllerStatus={connection:blocked?"blocked":"offline",workspace:workspaceId,reason};
      if(published)await this.retireConnection(false,failedStatus);
      else this.updateStatus(this.lease?{...this.currentStatus,reason}:failedStatus);
      throw error;
    }
  }
  private async releaseProvisionalLease(claim:Lease):Promise<void>{
    if(this.provisionalLease!==claim)return;
    const generation=this.connectionGeneration;
    this.provisionalLease=undefined;
    const scopeUnconfirmed=await this.storageLease?.unbindLease().then(()=>false,()=>true);
    const leaseUnconfirmed=await this.confirmLeaseRelease(claim)
      .then(()=>false,()=>true);
    if(generation===this.connectionGeneration&&(scopeUnconfirmed||leaseUnconfirmed))
      this.localRecoveryWarning=scopeUnconfirmed?'STORAGE_RELEASE_UNCONFIRMED':'LEASE_RELEASE_UNCONFIRMED';
  }
  async pause(unload = false): Promise<void> {
    this.attachGeneration++;
    await this.retireConnection(unload);
  }
  private async retireConnection(unload:boolean,finalStatus?:ControllerStatus|null):Promise<void> {
    if(this.lease){
      const causeCode=finalStatus===null?'SESSION_REPLACED':finalStatus?this.lastFailureCode??'CONNECTION_FAILED':
        unload?'DOCUMENT_UNLOADED':'LOCAL_STOPPED';
      const control=this.scopedControl;
      if(control?.lease===this.lease)control.recordSessionLoss(causeCode);
      else this.operationTrace.record({stage:'SESSION_LOST',sessionGeneration:this.lease.epoch,
        causeCode,retry:'AFTER_RECONCILIATION'});
    }
    const generation = ++this.connectionGeneration;
    this.stopped = true;
    this.push?.stop();
    this.push = undefined;
    this.pollAbort?.abort();
    this.pollAbort = undefined;
    if (this.heartbeat) clearInterval(this.heartbeat);
    this.heartbeat = undefined;
    this.abort?.abort();
    this.clearScopedControl();
    const lease = this.lease??this.provisionalLease;
    this.lease = undefined;
    this.provisionalLease=undefined;
    this.vfs?.closeRetentionMaintenance();
    this.vfs=undefined;
    this.identity=undefined;
    if(this.renewingLease===lease)this.renewingLease=undefined;
    // Local scoped admission is removed before any asynchronous gateway
    // release, so a partial network failure never preserves an active writer.
    let unbindFailed=false,releaseFailed=false;
    const unbind = this.storageLease ? this.storageLease.unbindLease(unload || undefined).catch(()=>{unbindFailed=true;}) : undefined;
    const status:ControllerStatus|undefined=finalStatus===null?undefined:finalStatus??{
      connection:this.transport.configuration().paired?'paused':'unpaired',
    };
    if(status)this.updateStatus(status);
    if (!unload && unbind) await unbind;
    // A transport abort never asserts cancellation of a dispatched effect.
    if (lease) {
      const release = this.confirmLeaseRelease(lease).catch(() => {
        releaseFailed=true;
      });
      if (unload) await Promise.allSettled([unbind, release]);
      else await release;
    } else if (unload && unbind) {
      await unbind;
    }
    if (generation !== this.connectionGeneration) return;
    this.tools?.dispose?.();
    if(unbindFailed||releaseFailed){
      this.localRecoveryWarning=unbindFailed?'STORAGE_RELEASE_UNCONFIRMED':'LEASE_RELEASE_UNCONFIRMED';
      const current=status??this.currentStatus;
      this.updateStatus({...current,reason:[current.reason,
        unbindFailed?'Firefox could not confirm the original storage release.':undefined,
        releaseFailed?'The Gateway could not confirm the original lease release.':undefined,
      ].filter(Boolean).join(' ')});
    }
  }
  private matchesLeasePairing(lease:Lease):boolean {
    const original=this.leasePairings.get(lease);
    if(!original)return !this.storageLease;
    const current=this.transport.configuration();
    return current.paired&&current.origin===original.origin&&current.pairingInstanceId===original.pairingInstanceId;
  }
  private async confirmLeaseRelease(lease:Lease):Promise<void> {
    if(!this.matchesLeasePairing(lease))
      throw new TransportError('LEASE_RELEASE_UNCONFIRMED','The original Gateway pairing is no longer available for lease release.');
    const acknowledgement=await this.transport.tab('/api/v1/tab/release',this.ids(lease),lease.leaseCredential);
    requireLeaseReleaseAcknowledgement(acknowledgement);
  }
  private requireLeasePairing(lease:Lease):void {
    if(!this.matchesLeasePairing(lease))
      throw new TransportError('PAIRING_APPROVAL_REQUIRED','The original editor lease belongs to a different Gateway pairing.',
        0,undefined,undefined,false);
  }
  private async leaseRequest(lease:Lease,path:string,body:unknown,options?:Parameters<GatewaySessionTransport['tab']>[3]):Promise<unknown> {
    this.requireLeasePairing(lease);
    const reply=await this.transport.tab(path,body,lease.leaseCredential,options);
    this.requireLeasePairing(lease);
    return reply;
  }
  private scheduleCapabilityRefresh(lease: Lease): void {
    if (this.stopped || this.lease !== lease || !this.matchesLeasePairing(lease) || !this.heartbeat || !this.vfs || !this.tools?.developmentCapabilities) return;
    const nextKey = JSON.stringify([this.sourceReadback.state, this.tools.developmentCapabilities(this.vfs)]);
    if (nextKey === this.lastCapabilityKey) return;
    if (this.renewingLease===lease) this.capabilityRefreshPending = true;
    else void this.renew(lease);
  }
  private async renew(lease: Lease, controlOnly = false): Promise<void> {
    if (this.stopped || this.lease !== lease || this.renewingLease===lease) return;
    this.renewingLease=lease;
    try {
      const active = this.scopedControl?.lease === lease ? this.scopedControl : undefined;
      let observation = {};
      let nextCapKey: string | undefined;
      if (lease.contractVersion === 2 && !controlOnly) {
        const identity=this.identity;
        const current = await this.adapter.probe();
        if(this.stopped||this.lease!==lease)return;
        if(identity&&current.identity&&!equalIdentity(current.identity,identity)){
          this.lastFailureCode='BINDING_MISMATCH';
          await this.retireConnection(false,{connection:'blocked',workspace:lease.workspaceId,
            reason:'Native editor identity changed. Inspect the original operation before reconnecting.'});
          return;
        }
        const same=!!(current.identity&&identity&&equalIdentity(current.identity,identity));
        const readable=same&&current.ready&&current.sourceRead;
        const readback=this.sourceReadback.state==='verified'&&this.sourceReadbackElapsed!==undefined&&
          performance.now()-this.sourceReadbackElapsed<120_000;
        const readySource=readable&&readback;
        const extra=this.vfs&&same&&current.ready?this.tools?.developmentCapabilities?.(this.vfs):undefined;
        const capabilities:CapabilityObservation={
          sourceRead:!same?'TEMPORARY_FAILURE':!current.sourceRead?'NOT_SUPPORTED':!current.ready?'TEMPORARY_FAILURE':
            readySource?'READY':this.sourceReadback.state==='unavailable'?'TEMPORARY_FAILURE':'UNQUALIFIED',
          sourceWrite:!same?'TEMPORARY_FAILURE':!current.ready?'TEMPORARY_FAILURE':(current.sourceWriteBlocked?.length??0)>0?'TEMPORARY_FAILURE':!current.sourceWrite?'NOT_SUPPORTED':
            readySource&&!this.localPendingHolds&&!this.localRecoveryWarning?'READY':'UNQUALIFIED',
          preview:extra?.preview??'UNQUALIFIED',capture:extra?.capture??'UNQUALIFIED',compute:extra?.compute??'UNQUALIFIED',
          save:!current.nativeSave?'NOT_SUPPORTED':!current.liveExternalWritesEnabled?'UNQUALIFIED':'TEMPORARY_FAILURE',
        };
        observation = {dirty: same&&current.ready ? current.dirty??null:null,capabilities};
        nextCapKey = JSON.stringify([this.sourceReadback.state, extra]);
      }
      const state = (await this.leaseRequest(lease,
        "/api/v1/tab/heartbeat",
        {...this.ids(lease), ...observation, ...(active ? {activeOperationId: active.operationId} : {})},
      )) as { expiresAt: number; permissions: string[]; workAvailable?: boolean; cancelRequestedOperationId?: string };
      if (this.stopped || this.lease !== lease) return;
      if (
        !state||!Number.isSafeInteger(state.expiresAt)||state.expiresAt<=Date.now()||
        !leasePermissions(state.permissions,lease.contractVersion===2)
      )
        throw new Error("Invalid lease renewal.");
      if (nextCapKey !== undefined) this.lastCapabilityKey = nextCapKey;
      lease.expiresAt = Math.max(lease.expiresAt, state.expiresAt);
      if (active && this.scopedControl === active && state.cancelRequestedOperationId === active.operationId)
        active.abort.abort(new BrowserError('CANCELLED', 'The scoped operation was cancelled.'));
      this.push?.reconcile(state.workAvailable === true);
      lease.permissions=lease.permissions.filter(p=>state.permissions.includes(p));
    } catch (error) {
      if (this.stopped || this.lease !== lease) return;
      const code = error instanceof TransportError ? error.code : "HEARTBEAT_FAILED";
      this.lastFailureCode = code;
      this.lastFailureConnectivityRetryable = error instanceof TransportError ? error.connectivityRetryable : undefined;
      // The poll request also refreshes the same lease. A transient failed
      // heartbeat is not proof of lease revocation or loss of connection.
      const temporary = isRetryableGatewayFailure(code, this.lastFailureConnectivityRetryable);
      if (temporary && lease.expiresAt > Date.now() + 1000) {
        this.updateStatus({
          connection: "degraded", workspace: lease.workspaceId,
          reason: `Heartbeat temporarily unavailable (${code}); existing lease retained.`,
        });
        return;
      }
      await this.retireConnection(false,{
        connection: temporary ? "offline" : "blocked", workspace: lease.workspaceId,
        reason: temporary
          ? `Gateway outage (${code}); lease expired. Connection recovery will run without replaying effects.`
          : `Lease renewal rejected (${code}). Inspect pending effects before reconnecting.`,
      });
    } finally {
      if(this.renewingLease===lease){
        this.renewingLease=undefined;
        if (this.capabilityRefreshPending && !this.stopped && this.lease === lease) {
          this.capabilityRefreshPending = false;
          void this.renew(lease);
        }
      }
    }
  }
  private ids(lease: Lease) {
    return {
      workspaceId: lease.workspaceId,
      epoch: lease.epoch,
      tabInstanceId: lease.tabInstanceId,
    };
  }
  private operatorVfs(): { lease: Lease; vfs: VirtualFileSystem } {
    const lease = this.lease;
    const vfs = this.vfs;
    if (!lease || !vfs || this.stopped || lease.expiresAt <= Date.now() ||
        vfs.workspaceId !== lease.workspaceId || (lease.contractVersion === 2 &&
          (!vfs.scope || vfs.scope.epoch !== lease.epoch || vfs.scope.assignmentGeneration !== lease.assignmentGeneration ||
            vfs.scope.bindingGeneration !== lease.bindingGeneration || vfs.scope.installationId !== lease.installationId)))
      throw new BrowserError('TAB_OFFLINE', 'Reconnect the exact Workspace before publishing a local restore.');
    return { lease, vfs };
  }

  private async assertOperatorWriter(lease: Lease, vfs: VirtualFileSystem): Promise<void> {
    const generation=this.connectionGeneration;
    const assertOwned=()=>{
      if(this.connectionGeneration!==generation||this.stopped||this.lease!==lease||this.vfs!==vfs||
        lease.expiresAt<=Date.now()||!this.matchesLeasePairing(lease))
        throw new BrowserError('STALE_EPOCH','The confirmed operator action lost its exact lease.');
    };
    assertOwned();
    const native = await this.adapter.assertIdentity();
    assertOwned();
    if (vfs.scope && (native.generatorId !== vfs.scope.generatorId || native.draftId !== vfs.scope.draftId))
      throw new BrowserError('BINDING_MISMATCH', 'The current editor no longer matches the exact Binding.');
    const heartbeat = await this.leaseRequest(lease,'/api/v1/tab/heartbeat',this.ids(lease)) as
      {expiresAt?: unknown; permissions?: unknown};
    assertOwned();
    if (typeof heartbeat.expiresAt !== 'number' || !Number.isSafeInteger(heartbeat.expiresAt) ||
        heartbeat.expiresAt <= Date.now() || !Array.isArray(heartbeat.permissions) ||
        !heartbeat.permissions.includes('WRITE_SOURCE'))
      throw new BrowserError('SCOPE_DENIED', 'Fresh confirmed Workspace write authority is required.');
    await this.adapter.assertIdentity();
    assertOwned();
  }

  private async exclusiveOperatorWork<T>(action: () => Promise<T>): Promise<T> {
    if (this.executing || this.operatorWork)
      throw new BrowserError('TAB_BUSY', 'Wait for the active local or Connector operation to settle.');
    const work = action();
    this.operatorWork = work;
    try { return await work; }
    finally { if (this.operatorWork === work) this.operatorWork = undefined; }
  }

  async sourceBackup(): Promise<unknown> {
    if (this.vfs?.scope && this.lease && !this.stopped && this.lease.expiresAt > Date.now()) {
      const vfs = this.vfs;
      const scoped = vfs.scope!;
      const source = await vfs.snapshot();
      if (source.identity.generatorId !== scoped.generatorId || source.identity.draftId !== scoped.draftId)
        throw new BrowserError('BINDING_MISMATCH', 'The current editor no longer matches the backup Binding.');
      const files = Object.fromEntries(Object.entries(source.files).map(([path, bytes]) => [path, bytesToBase64(bytes)]));
      return createSourceArchive(this.store, source.identity, source.revision, files, scoped);
    }
    if (this.vfs && this.lease && !this.vfs.scope && !this.stopped) return this.vfs.exportBackup();
    const source = await this.adapter.snapshot();
    const files = Object.fromEntries(Object.entries(source.files).map(([path, bytes]) => [path, bytesToBase64(bytes)]));
    return createSourceArchive(this.store, source.identity, source.revision, files, null);
  }

  async exportNativeManifestEvidence():Promise<unknown>{
    return this.exclusiveOperatorWork(()=>this.adapter.inspectMalformedManifest());
  }

  async previewSourceRestore(archive: unknown, mode: RestoreMode): Promise<RestorePreview> {
    const {vfs} = this.operatorVfs();
    const {archiveSha256, files} = await inspectSourceArchive(this.store, archive, mode, vfs.scope);
    const before = await vfs.snapshot();
    return {mode, archiveSha256, expectedRevision: before.revision, fileCount: Object.keys(files).length};
  }

  async restoreSourceBackup(archive: unknown, requested?: RestoreIntent): Promise<void> {
    return this.exclusiveOperatorWork(async () => {
      const {lease, vfs} = this.operatorVfs();
      if (vfs.scope && requested === undefined)
        throw new BrowserError('APPROVAL_REQUIRED', 'Inspect and confirm the exact archive and current Workspace revision.');
      if (!requested && (!archive || typeof archive !== 'object' || !('version' in archive) || archive.version !== 1))
        throw new BrowserError('INVALID_INPUT', 'A legacy restore requires an original version 1 archive.');
      const intent = requested ?? await this.previewSourceRestore(archive, 'source-only');
      const {archiveSha256, files} = await inspectSourceArchive(this.store, archive, intent.mode, vfs.scope);
      if (archiveSha256 !== intent.archiveSha256)
        throw new BrowserError('STALE_REVISION', 'The selected backup differs from the reviewed archive.');
      const before = await vfs.snapshot();
      if (before.revision !== intent.expectedRevision)
        throw new BrowserError('STALE_REVISION', 'The exact reviewed Workspace revision changed before restore.');
      const current = Object.keys(before.files).filter(path => !path.startsWith('imports/') &&
        (intent.mode === 'exact-binding' || !path.startsWith('scratch/')));
      const paths = new Set([...current, ...Object.keys(files)]);
      const writes = [...paths].filter(path => {
        const old = before.files[path], next = files[path];
        return !old || !next || !equalBytes(old, next);
      }).map(path => ({path, bytes: files[path] ?? null}));
      if (!writes.length) return;
      await this.assertOperatorWriter(lease, vfs);
      if ((await vfs.unresolved()).length)
        throw new BrowserError('EFFECT_UNKNOWN', 'Resolve retained local effects before restoring the Workspace.');
      const recovery = await this.transport.request('GET', '/api/v1/admin/workspaces/' + lease.workspaceId + '/recovery') as
        {workspaceId?: unknown; blockingOperationsKnown?: unknown; blockingOperations?: unknown; activeLease?: {epoch?: unknown}};
      if (recovery.workspaceId !== lease.workspaceId || recovery.activeLease?.epoch !== lease.epoch ||
          recovery.blockingOperationsKnown !== true || !Array.isArray(recovery.blockingOperations) || recovery.blockingOperations.length)
        throw new BrowserError('EFFECT_UNKNOWN', 'Wait for exact Gateway authority and unresolved operations to settle.');
      if (vfs.scope && writes.some(write => !write.path.startsWith('scratch/'))) {
        await this.applyFencedRestore(lease, vfs, writes, intent);
        return;
      }
      const result = await vfs.writeBatch(writes, intent.expectedRevision, undefined, () => this.assertOperatorWriter(lease, vfs));
      if (result.status !== 'SUCCEEDED')
        throw new BrowserError(result.status==='PARTIAL'?'PARTIAL_EFFECT':'EFFECT_UNKNOWN',
          'Restore requires reconciliation. Inspect its exact local checkpoint and journal.');
    });
  }

  private async applyFencedRestore(lease: Lease, vfs: VirtualFileSystem,
    writes: readonly FileWrite[], intent: RestoreIntent): Promise<void> {
    const operationId = crypto.randomUUID();
    const fence = async (action: 'acquire' | 'check') => {
      if (this.operatorVfs().vfs !== vfs || this.lease !== lease)
        throw new BrowserError('STALE_EPOCH', 'The confirmed Operator restore lost its exact editor lease.');
      const response = await this.leaseRequest(lease,'/api/v1/tab/operator-restore', {
        ...this.ids(lease), operationId, action,
        ...(action === 'acquire' ? {archiveSha256:intent.archiveSha256} : {}),
      }) as {operationId?: unknown};
      if (response.operationId !== operationId || this.operatorVfs().vfs !== vfs || this.lease !== lease)
        throw new BrowserError('EFFECT_UNKNOWN', 'The exact Operator restore acknowledgement is unavailable.');
    };
    // No native code runs unless both Workspace and Registry have reserved this intent.
    await fence('acquire');
    let phase: 'SUCCEEDED' | 'REJECTED' | 'PARTIAL' | 'UNKNOWN';
    let failure: unknown;
    let progress:PublicationProgress|undefined;
    let cause:string|null=null;
    let data:Record<string,unknown>={archiveSha256:intent.archiveSha256};
    try {
      const result=await vfs.writeBatch([...writes],intent.expectedRevision,operationId,()=>fence('check'),undefined,
        value=>{progress=value;});
      phase=result.status==='UNKNOWN'&&verifiedPublication(progress)?'PARTIAL':result.status;
      cause=diagnosticReasonCode(result.error?.code);
      data={...data,revision:result.revision,committedCount:result.committed.length};
    } catch (error) {
      failure = error;
      phase=publicationFailure(error,progress);
      cause=diagnosticReasonCode(error instanceof BrowserError||error instanceof TransportError?error.code:undefined);
      const observed=progress as PublicationProgress|undefined;
      if(observed?.revision)data={...data,revision:observed.revision,committedCount:observed.committed.length};
    }
    const error = phase === 'SUCCEEDED' ? undefined : {
      code: phase === 'PARTIAL' ? 'PARTIAL_EFFECT' : phase === 'UNKNOWN' ? 'EFFECT_UNKNOWN' : 'PROVIDER_REJECTED',
      message: 'Inspect the retained Operator restore evidence.',
      retryable:false,
      recovery:'Reconcile the exact Operation before a new restore.',
    };
    try {
      await this.leaseRequest(lease,'/api/v1/tab/reply', {
        ...this.ids(lease), operationId, phase,
        result:{operationId,status:phase,
          effectState:phase === 'SUCCEEDED' ? 'VERIFIED' : phase === 'PARTIAL' ? 'PARTIAL' : phase === 'UNKNOWN' ? 'POSSIBLE' : 'NONE',
          data:{...data,...(cause?{causeCode:cause}:{})},...(error?{error}:{})},
      });
    } catch {
      throw new BrowserError(phase==='PARTIAL'||phase==='SUCCEEDED'?'PARTIAL_EFFECT':'EFFECT_UNKNOWN',
        `Local Operator restore outcome ${phase}; Gateway acknowledgement for ${operationId} is unavailable. Retained evidence requires reconciliation.`);
    }
    if (phase === 'REJECTED' && failure) throw failure;
    if (phase !== 'SUCCEEDED')
      throw new BrowserError(phase==='PARTIAL'?'PARTIAL_EFFECT':'EFFECT_UNKNOWN',
        'Operator restore requires exact checkpoint and Gateway reconciliation.');
  }

  async listCheckpoints(scopeId: string): Promise<CheckpointSummary[]> {
    const selected = await requireHistoricalRecoveryScope(this.store, scopeId);
    return listCheckpointMetadata(this.store, selected.prefix, selected.scope.epoch, selected.keys);
  }

  async exportCheckpoint(scopeId: string, id: string): Promise<string> {
    const {scope, prefix} = await requireHistoricalRecoveryScope(this.store, scopeId);
    const saved = await readHistoricalCheckpoint(this.store, prefix, id);
    if (await nativeRecoveryDigest(saved.identity.generatorId, saved.identity.draftId) !== scope.nativeIdentityDigest)
      throw new BrowserError('STORAGE_CORRUPT', 'Checkpoint data differs from its verified local Binding.');
    const {installationId, workspaceId, assignmentGeneration, bindingGeneration, epoch} = scope;
    const archive = await createSourceArchive(this.store, saved.identity, saved.revision, saved.files,
      {installationId, workspaceId, assignmentGeneration, bindingGeneration, epoch,
        generatorId: saved.identity.generatorId, draftId: saved.identity.draftId});
    return JSON.stringify(archive);
  }

  async setCheckpointPinned(scopeId: string, id: string, pinned: boolean): Promise<void> {
    return this.exclusiveOperatorWork(async () => {
      const {vfs} = this.operatorVfs();
      const {prefix} = await requireHistoricalRecoveryScope(this.store, scopeId);
      if (!vfs.scope || !prefix.startsWith(vfs.scope.bindingPrefix + ':epoch:'))
        throw new BrowserError('BINDING_MISMATCH', 'Checkpoint pin changes require this exact current Binding.');
      await vfs.pinCheckpoint(prefix, id, pinned);
    });
  }

  private async privateStages(): Promise<OperatorPrivateFiles> {
    return new OperatorPrivateFiles(this.store, await this.transport.installationId());
  }

  async stagePrivateFile(path: string, bytes: Uint8Array): Promise<PrivateFileStageSummary> {
    const store = await this.privateStages();
    const scope = !this.stopped && this.lease && this.lease.expiresAt > Date.now() ? this.vfs?.scope : undefined;
    return store.stage(path,bytes,scope??null);
  }

  async listPrivateFiles(): Promise<PrivateFileStageSummary[]> {
    return (await this.privateStages()).list();
  }

  async previewPrivateFileImport(id: string): Promise<{
    expectedLocalRevision: string; path: string; bytes: number; sha256: string;
  }> {
    const {vfs} = this.operatorVfs();
    if (!vfs.scope) throw new BrowserError('UPGRADE_REQUIRED', 'An exact v2 Binding is required for private import.');
    const store = await this.privateStages();
    const row = await store.read(id);
    await store.verifiedContent(row, vfs.scope);
    const local = await vfs.localView();
    return {path: row.path, bytes: row.bytes, sha256: row.sha256, expectedLocalRevision: local.revision.value};
  }

  async reconcilePrivateFileImport(id:string):Promise<{localRevision:string}>{
    return this.exclusiveOperatorWork(async()=>{
      const {lease,vfs}=this.operatorVfs();
      const store=await this.privateStages(),row=await store.read(id);
      if(!vfs.scope||!row.scope||!sameBackupBinding(row.scope,vfs.scope)||row.scope.epoch!==vfs.scope.epoch)
        throw new BrowserError('BINDING_MISMATCH','Inspect this private import under its original Binding and Epoch.');
      if(row.state==='IMPORTED'&&row.resultRevision)return {localRevision:row.resultRevision};
      if(row.state!=='COMMITTING'||!row.journalId||!row.expectedLocalRevision)
        throw new BrowserError('EFFECT_UNKNOWN','No exact publication receipt is available. Retain the original stage for inspection.');
      await this.assertOperatorWriter(lease,vfs);
      const revision=await vfs.readOperatorPrivateFileReceipt({stageId:row.id,journalId:row.journalId,path:row.path,
        sha256:row.sha256,expectedLocalRevision:row.expectedLocalRevision});
      if(!revision)
        throw new BrowserError('EFFECT_UNKNOWN','Inspect the retained private import stage and its original publication journal.');
      await this.assertOperatorWriter(lease,vfs);
      await store.finish(row,revision);
      return {localRevision:revision};
    });
  }

  async importPrivateFile(id: string, expectedLocalRevision: string): Promise<{localRevision: string}> {
    return this.exclusiveOperatorWork(async () => {
      const {lease, vfs} = this.operatorVfs();
      if (!vfs.scope) throw new BrowserError('UPGRADE_REQUIRED', 'An exact v2 Binding is required for private import.');
      const store = await this.privateStages();
      const row = await store.read(id);
      if (row.state === 'IMPORTED' && row.scope && sameBackupBinding(row.scope, vfs.scope) &&
          row.expectedLocalRevision === expectedLocalRevision && row.resultRevision)
        return {localRevision: row.resultRevision};
      const bytes = await store.verifiedContent(row, vfs.scope);
      const local = await vfs.localView();
      if (local.revision.value !== expectedLocalRevision)
        throw new BrowserError('STALE_REVISION', 'Private Workspace files changed since review.');
      await this.assertOperatorWriter(lease, vfs);
      const intent = await store.begin(row, vfs.scope, expectedLocalRevision);
      let progress:PublicationProgress|undefined;
      try {
        const revision=await vfs.writeOperatorPrivateFile({stageId:id,journalId:intent.journalId,path:row.path,
          sha256:row.sha256,expectedLocalRevision},bytes,()=>this.assertOperatorWriter(lease,vfs),value=>{progress=value;});
        await store.finish(intent, revision.value).catch(() => {
          throw new BrowserError('PARTIAL_EFFECT', 'The private file was published but its terminal receipt needs reconciliation.');
        });
        return {localRevision: revision.value};
      } catch (error) {
        if(publicationFailure(error,progress)==='REJECTED')await store.reopen(intent);
        throw error;
      }
    });
  }
  async reconcileOperation(
    operation: Record<string, unknown> & { operatorEvidence: string },
  ): Promise<void> {
    if (this.executing)
      throw new Error(
        "Stop and settle the active operation before recording a resolution.",
      );
    const workspaceId = String(operation.workspaceId ?? ""),
      operationId = String(operation.operationId ?? "");
    if (
      !/^[A-Za-z0-9_-]{1,128}$/.test(workspaceId) ||
      !/^[A-Za-z0-9_-]{1,128}$/.test(operationId) ||
      !Number.isSafeInteger(operation.epoch)||!Number.isSafeInteger(operation.bindingRevision)||
      !operation.operatorEvidence.trim()
    )
      throw new Error("Exact operation and inspection evidence required.");
    await this.pause();
    const resolutionGeneration=this.connectionGeneration;
    const resolutionCurrent=()=>this.connectionGeneration===resolutionGeneration&&!this.executing;
    const workspace = await this.transport.request('GET','/api/v1/admin/workspaces/'+workspaceId) as Record<string,unknown>;
    if(workspace?.id!==workspaceId||!Number.isSafeInteger(workspace.revision))
      throw new BrowserError('SCOPE_DENIED','The original Workspace could not be verified.');
    const assigned = (workspace?.binding ||
      (workspace?.recoveryBinding as {binding?:unknown}|undefined)?.binding) as NativeIdentity|undefined;
    const nativeIdentity=await this.adapter.identity();
    const sameIdentity=assigned && equalIdentity(assigned,nativeIdentity);
    // Rename may navigate from the old Slug while retaining the exact
    // persisted Generator ID/Draft. This is a human resolution of uncertainty,
    // not an automatic proof of success or a rebind to the new Slug.
    const renamedSameGenerator=operation.tool==='rename_generator' && assigned &&
      assigned.generatorId===nativeIdentity.generatorId &&
      assigned.draftId===nativeIdentity.draftId &&
      (assigned.publicId===undefined || assigned.publicId===nativeIdentity.publicId);
    if(!workspace||!assigned||(!sameIdentity&&!renamedSameGenerator))
      throw new Error('Open the exact assigned Generator and Draft (or the same Generator ID after URL rename) before resolving.');
    // Retired v1 standalone local storage is not readable from the isolated XPI.
    // An old uncertain native effect can still be acknowledged by the owner,
    // but ONLY after a fresh, exact-identity native readback. Never grant
    // access to retired local bytes, infer an effect succeeded, or bypass a v2
    // Binding/Epoch check. If old local storage is accessible, use it normally.
    let vfs:VirtualFileSystem|undefined, observedRevision:string, nativeOnly=false;
    try {
      vfs=await this.recoveryVfs(workspace, operation.epoch, operation.bindingRevision, assigned);
      observedRevision=(await vfs.snapshot()).revision;
    } catch(error) {
      if (workspace.contractVersion===2 ||
          !(error instanceof BrowserError) ||
          !["SCOPE_UNBOUND","SCOPE_DENIED"].includes(error.code))
        throw error;
      const first=await this.adapter.snapshot();
      if(!equalIdentity(first.identity,nativeIdentity))
        throw new BrowserError("BINDING_MISMATCH","Native generator identity changed during legacy recovery.");
      const second=await this.adapter.snapshot();
      if(!equalIdentity(first.identity,second.identity) || first.revision!==second.revision)
        throw new BrowserError("STALE_REVISION","Native source changed during legacy recovery inspection.");
      observedRevision=first.revision;
      nativeOnly=true;
      vfs=undefined;
    }
    const observedDigest = observedRevision.split(":")[1];
    if (!/^[a-f0-9]{64}$/.test(observedDigest??""))
      throw new BrowserError("INVALID_INPUT","Verified native source digest is required for resolution.");
    // Durable evidence explicitly identifies the narrower native-only
    // observation. Missing historical local files remain outside this readback.
    const operatorEvidence=(nativeOnly?
      "Legacy v1: native source only; retired standalone local files unavailable. ":"")+
      operation.operatorEvidence.trim();
    const body={
      expectedRevision:workspace.revision,operationId,epoch:operation.epoch,bindingRevision:operation.bindingRevision,
      observedRevision,observedDigest,evidence:operatorEvidence.slice(0,512).trim(),acknowledgeUncertainty:true,
    };
    const exactPath=`/api/v1/admin/workspaces/${workspaceId}/resolutions/${operationId}`;
    const prior=await this.transport.request('GET',exactPath).catch(error=>{
      if(error instanceof TransportError&&error.status===404)return undefined;
      throw error;
    }) as {workspaceId?:unknown;operationId?:unknown;intent?:{idempotencyKey?:unknown;expectedRevision?:unknown};
      resolution?:Record<string,unknown>}|undefined;
    let idempotencyKey='resolve-'+await digest(canonicalOperationJson([workspaceId,body]));
    if(prior?.intent){
      const retained=prior.resolution;
      if(prior.workspaceId!==workspaceId||prior.operationId!==operationId||!retained||retained.epoch!==body.epoch||
        retained.bindingRevision!==body.bindingRevision||retained.observedRevision!==body.observedRevision||
        retained.observedDigest!==body.observedDigest||retained.evidence!==body.evidence||
        typeof prior.intent.idempotencyKey!=='string'||!/^[A-Za-z0-9_-]{1,128}$/.test(prior.intent.idempotencyKey)||
        !Number.isSafeInteger(prior.intent.expectedRevision))
        throw new BrowserError('CONFLICT','A different original resolution is already retained.');
      body.expectedRevision=prior.intent.expectedRevision;
      idempotencyKey=prior.intent.idempotencyKey;
    }
    if(!resolutionCurrent())throw new BrowserError('STALE_EPOCH','The inspected resolution session changed.');
    const resolution = await this.transport.request(
      "POST",
      `/api/v1/admin/workspaces/${workspaceId}/resolve`,
      body,{idempotencyKey},
    );
    // Local source acknowledgement is a separate durable record; the original effect status is retained.
    // Only the journal owned by this exact external operation may be
    // acknowledged. Other unknown writes/imports are independent holds.
    if (vfs && !nativeOnly && resolutionCurrent()) {
      for (const journal of (await vfs.unresolved()).filter(j=>j.gatewayOperationId===operationId))
        await vfs.acknowledgeReconciliation(journal.id,observedRevision,body.evidence,journal,resolutionCurrent);
      // Registry resolution and the correlated VFS journal acknowledgement
      // are authoritative. A scoped Operation receipt is immutable recovery
      // evidence, not an editable source record. Keep it for the privileged
      // manager's exact-scope export; only the old direct-store controller
      // needs its legacy local bookkeeping flag.
      if(!this.store.getOperationJournal){
        const key = this.operationPrefix(workspaceId, vfs) + operationId,
          local = await this.store.get<LocalOperation>(key);
        if (local) {
          local.resolvedByOperator = true;
          await this.store.set(key, local);
        }
      }
    }
    void resolution;
    if(!resolutionCurrent())return;
    this.updateStatus({
      connection: "paused",
      workspace: workspaceId,
      reason:
        "Operator resolution recorded. Reconnect explicitly; original effect remains uncertain.",
    });
  }
  localRecoveryScopes(): Promise<HistoricalRecoveryScope[]> {
    return listHistoricalRecoveryScopes(this.store);
  }
  async inspectLocalRecovery(scopeId: string): Promise<HistoricalRecoveryInspection> {
    return (await this.readHistoricalRecovery(scopeId)).inspection;
  }
  async exportLocalRecovery(scopeId: string): Promise<string> {
    return exportHistoricalRecovery(this.store, scopeId);
  }
  async resolveRetainedLocalHold(scopeId: string, recordId: string, expectedInspection: string, evidence: string): Promise<void> {
    if (!evidence.trim() || evidence.length > 512 || !/^[a-f0-9]{64}$/.test(expectedInspection))
      throw new BrowserError('INVALID_INPUT', 'Exact local inspection and bounded operator evidence are required.');
    if (this.executing || this.lease)
      throw new BrowserError('TAB_BUSY', 'Stop the local execution controller before recording a historical resolution.');
    const controllerGeneration = this.connectionGeneration;
    const {inspection, actions} = await this.readHistoricalRecovery(scopeId);
    const record = inspection.records.find(row => row.id === recordId);
    const action = actions.get(recordId);
    if (!action || record?.acknowledgement !== expectedInspection)
      throw new BrowserError('STALE_REVISION', 'Historical evidence changed or is not eligible. Inspect the exact scope again.');
    if (this.connectionGeneration !== controllerGeneration || this.executing || this.lease)
      throw new BrowserError('TAB_BUSY', 'Local execution changed during inspection.');
    await action(evidence.trim());
  }
  private async readHistoricalRecovery(scopeId: string): Promise<{
    inspection: HistoricalRecoveryInspection;
    actions: Map<string, (evidence: string) => Promise<void>>;
  }> {
    const selected = await requireHistoricalRecoveryScope(this.store, scopeId);
    const {scope, prefix} = selected;
    const records: HistoricalRecoveryRecord[] = [];
    const actions = new Map<string, (evidence: string) => Promise<void>>();
    let fenced = false;
    let invalidFence = false;
    try { fenced = await hasHistoricalEpochFence(this.store, prefix, scope.epoch); }
    catch (error) {
      if (!(error instanceof BrowserError) || error.code !== 'STORAGE_CORRUPT') throw error;
      invalidFence = true;
    }
    const localStopped = !this.lease && !this.executing;
    const fenceReason = invalidFence ? 'The historical Epoch fence is malformed. Retain it for scoped export.'
      : !fenced ? 'A newer authenticated lease has not fenced this Epoch. Inspection and export remain available.'
      : !localStopped ? 'Stop the local execution controller before acknowledging a historical Hold.' : undefined;
    let observed: Awaited<ReturnType<VirtualFileSystem['snapshot']>> | undefined;
    let sourceError: string | undefined;
    // Stage and checkpoint inventory do not depend on a native editor probe.
    if (selected.journalKeys.length) {
      try {
        const native = await this.adapter.probe();
        if (!native.identity || await nativeRecoveryDigest(native.identity.generatorId, native.identity.draftId) !== scope.nativeIdentityDigest)
          throw new BrowserError('BINDING_MISMATCH', 'Open the exact historical native Generator and Draft.');
        if (!native.ready || !native.sourceRead)
          throw new BrowserError('SOURCE_READBACK_UNAVAILABLE', 'Native source readback is unavailable.');
        const vfs = await VirtualFileSystem.openBound(this.adapter, this.store,
          {...scope, generatorId: native.identity.generatorId, draftId: native.identity.draftId},
          {readOnly: true, assertCurrent: () => undefined});
        const first = await vfs.snapshot();
        const second = await vfs.snapshot();
        const lastProbe = await this.adapter.probe();
        if (first.revision !== second.revision || first.nativeRevision !== second.nativeRevision ||
            !lastProbe.identity || !equalIdentity(first.identity, second.identity) ||
            !equalIdentity(native.identity, second.identity) || !equalIdentity(lastProbe.identity, second.identity))
          throw new BrowserError('STALE_REVISION', 'The native draft changed during inspection.');
        observed = second;
        if (!lastProbe.ready || native.sourceWriteBlocked?.length || lastProbe.sourceWriteBlocked?.length)
          sourceError = 'NATIVE_EFFECT_UNSETTLED';
      } catch (error) {
        sourceError = error instanceof BrowserError ? error.code : 'SOURCE_READBACK_UNAVAILABLE';
      }
    }
    for (const key of selected.journalKeys) {
      const recordId = key.slice((prefix + ':journal:').length);
      const raw = await this.store.get(key);
      const row = readHistoricalJournal(raw, recordId);
      if (!row) {
        records.push({id:'journal-' + recordId, kind:'QUARANTINED', state:'STORAGE_CORRUPT',
          baseRevision:null, paths:[], acknowledgement:null, reason:'Malformed local journal retained for scoped export.'});
        continue;
      }
      const id = 'journal-' + row.id;
      const acknowledgementReason = !historicalJournalPending(row) ? 'This journal is settled.'
        : row.gatewayOperationId ? 'Resolve the original Gateway-correlated operation with authoritative Gateway recovery.'
        : fenceReason ?? (sourceError ? 'Exact current native readback and an idle editor are required.' : undefined);
      const snapshot = observed;
      const fingerprint = !acknowledgementReason && snapshot ? await digest(JSON.stringify(raw)) : null;
      const token = fingerprint && snapshot ? await digest(JSON.stringify([scope.id, id, fingerprint, snapshot.revision])) : null;
      const paths = await Promise.all(row.paths.slice(0, 64).map(async path => ({
        path,
        expectedDigest: row.plannedPaths?.[path],
        observedDigest: snapshot ? (snapshot.files[path] ? await digest(snapshot.files[path]!) : null) : undefined,
      })));
      records.push({id, kind:'JOURNAL', state:row.state, createdAt:row.createdAt, gatewayOperationId:row.gatewayOperationId,
        baseRevision:row.baseRevision, paths, expectedDigest:row.plannedHash,
        observedDigest:snapshot?.revision.split(':')[1], acknowledgement:token, reason:acknowledgementReason});
      if (token && snapshot) actions.set(id, async evidence => {
        const latest = await this.store.get(key);
        if (latest === undefined || await digest(JSON.stringify(latest)) !== fingerprint)
          throw new BrowserError('STALE_REVISION', 'The selected journal changed during acknowledgement.');
        const settled = {...row, resolvedByOperator:true, inspectedRevision:snapshot.revision,
          resolvedAt:Date.now(), operatorEvidence:evidence};
        let failure: unknown;
        try { await this.store.set(key, settled); } catch (error) { failure = error; }
        const observed = await this.store.get(key);
        if (observed === undefined || await digest(JSON.stringify(observed)) !== await digest(JSON.stringify(settled)))
          throw failure ?? new BrowserError('EFFECT_UNKNOWN', 'The historical journal acknowledgement could not be verified.');
      });
    }
    for (const key of selected.stageKeys) {
      const stageId = key.slice((prefix + ':stage:').length);
      const id = 'stage-' + stageId;
      try {
        const stage = await inspectBoundStage(this.store, prefix, stageId);
        const alreadyResolved = !(await unresolvedHistoricalStages(this.store, prefix, [key])).length;
        const reason = alreadyResolved ? 'This staged pointer was already acknowledged.'
          : fenceReason ?? (!historicalStageVerifiable(stage)
            ? 'The exact authoritative pointer cannot be verified. Preserve and export this stage.' : undefined);
        const token = !reason ? await digest(JSON.stringify([scope.id, id, stage])) : null;
        records.push({id, kind:'STAGE', state:stage.observedState, baseRevision:null, paths:[],
          expectedDigest:stage.stagedSourceHash, observedDigest:stage.observedSourceHash, acknowledgement:token, reason});
        if (token) actions.set(id, async evidence => {
          const latest = await inspectBoundStage(this.store, prefix, stageId);
          if (await digest(JSON.stringify([scope.id, id, latest])) !== token)
            throw new BrowserError('STALE_REVISION', 'The selected staged pointer changed during acknowledgement.');
          await acknowledgeHistoricalStage(this.store, prefix, latest, evidence);
        });
      } catch (error) {
        if (!(error instanceof BrowserError) || !['STORAGE_CORRUPT','INVALID_INPUT'].includes(error.code)) throw error;
        records.push({id, kind:'QUARANTINED', state:'STORAGE_CORRUPT', baseRevision:null,
          paths:[], acknowledgement:null, reason:'Malformed staged pointer retained for scoped export.'});
      }
    }
    return {inspection:{scope, revision:observed?.revision ?? null, sourceError, records},actions};
  }

  /** Read-only local journal status; does not require a live gateway lease. */
  async localRecovery(workspaceId:string):Promise<{revision:string;sourceError?:string;holds:Array<{
    id:string;kind:string;state:string;createdAt:number;paths:string[];baseRevision:string;
  }>}> {
    if(!/^[A-Za-z0-9_-]{1,128}$/.test(workspaceId))throw new Error('Invalid Workspace ID.');
    const w=await this.getRecoveryWorkspace(workspaceId);
    await this.assertRecoveryIdentity(w);
    const vfs = await this.recoveryVfs(w);
    // Read-only native rebase is attempted automatically; this view is only
    // for genuinely recent or unobservable effects.
    await vfs.reconcileRetained().catch(()=>[]);
    const holds = await vfs.unresolved();
    // The exact pending records are inspectable even when a foreign page-realm
    // /src buffer cannot be cloned. Resolution still requires full readback.
    let revision = '';
    let sourceError: string | undefined;
    try { revision = (await vfs.snapshot()).revision; }
    catch(error) { sourceError = error && typeof error==='object' && 'code' in error
      ? String((error as {code:unknown}).code) : 'SOURCE_READBACK_UNAVAILABLE'; }
    return {revision,sourceError,holds:holds.map(j=>({
      id:j.id,kind:j.kind??'SOURCE',state:j.state,createdAt:j.createdAt,
      paths:j.paths.slice(0,30),baseRevision:j.baseRevision,
    }))};
  }
  async resolveLocalHold(workspaceId:string,journalId:string,
    expectedRevision:string,evidence:string):Promise<void> {
    if(!/^[A-Za-z0-9_-]{1,128}$/.test(journalId)||
       !evidence.trim()||evidence.length>512)throw new Error('Exact hold and inspection evidence required.');
    if(this.executing)throw new Error('Wait for the active operation before local reconciliation.');
    const w=await this.getRecoveryWorkspace(workspaceId);
    if (w.contractVersion === 2)
      throw new BrowserError('INVALID_INPUT', 'Choose the exact retained Assignment, Binding and Epoch to resolve this Hold.');
    await this.assertRecoveryIdentity(w);
    const vfs = await this.recoveryVfs(w);
    const snapshot=await vfs.snapshot();
    if(snapshot.revision!==expectedRevision)throw new Error('Native source changed: inspect again before resolution.');
    if(!(await vfs.unresolved()).some(j=>j.id===journalId))
      throw new Error('This local hold was already resolved or no longer exists.');
    // Evidence is a mandatory operator acknowledgement; never stored with
    // private source or repeated to the gateway for this browser-local hold.
    await vfs.acknowledgeReconciliation(journalId,expectedRevision,evidence);
  }
  private async recoveryVfs(workspace: Record<string, unknown>, exactEpoch?: unknown,
      exactBindingGeneration?: unknown, identity?: NativeIdentity): Promise<VirtualFileSystem> {
    const workspaceId = String(workspace.id);
    if (workspace.contractVersion !== 2)
      return new VirtualFileSystem(this.adapter, this.store, workspaceId);
    const tuple = (identity ?? workspace.binding) as (NativeIdentity & {browserInstallationId?: string}) | undefined;
    if (!tuple?.browserInstallationId || typeof workspace.assignmentGeneration !== 'number')
      throw new BrowserError('BINDING_MISMATCH', 'Recovery requires the exact Binding installation.');
    return VirtualFileSystem.openBound(this.adapter, this.store, {
      workspaceId, installationId: tuple.browserInstallationId,
      generatorId: tuple.generatorId, draftId: tuple.draftId,
      assignmentGeneration: workspace.assignmentGeneration,
      bindingGeneration: Number(exactBindingGeneration ?? workspace.bindingGeneration),
      epoch: Number(exactEpoch ?? workspace.epoch),
    }, {readOnly: true, assertCurrent: () => undefined});
  }
  private operationPrefix(workspaceId: string, vfs = this.vfs): string {
    return vfs?.workspaceId === workspaceId && vfs.scope
      ? vfs.scope.epochPrefix + ':operation:'
      : `perch:operation:${workspaceId}:`;
  }
  private async getRecoveryWorkspace(workspaceId:string):Promise<Record<string,unknown>> {
    if(!/^[A-Za-z0-9_-]{1,128}$/.test(workspaceId))throw new Error('Invalid Workspace ID.');
    const w=await this.transport.request('GET','/api/v1/admin/workspaces/'+workspaceId);
    if(!w||typeof w!=='object'||Array.isArray(w))throw new Error('Workspace unavailable.');
    return w as Record<string,unknown>;
  }
  private async assertRecoveryIdentity(workspace:Record<string,unknown>):Promise<void> {
    const w=workspace.binding || (workspace.recoveryBinding as {binding?:unknown}|undefined)?.binding;
    if(!w || !equalIdentity(w as NativeIdentity,await this.adapter.identity()))
      throw new Error('Open the exact assigned Generator and Draft before reconciling local writes.');
  }
  async localArtifacts() {
    return this.artifacts.list();
  }
  private async poll(): Promise<void> {
    const lease=this.lease,push=this.push,abort=this.pollAbort,generation=this.connectionGeneration;
    if(!lease)return;
    const current=()=>!this.stopped&&this.connectionGeneration===generation&&this.lease===lease&&this.push===push&&this.pollAbort===abort&&!abort?.signal.aborted;
    let waitForNotification = false, observedRevision = 0;
    while (current()) {
      if (push) {
        // Reconnect only between HTTP requests. Never abort a poll which may
        // already have durably dispatched an operation.
        await push.connectIfDue();
        if(!current())return;
        if (waitForNotification && push.healthy)
          await push.wait(observedRevision,abort?.signal);
        if(!current())return;
      }
      const beforeFetch = push?.revision ?? 0;
      let reply: { operations?: unknown[]; expiresAt?: number };
      try {
        // The Worker holds an idle poll for up to 25 seconds. A 45-second
        // browser budget allows network/proxy latency without a false offline
        // transition. Abort on explicit Pause or document navigation.
        reply = (await this.leaseRequest(lease,
          "/api/v1/tab/poll", { ...this.ids(lease),
            ...(push?.healthy || push?.immediateFallback ? { waitMs: 0 } : {}) },
          { timeoutMs: 45000, signal: abort?.signal },
        )) as { operations?: unknown[]; expiresAt?: number };
      } catch (error) {
        if(!current())return;
        const code = error instanceof TransportError ? error.code : "POLL_FAILED";
        waitForNotification = false;
        this.lastFailureCode = code;
        this.lastFailureConnectivityRetryable = error instanceof TransportError ? error.connectivityRetryable : undefined;
        this.consecutivePollFailures++;
        // The gateway serializes dispatched Operations. Re-polling the
        // current lease never issues a new Workspace claim or duplicates an
        // operation ACK. Only transient network failures are retried here.
        if (
          !isRetryableGatewayFailure(code, this.lastFailureConnectivityRetryable) ||
          Date.now() + 1500 >= lease.expiresAt
        ) throw error;
        this.updateStatus({
          connection: "degraded", workspace: lease.workspaceId,
          reason: `Temporary connection interruption (${code}); resuming the existing lease.`,
        });
        // A short-lived VPN switch, throttled background tab or Cloudflare
        // timeout must not strand the agent after a fixed three-strike count.
        // Retry *only the read-only poll* and never re-ACK/replay an effect.
        const quotaDelay=error instanceof TransportError && error.connectivityRetryAfterSeconds===300 ? 300000 : 0;
        const backoff=Math.max(quotaDelay,Math.min(10000,250*2**Math.min(this.consecutivePollFailures-1,6)));
        await waitForConnectionRetry(Math.min(backoff,Math.max(0,lease.expiresAt-Date.now()-1000)),abort?.signal);
        continue;
      }
      if(!current())return;
      this.requireLeasePairing(lease);
      if (!reply || !Array.isArray(reply.operations) || reply.operations.length>8)
        throw new Error("Invalid poll response.");
      this.consecutivePollFailures = 0;
      this.lastPollSuccessAt = Date.now();
      this.lastFailureCode = undefined;
      this.lastFailureConnectivityRetryable = undefined;
      if (this.currentStatus.connection === "degraded")
        this.updateStatus({ connection: "connected", workspace: lease.workspaceId });
      if (typeof reply.expiresAt === "number" && Number.isSafeInteger(reply.expiresAt))
        lease.expiresAt = Math.max(lease.expiresAt, reply.expiresAt);
      push?.fetched();
      for (const raw of reply.operations) {
        if(!current())return;
        await this.execute(raw, lease);
      }
      if(!current())return;
      waitForNotification = !reply.operations.length && push?.healthy === true;
      observedRevision = beforeFetch;
      // A healthy notification channel sleeps without periodic work-fetches.
      // The existing heartbeat wakes this loop only when authoritative work
      // is pending, recovering a dropped advisory signal within its cadence.
      if (!reply.operations.length && !waitForNotification)
        await waitForConnectionRetry(500+Math.random()*250,abort?.signal);
    }
  }
  private async execute(raw: unknown, lease: Lease): Promise<void> {
    if (this.operatorWork) await this.operatorWork.catch(() => undefined);
    if (this.stopped || this.lease !== lease) return;
    if (this.executing)
      throw Object.assign(new Error("Concurrent execution denied."), {
        code: "TAB_BUSY",
      });
    if (lease.contractVersion !== 2)
      throw new BrowserError("UPGRADE_REQUIRED", "Retired execution contract is unavailable; use scoped v2.");
    this.executing = true;
    try {
      await this.executeScopedOperation(raw, lease);
    } catch (error) {
      // One failed delivery must not tear down the lease or block its next
      // operation. A malformed envelope has no trusted Operation identity.
      this.operationTrace.record({stage:'FAILURE',sessionGeneration:lease.epoch,
        causeCode:error instanceof BrowserError||error instanceof TransportError?error.code:'UNCLASSIFIED',
        retry:'AFTER_RECONCILIATION'});
    } finally {
      this.clearScopedControl();
      this.executing = false;
    }
  }
  private clearScopedControl(): void {
    const control = this.scopedControl;
    if (!control) return;
    clearTimeout(control.deadlineTimer);
    clearInterval(control.heartbeatTimer);
    if (this.abort === control.abort) this.abort = undefined;
    this.scopedControl = undefined;
  }
  private async executeScopedOperation(raw: unknown, lease: Lease): Promise<void> {
    const parsed = browserEnvelopeV2.safeParse(raw);
    if (!parsed.success) throw new BrowserError('INCOMPATIBLE_VERSION', 'A scoped v2 envelope is required.');
    const envelope = parsed.data, target = parseTarget(envelope.target), vfs = this.vfs;
    if(this.storageLease&&!isCanonicalUuid(envelope.operationId))
      throw new BrowserError('INVALID_INPUT','The original privileged journal requires a canonical Operation ID.');
    const scope=vfs?.scope;
    if (!scope || scope.workspaceId!==lease.workspaceId||scope.epoch!==lease.epoch||
        scope.bindingGeneration!==lease.bindingGeneration||scope.assignmentGeneration!==lease.assignmentGeneration||
        lease.installationId!==undefined&&scope.installationId!==lease.installationId||
        envelope.workspaceId !== lease.workspaceId || target.workspaceId !== lease.workspaceId ||
        envelope.tabInstanceId !== this.tabInstanceId || envelope.connectorId !== lease.connectorId || envelope.epoch !== lease.epoch ||
        envelope.bindingRevision !== lease.bindingRevision || envelope.bindingGeneration !== lease.bindingGeneration ||
        target.bindingGeneration !== lease.bindingGeneration || envelope.assignmentGeneration !== lease.assignmentGeneration ||
        target.assignmentGeneration !== lease.assignmentGeneration || !envelope.permissions.every(p=>lease.permissions.includes(p)) ||
        envelope.previewIntentVersion===1&&lease.previewIntentVersion!==1 || envelope.filePublicationVersion===1&&lease.filePublicationVersion!==1 ||
        envelope.resultPublicationVersion===1&&lease.resultPublicationVersion!==1)
      throw new BrowserError('STALE_EPOCH','Operation does not match this exact scoped lease.');
    const generation = this.connectionGeneration;
    const ownsExecution = () => !this.stopped && this.connectionGeneration === generation && this.lease === lease && this.vfs === vfs;
    const abort = new AbortController();
    const signal = abort.signal;
    const elapsedDeadline = captureElapsedDeadline(envelope.deadlineMs);
    const assertTimeAndLease = () => {
      if (signal.aborted && signal.reason instanceof BrowserError) throw signal.reason;
      if (signal.aborted || !ownsExecution())
        throw new BrowserError('CANCELLED','Operation is cancelled or its lease is no longer active.');
      this.requireLeasePairing(lease);
      const now = Date.now();
      if (now >= lease.expiresAt || elapsedDeadline() || envelope.deadlineMs - now > 3_600_000)
        throw new BrowserError('TIMEOUT','Exact scoped operation deadline expired.');
    };
    const assertCurrent = async () => {
      assertTimeAndLease();
      await vfs.scope!.assertCurrent();
      assertTimeAndLease();
    };
    const operationId = envelope.operationId;
    const started=performance.now();
    let scopeFingerprint:string|undefined;
    void digest(JSON.stringify([envelope.target,lease.epoch,envelope.bindingRevision])).then(value=>{
      scopeFingerprint=value;
    }).catch(()=>undefined);
    const trace=(stage:OperationTraceStage,causeCode?:string,receiptId?:string,segmentSequence?:number)=>
      this.operationTrace.record({stage,operationId,traceId:envelope.traceId,receiptId,
        sessionGeneration:lease.epoch,scopeFingerprint,started,causeCode,segmentSequence,retry:'AFTER_RECONCILIATION'});
    trace('DISPATCH_EXPOSED');
    assertTimeAndLease();
    this.abort = abort;
    this.scopedControl = {lease, operationId, abort,recordSessionLoss:causeCode=>trace('SESSION_LOST',causeCode),
      deadlineTimer: setTimeout(() => abort.abort(new BrowserError('TIMEOUT', 'Exact scoped operation deadline expired.')),
        Math.max(0, envelope.deadlineMs - Date.now())),
      heartbeatTimer: setInterval(() => { if (!signal.aborted) void this.renew(lease, true); }, ACTIVE_OPERATION_HEARTBEAT_MS),
    };
    await assertCurrent();
    assertTimeAndLease();
    const key = this.operationPrefix(envelope.workspaceId,vfs) + operationId;
    const dedicatedJournal=!!(this.store.getOperationJournal&&this.store.setOperationJournal);
    const writeJournal=(row:LocalOperation)=>dedicatedJournal?
      this.store.setOperationJournal!(key,row):this.store.set(key,row);
    const seal=await digest(JSON.stringify(envelope));
    assertTimeAndLease();
    const completionKey=lease.completionReceiptVersion===1?`${vfs.scope.epochPrefix}:operation:${operationId}`:undefined;
    const reply = (phase: string, result?: Record<string,unknown>,completion?:CompletionRegistration) => this.leaseRequest(lease,
      '/api/v1/tab/reply', {...this.ids(lease),operationId,phase,...(result ? {result} : {}),...(completion?{completion}:{})});
    const acceptTerminal = async (row:LocalOperation,result:Record<string,unknown>) => {
      const ack=await reply(String(result.status),result) as {ok?:unknown;terminalAccepted?:unknown;operationId?:unknown;
        phase?:unknown;receiptDigest?:unknown}|undefined;
      trace('TERMINAL_DELIVERED');
      if(ack?.ok!==true||ack.terminalAccepted!==true||ack.operationId!==operationId||ack.phase!==result.status)return;
      const receiptDigest=ack.receiptDigest;
      if(lease.terminalAckVersion===1||receiptDigest!==undefined){
        if(typeof receiptDigest!=='string')return;
        const canonical=versionedOperationDigest.test(receiptDigest);
        if(!await operationDigestMatches(result,canonical?null:receiptDigest,canonical?receiptDigest:undefined))return;
      }
      const verifiedReceiptId=typeof receiptDigest==='string'?receiptDigest:undefined;
      trace('ACK_RECEIVED',undefined,verifiedReceiptId);
      if(!['SUCCEEDED','REJECTED','CANCELLED'].includes(row.status)||row.result!==result)return;
      // A failed acknowledgement-marker write never causes effect replay.
      // Preserve the original terminal evidence if storage is unavailable.
      await writeJournal({...row,gatewayAcceptedAt:Date.now()}).then(()=>trace('ACK_PERSISTED',undefined,verifiedReceiptId),
        error=>trace('FAILURE',error instanceof BrowserError?error.code:'STORAGE_EFFECT_UNKNOWN'));
    };
    const existing = dedicatedJournal?await this.store.getOperationJournal!<LocalOperation>(key):await this.store.get<LocalOperation>(key);
    assertTimeAndLease();
    if (existing) {
      trace('RECOVERY_DECISION');
      if (existing.digest !== seal) throw new BrowserError('NATIVE_CONFLICT','Operation envelope changed on replay.');
      if(completionKey)return; // The privileged background owns retained receipt delivery.
      if (existing.status !== 'RUNNING') {
        // The payload expiry controls retrieval. An unacknowledged terminal
        // still needs its exact delivery evidence, and an acknowledged
        // compacted receipt has no work to repeat.
        if (existing.gatewayAcceptedAt === undefined && existing.result)
          await acceptTerminal(existing,existing.result);
        return;
      }
      await acceptTerminal(existing,{
        operationId,status:'UNKNOWN',effectState:'POSSIBLE',
        error:{code:'EFFECT_UNKNOWN',message:'Scoped operation has retained execution evidence.',
          retryable:false,recovery:'Use the original operationKey to reconcile; no execution was repeated.'},
      });
      return;
    }
    const intent: LocalOperation & {segments: SegmentRequest[]; steps: Record<string,unknown>[]} = {
      operationId, digest:seal, epoch:envelope.epoch, tool:envelope.tool,status:'RUNNING',createdAt:Date.now(),deadlineMs:envelope.deadlineMs,segments:[],steps:[],
    };
    try {
      // Only independently acknowledged ordinary records may be compacted
      // while reserving space for a new intent.
      if(!dedicatedJournal)await this.store.pruneBindingOperations?.(vfs.scope.bindingPrefix,vfs.scope.epoch);
      await assertCurrent();
      assertTimeAndLease();
      await writeJournal(intent);
      trace('INTENT_PERSISTED',undefined,operationId);
      await assertCurrent();
      assertTimeAndLease();
      const intentDigest=completionKey?'v2:'+await digest(canonicalOperationJson(envelope)):undefined;
      assertTimeAndLease();
      const completion=completionKey&&intentDigest?
        await this.storageLease!.reserveCompletion!(completionKey,intentDigest,seal):undefined;
      if(completion)await assertCurrent();
      assertTimeAndLease();
      const ack=await reply('RUNNING',undefined,completion) as {ok?:unknown;operationId?:unknown;phase?:unknown;
        intentDigest?:unknown;cancelRequested?:unknown;deadlineMs?:unknown}|undefined;
      if(ack?.ok!==true||ack.operationId!==undefined&&ack.operationId!==operationId||ack.phase!==undefined&&ack.phase!=='RUNNING')
        throw new BrowserError('PROVIDER_REJECTED','The Gateway did not acknowledge the original operation start.');
      await assertCurrent();
      assertTimeAndLease();
      if(ack.cancelRequested!==undefined||ack.deadlineMs!==undefined){
        if(typeof ack.cancelRequested!=='boolean'||ack.deadlineMs!==envelope.deadlineMs)
          throw new BrowserError('STALE_EPOCH','The Gateway acknowledgement changed the exact operation deadline.');
        if(ack.cancelRequested)throw new BrowserError('CANCELLED','The Gateway cancelled the original operation before execution.');
      }
      if(completion&&completionKey){
        if(ack.operationId!==operationId||ack.phase!=='RUNNING'||ack.intentDigest!==completion.intentDigest)
          throw new BrowserError('PROVIDER_REJECTED','Completion authority for the original intent was not acknowledged.');
        await this.storageLease!.confirmCompletionStart!(completionKey,completion.intentDigest);
        await assertCurrent();
      }
    } catch (error) {
      const cause=error instanceof BrowserError||error instanceof TransportError?error.code:'STORAGE_EFFECT_UNKNOWN';
      trace('FAILURE',cause,operationId);
      const code=cause!=='EFFECT_UNKNOWN'&&cause!=='PARTIAL_EFFECT'&&
        errorCodes.includes(cause as (typeof errorCodes)[number])?cause:'PROVIDER_REJECTED';
      const status=code==='CANCELLED'?'CANCELLED':'REJECTED';
      // A successful exact lookup established the absence of earlier local
      // execution. No tool or segment was invoked on this path.
      const result={operationId,status,effectState:'NONE',
        error:{code,message:code==='STORAGE_QUOTA'?'Local storage could not reserve completion capacity.':
          'Scoped operation stopped before executing any action.',retryable:false,
          recovery:'Inspect the original operation status before proceeding.'}};
      const stopped={...intent,status,result,resultExpiresAt:Date.now()+600_000};
      if(completionKey){
        // A lost RUNNING acknowledgement may have registered the original
        // capability even when no native action has run.
        await this.storageLease!.recordCompletion!(completionKey,stopped).catch(()=>{});
      }
      try {
        await writeJournal(stopped);
      } catch (journalError) {
        trace('FAILURE',journalError instanceof BrowserError?journalError.code:'STORAGE_EFFECT_UNKNOWN',operationId);
        await reply(status,result);
        return;
      }
      trace('TERMINAL_PERSISTED',undefined,operationId);
      await acceptTerminal(stopped,result);
      return;
    }
    let result: Record<string,unknown>;
    let verifiedResultEffect=false;
    const publicationProgress=new Map<number,{known:boolean;uncertain:boolean}>();
    const knownEffect=()=>!!intent.postResponse||intent.batchPublications?.some(receipt=>receipt.committed.length>0)||
      [...publicationProgress.values()].some(progress=>progress.known);
    const uncertainEffect=()=>intent.batchPublications?.some(receipt=>receipt.uncertain.length>0)||
      [...publicationProgress.values()].some(progress=>progress.uncertain);
    const transferCapture=(data:unknown,index=0)=>uploadCaptureImageResult(data,{
      operation:{operationId,workspaceId:lease.workspaceId,epoch:lease.epoch,
        bindingRevision:lease.bindingRevision,tabInstanceId:this.tabInstanceId},
      signal,
      send:body=>{assertTimeAndLease();return this.leaseRequest(lease,'/api/v1/tab/image',body,{signal});},
    },index);
    const context: DevelopmentContext = {
      envelope,vfs,signal,assertCurrent,assertLocalCurrent:assertTimeAndLease,transferCapture,
      // These leases support projecting the preceding effect and the
      // original publication window through the privileged journal proof.
      ...(lease.filePublicationVersion===1?{supportsRestrictedLocalPrestage:true as const}:{}),
      permit: async (kind, inputDigest, details) => {
        await assertCurrent();
        assertTimeAndLease();
        const segment = {sequence:intent.segments.length,kind,digest:inputDigest};
        const action=lease.segmentActionVersion===2?{index:details?.index??0,
          ...(details?.publication?{publication:details.publication}:{}),
          ...(details?.capture&&lease.captureFlightVersion===1?{capture:details.capture}:{}),
          ...(details?.preview&&envelope.previewIntentVersion===1?{preview:details.preview}:{}),
          ...(details?.filePublication&&envelope.filePublicationVersion===1?{filePublication:details.filePublication}:{}),
          ...(details?.resultPublication&&envelope.resultPublicationVersion===1?{resultPublication:details.resultPublication}:{})}:undefined;
        intent.segments.push(segment);
        await writeJournal(intent);
        // A successful original journal append does not authorize a new segment
        // after Pause, expiry, or replacement during that asynchronous write.
        assertTimeAndLease();
        const requestExpired=captureElapsedDeadline(Math.min(lease.expiresAt,envelope.deadlineMs,Date.now()+MAX_SEGMENT_LIFETIME_MS));
        const permit = await this.leaseRequest(lease,'/api/v1/tab/segment', {
          ...this.ids(lease),operationId,segment,...(action?{action}:{}),
        },{signal}) as {operationId?:unknown;sequence?:unknown;digest?:unknown;expiresAt?:number;issuedAt?:unknown;
          kind?:unknown;target?:unknown;workspaceId?:unknown;connectorId?:unknown;grantId?:unknown;bindingRevision?:unknown;epoch?:unknown;
          actionIndex?:unknown;stageSeal?:unknown;planDigest?:unknown;captureFlightVersion?:unknown;prestageCompute?:unknown};
        if (permit.operationId!==operationId || permit.sequence!==segment.sequence || permit.digest!==inputDigest)
          throw new BrowserError('SCOPE_DENIED','The segment receipt does not identify the original request.');
        if(action&&(permit.actionIndex!==action.index||permit.kind!==kind||permit.target!==envelope.target||
          permit.workspaceId!==envelope.workspaceId||permit.connectorId!==envelope.connectorId||permit.grantId!==envelope.grantId||
          permit.bindingRevision!==envelope.bindingRevision||permit.epoch!==envelope.epoch||
          typeof permit.planDigest!=='string'||!versionedOperationDigest.test(permit.planDigest)))
          throw new BrowserError('SCOPE_DENIED','The segment receipt does not identify the admitted action.');
        const window=segmentWindowSchema.safeParse({issuedAt:permit.issuedAt,expiresAt:permit.expiresAt});
        if(!window.success||window.data.expiresAt>Math.min(envelope.deadlineMs,lease.expiresAt))
          throw new BrowserError('SCOPE_DENIED','The original segment window does not match the lease or operation.');
        const captureFlight=kind==='capture'&&lease.captureFlightVersion===1;
        if(captureFlight&&permit.captureFlightVersion!==1)
          throw new BrowserError('SCOPE_DENIED','The original capture flight was not granted.');
        // Anchor the original window before hashing the seal or awaiting a
        // fresh scope proof. Later wall-clock changes cannot add time to it.
        const original=retainSegmentPermit(window.data,assertTimeAndLease,requestExpired,
          {identity:{...segment,operationId,target:envelope.target,workspaceId:envelope.workspaceId,connectorId:envelope.connectorId,
            grantId:envelope.grantId,epoch:envelope.epoch,bindingRevision:envelope.bindingRevision,
            ...(action&&typeof permit.planDigest==='string'?{actionIndex:action.index,planDigest:permit.planDigest}:{})},
            onConsume:()=>trace('SEGMENT_INVOKED',undefined,undefined,segment.sequence),
            ...(captureFlight?{captureSequence:segment.sequence}:{}),
            ...(kind==='source-publication'&&lease.rootPublicationFenceVersion===1&&envelope.permissions.includes('READ_SOURCE')
              ?{rootPublication:Object.freeze({operationId,segment:Object.freeze({...segment,kind:'source-publication' as const}),
                window:Object.freeze(window.data)})}:{}),
            ...(action&&kind==='read-view'&&permit.prestageCompute===true?{prestageCompute:true as const}:{})});
        original.assertCurrent(kind);
        if(action?.publication||action?.filePublication||action?.resultPublication){
          if(typeof permit.planDigest!=='string'||!versionedOperationDigest.test(permit.planDigest)||
             permit.stageSeal!==`v2:${await digest(canonicalOperationJson(stagedPublicationPayload({planDigest:permit.planDigest,
               operationId,target:envelope.target},segment,action)))}`)
            throw new BrowserError('SCOPE_DENIED','The segment receipt does not seal the staged publication.');
          original.assertCurrent(kind);
        }
        trace('SEGMENT_ISSUED',undefined,undefined,segment.sequence);
        await assertCurrent();
        original.assertCurrent(kind);
        return original;
      },
      recordStep: async step => {
        intent.steps[step.index]=step;
        await writeJournal(intent);
        trace('EFFECT_PROGRESS');
      },
      observePublication: progress=>{
        const segment=intent.segments.at(-1);
        if(!segment||(segment.kind!=='source-publication'&&segment.kind!=='save'))return;
        const before=publicationProgress.get(segment.sequence);
        const known=before?.known===true||verifiedPublication(progress);
        const uncertain=unsettledPublication(progress);
        publicationProgress.set(segment.sequence,{known,uncertain});
      },
      recordPostResponse:async status=>{
        const segment=intent.segments.at(-1);
        if(envelope.tool!=='fetch_url'||segment?.kind!=='public-post'||!Number.isInteger(status)||status<200||status>299)
          throw new BrowserError('SCOPE_DENIED','The response does not identify the original public POST.');
        if(intent.postResponse){
          if(intent.postResponse.sequence!==segment.sequence||intent.postResponse.status!==status)
            throw new BrowserError('CONFLICT','A different POST response is already retained.');
          return;
        }
        intent.postResponse=Object.freeze({sequence:segment.sequence,status});
        await writeJournal(intent);
        trace('EFFECT_PROGRESS');
      },
      recordBatchPublication:async receipt=>{
        const segment=intent.segments.at(-1),previous=intent.batchPublications?.at(-1);
        if(envelope.tool!=='batch'||segment?.kind!=='source-publication'||previous&&segment.sequence<=previous.sequence)
          throw new BrowserError('SCOPE_DENIED','The batch receipt does not identify a new source publication.');
        intent.batchPublications=[...intent.batchPublications??[],{sequence:segment.sequence,...receipt}];
        await writeJournal(intent);
        trace('EFFECT_PROGRESS');
      },
      additional: async () => {
        throw new BrowserError('UNSUPPORTED_INTERFACE','The required v2 preview or native interface is unavailable.');
      },
    };
    try {
      assertTimeAndLease();
      trace('EXECUTION_STARTED');
      let data = await (this.tools?.callDevelopment ? this.tools.callDevelopment(context) : executeDevelopment(context));
      if(ownsExecution()&&this.matchesLeasePairing(lease)&&
          (envelope.tool==='workspace_status_verified'||envelope.tool==='generator_info'&&envelope.args.verifySource===true)){
        this.sourceReadback={state:'verified',observedAt:Date.now()};
        this.sourceReadbackElapsed=performance.now();
      }
      if (envelope.tool === 'capture_page_image') {
        // The v2 terminal cannot hold raw image base64. Transfer exactly one
        // bounded screenshot through the original durable 192KiB gateway
        // image channel before persisting the terminal result.
        data = await transferCapture(data);
      }
      const reported = data as {status?:string; effectState?:string};
      const failure=reported?.status==='PARTIAL'||reported?.status==='UNKNOWN'||reported?.status==='REJECTED'||reported?.status==='CANCELLED'
        ?reported.status:undefined;
      const verified=knownEffect();
      const status = failure ? verified?'PARTIAL':uncertainEffect()?'UNKNOWN':failure : 'SUCCEEDED';
      const noEffect=!verified&&(envelope.transferRecoveryOnly&&reported?.effectState==='NONE'||
        successfulDevelopmentEffect(envelope.tool,envelope.args,data)==='NONE');
      const effectState = status==='PARTIAL'?'PARTIAL':status==='UNKNOWN'?'POSSIBLE':
        status==='REJECTED'||status==='CANCELLED'||noEffect?'NONE':'VERIFIED';
      verifiedResultEffect=effectState==='VERIFIED'||effectState==='PARTIAL';
      const formatted=JSON.stringify(data);
      result = {operationId,status,effectState,...(formatted===undefined?{}:{data:
        utf8.encode(formatted).length<=240_000?JSON.parse(formatted):{resultAvailability:'TOO_LARGE'}})};
      if (status!=='SUCCEEDED') result.error = {code:status==='PARTIAL'?'PARTIAL_EFFECT':status==='UNKNOWN'?'EFFECT_UNKNOWN':status==='CANCELLED'?'CANCELLED':'PROVIDER_REJECTED',
        message:'Inspect exact operation or step evidence.',retryable:false,recovery:'Reconcile recorded effects before another mutation.'};
    } catch (error) {
      const fault = error instanceof BrowserError||error instanceof TransportError||error instanceof ExecutionError||error instanceof ToolError
        ?error:undefined;
      trace('FAILURE',fault?.code??'UNCLASSIFIED');
      // Internal storage acknowledgement uncertainty is an unknown effect,
      // not a provider rejection or proof of no mutation.
      const effect=fault instanceof ExecutionError?fault.effectState:undefined;
      const partial=knownEffect()||verifiedResultEffect||effect==='PARTIAL'||fault instanceof BrowserError&&fault.code==='PARTIAL_EFFECT';
      const code = partial?'PARTIAL_EFFECT':fault?.code==='STORAGE_EFFECT_UNKNOWN'?'EFFECT_UNKNOWN':
        errorCodes.includes(fault?.code as (typeof errorCodes)[number]) ? fault!.code : 'PROVIDER_REJECTED';
      const unknown = effect==='UNKNOWN'||code==='EFFECT_UNKNOWN'||uncertainEffect();
      const status = partial?'PARTIAL':unknown?'UNKNOWN':code==='CANCELLED'?'CANCELLED':'REJECTED';
      const detail = envelope.tool==='capture_page_image' && code==='UNSUPPORTED_INTERFACE' && error instanceof BrowserError
        ? error.message : 'Scoped operation stopped at '+code+'.';
      const cause=diagnosticReasonCode(fault instanceof BrowserError?fault.causeCode:undefined);
      result = {operationId,status,effectState:status==='PARTIAL'?'PARTIAL':unknown?'POSSIBLE':'NONE',
        ...(intent.postResponse||cause?{data:{...(intent.postResponse?{postResponse:{status:intent.postResponse.status}}:{}),
          ...(cause?{causeCode:cause}:{})}}:{}),
        error:{code,message:detail,retryable:false,
          recovery:'Inspect operation status and reconcile before retrying an effect.'}};
    }
    intent.status=String(result.status);
    intent.result=result;
    intent.resultExpiresAt=Date.now()+600_000;
    if(result.data!==undefined&&utf8.encode(JSON.stringify(intent)).length>terminalJournalBodyLimit){
      result={...result,data:{resultAvailability:'TOO_LARGE'}};
      intent.result=result;
    }
    if(completionKey){
      await this.storageLease!.recordCompletion!(completionKey,intent);
      trace('TERMINAL_PERSISTED',undefined,operationId);
      this.scheduleCapabilityRefresh(lease);
      return;
    }
    await writeJournal(intent);
    trace('TERMINAL_PERSISTED',undefined,operationId);
    await acceptTerminal(intent,result);
    this.scheduleCapabilityRefresh(lease);
  }
  private async syncResolvedLocal(
    vfs: VirtualFileSystem,
    workspaceId: string,
    current:()=>boolean,
  ): Promise<void> {
    if(!current())return;
    const held = (await vfs.unresolved()).filter(j=>!!j.gatewayOperationId);
    if (!current()||!held.length) return; // Browser-local UUIDs are not Gateway Operation IDs.
    const elapsed=captureElapsedDeadline(Date.now()+15_000);
    let failure:unknown;
    for(const journal of held.slice(0,128)){
      if(!current())return;
      if(elapsed())throw new BrowserError('TIMEOUT','The exact Gateway resolution lookup reached its time limit.');
      const operationId=journal.gatewayOperationId!;
      if(!/^[A-Za-z0-9_-]{1,128}$/.test(operationId))continue;
      try{
        const reply=await this.transport.request('GET',
          '/api/v1/admin/workspaces/'+workspaceId+'/resolutions/'+operationId,undefined,{timeoutMs:2000}) as
          {workspaceId?:unknown;operationId?:unknown;workspaceApplied?:unknown;resolution?:{
            resolvedByOperator?:unknown;observedRevision?:unknown;observedDigest?:unknown;evidence?:unknown;
          }}|undefined;
        if(!current())return;
        const decision=reply?.resolution;
        if(reply?.workspaceId!==workspaceId||reply.operationId!==operationId||reply.workspaceApplied!==true||
          decision?.resolvedByOperator!==true||typeof decision.evidence!=='string')continue;
        const snapshot = await vfs.snapshot();
        if(!current())return;
        if(decision.observedRevision!==snapshot.revision||decision.observedDigest!==snapshot.revision.split(':')[1])
          throw new BrowserError('STALE_REVISION','The remote acknowledgement does not match the current native draft.');
        await vfs.acknowledgeReconciliation(journal.id,snapshot.revision,decision.evidence,journal,current);
      }catch(error){
        if(!(error instanceof TransportError)||error.status!==404)failure??=error;
      }
    }
    if(failure)throw failure;
  }
}
