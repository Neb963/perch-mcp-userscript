import type { NativeIdentity } from "./native-types.js";

/**
 * A browser tab may renew only a pre-existing exact native Binding. Neither a
 * URL slug nor a matching public Generator is sufficient authorization.
 * Ambiguous matching bindings fail closed instead of silently choosing one.
 */
export function reconnectCandidate(
  workspaces: unknown,
  identity: NativeIdentity,
  browserInstallationId: string,
  requiredContractVersion?: number,
): Record<string, unknown> | null {
  if (!Array.isArray(workspaces) || !browserInstallationId) return null;
  const matches = workspaces.filter((item): item is Record<string, unknown> => {
    if (item === null || typeof item !== "object" || Array.isArray(item)) return false;
    const w = item as Record<string, unknown>;
    if(requiredContractVersion!==undefined&&w.contractVersion!==requiredContractVersion)
      return false;
    const b = w.binding;
    if (b === null || typeof b !== "object" || Array.isArray(b)) return false;
    const binding = b as Record<string, unknown>;
    return (
      typeof w.id === "string" &&
      w.paused !== true &&
      binding.generatorId === identity.generatorId &&
      binding.draftId === identity.draftId &&
      binding.slug === identity.slug &&
      binding.browserInstallationId === browserInstallationId
    );
  });
  return matches.length === 1 ? matches[0]! : null;
}

/** A manual Connect is explicit intent to resume this exact Workspace.
 * Do not mutate IDB merely to clear an absent marker. A failed marker
 * read/clear is not success, and an older click cannot claim a lease.
 */
export async function clearManualStopMarker(store:import("./native-types.js").KeyValueStore,
  key:string, stillCurrent:()=>boolean):Promise<void>{
  const current=()=>{if(!stillCurrent())throw Object.assign(new Error("Connection superseded."),{code:"CONNECTION_CANCELLED"});};
  current();
  const value=await store.get<unknown>(key);
  current();
  if(value===undefined)return;
  if(value!==true)throw Object.assign(new Error("Workspace stop marker is invalid."),{code:"STORAGE_CORRUPT"});
  await store.delete(key);
  current();
  if(await store.get(key)!==undefined)
    throw Object.assign(new Error("Workspace stop marker was not cleared."),{code:"STORAGE_EFFECT_UNKNOWN"});
  current();
}
