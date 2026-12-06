import { BrowserError } from './native-types.js';
import type { TransactionFence } from './local-authority.js';

export const installationPhysicalLimit = { bytes: 48 * 1024 * 1024, count: 4096 } as const;
export const bindingPhysicalLimit = { bytes: 64 * 1024 * 1024, count: 4096 } as const;
const markerKey = 'binding-accounting-v1';
const ledgerPrefix = 'binding-usage:';
const boundPrefix = 'perch:binding-v2:';
const pageSize = 16;
const pageBytes = 1024 * 1024;
// The storage RPC bounds each journal update to 384 KiB. Include the
// independently encoded key and enough space for its acknowledgement stamp.
const operationEntryLimit = 384 * 1024 + 512;
const acknowledgementBytes = 128;
const lateEvidenceBytes = 4096;
const nativeTerminalMetadataBytes = 1024;
const controlBudget = {bytes:256 * 1024,count:16};

export class StorageQuotaError extends BrowserError {
  constructor(readonly scope:'INSTALLATION'|'BINDING', message:string) {
    super('STORAGE_QUOTA',message,'Inspect local Firefox storage and reconcile retained operations before admitting more work.');
  }
}

export type PhysicalUsage = { bytes:number; count:number };
export type BindingPhysicalCapacity = {
  binding:PhysicalUsage; installationRemaining:PhysicalUsage; bindingMaximum:PhysicalUsage;
};
export type InstallationUsage = PhysicalUsage & {
  key:'usage'; bindingAccounting?:1|2; reservedBytes?:number; bindingProjection?:string;
};
type PhysicalEntry = { key:string; bytes:number; value:unknown };
export type PhysicalChange = { key:string; before:PhysicalEntry|null; after:PhysicalEntry|null };
type State = { key:typeof markerKey; phase:'CLEAR'|'SCAN'; cursor:string; reservedBytes:number; projection:string };
const empty = (): PhysicalUsage => ({bytes:0,count:0});
const corrupt = () => new BrowserError('STORAGE_CORRUPT','Binding physical accounting could not be verified.');

export function bindingUsageReady(usage:InstallationUsage):boolean {
  return usage.bindingAccounting===2&&usage.bindingProjection!==undefined;
}

