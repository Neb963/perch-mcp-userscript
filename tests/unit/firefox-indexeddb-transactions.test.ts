import {test} from "node:test";
import assert from "node:assert/strict";
import {FirefoxIndexedDbStore,encodedEntryBytes} from "../../apps/extension/src/indexeddb-store.js";

/** Deterministic transactional IDB event fixture. The production adapter's
 * actual oncomplete/onabort and entries+ledger code run; this is NOT a
 * substitute for real Firefox physical quota, disk flush or process kill.
 */
function transactionalFactory(){
 const entries=new Map<string,unknown>();
 const meta=new Map<string,unknown>([["usage",{key:"usage",bytes:0,count:0}]]);
 let failNextCommit=false;
 let opened=0,strictMutations=0;
 const db={
   objectStoreNames:{contains:(name:string)=>name==="entries"||name==="meta"},
   onversionchange:undefined as (()=>void)|undefined,
   onclose:undefined as (()=>void)|undefined,
   close(){},
   transaction(names:string|string[],mode:"readonly"|"readwrite"="readonly",
     options?:{durability?:string}){
     if(Array.isArray(names)&&names.some(n=>n!=="entries"&&n!=="meta"))
       throw new Error("UNKNOWN_STORE");
     if(mode==="readwrite"){
       assert.equal(options?.durability,"strict");
       strictMutations++;
     }
     const workEntries=new Map(entries),workMeta=new Map(meta);
     let aborted=false,scheduled=false;
     const tx={
       durability:mode==="readwrite"?"strict":"default",
       oncomplete:undefined as (()=>void)|undefined,
       onabort:undefined as (()=>void)|undefined,
       onerror:undefined as (()=>void)|undefined,
       abort(){
         if(aborted)return;
         aborted=true;queueMicrotask(()=>tx.onabort?.());
       },
       objectStore(name:string){
         const source=name==="entries"?workEntries:workMeta;
         return {
           get(key:string){
             const request={result:undefined as unknown,
               onsuccess:undefined as (()=>void)|undefined};
             queueMicrotask(()=>{
               if(aborted)return;
               request.result=source.get(key);
               request.onsuccess?.();
               if(mode==="readonly")schedule();
               else queueMicrotask(schedule); // Read-only insert conflict also completes the strict transaction.
             });
             return request;
           },
           getAllKeys(query?:string|number|null,count?:number){
             const request={result:[] as string[],
               onsuccess:undefined as (()=>void)|undefined};
             queueMicrotask(()=>{
               if(aborted)return;
               // Implement the native overload independently: a numeric
               // first argument is an exact numeric key, not a row limit.
               const keys=[...source.keys()].filter(key=>query===undefined||query===null||key===query);
               request.result=keys.sort().slice(0,count??keys.length);
               request.onsuccess?.();schedule();
             });
             return request;
           },
           put(value:{key:string}){
             source.set(value.key,structuredClone(value));
             if(name==="meta")schedule();
           },
           delete(key:string){source.delete(key);}
         };
       },
     };
     function schedule(){
       if(scheduled)return;
       scheduled=true;
       queueMicrotask(()=>{
         if(aborted)return;
         if(mode==="readwrite"){
           if(failNextCommit){
             failNextCommit=false;tx.abort();return;
           }
           entries.clear();meta.clear();
           for(const [k,v] of workEntries)entries.set(k,structuredClone(v));
           for(const [k,v] of workMeta)meta.set(k,structuredClone(v));
         }
         tx.oncomplete?.();
       });
     }
     return tx;
   },
 };
 const factory={
   open(){
     opened++;
     const request={result:db,
       onsuccess:undefined as (()=>void)|undefined,
       onerror:undefined as (()=>void)|undefined,
       onblocked:undefined as (()=>void)|undefined,
       onupgradeneeded:undefined as (()=>void)|undefined};
     queueMicrotask(()=>request.onsuccess?.());
     return request;
   },
 };
 return {factory:factory as unknown as IDBFactory,entries,meta,
   fail:()=>{failNextCommit=true;},
   opened:()=>opened,mutations:()=>strictMutations};
}
test("strict IDB transaction updates payload and quota ledger atomically; deletes restore budget",async()=>{
 const h=transactionalFactory(),store=new FirefoxIndexedDbStore(h.factory);
 await store.set("perch:journal",{state:"INTENT"});
 assert.deepEqual(await store.get("perch:journal"),{state:"INTENT"});
 assert.deepEqual(await store.list(),["perch:journal"]);
 const size=encodedEntryBytes("perch:journal",{state:"INTENT"});
 assert.deepEqual(h.meta.get("usage"),{key:"usage",bytes:size,count:1});
 await store.set("perch:journal",{state:"UNKNOWN",extra:"held"});
 const next=encodedEntryBytes("perch:journal",{state:"UNKNOWN",extra:"held"});
 assert.deepEqual(h.meta.get("usage"),{key:"usage",bytes:next,count:1});
 await store.delete("perch:journal");
 assert.equal(await store.get("perch:journal"),undefined);
 assert.deepEqual(h.meta.get("usage"),{key:"usage",bytes:0,count:0});
 assert.equal(h.opened(),1);
 assert.equal(h.mutations(),3);
});
test("quota/storage abort after staging cannot partially publish entry or quota ledger",async()=>{
 const h=transactionalFactory(),store=new FirefoxIndexedDbStore(h.factory);
 await store.set("perch:intent",{status:"UNKNOWN",proof:"prior"});
 const before=structuredClone(h.meta.get("usage"));
 h.fail();
 await assert.rejects(()=>store.set("perch:intent",{status:"SUCCEEDED",proof:"forged"}),
   (e:unknown)=>!!e&&typeof e==="object"&&"code" in e&&e.code==="STORAGE_EFFECT_UNKNOWN");
 assert.deepEqual(await store.get("perch:intent"),{status:"UNKNOWN",proof:"prior"});
 assert.deepEqual(h.meta.get("usage"),before);
 assert.equal(h.entries.size,1);
});
test("failed delete retains exact old Hold and ledger for later reconciliation",async()=>{
 const h=transactionalFactory(),store=new FirefoxIndexedDbStore(h.factory);
 await store.set("perch:held",{state:"PARTIAL",source:"retained"});
 const before=structuredClone(h.meta.get("usage"));
 h.fail();
 await assert.rejects(()=>store.delete("perch:held"));
 assert.deepEqual(await store.get("perch:held"),
   {state:"PARTIAL",source:"retained"});
 assert.deepEqual(h.meta.get("usage"),before);
});
test("malformed existing entry aborts replacement before changing any retained value",async()=>{
 const h=transactionalFactory(),store=new FirefoxIndexedDbStore(h.factory);
 await store.set("perch:held","old");
 const before=structuredClone(h.meta.get("usage"));
 h.entries.set("perch:held",{key:"perch:held",bytes:2,value:"corrupted"});
 await assert.rejects(()=>store.set("perch:held","new"),
   (e:unknown)=>!!e&&typeof e==="object"&&"code" in e&&e.code==="STORAGE_CORRUPT");
 assert.equal((h.entries.get("perch:held") as {value:string}).value,"corrupted");
 assert.deepEqual(h.meta.get("usage"),before);
});

