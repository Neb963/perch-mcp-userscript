import { test } from "node:test";
import assert from "node:assert/strict";
import { FirefoxIndexedDbStore } from "../../apps/extension/src/indexeddb-store.js";

/** Minimal IDB event scheduler: verifies reconnection fencing semantics,
 * not actual Firefox disk durability or transaction crash atomicity.
 */
function fakeFactory(relaxedWrite=false){
  const databases:Array<{onclose?:()=>void;onversionchange?:()=>void;close:()=>void}>=[];
  let opens=0;
  const transactions:Array<{mode:string|undefined;durability:string|undefined}>=[];
  const factory={
    open:()=>{
      opens++;
      const database={
        onclose:undefined as (()=>void)|undefined,
        onversionchange:undefined as (()=>void)|undefined,
        closed:false,
        close(){this.closed=true;},
        objectStoreNames:{contains:(key:string)=>key==="entries"||key==="meta"},
        transaction(_stores:unknown,mode?:string,options?:{durability?:string}){
          transactions.push({mode,durability:options?.durability});
          if(mode==="readwrite") {
            if(relaxedWrite)return {
              durability:"relaxed",abort(){},objectStore(){throw new Error("SHOULD_NOT_TOUCH_VALUE");},
            };
            throw new Error("SIMULATED_STORAGE_WRITE_UNAVAILABLE");
          }
          if(database.closed)throw new Error("CLOSED_CONNECTION");
          const transaction={
            oncomplete:undefined as (()=>void)|undefined,
            onabort:undefined as (()=>void)|undefined,
            onerror:undefined as (()=>void)|undefined,
            abort(){this.onabort?.();},
            objectStore:()=>({
              get:()=>{
                const request={result:undefined,onsuccess:undefined as (()=>void)|undefined};
                queueMicrotask(()=>{
                  request.onsuccess?.();
                  queueMicrotask(()=>transaction.oncomplete?.());
                });
                return request;
              },
            }),
          };
          return transaction;
        },
      };
      databases.push(database);
      const request={
        result:database,
        onsuccess:undefined as (()=>void)|undefined,
        onerror:undefined as (()=>void)|undefined,
        onblocked:undefined as (()=>void)|undefined,
        onupgradeneeded:undefined as (()=>void)|undefined,
      };
      queueMicrotask(()=>request.onsuccess?.());
      return request;
    },
  };
  return {factory:factory as unknown as IDBFactory,databases,opens:()=>opens,
    transactions:()=>transactions};
}

test("abnormal IndexedDB close reopens on next read without replaying any write",async()=>{
  const fake=fakeFactory();
  const store=new FirefoxIndexedDbStore(fake.factory);
  assert.equal(await store.get("perch:checkpoint"),undefined);
  assert.equal(fake.opens(),1);
  fake.databases[0]!.onclose?.();
  assert.equal(await store.get("perch:checkpoint"),undefined);
  assert.equal(fake.opens(),2,"recovered read must create a fresh connection");
  // A late close callback from the replaced connection must never evict
  // the new working connection (a common close/reopen race).
  fake.databases[0]!.onclose?.();
  assert.equal(await store.get("perch:checkpoint"),undefined);
  assert.equal(fake.opens(),2,"stale close must not evict the replacement");
});

test("versionchange invalidates the correct connection; stale error cannot erase successor",async()=>{
  const fake=fakeFactory();
  const store=new FirefoxIndexedDbStore(fake.factory);
  await store.get("perch:state");
  fake.databases[0]!.onversionchange?.();
  assert.equal(await store.get("perch:state"),undefined);
  assert.equal(fake.opens(),2);
  fake.databases[0]!.onclose?.();
  assert.equal(await store.get("perch:state"),undefined);
  assert.equal(fake.opens(),2);
  fake.databases[1]!.onclose?.();
  assert.equal(await store.get("perch:state"),undefined);
  assert.equal(fake.opens(),3);
});
test("critical extension transaction requests strict durability and fails closed if unavailable",async()=>{
  const fake=fakeFactory();
  const store=new FirefoxIndexedDbStore(fake.factory);
  await assert.rejects(()=>store.set("perch:operation:retained",{status:"UNKNOWN"}),
    (error:unknown)=>!!error&&typeof error==="object"&&"code" in error&&error.code==="STORAGE_UNAVAILABLE");
  assert.deepEqual(fake.transactions().at(-1),
    {mode:"readwrite",durability:"strict"});
  assert.equal(fake.opens(),1,"the unknown write is never blindly retried");
});
test("silently ignored strict hint aborts without publishing any journal write",async()=>{
  const fake=fakeFactory(true);
  const store=new FirefoxIndexedDbStore(fake.factory);
  await assert.rejects(()=>store.set("perch:binding-v2:journal",{held:true}),
    (error:unknown)=>!!error&&typeof error==="object"&&"code" in error&&error.code==="STORAGE_UNSUPPORTED");
  assert.deepEqual(fake.transactions().at(-1),
    {mode:"readwrite",durability:"strict"});
});
