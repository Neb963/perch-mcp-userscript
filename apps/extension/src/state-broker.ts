import {backupSigningProof,type BackupProof} from './backup-signing.js';
import { BrowserError, base64ToBytes, bytesToBase64, canonicalPath, digest, utf8, type BindingCurrentRange, type BindingCurrentRangeRequest,
  type BindingManifestPage, type BindingManifestRequest, type BindingRangeRequest, type BindingRangeResult, type KeyValueStore } from "./native-types.js";
import { FirefoxIndexedDbStore, encodedEntryBytes } from "./indexeddb-store.js";
import { combineTransactionFences,withTransactionFence, type LocalAuthorityGeneration, type TransactionFence } from "./local-authority.js";
import { classifyScopedKey, filterScopedKeys, historicalFenceEpoch, type VerifiedStorageScope, type VerifiedOperationJournal } from "./storage-scope.js";
import { journalKey,journalOperationId,operationDigestMatches,validateJournalRead,validateJournalWrite } from "./operation-journal-access.js";
import { SCOPE_CHANNEL, LEASE_LIFECYCLE_CHANNEL, COMPLETION_CHANNEL } from "./protocol.js";
import { executePrivateStaging } from "./private-staging.js";
import { pinPublicationWindow, RestrictedPrivateCompute } from "./private-compute.js";
import { RestrictedPrivateWrite } from "./private-write.js";
import { BoundObjectStore,encodeBindingRootPointer,reconstructBindingStage,prepareBindingStagePublishing,type StagingRoot } from "./binding-storage.js";
import { BindingStageAssemblies,planBindingStage,stageDeltaPages,validStageCommand } from './binding-stage-delta.js';
import {bindingRootPage,decodeBindingRootPage,isBindingRootKey,validBindingRootPageRequest,
  type BindingRootPageRequest} from './binding-root-pages.js';
import {StorageQuotaError,type BindingPhysicalCapacity} from './binding-physical-usage.js';
import { StorageProofError, type ClaimedLease } from "./storage-lease-authority.js";
import {physicalLocalKey,logicalLocalKey,
 type VerifiedAliasRoot} from "./storage-compat-keys.js";
import type { WorkspaceTransitionReceipt } from './editor-manager.js';
import {isCanonicalUuid,isRetainedUuidText} from '../../../packages/contracts/src/uuid.js';
import {completionRegistrationSchema,rootPublicationClaimSchema,type RootPublicationClaim} from '../../../packages/contracts/src/operations-v2.js';
import {encodeTarget} from '../../../packages/contracts/src/target.js';
import {checkTransfer,chunkBytes,maxFileBytes,transferDeadlineFence,type Transfer} from './transfer-state.js';
import {captureElapsedDeadline} from '../../../packages/contracts/src/canonical-operation.js';
import {fileListingSelector,filesystemV2Schemas} from '../../../packages/contracts/src/filesystem-v2.js';

/** Narrow extension-internal storage message contract. No arbitrary browser
 * or page API dispatch, no code execution, no screenshot and no external RPC.
 * This module must be installed ONLY in the extension background context.
 */
const REQUEST_TYPE = "PERCH_EXTENSION_STORE_V1";
/** Operator identity and activation metadata must never enter content lists. */
const PRIVATE_KEY_PREFIX = "perch:extension:";
const PRIVATE_INSTALLATION_ID = "perch:installation-id";
const BINDING_DATA_PREFIX = "perch:binding-v2:";
const BACKUP_SIGNING_PREFIX = "perch:backup-signing-key:";
/** Administrative idempotency receipts are the only pre-Binding storage
 * exception. They contain intent metadata, never source or credentials.
 * An independent privileged pairing authority supplies the exact prefix.
 */
const TRANSITION_PREFIX='perch:manager-transition:';
const TRANSITION_CONTROL_KEY='perch:control:workspace-transition';
const TRANSITION_ACTIONS=new Set(['assign','detach','rebind','transfer','unassign']);
export type TransitionControl = {action:'list'}|{action:'retain';receipt:WorkspaceTransitionReceipt}|{action:'retire';id:string};
function transitionReceipt(value:unknown):value is WorkspaceTransitionReceipt {
  if(!value||typeof value!=='object'||Array.isArray(value))return false;
  const row=value as Record<string,unknown>;
  return Object.keys(row).sort().join(',')==='action,key,workspaceId'&&
    typeof row.action==='string'&&TRANSITION_ACTIONS.has(row.action)&&
    isCanonicalUuid(row.key,4)&&
    typeof row.workspaceId==='string'&&/^[A-Za-z0-9_-]{1,128}$/.test(row.workspaceId);
}
function transitionControl(value:unknown):value is TransitionControl&{scopeDigest:string}{
  if(!value||typeof value!=='object'||Array.isArray(value))return false;
  const row=value as Record<string,unknown>;
  if(typeof row.scopeDigest!=='string'||!/^[a-f0-9]{64}$/.test(row.scopeDigest))return false;
  const keys=Object.keys(row).sort().join(',');
  switch(row.action){
    case 'list':return keys==='action,scopeDigest';
    case 'retain':return keys==='action,receipt,scopeDigest'&&transitionReceipt(row.receipt);
    case 'retire':return keys==='action,id,scopeDigest'&&isCanonicalUuid(row.id,4);
    default:return false;
  }
}
/** Operator stop markers are pairing-owned boolean control metadata, not
 * Connector state. They must be readable before a lease and after Stop.
 * They are not enumerable and cannot carry source, credentials or journals.
 */
const STOP_CONTROL_KEY='perch:control:workspace-stop';
const STOP_MARKER_PREFIX='perch:operator-stop:';
const LEGACY_STOP_PREFIX='perch:autoconnect-stop:';
export type WorkspaceStopAction='read'|'stop'|'clear';
interface StopControlRequest {scopeDigest:string;workspaceId:string;action:WorkspaceStopAction}
function stopControl(value:unknown):value is StopControlRequest {
  if(!value||typeof value!=='object'||Array.isArray(value))return false;
  const row=value as Record<string,unknown>;
  return Object.keys(row).sort().join(',')==='action,scopeDigest,workspaceId'&&
    typeof row.scopeDigest==='string'&&/^[a-f0-9]{64}$/.test(row.scopeDigest)&&
    typeof row.workspaceId==='string'&&/^[A-Za-z0-9_-]{1,128}$/.test(row.workspaceId)&&
    (row.action==='read'||row.action==='stop'||row.action==='clear');
}

/** A privileged active-document proof alone cannot grant access to state
 * explicitly stamped with a DIFFERENT extension installation identity.
 * This is a narrower fence, not a substitute for Connector/Workspace/Grant
 * ACLs required for strict extension storage isolation.
 */
export function ownedInstallationKey(key:string,installationId:string|undefined):boolean {
  if(key.startsWith(BINDING_DATA_PREFIX))
    return !!installationId && key.startsWith(BINDING_DATA_PREFIX+installationId+":");
  if(key.startsWith(BACKUP_SIGNING_PREFIX))
    return !!installationId && key===BACKUP_SIGNING_PREFIX+installationId;
  return true; // Other keys still require independent app scope authorization.
}
const MAX_MESSAGE_BYTES = 384 * 1024;
const MAX_RESULT_BYTES = 384 * 1024;
const MAX_LIST_PAGE_BYTES = 256 * 1024;
const MAX_LIST_KEYS = 4096;
const MAX_LIST_PAGES = 64;
const LIST_CURSOR = /^([a-f0-9]{64})\.([1-9][0-9]{0,3})$/;
export interface ExtensionSender {
  id?: string;
  frameId?: number;
  documentId?: string;
  documentLifecycle?: string;
  url?: string;
  origin?: string;
  tab?: { id?: number; url?: string };
}
export type StorageOperation = "operator_stop" | "operator_transition" | "backup_proof" | "publish_root" | "stage_root" | "read_root_page" | "read_range" | "snapshot_manifest" | "check_binding_room" | "compute_private" | "stage_write" | "write_private" | "journal_get" | "journal_set" | "get" | "set" | "delete" | "list" | "prune_checkpoints" | "pin_checkpoint" | "collect_orphans" | "prune_operations" | "prune_transfers";
const VALUE_OPERATIONS=new Set<StorageOperation>(['operator_stop','operator_transition','backup_proof','publish_root','stage_root','read_root_page','read_range','snapshot_manifest',
  'check_binding_room','compute_private','stage_write','write_private','set','journal_set','pin_checkpoint']);
export interface StateRequest {
  type: typeof REQUEST_TYPE;
  requestId: string;
  op: StorageOperation;
  key?: string;
  value?: unknown;
  scopeRequired?: true;
  cursor?: string;
}
export type StateResponse =
  | { ok: true; requestId: string; found?: boolean; value?: unknown; keys?: string[]; nextCursor?: string | null; removed?: number }
  | { ok: false; requestId: string; code: string; quotaScope?:StorageQuotaError['scope'] };
export interface LeaseLifecyclePort {
  postMessage(message: unknown): void;
  disconnect(): void;
  onMessage: { addListener(listener:(message:unknown)=>void):void };
  onDisconnect: { addListener(listener: () => void): void };
}
export interface ExtensionRuntime {
  id: string;
  onMessage: {
    addListener(callback: (message: unknown, sender: ExtensionSender) =>
      Promise<unknown> | undefined): void;
  };
  sendMessage(message: unknown): Promise<unknown>;
  connect?(connectInfo: { name: string }): LeaseLifecyclePort;
}
function validPageUrl(value: string | undefined): boolean {
  if (typeof value !== "string" || value.length > 2048) return false;
  try {
    const url = new URL(value);
    if (url.origin !== "https://perchance.org" || url.username || url.password ||
        url.port || url.pathname.includes("%")) return false;
    return !/^\/(?:ai-agent|upload|login|signup)(?:\/|$)/.test(url.pathname);
  } catch { return false; }
}
/** Fail closed on wrong extension, frame, document or navigation. Firefox 153
 * added documentId to extension messaging; manifest must require >=153.
 */
