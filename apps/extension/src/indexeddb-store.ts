import { BrowserError, utf8, type KeyValueStore } from "./native-types.js";
import {checkpointRetentionKeys,planCheckpointRetirement,checkpointPinKeys,checkpointPinValue} from "./checkpoint-retention.js";
import {bindingOrphanMetadataKeys,planBindingOrphanCollection} from "./binding-storage.js";
import {transferRetentionKeys,planTransferRetention} from "./transfer-retention.js";
import {operationRetentionKeys,planOperationRetention,type OperationRetentionPlan} from "./operation-retention.js";

/** Transaction-backed extension-origin persistent state.
 * IMPORTANT: instantiate only in the privileged extension background page,
 * never in the Perchance content script (whose IDB origin may be the page).
 * No controller activation is wired until migration/lease fencing is proven.
 */
const DB_NAME = "perch-mcp-extension-v1";
const DB_VERSION = 1;
const MAX_KEYS = 4096;
const MAX_VALUE_BYTES = 16 * 1024 * 1024;
/** Conservative logical payload budget; 16 MiB reserve below physical 64 MiB.
 * Browser physical size must still be measured and qualified in owner testing.
 */
const MAX_LOGICAL_BYTES = 48 * 1024 * 1024;

export interface Usage { bytes: number; count: number }
interface Entry { key: string; value: unknown; bytes: number }
interface UsageRow extends Usage { key: "usage" }

function quotaError(message: string): BrowserError {
  return new BrowserError("QUOTA_EXCEEDED", message,
    "No previously committed data was deleted. Inspect extension storage and retry only after exact readback.");
}
export function encodedEntryBytes(key: string, value: unknown): number {
  if (typeof key !== "string" || !key.startsWith("perch:") ||
      key.length > 512 || key.includes("\0"))
    throw new BrowserError("STORAGE_KEY_INVALID", "Only bounded Perch MCP storage keys are accepted.");
  let json: string | undefined;
  try { json = JSON.stringify(value); }
  catch { throw new BrowserError("STORAGE_VALUE_INVALID", "Extension state cannot be serialized safely."); }
  if (json === undefined)
    throw new BrowserError("STORAGE_VALUE_INVALID", "Undefined and unsupported extension state are forbidden.");
  const bytes = utf8.encode(key).length + utf8.encode(json).length;
  if (!Number.isSafeInteger(bytes) || bytes > MAX_VALUE_BYTES)
    throw quotaError("Individual extension storage value exceeds 16 MiB.");
  return bytes;
}
export function nextUsage(usage: Usage, before: number | null, after: number | null): Usage {
  if (!Number.isSafeInteger(usage.bytes) || !Number.isSafeInteger(usage.count) ||
      usage.bytes < 0 || usage.count < 0 || usage.bytes > MAX_LOGICAL_BYTES ||
      usage.count > MAX_KEYS ||
      (before !== null && (!Number.isSafeInteger(before) || before < 0 || before > MAX_VALUE_BYTES)) ||
      (after !== null && (!Number.isSafeInteger(after) || after < 0 || after > MAX_VALUE_BYTES)))
    throw new BrowserError("STORAGE_CORRUPT", "Extension storage quota ledger is malformed.");
  const bytes = usage.bytes - (before ?? 0) + (after ?? 0);
  const count = usage.count - (before === null ? 0 : 1) + (after === null ? 0 : 1);
  if (bytes < 0 || count < 0) throw new BrowserError("STORAGE_CORRUPT", "Extension storage ledger underflow.");
  if (bytes > MAX_LOGICAL_BYTES || count > MAX_KEYS)
    throw quotaError("Extension local data limit reached; retained recovery data is not removed.");
  return { bytes, count };
}
function parseUsage(value: unknown): UsageRow {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new BrowserError("STORAGE_CORRUPT", "Missing extension quota ledger.");
  const row = value as Record<string, unknown>;
  if (row.key !== "usage" || !Number.isSafeInteger(row.bytes) ||
      !Number.isSafeInteger(row.count))
    throw new BrowserError("STORAGE_CORRUPT", "Invalid extension quota ledger.");
  return { key:"usage", ...nextUsage({bytes:row.bytes as number,count:row.count as number},null,null) };
}
function parseEntry(key: string, value: unknown): Entry | null {
  if (value === undefined) return null;
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new BrowserError("STORAGE_CORRUPT", "Invalid extension entry.");
  const row = value as Record<string, unknown>;
  if (row.key !== key || typeof row.bytes !== "number" ||
      row.bytes !== encodedEntryBytes(key,row.value))
    throw new BrowserError("STORAGE_CORRUPT", "Extension entry integrity failed.");
  return { key, value: row.value, bytes: row.bytes };
}
function badTransaction(): BrowserError {
  return new BrowserError("STORAGE_EFFECT_UNKNOWN",
    "Extension storage acknowledgement was not received.",
    "Inspect the exact key and journal after reconnect; do not blindly retry a published effect.");
}
function openDatabase(factory: IDBFactory): Promise<IDBDatabase> {
  return new Promise((resolve,reject) => {
    let request: IDBOpenDBRequest;
    try { request=factory.open(DB_NAME,DB_VERSION); }
    catch { reject(new BrowserError("STORAGE_UNAVAILABLE","Cannot open extension-owned IndexedDB."));return; }
    request.onupgradeneeded = event => {
      if (event.oldVersion !== 0) {
        request.transaction?.abort();
        return;
      }
      const entries = request.result.createObjectStore("entries", {keyPath:"key"});
      void entries; // no secondary indexes: lookups and getAllKeys remain bounded.
      const meta = request.result.createObjectStore("meta", {keyPath:"key"});
      meta.put({key:"usage",bytes:0,count:0} satisfies UsageRow);
    };
    request.onblocked=()=>reject(new BrowserError("STORAGE_UNAVAILABLE",
      "An incompatible extension storage connection blocks opening."));
    request.onerror=()=>reject(new BrowserError("STORAGE_UNAVAILABLE",
      "Extension-owned IndexedDB could not be opened."));
    request.onsuccess=()=>{
      const db=request.result;
      if (!db.objectStoreNames.contains("entries") || !db.objectStoreNames.contains("meta")) {
        db.close();
        reject(new BrowserError("STORAGE_CORRUPT","Unexpected extension storage schema."));
        return;
      }
      resolve(db);
    };
  });
}

