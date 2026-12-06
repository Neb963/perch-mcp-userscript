import {test} from "node:test";
import assert from "node:assert/strict";
import {BoundObjectStore,inspectBoundStage,resolveBindingStorage} from "../../apps/extension/src/binding-storage.js";
import {acknowledgeHistoricalStage} from "../../apps/extension/src/historical-recovery.js";
import {FirefoxIndexedDbStore,encodedEntryBytes} from "../../apps/extension/src/indexeddb-store.js";
import {LocalAuthorityGeneration} from "../../apps/extension/src/local-authority.js";
import {bytesToBase64,digest,utf8} from "../../apps/extension/src/native-types.js";
import {CompletionOutbox} from '../../apps/extension/src/completion-outbox.js';
import {journalKey} from '../../apps/extension/src/operation-journal-access.js';
import type {VerifiedOperationJournal} from '../../apps/extension/src/storage-scope.js';
import {createHash} from 'node:crypto';

/** Deterministic transactional IDB event fixture. The production adapter's
 * actual oncomplete/onabort and entries+ledger code run; this is NOT a
 * substitute for real Firefox physical quota, disk flush or process kill.
 */
function transactionalFactory(){
 const entries=new Map<string,unknown>();
 const meta=new Map<string,unknown>([["usage",{key:"usage",bytes:0,count:0}]]);
 let failNextCommit=false;
 let beforeRequest:((kind:string,key:string)=>void)|undefined;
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
     let aborted=false,scheduled=false,pending=0;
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
             pending++;
             queueMicrotask(()=>{
               if(aborted)return;
               if(mode==='readwrite')beforeRequest?.('get',key);
               if(aborted)return;
               request.result=source.get(key);
               request.onsuccess?.();
               pending--;schedule();
             });
             return request;
           },
           getAllKeys(query?:string|number|null,count?:number){
             const request={result:[] as string[],
               onsuccess:undefined as (()=>void)|undefined};
             pending++;
             queueMicrotask(()=>{
               if(aborted)return;
               // Implement the native overload independently: a numeric
               // first argument is an exact numeric key, not a row limit.
               const keys=[...source.keys()].filter(key=>query===undefined||query===null||key===query);
               request.result=keys.sort().slice(0,count??keys.length);
               request.onsuccess?.();pending--;schedule();
             });
             return request;
           },
           put(value:{key:string}){
             source.set(value.key,structuredClone(value));
             const request={onsuccess:undefined as (()=>void)|undefined};
             pending++;
             queueMicrotask(()=>{
               if(aborted)return;
               beforeRequest?.('put',value.key);
               if(aborted)return;
               request.onsuccess?.();pending--;schedule();
             });
             return request;
           },
           delete(key:string){source.delete(key);}
         };
       },
     };
     function schedule(){
       if(scheduled||pending!==0)return;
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
   intercept(callback:typeof beforeRequest){beforeRequest=callback;},
   opened:()=>opened,mutations:()=>strictMutations};
}
test('REM-R32 revocation before dispatch or before commit leaves entries and quota unchanged',async()=>{
 const h=transactionalFactory();
 const adapter=new FirefoxIndexedDbStore(h.factory);
 const key='perch:controlled';
 await adapter.set(key,{state:'retained'});
 const ledger=structuredClone(h.meta.get('usage'));
 for(const point of [['get',key],['get','usage'],['put',key],['put','usage']]){
   const generation=new LocalAuthorityGeneration();
   h.intercept((kind,key)=>{
     if(kind===point[0]&&key===point[1])generation.invalidate();
   });
   await assert.rejects(adapter.compareAndSet(key,{state:'retained'},{state:'stale'},generation.fence()),{code:'SCOPE_DENIED'});
   h.intercept(undefined);
   const reopened=new FirefoxIndexedDbStore(h.factory);
   assert.deepEqual(await reopened.get(key),{state:'retained'});
   assert.deepEqual(h.meta.get('usage'),ledger);
 }
 const current=new LocalAuthorityGeneration();
 await adapter.set(key,{state:'committed'},current.fence());
 current.invalidate();
 assert.deepEqual(await adapter.get(key),{state:'committed'});
});

test('REM-R32 root and finalized stage co-commit while a conflicting stage is retained',async()=>{
 const h=transactionalFactory();
 const store=new FirefoxIndexedDbStore(h.factory);
 const prefix='perch:binding-v2:fixture:workspace:1:1:'+'a'.repeat(64);
 const epoch=2, rootKey=prefix+':epoch:2:root:local';
 const ids=[crypto.randomUUID(),crypto.randomUUID()];
 const stageKeys=ids.map(id=>prefix+':epoch:2:stage:'+id);
 const root=(generation:number)=>({version:3,sourceHash:'a'.repeat(64),sourceBytes:2,fields:{generation},files:{},
   publication:{version:1,epoch,stageId:ids[generation-1]}});
 const first={objectName:'local',phase:'PUBLISHING',root:root(1),adoption:{after:[]}};
 const second={objectName:'local',phase:'PUBLISHING',root:root(2)};
 await store.set(stageKeys[0]!,first);
 await store.set(stageKeys[1]!,second);
 const checksum=await digest(JSON.stringify(first));
 const ledger=structuredClone(h.meta.get('usage'));
 h.fail();
 await assert.rejects(store.publishBindingRoot(prefix,epoch,'local',ids[0]!,checksum));
 assert.equal(await store.get(rootKey),undefined);
 assert.deepEqual(await store.get(stageKeys[0]!),first);
 assert.deepEqual(h.meta.get('usage'),ledger);
 assert.equal(await store.publishBindingRoot(prefix,epoch,'local',ids[0]!,checksum),true);
 const fresh=new FirefoxIndexedDbStore(h.factory);
 assert.deepEqual(await fresh.get(rootKey),first.root);
 assert.deepEqual(await fresh.get(stageKeys[0]!),{...first,phase:'PUBLISHED'});
 assert.deepEqual(await fresh.get(prefix+':epoch:2:adoptable'),[]);
 assert.equal(await fresh.publishBindingRoot(prefix,epoch,'local',ids[1]!,await digest(JSON.stringify(second))),false);
 assert.deepEqual(await fresh.get(stageKeys[1]!),second);
 assert.deepEqual(await fresh.get(rootKey),first.root);
});

