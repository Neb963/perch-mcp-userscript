import type { TransactionFence } from './local-authority.js';
import { BrowserError, digest, utf8, type KeyValueStore } from "./native-types.js";
import type { RootPublicationClaim } from '../../../packages/contracts/src/operations-v2.js';
import type { Transfer } from './transfer-state.js';
import {checkpointRetentionKeys,planCheckpointRetirement,checkpointPinKeys,checkpointPinValue} from "./checkpoint-retention.js";
import {bindingOrphanMetadataKeys,bindingRootPublication,planBindingReachability,verifyBindingChunk} from "./binding-storage.js";
import {collectReconciledStageProof} from './historical-recovery.js';
import {transferRetentionKeys,planTransferRetention} from "./transfer-retention.js";
import {operationRetentionKeys,planOperationRetention,type OperationRetentionPlan} from "./operation-retention.js";
import {applyPhysicalChanges, bindingPartition, bindingUsageReady, installationPhysicalLimit, prepareBindingUsage, readBindingUsage, StorageQuotaError, updateBindingUsage, type InstallationUsage, type PhysicalChange} from './binding-physical-usage.js';

/** Transaction-backed extension-origin persistent state.
 * IMPORTANT: instantiate only in the privileged extension background page,
 * never in the Perchance content script (whose IDB origin may be the page).
 * No controller activation is wired until migration/lease fencing is proven.
 */
const DB_NAME = "perch-mcp-extension-v1";
const DB_VERSION = 1;
const MAX_KEYS = installationPhysicalLimit.count;
const MAX_VALUE_BYTES = 16 * 1024 * 1024;
/** Conservative logical payload budget; 16 MiB reserve below physical 64 MiB.
 * Browser physical size must still be measured and qualified in owner testing.
 */
const MAX_LOGICAL_BYTES = installationPhysicalLimit.bytes;

