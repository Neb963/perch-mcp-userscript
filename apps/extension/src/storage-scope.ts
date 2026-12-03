import { BrowserError } from "./native-types.js";
import type { SegmentRequest, SegmentWindow, StagedPublicationSeal } from "../../../packages/contracts/src/operations-v2.js";

/** A verified capability originates in the privileged extension background
 * after independent gateway lease/Registry checks. Never construct it from
 * a StateRequest key or a content-script self-declared Workspace.
 */
export interface VerifiedStorageScope {
  installationId: string;
  /** Background-only pairing fence; never projected as a storage key. */
  pairingInstanceId: string;
  workspaceId: string;
  connectorId: string;
  assignmentGeneration: number;
  bindingGeneration: number;
  bindingRevision: number;
  epoch: number;
  nativeIdentityDigest: string;
  permissions: readonly string[];
  expiresAt: number;
  tabId: number;
  documentId: string;
}
/** Original Operation authority, never a general source-storage permission. */
export interface VerifiedOperationJournal {
  scope: VerifiedStorageScope;
  operationId: string;
  grantId: string;
  phase: 'DISPATCHED'|'RUNNING'|'SUCCEEDED'|'REJECTED'|'CANCELLED'|'UNKNOWN'|'PARTIAL';
  mayProgress: boolean;
  tool: string;
  deadlineMs: number;
  terminalDigest: string|null;
  argsCanonicalDigest?: string;
  terminalCanonicalDigest?: string;
  staging?: {argsDigest:string;operationKey:string;recoveryOnly:boolean};
  /** Evidence of the latest consumed segment for restricted direct compute.
   * This does not itself authorize a storage effect or disclose source. */
  computePublication?: {argsDigest:string;segment:SegmentRequest;seal?:StagedPublicationSeal;window?:SegmentWindow;prestage?:true};
  /** Evidence of admitted write-only tool authority without source reads. */
  writePublication?: {argsDigest:string;segment:SegmentRequest|null;window?:SegmentWindow};
}
export type ScopedDecision = "current" | "historical-read" | "global" | "deny";
export type ScopeOperation = "get" | "set" | "delete" | "list";
const id=/^[A-Za-z0-9_-]{1,128}$/;
const digest=/^[a-f0-9]{64}$/;
const generation=/^(?:0|[1-9][0-9]{0,15})$/;
const bound=/^perch:binding-v2:([A-Za-z0-9_-]{1,128}):([A-Za-z0-9_-]{1,128}):(0|[1-9][0-9]{0,15}):(0|[1-9][0-9]{0,15}):([a-f0-9]{64}):epoch:([1-9][0-9]{0,15}):(.+)$/;
const stopKey=/^perch:autoconnect-stop:([A-Za-z0-9_-]{1,128})$/;
const globalKeys=new Set([
  "perch:installation-id","perch:pairing","perch:suggested-origin",
  "perch:transport-failures-v1","perch:last-connected-workspace",
  "perch:fetch-approved-hosts",
]);
const inaccessiblePrefixes=[
  "perch:extension:","perch:lifecycle:","perch:manager-transition:",
  "perch:manager-draft:","perch:artifact:","perch:artifacts:",
  "perch:backup-signing-key:",
];
const writePermission = (scope:VerifiedStorageScope) =>
  scope.permissions.includes("WRITE_SOURCE");
/** Conservative prefix and operation classifier; does not itself authorize.
 * An unknown or legacy unscoped key is never automatically adopted as a
 * current active binding. A historical epoch can be inspected, not mutated.
 */
