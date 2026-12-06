import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { nativeBytes, NativeAdapter } from '../../apps/extension/src/adapter.js';
import { BrowserController } from '../../apps/extension/src/controller.js';
import { developmentInfo } from '../../apps/extension/src/development-save.js';
import { MemoryStore } from '../../apps/extension/src/storage.js';
import { BrowserError, utf8 } from '../../apps/extension/src/native-types.js';
import { VirtualFileSystem } from '../../apps/extension/src/vfs.js';
import type { GatewayTransport } from '../../apps/extension/src/transport.js';

test('page-realm ArrayBuffer preserves binary and empty bytes, rejecting stale declared lengths', async () => {
  const context = vm.createContext({});
  const result = vm.runInContext('({bytes:new Uint8Array([0,255,1,128,5]),zero:new ArrayBuffer(0),Uint8Array})',context) as {
    bytes:Uint8Array;zero:ArrayBuffer;Uint8Array:Uint8ArrayConstructor;
  };
  assert.deepEqual([...await nativeBytes(result.bytes.buffer,result.Uint8Array,5)],[0,255,1,128,5]);
  assert.equal((await nativeBytes(result.zero,result.Uint8Array,0)).length,0);
  await assert.rejects(nativeBytes(result.bytes.buffer,result.Uint8Array,4),
    (e:unknown)=>e instanceof BrowserError && e.code==='STALE_REVISION');
});

test('opaque foreign ArrayBuffer can use the page typed-array constructor without byte truncation', async () => {
  const raw = Uint8Array.from([0,255,2,127,255]);
  // Simulates a Firefox cross-compartment Xray/Proxy. All local brand and
  // structuredClone operations reject it, while the page constructor sees it.
  const foreign = new Proxy({__native:raw}, {});
  const pageCtor = function (value:unknown) {
    if(value !== foreign) throw new Error('wrong native buffer');
    return raw;
  } as unknown as Uint8ArrayConstructor;
  assert.deepEqual([...await nativeBytes(foreign,pageCtor,5)],[0,255,2,127,255]);
  await assert.rejects(nativeBytes(foreign,pageCtor,4),
    (e:unknown)=>e instanceof BrowserError && (e.code==='UNSUPPORTED_INTERFACE'||e.code==='STALE_REVISION'));
  await assert.rejects(nativeBytes(foreign,undefined),
    (e:unknown)=>e instanceof BrowserError && e.code==='UNSUPPORTED_INTERFACE');
});