export function authorizeStorageSender(sender: ExtensionSender, extensionId: string): boolean {
  return sender.id === extensionId &&
    sender.frameId === 0 &&
    typeof sender.documentId === "string" && sender.documentId.length >= 8 &&
    sender.documentId.length <= 128 &&
    (sender.documentLifecycle === undefined || sender.documentLifecycle === "active") &&
    Number.isSafeInteger(sender.tab?.id) && (sender.tab?.id ?? -1) >= 0 &&
    validPageUrl(sender.url) && validPageUrl(sender.tab?.url) &&
    new URL(sender.url!).pathname === new URL(sender.tab!.url!).pathname &&
    new URL(sender.url!).search === new URL(sender.tab!.url!).search &&
    new URL(sender.url!).hash === new URL(sender.tab!.url!).hash &&
    (sender.origin === undefined || sender.origin === "https://perchance.org");
}
interface PinRequest {ownerEpoch:number;id:string;pinned:boolean}
function validPinRequest(value:unknown):value is PinRequest{
  if(!value||typeof value!=="object"||Array.isArray(value))return false;
  const row=value as Record<string,unknown>;
  return Object.keys(row).sort().join(",")==="id,ownerEpoch,pinned"&&
    typeof row.ownerEpoch==="number"&&Number.isSafeInteger(row.ownerEpoch)&&row.ownerEpoch>0&&
    isCanonicalUuid(row.id,4)&&typeof row.pinned==="boolean";
}
interface RoomRequest {additionalBytes:number;additionalRecords:number;maxBytes:number}
function validRoomRequest(value:unknown):value is RoomRequest{
  if(!value||typeof value!=="object"||Array.isArray(value))return false;
  const row=value as Record<string,unknown>;
  return Object.keys(row).sort().join(",")==="additionalBytes,additionalRecords,maxBytes"&&
    typeof row.additionalBytes==="number"&&Number.isSafeInteger(row.additionalBytes)&&row.additionalBytes>=0&&row.additionalBytes<=64*1024*1024&&
    typeof row.additionalRecords==="number"&&Number.isSafeInteger(row.additionalRecords)&&row.additionalRecords>=0&&row.additionalRecords<=4096&&
    typeof row.maxBytes==="number"&&Number.isSafeInteger(row.maxBytes)&&row.maxBytes>0&&row.maxBytes<=64*1024*1024;
}
interface RootPublicationRequest {name:string;stageId:string;digest:string;claim?:RootPublicationClaim;transferId?:string}
function validRootPublication(value:unknown):value is RootPublicationRequest{
  if(!value||typeof value!=="object"||Array.isArray(value))return false;
  const row=value as Record<string,unknown>;
  return Object.keys(row).every(key=>['digest','name','stageId','claim','transferId'].includes(key))&&
    typeof row.name==="string"&&row.name.length>0&&row.name.length<=96&&
    isCanonicalUuid(row.stageId,4)&&
    typeof row.digest==="string"&&/^[a-f0-9]{64}$/.test(row.digest)&&
    (row.claim===undefined||rootPublicationClaimSchema.safeParse(row.claim).success)&&
    (row.transferId===undefined||isCanonicalUuid(row.transferId));
}
function bindingLocalPath(value:unknown):value is string{
  if(typeof value!=='string'||value.length>512||!['scratch/','imports/'].some(prefix=>value.startsWith(prefix)))return false;
  try{return canonicalPath(value)===value;}catch{return false;}
}
const manifestDigestPattern=/^v1:[a-f0-9]{64}$/;
const localRevisionPattern=/^(?:0|[1-9][0-9]{0,15}):[a-f0-9]{64}$/;
const rangeFileErrors=new Set(['FILE_NOT_FOUND','INVALID_INPUT','STALE_REVISION']);
function validReadRange(value:unknown):value is BindingRangeRequest|BindingCurrentRangeRequest{
  if(!value||typeof value!=='object'||Array.isArray(value))return false;
  const row=value as Record<string,unknown>;
  if(Object.keys(row).some(key=>!['operationId','path','offset','length','manifestDigest','ifSha256','direct','expectedLocalRevision'].includes(key))||
    !isCanonicalUuid(row.operationId)||
    !bindingLocalPath(row.path)||
    typeof row.offset!=='number'||!Number.isSafeInteger(row.offset)||row.offset<0||row.offset>maxFileBytes||
    typeof row.length!=='number'||!Number.isSafeInteger(row.length)||row.length<1||row.length>chunkBytes||
    (row.manifestDigest!==undefined||row.direct!==true)&&
      (typeof row.manifestDigest!=='string'||!manifestDigestPattern.test(row.manifestDigest))||
    row.direct!==undefined&&row.direct!==true||
    row.expectedLocalRevision!==undefined&&(row.direct!==true||typeof row.expectedLocalRevision!=='string'||
      !localRevisionPattern.test(row.expectedLocalRevision))||
    row.ifSha256!==undefined&&(typeof row.ifSha256!=='string'||!(/^[a-f0-9]{64}$/.test(row.ifSha256))))return false;
  return true;
}
function verifiedLocalRevision(value:unknown):value is BindingCurrentRange['revision']{
  if(!value||typeof value!=='object')return false;
  const row=value as Record<string,unknown>;
  return row.verified===true&&typeof row.value==='string'&&localRevisionPattern.test(row.value);
}
function decodeBindingPage(value:unknown,request:Pick<BindingRangeRequest,'offset'|'length'|'ifSha256'>):BindingRangeResult{
  const row=value as {data?:unknown;sha256?:unknown;totalBytes?:unknown}|null;
  if(!row||typeof row.data!=='string'||row.data.length>4*Math.ceil(request.length/3)||
    typeof row.sha256!=='string'||!/^[a-f0-9]{64}$/.test(row.sha256)||request.ifSha256&&row.sha256!==request.ifSha256||
    typeof row.totalBytes!=='number'||!Number.isSafeInteger(row.totalBytes)||row.totalBytes<request.offset||row.totalBytes>maxFileBytes)
    throw new BrowserError('STORAGE_CORRUPT','The Binding range acknowledgement is invalid.');
  const bytes=base64ToBytes(row.data);
  if(bytes.length!==Math.min(request.length,row.totalBytes-request.offset)||bytesToBase64(bytes)!==row.data)
    throw new BrowserError('STORAGE_CORRUPT','The Binding range bytes differ from the original acknowledgement.');
  return {bytes,sha256:row.sha256,totalBytes:row.totalBytes};
}
const manifestQuery=filesystemV2Schemas.list_files.omit({cursor:true});
function validManifestRequest(value:unknown):value is BindingManifestRequest{
  if(!value||typeof value!=='object'||Array.isArray(value))return false;
  const row=value as Record<string,unknown>;
  if(Object.keys(row).some(key=>key!=='operationId'&&key!=='query'&&key!=='after')||!isCanonicalUuid(row.operationId)||
    typeof row.after!=='string'||row.after.length>512||!manifestQuery.safeParse(row.query).success)return false;
  try{return row.after===''||canonicalPath(row.after)===row.after;}catch{return false;}
}
function validBackupRequest(value:unknown):value is {digest:string;signature?:string}{
  if(!value||typeof value!=='object'||Array.isArray(value))return false;
  const row=value as Record<string,unknown>;
  return Object.keys(row).every(key=>key==='digest'||key==='signature')&&
    typeof row.digest==='string'&&/^[a-f0-9]{64}$/.test(row.digest)&&
    (!hasOwn(row,'signature')||typeof row.signature==='string'&&/^[A-Za-z0-9+/]{43}=$/.test(row.signature));
}
function hasOwn(value: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(value,key);
}
export function parseStateRequest(value: unknown): StateRequest {
  const invalid = () => new BrowserError("INVALID_INPUT", "Invalid extension storage message.");
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw invalid();
  const row=value as Record<string,unknown>;
  if (row.type!==REQUEST_TYPE || !isCanonicalUuid(row.requestId,4) ||
      !["operator_stop","operator_transition","backup_proof","publish_root","stage_root","read_root_page","read_range","snapshot_manifest","check_binding_room","compute_private","stage_write","write_private","journal_get","journal_set","get","set","delete","list","prune_checkpoints","pin_checkpoint","collect_orphans","prune_operations","prune_transfers"].includes(String(row.op)))
    throw invalid();
  const op=row.op as StorageOperation;
  const valueOp=VALUE_OPERATIONS.has(op);
  const allowed=valueOp ? ["type","requestId","op","key","value"] :
    op==="list" ? ["type","requestId","op","scopeRequired","cursor"] :
      op==="prune_checkpoints"||op==="collect_orphans"||op==="prune_operations"||op==="prune_transfers" ? ["type","requestId","op","key"] :
      ["type","requestId","op","key"];
  if (Object.keys(row).some(key=>!allowed.includes(key))) throw invalid();
  if (op==="list") {
    if (hasOwn(row,"key") || hasOwn(row,"value") ||
       (hasOwn(row,"scopeRequired")&&row.scopeRequired!==true)||
       (hasOwn(row,"cursor")&&(typeof row.cursor!=="string"||!LIST_CURSOR.test(row.cursor))))throw invalid();
  } else {
    if (typeof row.key!=="string") throw invalid();
    encodedEntryBytes(row.key,null); // bound and namespace-check the key
    if(valueOp!==hasOwn(row,"value"))throw invalid();
    if(op==='operator_stop'&&(row.key!==STOP_CONTROL_KEY||!stopControl(row.value)))throw invalid();
    if(op==='operator_transition'&&(row.key!==TRANSITION_CONTROL_KEY||!transitionControl(row.value)))throw invalid();
    if(op==="pin_checkpoint"&&!validPinRequest(row.value))throw invalid();
    if(op==="check_binding_room"&&!validRoomRequest(row.value))throw invalid();
    if(op==="publish_root"&&!validRootPublication(row.value))throw invalid();
    if(op==='stage_root'&&!validStageCommand(row.value))throw invalid();
    if(op==='read_root_page'&&(!isBindingRootKey(row.key)||!validBindingRootPageRequest(row.value)))throw invalid();
    if(op==='read_range'&&!validReadRange(row.value))throw invalid();
    if(op==='snapshot_manifest'&&!validManifestRequest(row.value))throw invalid();
    if(op==="backup_proof"&&!validBackupRequest(row.value))throw invalid();
  }
  let json: string | undefined;
  try { json=JSON.stringify(row); } catch { throw invalid(); }
  if (!json || new TextEncoder().encode(json).byteLength>MAX_MESSAGE_BYTES)
    throw new BrowserError("LIMIT_EXCEEDED", "Extension storage message exceeds transport cap.");
  return row as unknown as StateRequest;
}
/** Fixed-method handler: no reusable privileged method name/args switch.
 * The caller's sender identity is supplied by the browser, not request JSON.
 */
/** Mandatory fresh authorization hook. The real XPI must bind each key to
 * currently permitted Connector/Workspace/Binding/Epoch and browser document.
 * The broker has no fallback "permit all" path.
 */
export type StateAuthorization = (
  sender: ExtensionSender, request: StateRequest,
) => Promise<boolean>;
export type CurrentStorageScope = (sender: ExtensionSender) =>
  Promise<VerifiedStorageScope | null>;
/** Background-derived approved pairing prefix; null means no authority. */
export type OperatorReceiptPrefix = () => Promise<string|null>;
export type CurrentOperationJournal = (sender:ExtensionSender,operationId:string)=>Promise<VerifiedOperationJournal|null>;
/** Compare only immutable authority and current rights, never untrusted keys.
 * A browser document switch or loss of either lease invalidates the response.
 */