test('REM-R33 resumes bounded partition accounting and preserves independent completion and Stop capacity',async()=>{
 const h=transactionalFactory();
 const a='perch:binding-v2:fixture:alpha:1:1:'+'a'.repeat(64);
 const b='perch:binding-v2:fixture:beta:1:1:'+'b'.repeat(64);
 const oldKey=a+':epoch:1:chunk:fixture';
 const oldValue='44Gt5pmC8J+Zgg==';
 const oldBytes=Buffer.byteLength(oldKey)+Buffer.byteLength(JSON.stringify(oldValue));
 h.entries.set(oldKey,{key:oldKey,value:oldValue,bytes:oldBytes});
 h.meta.set('usage',{key:'usage',bytes:oldBytes,count:1});
 const adapter=new FirefoxIndexedDbStore(h.factory);
 h.fail();
 await assert.rejects(adapter.bindingPhysicalCapacity(a),{code:'STORAGE_UNAVAILABLE'});
 assert.deepEqual(await adapter.get(oldKey),oldValue);
 assert.deepEqual(h.meta.get('usage'),{key:'usage',bytes:oldBytes,count:1});

 const restarted=new FirefoxIndexedDbStore(h.factory);
 const historic=await restarted.bindingPhysicalCapacity(a);
 assert.deepEqual(historic.binding,{bytes:oldBytes,count:1});
 assert.equal(historic.bindingMaximum.bytes,64*1024*1024);
 assert.ok(historic.installationRemaining.bytes<historic.bindingMaximum.bytes);
 const nextKey=a+':epoch:2:chunk:fixture';
 await restarted.set(nextKey,'quoted\\bytes');
 assert.deepEqual((await restarted.bindingPhysicalCapacity(a)).binding,
   {bytes:oldBytes+encodedEntryBytes(nextKey,'quoted\\bytes'),count:2});

 const intent=b+':epoch:3:operation:receipt-fixture';
 h.fail();
 await assert.rejects(restarted.set(intent,{status:'RUNNING'}),{code:'STORAGE_EFFECT_UNKNOWN'});
 assert.equal(await restarted.get(intent),undefined);
 await restarted.set(intent,{status:'RUNNING'});
 const separate=await restarted.bindingPhysicalCapacity(b);
 assert.deepEqual(separate.binding,{bytes:encodedEntryBytes(intent,{status:'RUNNING'}),count:1});
 assert.ok(separate.installationRemaining.bytes<historic.installationRemaining.bytes-300_000);
 // Simulate a filled installation ledger for this admission decision. The
 // packaged Firefox fixture separately exercises actual retained entry bytes.
 const filled=h.meta.get('usage') as {bytes:number;reservedBytes:number};
 h.meta.set('usage',{...filled,bytes:48*1024*1024-256*1024-filled.reservedBytes});
 await assert.rejects(restarted.set(a+':epoch:2:chunk:over','new payload'),{code:'STORAGE_QUOTA'});
 await assert.rejects(restarted.set(a+':epoch:2:operation:late-admission',{status:'RUNNING'}),{code:'STORAGE_QUOTA'});
 const terminal={status:'SUCCEEDED',result:{text:'verified terminal'}};
 await restarted.set(intent,terminal);
 await restarted.set('perch:extension:activation',{enabled:false});
 await restarted.set(intent,{...terminal,gatewayAcceptedAt:Date.now()});
 assert.equal((await restarted.get<{status:string}>(intent))?.status,'SUCCEEDED');
 assert.equal(await restarted.get(oldKey),oldValue);
});
test('REM-R33 restarts a partial physical projection after an older writer updates an already-scanned entry',async()=>{
 const h=transactionalFactory();
 const prefix='perch:binding-v2:fixture:migration:1:1:'+'a'.repeat(64);
 const keys=Array.from({length:17},(_,index)=>prefix+':epoch:1:fixture:'+String(index).padStart(2,'0'));
 const oldWrite=(key:string,value:string)=>{
   const bytes=Buffer.byteLength(key)+Buffer.byteLength(JSON.stringify(value));
   h.entries.set(key,{key,value,bytes});
   const entries=[...h.entries.values()] as {bytes:number}[];
   h.meta.set('usage',{key:'usage',bytes:entries.reduce((sum,row)=>sum+row.bytes,0),count:entries.length});
 };
 for(const key of keys)oldWrite(key,'historical');
 h.intercept((kind,key)=>{if(kind==='get'&&key===keys[16])h.fail();});
 const interrupted=new FirefoxIndexedDbStore(h.factory);
 await assert.rejects(interrupted.bindingPhysicalCapacity(prefix),{code:'STORAGE_UNAVAILABLE'});
 h.intercept(undefined);
 oldWrite(keys[0]!,'legacy update after the previous bounded page');
 const recovered=new FirefoxIndexedDbStore(h.factory);
 const expected=h.meta.get('usage') as {bytes:number;count:number};
 assert.deepEqual((await recovered.bindingPhysicalCapacity(prefix)).binding,{bytes:expected.bytes,count:17});
 assert.equal(await recovered.get(keys[0]!),'legacy update after the previous bounded page');

 // A cached preparation cannot authorize another transaction after the
 // legacy writer invalidates the verified ledger once more.
 oldWrite(keys[1]!,'another retained value written by the old binary');
 const denied=prefix+':epoch:1:fixture:new';
 await assert.rejects(recovered.set(denied,'pending'),{code:'STORAGE_UNAVAILABLE'});
 assert.equal(await recovered.get(denied),undefined);
 const updated=h.meta.get('usage') as {bytes:number;count:number};
 assert.deepEqual((await recovered.bindingPhysicalCapacity(prefix)).binding,{bytes:updated.bytes,count:17});
 await recovered.set(denied,'explicit retry');
 assert.equal(await recovered.get(denied),'explicit retry');
});
test('REM-R33 converts a full-size result and carries late-evidence capacity at ordinary exhaustion',async()=>{
 const h=transactionalFactory();
 const store=new FirefoxIndexedDbStore(h.factory);
 const prefix='perch:binding-v2:fixture:receipts:1:1:'+'a'.repeat(64);
 const key=prefix+':epoch:1:operation:terminal';
 await store.set(key,{status:'RUNNING'});
 const ledger=h.meta.get('usage') as {bytes:number;reservedBytes:number};
 h.meta.set('usage',{...ledger,bytes:48*1024*1024-256*1024-ledger.reservedBytes});
 const metadata={status:'UNKNOWN',result:''};
 const value={...metadata,result:'x'.repeat(384*1024-Buffer.byteLength(JSON.stringify(metadata)))};
 await store.set(key,value);
 assert.deepEqual(await store.get(key),value);
 assert.equal((h.meta.get('usage') as {reservedBytes:number}).reservedBytes,4096);
 await assert.rejects(store.set(prefix+':epoch:1:quota-probe','x'.repeat(4096)),{code:'STORAGE_QUOTA'});
});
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