test('an inaccessible old journal cannot block the browser lease; independent tools remain online', async () => {
  const identity={generatorId:'g',slug:'g',draftId:'d'};
  const store=new MemoryStore();
  await store.set('perch:workspace:w:journal:old',{id:'old',state:'UNKNOWN',kind:'SOURCE',paths:['src/a.bin'],baseRevision:'1:old',createdAt:1});
  const adapter={
    probe:async()=>({ready:true,identity,dirty:false,sourceRead:true,sourceWrite:true,sourceWriteBlocked:[],nativeSave:false}),
    identity:async()=>identity,
    assertIdentity:async()=>identity,
    snapshot:async()=>{throw new BrowserError('UNSUPPORTED_INTERFACE','Cross-realm byte buffer unavailable.');},
    bind:()=>undefined,
    ownership:async()=>true,
    canSave:async()=>true,
  } as unknown as NativeAdapter;
  let claimCount=0,releaseCount=0;
  let releasePoll!:()=>void;
  const pollPromise=new Promise<void>(resolve=>{releasePoll=resolve;});
  const status:{connection:string;reason?:string}[]=[];
  const transport={
    installationId:async()=> 'browser',
    configuration:()=>({paired:true}),
    request:async()=>({items:[],revision:1}),
    tab:async(path:string,body:Record<string,unknown>)=>{
      if(path==='/api/v1/tab/claim'){claimCount++;return {workspaceId:'w',tabInstanceId:body.tabInstanceId,epoch:1,leaseCredential:'lease',permissions:['READ_SOURCE'],expiresAt:Date.now()+180000,bindingRevision:1};}
      if(path==='/api/v1/tab/poll'){await pollPromise;return {operations:[]};}
      if(path==='/api/v1/tab/release'){releaseCount++;return {};}
      return {};
    },
  } as unknown as GatewayTransport;
  const c=new BrowserController(adapter,store,transport,undefined,st=>status.push(st));
  try {
    await c.attach({id:'w',binding:{...identity,browserInstallationId:'browser'}});
    assert.equal(claimCount,1);
    assert.equal(c.diagnostics().connection,'connected');
    assert.equal(c.diagnostics().leasePresent,true);
    assert.equal(c.diagnostics().localPendingHolds,1);
    const vfs=new VirtualFileSystem(adapter,store,'w');
    const operationKey='k2.1795000000000.11111111-1111-4111-8111-111111111111';
    await assert.rejects(developmentInfo({verifySource:true},{
      envelope:{version:2,operationId:crypto.randomUUID(),operationKey,workspaceId:'w',connectorId:'conn',target:'w2.w.1.1',grantId:'grant',assignmentGeneration:1,bindingGeneration:1,epoch:1,bindingRevision:1,policyRevision:1,permissionRevision:1,tabInstanceId:'tab',deadlineMs:Date.now()+60000,tool:'generator_info',args:{verifySource:true},permissions:['READ_SOURCE'],traceId:'trace'},
      vfs,signal:new AbortController().signal,assertCurrent:async()=>{},permit:async()=>{},recordStep:async()=>{},additional:async()=>{},
    }),(e:unknown)=>e instanceof BrowserError && e.code==='UNSUPPORTED_INTERFACE');
    assert.equal((await vfs.unresolved()).length,1);
    await assert.rejects(vfs.writeBatch([{path:'main.pjs',bytes:utf8.encode('do not change')}]),
      (e:unknown)=>e instanceof BrowserError && e.code==='UNSUPPORTED_INTERFACE');
  } finally {
    await c.pause();releasePoll();
  }
  assert.equal(releaseCount,1);
});

test('failure to read local journals cannot block a lease but source status does not advertise safe writes', async()=>{
  const store=new MemoryStore();
  const unreliable={...store,
    get:<T>(key:string)=>store.get<T>(key),
    set:<T>(key:string,value:T)=>store.set(key,value),
    delete:(key:string)=>store.delete(key),
    list:async()=>{throw new Error('Local store enumeration failed');},
  };
  const identity={generatorId:'g',slug:'g',draftId:'d'};
  const adapter={probe:async()=>({ready:true,identity,dirty:false,sourceRead:true,sourceWrite:true,sourceWriteBlocked:[]}),
    identity:async()=>identity,assertIdentity:async()=>identity,bind:()=>undefined,ownership:async()=>true,canSave:async()=>true,
    snapshot:async()=>({identity,files:{'main.pjs':new Uint8Array([1]),'index.html':new Uint8Array([2])},revision:'abc',dirty:false,saveState:'unsaved'})} as unknown as NativeAdapter;
  const vfs=new VirtualFileSystem(adapter,unreliable,'w');
  await assert.rejects(vfs.unresolved(),/Local store enumeration failed/);
  const bound=await VirtualFileSystem.openBound(adapter,store,{workspaceId:'w',installationId:'browser',assignmentGeneration:1,bindingGeneration:1,epoch:1,generatorId:'g',draftId:'d'},{assertCurrent:()=>undefined});
  assert.ok((await bound.snapshot()).revision);
  let released=false;
  const transport={installationId:async()=>'browser',configuration:()=>({paired:true}),request:async()=>({items:[],revision:1}),tab:async(p:string,b:Record<string,unknown>)=>p==='/api/v1/tab/claim'?{workspaceId:'w',tabInstanceId:b.tabInstanceId,epoch:1,leaseCredential:'lease',permissions:['READ_SOURCE'],expiresAt:Date.now()+180000,bindingRevision:1}:p==='/api/v1/tab/release'?(released=true,{}):{operations:[]}} as unknown as GatewayTransport;
  const controller=new BrowserController(adapter,unreliable,transport);
  await controller.attach({id:'w',binding:{...identity,browserInstallationId:'browser'}});
  assert.equal(controller.diagnostics().connection,'connected');
  assert.equal(controller.diagnostics().localRecoveryWarning,'Error');
  await controller.pause();
  assert.equal(released,true);
});

