import { FirefoxIndexedDbStore } from '../../apps/extension/src/indexeddb-store.js';
import { LocalAuthorityGeneration } from '../../apps/extension/src/local-authority.js';
import { digest } from '../../apps/extension/src/native-types.js';
import { pinRestrictedPublicationWindow } from '../../apps/extension/src/private-compute.js';

const key = 'perch:test-fence';
const prefix = 'perch:binding-v2:fixture:workspace:1:1:' + 'a'.repeat(64);
const rootKey = prefix + ':epoch:1:root:local';
const stageKey = (id: string) => prefix + ':epoch:1:stage:' + id;

export async function run(databaseName: string, inspect?: string[]) {
  let database!: IDBDatabase;
  const factory = {
    open(_name: string, version: number) {
      const request = indexedDB.open(databaseName, version);
      request.addEventListener('success', () => { database = request.result; });
      return request;
    },
  } as IDBFactory;
  const store = new FirefoxIndexedDbStore(factory);
  if (inspect) {
    return {
      value: await store.get(key), root: await store.get(rootKey),
      phases: await Promise.all(inspect.map(async id => (await store.get<{phase:string}>(stageKey(id)))?.phase)),
    };
  }

  await store.set(key, 'prior');
  const blocker = database.transaction(['entries', 'meta'], 'readwrite', { durability: 'strict' });
  const meta = blocker.objectStore('meta');
  let released = false;
  const keepAlive = () => { if (!released) meta.get('usage').onsuccess = keepAlive; };
  keepAlive();

  const generation = new LocalAuthorityGeneration();
  const fence = generation.fence();
  let registered!: () => void;
  const queued = new Promise<void>(resolve => { registered = resolve; });
  const blocked = store.set(key, 'revoked write', {
    check: fence.check,
    watch(abort) {
      const unwatch = fence.watch(abort);
      registered();
      return unwatch;
    },
  }).then(() => 'COMMITTED', error => error.code);
  await queued;
  generation.invalidate();
  released = true;
  const outcome = await blocked;
  const retained = await store.get(key);

  const ids = [crypto.randomUUID(), crypto.randomUUID()];
  const staged = ids.map((id, i) => ({
    objectName: 'local', phase: 'PUBLISHING',
    root: { version: 3, sourceHash: 'a'.repeat(64), sourceBytes: 2, fields: { generation: i + 1 }, files: {},
      publication: { version: 1, epoch: 1, stageId: id } },
  }));
  for (const [index, id] of ids.entries()) await store.set(stageKey(id), staged[index]);
  const digests = await Promise.all(staged.map(stage => digest(JSON.stringify(stage))));
  const commits = await Promise.all(ids.map((id, index) =>
    store.publishBindingRoot(prefix, 1, 'local', id, digests[index]!)));
  return { retained, outcome, ids, commits, durability: blocker.durability };
}

export async function runPublicationExpiry(databaseName:string){
  let database!:IDBDatabase;
  const factory={open(_name:string,version:number){
    const request=indexedDB.open(databaseName,version);
    request.addEventListener('success',()=>{database=request.result;});
    return request;
  }} as IDBFactory;
  const store=new FirefoxIndexedDbStore(factory);
  const id=crypto.randomUUID();
  const stage={objectName:'local',phase:'PUBLISHING',root:{version:3,sourceHash:'a'.repeat(64),
    sourceBytes:2,fields:{generation:1},files:{},publication:{version:1,epoch:1,stageId:id}}};
  await store.set(stageKey(id),stage);
  const stageDigest=await digest(JSON.stringify(stage));
  let blocker:IDBTransaction|undefined,released=false,registered=false;
  const issuedAt=Date.now();
  const timer=pinRestrictedPublicationWindow({issuedAt,expiresAt:issuedAt+1500})!.fence;
  try{
    const outcome=await store.publishBindingRoot(prefix,1,'local',id,stageDigest,{
      check(){
        timer.check();
        if(!blocker){
          blocker=database.transaction(['entries','meta'],'readwrite',{durability:'strict'});
          const meta=blocker.objectStore('meta');
          const keepAlive=()=>{if(!released)meta.get('usage').onsuccess=keepAlive;};
          keepAlive();
        }
      },
      watch(abort){
        registered=true;
        return timer.watch(()=>{released=true;abort();});
      },
    }).then(()=> 'COMMITTED',error=>error.code);
    released=true;
    const root=await store.get(rootKey),retained=await store.get(stageKey(id));
    return {outcome,registered,durability:blocker?.durability,check:{root:root??null,stage:retained}};
  }finally{released=true;}
}

