import { APP_VERSION } from "../../../packages/contracts/src/index.js";
import { NativeAdapter } from "./adapter.js";
import { LiveLifecycleReadback, NativeLifecycle } from "./lifecycle.js";
import { reconnectCandidate, clearManualStopMarker } from "./autoconnect.js";
import { isRetryableGatewayFailure, waitForConnectionRetry } from "./connection-failures.js";
import { BrowserError, digest, type KeyValueStore } from "./native-types.js";
import type { ComputeWorkerLike } from "./compute.js";
import type { PreviewCapturePort } from "./development-preview.js";
import { TransportError, gatewayOrigin,type GatewaySessionTransport } from "./transport.js";
import { BrowserController, type BrowserStorageLease } from "./controller.js";
import { DocumentDraftStore } from "./resource-drafts.js";
import { RuntimeTools } from "./runtime-tools.js";
import type { TransitionControl,WorkspaceStopAction } from './state-broker.js';
import {
  mountManager,
  type ManagerClient,
  type ManagerHandle,
  type WorkspaceTransitionReceipt,
} from "./editor-manager.js";


/** Only isolated browser-platform entrypoints may supply this contract. */
export interface BrowserPlatform {
  readonly store: KeyValueStore;
  readonly gateway:GatewaySessionTransport;
  readonly page: unknown;
  readonly cloneInto: (value: unknown, target: unknown) => unknown;
  readonly environment: {
    readonly injectInto: "content";
    readonly name: string;
    readonly version: string;
  };
  readonly copy: (text: string) => Promise<void>;
  readonly registerMenu: (label: string, open: () => void) => void;
  /** Privileged capture is authorized by the background for the exact lease. */
  readonly capture: PreviewCapturePort;
  /** Extension-owned packaged worker, never a Blob/eval URL. */
  readonly createComputeWorker: (source:string) => ComputeWorkerLike;
  readonly storageDiagnostics?:()=>unknown;
  readonly localPairingStatus:()=>Promise<boolean>;
  readonly operatorStop:(scopeDigest:string,workspaceId:string,action:WorkspaceStopAction)=>Promise<boolean>;
  readonly operatorTransition:(scopeDigest:string,command:TransitionControl)=>Promise<WorkspaceTransitionReceipt[]>;
  readonly openPairingSetup:()=>Promise<void>;
  readonly storageLease: BrowserStorageLease;
}
let extensionStopRequested=false;
let activationGeneration=0;
let activeExtensionManagerOpen:(()=>boolean)|undefined;
export function captureExtensionActivation():()=>boolean {
  const generation=activationGeneration;
  return ()=>!extensionStopRequested&&activationGeneration===generation;
}
/** Open an already-activated in-editor UI; never activate or pair implicitly. */
export function openPerchMcpExtensionManager():boolean {
  return !extensionStopRequested && (activeExtensionManagerOpen?.() ?? false);
}
let extensionPause: (()=>Promise<void>)|undefined;
/** Content-side pause is local first: no pending storage ack or network
 * heartbeat may keep a deactivated extension writer running.
 */