test('complete two-pass native snapshot succeeds with an opaque page-owned /src buffer',async()=>{
  const identity={generatorId:'g',slug:'fixture',draftId:'d'};
  const content=Uint8Array.from([0,255,42,128,0]);
  const opaque=new Proxy({__pageBuffer:content},{});
  const NativePageUint8Array=function(value:unknown){if(value!==opaque)throw Error('native mismatch');return content;} as unknown as Uint8ArrayConstructor;
  let reads=0;
  const page={Uint8Array:NativePageUint8Array,app:{data:{generator:{id:'g',name:'fixture'}}},
    modelTextEditor:{getValue:()=> 'output = hi\n'},outputTemplateEditor:{getValue:()=>'<div>hi</div>'},
    srcState:{getDraftId:()=>identity.draftId,ready:async()=>undefined,
      list:()=>({'binary.dat':{size:content.length}}),readFile:async()=>{reads++;return opaque;}}};
  const native=new NativeAdapter(page);
  const snapshot=await native.snapshot();
  assert.deepEqual([...snapshot.files['src/binary.dat']!],[...content]);
  assert.equal(reads,2,'verified independent native byte readback');
  assert.equal(snapshot.identity.generatorId,'g');
});

test('REM-R43 native snapshots and selected reads use the same normalized source manifest',async()=>{
  const content=new Map<string,Uint8Array>([['binary.bin',Uint8Array.of(0,255,1)],['empty.bin',new Uint8Array()]]);
  let listCalls=0,reads=0,panel='fixture 😀';
  const store={ready:async()=>undefined,getDraftId:()=>'',
    list:():unknown=>++listCalls%2?{'binary.bin':{size:3,transient:1},'empty.bin':{size:0}}:
      [{path:'empty.bin',size:0},{transient:2,size:3,path:'binary.bin'}],
    readFile:(path:string)=>{reads++;return content.get(path)!;}};
  const adapter=new NativeAdapter({app:{data:{generator:{id:'g',name:'fixture'}}},
    modelTextEditor:{getValue:()=>panel},outputTemplateEditor:{getValue:()=>''},srcState:store});
  const first=await adapter.snapshot();
  assert.equal(first.revision,(await adapter.snapshot()).revision);
  assert.deepEqual([...first.files['src/binary.bin']!],[0,255,1]);
  assert.deepEqual([...(await adapter.readSelectedSource(['src/empty.bin'])).get('src/empty.bin')!],[]);
  assert.equal(new TextDecoder().decode(first.files['main.pjs']),panel);
  assert.equal((await adapter.listSourceMetadata()).find(row=>row.path==='src/empty.bin')?.bytes,0);
  for(const listing of [[{path:'a',size:0},{path:'a/b',size:0}],['A','a']]){
    store.list=()=>listing;
    const before=reads;
    await assert.rejects(adapter.snapshot(),{code:'PATH_DENIED'});
    await assert.rejects(adapter.readSelectedSource(['src/empty.bin']),{code:'PATH_DENIED'});
    assert.equal(reads,before);
    assert.equal(store.list(),listing);
  }
  store.list=()=>[];
  for(const text of ['\uD800','\uDC00','start\uD800end','\uD800\uD800','\uDC00\uD800']){
    panel=text;
    await assert.rejects(adapter.snapshot(),{code:'INVALID_INPUT'});
    await assert.rejects(adapter.readSelectedSource(['main.pjs']),{code:'INVALID_INPUT'});
    await assert.rejects(nativeBytes(text),{code:'INVALID_INPUT'});
    assert.equal(panel,text);
  }
});

