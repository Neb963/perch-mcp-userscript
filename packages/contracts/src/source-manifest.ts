import { ToolError } from './errors.js';
import { assertNoFilePathConflicts, canonicalPath } from './paths.js';

export interface SourceManifestEntry {
  path:string;
  bytes:number|null;
  sha256:string|null;
  assetKey?:string;
}

/** Normalize only the stable fields needed to identify or read the listed files. */
export function normalizeSourceManifest(raw:unknown,publicAssetLimit?:number):SourceManifestEntry[] {
  if(!raw||typeof raw!=='object')throw new ToolError('UNSUPPORTED_INTERFACE','Source manifest has an unsupported shape.');
  if(Array.isArray(raw)&&raw.length>1000)throw new ToolError('LIMIT_EXCEEDED','Source manifest exceeds 1000 files.');
  const rows:Array<[unknown,unknown]>=Array.isArray(raw)
    ? Array.from(raw,row=>typeof row==='string'?[row,undefined]:[row?.path,row])
    : Object.entries(raw);
  if(rows.length>1000)throw new ToolError('LIMIT_EXCEEDED','Source manifest exceeds 1000 files.');
  const result=rows.map(([relative,value]):SourceManifestEntry=>{
    if(typeof relative!=='string')throw new ToolError('UNSUPPORTED_INTERFACE','Source manifest row lacks an exact path.');
    const path=canonicalPath('src/'+relative);
    const metadata=value&&typeof value==='object'&&!Array.isArray(value)?value as Record<string,unknown>:undefined;
    const size=publicAssetLimit===undefined&&metadata?.size===null?undefined:metadata?.size;
    const sha256=publicAssetLimit===undefined&&metadata?.sha256===null?undefined:metadata?.sha256;
    if(size!==undefined&&(typeof size!=='number'||!Number.isSafeInteger(size)||size<0||
      publicAssetLimit!==undefined&&size>publicAssetLimit))
      throw new ToolError('UNSUPPORTED_INTERFACE','Source manifest contains an invalid byte size.');
    if(sha256!==undefined&&(typeof sha256!=='string'||!/^[a-f0-9]{64}$/.test(sha256)))
      throw new ToolError('UNSUPPORTED_INTERFACE','Source manifest contains an invalid SHA-256 digest.');
    const entry:SourceManifestEntry={path,bytes:size??null,sha256:sha256??null};
    if(publicAssetLimit!==undefined){
      const key=typeof value==='string'?value:metadata?.key;
      if(typeof key!=='string'||!/^[A-Za-z0-9_-][A-Za-z0-9_.~-]{0,511}$/.test(key))
        throw new ToolError('UNSUPPORTED_INTERFACE','Public source manifest contains an invalid asset key.');
      entry.assetKey=key;
    }
    return entry;
  });
  assertNoFilePathConflicts(result.map(entry=>entry.path));
  return result.sort((a,b)=>a.path<b.path?-1:a.path>b.path?1:0);
}