export async function pausePerchMcpExtension():Promise<void>{
  activationGeneration++;
  extensionStopRequested=true;
  await extensionPause?.();
}
async function start(platform: BrowserPlatform,activationCurrent:()=>boolean): Promise<void> {
  if(!activationCurrent())return;
  if (
    window.top !== window.self ||
    location.origin !== "https://perchance.org" ||
    /^\/(?:ai-agent|upload|login|signup)(?:\/|$)/.test(location.pathname)
  )
    return;
  const store: KeyValueStore = platform.store;
  const transport = platform.gateway;
  async function controlScope() {
    const config = transport.configuration();
    if (!config.paired || !config.browserInstallationId)
      throw new Error("Pairing identity is unavailable.");
    return digest(JSON.stringify([config.origin,config.browserInstallationId]));
  }
  let approvalNeeded=false;
  async function requireLocalPairingApproval(attempt:ConnectionAttempt):Promise<void>{
    try{
      const approved=await platform.localPairingStatus();
      assertAttempt(attempt);
      if(!approved){
        throw new BrowserError("PAIRING_APPROVAL_REQUIRED","Approve the current gateway in Firefox Setup.");
      }
      approvalNeeded=false;
    }catch(error){if(ownsAttempt(attempt))approvalNeeded=true;throw error;}
  }
  async function stopMarker(workspaceId:unknown,action:WorkspaceStopAction='read',attempt?:ConnectionAttempt):Promise<boolean>{
    if(typeof workspaceId!=="string"||!/^[A-Za-z0-9_-]{1,128}$/.test(workspaceId))
      throw new BrowserError("INVALID_INPUT","Invalid Workspace stop identity.");
    const scope=await controlScope();
    if(attempt)assertAttempt(attempt);
    return platform.operatorStop(scope,workspaceId,action);
  }
  async function transition(command:TransitionControl){
    return platform.operatorTransition(await controlScope(),command);
  }
  let initializationError = false;
  try {
    await transport.initialize();
  } catch {
    initializationError = true;
  }
  if(!activationCurrent())return;
  const page = platform.page;
  const adapter = new NativeAdapter(page, {
    cloneInto: (value) => platform.cloneInto(value, page),
    // The owner supplied native HAR evidence for Save, Rename and Listing.
    // Gateway policy, Grant, owner/lease and exact readback remain independent.
    externalWritesVerified: true,
  });
  let manager: ManagerHandle | undefined;
  let closing = false;
  interface ConnectionAttempt {readonly generation:number;readonly abort:AbortController}
  let connectionAttempt:ConnectionAttempt=Object.freeze({generation:0,abort:new AbortController()});
  const ownsAttempt=(attempt:ConnectionAttempt)=>!closing&&activationCurrent()&&connectionAttempt===attempt&&!attempt.abort.signal.aborted;
  function replaceAttempt():ConnectionAttempt {
    const old=connectionAttempt;
    connectionAttempt=Object.freeze({generation:old.generation+1,abort:new AbortController()});
    old.abort.abort();
    return connectionAttempt;
  }
  function assertAttempt(attempt:ConnectionAttempt):void {
    if(!ownsAttempt(attempt))throw new BrowserError('CONNECTION_CANCELLED','Connection superseded.');
  }
  let connectionQueue: Promise<void> = Promise.resolve();
  let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  let reconnectAttempt = 0;
  let reconnectWorkspace: string | undefined;
  let manualAttachPhase='IDLE',manualAttachCode:string|null=null;
  let bootstrapPhase = 'INIT';
  let bootstrapCode: string | null = null;
  let bootstrapConnectivityRetryable: boolean | null = null;
  let bootstrapWorkspace: string | null = null;
  let bootstrapTimer: ReturnType<typeof setTimeout> | undefined;
  let bootstrapOwner:ConnectionAttempt|undefined;
  let bootstrapRetryAttempt = 0;
  function retryNativeBootstrap(attempt:ConnectionAttempt):void{
    if(!ownsAttempt(attempt) || bootstrapTimer || !transport.configuration().paired)return;
    const base=Math.min(60000,2000*2**Math.min(bootstrapRetryAttempt++,5));
    const delay=Math.max(transport.connectivityRetryDelayMs(),base+Math.floor(Math.random()*Math.min(1000,base/4)));
    const timer=setTimeout(()=>{
      if(bootstrapTimer!==timer)return;
      bootstrapTimer=undefined;
      if(!ownsAttempt(attempt)||controller.diagnostics().leasePresent)return;
      void resumeBoundEditor();
    },delay);
    bootstrapTimer=timer;
    (bootstrapTimer as unknown as {unref?:()=>void}).unref?.();
  }
  const clearReconnect = () => {
    if(reconnectTimer)clearTimeout(reconnectTimer);
    reconnectTimer=undefined;
  };
  const runtime = new RuntimeTools(page, store, document,
    "", platform.capture, platform.createComputeWorker);
  const lifecycle = new NativeLifecycle(adapter,page,
    new LiveLifecycleReadback(adapter),store,{externalWritesVerified:true});
  const controller = new BrowserController(
    adapter,
    store,
    transport,
    runtime,
    (status) => {
      manager?.setStatus(status);
      if(status.connection==='connected'){
        bootstrapRetryAttempt=0;
        clearReconnect();reconnectAttempt=0;reconnectWorkspace=undefined;
      }else if(status.connection==='offline' &&
        isRetryableGatewayFailure(controller.diagnostics().reasonCode??'',
          controller.diagnostics().connectivityRetryable ?? undefined) &&
        status.workspace && !closing){
        reconnectWorkspace=status.workspace;
        scheduleReconnect();
      }else if(status.connection==='blocked' || status.connection==='paused'){
        clearReconnect();
      }
    },
    lifecycle,
    (message) => window.confirm(message),
    platform.storageLease,
  );
  {
    extensionPause=async()=>{
      if(closing)return;
      closing=true;
      replaceAttempt();
      if(bootstrapTimer)clearTimeout(bootstrapTimer);
      bootstrapTimer=undefined;
      reconnectWorkspace=undefined;
      clearReconnect();
      reconnectAttempt=0;
      // Pause locally before waiting for the server. This avoids any new
      // native mutations after operator deactivation.
      const stopped=controller.pause();
      manager?.destroy();
      await stopped;
    };
    if(!activationCurrent()){
      await extensionPause();
      return;
    }
  }
  const download = (name: string, data: string | Uint8Array, mime: string) => {
    const blob = new Blob(
      [typeof data === "string" ? data : (data.slice().buffer as ArrayBuffer)],
      { type: mime },
    );
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = name;
    anchor.rel = "noopener";
    anchor.click();
    setTimeout(() => URL.revokeObjectURL(url), 30000);
  };
  // Serialization prevents bootstrap reconnect and an operator click from
  // creating competing leases for the same tab/Workspace.
  const connect = (workspace: Record<string, unknown>, attempt: ConnectionAttempt) => {
    const action = connectionQueue.catch(() => undefined).then(async () => {
      assertAttempt(attempt);
      const held = controller.diagnostics();
      if ((held.connection === "connected" || held.connection === "degraded") &&
          held.workspaceId === workspace.id && held.leasePresent &&
          (workspace.contractVersion !== 2 ||
            held.bindingGeneration === workspace.bindingGeneration &&
            held.assignmentGeneration === workspace.assignmentGeneration)) return;
      await requireLocalPairingApproval(attempt);
      assertAttempt(attempt);
      const health = await transport.health() as { schemaVersion?: number };
      assertAttempt(attempt);
      if (health.schemaVersion !== 1)
        throw new Error("Gateway protocol/schema incompatible.");
      await controller.attach(workspace,attempt.abort.signal);
      assertAttempt(attempt);
    });
    connectionQueue = action.catch(() => undefined);
    return action;
  };
  /** Persistent, single-flight reconnect for transport-only outages. An
   * authoritative recovery hold always wins; effects are never replayed. */
  function scheduleReconnect(expedite=false): void {
    const attempt=connectionAttempt;
    if(!ownsAttempt(attempt) || !reconnectWorkspace || reconnectTimer) return;
    const capturedWorkspace=reconnectWorkspace;
    const stillCurrent=()=>ownsAttempt(attempt)&&reconnectWorkspace===capturedWorkspace;
    const delay=Math.max(transport.connectivityRetryDelayMs(),expedite?250:Math.min(60000,1000*2**Math.min(reconnectAttempt++,6)));
    const timer=setTimeout(async()=>{
      if(reconnectTimer!==timer)return;
      reconnectTimer=undefined;
      if(!stillCurrent())return;
      try {
        const status=await transport.request('GET',
          '/api/v1/admin/workspaces/'+encodeURIComponent(capturedWorkspace)+'/recovery') as
          {action?:unknown};
        if(!stillCurrent())return;
        if(status.action==='WAIT_FOR_TERMINAL' || status.action==='RECONCILE'){
          reconnectWorkspace=undefined;
          manager?.setStatus({connection:'blocked',workspace:capturedWorkspace,
            reason:'A previous effect requires review. Open Recovery; no action will be replayed.'});
          return;
        }
        if(status.action!=='RECONNECT'){
          scheduleReconnect();return;
        }
        const w=await transport.request('GET',
          '/api/v1/admin/workspaces/'+encodeURIComponent(capturedWorkspace)) as Record<string,unknown>;
        if(!stillCurrent())return;
        if(w.id!==capturedWorkspace)throw new Error('Workspace changed while reconnecting.');
        const stopped=await stopMarker(capturedWorkspace,'read',attempt);
        if(!stillCurrent())return;
        if(stopped){
          reconnectWorkspace=undefined;return;
        }
        await connect(w,attempt);
      }catch(error){
        if(!stillCurrent())return;
        const code=error && typeof error==='object'&&'code'in error
          ?String((error as {code:unknown}).code):'';
        if(error instanceof TransportError && error.connectivityRetryable===false){
          reconnectWorkspace=undefined;
          manager?.setStatus({connection:'blocked',workspace:capturedWorkspace,
            reason:'Gateway storage or configuration needs repair. Automatic connection retries stopped; inspect readiness and diagnostics.'});
          return;
        }
        if(code==='PAIRING_APPROVAL_REQUIRED'||code==='PAIRING_SETUP_UNAVAILABLE'){
          reconnectWorkspace=undefined;
          manager?.setStatus({connection:'blocked',workspace:capturedWorkspace,
            reason:'Approve the current gateway in Firefox Setup ('+code+').'});
          return;
        }
        if(code==='EFFECT_UNKNOWN'){
          reconnectWorkspace=undefined;
          manager?.setStatus({connection:'blocked',workspace:capturedWorkspace,
            reason:'The previous operation is uncertain. Open Recovery to inspect it.'});
          return;
        }
        // TAB_BUSY and network interruptions are retryable *connection*
        // states. A new source/provider operation is never dispatched here.
      }
      if(stillCurrent())scheduleReconnect();
    },delay);
    reconnectTimer=timer;
    (reconnectTimer as unknown as {unref?:()=>void}).unref?.();
  }
  window.addEventListener('online',()=>{
    if(reconnectWorkspace){clearReconnect();scheduleReconnect(true);}
    else if(bootstrapTimer){clearTimeout(bootstrapTimer);bootstrapTimer=undefined;void resumeBoundEditor();}
  });
  window.addEventListener('visibilitychange',()=>{
    if(document.hidden)return;
    if(reconnectWorkspace){clearReconnect();scheduleReconnect(true);}
    else if(bootstrapTimer){clearTimeout(bootstrapTimer);bootstrapTimer=undefined;void resumeBoundEditor();}
  });
  const client: ManagerClient = {
    request: (method, path, body, options) => transport.request(method, path, body, options),
    bindingProof: async (workspace, binding) => transport.tab('/api/v1/tab/rebind-proof',{
      workspaceId:workspace.id,expectedRevision:workspace.revision,binding,tabInstanceId:controller.tabInstanceId,
      adapterVersion:'2',
    }),
    health: (origin) => transport.health(origin),
    diagnostics: () => ({
      ...transport.diagnostics(),
      browser: {...controller.diagnostics(),
        bootstrapPhase,bootstrapCode,bootstrapWorkspace,bootstrapConnectivityRetryable,
        reconnectPending:!!reconnectTimer, reconnectAttempt,manualAttachPhase,manualAttachCode},
      storage:platform.storageDiagnostics?.(),
      native:adapter.diagnostics(),
      preview: runtime.diagnostics(),
    }),
    promptSecret: async (purpose) => {
      // The native prompt is obtained from the isolated controller Window, never unsafeWindow.
      return window.prompt(
        purpose === "bootstrap"
          ? "Perch MCP: enter the one-time bootstrap secret for the gateway shown in Settings."
          : "Perch MCP: enter the newly rotated recovery secret. Existing Grants and leases will be revoked.",
      );
    },
    pair: (origin, secret) => transport.pair(origin, secret),
    recover: async (origin, secret) => {
      const attempt=replaceAttempt();
      await controller.pause();
      assertAttempt(attempt);
      await transport.recover(origin, secret);
    },
    configuration: () => transport.configuration(),
    localPairingStatus:platform.localPairingStatus,
    openPairingSetup:platform.openPairingSetup,
    transitionReceipts: {
      list:()=>transition({action:'list'}),
      async retain(receipt){await transition({action:'retain',receipt});},
      async retire(id){await transition({action:'retire',id});},
    },
    currentIdentity: async () => ({
      ...(await adapter.identity()),
      browserInstallationId: await transport.installationId(),
    }),
    attach: async (workspace) => {
      const attempt=replaceAttempt();
      reconnectWorkspace=undefined;clearReconnect();reconnectAttempt=0;
      if(bootstrapTimer)clearTimeout(bootstrapTimer);
      bootstrapTimer=undefined;
      manualAttachPhase="LOCAL_APPROVAL";manualAttachCode=null;
      const stillCurrent=()=>ownsAttempt(attempt);
      try{
        await requireLocalPairingApproval(attempt);
        assertAttempt(attempt);
        if(workspace.contractVersion!==2 || !workspace.connectorId)
          throw new BrowserError("CONNECTOR_REQUIRED","Assign a Connector before connecting.");
        if(workspace.paused===true)
          throw new BrowserError("PAUSED","Resume this exact Workspace before connecting.");
        if(!stillCurrent())
          throw new BrowserError("CONNECTION_CANCELLED","Connection superseded.");
        manualAttachPhase="STOP_MARKER";
        if(typeof workspace.id==="string"){
          const workspaceId=workspace.id;
          await clearManualStopMarker(()=>stopMarker(workspaceId,'read',attempt),()=>stopMarker(workspaceId,'clear',attempt),stillCurrent);
        }
        assertAttempt(attempt);
        manualAttachPhase="GATEWAY_AND_LEASE";
        await connect(workspace,attempt);
        if(!stillCurrent())throw new BrowserError("CONNECTION_CANCELLED","Connection superseded.");
        if(controller.diagnostics().connection!=='connected')
          throw new BrowserError("CONNECTION_FAILED","The editor did not receive a verified lease.");
        manualAttachPhase="CONNECTED";
      }catch(error){
        if(stillCurrent()){
          const code=error&&typeof error==="object"&&"code" in error&&typeof error.code==="string"
            ?error.code:"CONNECTION_FAILED";
          manualAttachCode=/^[A-Z][A-Z0-9_]{1,47}$/.test(code)?code:"CONNECTION_FAILED";
          transport.recordBootstrapFailure("MANUAL_"+manualAttachPhase,manualAttachCode);
          if(!controller.diagnostics().leasePresent)
            manager?.setStatus({connection:"blocked",workspace:typeof workspace.id==="string"?workspace.id:undefined,
              reason:"Manual connection failed at "+manualAttachPhase+" ("+manualAttachCode+")."});
        }
        throw error;
      }
      if (typeof workspace.id === "string") {
        try {
          const identity=await adapter.identity();
          if(!stillCurrent())return;
          void store.set('perch:last-connected-workspace',{
            generatorId:identity.generatorId,draftId:identity.draftId,workspaceId:workspace.id,
          }).catch(()=>undefined);
        } catch { /* Attached lease remains canonical; cache is optional. */ }
      }
    },
    pauseLocal: async () => {
      // Stop fences queued health checks and late native claim responses.
      const attempt=replaceAttempt();
      if(bootstrapTimer)clearTimeout(bootstrapTimer);
      bootstrapTimer=undefined;
      bootstrapRetryAttempt=0;
      const id = controller.diagnostics().workspaceId;
      // Pause synchronously aborts the local controller before the first
      // asynchronous store write or gateway lease release can stall.
      reconnectWorkspace=undefined;clearReconnect();reconnectAttempt=0;
      const release = controller.pause();
      let markerFailed = false;
      if (id) {
        try { await stopMarker(id,'stop'); }
        catch { markerFailed = true; }
      }
      // An auxiliary storage failure cannot defer local admission stop.
      // release() may still await server acknowledgement; it never replays.
      await release;
      if (markerFailed&&ownsAttempt(attempt))
        manager?.setStatus({
          connection: "blocked",
          reason: "Stopped locally, but automatic-restart suppression could not be saved. Repair extension storage before reloading.",
        });
    },
    copy: (text) => platform.copy(text),
    download,
    drafts: new DocumentDraftStore(store, controller.tabInstanceId),
    localDrafts: () =>
      new DocumentDraftStore(store, controller.tabInstanceId).export(),
    probe: async () => ({
      ...(await adapter.probe()),
      manager: {
        ...platform.environment,
      },
      externalVerification: "HAR-confirmed native Save/Rename/Listing enabled by operator; gateway native-actions policy, owner, Grant and exact post-effect readback remain required.",
    }),
    disconnect: async () => {
      const attempt=replaceAttempt();
      if(bootstrapTimer)clearTimeout(bootstrapTimer);
      bootstrapTimer=undefined;
      await controller.pause();
      assertAttempt(attempt);
      await transport.disconnect();
    },
    sourceBackup: () => controller.sourceBackup(),
    exportNativeManifestEvidence:()=>controller.exportNativeManifestEvidence(),
    previewSourceRestore: (archive, mode) => controller.previewSourceRestore(archive, mode),
    listCheckpoints: scopeId => controller.listCheckpoints(scopeId),
    exportCheckpoint: (scopeId, checkpointId) => controller.exportCheckpoint(scopeId, checkpointId),
    setCheckpointPinned: (scopeId, checkpointId, pinned) => controller.setCheckpointPinned(scopeId, checkpointId, pinned),
    stagePrivateFile: (path, bytes) => controller.stagePrivateFile(path, bytes),
    listPrivateFiles: () => controller.listPrivateFiles(),
    previewPrivateFileImport: id => controller.previewPrivateFileImport(id),
    importPrivateFile: (id, revision) => controller.importPrivateFile(id, revision),
    reconcilePrivateFileImport: id => controller.reconcilePrivateFileImport(id),
    reconcileOperation: (operation) => controller.reconcileOperation(operation),
    localRecovery: workspaceId => controller.localRecovery(workspaceId),
    localRecoveryScopes: () => controller.localRecoveryScopes(),
    inspectLocalRecovery: scopeId => controller.inspectLocalRecovery(scopeId),
    exportLocalRecovery: scopeId => controller.exportLocalRecovery(scopeId),
    resolveRetainedLocalHold: (scopeId, recordId, expectedInspection, evidence) =>
      controller.resolveRetainedLocalHold(scopeId, recordId, expectedInspection, evidence),
    resolveLocalHold: (workspaceId,journalId,expectedRevision,evidence) =>
      controller.resolveLocalHold(workspaceId,journalId,expectedRevision,evidence),
    restoreSourceBackup: (backup, intent) => controller.restoreSourceBackup(backup, intent),
    importSettings: async (settings) => {
      const attempt=replaceAttempt();
      const origin = gatewayOrigin(settings.gatewayOrigin);
      await controller.pause();
      assertAttempt(attempt);
      await transport.disconnect();
      assertAttempt(attempt);
      await transport.importSettingsOrigin(origin);
    },
    localArtifacts: () => controller.localArtifacts(),
    downloadArtifact: async (id) => {
      const { metadata, bytes } = await controller.artifacts.read(id);
      download(metadata.name, bytes, "application/octet-stream");
    },
    exportResources: () => transport.exportResources(),
    fetchHosts: async () =>
      (await store.get<string[]>("perch:fetch-approved-hosts")) ?? [
        "perchance.org",
        "user.uploads.dev",
      ],
    setFetchHosts: async (hosts) => {
      await store.set("perch:fetch-approved-hosts", hosts);
    },
  };
  manager = mountManager({ version: APP_VERSION, client });
  activeExtensionManagerOpen=() => {
    if(closing || !activationCurrent() || !manager)return false;
    void manager.open();return true;
  };
  if (initializationError)
    manager.setStatus({
      connection: "blocked",
      reason:
        "Stored pairing incompatible. Export local data and recover pairing.",
    });
  const openManager = () => { void manager?.open(); };
  platform.registerMenu("Open Perch MCP", openManager);
  async function resumeBoundEditor(): Promise<void> {
    const attempt=connectionAttempt;
    const stillCurrent=()=>ownsAttempt(attempt)&&bootstrapOwner===attempt;
    if (initializationError || !transport.configuration().paired || !ownsAttempt(attempt) ||
        bootstrapOwner===attempt || controller.diagnostics().leasePresent)return;
    if(transport.connectivityRetryDelayMs()>0){retryNativeBootstrap(attempt);return;}
    bootstrapOwner=attempt;
    bootstrapPhase='NATIVE_EDITOR';bootstrapCode=null;bootstrapWorkspace=null;bootstrapConnectivityRetryable=null;
    let matchedWorkspaceId: string | undefined;
    manager?.setStatus({
      connection: "connecting",
      reason: "Checking native editor and existing Workspace binding.",
    });
    try {
      let identity: Awaited<ReturnType<NativeAdapter["identity"]>> | undefined;
      // Perchance's editor initializes asynchronously after DOMContentLoaded.
      // Read-only probing is bounded and never changes a Binding or source.
      const probeDeadline=performance.now()+20000;
      for (let probeCount = 0; probeCount < 40 && performance.now()<probeDeadline; probeCount++) {
        if(!stillCurrent())return;
        try {
          const probe = await adapter.probe();
          if(!stillCurrent())return;
          if (probe.ready && probe.identity) { identity = probe.identity; break; }
        } catch { /* unsupported/unready native editor: retry until bounded deadline */ }
        await waitForConnectionRetry(500,attempt.abort.signal);
      }
      if(!stillCurrent())return;
      if(!identity){
        bootstrapCode='NATIVE_EDITOR_NOT_READY';
        manager?.setStatus({connection:'offline',
          reason:'Editor not detected yet. Open the generator in Edit mode; connection detection will retry.'});
        retryNativeBootstrap(attempt);
        return;
      }
      bootstrapPhase='WORKSPACE_LOOKUP';
      // Offline display hint only. Never claim a lease from cached identity.
      try {
        const previous=await store.get<{generatorId:string;draftId:string;workspaceId:string}>('perch:last-connected-workspace');
        if(!stillCurrent())return;
        if(previous?.generatorId===identity.generatorId && previous.draftId===identity.draftId &&
           typeof previous.workspaceId==='string' && /^[A-Za-z0-9_-]{1,128}$/.test(previous.workspaceId))
          bootstrapWorkspace=previous.workspaceId;
      } catch { /* No cached identity is required for remote verification. */ }
      if(!stillCurrent())return;
      const remote = await transport.request("GET", "/api/v1/admin/workspaces") as {
        items?: unknown[]; cursor?: string | null;
      };
      if(!stillCurrent())return;
      // A partial paginated list cannot prove uniqueness; do not guess.
      if (!Array.isArray(remote.items) || remote.cursor)
        throw new Error("Workspace inventory incomplete; select and reconnect explicitly.");
      const installationId=await transport.installationId();
      if(!stillCurrent())return;
      const candidate=reconnectCandidate(remote.items,identity,installationId,2);
      if (!candidate) {
        bootstrapCode='NO_UNIQUE_BINDING';
        manager?.setStatus({connection:'offline',
          reason:'This editor has no unique matching Workspace. Open Workspaces to link or reconnect it.'});
        return;
      }
      matchedWorkspaceId = typeof candidate.id === 'string' ? candidate.id : undefined;
      bootstrapWorkspace=matchedWorkspaceId??null;
      if(candidate.contractVersion!==2 || !candidate.connectorId){
        bootstrapCode='CONNECTOR_REQUIRED';
        manager?.setStatus({connection:'offline',workspace:matchedWorkspaceId,
          reason:'Assign a Connector to this Workspace before connecting.'});
        return;
      }
      await requireLocalPairingApproval(attempt);
      if(!stillCurrent())return;
      const stopped=await stopMarker(candidate.id,'read',attempt);
      if(!stillCurrent())return;
      if(stopped){
        bootstrapCode='OPERATOR_STOP';
        manager?.setStatus({connection:'paused',workspace:matchedWorkspaceId,
          reason:'This Workspace was stopped in the browser. Select Connect this editor to resume.'});
        return;
      }
      bootstrapPhase='GATEWAY_CLAIM';
      await connect(candidate,attempt);
      if(!stillCurrent())return;
      bootstrapPhase='CONNECTED';bootstrapCode=null;bootstrapRetryAttempt=0;
      if(matchedWorkspaceId)void store.set('perch:last-connected-workspace',{
        generatorId:identity.generatorId,draftId:identity.draftId,workspaceId:matchedWorkspaceId,
      }).catch(()=>undefined);
    } catch (error) {
      if(!stillCurrent())return;
      const code = error && typeof error === "object" && "code" in error &&
        typeof error.code === "string" ? error.code : "RECONNECT_FAILED";
      bootstrapCode=code;
      bootstrapWorkspace=matchedWorkspaceId??bootstrapWorkspace;
      transport.recordBootstrapFailure(bootstrapPhase,code);
      const connectivityRetryable=error instanceof TransportError ? error.connectivityRetryable : undefined;
      bootstrapConnectivityRetryable=connectivityRetryable??null;
      const temporary=isRetryableGatewayFailure(code,connectivityRetryable);
      if(temporary)retryNativeBootstrap(attempt);
      else if(connectivityRetryable===false && bootstrapTimer){clearTimeout(bootstrapTimer);bootstrapTimer=undefined;}
      manager?.setStatus({
        connection: connectivityRetryable===false || ["EFFECT_UNKNOWN","TAB_BUSY"].includes(code) ? "blocked" : "offline",
        workspace: bootstrapWorkspace??undefined,
        reason: connectivityRetryable===false
          ? 'Gateway storage or configuration needs repair. Automatic connection retries stopped; inspect readiness and diagnostics.'
          : temporary ? `Gateway unavailable (${code}). Connection will retry automatically; no source or provider operation will be repeated.`
          : code === "EFFECT_UNKNOWN"
          ? "An unresolved Gateway effect prevents a new lease. Open Recovery for the exact held operation. Never repeat the unknown effect or re-pair to clear it."
          : code === "TAB_BUSY"
            ? "A lease or claim is still active. Open Recovery to inspect its expiry and owner-safe next action; do not force takeover."
            : `Automatic reconnect did not complete (${code}). Open Recovery and inspect Gateway and local state.`,
      });
    } finally {
      if(bootstrapOwner===attempt)bootstrapOwner=undefined;
    }
  }
  // Native edit mode is checked inside the adapter; a new page/tab never
  // takes over a current lease or silently changes an existing Binding.
  void resumeBoundEditor();
  // Returning from the trusted Setup page retries only a previously blocked
  // local-approval check. No periodic idle Gateway polling is introduced.
  window.addEventListener("focus",()=>{
    if(approvalNeeded&&!closing&&!controller.diagnostics().leasePresent)
      void resumeBoundEditor();
  });
  window.addEventListener("pagehide", () => {
    closing = true;
    if(bootstrapTimer)clearTimeout(bootstrapTimer);
    bootstrapTimer=undefined;
    reconnectWorkspace=undefined;clearReconnect();
    replaceAttempt();
    const immediateRelease = controller.pause(true);
    connectionQueue = connectionQueue.catch(() => undefined).then(() => immediateRelease);
  });
  window.addEventListener("pageshow", (event) => {
    if (event.persisted && activationCurrent()) {
      closing = false;
      void resumeBoundEditor();
    }
  });
}
/** Shared extension controller entrypoint. Remains inactive until explicit
 * operator activation and single-writer fencing are verified. */
export function startPerchMcpExtension(platform: BrowserPlatform,
    activationCurrent=captureExtensionActivation()): void {
  if(!activationCurrent())return;
  const run = () => { void start(platform,activationCurrent).catch(() => {
    if(!activationCurrent())return;
    console.warn("Perch MCP", {
      code: "INITIALIZATION_FAILED",
      recovery: "Extension controller halted; preserve local state and inspect Recovery.",
    });
  }); };
  if (document.readyState === "loading")
    document.addEventListener("DOMContentLoaded", run, { once: true });
  else run();
}