test("strict checkpoint retention atomically removes only excess exact ordinary roots and metadata across Epochs",async()=>{
 const h=transactionalFactory(),store=new FirefoxIndexedDbStore(h.factory);
 const prefix="perch:binding-v2:inst:workspace:1:2:"+"a".repeat(64);
 const ids=Array.from({length:10},(_,i)=>String(i+1).padStart(8,"0")+"-1111-4111-8111-111111111111");
 const sha256="b".repeat(64);
 const key=(epoch:number,id:string,root=false)=>prefix+":epoch:"+epoch+":"+(root?"root:":"")+"checkpoint:"+id;
 for(let i=0;i<ids.length;i++){
   const epoch=i<5?1:2,id=ids[i]!;
   await store.set(key(epoch,id,true),{version:3,sourceHash:sha256,sourceBytes:12,fields:{},files:{}});
   await store.set(key(epoch,id),{id,revision:"fixture",createdAt:i+1,label:"fixture",pinned:i===0,bytes:12,sha256});
 }
 const hold=prefix+":epoch:1:journal:retained";
 await store.set(hold,{id:"retained",state:"UNKNOWN",paths:["main.pjs"],baseRevision:"fixture",checkpointId:ids[1]});
 const foreign="perch:binding-v2:inst:other:1:2:"+"a".repeat(64)+":epoch:1:checkpoint:"+ids[2];
 await store.set(foreign,{id:ids[2],pinned:false});
 const before=structuredClone(h.meta.get("usage"));
 h.fail();
 await assert.rejects(store.pruneBindingCheckpoints(prefix,2));
 assert.deepEqual(h.meta.get("usage"),before);
 assert.ok(await store.get(key(1,ids[2]!)));
 assert.ok(await store.get(key(1,ids[2]!,true)));
 assert.equal(await store.pruneBindingCheckpoints(prefix,2),3);
 for(let i=0;i<ids.length;i++){
   const epoch=i<5?1:2,id=ids[i]!;
   assert.equal(await store.get(key(epoch,id))!==undefined,i<2||i>=5);
   assert.equal(await store.get(key(epoch,id,true))!==undefined,i<2||i>=5);
 }
 assert.ok(await store.get(hold));
 assert.ok(await store.get(foreign));
 assert.equal(await store.pruneBindingCheckpoints(prefix,2),0);
 const usage=h.meta.get("usage") as {count:number;bytes:number};
 assert.equal(usage.count,h.entries.size);
 assert.equal(usage.bytes,[...h.entries.values()].reduce<number>((total,entry)=>total+(entry as {bytes:number}).bytes,0));
});


test("strict historical checkpoint pin changes only existing matching metadata and survives transaction abort",async()=>{
 const h=transactionalFactory(),store=new FirefoxIndexedDbStore(h.factory);
 const prefix="perch:binding-v2:inst:workspace:1:2:"+"a".repeat(64);
 const id="11111111-1111-4111-8111-111111111111",sha256="b".repeat(64);
 const key=prefix+":epoch:1:checkpoint:"+id,rootKey=prefix+":epoch:1:root:checkpoint:"+id;
 const metadata={id,revision:"fixture",createdAt:1,label:"fixture",pinned:false,bytes:12,sha256};
 const root={version:3,sourceHash:sha256,sourceBytes:12,fields:{},files:{}};
 await store.set(key,metadata);await store.set(rootKey,root);
 const before=structuredClone(h.meta.get("usage"));
 h.fail();
 await assert.rejects(store.setBindingCheckpointPin(prefix,2,1,id,true));
 assert.deepEqual(await store.get(key),metadata);
 assert.deepEqual(h.meta.get("usage"),before);
 await store.setBindingCheckpointPin(prefix,2,1,id,true);
 assert.deepEqual(await store.get(key),{...metadata,pinned:true});
 assert.deepEqual(await store.get(rootKey),root);
 const pinned=structuredClone(h.meta.get("usage"));
 await store.setBindingCheckpointPin(prefix,2,1,id,true);
 assert.deepEqual(h.meta.get("usage"),pinned);
 await assert.rejects(store.setBindingCheckpointPin(prefix,2,3,id,false));
 await store.set(rootKey,{...root,sourceHash:"c".repeat(64)});
 await assert.rejects(store.setBindingCheckpointPin(prefix,2,1,id,false));
 assert.deepEqual(await store.get(key),{...metadata,pinned:true});
 await store.delete(rootKey);
 await assert.rejects(store.setBindingCheckpointPin(prefix,2,1,id,false));
 assert.deepEqual(await store.get(key),{...metadata,pinned:true});
});