export async function runCapacity(databaseName:string) {
  const factory = {open:(_name:string,version:number)=>indexedDB.open(databaseName,version)} as IDBFactory;
  const store = new FirefoxIndexedDbStore(factory);
  const scopeA='perch:binding-v2:fixture:alpha:1:1:'+'a'.repeat(64);
  const scopeB='perch:binding-v2:fixture:beta:1:1:'+'b'.repeat(64);
  const operation=scopeB+':epoch:1:operation:fixture';
  const stopKey='perch:operator-stop:'+'c'.repeat(64)+':beta';
  await store.setIfAbsent(stopKey,false);
  await store.set(operation,{status:'RUNNING'});
  const start=await navigator.storage.estimate();
  let room=(await store.bindingPhysicalCapacity(scopeA)).installationRemaining.bytes;
  for(let i=0;room>0;i++){
    const key=scopeA+':epoch:'+String(i%2+1)+':fixture:'+i;
    const encodedLength=Math.min(room,15*1024*1024)-new TextEncoder().encode(key).length-2;
    if(encodedLength<0)throw Error('Fixture reached a non-writable byte remainder');
    // Independent ASCII sizing includes the physical JSON quotes and key.
    // Vary the chosen base64 digits to exercise representative storage use.
    const chunk=new Uint8Array(48*1024);
    let encoded='';
    while(encoded.length<encodedLength){
      crypto.getRandomValues(chunk);
      encoded+=btoa(String.fromCharCode(...chunk));
    }
    await store.set(key,encoded.slice(0,encodedLength));
    room=(await store.bindingPhysicalCapacity(scopeA)).installationRemaining.bytes;
  }
  const full=await store.bindingPhysicalCapacity(scopeA);
  const physical=await navigator.storage.estimate();
  const admission=await store.set(scopeA+':epoch:2:fixture:denied','new')
    .then(()=> 'COMMITTED',error=>error.code);
  const terminal={status:'SUCCEEDED',result:{fixture:'protected result'}};
  await store.set(stopKey,true);
  await store.set('perch:extension:activation',{enabled:false});
  await store.set(operation,terminal);
  await store.set(operation,{...terminal,gatewayAcceptedAt:Date.now()});
  return {full,admission,bindingB:(await store.bindingPhysicalCapacity(scopeB)).binding,
    usageBefore:start.usage??null,usageAfter:physical.usage??null,
    completed:await store.get(operation),stop:await store.get(stopKey),activation:await store.get('perch:extension:activation')};
}

export async function runLegacyLedger(databaseName:string) {
  let database!: IDBDatabase;
  const factory={open(_name:string,version:number){
    const request=indexedDB.open(databaseName,version);
    request.addEventListener('success',()=>{database=request.result;});
    return request;
  }} as IDBFactory;
  const store=new FirefoxIndexedDbStore(factory);
  const entry=prefix+':epoch:1:fixture:old';
  const future=prefix+':epoch:1:fixture:blocked';
  await store.set(entry,'old');
  const before=await store.bindingPhysicalCapacity(prefix);
  const value='same entry retained after downgrade';
  const bytes=new TextEncoder().encode(entry+JSON.stringify(value)).length;
  await new Promise<void>((resolve,reject)=>{
    const tx=database.transaction(['entries','meta'],'readwrite',{durability:'strict'});
    tx.objectStore('entries').put({key:entry,value,bytes});
    tx.objectStore('meta').put({key:'usage',bytes,count:1});
    tx.oncomplete=()=>resolve();
    tx.onabort=()=>reject(tx.error);
  });
  const outcome=await store.set(future,'must not be staged').then(()=> 'COMMITTED',error=>error.code);
  const after=await store.bindingPhysicalCapacity(prefix);
  return {bytes,before:before.binding,after:after.binding,outcome,retained:await store.get(entry),blocked:(await store.get(future))??null};
}