test('REM-R43 owned native inspection exports original malformed manifest code units without reading or mutating files',async()=>{
  const raw=[{path:'a/b',size:-0,note:'\uD800'}, {size:0,path:'a'}];
  let owned=true,draft='draft',reads=0,unstable=false;
  const srcState={ready:()=>undefined,getDraftId:()=>draft,list:()=>{if(unstable)draft='other';return raw;},
    readFile:()=>{reads++;throw Error('File reads are outside manifest evidence.');},
    writeFile:()=>{throw Error('Manifest evidence cannot write files.');}};
  const adapter=new NativeAdapter({userOwnsThisGenerator:()=>owned,app:{data:{generator:{id:'g',name:'fixture'}}},
    modelTextEditor:{getValue:()=>''},outputTemplateEditor:{getValue:()=>''},srcState});
  const evidence=await adapter.inspectMalformedManifest();
  assert.equal(evidence.code,'PATH_DENIED');
  assert.deepEqual(evidence.identity,{generatorId:'g',slug:'fixture',draftId:'draft'});
  assert.equal(evidence.manifestJson,'[{"path":"a/b","size":-0,"note":"\\ud800"},{"size":0,"path":"a"}]');
  assert.deepEqual(JSON.parse(evidence.manifestJson),raw);
  assert.equal(reads,0);
  await assert.rejects(adapter.readSelectedSource(['src/a']),{code:'PATH_DENIED'});
  assert.equal(reads,0);
  owned=false;
  await assert.rejects(adapter.inspectMalformedManifest(),{code:'SCOPE_DENIED'});
  owned=true;unstable=true;
  await assert.rejects(adapter.inspectMalformedManifest(),{code:'BINDING_MISMATCH'});
  const {nativeManifestJson}=await import('../../apps/extension/src/native-manifest-evidence.js');
  let accessorCalls=0;
  assert.throws(()=>nativeManifestJson({get path(){accessorCalls++;return 'hidden';}}),{code:'UNSUPPORTED_INTERFACE'});
  assert.equal(accessorCalls,0);
  assert.throws(()=>nativeManifestJson(new Date()),{code:'UNSUPPORTED_INTERFACE'});
  assert.throws(()=>nativeManifestJson('😀'.repeat(262_144)),{code:'LIMIT_EXCEEDED'});
});

test('corrupt local intent remains preserved and is never treated as safe to overwrite',async()=>{
  const identity={generatorId:'g',slug:'g',draftId:'d'};
  const adapter={identity:async()=>identity,
    snapshot:async()=>({identity,files:{'main.pjs':new Uint8Array([1]),'index.html':new Uint8Array([2])},revision:'rev',dirty:false})} as unknown as NativeAdapter;
  const store=new MemoryStore();
  const key='perch:workspace:w:journal:bad';
  await store.set(key,{id:'bad',state:'UNKNOWN',paths:'not a path array',baseRevision:'old'});
  const vfs=new VirtualFileSystem(adapter,store,'w');
  await assert.rejects(vfs.unresolved(),(error:unknown)=>error instanceof BrowserError&&error.code==='STORAGE_CORRUPT');
  await assert.rejects(vfs.writeBatch([{path:'main.pjs',bytes:new Uint8Array([9])}]),
    (error:unknown)=>error instanceof BrowserError&&error.code==='STORAGE_CORRUPT');
  assert.ok(await store.get(key),'malformed journal remains durable');
});

test('page constructor never accepts phantom zero bytes without a zero-byte manifest',async()=>{
  const wrapper=new Proxy({},{});
  const constructor=function(){return new Uint8Array(0);} as unknown as Uint8ArrayConstructor;
  await assert.rejects(nativeBytes(wrapper,constructor),e=>e instanceof BrowserError && e.code==='UNSUPPORTED_INTERFACE');
  assert.equal((await nativeBytes(wrapper,constructor,0)).length,0);
});