export function classifyScopedKey(
  key:string,op:ScopeOperation,scope:VerifiedStorageScope|null,
  now=Date.now(),
):ScopedDecision {
  if(!key.startsWith("perch:")||key.length>512||key.includes("\0"))return "deny";
  if(key==="perch:installation-id")return op==="get"?"global":"deny";
  if(globalKeys.has(key))return "global";
  if(key.startsWith("perch:extension:"))return "deny";
  // Never expose old global HMAC bytes to a current Connector. The
  // compatibility signer is stored only inside its verified Binding.
  if(key.startsWith("perch:backup-signing-key:"))return "deny";
  if(!scope||!id.test(scope.installationId)||!id.test(scope.workspaceId)||
     !id.test(scope.connectorId)||!digest.test(scope.nativeIdentityDigest)||
     !Number.isSafeInteger(scope.epoch)||scope.epoch<1||
     !Number.isSafeInteger(scope.expiresAt)||scope.expiresAt<=now)
    return "deny";
  // An active browser lease is not a perpetual read Grant. If Registry
  // retracts the Workspace read ceiling, not even historical bound bytes
  // or their key names remain accessible through the content broker.
  if(!scope.permissions.includes("READ_SOURCE"))return "deny";
  const stop=stopKey.exec(key);
  if(stop)return stop[1]===scope.workspaceId?"current":"deny";
  if(key.startsWith("perch:autoconnect-stop:"))return "deny";
  const match=bound.exec(key);
  if(match){
    const [,installation,workspace,assignment,binding,hash,epochText,suffix]=match;
    const epoch=Number(epochText);
    if(installation!==scope.installationId||workspace!==scope.workspaceId||
       Number(assignment)!==scope.assignmentGeneration||
       Number(binding)!==scope.bindingGeneration||
       hash!==scope.nativeIdentityDigest||
       !Number.isSafeInteger(epoch)||epoch<1||!suffix||
       suffix.length>512)return "deny";
    if(epoch>scope.epoch)return "deny";
    // An Operation receipt can contain results authorized by a different
    // Grant in this same Binding. A source permission is not original
    // Operation authority. Keep retired aliases sealed as recovery evidence.
    if(suffix.startsWith("operation:")||suffix.startsWith("compat:operation:"))return "deny";
    // Epoch supersession is immutable background control metadata. A normal
    // storage write/delete may never forge, replace or erase the fence.
    if(suffix==="superseded"&&op!=="get"&&op!=="list")return "deny";
    if(suffix.startsWith("compat:")){
      if(suffix.startsWith('compat:backup-signing-key:'))return 'deny';
      if(epoch===1&&suffix.startsWith('compat:lifecycle:'))return 'current';
      if(epoch<scope.epoch)return op==="get"?"historical-read":"deny";
      // A locally staged journal, draft or artifact never authorizes any
      // provider mutation; its caller must independently hold READ_SOURCE.
      return "current";
    }
    if(epoch<scope.epoch)return op==="get"?"historical-read":"deny";
    if(op==="set"||op==="delete")
      return writePermission(scope)?"current":"deny";
    return "current";
  }
  if(key.startsWith("perch:binding-v2:"))return "deny";
  // A Workspace-only legacy key cannot prove its original Connector,
  // assignment, Binding or Epoch. Keep the bytes for explicit operator
  // recovery; never authorize them from the current Workspace ID alone.
  if(key.startsWith("perch:workspace:")||key.startsWith("perch:operation:"))
    return "deny";
  if(inaccessiblePrefixes.some(prefix=>key.startsWith(prefix)))return "deny";
  // No wildcard allowance for future keys; the broker must be updated
  // with a new separately reviewed format and negative fixtures.
  return "deny";
}

/** A newer independently authenticated lease may insert, but never update,
 * the exact predecessor's supersession fence. Values/keys cannot supply
 * authority and no other historical mutation is admitted by this exception. */
export function historicalFenceEpoch(key:string,value:unknown,scope:VerifiedStorageScope|null):number|undefined{
  if(!scope||classifyScopedKey(key,"get",scope)!=="historical-read")return undefined;
  const match=bound.exec(key);
  if(!match||match[7]!=="superseded"||!value||typeof value!=="object"||Array.isArray(value))return undefined;
  const row=value as Record<string,unknown>;
  if(Object.keys(row).sort().join(",")!=="supersedingEpoch,version"||row.version!==1||row.supersedingEpoch!==scope.epoch)return undefined;
  return Number(match[6]);
}

/** Returns only key names belonging to the verified current scope. Listing
 * retained historical evidence is explicit and read-only; no enumeration of
 * foreign Workspace/Connector metadata is permitted.
 */
export function filterScopedKeys(keys:readonly string[],scope:VerifiedStorageScope|null,
  now=Date.now()):string[] {
  return keys.filter(key=> {
    // Signing keys are private metadata, including their scoped aliases.
    if(key.includes(":compat:backup-signing-key:"))return false;
    const classification=classifyScopedKey(key,"get",scope,now);
    return classification==="current"||classification==="historical-read"||
      classification==="global"&&key!=="perch:installation-id"&&key!=="perch:pairing";
  });
}

export function assertVerifiedStorageScope(scope:VerifiedStorageScope|null,
  tabId:number,documentId:string):VerifiedStorageScope {
  if(!scope||scope.tabId!==tabId||scope.documentId!==documentId||
    scope.expiresAt<=Date.now())
    throw new BrowserError("SCOPE_DENIED","No live, independently verified extension storage scope.");
  return scope;
}
