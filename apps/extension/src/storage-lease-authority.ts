import { BrowserError, digest, type KeyValueStore } from "../../userscript/src/native-types.js";
import { type ExtensionSender, authorizeStorageSender } from "./state-broker.js";
import type { VerifiedStorageScope } from "./storage-scope.js";

import { SCOPE_CHANNEL, PAIRING_APPROVAL_CHANNEL } from "./protocol.js";
export { SCOPE_CHANNEL, PAIRING_APPROVAL_CHANNEL } from "./protocol.js";
export const APPROVED_PAIRING_KEY="perch:extension:approved-pairing-v1";
const uuid=/^[a-f0-9-]{36}$/;
const opaque=/^[A-Za-z0-9_-]{1,128}$/;
interface PairingRecord {
  schemaVersion:1;origin:string;browserInstallationId:string;
  pairingInstanceId:string;adminCredential:string;executionCredential:string;
}
interface ApprovedPairing {
  version:1;installationId:string;origin:string;pairingInstanceId:string;
  credentialDigest:string;
}
export interface ClaimedLease {
  workspaceId:string;epoch:number;tabInstanceId:string;
  leaseCredential:string;bindingRevision:number;
}
interface ServerScope {
  workspaceId:string;connectorId:string;assignmentGeneration:number;
  bindingGeneration:number;bindingRevision:number;epoch:number;
  installationId:string;generatorId:string;draftId:string;
}
interface Heartbeat {
  expiresAt:number;permissions:string[];storageScope:ServerScope;
}
export type LeaseFetcher=(input:string,init:RequestInit)=>Promise<Response>;
/** Only fixed, non-secret diagnostics cross the background message boundary. */
export class StorageProofError extends BrowserError {
  constructor(code:string,readonly status:number,readonly elapsedMs:number,readonly traceId?:string){
    super(code,"Privileged extension storage authority cannot be verified.");
  }
}
const proofErrorCodes=new Set(["REVOKED","STALE_EPOCH","SCOPE_DENIED","SCOPE_ORIGIN_DENIED",
  "AUTH_REQUIRED","PAUSED","UPGRADE_REQUIRED","CONNECTOR_REQUIRED","TRANSITION_BLOCKED",
  "GATEWAY_DEGRADED","QUOTA_EXCEEDED","INTERNAL_ERROR","INVALID_INPUT"]);
