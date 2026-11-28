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
/** Backend authority for the bounded background storage broker. Each
 * scoped storage action obtains a fresh authenticated gateway heartbeat
 * (and its current Registry source) before touching any scoped IDB key.
 *
 * It never derives Workspace, Connector, Binding or Epoch from the key or
 * untrusted sender claim alone. A restart loses sessions: a content script
 * may only rebind the *same* lease through another fresh gateway proof.
 */
interface ActiveSession {
  claim: ClaimedLease;
  established: VerifiedStorageScope;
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
  constructor(private readonly extensionId:string,
    private readonly store:KeyValueStore,
    private readonly fetcher:LeaseFetcher=fetch) {}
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
  /** Only invoked by the same verified manager.html sender as operator
   * activation. No content-supplied URL, credential or installation ID.
   */
  /** Privileged, read-only preview for explicit operator approval. */
  async pairingSummary():Promise<{origin:string;pairingInstanceId:string;approved:boolean}>{
    const [pairing,approved]=await Promise.all([
      this.store.get<unknown>("perch:pairing"),
      this.store.get<unknown>(APPROVED_PAIRING_KEY),
    ]);
    if(!pairing||typeof pairing!=="object"||Array.isArray(pairing))
      denied("PAIRING_APPROVAL_REQUIRED");
    const p=pairing as Record<string,unknown>,a=approved as Record<string,unknown>|undefined;
    if(typeof p.origin!=="string"||typeof p.pairingInstanceId!=="string"||
      !uuid.test(p.pairingInstanceId))denied();
    const origin=gatewayOrigin(p.origin);
    return {origin,pairingInstanceId:p.pairingInstanceId,
      approved:a?.origin===origin && a.pairingInstanceId===p.pairingInstanceId &&
        a.credentialDigest===await digest(String(p.executionCredential))};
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
    this.sessions.set(key,{claim:{...raw},established:scope});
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
      const verified=await this.verify(saved.claim,sender);
      if(this.sessions.get(key)!==saved||
         !sameEstablishedScope(saved.established,verified))
        denied("STALE_EPOCH");
      return verified;
    }
    catch(error){
      // Revocation, navigation, offline gateway and unknown effects all
      // invalidate the previous authority. No cached allow on failure.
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
    try {
      const response=await this.fetcher(pairing.origin+"/api/v1/tab/storage-scope",{
        method:"POST",credentials:"omit",redirect:"error",cache:"no-store",
        signal:abort.signal,
        headers:{"Authorization":"Bearer "+claim.leaseCredential,
          "Content-Type":"application/json"},
        body:JSON.stringify({workspaceId:claim.workspaceId,epoch:claim.epoch,
          tabInstanceId:claim.tabInstanceId}),
      });
      if(!response.ok)denied("REVOKED");
      const size=Number(response.headers.get("content-length")||0);
      if(size>16*1024)denied();
      const body=await response.text();
      if(body.length>16*1024)denied();
      result=JSON.parse(body) as Heartbeat;
    }catch{return denied("SCOPE_UNAVAILABLE");}
    finally{clearTimeout(timeout);}
    if(!result||!validServerScope(result.storageScope)||
      result.storageScope.workspaceId!==claim.workspaceId||
      result.storageScope.epoch!==claim.epoch||
      result.storageScope.bindingRevision!==claim.bindingRevision||
      result.storageScope.installationId!==pairing.browserInstallationId||
      !Number.isSafeInteger(result.expiresAt)||result.expiresAt<=Date.now()||
      !Array.isArray(result.permissions)||
      !result.permissions.every(x=>typeof x==="string"))
      denied("REVOKED");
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
