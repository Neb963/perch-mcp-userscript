import { FirefoxIndexedDbStore } from '../../apps/extension/src/indexeddb-store.js';
import { LocalAuthorityGeneration } from '../../apps/extension/src/local-authority.js';
import { digest } from '../../apps/extension/src/native-types.js';
import { installExtensionStateBroker, type ExtensionRuntime, type ExtensionSender } from '../../apps/extension/src/state-broker.js';
import type { RootPublicationClaim } from '../../packages/contracts/src/operations-v2.js';
import { legacyOperationJson } from '../../packages/contracts/src/canonical-operation.js';
import type { Transfer } from '../../apps/extension/src/transfer-state.js';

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

export async function runPublicationExpiry(databaseName:string,expiring:'permit'|'transfer'='permit'){
  let database!:IDBDatabase;
  const factory={open(_name:string,version:number){
    const request=indexedDB.open(databaseName,version);
    request.addEventListener('success',()=>{database=request.result;});
    return request;
  }} as IDBFactory;
  const store=new FirefoxIndexedDbStore(factory);
  const installationId=crypto.randomUUID(),stageId=crypto.randomUUID(),operationId=crypto.randomUUID();
  const nativeIdentityDigest='a'.repeat(64),publicationPrefix=`perch:binding-v2:${installationId}:workspace:1:1:${nativeIdentityDigest}:epoch:1`;
  const stagedKey=publicationPrefix+':stage:'+stageId;
  const stage={objectName:'local',phase:'PUBLISHING',operationId,root:{version:3,sourceHash:'a'.repeat(64),
    sourceBytes:2,fields:{generation:1},files:{},publication:{version:1,epoch:1,stageId}}};
  await store.set('perch:installation-id',installationId);
  await store.set(stagedKey,stage);
  const stageDigest=await digest(JSON.stringify(stage));
  const issuedAt=Date.now();
  const transferId=crypto.randomUUID(),transferKey=publicationPrefix+':transfer:'+transferId+':meta';
  const operationKey='k2.'+issuedAt+'.'+crypto.randomUUID();
  const expected:Transfer={version:2,transitionId:crypto.randomUUID(),target:'w2.workspace.1.1',grantId:'grant',
    state:'DISPATCHED',path:'scratch/fixture',encoding:'base64',totalBytes:1,cursor:1,
    expiresAt:issuedAt+1500,sha256:await digest(Uint8Array.of(42)),chunks:[],commit:{operationId,operationKey}};
  expected.chunks=[{offset:0,bytes:1,sha256:expected.sha256}];
  const staging=expiring==='transfer'?{argsDigest:await digest(legacyOperationJson({mode:'commit',transferId})),
    operationKey,recoveryOnly:false,commitTransferId:transferId}:undefined;
  if(staging){
    await store.set(transferKey,expected);
    await store.set(transferKey.replace(/:meta$/,':chunk:0'),'Kg==');
  }
  const claim:RootPublicationClaim={operationId,segment:{kind:'source-publication',sequence:0,digest:'b'.repeat(64)},
    window:{issuedAt,expiresAt:issuedAt+(staging?5000:1500)}};
  const url='https://perchance.org/fixture#edit',sender:ExtensionSender={id:'fixture@extension',frameId:0,
    documentId:crypto.randomUUID(),documentLifecycle:'active',url,origin:'https://perchance.org',tab:{id:1,url}};
  const scope={installationId,nativeIdentityDigest,pairingInstanceId:'pair',workspaceId:'workspace',connectorId:'connector',
    assignmentGeneration:1,bindingGeneration:1,bindingRevision:1,epoch:1,tabId:1,documentId:sender.documentId!,
    permissions:['READ_SOURCE','WRITE_SOURCE'],expiresAt:issuedAt+10_000,rootPublicationFenceVersion:1 as const};
  const listeners:Array<(message:unknown,sender:ExtensionSender)=>Promise<unknown>|undefined>=[];
  const runtime:ExtensionRuntime={id:sender.id!,onMessage:{addListener:listener=>listeners.push(listener)},
    sendMessage:message=>Promise.resolve(listeners[0]!(message,sender))};
  const generation={installation:new LocalAuthorityGeneration(),session:new LocalAuthorityGeneration()};
  installExtensionStateBroker(runtime,store,async()=>true,async()=>scope,async()=>null,async (_sender,id)=>({scope,
    operationId:id,grantId:'grant',phase:'RUNNING',tool:'write',deadlineMs:issuedAt+10_000,mayProgress:true,
    terminalDigest:null,rootPublication:claim,rootPublicationObservedAt:Date.now(),...(staging?{staging}:{}),
  }),()=>generation);
  let blocker:IDBTransaction|undefined,released=false,registered=false;
  const transaction=database.transaction.bind(database);
  database.transaction=(stores,mode,options)=>{
    if(mode==='readwrite'&&!blocker){
      blocker=transaction(stores,mode,options);
      const meta=blocker.objectStore('meta');
      const keepAlive=()=>{if(!released)meta.get('usage').onsuccess=keepAlive;};
      keepAlive();
      registered=true;
    }
    return transaction(stores,mode,options);
  };
  const releaseTimer=setTimeout(()=>{released=true;},2000);
  try{
    const reply=await runtime.sendMessage({type:'PERCH_EXTENSION_STORE_V1',op:'publish_root',key:publicationPrefix,
      requestId:crypto.randomUUID(),value:{name:'local',stageId,digest:stageDigest,claim,...(staging?{transferId}:{})}}) as {ok:boolean;code?:string};
    const outcome=reply.ok?'COMMITTED':reply.code;
    released=true;
    const root=await store.get(publicationPrefix+':root:local'),retained=await store.get(stagedKey);
    const transfer=staging?await store.get(transferKey):undefined;
    const chunk=staging?await store.get(transferKey.replace(/:meta$/,':chunk:0')):undefined;
    return {outcome,registered,durability:blocker?.durability,check:{root:root??null,stage:retained,
      ...(staging?{transferUnchanged:JSON.stringify(transfer)===JSON.stringify(expected),chunk}: {})}};
  }finally{clearTimeout(releaseTimer);released=true;database.transaction=transaction;}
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