async function boundedProofBody(response:Response):Promise<unknown>{
  const max=16*1024;
  const size=Number(response.headers.get("content-length")||0);
  if(size>max || !response.body)throw new Error("Invalid proof body");
  const reader=response.body.getReader();
  const decoder=new TextDecoder("utf-8",{fatal:true});
  let total=0,body="";
  try{
    for(;;){
      const part=await reader.read();
      if(part.done)break;
      total+=part.value.byteLength;
      if(total>max)throw new Error("Proof body limit");
      body+=decoder.decode(part.value,{stream:true});
    }
    return JSON.parse(body+decoder.decode());
  }finally{void reader.cancel().catch(()=>{});}
}
function denied(code="SCOPE_DENIED"):never {
  throw new BrowserError(code,"Privileged extension storage authority cannot be verified.");
}
function gatewayOrigin(raw:string):string {
  let value:URL;
  try{value=new URL(raw);}catch{return denied();}
  if(value.protocol!=="https:"||value.username||value.password||value.port||
    value.pathname!=="/"||value.search||value.hash||!value.hostname.includes(".")||
    value.hostname.includes(":")||/^[0-9.]+$/.test(value.hostname)||
    /(?:^|\.)localhost$/.test(value.hostname))
    denied();
  return value.origin;
}
function validClaim(raw:unknown):raw is ClaimedLease {
  if(!raw||typeof raw!=="object"||Array.isArray(raw))return false;
  const a=raw as Record<string,unknown>;
  return Object.keys(a).sort().join(",")===
    ["workspaceId","epoch","tabInstanceId","leaseCredential","bindingRevision"].sort().join(",") &&
    typeof a.workspaceId==="string"&&opaque.test(a.workspaceId) &&
    typeof a.tabInstanceId==="string"&&opaque.test(a.tabInstanceId) &&
    Number.isSafeInteger(a.epoch)&&(a.epoch as number)>0 &&
    Number.isSafeInteger(a.bindingRevision)&&(a.bindingRevision as number)>0 &&
    typeof a.leaseCredential==="string"&&a.leaseCredential.length>=32&&
    a.leaseCredential.length<=256;
}
function validServerScope(value:unknown):value is ServerScope {
  if(!value||typeof value!=="object"||Array.isArray(value))return false;
  const s=value as Partial<ServerScope>;
  return [s.workspaceId,s.connectorId,s.installationId].every(x=>
    typeof x==="string"&&opaque.test(x)) &&
    [s.assignmentGeneration,s.bindingGeneration,s.bindingRevision,s.epoch].every(x=>
      Number.isSafeInteger(x)&&(x as number)>0) &&
    typeof s.generatorId==="string"&&s.generatorId.length>0&&s.generatorId.length<=256 &&
    // NativeAdapter.identity() accepts the exact empty draft ID returned
    // by older valid Perchance editors; do not turn that into a phantom
    // different Draft or reject a legitimate bound installation.
    typeof s.draftId==="string"&&s.draftId.length<=256;
}
function sessionKey(sender:ExtensionSender):string {
  return String(sender.tab!.id)+":"+sender.documentId;
}
/** Background-only authority, bound to a browser-proven document and a
 * gateway-proven Connector/Workspace/Binding/Epoch. Authenticated heartbeats
 * have a short bounded reuse window to avoid two Cloudflare calls per local
 * IndexedDB read/write. Local pairing approval is rechecked on EVERY access.
 * Remote revocation may take at most the reuse window to stop local storage
 * access; provider/MCP effects retain their own fresh gateway authorization.
 * Event-page restarts lose all in-memory sessions and fail closed.
 */
interface ActiveSession {
  claim: ClaimedLease;
  established: VerifiedStorageScope;
  lastVerified: VerifiedStorageScope;
  refreshAfter: number;
  refresh?: Promise<VerifiedStorageScope>;
}
export const STORAGE_SCOPE_REFRESH_MS = 1000;
export interface StorageScopeRefreshOptions {
  /** Production maximum: one second. Zero means force a gateway proof for
   * each call (used by the older immediate-revocation fixture tests).
   */
  refreshMs?: number;
  /** Monotonic elapsed time, not adjustable wall-clock time. */
  now?: () => number;
}
/** An already-established Connector must never be silently changed by the
 * same browser lease. A new explicit bind is required after reassignment.
 */
