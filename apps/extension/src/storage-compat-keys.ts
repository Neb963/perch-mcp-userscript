import { BrowserError } from "../../userscript/src/native-types.js";

/** Temporary compatibility bridge while the shared v0.3 controller still
 * addresses old unscoped local namespaces. Physical IDB keys are placed
 * inside a background-verified Binding, never in a global shared bucket.\n * Operator transition receipts use a separate installation/pairing-authorized\n * namespace, not this Binding-specific compatibility mapper.
 *
 * This is an alias of LOCAL browser state only. It never changes a gateway
 * operation ID, native Save request or remote authorization.
 */
export interface VerifiedAliasRoot {
  /** Only an exact background-provided Binding+Epoch prefix is accepted. */
  epochPrefix:string;
  epoch:number;
}
const boundPrefix=/^perch:binding-v2:[A-Za-z0-9_-]{1,128}:[A-Za-z0-9_-]{1,128}:(?:0|[1-9][0-9]{0,15}):(?:0|[1-9][0-9]{0,15}):[a-f0-9]{64}:epoch:([1-9][0-9]{0,15})$/;
const localNamespaces=[
  "operation:","workspace:","lifecycle:","artifact:","artifacts:",
  "manager-draft:","backup-signing-key:",
];
const stableNamespaces=["lifecycle:","backup-signing-key:"];
function root(value:VerifiedAliasRoot):string {
  const match=boundPrefix.exec(value.epochPrefix);
  if(!match||Number(match[1])!==value.epoch||
     !Number.isSafeInteger(value.epoch)||value.epoch<1)
    throw new BrowserError("SCOPE_UNBOUND","Current Binding alias proof is invalid.");
  return value.epochPrefix.slice(0,value.epochPrefix.lastIndexOf(":epoch:"));
}
function localAlias(key:string):string|undefined {
  if(!key.startsWith("perch:"))return undefined;
  const suffix=key.slice("perch:".length);
  return localNamespaces.some(ns=>suffix.startsWith(ns))?suffix:undefined;
}
export function physicalLocalKey(key:string,alias:VerifiedAliasRoot|undefined):string {
  const suffix=localAlias(key);
  if(!suffix)return key;
  if(!alias)throw new BrowserError("SCOPE_UNBOUND",
    "Bind the exact current Workspace before accessing local browser state.");
  const prefix=root(alias);
  const epoch=stableNamespaces.some(ns=>suffix.startsWith(ns))?1:alias.epoch;
  const mapped=prefix+":epoch:"+epoch+":compat:"+suffix;
  if(mapped.length>512||mapped.includes("\0"))
    throw new BrowserError("STORAGE_KEY_INVALID","Scoped local storage key exceeds bounds.");
  return mapped;
}
export function logicalLocalKey(key:string,alias:VerifiedAliasRoot|undefined):string|undefined {
  if(!alias)return key.includes(":compat:")?undefined:key;
  const prefix=root(alias);
  const thisEpoch=alias.epochPrefix+":compat:";
  const stable=prefix+":epoch:1:compat:";
  if(key.startsWith(thisEpoch)){
    const suffix=key.slice(thisEpoch.length);
    if(localNamespaces.some(ns=>suffix.startsWith(ns))) {
      if(suffix.startsWith("backup-signing-key:"))return undefined; // HMAC metadata is private
      return "perch:"+suffix;
    }
  }
  if(key.startsWith(stable)){
    const suffix=key.slice(stable.length);
    if(suffix.startsWith("lifecycle:"))return "perch:"+suffix;
    if(suffix.startsWith("backup-signing-key:"))return undefined;
  }
  // Retained old-Epoch compatibility data are reserved for explicit
  // read-only operator recovery rather than presented as current state.
  if(key.startsWith(prefix+":epoch:")&&key.includes(":compat:"))
    return undefined;
  return key;
}