test("strict orphan collection marks all retained Epoch roots stages and adoptable chunks before bounded atomic sweep",async()=>{
 const h=transactionalFactory(),store=new FirefoxIndexedDbStore(h.factory);
 const prefix="perch:binding-v2:inst:workspace:1:2:"+"a".repeat(64);
 const key=(epoch:number,suffix:string)=>prefix+":epoch:"+epoch+":"+suffix;
 const hashes=await Promise.all(Array.from({length:101},(_,i)=>digest(Uint8Array.of(i))));
 const encoded=(i:number)=>bytesToBase64(Uint8Array.of(i));
 const chunk=(epoch:number,i:number)=>key(epoch,"chunk:"+hashes[i]+":1");
 const root=(i:number,epoch:number)=>({version:3,sourceHash:"b".repeat(64),sourceBytes:100,fields:{},files:{
   "scratch/a":{sha256:hashes[i],bytes:1,chunks:[{sha256:hashes[i],bytes:1,epoch}]}}});
 for(const [epoch,i] of [[1,1],[1,2],[2,3],[1,4],[2,5]] as const)await store.set(chunk(epoch,i),encoded(i));
 await store.set(key(2,"root:local"),root(1,1));
 await store.set(key(1,"root:checkpoint:11111111-1111-4111-8111-111111111111"),root(2,1));
 const stage="stage:22222222-2222-4222-8222-222222222222";
 await store.set(key(1,stage),{objectName:"local",root:root(4,1)});
 await store.set(key(2,"adoptable"),[hashes[3]+":1"]);
 const currentStage=key(2,stage);
 await store.set(currentStage,{objectName:"local",root:root(5,2),previous:root(1,1),previousEpoch:1});
 for(let i=10;i<45;i++)await store.set(chunk(i%2+1,i),encoded(i));
 const foreign="perch:binding-v2:inst:other:1:2:"+"a".repeat(64)+":epoch:1:chunk:"+hashes[100]+":1";
 await store.set(foreign,encoded(100));
 assert.equal(await store.collectBindingOrphans(prefix,2),0,"Current stage fences sweep");
 await store.delete(currentStage);
 // Former current stage chunk now orphaned: 36 total.
 const before=structuredClone(h.meta.get("usage"));
 h.fail();await assert.rejects(store.collectBindingOrphans(prefix,2));
 assert.deepEqual(h.meta.get("usage"),before);
 assert.equal(await store.collectBindingOrphans(prefix,2),32);
 assert.equal(await store.collectBindingOrphans(prefix,2),4);
 for(const [epoch,i] of [[1,1],[1,2],[2,3],[1,4]] as const)assert.equal(await store.get(chunk(epoch,i)),encoded(i));
 assert.equal(await store.get(chunk(2,5)),undefined);
 assert.equal(await store.get(foreign),encoded(100));
 assert.equal(await store.collectBindingOrphans(prefix,2),0);
 // Unknown retained metadata must not be interpreted by an older collector.
 const unknown=key(1,"future-proof:manifest");
 await store.set(unknown,{reference:chunk(2,51)});
 await store.set(chunk(2,51),encoded(51));
 await assert.rejects(store.collectBindingOrphans(prefix,2),{code:"STORAGE_CORRUPT"});
 assert.deepEqual(await store.get(unknown),{reference:chunk(2,51)});
 assert.equal(await store.get(chunk(2,51)),encoded(51));
 await store.delete(unknown);
 assert.equal(await store.collectBindingOrphans(prefix,2),1);
 // A valid key paired with different bytes cannot prove an ordinary orphan.
 await store.set(chunk(2,50),encoded(19));
 await store.set(chunk(2,51),encoded(51));
 await assert.rejects(store.collectBindingOrphans(prefix,2),{code:"STORAGE_CORRUPT"});
 assert.equal(await store.get(chunk(2,50)),encoded(19));
 assert.equal(await store.get(chunk(2,51)),encoded(51));
 // A missing marked chunk blocks deletion of even known orphan bytes.
 await store.set(chunk(2,50),encoded(50));
 await store.set(chunk(1,1),encoded(100));
 await assert.rejects(store.collectBindingOrphans(prefix,2),{code:"STORAGE_CORRUPT"});
 assert.equal(await store.get(chunk(1,1)),encoded(100));
 assert.equal(await store.get(chunk(2,50)),encoded(50));
 await store.delete(chunk(1,1));
 await assert.rejects(store.collectBindingOrphans(prefix,2));
 assert.equal(await store.get(chunk(2,50)),encoded(50));
});