export class FirefoxIndexedDbStore implements KeyValueStore {
  private connection?: Promise<IDBDatabase>;
  constructor(private readonly factory: IDBFactory) {}
  private async db(): Promise<IDBDatabase> {
    if (!this.connection) {
      // Firefox may close IDB after a storage-process crash without a
      // versionchange. Do not cache a permanently closed connection, and
      // never let a delayed close event invalidate its newer replacement.
      const opening=openDatabase(this.factory);
      const connection:Promise<IDBDatabase>=opening.then(db=>{
        const invalidate=()=>{
          if(this.connection===connection)this.connection=undefined;
        };
        db.onversionchange=()=>{ db.close();invalidate(); };
        db.onclose=invalidate;
        return db;
      }).catch(error=>{
        if(this.connection===connection)this.connection=undefined;
        throw error;
      });
      this.connection=connection;
    }
    return this.connection;
  }
  async get<T>(key: string): Promise<T | undefined> {
    encodedEntryBytes(key,null); // validate key without allocating arbitrary data
    const db=await this.db();
    return new Promise((resolve,reject)=>{
      const tx=db.transaction("entries","readonly");
      let output: T | undefined;
      const req=tx.objectStore("entries").get(key);
      req.onsuccess=()=>{
        try { output=parseEntry(key,req.result)?.value as T | undefined; }
        catch { tx.abort(); }
      };
      tx.oncomplete=()=>resolve(output);
      tx.onabort=()=>reject(new BrowserError("STORAGE_CORRUPT","Extension entry could not be verified."));
      tx.onerror=()=>reject(new BrowserError("STORAGE_UNAVAILABLE","Extension read transaction failed."));
    });
  }
  async set<T>(key: string, value: T): Promise<void> {
    const bytes=encodedEntryBytes(key,value);
    await this.mutate(key,{key,value,bytes});
  }
  async setIfAbsent<T>(key: string,value:T):Promise<boolean>{
    return this.mutate(key,{key,value,bytes:encodedEntryBytes(key,value)},true);
  }
  async compareAndSet<T>(key:string,expected:unknown,value:T):Promise<boolean>{
    return this.mutate(key,{key,value,bytes:encodedEntryBytes(key,value)},false,{value:expected});
  }
  async delete(key: string): Promise<void> {
    encodedEntryBytes(key,null);
    await this.mutate(key,null);
  }
  private async mutate(key: string, next: Entry | null, insertOnly=false, expected?:{value:unknown}): Promise<boolean> {
    const db=await this.db();
    return new Promise((resolve,reject)=>{
      let tx: IDBTransaction;
      // All extension state mutations include durable operation intents, Hold
      // receipts or identity. The default relaxed transaction may acknowledge
      // before the OS persists bytes. Firefox 153+ supports this strict hint;
      // an unsupported mode fails closed rather than weakening the journal.
      try {
        tx=db.transaction(["entries","meta"],"readwrite",{durability:"strict"});
        // Some implementations may silently ignore an optional hint.
        // Intents/Holds must not be acknowledged under relaxed durability.
        if(tx.durability!=="strict") {
          tx.abort();
          throw new BrowserError("STORAGE_UNSUPPORTED",
            "Strict extension journal durability was not accepted.");
        }
      } catch {
        reject(new BrowserError("STORAGE_UNAVAILABLE","Strict extension transaction unavailable."));
        return;
      }
      const entries=tx.objectStore("entries"),meta=tx.objectStore("meta");
      let previous: Entry | null = null;
      let usage: UsageRow | undefined;
      let ready=0;
      let failure: unknown;
      let changed=false;
      const stage=()=>{
        if (++ready!==2)return;
        try {
          if (!usage) throw new BrowserError("STORAGE_CORRUPT","No quota ledger.");
          if(expected&&JSON.stringify(previous?.value)!==JSON.stringify(expected.value))return;
          if(insertOnly&&previous!==null)return; // No write or quota mutation on conflict.
          const updated=nextUsage(usage,previous?.bytes??null,next?.bytes??null);
          changed=true;
          if (next) entries.put(next);
          else entries.delete(key);
          meta.put({key:"usage",...updated} satisfies UsageRow);
        } catch(error) { failure=error; tx.abort(); }
      };
      const oldReq=entries.get(key);
      oldReq.onsuccess=()=>{
        try { previous=parseEntry(key,oldReq.result);stage(); }
        catch(error) { failure=error;tx.abort(); }
      };
      const metaReq=meta.get("usage");
      metaReq.onsuccess=()=>{
        try { usage=parseUsage(metaReq.result);stage(); }
        catch(error) { failure=error;tx.abort(); }
      };
      tx.oncomplete=()=>resolve(changed);
      tx.onabort=()=>reject(failure??badTransaction());
      tx.onerror=()=>reject(failure??badTransaction());
    });
  }
  /** Only an existing exact root/metadata pair can be pinned. Atomic with
   * checkpoint retirement and quota accounting; a missing row is not recreated. */
  async setBindingCheckpointPin(bindingPrefix:string,epoch:number,ownerEpoch:number,id:string,pinned:boolean):Promise<void>{
    const [key,rootKey]=checkpointPinKeys(bindingPrefix,epoch,ownerEpoch,id);
    if(typeof pinned!=="boolean")throw new BrowserError("INVALID_INPUT","Explicit checkpoint pin state required.");
    const db=await this.db();
    return new Promise((resolve,reject)=>{
      let tx:IDBTransaction;
      try{
        tx=db.transaction(["entries","meta"],"readwrite",{durability:"strict"});
        if(tx.durability!=="strict"){tx.abort();throw new Error("Strict durability unavailable.");}
      }catch{reject(new BrowserError("STORAGE_UNAVAILABLE","Strict checkpoint pin transaction unavailable."));return;}
      const entries=tx.objectStore("entries"),meta=tx.objectStore("meta");
      let failure:unknown,previous:Entry|null=null,root:Entry|null=null,usage:UsageRow|undefined,ready=0;
      const abort=(error:unknown)=>{failure=error;tx.abort();};
      const completeRead=()=>{
        if(++ready!==3)return;
        try{
          if(!previous||!root)throw new BrowserError("FILE_NOT_FOUND","Exact retained checkpoint is unavailable.");
          if(!usage)throw new BrowserError("STORAGE_CORRUPT","Checkpoint quota ledger unavailable.");
          const value=checkpointPinValue(previous.value,root.value,ownerEpoch,id,pinned);
          if((previous.value as {pinned:boolean}).pinned===pinned)return;
          const bytes=encodedEntryBytes(key,value);
          const updated=nextUsage(usage,previous.bytes,bytes);
          entries.put({key,value,bytes} satisfies Entry);
          meta.put({key:"usage",...updated} satisfies UsageRow);
        }catch(error){abort(error);}
      };
      const oldReq=entries.get(key);
      oldReq.onsuccess=()=>{try{previous=parseEntry(key,oldReq.result);completeRead();}catch(error){abort(error);}};
      const rootReq=entries.get(rootKey);
      rootReq.onsuccess=()=>{try{root=parseEntry(rootKey,rootReq.result);completeRead();}catch(error){abort(error);}};
      const ledger=meta.get("usage");
      ledger.onsuccess=()=>{try{usage=parseUsage(ledger.result);completeRead();}catch(error){abort(error);}};
      tx.oncomplete=()=>resolve();
      tx.onabort=()=>reject(failure??badTransaction());
      tx.onerror=()=>reject(failure??badTransaction());
    });
  }
  /** Background-only exact-Binding retention and orphan collection. Selection,
   * reachability, protected metadata and quota updates share one strict
   * transaction. Neither method admits a caller-supplied deletion list. */
  async pruneBindingCheckpoints(bindingPrefix:string,epoch:number):Promise<number>{
    checkpointRetentionKeys([],bindingPrefix,epoch);
    return this.maintainBindingRecords(bindingPrefix,
      keys=>checkpointRetentionKeys(keys,bindingPrefix,epoch),
      (_keys,records)=>({deletes:planCheckpointRetirement(records,bindingPrefix,epoch),updates:new Map()}),16,2);
  }
  async collectBindingOrphans(bindingPrefix:string,epoch:number):Promise<number>{
    bindingOrphanMetadataKeys([],bindingPrefix,epoch);
    return this.maintainBindingRecords(bindingPrefix,
      keys=>bindingOrphanMetadataKeys(keys,bindingPrefix,epoch),
      (keys,records)=>({deletes:planBindingOrphanCollection(keys,records,bindingPrefix,epoch),updates:new Map()}),32,1);
  }
  async pruneBindingOperations(bindingPrefix:string,epoch:number):Promise<number>{
    operationRetentionKeys([],bindingPrefix,epoch);
    return this.maintainBindingRecords(bindingPrefix,
      keys=>operationRetentionKeys(keys,bindingPrefix,epoch),
      (_keys,records)=>planOperationRetention(records,bindingPrefix,epoch,Date.now()),32,1);
  }
  async pruneBindingTransfers(bindingPrefix:string,epoch:number):Promise<number>{
    transferRetentionKeys([],bindingPrefix,epoch);
    return this.maintainBindingRecords(bindingPrefix,
      keys=>transferRetentionKeys(keys,bindingPrefix,epoch),
      (keys,records)=>planTransferRetention(keys,records,bindingPrefix,epoch,Date.now()),32,1);
  }
  private async maintainBindingRecords(bindingPrefix:string,
    selectMetadata:(keys:readonly string[])=>string[],
    plan:(keys:readonly string[],records:ReadonlyMap<string,unknown>)=>OperationRetentionPlan,
    maxDeletes:number,recordsPerUnit:number):Promise<number>{
    const db=await this.db();
    return new Promise((resolve,reject)=>{
      let tx:IDBTransaction;
      try{
        tx=db.transaction(["entries","meta"],"readwrite",{durability:"strict"});
        if(tx.durability!=="strict"){tx.abort();throw new Error("Strict durability unavailable.");}
      }catch{reject(new BrowserError("STORAGE_UNAVAILABLE","Strict Binding maintenance transaction unavailable."));return;}
      const entries=tx.objectStore("entries"),meta=tx.objectStore("meta");
      let failure:unknown,removed=0;
      const abort=(error:unknown)=>{failure=error;tx.abort();};
      const inventory=entries.getAllKeys(null,MAX_KEYS+1);
      inventory.onsuccess=()=>{
        try{
          const raw=inventory.result;
          if(!Array.isArray(raw)||raw.length>MAX_KEYS||
              raw.some(key=>typeof key!=="string"||!key.startsWith("perch:")||key.length>512||key.includes("\0")))
            throw new BrowserError("STORAGE_CORRUPT","Invalid Binding maintenance inventory.");
          const keys=raw as string[],known=new Set(keys);
          const selected=selectMetadata(keys),records=new Map<string,Entry>();
          let usage:UsageRow|undefined,remaining=selected.length+1;
          const readEntry=(key:string,done:()=>void)=>{
            const request=entries.get(key);
            request.onsuccess=()=>{
              try{
                const entry=parseEntry(key,request.result);
                if(!entry)throw new BrowserError("STORAGE_CORRUPT","Binding maintenance record disappeared.");
                records.set(key,entry);done();
              }catch(error){abort(error);}
            };
          };
          const completeRead=()=>{
            if(--remaining!==0)return;
            try{
              if(!usage||usage.count!==keys.length)throw new BrowserError("STORAGE_CORRUPT","Binding maintenance quota ledger differs from inventory.");
              const {deletes,updates}=plan(keys,new Map([...records].map(([key,entry])=>[key,entry.value])));
              const changed=[...deletes,...updates.keys()];
              if(!changed.length)return;
              if(changed.length>maxDeletes||changed.length%recordsPerUnit!==0||new Set(changed).size!==changed.length||
                changed.some(key=>!known.has(key)||!key.startsWith(bindingPrefix+":epoch:")))
                throw new BrowserError("STORAGE_CORRUPT","Invalid exact Binding maintenance plan.");
              const apply=()=>{
                try{
                  let next:Usage=usage!;
                  for(const key of deletes){
                    const record=records.get(key);
                    if(!record)throw new BrowserError("STORAGE_CORRUPT","Binding maintenance record is missing.");
                    next=nextUsage(next,record.bytes,null);
                  }
                  const replacements:Entry[]=[];
                  for(const [key,value] of updates){
                    const record=records.get(key);
                    if(!record)throw new BrowserError("STORAGE_CORRUPT","Binding maintenance record is missing.");
                    const bytes=encodedEntryBytes(key,value);
                    next=nextUsage(next,record.bytes,bytes);
                    replacements.push({key,value,bytes});
                  }
                  for(const key of deletes)entries.delete(key);
                  for(const entry of replacements)entries.put(entry);
                  meta.put({key:"usage",...next} satisfies UsageRow);
                  removed=changed.length/recordsPerUnit;
                }catch(error){abort(error);}
              };
              // For GC, read only the bounded orphan candidates after marking.
              // Enqueue requests synchronously inside the same IDB transaction.
              const missing=changed.filter(key=>!records.has(key));
              if(!missing.length)apply();
              else{
                let pending=missing.length;
                for(const key of missing)readEntry(key,()=>{if(--pending===0)apply();});
              }
            }catch(error){abort(error);}
          };
          for(const key of selected)readEntry(key,completeRead);
          const ledger=meta.get("usage");
          ledger.onsuccess=()=>{try{usage=parseUsage(ledger.result);completeRead();}catch(error){abort(error);}};
        }catch(error){abort(error);}
      };
      tx.oncomplete=()=>resolve(removed);
      tx.onabort=()=>reject(failure??badTransaction());
      tx.onerror=()=>reject(failure??badTransaction());
    });
  }
  async list(): Promise<string[]> {
    const db=await this.db();
    return new Promise((resolve,reject)=>{
      const tx=db.transaction("entries","readonly");
      let output: string[]=[];
      // The first argument is an IndexedDB key query, NOT the count.
      // A numeric query would match only that numeric key and hide every
      // string-keyed journal, checkpoint and retained recovery record.
      const req=tx.objectStore("entries").getAllKeys(null,MAX_KEYS+1);
      req.onsuccess=()=>{
        if (!Array.isArray(req.result) || req.result.length>MAX_KEYS ||
            req.result.some(k=>typeof k!=="string" || !k.startsWith("perch:") ||
              k.length>512 || k.includes("\0"))) {
          tx.abort();return;
        }
        output=(req.result as string[]).sort();
      };
      tx.oncomplete=()=>resolve(output);
      tx.onabort=()=>reject(new BrowserError("STORAGE_CORRUPT",
        "Extension key enumeration exceeded bounds or was corrupt."));
      tx.onerror=()=>reject(new BrowserError("STORAGE_UNAVAILABLE",
        "Extension key enumeration failed."));
    });
  }
}