test("atomic insert-only fence never overwrites existing record or charges quota twice",async()=>{
 const h=transactionalFactory(),store=new FirefoxIndexedDbStore(h.factory);
 const key="perch:fence";
 assert.equal(await store.setIfAbsent(key,{epoch:2}),true);
 const before=structuredClone(h.meta.get("usage"));
 assert.equal(await store.setIfAbsent(key,{epoch:3}),false);
 assert.deepEqual(await store.get(key),{epoch:2});
 assert.deepEqual(h.meta.get("usage"),before);
 h.fail();await assert.rejects(()=>store.setIfAbsent("perch:next",{epoch:4}));
 assert.equal(await store.get("perch:next"),undefined);
 assert.deepEqual(h.meta.get("usage"),before);
});

test("IndexedDB key inventory uses unfiltered bounded enumeration and rejects overflow or malformed keys",async()=>{
 const h=transactionalFactory(),store=new FirefoxIndexedDbStore(h.factory);
 assert.deepEqual(await store.list(),[]);
 await store.set("perch:binding-v2:journal:retained",{state:"UNKNOWN"});
 await store.set("perch:installation-id","fixture");
 assert.deepEqual(await store.list(),["perch:binding-v2:journal:retained","perch:installation-id"]);
 // Inject independently generated inventory, including the corruption boundary,
 // without thousands of unrelated quota ledger mutation transactions.
 for(let i=0;i<4094;i++)h.entries.set("perch:fixture:"+String(i).padStart(4,"0"),{});
 const exact=await store.list();
 assert.equal(exact.length,4096);
 assert.ok(exact.includes("perch:binding-v2:journal:retained"));
 h.entries.set("perch:overflow",{});
 await assert.rejects(store.list(),(e:unknown)=>!!e&&typeof e==="object"&&"code" in e&&e.code==="STORAGE_CORRUPT");
 h.entries.delete("perch:overflow");
 h.entries.delete("perch:fixture:0000");
 h.entries.set("perch:"+"x".repeat(507),{});
 await assert.rejects(store.list(),(e:unknown)=>!!e&&typeof e==="object"&&"code" in e&&e.code==="STORAGE_CORRUPT");
 assert.equal(h.entries.size,4096,"Enumeration never deletes or repairs the inventory");
});