test('REM-R34 a retained root chunk replacement between verification and sweep preserves every candidate',async()=>{
 const h=transactionalFactory();
 const scope=await resolveBindingStorage({installationId:'inst',workspaceId:'workspace',assignmentGeneration:1,
   bindingGeneration:1,epoch:1,generatorId:'fixture',draftId:''},()=>undefined);
 const live=Uint8Array.of(42),orphan=Uint8Array.of(43);
 const chunk=async(bytes:Uint8Array)=>scope.epochPrefix+':chunk:'+await digest(bytes)+':1';
 const liveKey=await chunk(live),orphanKey=await chunk(orphan);
 class ReplacedChunkStore extends FirefoxIndexedDbStore {
   replace=false;
   override async get<T>(key:string):Promise<T|undefined>{
     const value=await super.get<T>(key);
     if(this.replace&&key===liveKey){this.replace=false;await this.set(key,'LA==');}
     return value;
   }
 }
 const store=new ReplacedChunkStore(h.factory);
 const objects=new BoundObjectStore(store,scope,4*1024*1024);
 await objects.put('local',utf8.encode(JSON.stringify({version:1,files:{'scratch/a':bytesToBase64(live)}})));
 await store.set(orphanKey,bytesToBase64(orphan));
 store.replace=true;
 assert.equal(await objects.collectOrphans(),0);
 assert.equal(await store.get(liveKey),'LA==');
 assert.equal(await store.get(orphanKey),bytesToBase64(orphan));
 await store.set(liveKey,bytesToBase64(live));
 assert.equal(await objects.collectOrphans(),1);
 assert.equal(await store.get(orphanKey),undefined);
 assert.equal(await store.get(liveKey),bytesToBase64(live));
});

test("orphan collection requires an unchanged stage acknowledgement and preserves both verified manifests",async()=>{
 const h=transactionalFactory();
 const scope=await resolveBindingStorage({installationId:"inst",workspaceId:"workspace",assignmentGeneration:1,
   bindingGeneration:2,epoch:2,generatorId:"fixture",draftId:""},()=>undefined);
 const stageId="33333333-3333-4333-8333-333333333333";
 const stageKey=scope.epochPrefix+":stage:"+stageId;
 const ackKey=scope.epochPrefix+":stage-ack:"+stageId;
 class RacingStore extends FirefoxIndexedDbStore {
   corruptOnRead=false;
   replaceChunkOnRead?:string;
   override async get<T>(key:string):Promise<T|undefined>{
     const value=await super.get<T>(key);
     if(this.corruptOnRead&&key===ackKey){
       this.corruptOnRead=false;
       await this.set(key,{...value,stageDigest:"0".repeat(64)});
     }
     if(this.replaceChunkOnRead===key){
       this.replaceChunkOnRead=undefined;
       await this.set(key,"AAAA");
     }
     return value;
   }
 }
 const store=new RacingStore(h.factory);
 const objects=new BoundObjectStore(store,scope,4*1024*1024);
 const rootKey=scope.epochPrefix+":root:local";
 const prior=Uint8Array.of(1,2,3),intended=Uint8Array.of(4,5,6),unrelated=Uint8Array.of(7,8,9);
 const chunk=async(bytes:Uint8Array)=>scope.epochPrefix+":chunk:"+await digest(bytes)+":"+bytes.length;
 const payload=(bytes:Uint8Array)=>utf8.encode(JSON.stringify({version:1,files:{"scratch/file":bytesToBase64(bytes)}}));
 await objects.put("local",payload(prior));
 const previous=await store.get(rootKey);
 await objects.put("local",payload(intended));
 const stage={objectName:"local",phase:"PUBLISHING",root:await store.get(rootKey),previous};
 const priorKey=await chunk(prior),intendedKey=await chunk(intended),orphanKey=await chunk(unrelated);
 await store.set(stageKey,stage);
 await store.set(orphanKey,bytesToBase64(unrelated));
 assert.equal(await objects.collectOrphans(),0);
 const inspection=await inspectBoundStage(store,scope.epochPrefix,stageId);
 assert.equal(inspection.observedState,"STAGED_ROOT");
 await acknowledgeHistoricalStage(store,scope.epochPrefix,inspection,"Verified the exact published pointer and both file versions.");
 const acknowledgement=await store.get(ackKey);

 // Inspection receives the original acknowledgement. The strict transaction
 // must still observe its replacement and retain the unrelated candidate.
 store.corruptOnRead=true;
 assert.equal(await objects.collectOrphans(),0);
 assert.equal(await store.get(orphanKey),bytesToBase64(unrelated));
 await store.set(ackKey,acknowledgement);
 await store.set(priorKey,bytesToBase64(intended));
 assert.equal(await objects.collectOrphans(),0);
 assert.equal(await store.get(orphanKey),bytesToBase64(unrelated));
 await store.set(priorKey,bytesToBase64(prior));
 store.replaceChunkOnRead=orphanKey;
 assert.equal(await objects.collectOrphans(),0);
 assert.equal(await store.get(orphanKey),"AAAA");
 await store.set(orphanKey,bytesToBase64(unrelated));

 assert.equal(await objects.collectOrphans(),1);
 assert.equal(await store.get(orphanKey),undefined);
 assert.equal(await store.get(priorKey),bytesToBase64(prior));
 assert.equal(await store.get(intendedKey),bytesToBase64(intended));
 assert.deepEqual(await store.get(stageKey),stage);
 assert.deepEqual(await store.get(ackKey),acknowledgement);
});