export function bindingPartition(key:string):string|undefined {
  return /^(perch:binding-v2:[A-Za-z0-9_-]{1,128}:[A-Za-z0-9_-]{1,128}:\d{1,16}:\d{1,16}:[a-f0-9]{64}):epoch:[1-9]\d{0,15}:/.exec(key)?.[1];
}
function completionBytes(entry:PhysicalEntry|null):number {
  if(!entry||!bindingPartition(entry.key)||!entry.value||typeof entry.value!=='object')return 0;
  const row=entry.value as {status?:unknown; state?:unknown; gatewayAcceptedAt?:unknown};
  if(/:epoch:[1-9]\d{0,15}:journal:[a-f0-9-]{36}$/.test(entry.key)){
    if(row.state==='INTENT'||row.state==='DISPATCHED')
      return Math.max(nativeTerminalMetadataBytes,16*1024-entry.bytes)+lateEvidenceBytes;
    return row.state==='UNKNOWN'||row.state==='PARTIAL'?lateEvidenceBytes:0;
  }
  if(!/:epoch:[1-9]\d{0,15}:operation:[A-Za-z0-9_-]{1,128}$/.test(entry.key))return 0;
  if(row.status==='RUNNING')return Math.max(0,operationEntryLimit+lateEvidenceBytes-entry.bytes);
  if(row.status==='UNKNOWN'||row.status==='PARTIAL')return lateEvidenceBytes;
  if(['SUCCEEDED','REJECTED','CANCELLED'].includes(String(row.status))&&row.gatewayAcceptedAt===undefined)
    return acknowledgementBytes;
  return 0;
}
function controlKey(key:string):boolean {
  return key==='perch:extension:activation'||key==='perch:installation-id'||key==='perch:pairing'||
    key==='perch:extension:approved-pairing-v1'||
    /^perch:operator-stop:[a-f0-9]{64}:[A-Za-z0-9_-]{1,128}$/.test(key)||
    /^perch:manager-transition:[a-f0-9]{64}:[a-f0-9-]{36}$/.test(key);
}
function ordinaryCapacity(usage:InstallationUsage):PhysicalUsage {
  return {
    bytes:Math.max(0,installationPhysicalLimit.bytes-controlBudget.bytes-usage.bytes-(usage.reservedBytes??0)),
    count:Math.max(0,installationPhysicalLimit.count-controlBudget.count-usage.count),
  };
}
export function applyPhysicalChanges(usage:InstallationUsage,changes:readonly PhysicalChange[]):InstallationUsage {
  const originalReserve=usage.reservedBytes??0;
  const next=changes.reduce(({bytes,count,reservedBytes},{before,after})=>({
    bytes:bytes-(before?.bytes??0)+(after?.bytes??0),
    count:count-Number(before!==null)+Number(after!==null),
    reservedBytes:reservedBytes-completionBytes(before)+completionBytes(after),
  }),{bytes:usage.bytes,count:usage.count,reservedBytes:originalReserve});
  if(next.bytes<0||next.count<0||next.reservedBytes<0)throw corrupt();
  const growth=next.bytes+next.reservedBytes-usage.bytes-originalReserve;
  const countGrowth=next.count-usage.count;
  const room=ordinaryCapacity(usage);
  const canonical=changes.every(change=>controlKey(change.key));
  if(next.count>installationPhysicalLimit.count||next.bytes>installationPhysicalLimit.bytes||
    (!canonical&&(growth>room.bytes||countGrowth>room.count))||
    (canonical&&growth>0&&next.bytes+next.reservedBytes>installationPhysicalLimit.bytes)) {
    throw new StorageQuotaError('INSTALLATION','The installation has insufficient physical capacity for this storage reservation.');
  }
  return {key:'usage',bytes:next.bytes,count:next.count,
    ...(usage.bindingAccounting?{bindingAccounting:usage.bindingAccounting,reservedBytes:next.reservedBytes}:{}),
    ...(usage.bindingProjection?{bindingProjection:usage.bindingProjection}:{})};
}
function readUsage(value:unknown,key:string):PhysicalUsage {
  if(value===undefined)return empty();
  const row = value as {key?:unknown; bytes?:number; count?:number}|null;
  if(!row||row.key!==key||!Number.isSafeInteger(row.bytes)||row.bytes!<0||
    !Number.isSafeInteger(row.count)||row.count!<0)throw corrupt();
  return {bytes:row.bytes!,count:row.count!};
}
function listRange(store:IDBObjectStore,prefix:string,after:string,limit:number,done:(keys:string[])=>void):void {
  // Only the Firefox path scans a key range. Event fixtures lack the DOM
  // constructor and have a small bounded in-memory key inventory.
  const range = typeof IDBKeyRange === 'undefined' ? null :
    IDBKeyRange.bound(after||prefix,prefix+'\uffff',!!after,true);
  const request=store.getAllKeys(range,range?limit:installationPhysicalLimit.count+1);
  request.onsuccess=()=>done(request.result.filter((key):key is string=>
    typeof key==='string'&&key.startsWith(prefix)&&key>after).slice(0,limit));
}

/** Existing origins retain the same stores. Legacy writes replace the old
 * usage row and clear its projection stamp. The stamp covers each bounded
 * scan page, including a partial scan that spans an older writer or restart. */
