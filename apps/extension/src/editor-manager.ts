import {diagnosticReasonCode,redactOperationTrace} from '../../../packages/contracts/src/operation-diagnostics.js';
declare const __PERCH_RELEASE_COMMIT__:string;
import { mountOperatorConsole } from "./operator-console.js";
/** The visible Connector view watches briefly for user-initiated consent,
 * never polls an idle Gateway indefinitely or retries a failed quota forever. */
export function approvalPollingDelay(pending: number, elapsedMs: number,
  failedAttempts: number, quotaDelayMs = 0): number | null {
  if (failedAttempts >= 5 || (failedAttempts === 0 && pending === 0 && elapsedMs >= 30_000))
    return null;
  return Math.max(quotaDelayMs, failedAttempts
    ? Math.min(60_000, 4000 * 2 ** Math.min(failedAttempts, 4)) : 4000);
}
import type { HistoricalRecoveryInspection, HistoricalRecoveryScope } from "./historical-recovery.js";
export interface ManagerIdentity {
  generatorId: string;
  slug: string;
  publicId?: string;
  draftId: string;
  browserInstallationId?: string;
}
export interface ManagerConfiguration {
  origin: string;
  paired: boolean;
  browserInstallationId?: string;
  pairingInstanceId?: string;
}
export interface WorkspaceTransitionReceipt {
  workspaceId: string;
  action: string;
  key: string;
}
interface RestoreIntent {
  mode: "exact-binding" | "source-only";
  expectedRevision: string;
  archiveSha256: string;
}
interface LocalCheckpointSummary {
  id: string;
  label?: string;
  revision: string;
  createdAt: number;
  pinned: boolean;
}
interface PrivateFileSummary {
  id: string;
  path: string;
  bytes: number;
  sha256: string;
  state: string;
}
export interface ManagerClient {
  /** Adds management credential, JSON type and a fresh Idempotency-Key for writes. Never redirects credentials. */
  request(method: string, path: string, body?: unknown,
    options?: {signal?: AbortSignal; idempotencyKey?: string}): Promise<unknown>;
  bindingProof?(workspace: Record<string,unknown>, binding: ManagerIdentity): Promise<unknown>;
  transitionReceipts?: {
    list(): Promise<WorkspaceTransitionReceipt[]>;
    retain(receipt: WorkspaceTransitionReceipt): Promise<void>;
    retire(key: string): Promise<void>;
  };
  health(origin?: string): Promise<unknown>;
  /** Read-only, bounded redacted local request outcomes; never returns credentials. */
  diagnostics?(): unknown;
  probe?(): Promise<unknown>;
  fetchHosts?(): Promise<string[]>;
  setFetchHosts?(hosts: string[]): Promise<void>;
  disconnect?(): Promise<void>;
  importSettings?(settings: {
    schemaVersion: 1;
    gatewayOrigin: string;
  }): Promise<void>;
  reconcileOperation?(
    operation: Record<string, unknown> & {
      operatorEvidence: string;
    },
  ): Promise<void>;
  localRecovery?(workspaceId:string):Promise<{
    revision:string;sourceError?:string;
    holds:Array<{id:string;kind:string;state:string;createdAt:number;paths:string[];baseRevision:string}>;
  }>;
  localRecoveryScopes?(): Promise<HistoricalRecoveryScope[]>;
  inspectLocalRecovery?(scopeId:string): Promise<HistoricalRecoveryInspection>;
  exportLocalRecovery?(scopeId:string): Promise<string>;
  resolveRetainedLocalHold?(scopeId:string,recordId:string,expectedInspection:string,evidence:string):Promise<void>;
  listCheckpoints?(scopeId: string): Promise<LocalCheckpointSummary[]>;
  exportCheckpoint?(scopeId: string, checkpointId: string): Promise<string>;
  setCheckpointPinned?(scopeId: string, checkpointId: string, pinned: boolean): Promise<void>;
  stagePrivateFile?(path: string, bytes: Uint8Array): Promise<{id:string;sha256:string;bytes:number}>;
  listPrivateFiles?(): Promise<PrivateFileSummary[]>;
  previewPrivateFileImport?(id: string): Promise<{expectedLocalRevision: string; path: string; bytes: number; sha256: string}>;
  importPrivateFile?(id: string, expectedLocalRevision: string): Promise<{localRevision: string}>;
  reconcilePrivateFileImport?(id: string): Promise<{localRevision: string}>;
  previewSourceRestore?(archive: unknown, mode: RestoreIntent["mode"]): Promise<RestoreIntent & {fileCount:number}>;
  resolveLocalHold?(workspaceId:string,journalId:string,expectedRevision:string,evidence:string):Promise<void>;
  localArtifacts?(): Promise<
    {
      id: string;
      name: string;
      workspaceId: string;
      bytes: number;
      createdAt: number;
    }[]
  >;
  downloadArtifact?(id: string): Promise<void>;
  /** Must use an isolated native browser credential prompt, never document inputs. */
  promptSecret?(purpose: "bootstrap" | "recovery"): Promise<string | null>;
  pair(origin: string, secret: string): Promise<void>;
  recover?(origin: string, secret: string): Promise<void>;
  configuration(): ManagerConfiguration;
  /** The privileged XPI broker verifies the current approved pairing. */
  localPairingStatus?():Promise<boolean>;
  openPairingSetup?():Promise<void>;
  currentIdentity(): Promise<ManagerIdentity>;
  attach?(workspace: Record<string, unknown>): Promise<void>;
  pauseLocal?(): Promise<void> | void;
  copy(text: string): Promise<void>;
  drafts?: {
    get(key: string): Promise<string | undefined>;
    set(key: string, value: string): Promise<void>;
    delete(key: string): Promise<void>;
  };
  download(name: string, data: string | Uint8Array, mime: string): void;
  /** Source backup belongs to the browser VFS; never mixed with Library/settings export. */
  sourceBackup?(): Promise<unknown>;
  exportNativeManifestEvidence?():Promise<unknown>;
  /** Separate unpublished Resource drafts from every retained document; controller excludes credentials. */
  localDrafts?(): Promise<unknown>;
  restoreSourceBackup?(backup: unknown, intent?: RestoreIntent): Promise<void>;
  importPreview?(bytes: Uint8Array): Promise<unknown>;
  /** Supplied only when binary request handling is needed; normal JSON responses use request(). */
  exportResources?(): Promise<Uint8Array>;
}
export interface ManagerOptions {
  document?: Document;
  root?: HTMLElement;
  version: string;
  client: ManagerClient;
  onError?(error: unknown): void;
  /** Fixture-only: opens the ShadowRoot and accepts synthetic DOM events. Never set by the production entry point. */
  synthetic?: true;
}
export interface ManagerStatus {
  connection: "unpaired" | "connecting" | "connected" | "degraded" | "paused" | "offline" | "blocked";
  workspace?: string;
  agent?: string;
  dirty?: boolean;
  revision?: string;
  reason?: string;
}
export interface ManagerHandle {
  open(tab?: Tab): Promise<void>;
  close(): void;
  destroy(): void;
  refresh(): Promise<void>;
  setStatus(status: ManagerStatus): void;
}
type Tab = "Workspaces" | "Agents" | "Activity" | "Recovery" | "Settings";
type Row = Record<string, unknown>;
const ADMIN = "/api/v1/admin";
const isRecord = (v: unknown): v is Row =>
  !!v && typeof v === "object" && !Array.isArray(v);