test("strict operation retention removes only acknowledged ordinary expired records and preserves unresolved evidence",async()=>{
 const h=transactionalFactory(),store=new FirefoxIndexedDbStore(h.factory);
 const prefix="perch:binding-v2:install:workspace:1:1:"+"a".repeat(64);
 const now=Date.now(),old=now-8*86400000,recent=now-900000;
 const key=(id:string,epoch=1)=>prefix+":epoch:"+epoch+":operation:"+id;
 const row=(id:string,createdAt=old,epoch=1)=>({operationId:id,epoch,status:"SUCCEEDED",createdAt,deadlineMs:createdAt+1000,gatewayAcceptedAt:createdAt+100,resultExpiresAt:createdAt+600000,result:{data:"fixture"}});
 await store.set(key("expired"),row("expired"));
 await store.set(key("recent",2),row("recent",recent,2));
 await store.set(key("unknown"),{...row("unknown"),status:"UNKNOWN"});
 const {gatewayAcceptedAt:_,...unacknowledged}=row("unacknowledged");
 await store.set(key("unacknowledged"),unacknowledged);
 await store.set(key("held"),row("held"));
 await store.set(prefix+":epoch:1:journal:hold",{id:"hold",state:"UNKNOWN",paths:["main.pjs"],baseRevision:"base",gatewayOperationId:"held"});
 await store.set(key("live",2),{...row("live",now,2),deadlineMs:now+60000,gatewayAcceptedAt:now});
 const foreign=key("foreign").replace("workspace:1","foreign:1");
 await store.set(foreign,row("foreign"));
 const ledger=structuredClone(h.meta.get("usage"));
 h.fail();await assert.rejects(store.pruneBindingOperations(prefix,2));
 assert.deepEqual(h.meta.get("usage"),ledger);
 assert.deepEqual(await store.get(key("expired")),row("expired"));
 assert.equal(await store.pruneBindingOperations(prefix,2),2);
 assert.equal(await store.get(key("expired")),undefined);
 const {result:_result,resultExpiresAt:__,...summary}=row("recent",recent,2);
 assert.deepEqual(await store.get(key("recent",2)),summary);
 for(const id of ["unknown","unacknowledged","held"])assert.ok(await store.get(key(id)));
 assert.ok(await store.get(key("live",2)));assert.ok(await store.get(foreign));
 assert.equal(await store.pruneBindingOperations(prefix,2),0);
});

test("strict transfer retirement removes only expired proven predecessor stages and keeps unresolved or foreign evidence",async()=>{
 const h=transactionalFactory(),store=new FirefoxIndexedDbStore(h.factory);
 const prefix="perch:binding-v2:install:workspace:1:1:"+"a".repeat(64);
 const now=Date.now(),id=(i:number)=>String(i).padStart(8,"0")+"-1111-4111-8111-111111111111";
 const stem=(i:number,epoch=1)=>prefix+":epoch:"+epoch+":transfer:"+id(i);
 const row=(i:number,state:string)=>({version:2,transitionId:id(i+10),target:"w2.workspace.1.1",grantId:"grant",
   path:"scratch/file",encoding:"base64",totalBytes:1,sha256:"b".repeat(64),expiresAt:now-1000,
   cursor:1,state,chunks:[{offset:0,bytes:1,sha256:"b".repeat(64)}],
   start:{operationId:"start-"+i,operationKey:null,digest:"c".repeat(64)}});
 for(const [i,state,epoch] of [[1,"OPEN",1],[2,"HOLD",1],[3,"OPEN",2],[4,"COMMITTING",1],[5,"OPEN",1]] as const){
   await store.set(stem(i,epoch)+":meta",row(i,state));
   await store.set(stem(i,epoch)+":chunk:0","AQ==");
 }
 const heldJournal=prefix+":epoch:1:journal:held";
 await store.set(heldJournal,{id:"held",state:"UNKNOWN",paths:["scratch/file"],baseRevision:"base",gatewayOperationId:"start-5"});
 const foreign=stem(6).replace("workspace:1","foreign:1");
 await store.set(foreign+":meta",row(6,"OPEN"));await store.set(foreign+":chunk:0","AQ==");
 const before=structuredClone(h.meta.get("usage"));
 h.fail();await assert.rejects(store.pruneBindingTransfers(prefix,2));
 assert.deepEqual(h.meta.get("usage"),before);assert.ok(await store.get(stem(1)+":meta"));
 assert.equal(await store.pruneBindingTransfers(prefix,2),2);
 assert.equal(await store.get(stem(1)+":meta"),undefined);
 assert.equal(await store.get(stem(1)+":chunk:0"),undefined);
 for(const [i,epoch] of [[2,1],[3,2],[4,1],[5,1]] as const){
   assert.ok(await store.get(stem(i,epoch)+":meta"));assert.equal(await store.get(stem(i,epoch)+":chunk:0"),"AQ==");
 }
 assert.ok(await store.get(foreign+":meta"));assert.ok(await store.get(heldJournal));
 assert.equal(await store.pruneBindingTransfers(prefix,2),0);
});


test("terminal retention preserves transfer references and uncorrelated historical journals",async()=>{
 const h=transactionalFactory(),store=new FirefoxIndexedDbStore(h.factory);
 const prefix="perch:binding-v2:install:workspace:1:1:"+"a".repeat(64);
 const old=Date.now()-8*86400000;
 const key=(id:string)=>prefix+":epoch:1:operation:"+id;
 const row=(id:string)=>({operationId:id,epoch:1,status:"SUCCEEDED",createdAt:old,deadlineMs:old+1000,gatewayAcceptedAt:old+100,resultExpiresAt:old+600000,result:{data:"fixture"}});
 for(const id of ["start","commit","ordinary"])await store.set(key(id),row(id));
 const transfer=prefix+":epoch:1:transfer:11111111-1111-4111-8111-111111111111:meta";
 await store.set(transfer,{target:"w2.workspace.1.1",grantId:"grant",path:"scratch/file",encoding:"base64",totalBytes:0,sha256:"b".repeat(64),expiresAt:old,cursor:0,state:"HOLD",chunks:[],start:{operationId:"start",operationKey:null,digest:"c".repeat(64)},commit:{operationId:"commit",operationKey:null}});
 const journal=prefix+":epoch:1:journal:uncorrelated";
 await store.set(journal,{id:"uncorrelated",state:"UNKNOWN",paths:["main.pjs"],baseRevision:"base"});
 const ledger=structuredClone(h.meta.get("usage"));
 assert.equal(await store.pruneBindingOperations(prefix,2),0);
 assert.deepEqual(h.meta.get("usage"),ledger);
 for(const id of ["start","commit","ordinary"])assert.deepEqual(await store.get(key(id)),row(id));
 await store.set(journal,{id:"uncorrelated",state:"UNKNOWN",paths:["main.pjs"],baseRevision:"base",resolvedByOperator:true});
 assert.equal(await store.pruneBindingOperations(prefix,2),1);
 assert.equal(await store.get(key("ordinary")),undefined);
 for(const id of ["start","commit"])assert.deepEqual(await store.get(key(id)),row(id));
 assert.ok(await store.get(transfer));
});