export async function prepareBindingUsage(createWrite:()=>IDBTransaction,
  verifyEntry:(key:string,value:unknown)=>PhysicalEntry|null,
  verifyInstallation:(value:unknown)=>InstallationUsage):Promise<void> {
  let ready = false;
  while (!ready) {
    ready = await new Promise<boolean>((resolve,reject)=>{
      const tx=createWrite();
      const entries=tx.objectStore('entries'),meta=tx.objectStore('meta');
      let failure:unknown,complete=false;
      const step=(fn:()=>void)=>()=>{try{fn();}catch(error){failure=error;tx.abort();}};
      tx.oncomplete=()=>resolve(complete);
      tx.onabort=()=>reject(failure??new BrowserError('STORAGE_UNAVAILABLE','Binding accounting preparation was interrupted.'));
      const global=meta.get('usage');
      global.onsuccess=step(()=>{
        const usage=verifyInstallation(global.result);
        if(bindingUsageReady(usage)){complete=true;return;}
        const head=meta.get(markerKey);
        head.onsuccess=step(()=>{
          const state=head.result as State|undefined;
          const currentProjection=usage.bindingAccounting===undefined?usage.bindingProjection:undefined;
          if(currentProjection!==undefined&&state?.projection===currentProjection&&state.phase==='SCAN'){
            if(typeof state.cursor!=='string'||!Number.isSafeInteger(state.reservedBytes)||state.reservedBytes<0)throw corrupt();
            listRange(entries,boundPrefix,state.cursor,pageSize,keys=>step(()=>{
              if(!keys.length){
                meta.delete(markerKey);
                meta.put({...usage,bindingAccounting:2,reservedBytes:state.reservedBytes});
                complete=true;
                return;
              }
              let count=0,bytes=0,cursor=state.cursor,reservedBytes=state.reservedBytes;
              const totals = new Map<string,PhysicalUsage>();
              const flush=()=>{
                for(const [key,delta] of totals){
                  const old=meta.get(key);
                  old.onsuccess=step(()=>{
                    const prior=readUsage(old.result,key);
                    meta.put({key,bytes:prior.bytes+delta.bytes,count:prior.count+delta.count});
                  });
                }
                meta.put({key:markerKey,phase:'SCAN',cursor,reservedBytes,projection:currentProjection} satisfies State);
              };
              const walk=()=>{
                if(count>=keys.length||bytes>=pageBytes){flush();return;}
                const key=keys[count++]!;
                const read=entries.get(key);
                read.onsuccess=step(()=>{
                  const row=verifyEntry(key,read.result);
                  if(!row)throw corrupt();
                  const scope=bindingPartition(key);
                  if(scope){
                    const ledger=ledgerPrefix+scope;
                    const total=totals.get(ledger)??empty();
                    total.bytes+=row.bytes;total.count++;
                    totals.set(ledger,total);
                  }
                  bytes+=row.bytes;
                  reservedBytes+=completionBytes(row);
                  cursor=key;
                  walk();
                });
              };
              walk();
            })());
          }else{
            if(currentProjection!==undefined&&state?.projection===currentProjection&&state.phase!=='CLEAR')throw corrupt();
            const projection=currentProjection??crypto.randomUUID();
            listRange(meta,ledgerPrefix,'',pageSize,keys=>step(()=>{
              for(const key of keys)meta.delete(key);
              meta.put({key:markerKey,phase:keys.length?'CLEAR':'SCAN',cursor:'',reservedBytes:0,projection} satisfies State);
              if(currentProjection===undefined)meta.put({key:'usage',bytes:usage.bytes,count:usage.count,bindingProjection:projection} satisfies InstallationUsage);
            })());
          }
        });
      });
    });
  }
}

export function updateBindingUsage(meta:IDBObjectStore,changes:readonly PhysicalChange[],
  onReady:()=>void, abort:(error:unknown)=>void, fence?:TransactionFence):void {
  const prefix=bindingPartition(changes[0]?.key??'');
  if(!prefix){onReady();return;}
  if(changes.some(change=>bindingPartition(change.key)!==prefix))throw corrupt();
  const key=ledgerPrefix+prefix;
  const request=meta.get(key);
  request.onsuccess=()=>{
    try{
      const prior=readUsage(request.result,key);
      const next=changes.reduce(({bytes,count},{before,after})=>({
        bytes:bytes-(before?.bytes??0)+(after?.bytes??0),
        count:count-Number(before!==null)+Number(after!==null),
      }),prior);
      if(next.bytes<0||next.count<0)throw corrupt();
      if(next.bytes>bindingPhysicalLimit.bytes||next.count>bindingPhysicalLimit.count)
        throw new StorageQuotaError('BINDING','The exact Binding has reached its physical storage limit.');
      fence?.check();
      if(next.count===0)meta.delete(key);else meta.put({key,...next});
      onReady();
    }catch(error){abort(error);}
  };
}

export function readBindingUsage(db:IDBDatabase,prefix:string,verifyInstallation:(value:unknown)=>InstallationUsage):Promise<BindingPhysicalCapacity> {
  if(bindingPartition(prefix+':epoch:1:verify')!==prefix)throw new BrowserError('BINDING_MISMATCH','Exact Binding is required.');
  return new Promise((resolve,reject)=>{
    const tx=db.transaction('meta','readonly'),meta=tx.objectStore('meta');
    let binding=empty(),remaining=empty(),failure:unknown;
    const key=ledgerPrefix+prefix;
    const local=meta.get(key);
    local.onsuccess=()=>{try{binding=readUsage(local.result,key);}catch(error){failure=error;tx.abort();}};
    const global=meta.get('usage');
    global.onsuccess=()=>{
      try{
        const usage=verifyInstallation(global.result);
        if(!bindingUsageReady(usage))throw corrupt();
        remaining=ordinaryCapacity(usage);
      }catch(error){failure=error;tx.abort();}
    };
    tx.oncomplete=()=>resolve({binding,installationRemaining:remaining,bindingMaximum:{...bindingPhysicalLimit}});
    tx.onabort=()=>reject(failure??corrupt());
  });
}
