import { LocalAuthorityGeneration } from './local-authority.js';
import { captureElapsedBudget, versionedOperationDigest } from '../../../packages/contracts/src/canonical-operation.js';
import { BrowserError, digest, type KeyValueStore } from "./native-types.js";
import { type ExtensionSender, authorizeStorageSender } from "./state-broker.js";
import type { VerifiedStorageScope, VerifiedOperationJournal } from "./storage-scope.js";
import { capturePermitPayload, captureProofSchema, operationKeySchema, rootPublicationClaimSchema, segmentRequestSchema, segmentWindowSchema, stagedPublicationSealSchema, type CaptureProof } from "../../../packages/contracts/src/operations-v2.js";

import { SCOPE_CHANNEL, PAIRING_APPROVAL_CHANNEL } from "./protocol.js";
import {isCanonicalUuid} from '../../../packages/contracts/src/uuid.js';
export { SCOPE_CHANNEL, PAIRING_APPROVAL_CHANNEL } from "./protocol.js";
export const APPROVED_PAIRING_KEY="perch:extension:approved-pairing-v1";
const opaque=/^[A-Za-z0-9_-]{1,128}$/;
interface PairingRecord {
  schemaVersion:1;origin:string;browserInstallationId:string;
  pairingInstanceId:string;adminCredential:string;executionCredential:string;
}
const pairingControlDigest=(pairing:PairingRecord)=>digest(JSON.stringify([
  pairing.origin,pairing.browserInstallationId,
]));
interface PairingIdentity {
  origin:string;browserInstallationId:string;pairingInstanceId:string;credentialDigest:string;
}
type VerifiedPairing=PairingRecord & {credentialDigest:string};
function samePairing(a:PairingIdentity,b:PairingIdentity):boolean {
  return a.origin===b.origin && a.browserInstallationId===b.browserInstallationId &&
    a.pairingInstanceId===b.pairingInstanceId && a.credentialDigest===b.credentialDigest;
}
function pairingIdentity(p:VerifiedPairing):PairingIdentity {
  return {origin:p.origin,browserInstallationId:p.browserInstallationId,
    pairingInstanceId:p.pairingInstanceId,credentialDigest:p.credentialDigest};
}
interface ApprovedPairing {
  version:1;installationId:string;origin:string;pairingInstanceId:string;
  credentialDigest:string;
}
export interface ClaimedLease {
  workspaceId:string;epoch:number;tabInstanceId:string;
  leaseCredential:string;bindingRevision:number;
  pairingInstanceId?:string;
}
interface ServerScope {
  workspaceId:string;connectorId:string;assignmentGeneration:number;
  bindingGeneration:number;bindingRevision:number;epoch:number;
  installationId:string;generatorId:string;draftId:string;
}
interface Heartbeat {
  expiresAt:number;permissions:string[];storageScope:ServerScope;
  rootPublicationFenceVersion?:1;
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
export async function boundedProofBody(response:Response):Promise<unknown>{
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
    (a.pairingInstanceId===undefined
      ?"bindingRevision,epoch,leaseCredential,tabInstanceId,workspaceId"
      :"bindingRevision,epoch,leaseCredential,pairingInstanceId,tabInstanceId,workspaceId") &&
    (a.pairingInstanceId===undefined||isCanonicalUuid(a.pairingInstanceId,4)) &&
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
/** Background-only authority bound to an independently proven document and
 * canonical Gateway scope. Each independent access verifies remote authority;
 * session identity is a fence, never a cached positive authorization. */
interface ActiveSession {
  lifecycleToken:string;
  claim: ClaimedLease;
  pairing:PairingIdentity;
  established: VerifiedStorageScope;
  generation: LocalAuthorityGeneration;
}
const maxRetainedReleaseConfirmations=128;
/** An already-established Connector must never be silently changed by the
 * same browser lease. A new explicit bind is required after reassignment.
 */
function sameEstablishedScope(a:VerifiedStorageScope,b:VerifiedStorageScope):boolean{
  return a.installationId===b.installationId && a.pairingInstanceId===b.pairingInstanceId &&
    a.workspaceId===b.workspaceId && a.connectorId===b.connectorId &&
    a.assignmentGeneration===b.assignmentGeneration &&
    a.bindingGeneration===b.bindingGeneration &&
    a.bindingRevision===b.bindingRevision &&
    a.nativeIdentityDigest===b.nativeIdentityDigest &&
    a.rootPublicationFenceVersion===b.rootPublicationFenceVersion &&
    a.epoch===b.epoch &&
    a.tabId===b.tabId && a.documentId===b.documentId;
}
export class FirefoxStorageLeaseAuthority {
  private readonly sessions=new Map<string,ActiveSession>();
  private readonly releaseConfirmations=new Map<string,{token:string;confirmation:Promise<void>}>();
  private readonly bindIntents=new Map<string,number>();
  private installationGeneration=new LocalAuthorityGeneration();
  private bindSequence=0;
  constructor(private readonly extensionId:string,
    private readonly store:KeyValueStore,
    private readonly fetcher:LeaseFetcher=(input,init)=>globalThis.fetch(input,init)) {}
  mutationAuthority(sender:ExtensionSender) {
    return {
      installation: this.installationGeneration,
      session: this.sessions.get(sessionKey(sender))?.generation,
    };
  }
  private invalidate(key:string):void {
    this.sessions.get(key)?.generation.invalidate();
    this.sessions.delete(key);
  }
  private async pairing():Promise<VerifiedPairing> {
    const [pairing,installation,approved]=await Promise.all([
      this.store.get<unknown>("perch:pairing"),
      this.store.get<unknown>("perch:installation-id"),
      this.store.get<unknown>(APPROVED_PAIRING_KEY),
    ]);
    if(!pairing||typeof pairing!=="object"||Array.isArray(pairing)||
      !approved||typeof approved!=="object"||Array.isArray(approved))
      denied("PAIRING_APPROVAL_REQUIRED");
    const p=pairing as Record<string,unknown>,a=approved as Record<string,unknown>;
    if(!isCanonicalUuid(installation,4)||!isCanonicalUuid(p.pairingInstanceId,4))denied('IDENTITY_MIGRATION_REQUIRED');
    if(p.schemaVersion!==1||typeof p.origin!=="string"||
      typeof p.browserInstallationId!=="string"||
      typeof p.adminCredential!=="string"||!p.adminCredential ||
      typeof p.executionCredential!=="string"||!p.executionCredential ||
      p.browserInstallationId!==installation||a.version!==1||
      a.installationId!==installation||a.origin!==p.origin||
      a.pairingInstanceId!==p.pairingInstanceId||
      typeof a.credentialDigest!=="string"||
      a.credentialDigest!==await digest(p.executionCredential))
      denied("PAIRING_APPROVAL_REQUIRED");
    gatewayOrigin(p.origin);
    return {...p,credentialDigest:a.credentialDigest} as unknown as VerifiedPairing;
  }
  /** Control-plane receipts must be written BEFORE a Workspace has a
   * Binding. Restrict their namespace to the exact approved Gateway pairing
   * and installation, independently of content-supplied Workspace fields.
   * This authority permits no native source, provider, or bound IDB access.
   */
  async operatorReceiptPrefix():Promise<string> {
    const pairing=await this.pairing();
    return "perch:manager-transition:"+await pairingControlDigest(pairing)+":";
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
    if(!isCanonicalUuid(p.pairingInstanceId,4))denied('IDENTITY_MIGRATION_REQUIRED');
    if(typeof p.origin!=="string")denied();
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
    if(!isCanonicalUuid(expectedInstanceId,4))denied('INVALID_INPUT');
    const [pairing,installation]=await Promise.all([
      this.store.get<unknown>("perch:pairing"),
      this.store.get<unknown>("perch:installation-id"),
    ]);
    if(!pairing||typeof pairing!=="object"||Array.isArray(pairing))denied();
    const p=pairing as Record<string,unknown>;
    if(!isCanonicalUuid(installation,4)||!isCanonicalUuid(p.pairingInstanceId,4))denied('IDENTITY_MIGRATION_REQUIRED');
    if(p.schemaVersion!==1||p.browserInstallationId!==installation||
       typeof p.origin!=="string"||typeof p.executionCredential!=="string"||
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
    const saved=this.sessions.get(key);
    if(saved&&raw.pairingInstanceId!==undefined&&raw.pairingInstanceId!==saved.pairing.pairingInstanceId)
      denied('STALE_EPOCH');
    const intent=++this.bindSequence;
    this.bindIntents.set(key,intent);
    const installation=this.installationGeneration;
    const pairing=await this.pairing();
    if((raw.pairingInstanceId!==undefined&&raw.pairingInstanceId!==pairing.pairingInstanceId)||
      this.installationGeneration!==installation||this.bindIntents.get(key)!==intent)
      denied('STALE_EPOCH');
    this.invalidate(key);
    const scope=await this.verify(raw,sender,pairing);
    if(!samePairing(pairing,await this.pairing()))denied("STALE_EPOCH");
    if(this.bindIntents.get(key)!==intent||
       scope.workspaceId!==raw.workspaceId||scope.epoch!==raw.epoch ||
       scope.bindingRevision!==raw.bindingRevision)denied("STALE_EPOCH");
    // Reserve the exact future Stop entry before granting an active Binding.
    // Transitioning false to true can succeed at either physical limit.
    if(!this.store.setIfAbsent)denied('STORAGE_UNSUPPORTED');
    const stopKey='perch:operator-stop:'+await pairingControlDigest(pairing)+':'+scope.workspaceId;
    if(this.installationGeneration!==installation||this.bindIntents.get(key)!==intent)denied('STALE_EPOCH');
    const fence=installation.fence(scope.expiresAt);
    if(!await this.store.setIfAbsent(stopKey,false,fence)){
      const marker=await this.store.get<unknown>(stopKey);
      if(marker===true)denied('LOCAL_STOPPED');
      if(marker!==false)denied('STORAGE_CORRUPT');
    }
    if(!samePairing(pairing,await this.pairing())||this.installationGeneration!==installation||
       this.bindIntents.get(key)!==intent)denied('STALE_EPOCH');
    fence.check();
    // Even a stolen copy of the same browser lease cannot run concurrent
    // live XPI controllers in two distinct top-level documents.
    for(const [otherKey,other] of this.sessions){
      if(otherKey===key)continue;
      if(!samePairing(other.pairing,pairing)){
        this.invalidate(otherKey);this.bindIntents.delete(otherKey);
      }else if(other.established.workspaceId===scope.workspaceId){
        // A proof's short publication validity is NOT the lease lifetime.
        // Only a freshly proved greater Epoch may replace an old document.
        if(scope.epoch<=other.established.epoch)denied(scope.epoch===other.established.epoch?"TAB_BUSY":"STALE_EPOCH");
        this.invalidate(otherKey);this.bindIntents.delete(otherKey);
      }
    }
    this.sessions.set(key,{claim:{...raw},pairing:pairingIdentity(pairing),established:scope,
      lifecycleToken:crypto.randomUUID(),generation:new LocalAuthorityGeneration()});
    return scope;
  }
  lifecycleToken(sender:ExtensionSender,established?:VerifiedStorageScope):string|undefined {
    if(!authorizeStorageSender(sender,this.extensionId))return undefined;
    const saved=this.sessions.get(sessionKey(sender));
    if(!saved||established&&saved.established!==established)return undefined;
    return saved.lifecycleToken;
  }
  unbind(sender:ExtensionSender,releaseGatewayLease=false,expectedToken?:string):Promise<void> {
    if(!authorizeStorageSender(sender,this.extensionId))return Promise.resolve();
    const key=sessionKey(sender);
    const saved=this.sessions.get(key);
    if(expectedToken!==undefined&&saved?.lifecycleToken!==expectedToken){
      const recent=this.releaseConfirmations.get(key);
      return releaseGatewayLease&&recent?.token===expectedToken?recent.confirmation:Promise.resolve();
    }
    this.bindIntents.delete(key);
    this.invalidate(key);
    // The 10s storage-scope proof cap is shorter than the gateway lease lifetime;
    // release whenever an active session is unbound on unload.
    if(!releaseGatewayLease||!saved)
      return Promise.resolve();
    const confirmation=this.confirmRelease(saved);
    this.releaseConfirmations.delete(key);
    this.releaseConfirmations.set(key,{token:saved.lifecycleToken,confirmation});
    if(this.releaseConfirmations.size>maxRetainedReleaseConfirmations)
      this.releaseConfirmations.delete(this.releaseConfirmations.keys().next().value!);
    return confirmation;
  }
  private async confirmRelease(saved:ActiveSession):Promise<void>{
    try{
      const response=await this.fetcher(saved.pairing.origin+"/api/v1/tab/release",{
        method:"POST",credentials:"omit",redirect:"error",cache:"no-store",referrerPolicy:"no-referrer",
        headers:{"Content-Type":"application/json",Accept:"application/json",
          Authorization:"Bearer "+saved.claim.leaseCredential,"Idempotency-Key":crypto.randomUUID()},
        body:JSON.stringify({workspaceId:saved.established.workspaceId,epoch:saved.established.epoch,
          tabInstanceId:saved.claim.tabInstanceId}),
        signal:AbortSignal.timeout(3000),
      });
      const acceptance=await boundedProofBody(response) as {ok?:unknown}|null;
      if(response.ok&&acceptance?.ok===true)return;
    }catch{ /* The local lease is already retired. The Gateway outcome remains unconfirmed. */ }
    throw new BrowserError('LEASE_RELEASE_UNCONFIRMED','The Gateway did not confirm release of the original lease.');
  }
  clearAll():void {
    this.installationGeneration.invalidate();
    this.installationGeneration=new LocalAuthorityGeneration();
    for(const session of this.sessions.values())session.generation.invalidate();
    this.bindIntents.clear();
    this.sessions.clear();
  }
  async current(sender:ExtensionSender):Promise<VerifiedStorageScope|null> {
    if(!authorizeStorageSender(sender,this.extensionId))denied();
    const key=sessionKey(sender);
    const saved=this.sessions.get(key);
    if(!saved)return null;
    try{
      const pairing=await this.pairing();
      if(this.sessions.get(key)!==saved||!samePairing(saved.pairing,pairing))denied("STALE_EPOCH");
      const verified=await this.verify(saved.claim,sender,pairing);
      // No earlier request or concurrent in-flight proof can authorize this
      // request. A revoked/replaced session cannot publish after an await.
      if(!samePairing(saved.pairing,await this.pairing())||
         this.sessions.get(key)!==saved||
         !sameEstablishedScope(saved.established,verified)||
         verified.expiresAt<=Date.now())denied("STALE_EPOCH");
      return verified;
    }
    catch(error){
      // Revocation, changed pairing, navigation, timeout or an unknown
      // remote result invalidates this session; never cache a failure.
      if(this.sessions.get(key)===saved){
        this.bindIntents.delete(key);
        this.invalidate(key);
      }
      throw error;
    }
  }
  /** Independent original-Grant/Operation proof using the background-owned
   * lease and approved pairing. No caller chooses a credential or endpoint.
   * A flight claim may fence one acquisition. Verification never renews it. */
  async captureCurrent(sender:ExtensionSender,raw:CaptureProof):Promise<number|null>{
    if(!authorizeStorageSender(sender,this.extensionId))return null;
    const parsed=captureProofSchema.safeParse(raw);
    if(!parsed.success)return null;
    const {scope,maxDimension,flight}=parsed.data,key=sessionKey(sender),saved=this.sessions.get(key);
    if(!saved)return null;
    const e=saved.established;
    const remaining=captureElapsedBudget(scope.deadlineMs);
    if(scope.workspaceId!==e.workspaceId||scope.connectorId!==e.connectorId||
      scope.assignmentGeneration!==e.assignmentGeneration||scope.bindingGeneration!==e.bindingGeneration||
      scope.bindingRevision!==e.bindingRevision||scope.epoch!==e.epoch||scope.tabInstanceId!==saved.claim.tabInstanceId||
      !remaining())return null;
    const abort=new AbortController();
    const timeout=setTimeout(()=>abort.abort(),Math.max(1,Math.min(10000,remaining())));
    try{
      const pairing=await this.pairing();
      const identityDigest=await digest(JSON.stringify([scope.generatorId,scope.draftId]));
      const expectedDigest=await digest(capturePermitPayload(scope,maxDimension));
      if(identityDigest!==e.nativeIdentityDigest||this.sessions.get(key)!==saved||
        !samePairing(saved.pairing,pairing)||abort.signal.aborted||!remaining())return null;
      const response=await this.fetcher(pairing.origin+"/api/v1/tab/storage-scope",{
        method:"POST",credentials:"omit",redirect:"error",cache:"no-store",signal:abort.signal,
        headers:{"Authorization":"Bearer "+saved.claim.leaseCredential,"Content-Type":"application/json"},
        body:JSON.stringify({workspaceId:saved.claim.workspaceId,epoch:saved.claim.epoch,
          tabInstanceId:saved.claim.tabInstanceId,capture:parsed.data}),
      });
      if(!response.ok)return null;
      const proof=await boundedProofBody(response) as {operationId?:unknown;digest?:unknown;expiresAt?:number;
        issuedAt?:unknown;flightId?:unknown;segmentSequence?:unknown};
      if(!samePairing(saved.pairing,await this.pairing())||this.sessions.get(key)!==saved||
        abort.signal.aborted||!remaining()||!proof||proof.operationId!==scope.operationId||proof.digest!==expectedDigest||
        !Number.isSafeInteger(proof.expiresAt)||proof.expiresAt!<=Date.now()||proof.expiresAt!>scope.deadlineMs||
        flight&&(proof.flightId!==flight.id||proof.segmentSequence!==flight.sequence||
          !segmentWindowSchema.safeParse({issuedAt:proof.issuedAt,expiresAt:proof.expiresAt}).success))return null;
      return proof.expiresAt!;
    }catch{return null;}finally{clearTimeout(timeout);}
  }
  /** A fresh fixed proof for one original Operation, not a source capability.
   * All routing and credentials come from the established background session. */
  async completionContext(sender:ExtensionSender,operationId:string) {
    if(!authorizeStorageSender(sender,this.extensionId))return null;
    const key=sessionKey(sender),saved=this.sessions.get(key);
    if(!saved)return null;
    const proof=await this.operationJournalCurrent(sender,operationId);
    if(!proof||!proof.mayProgress||this.sessions.get(key)!==saved)return null;
    return {proof,origin:saved.pairing.origin,tabInstanceId:saved.claim.tabInstanceId,
      fence:saved.generation.fence(proof.scope.expiresAt)};
  }
  async operationJournalCurrent(sender:ExtensionSender,operationId:string):Promise<VerifiedOperationJournal|null>{
    if(!authorizeStorageSender(sender,this.extensionId)||!isCanonicalUuid(operationId))return null;
    const key=sessionKey(sender),saved=this.sessions.get(key);
    if(!saved)return null;
    const abort=new AbortController(),timer=setTimeout(()=>abort.abort(),10000);
    try{
      const pairing=await this.pairing();
      if(this.sessions.get(key)!==saved||!samePairing(saved.pairing,pairing))return null;
      const response=await this.fetcher(pairing.origin+"/api/v1/tab/storage-scope",{
        method:"POST",credentials:"omit",redirect:"error",cache:"no-store",signal:abort.signal,
        headers:{"Authorization":"Bearer "+saved.claim.leaseCredential,"Content-Type":"application/json"},
        body:JSON.stringify({workspaceId:saved.claim.workspaceId,epoch:saved.claim.epoch,
          tabInstanceId:saved.claim.tabInstanceId,operationJournal:operationId}),
      });
      if(!response.ok)return null;
      const proof=await boundedProofBody(response) as Partial<VerifiedOperationJournal>&Partial<Heartbeat>;
      if(!proof||proof.operationId!==operationId||typeof proof.grantId!=="string"||!opaque.test(proof.grantId)||
        typeof proof.tool!=="string"||!/^[a-z][a-z0-9_]{0,63}$/.test(proof.tool)||
        !Number.isSafeInteger(proof.deadlineMs)||proof.deadlineMs!<1||typeof proof.mayProgress!=="boolean"||
        !Number.isSafeInteger(proof.expiresAt)||proof.expiresAt!<=Date.now()||
        !validServerScope(proof.storageScope)||!Array.isArray(proof.permissions)||
        !proof.permissions.every(p=>typeof p==="string")||proof.permissions.length>32)return null;
      if(proof.rootPublicationFenceVersion!==undefined&&proof.rootPublicationFenceVersion!==1)return null;
      const rootPublication=rootPublicationClaimSchema.safeParse(proof.rootPublication);
      if(proof.rootPublication!==undefined&&(!rootPublication.success||proof.rootPublicationFenceVersion!==1||
        rootPublication.data.operationId!==operationId||rootPublication.data.window.expiresAt>proof.deadlineMs!||
        !Number.isSafeInteger(proof.rootPublicationObservedAt)||proof.rootPublicationObservedAt!<rootPublication.data.window.issuedAt||
        proof.phase!=='RUNNING'||!proof.mayProgress||!['READ_SOURCE','WRITE_SOURCE'].every(p=>proof.permissions!.includes(p))))return null;
      const staging=proof.staging;
      if(staging!==undefined&&(!staging||proof.tool!=='write'||! /^[a-f0-9]{64}$/.test(staging.argsDigest)||
        !operationKeySchema.safeParse(staging.operationKey).success||typeof staging.recoveryOnly!=='boolean'||
        (staging.commitTransferId!==undefined&&(!isCanonicalUuid(staging.commitTransferId)||!proof.mayProgress))))return null;
      const computePublication=proof.computePublication;
      if(computePublication!==undefined&&(!computePublication||
        Object.keys(computePublication).some(key=>!['argsDigest','segment','seal','window','prestage'].includes(key))||
        !['execute_js','batch'].includes(proof.tool!)||proof.phase!=='RUNNING'||!proof.mayProgress||
        !['COMPUTE','WRITE_SOURCE'].every(p=>proof.permissions!.includes(p))||
        proof.permissions.includes('READ_SOURCE')||
        !/^[a-f0-9]{64}$/.test(computePublication.argsDigest)||
        !segmentRequestSchema.safeParse(computePublication.segment).success||
        !['read-view','source-publication'].includes(computePublication.segment.kind)||
        (computePublication.prestage!==undefined&&computePublication.prestage!==true)||
        (computePublication.seal!==undefined&&(computePublication.segment.kind!=='source-publication'||
          !stagedPublicationSealSchema.safeParse(computePublication.seal).success))||
        (computePublication.window!==undefined&&(computePublication.segment.kind!=='source-publication'||
          !segmentWindowSchema.safeParse(computePublication.window).success||computePublication.window.expiresAt>proof.deadlineMs!))))return null;
      const writePublication=proof.writePublication;
      if(writePublication!==undefined&&(!writePublication||
        Object.keys(writePublication).some(key=>!['argsDigest','segment','window','resultPublication','seal'].includes(key))||
        !['page_eval','fetch_url','fetch_generator','batch'].includes(proof.tool!)||proof.phase!=='RUNNING'||!proof.mayProgress||
        !proof.permissions!.includes('WRITE_SOURCE')||proof.permissions.includes('READ_SOURCE')||
        !/^[a-f0-9]{64}$/.test(writePublication.argsDigest)||
        (writePublication.segment!==null&&(!segmentRequestSchema.safeParse(writePublication.segment).success||
          !['preview-effect','public-get','public-post','source-publication'].includes(writePublication.segment.kind)))||
        (writePublication.resultPublication!==undefined&&writePublication.resultPublication!==true)||
        (writePublication.seal!==undefined&&(writePublication.resultPublication!==true||
          writePublication.segment?.kind!=='source-publication'||!stagedPublicationSealSchema.safeParse(writePublication.seal).success))||
        (writePublication.window!==undefined&&(writePublication.segment?.kind!=='source-publication'||
          !segmentWindowSchema.safeParse(writePublication.window).success||writePublication.window.expiresAt>proof.deadlineMs!))))return null;
      const active=proof.phase==="DISPATCHED"||proof.phase==="RUNNING";
      if((proof.argsCanonicalDigest!==undefined&&!versionedOperationDigest.test(proof.argsCanonicalDigest))||
        (proof.terminalCanonicalDigest!==undefined&&(active||!versionedOperationDigest.test(proof.terminalCanonicalDigest))))return null;
      if(active?proof.terminalDigest!==null||proof.expiresAt!>proof.deadlineMs!+(proof.mayProgress?0:600_000):
        proof.mayProgress||!["SUCCEEDED","REJECTED","CANCELLED","UNKNOWN","PARTIAL"].includes(String(proof.phase))||
        typeof proof.terminalDigest!=="string"||!/^[a-f0-9]{64}$/.test(proof.terminalDigest))return null;
      const s=proof.storageScope;
      const scope:VerifiedStorageScope={installationId:s.installationId,pairingInstanceId:pairing.pairingInstanceId,
        workspaceId:s.workspaceId,connectorId:s.connectorId,assignmentGeneration:s.assignmentGeneration,
        bindingGeneration:s.bindingGeneration,bindingRevision:s.bindingRevision,epoch:s.epoch,
        nativeIdentityDigest:await digest(JSON.stringify([s.generatorId,s.draftId])),
        permissions:proof.permissions,expiresAt:Math.min(proof.expiresAt!,Date.now()+5000),
        ...(proof.rootPublicationFenceVersion===1?{rootPublicationFenceVersion:1}:{}),
        tabId:sender.tab!.id!,documentId:sender.documentId!};
      if(!sameEstablishedScope(saved.established,scope)||!samePairing(saved.pairing,await this.pairing())||
        this.sessions.get(key)!==saved||abort.signal.aborted||scope.expiresAt<=Date.now())return null;
      return {scope,operationId,grantId:proof.grantId,phase:proof.phase!,mayProgress:proof.mayProgress,tool:proof.tool,
        deadlineMs:proof.deadlineMs!,terminalDigest:proof.terminalDigest!,...(staging?{staging}:{}),
        ...(proof.argsCanonicalDigest?{argsCanonicalDigest:proof.argsCanonicalDigest}:{}),
        ...(proof.terminalCanonicalDigest?{terminalCanonicalDigest:proof.terminalCanonicalDigest}:{}),
        ...(computePublication?{computePublication}:{}),...(writePublication?{writePublication}:{}),
        ...(rootPublication.success?{rootPublication:rootPublication.data,rootPublicationObservedAt:proof.rootPublicationObservedAt}:{})};
    }catch{return null;}finally{clearTimeout(timer);}
  }
  private async verify(claim:ClaimedLease,sender:ExtensionSender,pairing:VerifiedPairing):Promise<VerifiedStorageScope>{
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
        const traceId=isCanonicalUuid(row.traceId)?row.traceId:undefined;
        return fail(code,traceId);
      }
      result=body as Heartbeat;
    }catch(error){if(error instanceof BrowserError)throw error;return fail(abort.signal.aborted?"SCOPE_FETCH_TIMEOUT":"SCOPE_FETCH_FAILED");}
    finally{clearTimeout(timeout);}
    if(!result||!validServerScope(result.storageScope)||result.rootPublicationFenceVersion!==undefined&&result.rootPublicationFenceVersion!==1)
      return fail("SCOPE_RESPONSE_INVALID");
    if(result.storageScope.workspaceId!==claim.workspaceId)return fail("SCOPE_WORKSPACE_MISMATCH");
    if(result.storageScope.epoch!==claim.epoch)return fail("STALE_EPOCH");
    if(result.storageScope.bindingRevision!==claim.bindingRevision)return fail("SCOPE_BINDING_MISMATCH");
    if(result.storageScope.installationId!==pairing.browserInstallationId)return fail("SCOPE_INSTALLATION_MISMATCH");
    if(!Number.isSafeInteger(result.expiresAt)||result.expiresAt<=Date.now())return fail("SCOPE_EXPIRED");
    if(!Array.isArray(result.permissions)||!result.permissions.every(x=>typeof x==="string"))
      return fail("SCOPE_RESPONSE_INVALID");
    const s=result.storageScope;
    return {
      installationId:s.installationId,pairingInstanceId:pairing.pairingInstanceId,workspaceId:s.workspaceId,
      connectorId:s.connectorId,assignmentGeneration:s.assignmentGeneration,
      bindingGeneration:s.bindingGeneration,bindingRevision:s.bindingRevision,
      epoch:s.epoch,nativeIdentityDigest:await digest(JSON.stringify([
        s.generatorId,s.draftId])),
      permissions:result.permissions,
      ...(result.rootPublicationFenceVersion===1?{rootPublicationFenceVersion:1}:{}),
      expiresAt:Math.min(result.expiresAt,Date.now()+10000),
      tabId:sender.tab!.id!,documentId:sender.documentId!,
    };
  }
}