test("predecessor transfer retirement requires exact terminal receipt identity and destination",async()=>{
 const h=transactionalFactory(),store=new FirefoxIndexedDbStore(h.factory);
 const prefix="perch:binding-v2:install:workspace:1:1:"+"a".repeat(64),old=Date.now()-600000;
 const id=(i:number)=>String(i).padStart(8,"0")+"-1111-4111-8111-111111111111";
 const key=(i:number)=>prefix+":epoch:1:transfer:"+id(i)+":meta";
 const row=(i:number)=>({version:2,transitionId:id(i+10),target:"w2.workspace.1.1",grantId:"grant",path:"scratch/file",encoding:"base64",totalBytes:0,sha256:"b".repeat(64),expiresAt:old,cursor:0,state:"COMMITTED",chunks:[],start:{operationId:"start-"+i,operationKey:null,digest:"c".repeat(64)},commit:{operationId:"commit-"+i,operationKey:null},result:{status:"SUCCEEDED",transferId:id(i),commitOperationId:"commit-"+i,commitOperationKey:null,committed:["scratch/file"]}});
 await store.set(key(1),row(1));
 await store.set(key(2),{...row(2),result:{...row(2).result,transferId:id(1)}});
 await store.set(key(3),{...row(3),result:{...row(3).result,committed:["scratch/foreign"]}});
 assert.equal(await store.pruneBindingTransfers(prefix,2),1);
 assert.equal(await store.get(key(1)),undefined);
 assert.ok(await store.get(key(2)));assert.ok(await store.get(key(3)));
 assert.equal(await store.pruneBindingTransfers(prefix,2),0);
});

test("strict operation CAS rejects stale expected values and preserves payload and quota ledger on abort",async()=>{
 const h=transactionalFactory(),store=new FirefoxIndexedDbStore(h.factory),key="perch:operation";
 const intent={status:"RUNNING"},terminal={status:"SUCCEEDED",result:42};
 assert.equal(await store.compareAndSet(key,undefined,intent),true);
 const before=structuredClone(h.meta.get("usage"));
 assert.equal(await store.compareAndSet(key,undefined,terminal),false);
 assert.equal(await store.compareAndSet(key,{status:"REJECTED"},terminal),false);
 assert.deepEqual(await store.get(key),intent);assert.deepEqual(h.meta.get("usage"),before);
 h.fail();await assert.rejects(()=>store.compareAndSet(key,intent,terminal));
 assert.deepEqual(await store.get(key),intent);assert.deepEqual(h.meta.get("usage"),before);
 assert.equal(await store.compareAndSet(key,intent,terminal),true);
 assert.deepEqual(await store.get(key),terminal);
 assert.deepEqual(h.meta.get("usage"),{key:"usage",bytes:encodedEntryBytes(key,terminal),count:1});
});

test('REM-R19 strict journal acknowledgement compares the exact local root in its write transaction',async()=>{
 const h=transactionalFactory(),store=new FirefoxIndexedDbStore(h.factory);
 const epoch='perch:binding-v2:install:workspace:1:1:'+'a'.repeat(64)+':epoch:3';
 const key=epoch+':journal:held',rootKey=epoch+':root:local';
 const original={id:'held',state:'UNKNOWN'},acknowledged={...original,resolvedByOperator:true,operatorEvidence:'Inspected.'};
 const superseded={revision:'first'},root={revision:'current'};
 await store.set(key,original);
 await store.set(rootKey,superseded);
 await store.set(rootKey,root);
 const before=structuredClone(h.meta.get('usage'));

 assert.equal(await store.compareAndSet(key,original,acknowledged,undefined,{key:rootKey,expected:superseded}),false);
 await assert.rejects(store.compareAndSet(key,original,acknowledged,undefined,{
  key:rootKey.replace(':epoch:3:',':epoch:4:'),expected:root,
 }),{code:'INVALID_INPUT'});
 assert.deepEqual(await store.get(key),original);
 assert.deepEqual(h.meta.get('usage'),before);

 h.fail();
 await assert.rejects(store.compareAndSet(key,original,acknowledged,undefined,{key:rootKey,expected:root}));
 assert.deepEqual(await store.get(key),original);
 assert.deepEqual(h.meta.get('usage'),before);
 assert.equal(await store.compareAndSet(key,original,acknowledged,undefined,{key:rootKey,expected:root}),true);
 assert.deepEqual(await store.get(key),acknowledged);
 assert.deepEqual(await store.get(rootKey),root);
});