function sameEstablishedScope(a:VerifiedStorageScope,b:VerifiedStorageScope):boolean{
  return a.installationId===b.installationId &&
    a.workspaceId===b.workspaceId && a.connectorId===b.connectorId &&
    a.assignmentGeneration===b.assignmentGeneration &&
    a.bindingGeneration===b.bindingGeneration &&
    a.bindingRevision===b.bindingRevision &&
    a.nativeIdentityDigest===b.nativeIdentityDigest &&
    a.epoch===b.epoch &&
    a.tabId===b.tabId && a.documentId===b.documentId;
}
export class FirefoxStorageLeaseAuthority {
  private readonly sessions=new Map<string,ActiveSession>();
  private readonly bindIntents=new Map<string,number>();
  private bindSequence=0;
  private readonly refreshMs:number;
  private readonly now:()=>number;
  constructor(private readonly extensionId:string,
    private readonly store:KeyValueStore,
    private readonly fetcher:LeaseFetcher=(input,init)=>globalThis.fetch(input,init),
    options:StorageScopeRefreshOptions={}) {
    const refreshMs=options.refreshMs??STORAGE_SCOPE_REFRESH_MS;
    if(!Number.isSafeInteger(refreshMs)||refreshMs<0||
       refreshMs>STORAGE_SCOPE_REFRESH_MS)
      throw new TypeError("Storage-scope cache duration exceeds its security bound.");
    this.refreshMs=refreshMs;
    // A system-clock rollback must never extend the local trust window.
    // Background event-page restart discards all monotonic session state.
    this.now=options.now??(()=>performance.now());
  }
  private async pairing():Promise<PairingRecord> {
    const [pairing,installation,approved]=await Promise.all([
      this.store.get<unknown>("perch:pairing"),
      this.store.get<unknown>("perch:installation-id"),
      this.store.get<unknown>(APPROVED_PAIRING_KEY),
    ]);
    if(!pairing||typeof pairing!=="object"||Array.isArray(pairing)||
      !approved||typeof approved!=="object"||Array.isArray(approved))
      denied("PAIRING_APPROVAL_REQUIRED");
    const p=pairing as Record<string,unknown>,a=approved as Record<string,unknown>;
    if(p.schemaVersion!==1||typeof p.origin!=="string"||
      typeof p.browserInstallationId!=="string"||
      typeof p.pairingInstanceId!=="string"||!uuid.test(p.pairingInstanceId)||
      typeof p.adminCredential!=="string"||!p.adminCredential ||
      typeof p.executionCredential!=="string"||!p.executionCredential ||
      p.browserInstallationId!==installation||a.version!==1||
      a.installationId!==installation||a.origin!==p.origin||
      a.pairingInstanceId!==p.pairingInstanceId||
      typeof a.credentialDigest!=="string"||
      a.credentialDigest!==await digest(p.executionCredential))
      denied("PAIRING_APPROVAL_REQUIRED");
    gatewayOrigin(p.origin);
    return p as unknown as PairingRecord;
  }
  /** Control-plane receipts must be written BEFORE a Workspace has a
   * Binding. Restrict their namespace to the exact approved Gateway pairing
   * and installation, independently of content-supplied Workspace fields.
   * This authority permits no native source, provider, or bound IDB access.
   */
  async operatorReceiptPrefix():Promise<string> {
    const pairing=await this.pairing();
    return "perch:manager-transition:"+await digest(JSON.stringify([
      pairing.origin,pairing.browserInstallationId,
    ]))+":";
  }
  /** Only invoked by the same verified manager.html sender as operator
   * activation. No content-supplied URL, credential or installation ID.
   */
  /** Privileged, read-only preview for explicit operator approval. */
  async pairingSummary():Promise<{origin:string;pairingInstanceId:string;approved:boolean}>{
    const pairing=await this.store.get<unknown>("perch:pairing");
    if(!pairing||typeof pairing!=="object"||Array.isArray(pairing))
      denied("PAIRING_APPROVAL_REQUIRED");
    const p=pairing as Record<string,unknown>;
    if(typeof p.origin!=="string"||typeof p.pairingInstanceId!=="string"||
      !uuid.test(p.pairingInstanceId))denied();
    const origin=gatewayOrigin(p.origin);
    let approved=false;
    try{
      const current=await this.pairing();
      approved=current.origin===origin&&current.pairingInstanceId===p.pairingInstanceId;
    }catch(error){
      if(!(error instanceof BrowserError)||error.code!=="PAIRING_APPROVAL_REQUIRED")throw error;
    }
    return {origin,pairingInstanceId:p.pairingInstanceId,approved};
  }
  async approveCurrentPairing(expectedOrigin:string,expectedInstanceId:string):Promise<{origin:string}> {
    const [pairing,installation]=await Promise.all([
      this.store.get<unknown>("perch:pairing"),
      this.store.get<unknown>("perch:installation-id"),
    ]);
    if(!pairing||typeof pairing!=="object"||Array.isArray(pairing)||
       typeof installation!=="string"||!uuid.test(installation))denied();
    const p=pairing as Record<string,unknown>;
    if(p.schemaVersion!==1||p.browserInstallationId!==installation||
       typeof p.origin!=="string"||typeof p.pairingInstanceId!=="string"||
       !uuid.test(p.pairingInstanceId)||typeof p.executionCredential!=="string"||
       p.executionCredential.length<32)denied();
    const origin=gatewayOrigin(p.origin);
    if(origin!==expectedOrigin||p.pairingInstanceId!==expectedInstanceId)
      denied("NATIVE_CONFLICT");
    const record:ApprovedPairing={
      version:1,installationId:installation,origin,
      pairingInstanceId:p.pairingInstanceId,
      credentialDigest:await digest(p.executionCredential),
    };
    await this.store.set(APPROVED_PAIRING_KEY,record);
    if(JSON.stringify(await this.store.get(APPROVED_PAIRING_KEY))!==JSON.stringify(record))
      denied("STORAGE_EFFECT_UNKNOWN");
    // A rotation while hashing or committing must never be reported approved.
    const verified=await this.pairing();
    if(verified.origin!==origin||verified.pairingInstanceId!==expectedInstanceId)
      denied("NATIVE_CONFLICT");
    this.clearAll();
    return {origin};
  }
  async bind(sender:ExtensionSender,raw:unknown):Promise<VerifiedStorageScope>{
    if(!authorizeStorageSender(sender,this.extensionId)||!validClaim(raw))
      denied();
    const key=sessionKey(sender);
    const intent=++this.bindSequence;
    this.bindIntents.set(key,intent);
    this.sessions.delete(key); // Invalidate the old writer before rebind.
    const scope=await this.verify(raw,sender);
    if(this.bindIntents.get(key)!==intent||
       scope.workspaceId!==raw.workspaceId||scope.epoch!==raw.epoch ||
       scope.bindingRevision!==raw.bindingRevision)denied("STALE_EPOCH");
    // Even a stolen copy of the same browser lease cannot run concurrent
    // live XPI controllers in two distinct top-level documents.
    for(const [otherKey,other] of this.sessions){
      if(otherKey===key)continue;
      if(other.established.expiresAt<=Date.now()){
        this.sessions.delete(otherKey);
        this.bindIntents.delete(otherKey);
      }else if(other.established.workspaceId===scope.workspaceId)
        denied("TAB_BUSY");
    }
    const now=this.now();
    this.sessions.set(key,{claim:{...raw},established:scope,
      lastVerified:scope,refreshAfter:now+this.refreshMs});
    return scope;
  }
  unbind(sender:ExtensionSender):void {
    if(authorizeStorageSender(sender,this.extensionId)){
      const key=sessionKey(sender);
      this.bindIntents.delete(key);
      this.sessions.delete(key);
    }
  }
  clearAll():void {
    this.bindIntents.clear();
    this.sessions.clear();
  }
  async current(sender:ExtensionSender):Promise<VerifiedStorageScope|null> {
    if(!authorizeStorageSender(sender,this.extensionId))denied();
    const key=sessionKey(sender);
    const saved=this.sessions.get(key);
    if(!saved)return null;
    try{
      // The cached remote result is NOT permission to keep using a changed
      // local pairing or installation. These three local IDB records remain
      // authoritative even inside the bounded remote heartbeat window.
      await this.pairing();
      if(this.sessions.get(key)!==saved)denied("STALE_EPOCH");
      const now=this.now();
      if(!saved.refresh && now<saved.refreshAfter &&
         Date.now()<saved.lastVerified.expiresAt)
        return saved.lastVerified;
      // One background fetch for all concurrent requests on this document
      // after expiry. Do not revive a session invalidated while it awaits.
      if(!saved.refresh){
        const verifiedAt=now;
        const refresh=this.verify(saved.claim,sender).then(verified=>{
          if(this.sessions.get(key)!==saved||
             !sameEstablishedScope(saved.established,verified))
            denied("STALE_EPOCH");
          saved.lastVerified=verified;
          saved.refreshAfter=verifiedAt+this.refreshMs;
          return verified;
        });
        saved.refresh=refresh;
        void refresh.then(()=>{},()=>{}).finally(()=>{
          if(saved.refresh===refresh)saved.refresh=undefined;
        });
      }
      const verified=await saved.refresh;
      if(this.sessions.get(key)!==saved)denied("STALE_EPOCH");
      // Another local pairing/recovery may have occurred while the remote
      // proof was in flight. Never return a byte under a superseded pairing.
      await this.pairing();
      if(this.sessions.get(key)!==saved)denied("STALE_EPOCH");
      return verified;
    }
    catch(error){
      // Revocation, changed pairing, navigation, timeout or an unknown
      // remote result invalidates this session; never cache a failure.
      if(this.sessions.get(key)===saved){
        this.bindIntents.delete(key);
        this.sessions.delete(key);
      }
      throw error;
    }
  }
  private async verify(claim:ClaimedLease,sender:ExtensionSender):Promise<VerifiedStorageScope>{
    const pairing=await this.pairing();
    const abort=new AbortController();
    const timeout=setTimeout(()=>abort.abort(),10000);
    let result:Heartbeat;
    let status=0;
    const started=performance.now();
    const fail=(code:string,traceId?:string):never=>{
      throw new StorageProofError(code,status,Math.max(0,Math.round(performance.now()-started)),traceId);
    };
    try {
      const response=await this.fetcher(pairing.origin+"/api/v1/tab/storage-scope",{
        method:"POST",credentials:"omit",redirect:"error",cache:"no-store",
        signal:abort.signal,
        headers:{"Authorization":"Bearer "+claim.leaseCredential,
          "Content-Type":"application/json"},
        body:JSON.stringify({workspaceId:claim.workspaceId,epoch:claim.epoch,
          tabInstanceId:claim.tabInstanceId}),
      });
      status=response.status;
      let body:unknown;
      try{body=await boundedProofBody(response);}
      catch{return fail(abort.signal.aborted?"SCOPE_FETCH_TIMEOUT":response.ok?"SCOPE_RESPONSE_INVALID":"SCOPE_HTTP_"+status);}
      if(!response.ok){
        const row=body&&typeof body==="object"&&!Array.isArray(body)?body as Record<string,unknown>:{};
        const code=typeof row.code==="string"&&proofErrorCodes.has(row.code)?row.code:"SCOPE_HTTP_"+status;
        const traceId=typeof row.traceId==="string"&&/^[a-f0-9-]{36}$/.test(row.traceId)?row.traceId:undefined;
        return fail(code,traceId);
      }
      result=body as Heartbeat;
    }catch(error){if(error instanceof BrowserError)throw error;return fail(abort.signal.aborted?"SCOPE_FETCH_TIMEOUT":"SCOPE_FETCH_FAILED");}
    finally{clearTimeout(timeout);}
    if(!result||!validServerScope(result.storageScope))return fail("SCOPE_RESPONSE_INVALID");
    if(result.storageScope.workspaceId!==claim.workspaceId)return fail("SCOPE_WORKSPACE_MISMATCH");
    if(result.storageScope.epoch!==claim.epoch)return fail("STALE_EPOCH");
    if(result.storageScope.bindingRevision!==claim.bindingRevision)return fail("SCOPE_BINDING_MISMATCH");
    if(result.storageScope.installationId!==pairing.browserInstallationId)return fail("SCOPE_INSTALLATION_MISMATCH");
    if(!Number.isSafeInteger(result.expiresAt)||result.expiresAt<=Date.now())return fail("SCOPE_EXPIRED");
    if(!Array.isArray(result.permissions)||!result.permissions.every(x=>typeof x==="string"))
      return fail("SCOPE_RESPONSE_INVALID");
    const s=result.storageScope;
    return {
      installationId:s.installationId,workspaceId:s.workspaceId,
      connectorId:s.connectorId,assignmentGeneration:s.assignmentGeneration,
      bindingGeneration:s.bindingGeneration,bindingRevision:s.bindingRevision,
      epoch:s.epoch,nativeIdentityDigest:await digest(JSON.stringify([
        s.generatorId,s.draftId])),
      permissions:result.permissions,
      expiresAt:Math.min(result.expiresAt,Date.now()+10000),
      tabId:sender.tab!.id!,documentId:sender.documentId!,
    };
  }
}