const record = (v: unknown): Row => (isRecord(v) ? v : {});
const str = (v: unknown, fallback = ""): string =>
  typeof v === "string" ? v : typeof v === "number" ? String(v) : fallback;
const num = (v: unknown): number =>
  typeof v === "number" && Number.isFinite(v) ? v : 0;
function json(value: unknown): string {
  return JSON.stringify(value, null, 2);
}
export function exportSafeSettings(
  configuration: ManagerConfiguration,
  version: string,
): string {
  return json({
    schemaVersion: 1,
    version,
    gatewayOrigin: configuration.origin,
    requiresPairing: true,
    requiresRebind: true,
  });
}
/**
 * A diagnostic report is independent of MCP Activity; OAuth events are not
 * operations. Always produce a useful file even when the gateway is offline.
 * Only allowlisted scalar projections are ever exported.
 */
export async function buildDiagnosticReport(
  client: ManagerClient,
  version: string,
  current?: ManagerStatus,
  localOnly = false,
): Promise<Record<string, unknown>> {
  const config = client.configuration();
  const get = async (task: () => Promise<unknown>) => {
    try { return { ok: true, value: await task() }; }
    catch (error) {
      const r = record(error);
      return {
        ok: false,
        code: /^[A-Z][A-Z0-9_]{0,47}$/.test(str(r.code)) ? r.code : "REQUEST_FAILED",
        status: num(r.status),
        traceId: /^[0-9a-f-]{36}$/.test(str(r.traceId)) ? r.traceId : undefined,
      };
    }
  };
  const omitted = {ok:false,code:"LOCAL_ONLY",status:0,traceId:undefined};
  const selected=current?.workspace;
  const [health, stateResult, remote, remoteOperations] = localOnly ? [omitted,omitted,omitted,omitted] : await Promise.all([
    get(() => client.health()),
    get(() => client.request("GET", `${ADMIN}/state`)),
    get(() => client.request("GET", `${ADMIN}/diagnostics`)),
    selected&&/^[A-Za-z0-9_-]{1,128}$/.test(selected)
      ?get(()=>client.request('GET',`${ADMIN}/workspaces/${selected}/operation-diagnostics`)):omitted,
  ]);
  const safeHealth = record("value" in health ? health.value : undefined),
    safeState = record("value" in stateResult ? stateResult.value : undefined);
  const rawEvents = record("value" in remote ? remote.value : undefined).events;
  const approvedRoutes = new Set(["authorize", "authorize_complete", "token", "register","mcp_initialize","mcp_initialized","mcp_discover","mcp_tools_list","mcp_get","mcp_unknown"]);
  const approvedOrigins = new Set(["missing", "null", "same", "perchance", "chatgpt", "other"]);
  const events = Array.isArray(rawEvents) ? rawEvents.slice(-100).filter(isRecord)
    .map((event) => ({
      at: num(event.at),
      route: approvedRoutes.has(str(event.route)) ? event.route : "other",
      method: ["GET", "POST"].includes(str(event.method)) ? event.method : "other",
      originClass: approvedOrigins.has(str(event.originClass)) ? event.originClass : "other",
      status: num(event.status),
      code: /^[A-Z_][A-Z0-9_]{0,47}$/.test(str(event.code)) ? event.code : "UNKNOWN",
      traceId: /^[0-9a-f-]{36}$/.test(str(event.traceId)) ? event.traceId : undefined,
    })) : [];
  // The gateway's 302 audit means it issued a callback, not that the AI
  // client received or exchanged it. Events are intentionally uncorrelated
  // across requests to avoid recording OAuth handles or authorization codes.
  const lastRedirect = [...events].reverse().find((event) =>
    event.route === "authorize_complete" &&
    ["CALLBACK_REDIRECT_ISSUED", "COMPLETE"].includes(String(event.code)));
  const tokenAfterRedirect = !!lastRedirect && events.some((event) =>
    event.route === "token" && event.at >= lastRedirect.at &&
    (event.code === "TOKEN_EXCHANGE_SUCCEEDED" || (event.status >= 200 && event.status < 300)));
  const fallbackOffered = !!lastRedirect && events.some((event) =>
    event.route === "authorize_complete" && event.at >= lastRedirect.at &&
    event.code === "CALLBACK_RECOVERY_AVAILABLE");
  const local = record(client.diagnostics?.());
  const browser = record(local.browser);
  const localApproval=client.localPairingStatus&&config.paired
    ?await get(()=>client.localPairingStatus!()):undefined;
  const localEvents = Array.isArray(local.events) ? local.events.slice(-100).filter(isRecord)
    .map((event) => ({
      at: num(event.at),
      method: ["GET", "POST", "PATCH", "PUT", "DELETE"].includes(str(event.method)) ? event.method : "other",
      route: /^\/(?:api\/v1\/(?:admin|tab)\/|health$)/.test(str(event.route))
        ? str(event.route).split("?")[0]!.slice(0, 120)
            .replace(/\/(workspaces|agents|approvals|grants|resources)\/[^/]+/g, "/$1/:id")
            .replace(/[0-9a-f]{8}-[0-9a-f-]{27,}/gi, ":id")
        : "redacted",
      status: num(event.status),
      elapsedMs: num(event.elapsedMs),
      code: /^[A-Z_][A-Z0-9_]{0,47}$/.test(str(event.code)) ? event.code : "UNKNOWN",
      traceId: /^[0-9a-f-]{36}$/.test(str(event.traceId)) ? event.traceId : undefined,
    })) : [];
  return {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    purpose: "OAuth, connection and management diagnostics. No source, tokens or credentials.",
    extensionVersion: version,
    sourceCommit:typeof __PERCH_RELEASE_COMMIT__==="string"&&/^[a-f0-9]{40}$/.test(__PERCH_RELEASE_COMMIT__)?__PERCH_RELEASE_COMMIT__:null,
    gatewayOrigin: config.origin,
    paired: config.paired,
    localPairingApproval:localApproval?{ok:localApproval.ok,
      approved:"value" in localApproval&&localApproval.value===true,
      ...(!localApproval.ok?{code:localApproval.code}:{})}:null,
    manager: {
      connection: current?.connection ?? "unknown",
      workspaceSelected: !!current?.workspace,
      // Exact errors are projected to stable codes, not raw native/provider text.
      reasonCode: (()=>{
        const structured=diagnosticReasonCode(browser.reasonCode);
        if(structured)return structured;
        const match=/\(([A-Z][A-Z0-9_]{2,47})\)/.exec(current?.reason??'');
        return diagnosticReasonCode(match?.[1]);
      })(),
    },
    health: {
      ok: health.ok,
      ...(!health.ok ? { error: health } : {
        version: str(safeHealth.version, "unknown"),
        schemaVersion: num(safeHealth.schemaVersion),
        configured: safeHealth.configured === true,
        paired: safeHealth.paired === true,
        providerWritesEnabled: safeHealth.providerWritesEnabled === true,
        sourceCommit:/^[a-f0-9]{40}$/.test(str(safeHealth.sourceCommit))?safeHealth.sourceCommit:null,
        sourceCommitOrigin:["EMBEDDED","DEPLOYMENT_VARIABLE"].includes(str(safeHealth.sourceCommitOrigin))?safeHealth.sourceCommitOrigin:"UNKNOWN",
        deploymentVersionId:/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(str(safeHealth.deploymentVersionId))?safeHealth.deploymentVersionId:null,
        xpiStorageDiagnosticsVersion:Number.isSafeInteger(safeHealth.xpiStorageDiagnosticsVersion)?safeHealth.xpiStorageDiagnosticsVersion:null,
      }),
    },
    registry: {
      ok: stateResult.ok,
      ...(!stateResult.ok ? { error: stateResult } : {
        version: str(safeState.version, "unknown"),
        revision: num(safeState.revision),
        policyRevision: num(safeState.policyRevision),
        paused: safeState.paused === true,
        workspaces: num(safeState.workspaces),
        agents: num(safeState.agents),
        assignmentContractVersion: num(safeState.assignmentContractVersion),
        rollout: (() => {
          const r=record(safeState.rollout);
          return {
            developmentContractV2Enabled:r.developmentContractV2Enabled===true,
            developmentContractV2ExecutionEnabled:r.developmentContractV2ExecutionEnabled===true,
            canonicalStorageMode:['legacy','prepare','native'].includes(str(r.canonicalStorageMode))
              ?r.canonicalStorageMode:'unknown',
            pushNotificationsEnabled:r.pushNotificationsEnabled===true,
            binaryPayloadsEnabled:r.binaryPayloadsEnabled===true,
            admissionBudgetEnabled:r.admissionBudgetEnabled===true,
            oauthGrantPersistence:r.oauthGrantPersistence==='UNTIL_REVOKED'?'UNTIL_REVOKED':'UNKNOWN',
            oauthAccessTokenTtlSeconds:Number.isSafeInteger(r.oauthAccessTokenTtlSeconds)?r.oauthAccessTokenTtlSeconds:null,
            oauthAccessTokenQualification:['DEFAULT_BROWSER_TIMER_SAFE','EXPLICIT_TIMER_SAFE','EXPERIMENTAL_EXTERNAL_CLIENT_REQUIRED'].includes(str(r.oauthAccessTokenQualification))?
              r.oauthAccessTokenQualification:'UNKNOWN',
          };
        })(),
      }),
    },
    oauthAudit: { ok: remote.ok, ...(!remote.ok ? { error: remote } : {}), events },
    oauthHandoff: {
      lastRedirectIssuedAt: lastRedirect?.at ?? null,
      tokenExchangeObservedAfterLastRedirect: tokenAfterRedirect,
      manualCallbackRecoveryOffered: fallbackOffered,
      duplicateCallbackSuppressed:events.filter(event=>event.code==='CALLBACK_ALREADY_SUBMITTED').length,
      evidenceLimit: "Server events do not identify the client or confirm navigation. Absence of a token exchange is not proof of a blocked client.",
    },
    transport: {
      events: localEvents,
      preservedFailures: Array.isArray(local.preservedFailures)
        ? local.preservedFailures.slice(-256).filter(isRecord).map(event => ({
            at: num(event.at),
            method: ['GET','POST','PUT','PATCH','DELETE','STATE'].includes(str(event.method)) ? event.method : 'other',
            route: /^\/(?:api\/v1\/(?:admin|tab)\/|health|local\/)/.test(str(event.route))
              ? str(event.route).slice(0,120)
                  .replace(/\/(workspaces|agents|approvals|grants|resources)\/[^/]+/g, '/$1/:id')
                  .replace(/[0-9a-f]{8}-[0-9a-f-]{27,}/gi, ':id') : 'redacted',
            code: /^[A-Z0-9_:]{1,100}$/.test(str(event.code)) ? event.code : 'UNKNOWN',
            status: num(event.status),
            elapsedMs: num(event.elapsedMs),
            traceId: /^[0-9a-f-]{36}$/.test(str(event.traceId)) ? event.traceId : undefined,
          })) : [],
    },
    storage: {failures:Array.isArray(record(local.storage).failures)?(record(local.storage).failures as unknown[]).slice(-32).filter(isRecord).map(row=>({
      at:num(row.at),operation:["get","set","delete","list","bind"].includes(str(row.operation))?row.operation:"other",
      category:["LIST","STOP_MARKER","TRANSITION_RECEIPT","BINDING_DATA","PAIRING","INSTALLATION_ID","LEASE_SCOPE","OTHER"].includes(str(row.category))?row.category:"OTHER",
      code:/^[A-Z][A-Z0-9_]{1,47}$/.test(str(row.code))?row.code:"UNKNOWN",
      ...(typeof row.status==="number"&&Number.isInteger(row.status)&&row.status>=0&&row.status<=599?{status:row.status}:{}),
      ...(typeof row.elapsedMs==="number"&&Number.isFinite(row.elapsedMs)&&row.elapsedMs>=0?{elapsedMs:Math.min(60000,row.elapsedMs)}:{}),
      ...(/^[a-f0-9-]{36}$/.test(str(row.traceId))?{traceId:row.traceId}:{}),
    })):[]},
    native: (()=>{
      const n=record(local.native);
      const status=['NOT_PROBED','CHECKING','INTERFACE_MISSING','NATIVE_DRAFT_TIMEOUT','BINDING_MISMATCH','UNSUPPORTED_INTERFACE','NATIVE_IDENTITY_ERROR','READY'];
      return {identityStatus:status.includes(str(n.identityStatus))?n.identityStatus:'UNKNOWN',
        identityAt:num(n.identityAt),probeAt:num(n.probeAt),
        ...Object.fromEntries(['draftRequestPending','probeReady','sourceRead','sourceWrite','modeEdit','editorReady','draftSettled','generatorPresent','draftMethodPresent','htmlEditorPresent','pjsEditorPresent'].map(key=>[key,typeof n[key]==='boolean'?n[key]:null]))};
    })(),
    preview: {
      events: (() => {
        const events = record(local.preview).previewEvents;
        return Array.isArray(events) ? events.slice(-50).filter(isRecord).map((event) => ({
          at: num(event.at),
          tool: ['page_eval', 'page_refresh', 'preview_diagnostics', 'set_viewport_size', 'capture_page_image']
            .includes(str(event.tool)) ? event.tool : 'other',
          durationMs: num(event.durationMs),
          outcome: event.outcome === 'ok' ? 'ok' : 'error',
          code: /^[A-Z][A-Z0-9_]{0,47}$/.test(str(event.code)) ? event.code : 'UNKNOWN',
        })) : [];
      })(),
      scope: 'Local preview operation outcomes only. Never contains generator JavaScript, console text or OAuth credentials.',
    },
    browser: (() => {
      const b = record(local.browser);
      const connection = str(b.connection);
      return {
        connection: ["unpaired", "connecting", "connected", "degraded", "paused", "offline", "blocked"].includes(connection) ? connection : "unknown",
        leasePresent: b.leasePresent === true,
        leaseRemainingMs: num(b.leaseRemainingMs),
        stopped: b.stopped === true,
        consecutivePollFailures: num(b.consecutivePollFailures),
        lastPollSuccessAt: typeof b.lastPollSuccessAt === "number" ? b.lastPollSuccessAt : null,
        reasonCode: diagnosticReasonCode(b.reasonCode),
        attachFailureCode: /^[A-Z][A-Z0-9_]{0,47}$/.test(str(b.attachFailureCode)) ? b.attachFailureCode : null,
        failureStage: /^[A-Z][A-Z0-9_]{0,47}$/.test(str(b.failureStage)) ? b.failureStage : null,
        manualAttachPhase:/^[A-Z][A-Z0-9_]{0,47}$/.test(str(b.manualAttachPhase))?b.manualAttachPhase:null,
        manualAttachCode:/^[A-Z][A-Z0-9_]{0,47}$/.test(str(b.manualAttachCode))?b.manualAttachCode:null,
        bootstrapPhase: /^[A-Z][A-Z0-9_]{0,47}$/.test(str(b.bootstrapPhase)) ? b.bootstrapPhase : null,
        bootstrapCode: /^[A-Z][A-Z0-9_]{0,47}$/.test(str(b.bootstrapCode)) ? b.bootstrapCode : null,
        bootstrapWorkspaceSelected: typeof b.bootstrapWorkspace==='string',
        reconnectPending: b.reconnectPending===true,
        reconnectAttempt: Math.max(0,Math.min(1000,num(b.reconnectAttempt))),
      };
    })(),
    operationTrace:{
      local:redactOperationTrace(browser.operationTrace),
      gateway:redactOperationTrace('value' in remoteOperations?remoteOperations.value:undefined),
    },
    note: "OAuth events do not appear in MCP operation Activity; inspect oauthAudit and transport.",
  };
}
/** The sole in-editor operator console. */
export function mountManager(options: ManagerOptions): ManagerHandle {
  return mountOperatorConsole(options);
}