function sameStorageAuthority(a:VerifiedStorageScope|null,b:VerifiedStorageScope|null):boolean {
  if(!a||!b)return a===b;
  const fields=(["installationId","pairingInstanceId","workspaceId","connectorId",
    "assignmentGeneration","bindingGeneration","bindingRevision","epoch",
    "nativeIdentityDigest","tabId","documentId","rootPublicationFenceVersion"] as const);
  return fields.every(key=>a[key]===b[key]) &&
    b.expiresAt>Date.now() &&
    [...a.permissions].sort().join(",")===[...b.permissions].sort().join(",");
}
export function installExtensionStateBroker(runtime: ExtensionRuntime,
    store: KeyValueStore, authorize: StateAuthorization,
    currentScope: CurrentStorageScope,
    operatorReceiptPrefix: OperatorReceiptPrefix=async()=>null,
    operationJournal:CurrentOperationJournal=async()=>null,
    mutationAuthority?:(sender:ExtensionSender)=>{installation:LocalAuthorityGeneration;session?:LocalAuthorityGeneration}): void {
  const stagingWriters=new Set<string>();
  const rootAssemblies=new BindingStageAssemblies();
  const privateCompute=new RestrictedPrivateCompute(store);
  const privateWrite=new RestrictedPrivateWrite(store);
  let transitionBusy=false;
  runtime.onMessage.addListener((message,sender) => {
    if (!message || typeof message!=="object" || Array.isArray(message) ||
        (message as {type?:unknown}).type!==REQUEST_TYPE) return undefined;
    const rid=(message as {requestId?:unknown}).requestId;
    const requestId=isCanonicalUuid(rid,4)
      ? rid : "00000000-0000-0000-0000-000000000000";
    if (!authorizeStorageSender(sender,runtime.id))
      return Promise.resolve({ok:false,requestId,code:"SENDER_DENIED"});
    return (async (): Promise<StateResponse> => {
      try {
        const req=parseStateRequest(message);
        const generation=mutationAuthority?.(sender);
        if (!(await authorize(sender,req)))
          return {ok:false,requestId:req.requestId,code:"SCOPE_DENIED"};
        // Read the authoritative extension-owned identity, never an identity
        // claimed inside a page-origin or content message. Missing/corrupt
        // identity must not expose historical foreign-installation data.
        const key=req.key??"";
        if(req.op==='read_range'||req.op==='snapshot_manifest'){
          const range=req.op==='read_range'&&validReadRange(req.value)?req.value:null;
          const listing=req.op==='snapshot_manifest'&&validManifestRequest(req.value)?req.value:null;
          const operationId=range?.operationId??listing?.operationId;
          if(!operationId)throw new BrowserError('INVALID_INPUT','Expected an exact Binding read command.');
          const denied=()=>new BrowserError('SCOPE_DENIED','The original read Operation is unavailable.');
          const readAuthority=async()=>{
            const proof=await operationJournal(sender,operationId);
            if(!proof||proof.operationId!==operationId||proof.phase!=='RUNNING'||!proof.mayProgress||
              (proof.tool!=='batch'&&proof.tool!==(range?'read':'list_files'))||!proof.scope.permissions.includes('READ_SOURCE')||
              !isCanonicalUuid(proof.scope.installationId,4)||proof.scope.expiresAt<=Date.now()||
              await store.get(PRIVATE_INSTALLATION_ID)!==proof.scope.installationId||!(await authorize(sender,req)))throw denied();
            return proof;
          };
          if(generation&&!generation.session)throw new BrowserError('SCOPE_UNBOUND','The original read Binding is unavailable.');
          const original=await readAuthority();
          const expired=captureElapsedDeadline(Math.min(original.deadlineMs,original.scope.expiresAt));
          const {installationId,workspaceId,assignmentGeneration,bindingGeneration,nativeIdentityDigest,epoch}=original.scope;
          const bindingPrefix=['perch','binding-v2',installationId,workspaceId,assignmentGeneration,bindingGeneration,nativeIdentityDigest].join(':');
          const epochPrefix=bindingPrefix+':epoch:'+epoch;
          if(key!==epochPrefix)throw new BrowserError('STALE_EPOCH','The requested read belongs to a different Binding or Epoch.');
          const originalFence=generation?.session?.fence(original.scope.expiresAt);
          originalFence?.check();
          if(expired())throw denied();
          const objects=new BoundObjectStore(store,{bindingPrefix,epochPrefix,epoch,readOnly:true,assertCurrent:()=>undefined},64*1024*1024);
          const view=await objects.localView();
          let value:unknown=null;
          if(range){
            const direct='direct' in range;
            if((!direct||range.manifestDigest!==undefined)&&view.manifestDigest!==range.manifestDigest)
              throw new BrowserError('STALE_REVISION','The original range manifest is unavailable.');
            if(direct&&range.expectedLocalRevision&&range.expectedLocalRevision!==view.revision.value)
              throw new BrowserError('STALE_REVISION','Private file revision changed.');
            if(view.manifestDigest){
              await view.verifyManifest();
              let file:unknown;
              try{
                const page=await view.readRange(range.path,range.offset,range.length,range.ifSha256);
                file={data:bytesToBase64(page.bytes),sha256:page.sha256,totalBytes:page.totalBytes};
              }catch(error){
                if(!direct||!(error instanceof BrowserError)||!rangeFileErrors.has(error.code))throw error;
                file={error:{code:error.code,message:error.message}};
              }
              value=direct?{manifestDigest:view.manifestDigest,revision:view.revision,file}:file;
            }
          }else if(listing&&view.manifestDigest){
            await view.verifyManifest();
            const matches=fileListingSelector(listing.query,listing.after);
            value={manifestDigest:view.manifestDigest,revision:view.revision,
              afterExists:listing.after===''||view.files.some(file=>file.path===listing.after),
              files:view.files.filter(file=>matches(file.path)).sort((a,b)=>a.path<b.path?-1:a.path>b.path?1:0)
                .slice(0,(listing.query.limit??100)+1)} satisfies BindingManifestPage;
          }
          originalFence?.check();
          const now=await readAuthority();
          if(!sameStorageAuthority(original.scope,now.scope)||now.grantId!==original.grantId||
            now.tool!==original.tool||now.deadlineMs!==original.deadlineMs)throw denied();
          const current=await store.get(epochPrefix+':root:local');
          if(!view.matchesRoot(current))
            throw new BrowserError('STALE_REVISION','The Binding manifest changed during verification.');
          if(expired()||now.scope.expiresAt<=Date.now())throw denied();
          originalFence?.check();
          generation?.session?.fence(now.scope.expiresAt).check();
          return {ok:true,requestId,value};
        }
        if(req.op==='operator_stop'||req.op==='operator_transition'){
          const command=req.value as StopControlRequest|(TransitionControl&{scopeDigest:string});
          const expected=TRANSITION_PREFIX+command.scopeDigest+':';
          const prefix=await operatorReceiptPrefix();
          if(!prefix)throw new BrowserError('PAIRING_APPROVAL_REQUIRED','Approve the active pairing before accessing Workspace controls.');
          if(prefix!==expected)throw new BrowserError('SCOPE_DENIED','Workspace control requires the exact approved pairing.');
          const fence=generation?.installation.fence();
          const scoped=withTransactionFence(store,fence?()=>fence:undefined);
          const verify=async(mutated:boolean)=>{
            try{
              if(expected!==await operatorReceiptPrefix()||!await authorize(sender,req))throw Error('authority changed');
              fence?.check();
            }catch{
              throw new BrowserError(mutated?'STORAGE_EFFECT_UNKNOWN':'SCOPE_DENIED','Workspace control authority changed.');
            }
          };
          await verify(false);
          if(!('workspaceId' in command)){
            if(command.action==='list'){
              const keys=(await store.list()).filter(key=>key.startsWith(prefix)).sort();
              if(keys.length>100)throw new BrowserError('STORAGE_CORRUPT','Retained Workspace transitions exceed their bound.');
              const receipts:WorkspaceTransitionReceipt[]=[];
              for(const key of keys){
                const receipt=await store.get(key);
                if(!transitionReceipt(receipt)||key!==prefix+receipt.key)
                  throw new BrowserError('STORAGE_CORRUPT','An original Workspace transition requires recovery.');
                receipts.push(receipt);
              }
              await verify(false);
              return {ok:true,requestId,value:receipts};
            }
            if(transitionBusy)throw new BrowserError('NATIVE_CONFLICT','Another Workspace transition record is settling.');
            transitionBusy=true;
            try{
              const key=prefix+(command.action==='retain'?command.receipt.key:command.id);
              const original=await store.get(key);
              if(original!==undefined&&(!transitionReceipt(original)||key!==prefix+original.key))
                throw new BrowserError('STORAGE_CORRUPT','An original Workspace transition requires recovery.');
              if(command.action==='retain'){
                if(original!==undefined){
                  if(original.workspaceId!==command.receipt.workspaceId||original.action!==command.receipt.action)
                    throw new BrowserError('STALE_REVISION','The original Workspace transition has a different scope.');
                  await verify(false);
                  return {ok:true,requestId};
                }
                const count=(await store.list()).filter(key=>key.startsWith(prefix)).length;
                if(count>=100)throw new BrowserError('STORAGE_QUOTA','Retained Workspace transitions are full.');
                if(!scoped.setIfAbsent)throw new BrowserError('STORAGE_UNSUPPORTED','Atomic Workspace transition retention is unavailable.');
                await verify(false);
                if(!await scoped.setIfAbsent(key,command.receipt))
                  throw new BrowserError('STALE_REVISION','A competing Workspace transition record was retained.');
              }else{
                await verify(false);
                if(original===undefined)return {ok:true,requestId};
                if(store.compareAndDelete){
                  if(!await store.compareAndDelete(key,original,fence))
                    throw new BrowserError('STALE_REVISION','The original Workspace transition changed.');
                }else await scoped.delete(key);
              }
              await verify(true);
              return {ok:true,requestId};
            }finally{transitionBusy=false;}
          }
          const marker=STOP_MARKER_PREFIX+command.scopeDigest+':'+command.workspaceId;
          const legacy=LEGACY_STOP_PREFIX+command.workspaceId;
          if(command.action==='read'){
            const stopped=await store.get(marker)===true||await store.get(legacy)===true;
            await verify(false);
            return {ok:true,requestId,value:stopped};
          }
          if(command.action==='stop')await scoped.set(marker,true);
          else{
            await scoped.delete(legacy);
            await verify(true);
            await scoped.delete(marker);
          }
          await verify(true);
          return {ok:true,requestId};
        }
        if(['perch:pairing','perch:suggested-origin','perch:transport-failures-v1'].includes(key)||
            key.startsWith(STOP_MARKER_PREFIX)||key.startsWith(LEGACY_STOP_PREFIX)||key.startsWith(TRANSITION_PREFIX))
          return {ok:false,requestId,code:'SCOPE_DENIED'};
        if(req.op==="compute_private"||req.op==="stage_write"||req.op==="write_private"||req.op==="journal_get"||req.op==="journal_set"){
          const id=journalOperationId(key);
          if(!id)return {ok:false,requestId,code:"SCOPE_DENIED"};
          const proof=await operationJournal(sender,id);
          if(!proof){
            // Only a missing established lease may request the client's one
            // explicit background-restart bind. A denied original Grant cannot.
            return {ok:false,requestId,code:await currentScope(sender)?"SCOPE_DENIED":"SCOPE_UNBOUND"};
          }
          const sameProof=(next:VerifiedOperationJournal|null)=>!!next&&
            // The original proof is only the immutable identity baseline.
            // Each potentially long publication boundary independently fetches a
            // fresh, unexpired proof; it never spends the earlier proof again.
            sameStorageAuthority(proof.scope,next.scope)&&proof.operationId===next.operationId&&
            proof.grantId===next.grantId&&proof.phase===next.phase&&proof.mayProgress===next.mayProgress&&proof.tool===next.tool&&
            proof.deadlineMs===next.deadlineMs&&proof.terminalDigest===next.terminalDigest&&
            proof.terminalCanonicalDigest===next.terminalCanonicalDigest&&proof.argsCanonicalDigest===next.argsCanonicalDigest&&
            JSON.stringify(proof.staging)===JSON.stringify(next.staging)&&
            (req.op!=="compute_private"||JSON.stringify(proof.computePublication)===JSON.stringify(next.computePublication))&&
            (req.op!=="write_private"||JSON.stringify(proof.writePublication)===JSON.stringify(next.writePublication));
          const session=generation?.session;
          let requestFence=session?.fence(proof.scope.expiresAt);
          const verify=async(mutated:boolean)=>{
            try{
              if(!(await authorize(sender,req)))throw Error("authority");
              const next=await operationJournal(sender,id);
              if(!next||!sameProof(next)||
                await store.get(PRIVATE_INSTALLATION_ID)!==proof.scope.installationId||!(await authorize(sender,req)))throw Error("authority");
              if(next.scope.expiresAt<=Date.now())throw Error("authority");
              const freshFence=session?.fence(next.scope.expiresAt);
              freshFence?.check();
              requestFence=freshFence;
            }catch{
              throw new BrowserError(mutated?"STORAGE_EFFECT_UNKNOWN":"SCOPE_DENIED","Exact operation journal authority changed.");
            }
          };
          if(proof.operationId!==id||journalKey(proof)!==key||proof.scope.expiresAt<=Date.now()||
            await store.get(PRIVATE_INSTALLATION_ID)!==proof.scope.installationId||!(await authorize(sender,req)))
            return {ok:false,requestId,code:"SCOPE_DENIED"};
          if(generation&&!generation.session)return {ok:false,requestId,code:"SCOPE_UNBOUND"};
          const journalStore=withTransactionFence(store,requestFence?()=>requestFence!:undefined);
          if(req.op==="stage_write"||req.op==="compute_private"||req.op==="write_private"){
            const binding=key.slice(0,key.lastIndexOf(':epoch:'));
            if(stagingWriters.has(binding))throw new BrowserError("NATIVE_CONFLICT","Another staging request is still settling.");
            stagingWriters.add(binding);
            try {
              const value=req.op==="compute_private"?await privateCompute.run(proof,req.value,verify,journalStore):
                req.op==="write_private"?await privateWrite.run(proof,req.value,verify,journalStore):
                await executePrivateStaging(journalStore,proof,req.value,verify);
              return {ok:true,requestId,value};
            } finally {stagingWriters.delete(binding);}
          }
          const previous=await store.get<unknown>(key);
          validateJournalRead(previous,proof);
          if(req.op==="journal_get"){
            if(previous!==undefined&&utf8.encode(JSON.stringify(previous)).length>MAX_RESULT_BYTES)
              throw new BrowserError("LIMIT_EXCEEDED","Operation journal exceeds transport cap.");
            await verify(false);
            return {ok:true,requestId,found:previous!==undefined,...(previous!==undefined?{value:previous}:{})};
          }
          await validateJournalWrite(previous,req.value,proof);
          await verify(false);
          if(!journalStore.compareAndSet)throw new BrowserError("STORAGE_UNSUPPORTED","Atomic operation journal update unavailable.");
          if(previous===undefined){
            // Exact original operation authorizes internal bounded retention,
            // not disclosure/enumeration of predecessor records to content.
            const prefix=key.slice(0,key.lastIndexOf(':epoch:'));
            if(!journalStore.pruneBindingOperations)throw new BrowserError("STORAGE_UNSUPPORTED","Atomic operation maintenance unavailable.");
            await journalStore.pruneBindingOperations(prefix,proof.scope.epoch);
            await verify(false);
          }
          if(!await journalStore.compareAndSet(key,previous,req.value))
            throw new BrowserError("STALE_REVISION","Exact operation journal changed before commit.");
          await verify(true);
          return {ok:true,requestId};
        }
        const globalRequest=(req.op==='get'||req.op==='set'||req.op==='delete')&&classifyScopedKey(key,req.op,null)==='global';
        const needsInstallationFence=!globalRequest||
          req.key?.startsWith(BINDING_DATA_PREFIX) ||
          req.key?.startsWith(BACKUP_SIGNING_PREFIX);
        const rawInstallation=needsInstallationFence
          ? await store.get<unknown>(PRIVATE_INSTALLATION_ID) : undefined;
        if(rawInstallation!==undefined&&!isCanonicalUuid(rawInstallation,4)){
          if(isRetainedUuidText(rawInstallation))
            throw new BrowserError('IDENTITY_MIGRATION_REQUIRED','The retained installation identity requires authenticated migration.');
          throw new BrowserError('STORAGE_CORRUPT','Extension-owned installation identity is invalid.');
        }
        const installationId=rawInstallation as string|undefined;
        const verified=globalRequest?null:await currentScope(sender);
        if(verified&&verified.expiresAt<=Date.now())return {ok:false,requestId,code:"SCOPE_DENIED"};
        if(verified&&generation&&!generation.session)return {ok:false,requestId,code:"SCOPE_UNBOUND"};
        let fence=verified?generation?.session?.fence(verified.expiresAt):generation?.installation.fence();
        const scopedStore=withTransactionFence(store,fence?()=>fence!:undefined);
        // The active document may have navigated during the independent network proof.
        if(!(await authorize(sender,req)))
          return {ok:false,requestId:req.requestId,code:"SCOPE_DENIED"};
        if(req.op==="list"&&req.scopeRequired===true&&!verified)
          return {ok:false,requestId:req.requestId,code:"SCOPE_UNBOUND"};
        if(req.op!=="list"&&!verified &&
          (req.key?.startsWith("perch:binding-v2:")||
           req.key?.startsWith("perch:workspace:")||
           req.key?.startsWith("perch:operation:")))
          return {ok:false,requestId:req.requestId,code:"SCOPE_UNBOUND"};
        // The capability above is refreshed from authenticated Registry
        // authority; caller-provided key strings never establish scope.
        if(verified && verified.installationId!==installationId)
          throw new BrowserError("SCOPE_DENIED","Extension installation identity changed.");
        const postflight=async(mutated:boolean):Promise<void>=>{
          try {
            if(!(await authorize(sender,req)))
              throw new BrowserError("SCOPE_DENIED","Extension storage document changed.");
            const next=globalRequest?null:await currentScope(sender);
            if((!globalRequest&&!sameStorageAuthority(verified,next))||
               (verified&&(await store.get<unknown>(PRIVATE_INSTALLATION_ID))!==verified.installationId)||
               !(await authorize(sender,req)))
              throw new BrowserError("SCOPE_DENIED",
                "Extension storage authority changed during the operation.");
            const freshFence=next?generation?.session?.fence(next.expiresAt):fence;
            freshFence?.check();
            fence=freshFence;
          }catch{
            // A started IDB write may have committed: never claim success,
            // replay, roll back, or erase its unknown-effect evidence.
            throw new BrowserError(mutated?"STORAGE_EFFECT_UNKNOWN":"SCOPE_DENIED",
              "Scoped storage result lost authorization during publication.");
          }
        };
        if(req.op==='read_root_page'){
          if(!verified||!ownedInstallationKey(key,installationId)||classifyScopedKey(key,'get',verified)==='deny'||
            !isBindingRootKey(key)||!validBindingRootPageRequest(req.value))
            throw new BrowserError('SCOPE_DENIED','The exact Binding root is unavailable.');
          const request=req.value;
          const scopeDigest=await digest(JSON.stringify([
            key,verified.installationId,verified.pairingInstanceId,verified.workspaceId,verified.connectorId,
            verified.assignmentGeneration,verified.bindingGeneration,verified.bindingRevision,verified.epoch,
            verified.nativeIdentityDigest,verified.tabId,verified.documentId,verified.rootPublicationFenceVersion??null,
            [...verified.permissions].sort(),
          ]));
          const retained=await store.get(key);
          const retainedJson=JSON.stringify(retained);
          if(retained===undefined&&request.offset!==0)
            throw new BrowserError('STALE_REVISION','The original Binding root disappeared.');
          const page=retained===undefined?undefined:
            await bindingRootPage(await encodeBindingRootPointer(key,retained),scopeDigest,request);
          await postflight(false);
          if(JSON.stringify(await store.get(key))!==retainedJson)
            throw new BrowserError('STALE_REVISION','The Binding root changed before metadata disclosure.');
          fence?.check();
          return {ok:true,requestId,found:page!==undefined,...(page!==undefined?{value:page}:{})};
        }
        if (req.op==="list") {
          const keys=(await store.list()).filter(key=>
            key!==PRIVATE_INSTALLATION_ID && !key.startsWith(PRIVATE_KEY_PREFIX) &&
            ownedInstallationKey(key,installationId));
          const allowed=filterScopedKeys(keys,verified);
          // A legal 4,096-key Binding can exceed one message. Paginate
          // metadata only, with no stored server-side cursor or cached authority.
          const inventory=[...new Set(allowed)].sort();
          if(inventory.length>MAX_LIST_KEYS)
            throw new BrowserError("STORAGE_CORRUPT","Extension key inventory exceeded its record bound.");
          const cursor=req.cursor?LIST_CURSOR.exec(req.cursor):null;
          const offset=cursor?Number(cursor[2]):0;
          if(offset>0&&offset>=inventory.length)
            throw new BrowserError("STALE_REVISION","Extension key inventory changed during listing.");
          const page:string[]=[];
          let bytes=2; // JSON array delimiters; envelope has independent headroom.
          for(let i=offset;i<inventory.length;i++){
            const entryBytes=utf8.encode(JSON.stringify(inventory[i])).length+1;
            if(bytes+entryBytes>MAX_LIST_PAGE_BYTES)break;
            bytes+=entryBytes;
            page.push(inventory[i]!);
          }
          if(!page.length&&offset<inventory.length)
            throw new BrowserError("LIMIT_EXCEEDED","Extension key exceeds the listing page bound.");
          const end=offset+page.length;
          let nextCursor:string|null=null;
          if(cursor||end<inventory.length){
            const scope=verified?[
              verified.installationId,verified.pairingInstanceId,verified.workspaceId,verified.connectorId,
              verified.assignmentGeneration,verified.bindingGeneration,verified.bindingRevision,verified.epoch,
              verified.nativeIdentityDigest,verified.tabId,verified.documentId,[...verified.permissions].sort(),
            ]:null;
            const fingerprint=await digest(JSON.stringify([scope,inventory]));
            if(cursor&&cursor[1]!==fingerprint)
              throw new BrowserError("STALE_REVISION","Extension key inventory changed during listing.");
            if(end<inventory.length)nextCursor=fingerprint+"."+end;
          }
          await postflight(false);
          return {ok:true,requestId:req.requestId,keys:page,nextCursor};
        }
        if(req.op==="backup_proof"||req.op==="publish_root"||req.op==="stage_root"||req.op==="check_binding_room"||req.op==="prune_checkpoints"||req.op==="pin_checkpoint"||req.op==="collect_orphans"||req.op==="prune_operations"||req.op==="prune_transfers"){
          if(!verified||!verified.permissions.includes("READ_SOURCE")||(req.op!=="prune_operations"&&req.op!=="backup_proof"&&!verified.permissions.includes("WRITE_SOURCE")))
            return {ok:false,requestId:req.requestId,code:"SCOPE_DENIED"};
          const prefix=["perch","binding-v2",verified.installationId,verified.workspaceId,
            verified.assignmentGeneration,verified.bindingGeneration,verified.nativeIdentityDigest].join(":");
          // The request supplies only a stale-caller fence, never authority.
          // A queued request from the predecessor may not operate on a new Binding.
          if(key!==prefix+":epoch:"+verified.epoch)
            throw new BrowserError("STALE_EPOCH","Checkpoint maintenance caller scope changed.");
          if(req.op!=='stage_root')await postflight(false);
          if(req.op==='stage_root'){
            const command=req.value;
            if(!validStageCommand(command)||!scopedStore.publishBindingRoot||!scopedStore.setIfAbsent||!scopedStore.compareAndSet)
              throw new BrowserError('STORAGE_UNSUPPORTED','Atomic Binding stage assembly unavailable.');
            const stageKey=key+':stage:'+command.stageId;
            const scopeDigest=await digest(JSON.stringify([
              key,verified.installationId,verified.pairingInstanceId,verified.workspaceId,verified.connectorId,
              verified.assignmentGeneration,verified.bindingGeneration,verified.bindingRevision,verified.epoch,
              verified.nativeIdentityDigest,verified.tabId,verified.documentId,verified.rootPublicationFenceVersion??null,
              [...verified.permissions].sort(),
            ]));
            if(command.action==='begin'||command.action==='append')await postflight(false);
            if(command.action==='begin'){
              if(command.header.publication?.epoch!==verified.epoch)
                throw new BrowserError('STALE_EPOCH','Binding stage belongs to another Epoch.');
              rootAssemblies.begin(stageKey,scopeDigest,command);
            }else if(command.action==='append'){
              rootAssemblies.append(stageKey,scopeDigest,command);
            }else if(command.action==='seal'){
              const assembly=rootAssemblies.seal(stageKey,scopeDigest,command.stageId);
              try{
                const stage=await reconstructBindingStage(store,prefix,verified.epoch,assembly.begin,assembly.deltas);
                encodedEntryBytes(stageKey,stage);
                await postflight(false);
                if(!await scopedStore.setIfAbsent(stageKey,stage))
                  throw new BrowserError('STALE_REVISION','A retained Binding stage already exists.');
                await postflight(true);
              }finally{assembly.release();}
            }else{
              const original=await store.get(stageKey);
              const publishing=await prepareBindingStagePublishing(store,prefix,verified.epoch,command.stageId,original,command.before,command.after);
              encodedEntryBytes(stageKey,publishing);
              await postflight(false);
              if(!await scopedStore.compareAndSet(stageKey,original,publishing))
                throw new BrowserError('STALE_REVISION','Binding stage changed before publication preparation.');
              await postflight(true);
            }
            return {ok:true,requestId};
          }
          if(req.op==='backup_proof'){
            if(!validBackupRequest(req.value))throw new BrowserError('INVALID_INPUT','Invalid source archive proof request.');
            const pairing=await operatorReceiptPrefix();
            if(!pairing)throw new BrowserError('PAIRING_APPROVAL_REQUIRED','Approve the active pairing before signing archives.');
            await postflight(false);
            const key=prefix+':epoch:1:compat:backup-signing-key:'+verified.installationId;
            const proof=await backupSigningProof(scopedStore,key,req.value.digest,req.value.signature);
            if(pairing!==await operatorReceiptPrefix())throw new BrowserError('STALE_EPOCH','The approved archive signer changed.');
            await postflight(req.value.signature===undefined);
            return {ok:true,requestId,value:proof};
          }
          if(req.op==="publish_root"){
            if(!scopedStore.publishBindingRoot||!validRootPublication(req.value))
              throw new BrowserError("STORAGE_UNSUPPORTED","Atomic Binding root publication unavailable.");
            const {name,stageId,digest,claim,transferId}=req.value;
            let permitFence:TransactionFence|undefined;
            let transfer:{id:string;stage:Transfer}|undefined;
            if(claim&&verified.rootPublicationFenceVersion!==1)
              throw new BrowserError('SCOPE_DENIED','Root publication permits were not negotiated.');
            if(verified.rootPublicationFenceVersion===1||transferId!==undefined){
              const stageWall=Date.now(),stageElapsed=performance.now();
              const stage=await store.get<{operationId?:unknown}>(key+':stage:'+stageId);
              if(stage?.operationId!==undefined&&!isCanonicalUuid(stage.operationId))
                throw new BrowserError('STORAGE_CORRUPT','The staged root has an invalid Operation identity.');
              if(verified.rootPublicationFenceVersion===1&&stage?.operationId!==claim?.operationId)
                throw new BrowserError('SCOPE_DENIED','The original staged root Operation is required.');
              if(claim||transferId!==undefined){
                if(name!=='local'||!isCanonicalUuid(stage?.operationId))
                  throw new BrowserError('SCOPE_DENIED','The Operation authorizes only its exact staged local publication.');
                await postflight(false);
                const started=performance.now();
                const proof=await operationJournal(sender,stage.operationId);
                if(!proof||proof.operationId!==stage.operationId||proof.phase!=='RUNNING'||!proof.mayProgress||
                  !sameStorageAuthority({...verified,permissions:proof.scope.permissions},proof.scope)||
                  !['READ_SOURCE','WRITE_SOURCE'].every(permission=>proof.scope.permissions.includes(permission)))
                  throw new BrowserError('SCOPE_DENIED','The original root publication authority is unavailable.');
                if(claim){
                  const retained=proof.rootPublication;
                  if(!retained||retained.operationId!==claim.operationId||retained.segment.kind!==claim.segment.kind||
                    retained.segment.sequence!==claim.segment.sequence||retained.segment.digest!==claim.segment.digest||
                    retained.window.issuedAt!==claim.window.issuedAt||retained.window.expiresAt!==claim.window.expiresAt||
                    !Number.isSafeInteger(proof.rootPublicationObservedAt))
                    throw new BrowserError('SCOPE_DENIED','The original root publication permit is unavailable.');
                  const ceiling=claim.window.expiresAt-proof.rootPublicationObservedAt!-(performance.now()-started);
                  permitFence=pinPublicationWindow(claim.window,ceiling)?.fence;
                  permitFence?.check();
                }
                const admitted=proof.staging?.commitTransferId;
                const id=admitted??transferId;
                if(id!==undefined){
                  if(transferId!==undefined&&transferId!==id||proof.tool!=='write'||!proof.staging||proof.staging.recoveryOnly||
                    !await operationDigestMatches({mode:'commit',transferId:id},proof.staging.argsDigest,proof.argsCanonicalDigest))
                    throw new BrowserError('SCOPE_DENIED','The original transfer commit authority is unavailable.');
                  const retained=await store.get<Transfer>(key+':transfer:'+id+':meta');
                  if(!retained||retained.target!==encodeTarget(proof.scope)||retained.grantId!==proof.grantId||
                    retained.commit?.operationId!==proof.operationId||retained.commit.operationKey!==proof.staging.operationKey)
                    throw new BrowserError('SCOPE_DENIED','The original transfer commit is unavailable.');
                  const row=checkTransfer(retained);
                  if(row.state!=='DISPATCHED'||!row.path.startsWith('scratch/')||row.cursor!==row.totalBytes)
                    throw new BrowserError('STALE_REVISION','The original transfer is no longer ready for local publication.');
                  transfer={id,stage:row};
                  const original=transferDeadlineFence(row.expiresAt,stageWall,stageElapsed);
                  const freshProof=generation?.session?.fence(proof.scope.expiresAt);
                  const deadline=combineTransactionFences(original,freshProof);
                  permitFence=permitFence?combineTransactionFences(permitFence,deadline):deadline;
                }
              }
            }
            const committed=await scopedStore.publishBindingRoot(prefix,verified.epoch,name,stageId,digest,permitFence,undefined,transfer);
            if(!committed)throw new BrowserError("STALE_REVISION","Exact staged root changed before publication.");
            await postflight(true);
            return {ok:true,requestId};
          }
          if(req.op==="check_binding_room"){
            if(!validRoomRequest(req.value))throw new BrowserError("INVALID_INPUT","Invalid Binding storage reservation size.");
            const {additionalBytes,additionalRecords,maxBytes}=req.value;
            if(store.checkBindingRoom)await store.checkBindingRoom(prefix,verified.epoch,additionalBytes,additionalRecords,maxBytes);
            else {
              const objects=new BoundObjectStore(store,{bindingPrefix:prefix,epochPrefix:key,epoch:verified.epoch,
                readOnly:true,assertCurrent:()=>postflight(false)},maxBytes);
              await objects.assertStorageRoom(additionalBytes,additionalRecords);
            }
            const capacity=await store.bindingPhysicalCapacity?.(prefix);
            await postflight(false);
            return {ok:true,requestId,...(capacity?{value:capacity}:{})};
          }
          if(req.op==="pin_checkpoint"){
            if(!store.setBindingCheckpointPin||!validPinRequest(req.value))
              throw new BrowserError("STORAGE_UNSUPPORTED","Atomic checkpoint pin unavailable.");
            const {ownerEpoch,id,pinned}=req.value;
            if(ownerEpoch>verified.epoch)throw new BrowserError("STALE_EPOCH","Checkpoint belongs to a newer Epoch.");
            await scopedStore.setBindingCheckpointPin!(prefix,verified.epoch,ownerEpoch,id,pinned);
            await postflight(true);
            return {ok:true,requestId:req.requestId};
          }
          const removed=req.op==="prune_transfers"
            ? await (scopedStore.pruneBindingTransfers?.(prefix,verified.epoch) ??
              Promise.reject(new BrowserError("STORAGE_UNSUPPORTED","Atomic transfer retention unavailable.")))
            : req.op==="prune_operations"
            ? await (scopedStore.pruneBindingOperations?.(prefix,verified.epoch) ??
              Promise.reject(new BrowserError("STORAGE_UNSUPPORTED","Atomic operation retention unavailable.")))
            : req.op==="collect_orphans"
            ? await (scopedStore.collectBindingOrphans?.(prefix,verified.epoch) ??
              Promise.reject(new BrowserError("STORAGE_UNSUPPORTED","Atomic orphan collection unavailable.")))
            : await (scopedStore.pruneBindingCheckpoints?.(prefix,verified.epoch) ??
              Promise.reject(new BrowserError("STORAGE_UNSUPPORTED","Atomic checkpoint retention unavailable.")));
          await postflight(removed>0);
          return {ok:true,requestId:req.requestId,removed};
        }
        const predecessor=req.op==="set"?historicalFenceEpoch(key,req.value,verified):undefined;
        if(predecessor!==undefined&&verified&&ownedInstallationKey(key,installationId)){
          // Revalidate after asynchronous storage/authority reads and insert
          // atomically; competing newer Epochs must never rewrite a fence.
          if(!store.setIfAbsent)throw new BrowserError("STORAGE_UNSUPPORTED","Atomic historical fence unavailable.");
          await postflight(false);
          const inserted=await scopedStore.setIfAbsent!(key,req.value);
          const observed=await store.get<{version?:unknown;supersedingEpoch?:unknown}>(key);
          if(!observed||observed.version!==1||typeof observed.supersedingEpoch!=="number"||
             !Number.isSafeInteger(observed.supersedingEpoch)||observed.supersedingEpoch<=predecessor||
             observed.supersedingEpoch>verified.epoch)
            throw new BrowserError("STORAGE_EFFECT_UNKNOWN","Historical fence readback was not verified.");
          await postflight(inserted);
          return {ok:true,requestId:req.requestId};
        }
        if (!ownedInstallationKey(key,installationId) ||
            classifyScopedKey(key,req.op,verified)==="deny")
          return {ok:false,requestId:req.requestId,code:"SCOPE_DENIED"};
        if (req.op==="get") {
          const value=await store.get<unknown>(key);
          if (value!==undefined && new TextEncoder().encode(JSON.stringify(value)).byteLength>MAX_RESULT_BYTES)
            throw new BrowserError("LIMIT_EXCEEDED",
              "Large storage values require existing chunked journal reads.");
          await postflight(false);
          return {ok:true,requestId:req.requestId,found:value!==undefined,
            ...(value!==undefined ? {value} : {})};
        }
        if(req.op==="set"&&store.publishBindingRoot&&verified){
          const suffix=key.split(":epoch:"+verified.epoch+":")[1];
          if(suffix?.startsWith("root:")||suffix==="adoptable")
            throw new BrowserError("SCOPE_DENIED","Binding roots and retained references require atomic publication.");
        }
        // The initial proof and installation read can straddle a pairing,
        // document or Grant change. Revalidate immediately before a bound
        // mutation, not only after a possibly committed storage effect.
        if(verified)await postflight(false);
        if (req.op==="set") await scopedStore.set(key,req.value);
        else if(req.op==="delete")await scopedStore.delete(key);
        await postflight(true);
        return {ok:true,requestId:req.requestId};
      } catch(error) {
        const code=error instanceof BrowserError ? error.code : "STORAGE_EFFECT_UNKNOWN";
        // Never log or echo a key, source bytes, credential or stack trace.
        return {ok:false,requestId,code,...(error instanceof StorageQuotaError?{quotaScope:error.scope}:{})};
      }
    })();
  });
}