export interface Usage { bytes: number; count: number }
interface Entry { key: string; value: unknown; bytes: number }
type UsageRow = InstallationUsage;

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
  if(row.bindingAccounting!==undefined&&((row.bindingAccounting!==1&&row.bindingAccounting!==2)||
     !Number.isSafeInteger(row.reservedBytes)||Number(row.reservedBytes)<0))
    throw new BrowserError("STORAGE_CORRUPT","Unknown Binding accounting version.");
  if(row.bindingProjection!==undefined&&(typeof row.bindingProjection!=='string'||
     !/^[a-f0-9-]{36}$/.test(row.bindingProjection)))
    throw new BrowserError('STORAGE_CORRUPT','Invalid Binding accounting projection.');
  return {key:'usage',...nextUsage({bytes:Number(row.bytes),count:Number(row.count)},null,null),
    ...(row.bindingAccounting===1||row.bindingAccounting===2?{bindingAccounting:row.bindingAccounting,reservedBytes:Number(row.reservedBytes)}:{}),
    ...(typeof row.bindingProjection==='string'?{bindingProjection:row.bindingProjection}:{})};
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
function checkBeforeCommit(request:IDBRequest|undefined, fence:TransactionFence|undefined,
    abort:(error:unknown)=>void):void {
  if (request && fence) request.onsuccess=()=>{
    try{fence.check();}catch(error){abort(error);}
  };
}
function abortForInvalidation(tx:IDBTransaction, fence:TransactionFence|undefined,
    setFailure:(error:unknown)=>void):()=>void {
  return fence?.watch(()=>{
    try{
      tx.abort();
      try{fence.check();setFailure(new BrowserError("SCOPE_DENIED","Local storage authority was invalidated."));}
      catch(error){setFailure(error);}
    }catch { /* A transaction that already committed retains its effect. */ }
  }) ?? (()=>undefined);
}
function strictWrite(db:IDBDatabase, fence?:TransactionFence):IDBTransaction {
  fence?.check();
  let tx:IDBTransaction;
  try{tx=db.transaction(["entries","meta"],"readwrite",{durability:"strict"});}
  catch(error){
    if(error instanceof TypeError||(error instanceof DOMException&&error.name==='NotSupportedError'))
      throw new BrowserError('STORAGE_UNSUPPORTED','Strict extension transaction durability is unsupported.');
    throw new BrowserError("STORAGE_UNAVAILABLE","Strict extension transaction unavailable.");
  }
  if(tx.durability!=="strict"){
    tx.abort();
    throw new BrowserError("STORAGE_UNSUPPORTED","Strict extension journal durability was not accepted.");
  }
  return tx;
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
      meta.put({key:"usage",bytes:0,count:0,bindingAccounting:2,reservedBytes:0,bindingProjection:crypto.randomUUID()} satisfies UsageRow);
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
  private accounted?: {db:IDBDatabase; ready:Promise<void>};
  constructor(private readonly factory: IDBFactory) {}
  private async db(): Promise<IDBDatabase> {
    if (!this.connection) {
      // Firefox may close IDB after a storage-process crash without a
      // versionchange. Do not cache a permanently closed connection, and
      // never let a delayed close event invalidate its newer replacement.
      const opening=openDatabase(this.factory);
      const connection:Promise<IDBDatabase>=opening.then(db=>{
        const invalidate=()=>{
          if(this.connection===connection){this.connection=undefined;this.accounted=undefined;}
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
  private async scopedDb(key:string):Promise<IDBDatabase>{
    const db=await this.db();
    if(!bindingPartition(key))return db;
    if(this.accounted?.db!==db){
      const pending={db,ready:prepareBindingUsage(()=>strictWrite(db),parseEntry,parseUsage)};
      this.accounted=pending;
      void pending.ready.catch(()=>{if(this.accounted===pending)this.accounted=undefined;});
    }
    await this.accounted.ready;
    return db;
  }
  private scopedUsage(db:IDBDatabase,value:unknown):UsageRow {
    const usage=parseUsage(value);
    if(bindingUsageReady(usage))return usage;
    if(this.accounted?.db===db)this.accounted=undefined;
    throw new BrowserError('STORAGE_UNAVAILABLE','Binding accounting changed. Retry after re-verifying the exact storage ledger.');
  }
  async bindingPhysicalCapacity(prefix:string){
    const db=await this.scopedDb(prefix+':epoch:1:capacity');
    return readBindingUsage(db,prefix,value=>this.scopedUsage(db,value));
  }
  async checkBindingRoom(prefix:string,_epoch:number,bytes:number,count:number,maxBytes:number):Promise<void>{
    const {binding,bindingMaximum,installationRemaining}=await this.bindingPhysicalCapacity(prefix);
    if(binding.bytes+bytes>Math.min(maxBytes,bindingMaximum.bytes)||binding.count+count>bindingMaximum.count)
      throw new StorageQuotaError('BINDING','The exact Binding has reached its physical storage limit.');
    if(bytes>installationRemaining.bytes||count>installationRemaining.count)
      throw new StorageQuotaError('INSTALLATION','The installation has insufficient unallocated physical storage.');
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
  async set<T>(key: string, value: T,fence?:TransactionFence): Promise<void> {
    const bytes=encodedEntryBytes(key,value);
    await this.mutate(key,{key,value,bytes},false,undefined,fence);
  }
  async setIfAbsent<T>(key: string,value:T,fence?:TransactionFence):Promise<boolean>{
    return this.mutate(key,{key,value,bytes:encodedEntryBytes(key,value)},true,undefined,fence);
  }
  async compareAndSet<T>(key:string,expected:unknown,value:T,fence?:TransactionFence,
      localRoot?:{key:string;expected:unknown}):Promise<boolean>{
    if(localRoot){
      const binding=bindingPartition(key);
      const journal=binding&&/^(:epoch:[1-9]\d{0,15}):journal:[A-Za-z0-9_-]{1,128}$/.exec(key.slice(binding.length));
      if(!binding||!journal||localRoot.key!==binding+journal[1]+':root:local')
        throw new BrowserError('INVALID_INPUT','Journal acknowledgement requires the local root of its exact Binding and Epoch.');
    }
    return this.mutate(key,{key,value,bytes:encodedEntryBytes(key,value)},false,{value:expected},fence,localRoot);
  }
  async compareAndDelete(key:string,expected:unknown,fence?:TransactionFence):Promise<boolean>{
    encodedEntryBytes(key,null);
    return this.mutate(key,null,false,{value:expected},fence);
  }
  async delete(key: string,fence?:TransactionFence): Promise<void> {
    encodedEntryBytes(key,null);
    await this.mutate(key,null,false,undefined,fence);
  }
  private async mutate(key: string, next: Entry | null, insertOnly=false, expected?:{value:unknown},
      fence?:TransactionFence,localRoot?:{key:string;expected:unknown}): Promise<boolean> {
    fence?.check();
    const db=await this.scopedDb(key);
    return new Promise((resolve,reject)=>{
      const tx=strictWrite(db,fence);
      const entries=tx.objectStore("entries"),meta=tx.objectStore("meta");
      let previous: Entry | null = null;
      let root: Entry | null = null;
      let usage: UsageRow | undefined;
      let ready=0;
      let failure: unknown;
      const unwatch=abortForInvalidation(tx,fence,error=>{failure=error;});
      const abort=(error:unknown)=>{failure=error;tx.abort();};
      let changed=false;
      const stage=()=>{
        if (++ready!==(localRoot?3:2))return;
        try {
          fence?.check();
          if (!usage) throw new BrowserError("STORAGE_CORRUPT","No quota ledger.");
          if(expected&&JSON.stringify(previous?.value)!==JSON.stringify(expected.value))return;
          if(localRoot&&JSON.stringify(root?.value)!==JSON.stringify(localRoot.expected))return;
          if(insertOnly&&previous!==null)return; // No write or quota mutation on conflict.
          const changes=[{key,before:previous,after:next}];
          const updated=applyPhysicalChanges(usage,changes);
          updateBindingUsage(meta,changes,()=>{
            changed=true;
            if (next) entries.put(next);
            else entries.delete(key);
            checkBeforeCommit(meta.put(updated),fence,abort);
          },abort,fence);
        } catch(error) { failure=error; tx.abort(); }
      };
      const oldReq=entries.get(key);
      oldReq.onsuccess=()=>{
        try { previous=parseEntry(key,oldReq.result);stage(); }
        catch(error) { failure=error;tx.abort(); }
      };
      const metaReq=meta.get("usage");
      metaReq.onsuccess=()=>{
        try { usage=bindingPartition(key)?this.scopedUsage(db,metaReq.result):parseUsage(metaReq.result);stage(); }
        catch(error) { failure=error;tx.abort(); }
      };
      if(localRoot){
        const rootReq=entries.get(localRoot.key);
        rootReq.onsuccess=()=>{
          try{root=parseEntry(localRoot.key,rootReq.result);stage();}
          catch(error){abort(error);}
        };
      }
      tx.oncomplete=()=>{unwatch();resolve(changed);};
      tx.onabort=()=>{unwatch();reject(failure??badTransaction());};
      tx.onerror=()=>reject(failure??badTransaction());
    });
  }
  /** All checks, reference updates, stage receipt and quota deltas commit
   * with the root. Proof acquisition and hashing happen before the transaction. */
  async publishBindingRoot(prefix:string,epoch:number,name:string,stageId:string,stageDigest:string,
      fence?:TransactionFence,_claim?:RootPublicationClaim,transfer?:{id:string;stage?:Transfer}):Promise<boolean> {
    const stageKey=`${prefix}:epoch:${epoch}:stage:${stageId}`;
    const raw=await this.get(stageKey);
    if(raw===undefined||await digest(JSON.stringify(raw))!==stageDigest)return false;
    const {expected,updates}=bindingRootPublication(prefix,epoch,name,stageId,raw);
    if(transfer?.stage)expected.set(`${prefix}:epoch:${epoch}:transfer:${transfer.id}:meta`,transfer.stage);
    const db=await this.scopedDb(stageKey);
    return new Promise((resolve,reject)=>{
      const tx=strictWrite(db,fence);
      const entries=tx.objectStore("entries"),meta=tx.objectStore("meta");
      const observed=new Map<string,Entry|null>();
      let failure:unknown,usage:UsageRow|undefined,remaining=expected.size+1,changed=false;
      const unwatch=abortForInvalidation(tx,fence,error=>{failure=error;});
      const abort=(error:unknown)=>{failure=error;tx.abort();};
      const ready=()=>{
        if(--remaining!==0)return;
        if([...expected].some(([key,value])=>JSON.stringify(observed.get(key)?.value)!==JSON.stringify(value)))return;
        if(!usage)throw new BrowserError("STORAGE_CORRUPT","Publication quota ledger unavailable.");
        const replacements:Entry[]=[];
        for(const [key,value] of updates){
          const bytes=encodedEntryBytes(key,value);
          replacements.push({key,value,bytes});
        }
        fence?.check();
        const changes=replacements.map(entry=>({key:entry.key,before:observed.get(entry.key)??null,after:entry}));
        const updated=applyPhysicalChanges(usage,changes);
        updateBindingUsage(meta,changes,()=>{
          for(const entry of replacements)entries.put(entry);
          checkBeforeCommit(meta.put(updated),fence,abort);
          changed=true;
        },abort,fence);
      };
      for(const key of expected.keys()){
        const request=entries.get(key);
        request.onsuccess=()=>{try{observed.set(key,parseEntry(key,request.result));ready();}catch(error){abort(error);}};
      }
      const ledger=meta.get("usage");
      ledger.onsuccess=()=>{try{usage=this.scopedUsage(db,ledger.result);ready();}catch(error){abort(error);}};
      tx.oncomplete=()=>{unwatch();resolve(changed);};
      tx.onabort=()=>{unwatch();reject(failure??badTransaction());};
      tx.onerror=()=>reject(failure??badTransaction());
    });
  }
  /** Only an existing exact root/metadata pair can be pinned. Atomic with
   * checkpoint retirement and quota accounting; a missing row is not recreated. */
  async setBindingCheckpointPin(bindingPrefix:string,epoch:number,ownerEpoch:number,id:string,pinned:boolean,fence?:TransactionFence):Promise<void>{
    const [key,rootKey]=checkpointPinKeys(bindingPrefix,epoch,ownerEpoch,id);
    if(typeof pinned!=="boolean")throw new BrowserError("INVALID_INPUT","Explicit checkpoint pin state required.");
    const db=await this.scopedDb(key);
    return new Promise((resolve,reject)=>{
      const tx=strictWrite(db,fence);
      const entries=tx.objectStore("entries"),meta=tx.objectStore("meta");
      let failure:unknown,previous:Entry|null=null,root:Entry|null=null,usage:UsageRow|undefined,ready=0;
      const unwatch=abortForInvalidation(tx,fence,error=>{failure=error;});
      const abort=(error:unknown)=>{failure=error;tx.abort();};
      const completeRead=()=>{
        if(++ready!==3)return;
        try{
          fence?.check();
          if(!previous||!root)throw new BrowserError("FILE_NOT_FOUND","Exact retained checkpoint is unavailable.");
          if(!usage)throw new BrowserError("STORAGE_CORRUPT","Checkpoint quota ledger unavailable.");
          const value=checkpointPinValue(previous.value,root.value,ownerEpoch,id,pinned);
          if((previous.value as {pinned:boolean}).pinned===pinned)return;
          const bytes=encodedEntryBytes(key,value);
          const entry={key,value,bytes};
          const changes=[{key,before:previous,after:entry}];
          const updated=applyPhysicalChanges(usage,changes);
          updateBindingUsage(meta,changes,()=>{
            entries.put(entry);
            checkBeforeCommit(meta.put(updated),fence,abort);
          },abort,fence);
        }catch(error){abort(error);}
      };
      const oldReq=entries.get(key);
      oldReq.onsuccess=()=>{try{previous=parseEntry(key,oldReq.result);completeRead();}catch(error){abort(error);}};
      const rootReq=entries.get(rootKey);
      rootReq.onsuccess=()=>{try{root=parseEntry(rootKey,rootReq.result);completeRead();}catch(error){abort(error);}};
      const ledger=meta.get("usage");
      ledger.onsuccess=()=>{try{usage=this.scopedUsage(db,ledger.result);completeRead();}catch(error){abort(error);}};
      tx.oncomplete=()=>{unwatch();resolve();};
      tx.onabort=()=>{unwatch();reject(failure??badTransaction());};
      tx.onerror=()=>reject(failure??badTransaction());
    });
  }
  /** Background-only exact-Binding retention and orphan collection. Selection,
   * reachability, protected metadata and quota updates share one strict
   * transaction. Neither method admits a caller-supplied deletion list. */
  async pruneBindingCheckpoints(bindingPrefix:string,epoch:number,fence?:TransactionFence):Promise<number>{
    checkpointRetentionKeys([],bindingPrefix,epoch);
    return this.maintainBindingRecords(bindingPrefix,
      keys=>checkpointRetentionKeys(keys,bindingPrefix,epoch),
      (_keys,records)=>({deletes:planCheckpointRetirement(records,bindingPrefix,epoch),updates:new Map()}),16,2,fence);
  }
  async collectBindingOrphans(bindingPrefix:string,epoch:number,fence?:TransactionFence):Promise<number>{
    bindingOrphanMetadataKeys([],bindingPrefix,epoch);
    const bindingKeys=(keys:readonly string[])=>keys.filter(key=>key.startsWith(bindingPrefix+':epoch:')).sort();
    const snapshot=bindingKeys(await this.list());
    const proof=await collectReconciledStageProof(this,bindingPrefix+':epoch:'+epoch,snapshot);
    const retained=new Map<string,unknown>();
    for(const key of bindingOrphanMetadataKeys(snapshot,bindingPrefix,epoch))retained.set(key,await this.get(key));
    const {orphans:candidates,reachable}=planBindingReachability(snapshot,retained,bindingPrefix,epoch,proof?.stages);
    if(!candidates.length)return 0;
    const exactValues=new Map(retained);
    for(const [key,value] of proof?.values??[]){
      if(exactValues.has(key)&&JSON.stringify(exactValues.get(key))!==JSON.stringify(value))return 0;
      exactValues.set(key,value);
    }
    for(const key of [...reachable,...candidates]){
      const raw=await this.get(key);
      await verifyBindingChunk(key,raw);
      if(exactValues.has(key)&&exactValues.get(key)!==raw)return 0;
      exactValues.set(key,raw);
    }
    return this.maintainBindingRecords(bindingPrefix,keys=>{
      const present=new Set(keys);
      return [...exactValues.keys()].filter(key=>present.has(key));
    },(keys,records)=>{
      const exact=JSON.stringify(snapshot)===JSON.stringify(bindingKeys(keys))&&
        [...exactValues].every(([key,value])=>typeof value==='string'?records.get(key)===value:
          JSON.stringify(records.get(key))===JSON.stringify(value));
      return {deletes:exact?candidates:[],updates:new Map()};
    },32,1,fence);
  }
  async pruneBindingOperations(bindingPrefix:string,epoch:number,fence?:TransactionFence):Promise<number>{
    operationRetentionKeys([],bindingPrefix,epoch);
    return this.maintainBindingRecords(bindingPrefix,
      keys=>operationRetentionKeys(keys,bindingPrefix,epoch),
      (_keys,records)=>planOperationRetention(records,bindingPrefix,epoch,Date.now()),32,1,fence);
  }
  async pruneBindingTransfers(bindingPrefix:string,epoch:number,fence?:TransactionFence):Promise<number>{
    transferRetentionKeys([],bindingPrefix,epoch);
    return this.maintainBindingRecords(bindingPrefix,
      keys=>transferRetentionKeys(keys,bindingPrefix,epoch),
      (keys,records)=>planTransferRetention(keys,records,bindingPrefix,epoch,Date.now()),32,1,fence);
  }
  private async maintainBindingRecords(bindingPrefix:string,
    selectMetadata:(keys:readonly string[])=>string[],
    plan:(keys:readonly string[],records:ReadonlyMap<string,unknown>)=>OperationRetentionPlan,
    maxDeletes:number,recordsPerUnit:number,fence?:TransactionFence):Promise<number>{
    const db=await this.scopedDb(bindingPrefix+':epoch:1:maintenance');
    return new Promise((resolve,reject)=>{
      const tx=strictWrite(db,fence);
      const entries=tx.objectStore("entries"),meta=tx.objectStore("meta");
      let failure:unknown,removed=0;
      const unwatch=abortForInvalidation(tx,fence,error=>{failure=error;});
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
                  const replacements:Entry[]=[];
                  for(const [key,value] of updates){
                    const record=records.get(key);
                    if(!record)throw new BrowserError("STORAGE_CORRUPT","Binding maintenance record is missing.");
                    const bytes=encodedEntryBytes(key,value);
                    replacements.push({key,value,bytes});
                  }
                  fence?.check();
                  const changes:PhysicalChange[]=[
                    ...deletes.map(key=>({key,before:records.get(key)!,after:null})),
                    ...replacements.map(entry=>({key:entry.key,before:records.get(entry.key)!,after:entry})),
                  ];
                  const updated=applyPhysicalChanges(usage!,changes);
                  updateBindingUsage(meta,changes,()=>{
                    for(const key of deletes)entries.delete(key);
                    for(const entry of replacements)entries.put(entry);
                    checkBeforeCommit(meta.put(updated),fence,abort);
                    removed=changed.length/recordsPerUnit;
                  },abort,fence);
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
          ledger.onsuccess=()=>{try{usage=this.scopedUsage(db,ledger.result);completeRead();}catch(error){abort(error);}};
        }catch(error){abort(error);}
      };
      tx.oncomplete=()=>{unwatch();resolve(removed);};
      tx.onabort=()=>{unwatch();reject(failure??badTransaction());};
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