test('REM-R14 original primary projection and late ACK convert reserved metadata under repeated ordinary exhaustion',async()=>{
 const h=transactionalFactory(),store=new FirefoxIndexedDbStore(h.factory),generation=new LocalAuthorityGeneration();
 const installationId=crypto.randomUUID(),proof:VerifiedOperationJournal={
   operationId:crypto.randomUUID(),grantId:'original-grant',deadlineMs:60_000,tool:'write',
   phase:'DISPATCHED',mayProgress:true,terminalDigest:null,
   scope:{installationId,pairingInstanceId:crypto.randomUUID(),workspaceId:'receipt',connectorId:'connector',
     assignmentGeneration:2,bindingGeneration:3,bindingRevision:4,epoch:5,nativeIdentityDigest:'c'.repeat(64),
     permissions:['READ_SOURCE','WRITE_SOURCE'],tabId:8,documentId:'original-document',expiresAt:Number.MAX_SAFE_INTEGER},
 };
 const journal=journalKey(proof),key=journal.replace(':operation:',':compat:completion:');
 const other='perch:binding-v2:'+installationId+':other:1:1:'+'a'.repeat(64),ordinary=other+':epoch:1:fixture:fill';
 const legacy='b'.repeat(64),intent='v2:'+'a'.repeat(64);
 const original={operationId:proof.operationId,tool:proof.tool,epoch:proof.scope.epoch,deadlineMs:proof.deadlineMs,
   digest:legacy,createdAt:100,status:'RUNNING',segments:[],steps:[]};
 const hash=(value:string)=>createHash('sha256').update(value,'utf8').digest('hex');
 const canonical=(value:unknown):string=>Array.isArray(value)?'['+value.map(canonical).join(',')+']':
   value!==null&&typeof value==='object'?'{'+Object.keys(value).sort()
     .map(k=>JSON.stringify(k)+':'+canonical((value as Record<string,unknown>)[k])).join(',')+'}':JSON.stringify(value);
 const receipt=(value:unknown)=>'v2:'+hash(canonical(value));
 let now=1000,loseLate=true;
 const sent:{phase:string;wireDigest:string;receipt:string}[]=[];
 const send=async(_:string,init:RequestInit)=>{
   const wire=String(init.body),body=JSON.parse(wire) as {phase:string;operationId:string;result:unknown};
   sent.push({phase:body.phase,wireDigest:hash(wire),receipt:receipt(body.result)});
   if(body.phase==='SUCCEEDED'&&loseLate)throw Error('Synthetic loss of the late ACK');
   return Response.json({ok:true,phase:body.phase,operationId:body.operationId,receiptDigest:receipt(body.result),
     terminalAccepted:body.phase==='UNKNOWN',observationAccepted:body.phase==='SUCCEEDED'});
 };
 await store.set(journal,original);
 await store.set(ordinary,'');
 const outbox=new CompletionOutbox(store,send,()=>now);
 await outbox.reserve(proof,'tab-instance','https://gateway.test',intent,legacy,generation.fence());
 await outbox.confirmStart({...proof,phase:'RUNNING'},intent,generation.fence());
 // The deterministic IDB event fixture simulates pre-existing ordinary
 // allocation in the global ledger, then performs real adapter writes for
 // every released byte. It is not a Firefox disk/physical-size measurement.
 const ledger=h.meta.get('usage') as {bytes:number;reservedBytes:number};
 h.meta.set('usage',{...ledger,bytes:48*1024*1024-256*1024-ledger.reservedBytes});
 const refill=async()=>{
   const room=(await store.bindingPhysicalCapacity(other)).installationRemaining.bytes;
   if(room)await store.set(ordinary,(await store.get<string>(ordinary))!+'x'.repeat(room));
   assert.equal((await store.bindingPhysicalCapacity(other)).installationRemaining.bytes,0);
 };
 const cas=store.compareAndSet.bind(store);
 store.compareAndSet=async <T>(target:string,expected:unknown,value:T,fence?:Parameters<typeof cas>[3],
     localRoot?:Parameters<typeof cas>[4])=>{
   const committed=await cas(target,expected,value,fence,localRoot);
   const next=value as {acceptance?:unknown;status?:string},prior=expected as {acceptance?:unknown};
   if(committed&&(target===key&&next.acceptance&&!prior.acceptance||target===journal&&next.status==='UNKNOWN'))
     await refill();
   return committed;
 };
 generation.invalidate();now=proof.deadlineMs;
 assert.equal(await outbox.drain(),now);
 await refill(); // even a small recovery transition can free ordinary bytes
 assert.equal(await outbox.drain(),now+24*60*60*1000);
 const primary=await store.get<{terminal:unknown;terminalDigest:string;projected:boolean;acceptance:{receiptDigest:string};metadataReserve?:string}>(key);
 assert.ok(primary?.projected);
 assert.ok(primary.metadataReserve&&primary.metadataReserve.length>512);
 const primaryJournal=await store.get(journal);
 assert.deepEqual(primary.terminal,primaryJournal);
 assert.equal(primary.terminalDigest,hash(JSON.stringify(primaryJournal)));
 const lateResult={operationId:proof.operationId,status:'SUCCEEDED',effectState:'VERIFIED',data:{fixture:'\u{1f600}'.repeat(45_000)}};
 const late={...original,status:'SUCCEEDED',result:lateResult,resultExpiresAt:700_000};
 assert.equal(await outbox.record(journal,proof.scope,late),key);
 await refill();
 assert.equal(await outbox.deliverRecorded(key),now+1000);
 now+=1000;loseLate=false;
 const restartedStore=new FirefoxIndexedDbStore(h.factory),restarted=new CompletionOutbox(restartedStore,send,()=>now);
 assert.equal(await restarted.drain(),null);
 const retained=await restartedStore.get<{terminal:unknown;terminalDigest:string;metadataReserve?:string;
   late:{terminal:unknown;terminalDigest:string;acceptance:{receiptDigest:string;terminalAccepted:boolean}}}>(key);
 assert.ok(retained);
 assert.deepEqual(retained.terminal,primaryJournal);
 assert.deepEqual(await restartedStore.get(journal),primaryJournal);
 assert.equal(retained.terminalDigest,primary.terminalDigest);
 assert.deepEqual(retained.late.terminal,late);
 assert.equal(retained.late.terminalDigest,hash(JSON.stringify(late)));
 assert.equal(retained.late.acceptance.receiptDigest,receipt(lateResult));
 assert.equal(retained.late.acceptance.terminalAccepted,false);
 assert.equal(retained.metadataReserve,undefined,'Unused metadata padding is released only after the final ACK is durable');
 assert.deepEqual(sent.map(row=>row.phase),['UNKNOWN','SUCCEEDED','SUCCEEDED']);
 assert.deepEqual(sent[2],sent[1]);
 assert.equal(await restarted.drain(),null);
});