/** This client is usable ONLY from an isolated extension content script.
 * Do not expose it to page postMessage, exportFunction or unsafeWindow.
 */
export class BackgroundStateClient implements KeyValueStore {
  private lastLease?:ClaimedLease;
  private alias?:VerifiedAliasRoot;
  private leasePort?:LeaseLifecyclePort;
  private lifecycleToken?:string;
  private scopeGeneration=0;
  private brokerRevision=0;
  private rebinding?:{generation:number;revision:number;lease:ClaimedLease;promise:Promise<void>};
  private readonly failures:Array<{at:number;operation:string;category:string;code:string;status?:number;elapsedMs?:number;traceId?:string}>=[];
  diagnostics(){return {failures:this.failures.map(row=>({...row}))};}
  constructor(private readonly runtime: ExtensionRuntime,readonly supportsCompletion=false) {}
  private async completionRequest(journalKey:string,data:Record<string,unknown>):Promise<unknown>{
    const requestId=crypto.randomUUID();
    const reply=await this.runtime.sendMessage({type:COMPLETION_CHANNEL,requestId,journalKey,...data}) as
      {ok?:unknown;requestId?:unknown;code?:unknown;registration?:unknown}|undefined;
    if(reply?.ok!==true||reply.requestId!==requestId)
      throw new BrowserError(reply?.requestId===requestId&&typeof reply.code==='string'?reply.code:'STORAGE_EFFECT_UNKNOWN',
        'The exact completion record could not be acknowledged.');
    return reply.registration;
  }
  async reserveCompletion(journalKey:string,intentDigest:string,legacyIntentDigest:string){
    const raw=await this.completionRequest(journalKey,{action:'reserve',intentDigest,legacyIntentDigest});
    const registration=completionRegistrationSchema.safeParse(raw);
    if(!registration.success||registration.data.intentDigest!==intentDigest)
      throw new BrowserError('STORAGE_EFFECT_UNKNOWN','Completion registration does not match the original execution.');
    return registration.data;
  }
  async confirmCompletionStart(journalKey:string,intentDigest:string):Promise<void>{
    await this.completionRequest(journalKey,{action:'confirm-start',intentDigest});
  }
  async recordCompletion(journalKey:string,terminal:unknown):Promise<void>{
    const request={action:'record',terminal:structuredClone(terminal)};
    try {await this.completionRequest(journalKey,request);}
    catch(error){
      if(error instanceof BrowserError&&!['STORAGE_EFFECT_UNKNOWN','SCOPE_UNAVAILABLE'].includes(error.code))throw error;
      // An acknowledgement can be lost after the durable append. Replay only this exact receipt.
      await this.completionRequest(journalKey,request);
    }
  }
  async bindLease(lease:ClaimedLease):Promise<void>{
    const generation=++this.scopeGeneration;
    const close=this.closeLeasePort();
    this.lastLease=undefined;
    this.alias=undefined;
    this.lifecycleToken=undefined;
    try{
      await close;
      if(generation!==this.scopeGeneration)throw new BrowserError('STALE_EPOCH','The original storage session was replaced.');
      await this.bindLeaseInternal(lease,generation);
    }
    catch(error){
      const raw=error instanceof BrowserError?error.code:"SCOPE_MESSAGE_FAILED";
      const code=/^[A-Z][A-Z0-9_]{1,47}$/.test(raw)?raw:"SCOPE_MESSAGE_FAILED";
      this.failures.push({at:Date.now(),operation:"bind",category:"LEASE_SCOPE",code,
        ...(error instanceof StorageProofError?{status:error.status,elapsedMs:error.elapsedMs,
          ...(error.traceId?{traceId:error.traceId}:{})}:{})});
      if(this.failures.length>32)this.failures.shift();
      throw error;
    }
  }
  private portRequest(port:LeaseLifecyclePort,type:'register'|'suppress-release',token:string):Promise<void>{
    const requestId=crypto.randomUUID();
    return new Promise((resolve,reject)=>{
      let done=false;
      const finish=(error?:BrowserError)=>{
        if(done)return;
        done=true;
        clearTimeout(timer);
        if(error)reject(error);
        else resolve();
      };
      const timer=setTimeout(()=>finish(new BrowserError('SCOPE_UNAVAILABLE','Lifecycle Port acknowledgement expired.')),3000);
      port.onMessage.addListener(raw=>{
        const ack=raw as {type?:unknown;requestId?:unknown;token?:unknown}|null;
        if(ack?.type===type+'-ack'&&ack.requestId===requestId&&ack.token===token)finish();
      });
      port.onDisconnect.addListener(()=>finish(new BrowserError('SCOPE_UNAVAILABLE','Lifecycle Port disconnected before acknowledgement.')));
      try {port.postMessage({type,requestId,token});}
      catch {finish(new BrowserError('SCOPE_UNAVAILABLE','Lifecycle Port could not receive its request.'));}
    });
  }
  private async closeLeasePort():Promise<void>{
    const port=this.leasePort,token=this.lifecycleToken;
    this.leasePort=undefined;
    if(!port||!token)return;
    try {
      await this.portRequest(port,'suppress-release',token);
    }catch(error){
      // The background may have suppressed this Port before its reply was
      // lost. Retire only the captured token before reporting the failure.
      await this.unbindLifecycleToken(token,true);
      throw error;
    }finally{
      try{port.disconnect();}catch{ /* The exact unbind fences failed transfers. */ }
    }
  }
  private async unbindLifecycleToken(leaseToken:string,releaseGateway:boolean):Promise<void>{
    const requestId=crypto.randomUUID();
    const raw=(await this.runtime.sendMessage({
      type:SCOPE_CHANNEL,action:"unbind",requestId,leaseToken,
      ...(releaseGateway?{release:true}:{}),
    })) as {ok?:unknown;requestId?:unknown;code?:unknown}|undefined;
    if(!raw||raw.ok!==true||raw.requestId!==requestId)
      throw new BrowserError(raw?.requestId===requestId&&raw.code==='LEASE_RELEASE_UNCONFIRMED'
        ?'LEASE_RELEASE_UNCONFIRMED':'SCOPE_UNAVAILABLE',"Background lease release unconfirmed.");
  }
  private async bindLeaseInternal(lease:ClaimedLease,generation:number,originalAlias?:VerifiedAliasRoot):Promise<void>{
    const requestId=crypto.randomUUID();
    // A Gateway Lease carries unrelated response metadata. Project the
    // closed broker request schema instead of serializing the whole object.
    const claim:ClaimedLease={workspaceId:lease.workspaceId,epoch:lease.epoch,
      tabInstanceId:lease.tabInstanceId,leaseCredential:lease.leaseCredential,
      bindingRevision:lease.bindingRevision,
      ...(lease.pairingInstanceId===undefined?{}:{pairingInstanceId:lease.pairingInstanceId})};
    const raw=await this.runtime.sendMessage({
      type:SCOPE_CHANNEL,action:"bind",requestId,lease:claim,
    }) as {ok?:unknown;requestId?:unknown;code?:unknown;
      epochPrefix?:unknown;epoch?:unknown;proof?:unknown;quotaScope?:unknown;leaseToken?:unknown}|undefined;
    // A successful background bind creates an exact authority even before
    // this client adopts its alias or registers a lifecycle Port. Preserve
    // that token for cleanup; never substitute a current/replacement token.
    const acquiredToken=raw?.ok===true&&raw.requestId===requestId&&isCanonicalUuid(raw.leaseToken,4)
      ?raw.leaseToken:undefined;
    const owns=()=>generation===this.scopeGeneration&&
      (!originalAlias||this.lastLease===lease&&this.alias===originalAlias);
    let pendingPort:LeaseLifecyclePort|undefined;
    try{
      if(!owns())
        throw new BrowserError('STALE_EPOCH','The original storage session was replaced.');
      if(!raw||raw.requestId!==requestId)
        throw new BrowserError("SCOPE_UNAVAILABLE","Browser lease response was missing or stale.");
      if(raw.ok!==true){
        const code=typeof raw.code==="string"&&/^[A-Z][A-Z0-9_]{1,47}$/.test(raw.code)?raw.code:"SCOPE_UNAVAILABLE";
        if(code==='STORAGE_QUOTA'&&(raw.quotaScope==='INSTALLATION'||raw.quotaScope==='BINDING'))
          throw new StorageQuotaError(raw.quotaScope,'Insufficient physical capacity to reserve Stop for this Binding.');
        const p=raw.proof&&typeof raw.proof==="object"?raw.proof as Record<string,unknown>:{};
        if(typeof p.status==="number"&&Number.isInteger(p.status)&&p.status>=0&&p.status<=599&&
           typeof p.elapsedMs==="number"&&Number.isInteger(p.elapsedMs)&&p.elapsedMs>=0){
          throw new StorageProofError(code,p.status,p.elapsedMs,
            isCanonicalUuid(p.traceId)?p.traceId:undefined);
        }
        throw new BrowserError(code,"Browser lease was not independently verified.");
      }
      if(typeof raw.epochPrefix!=="string"||!Number.isSafeInteger(raw.epoch)||!isCanonicalUuid(raw.leaseToken,4))
        throw new BrowserError("SCOPE_UNAVAILABLE","Verified Binding reference is missing.");
      const alias={epochPrefix:raw.epochPrefix,epoch:raw.epoch as number};
      physicalLocalKey("perch:lifecycle:proof",alias); // Validate fixed schema.
      if(alias.epoch!==claim.epoch||originalAlias&&alias.epochPrefix!==originalAlias.epochPrefix)
        throw new BrowserError('STALE_EPOCH','Background validation changed the exact Binding.');
      if(originalAlias)await this.closeLeasePort();
      if(!owns())throw new BrowserError('STALE_EPOCH','The original storage session was replaced.');
      const port=pendingPort=this.runtime.connect?.({name:LEASE_LIFECYCLE_CHANNEL});
      if(port){
        let disconnected=false;
        port.onDisconnect.addListener(()=>{
          disconnected=true;
          if(this.leasePort===port)this.leasePort=undefined;
        });
        await this.portRequest(port,'register',raw.leaseToken);
        if(disconnected||!owns())throw new BrowserError('STALE_EPOCH','The original storage session was replaced.');
      }
      this.alias=originalAlias??alias;
      this.lastLease=originalAlias?lease:claim;
      this.lifecycleToken=raw.leaseToken;
      this.leasePort=port;
      this.brokerRevision++;
    }catch(error){
      if(!acquiredToken)throw error;
      // If the original rebind still owns the client, retire its old local
      // alias before awaiting cleanup. A replaced session must stay intact.
      let oldPort:LeaseLifecyclePort|undefined;
      if(originalAlias&&owns()){
        oldPort=this.leasePort;
        this.scopeGeneration++;
        this.leasePort=undefined;
        this.lifecycleToken=undefined;
        this.lastLease=undefined;
        this.alias=undefined;
      }
      try{await this.unbindLifecycleToken(acquiredToken,true);}
      catch{
        throw new BrowserError('LEASE_RELEASE_UNCONFIRMED',
          'The original unpublished background lease release was not confirmed.');
      }finally{
        try{pendingPort?.disconnect();}catch{ /* Exact unbind was attempted. */ }
        try{oldPort?.disconnect();}catch{ /* Never close a replacement Port. */ }
      }
      if(error instanceof BrowserError)throw error;
      throw new BrowserError('SCOPE_UNAVAILABLE','Lifecycle Port ownership could not be established.');
    }
  }
  async unbindLease(releaseGateway=false):Promise<void>{
    this.scopeGeneration++;
    const port=this.leasePort,leaseToken=this.lifecycleToken;
    this.leasePort=undefined;
    this.lastLease=undefined;
    this.alias=undefined;
    this.lifecycleToken=undefined;
    if(!leaseToken)return;
    let suppressionFailure:unknown;
    if(port&&releaseGateway){
      // Firefox may suspend continuations during unload. Exact registered
      // Port ownership lets the background release this original lease.
      try{port.disconnect();}catch{ /* Exact unbind follows when available. */ }
    }else if(port){
      try{await this.portRequest(port,'suppress-release',leaseToken);}catch(error){suppressionFailure=error;}
    }
    try{
      await this.unbindLifecycleToken(leaseToken,releaseGateway);
      if(suppressionFailure)throw suppressionFailure;
    }finally{
      try{port?.disconnect();}catch{ /* Ignore. */ }
    }
  }
  private rebindExact(lease:ClaimedLease,alias:VerifiedAliasRoot,generation:number,revision:number):Promise<void>{
    if(this.lastLease!==lease||this.alias!==alias||this.scopeGeneration!==generation)
      throw new BrowserError('STALE_EPOCH','The original storage session was replaced.');
    if(this.brokerRevision!==revision)return Promise.resolve();
    const pending=this.rebinding;
    if(pending?.generation===generation&&pending.revision===revision&&pending.lease===lease)return pending.promise;
    const flight={generation,revision,lease,promise:this.bindLeaseInternal(lease,generation,alias)};
    this.rebinding=flight;
    return flight.promise.finally(()=>{if(this.rebinding===flight)this.rebinding=undefined;});
  }
  private async ask(op:StorageOperation,key?:string,value?:unknown,cursor?:string):Promise<StateResponse>{
    try{return await this.askRaw(op,key,value,cursor);}
    catch(error){
      const raw=error instanceof BrowserError?error.code:"STORAGE_EFFECT_UNKNOWN";
      const code=/^[A-Z][A-Z0-9_]{1,47}$/.test(raw)?raw:"STORAGE_EFFECT_UNKNOWN";
      const category=key===undefined?"LIST":op==='operator_stop'?"STOP_MARKER":
        op==='operator_transition'?"TRANSITION_RECEIPT":
        key.startsWith("perch:binding-v2:")?"BINDING_DATA":
        key==="perch:pairing"?"PAIRING":key==="perch:installation-id"?"INSTALLATION_ID":"OTHER";
      this.failures.push({at:Date.now(),operation:op,category,code});
      if(this.failures.length>32)this.failures.shift();
      if(error instanceof StorageQuotaError)throw error;
      throw new BrowserError(code,"Firefox storage "+op+" failed ("+category+"): "+
        (code==="PAIRING_APPROVAL_REQUIRED"?"Approve the current gateway in Firefox Setup.":code==="SCOPE_UNBOUND"?"Bind the exact current Workspace before accessing local browser state.":"Operation denied or unconfirmed; inspect the diagnostic report."));
    }
  }
  private async askRaw(op: StorageOperation,key?:string,value?:unknown,cursor?:string): Promise<StateResponse> {
    const requestId=crypto.randomUUID();
    const lease=this.lastLease,alias=this.alias,generation=this.scopeGeneration,revision=this.brokerRevision;
    const actualKey=key===undefined?undefined:physicalLocalKey(key,alias);
    const scoped=!!(lease&&alias&&(op==='list'||actualKey?.startsWith(BINDING_DATA_PREFIX)));
    const owned=()=>this.lastLease===lease&&this.alias===alias&&this.scopeGeneration===generation;
    const checkReply=()=>{
      if(!scoped||owned())return;
      const read=op==='get'||op==='list'||op==='journal_get'||op==='read_root_page'||op==='read_range'||op==='snapshot_manifest'||op==='check_binding_room';
      throw new BrowserError(read?'STALE_EPOCH':'STORAGE_EFFECT_UNKNOWN',
        'The original storage session was replaced while its request was pending.');
    };
    const request={type:REQUEST_TYPE,requestId,op,
      ...(actualKey!==undefined?{key:actualKey}:{}), ...(VALUE_OPERATIONS.has(op)?{value}:{}),
      ...(op==="list"&&lease?{scopeRequired:true}:{}),
      ...(op==="list"&&cursor!==undefined?{cursor}:{})} as StateRequest;
    parseStateRequest(request);
    let raw=await this.runtime.sendMessage(request);
    checkReply();
    if(raw&&typeof raw==="object"&&!Array.isArray(raw) &&
       (raw as Partial<StateResponse>).requestId===requestId&&
       (raw as Partial<StateResponse>).ok===false&&
       (raw as {code?:unknown}).code==="SCOPE_UNBOUND"&&lease&&alias) {
      // Exactly one fresh gateway validation after background restart.
      // Never retry an unacknowledged write or a revoked permit.
      await this.rebindExact(lease,alias,generation,revision);
      if(!owned())
        throw new BrowserError("STALE_EPOCH",
          "The original storage session was replaced.");
      raw=await this.runtime.sendMessage(request);
      checkReply();
    }
    if (!raw || typeof raw!=="object" || Array.isArray(raw))
      throw new BrowserError("STORAGE_EFFECT_UNKNOWN","Extension storage broker gave no response.");
    const response=raw as Partial<StateResponse>;
    if (response.requestId!==requestId || typeof response.ok!=="boolean")
      throw new BrowserError("STORAGE_EFFECT_UNKNOWN","Extension storage response was stale or invalid.");
    if (!response.ok) {
      const code = "code" in response ? response.code : undefined;
      if(code==='STORAGE_QUOTA'&&('quotaScope' in response)&&
          (response.quotaScope==='INSTALLATION'||response.quotaScope==='BINDING'))
        throw new StorageQuotaError(response.quotaScope,response.quotaScope==='INSTALLATION'
          ?'The Firefox installation has insufficient physical capacity.':'The exact Binding has reached its physical storage limit.');
      throw new BrowserError(
        typeof code==="string" && /^[A-Z][A-Z0-9_]{1,47}$/.test(code)
          ? code : "STORAGE_EFFECT_UNKNOWN",
        code==="PAIRING_APPROVAL_REQUIRED"
          ?"Approve the current gateway in Firefox Setup before linking or reconnecting."
          :"Extension storage operation was denied or unconfirmed.");
    }
    return response as StateResponse;
  }
  async get<T>(key:string):Promise<T|undefined> {
    const response=await this.ask("get",key);
    if (!response.ok || typeof response.found!=="boolean" ||
        (response.found && !hasOwn(response,"value")))
      throw new BrowserError("STORAGE_CORRUPT","Invalid extension storage read response.");
    return (response.found ? response.value : undefined) as T | undefined;
  }
  async readBindingRoot<T>(key:string):Promise<T|undefined>{
    if(!isBindingRootKey(key))throw new BrowserError('INVALID_INPUT','Expected an exact Binding root key.');
    const generation=this.scopeGeneration,lease=this.lastLease;
    const assertOwner=()=>{
      if(this.scopeGeneration!==generation||this.lastLease!==lease)
        throw new BrowserError('STALE_EPOCH','The original root read session was replaced.');
    };
    let request:BindingRootPageRequest={offset:0};
    let assembled:Uint8Array|undefined;
    for(;;){
      assertOwner();
      const reply=await this.ask('read_root_page',key,request);
      assertOwner();
      if(!reply.ok||typeof reply.found!=='boolean'||(!reply.found&&request.offset!==0))
        throw new BrowserError('STORAGE_CORRUPT','The original root page was not acknowledged.');
      if(!reply.found)return undefined;
      const page=decodeBindingRootPage(reply.value,request,assembled?.length);
      assembled??=new Uint8Array(page.totalBytes);
      assembled.set(page.bytes,request.offset);
      const next=request.offset+page.bytes.length;
      if(next===assembled.length){
        if(await digest(assembled)!==page.rootDigest)
          throw new BrowserError('STORAGE_CORRUPT','The reassembled Binding root digest differs.');
        let result:T;
        try{result=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(assembled)) as T;}
        catch{throw new BrowserError('STORAGE_CORRUPT','The reassembled Binding root is invalid.');}
        assertOwner();
        return result;
      }
      request={offset:next,rootDigest:page.rootDigest,scopeDigest:page.scopeDigest};
    }
  }
  async readBindingRange(epochPrefix:string,request:BindingRangeRequest):Promise<BindingRangeResult>{
    if(this.alias?.epochPrefix!==epochPrefix)
      throw new BrowserError('BINDING_MISMATCH','Byte ranges require the exact current Binding.');
    const reply=await this.ask('read_range',epochPrefix,request);
    return decodeBindingPage(reply.ok?reply.value:undefined,request);
  }
  async readCurrentBindingRange(epochPrefix:string,request:BindingCurrentRangeRequest):Promise<BindingCurrentRange|null>{
    if(this.alias?.epochPrefix!==epochPrefix)
      throw new BrowserError('BINDING_MISMATCH','Byte ranges require the exact current Binding.');
    const reply=await this.ask('read_range',epochPrefix,request);
    if(reply.ok&&reply.value===null&&!request.manifestDigest)return null;
    const page=reply.ok?reply.value as {manifestDigest?:unknown;revision?:unknown;file?:unknown}|null:undefined;
    if(!page||typeof page.manifestDigest!=='string'||!manifestDigestPattern.test(page.manifestDigest)||
      request.manifestDigest&&page.manifestDigest!==request.manifestDigest||!verifiedLocalRevision(page.revision)||
      request.expectedLocalRevision&&request.expectedLocalRevision!==page.revision.value)
      throw new BrowserError('STORAGE_CORRUPT','The original Binding range manifest is unavailable.');
    const file=page.file as {error?:{code?:unknown;message?:unknown}}|null;
    const error=file?.error;
    if(typeof error?.code==='string'&&rangeFileErrors.has(error.code)&&typeof error.message==='string'&&error.message.length<=256)
      return {manifestDigest:page.manifestDigest,revision:page.revision,file:{error:{code:error.code,message:error.message}}};
    return {manifestDigest:page.manifestDigest,revision:page.revision,file:decodeBindingPage(page.file,request)};
  }
  async snapshotBindingManifest(epochPrefix:string,request:BindingManifestRequest):Promise<BindingManifestPage|null>{
    if(this.alias?.epochPrefix!==epochPrefix)
      throw new BrowserError('BINDING_MISMATCH','Manifest snapshots require the exact current Binding.');
    const reply=await this.ask('snapshot_manifest',epochPrefix,request);
    if(reply.ok&&reply.value===null)return null;
    const page=reply.ok?reply.value as Partial<BindingManifestPage>|undefined:undefined;
    const matches=fileListingSelector(request.query,request.after);
    if(!page||typeof page.manifestDigest!=='string'||!manifestDigestPattern.test(page.manifestDigest)||
      !verifiedLocalRevision(page.revision)||
      typeof page.afterExists!=='boolean'||(!request.after&&!page.afterExists)||!Array.isArray(page.files)||
      page.files.length>(request.query.limit??100)+1||page.files.some((file,i)=>!file||!bindingLocalPath(file.path)||!matches(file.path)||
        (i>0&&page.files![i-1]!.path>=file.path)||typeof file.sha256!=='string'||!/^[a-f0-9]{64}$/.test(file.sha256)||
        !Number.isSafeInteger(file.bytes)||file.bytes<0||file.bytes>maxFileBytes))
      throw new BrowserError('STORAGE_CORRUPT','The Binding manifest acknowledgement is invalid.');
    return {manifestDigest:page.manifestDigest,revision:page.revision,afterExists:page.afterExists,files:page.files};
  }
  async set<T>(key:string,value:T):Promise<void> {await this.ask("set",key,value);}
  async operatorStop(scopeDigest:string,workspaceId:string,action:WorkspaceStopAction):Promise<boolean>{
    const response=await this.ask('operator_stop',STOP_CONTROL_KEY,{scopeDigest,workspaceId,action});
    if(action!=='read')return false;
    if(!response.ok||typeof response.value!=='boolean')
      throw new BrowserError('STORAGE_CORRUPT','Stop state is unavailable.');
    return response.value;
  }
  async operatorTransition(scopeDigest:string,command:TransitionControl):Promise<WorkspaceTransitionReceipt[]>{
    const response=await this.ask('operator_transition',TRANSITION_CONTROL_KEY,{scopeDigest,...command});
    if(command.action!=='list')return [];
    if(!response.ok||!Array.isArray(response.value)||response.value.length>100||!response.value.every(transitionReceipt))
      throw new BrowserError('STORAGE_CORRUPT','Verified Workspace transition records are unavailable.');
    return response.value;
  }
  async stageBindingRoot(prefix:string,epoch:number,stageId:string,stage:StagingRoot):Promise<void>{
    const key=prefix+':epoch:'+epoch;
    if(this.alias?.epochPrefix!==key)
      throw new BrowserError('BINDING_MISMATCH','Root staging requires the exact current Binding.');
    const generation=this.scopeGeneration,lease=this.lastLease;
    const {begin,deltas}=await planBindingStage(stageId,stage);
    const pages=stageDeltaPages(stageId,deltas);
    for(const command of [begin,...pages,{action:'seal',stageId}]){
      if(this.scopeGeneration!==generation||this.lastLease!==lease)
        throw new BrowserError('STALE_EPOCH','The original Binding stage session was replaced.');
      await this.ask('stage_root',key,command);
    }
  }
  async markBindingRootPublishing(prefix:string,epoch:number,stageId:string,before:string,after:string):Promise<void>{
    const key=prefix+':epoch:'+epoch;
    if(this.alias?.epochPrefix!==key)
      throw new BrowserError('BINDING_MISMATCH','Root staging requires the exact current Binding.');
    await this.ask('stage_root',key,{action:'mark',stageId,before,after});
  }
  async publishBindingRoot(prefix:string,epoch:number,name:string,stageId:string,digest:string,
      fence?:TransactionFence,claim?:RootPublicationClaim,transfer?:{id:string}):Promise<boolean>{
    const key=prefix+":epoch:"+epoch;
    if(this.alias?.epochPrefix!==key)
      throw new BrowserError("BINDING_MISMATCH","Root publication requires the exact current Binding.");
    fence?.check();
    await this.ask("publish_root",key,{name,stageId,digest,...(claim?{claim}:{}),...(transfer?{transferId:transfer.id}:{})});
    return true;
  }
  async privateCompute(key:string,args:unknown):Promise<unknown>{
    const response=await this.ask("compute_private",key,args);
    if(!response.ok||!hasOwn(response,"value"))throw new BrowserError("STORAGE_EFFECT_UNKNOWN","Restricted compute result missing.");
    return response.value;
  }
  async stageTransfer(key:string,args:unknown):Promise<unknown>{
    const response=await this.ask("stage_write",key,args);
    if(!response.ok||!hasOwn(response,"value"))throw new BrowserError("STORAGE_EFFECT_UNKNOWN","Private staging result missing.");
    return response.value;
  }
  async writePrivate(key:string,args:unknown):Promise<unknown>{
    const response=await this.ask("write_private",key,args);
    if(!response.ok||!hasOwn(response,"value"))throw new BrowserError("STORAGE_EFFECT_UNKNOWN","Private write result missing.");
    return response.value;
  }
  async getOperationJournal<T>(key:string):Promise<T|undefined>{
    const response=await this.ask("journal_get",key);
    if(!response.ok||typeof response.found!=="boolean"||(response.found&&!hasOwn(response,"value")))
      throw new BrowserError("STORAGE_CORRUPT","Invalid operation journal read response.");
    return response.found?response.value as T:undefined;
  }
  async setOperationJournal<T>(key:string,value:T):Promise<void>{await this.ask("journal_set",key,value);}
  async delete(key:string):Promise<void> {await this.ask("delete",key);}
  async setBindingCheckpointPin(bindingPrefix:string,epoch:number,ownerEpoch:number,id:string,pinned:boolean):Promise<void>{
    if(!this.alias||this.alias.epoch!==epoch||this.alias.epochPrefix!==bindingPrefix+":epoch:"+epoch)
      throw new BrowserError("BINDING_MISMATCH","Checkpoint pin requires the exact current Binding.");
    await this.ask("pin_checkpoint",bindingPrefix+":epoch:"+epoch,{ownerEpoch,id,pinned});
  }
  async checkBindingRoom(bindingPrefix:string,epoch:number,additionalBytes:number,additionalRecords:number,maxBytes:number):Promise<void>{
    await this.ask("check_binding_room",bindingPrefix+":epoch:"+epoch,
      {additionalBytes,additionalRecords,maxBytes});
  }
  async backupProof(prefix:string,epoch:number,digest:string,signature?:string):Promise<BackupProof>{
    const key=prefix+':epoch:'+epoch;
    if(!this.alias||this.alias.epochPrefix!==key)
      throw new BrowserError('BINDING_MISMATCH','Archive proof requires the exact current Binding.');
    const result=await this.ask('backup_proof',key,{digest,...(signature!==undefined?{signature}:{})});
    const proof=result.ok?result.value as BackupProof|null:null;
    if(!proof||(signature===undefined
        ?typeof proof.signature!=='string'||!/^[A-Za-z0-9+/]{43}=$/.test(proof.signature)
        :typeof proof.valid!=='boolean'))
      throw new BrowserError('STORAGE_EFFECT_UNKNOWN','Archive proof acknowledgement is invalid.');
    return proof;
  }
  async bindingPhysicalCapacity(bindingPrefix:string):Promise<BindingPhysicalCapacity>{
    if(!this.alias||this.alias.epochPrefix!==bindingPrefix+':epoch:'+this.alias.epoch)
      throw new BrowserError('BINDING_MISMATCH','Capacity requires the exact current Binding.');
    const result=await this.ask('check_binding_room',this.alias.epochPrefix,{additionalBytes:0,additionalRecords:0,maxBytes:64*1024*1024});
    if(!result.ok||!result.value||typeof result.value!=='object')
      throw new BrowserError('STORAGE_UNAVAILABLE','Binding capacity is unavailable.');
    const capacity=result.value as BindingPhysicalCapacity;
    for(const entry of [capacity.binding,capacity.installationRemaining,capacity.bindingMaximum])
      if(!entry||!Number.isSafeInteger(entry.bytes)||entry.bytes<0||!Number.isSafeInteger(entry.count)||entry.count<0)
        throw new BrowserError('STORAGE_CORRUPT','Binding capacity response is invalid.');
    return capacity;
  }
  async pruneBindingOperations(bindingPrefix:string,epoch:number):Promise<number>{
    if(!this.alias||this.alias.epoch!==epoch||this.alias.epochPrefix!==bindingPrefix+":epoch:"+epoch)
      throw new BrowserError("SCOPE_DENIED","Operation maintenance requires the current exact Binding.");
    const result=await this.ask("prune_operations",bindingPrefix+":epoch:"+epoch);
    if(!result.ok||typeof result.removed!=="number"||!Number.isSafeInteger(result.removed)||result.removed<0||result.removed>32)
      throw new BrowserError("STORAGE_CORRUPT","Invalid operation maintenance acknowledgement.");
    return result.removed;
  }
  async pruneBindingTransfers(bindingPrefix:string,epoch:number):Promise<number>{
    if(!this.alias||this.alias.epoch!==epoch||this.alias.epochPrefix!==bindingPrefix+":epoch:"+epoch)
      throw new BrowserError("BINDING_MISMATCH","Transfer maintenance requires the exact current Binding.");
    const result=await this.ask("prune_transfers",bindingPrefix+":epoch:"+epoch);
    if(!result.ok||typeof result.removed!=="number"||!Number.isSafeInteger(result.removed)||result.removed<0||result.removed>32)
      throw new BrowserError("STORAGE_CORRUPT","Invalid transfer maintenance acknowledgement.");
    return result.removed;
  }
  async collectBindingOrphans(bindingPrefix:string,epoch:number):Promise<number>{
    if(!this.alias||this.alias.epoch!==epoch||this.alias.epochPrefix!==bindingPrefix+":epoch:"+epoch)
      throw new BrowserError("BINDING_MISMATCH","Orphan collection requires the exact current Binding.");
    const result=await this.ask("collect_orphans",bindingPrefix+":epoch:"+epoch);
    if(!result.ok||typeof result.removed!=="number"||!Number.isInteger(result.removed)||result.removed<0||result.removed>32)
      throw new BrowserError("STORAGE_CORRUPT","Invalid orphan collection response.");
    return result.removed;
  }
  async pruneBindingCheckpoints(bindingPrefix:string,epoch:number):Promise<number>{
    if(!this.alias||this.alias.epoch!==epoch||this.alias.epochPrefix!==bindingPrefix+":epoch:"+epoch)
      throw new BrowserError("BINDING_MISMATCH","Checkpoint maintenance requires the exact current Binding.");
    const result=await this.ask("prune_checkpoints",bindingPrefix+":epoch:"+epoch);
    if(!result.ok||typeof result.removed!=="number"||!Number.isInteger(result.removed)||result.removed<0||result.removed>8)
      throw new BrowserError("STORAGE_CORRUPT","Invalid checkpoint retention response.");
    return result.removed;
  }
  async list():Promise<string[]> {
    const alias=this.alias;
    const physical:string[]=[];
    let cursor:string|undefined;
    for(let page=0;page<MAX_LIST_PAGES;page++){
      const response=await this.ask("list",undefined,undefined,cursor);
      if(alias?.epochPrefix!==this.alias?.epochPrefix||alias?.epoch!==this.alias?.epoch)
        throw new BrowserError("STALE_EPOCH","Binding changed during extension key listing.");
      if(!response.ok||!Array.isArray(response.keys)||
         response.keys.some(k=>typeof k!=="string"||!k.startsWith("perch:")||k.length>512))
        throw new BrowserError("STORAGE_CORRUPT","Invalid extension storage key response.");
      for(const key of response.keys){
        if(physical.length>=MAX_LIST_KEYS||(physical.length>0&&physical[physical.length-1]!>=key))
          throw new BrowserError("STORAGE_CORRUPT","Extension key listing is unordered or exceeds its bound.");
        physical.push(key);
      }
      if(response.nextCursor===null||response.nextCursor===undefined){
        const logical=physical.map(key=>logicalLocalKey(key,alias))
          .filter((key):key is string=>typeof key==="string");
        return [...new Set(logical)].sort();
      }
      const next=typeof response.nextCursor==="string"?LIST_CURSOR.exec(response.nextCursor):null;
      if(!next||!response.keys.length||Number(next[2])!==physical.length||
         (cursor&&cursor.split(".")[0]!==next[1]))
        throw new BrowserError("STORAGE_CORRUPT","Invalid extension key listing continuation.");
      cursor=response.nextCursor;
    }
    throw new BrowserError("LIMIT_EXCEEDED","Extension key listing exceeded its page bound.");
  }
}
