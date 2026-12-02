import {BrowserError,canonicalPath,digest,equalIdentity} from "./native-types.js";
import type {NativeAdapter} from "./adapter.js";

export interface NativeRecoveryObservation {
  sourceRevision:string;
  paths:Record<string,string|null>;
}
const sha=/^[a-f0-9]{64}$/;
export function nativeRecoveryPaths(paths:unknown):paths is string[]{
  if(!Array.isArray(paths)||!paths.length||paths.length>256||new Set(paths).size!==paths.length)return false;
  try{return paths.every(path=>typeof path==="string"&&canonicalPath(path)===path&&
    (path==="main.pjs"||path==="index.html"||path.startsWith("src/")));}catch{return false;}
}
export function validNativeRecoveryObservation(value:unknown,paths:readonly string[]):value is NativeRecoveryObservation{
  if(!value||typeof value!=="object"||Array.isArray(value))return false;
  const v=value as NativeRecoveryObservation;
  if(typeof v.sourceRevision!=="string"||!sha.test(v.sourceRevision)||!v.paths||
     typeof v.paths!=="object"||Array.isArray(v.paths)||Object.keys(v.paths).length!==paths.length)return false;
  return paths.every(path=>Object.hasOwn(v.paths,path)&&(v.paths[path]===null||
    (typeof v.paths[path]==="string"&&sha.test(v.paths[path]!))));
}
/** No source bytes leave the isolated native editor. The independently
 * observed source revision and requested path digests are the only proof. */
export async function inspectNativeRecovery(adapter:Pick<NativeAdapter,"probe"|"snapshot">,
    identityDigest:string,paths:string[]):Promise<NativeRecoveryObservation|null>{
  if(!sha.test(identityDigest)||!nativeRecoveryPaths(paths))
    throw new BrowserError("INVALID_INPUT","Invalid exact native recovery proof request.");
  const initial=await adapter.probe();
  if(!initial.identity||await digest(JSON.stringify([initial.identity.generatorId,initial.identity.draftId]))!==identityDigest)return null;
  if(!initial.ready||!initial.sourceRead||initial.sourceWriteBlocked.length)
    throw new BrowserError("NATIVE_EFFECT_UNSETTLED","Native editor is not independently idle and readable.");
  const first=await adapter.snapshot();
  const second=await adapter.snapshot();
  const final=await adapter.probe();
  if(!final.identity||!final.ready||!final.sourceRead||final.sourceWriteBlocked.length||
     !equalIdentity(initial.identity,first.identity)||!equalIdentity(first.identity,second.identity)||
     !equalIdentity(second.identity,final.identity)||first.revision!==second.revision||!sha.test(second.revision))
    throw new BrowserError("STALE_REVISION","Native identity, revision or idle proof changed during inspection.");
  const observed:Record<string,string|null>=Object.create(null);
  for(const path of paths)observed[path]=second.files[path]===undefined?null:await digest(second.files[path]!);
  return {sourceRevision:second.revision,paths:observed};
}
export type NativeRecoveryReader=(identityDigest:string,paths:string[])=>Promise<NativeRecoveryObservation>;
