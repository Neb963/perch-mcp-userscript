import test from 'node:test';
import { runInNewContext } from 'node:vm';
import assert from 'node:assert/strict';
import { NativeAdapter } from '../../apps/extension/src/adapter.js';
import { VirtualFileSystem } from '../../apps/extension/src/vfs.js';
import { FilesystemV2, type FilesystemCallScope } from '../../apps/extension/src/filesystem-v2.js';
import { developmentInfo, saveDevelopment } from '../../apps/extension/src/development-save.js';
import type { DevelopmentContext } from '../../apps/extension/src/development-v2.js';
import { retainSegmentPermit } from '../../apps/extension/src/segment-invocation.js';
import { ChunkStore, MemoryStore } from '../../apps/extension/src/storage.js';
import { BrowserError, base64ToBytes, bytesToBase64, canonicalPath, copyArrayBuffer, decodeText, digest, equalBytes, isUint8Array, utf8, type NativeSnapshot } from '../../apps/extension/src/native-types.js';
function fixture(opts:{externalWritesVerified?:boolean}={}){let pjs='animal\n  otter\n';let html='<h1>Fixture</h1>\n';let draft='';const files=new Map<string,Uint8Array>([['empty.bin',new Uint8Array()],['bytes.bin',new Uint8Array([0,255,1,128,10])]]);const page={userOwnsThisGenerator:true,userCanSaveThisGenerator:()=>true,app:{data:{generator:{id:123,name:'fixture',publicId:'public-fixture'}},userOwnsThisGenerator:true,saveGenerator:async()=>({status:'saved'})},modelTextEditor:{state:{readOnly:false},getValue:()=>pjs,setValue:(v:string)=>{pjs=v;},isClean:()=>false},outputTemplateEditor:{state:{readOnly:false},getValue:()=>html,setValue:(v:string)=>{html=v;},isClean:()=>false},srcState:{ready:async()=>{},idle:async()=>{},getDraftId:()=>draft,list:()=>Object.fromEntries([...files.entries()].map(([path,bytes])=>[path,{size:bytes.length}])),readFile:(path:string)=>files.get(path)!,writeFile:(path:string,bytes:Uint8Array)=>{files.set(path,bytes.slice());},deleteFile:(path:string)=>{files.delete(path);},isDirty:()=>true,hasPending:()=>false},aiAgentActivityState:()=>({active:false,unknown:false,reason:'',queueHeldOnly:false}),__aiGeneratorGuard:{blocked:()=>false},__editorReady:true,__draftChoiceSettled:true,currentInterfaceMode:'edit',perchanceSaveState:'unsaved'};const adapter=new NativeAdapter(page,opts);const store=new MemoryStore();const vfs=new VirtualFileSystem(adapter,store,'fixture');const filesystem=new FilesystemV2(vfs);const scope:FilesystemCallScope={target:'w2.fixture.1.1',grantId:'grant',operationId:crypto.randomUUID(),assertCurrent:async()=>{},authorizePublication:async()=>{}};const boundFs=async()=>{const boundVfs=await VirtualFileSystem.openBound(adapter,store,{workspaceId:'fixture',installationId:'inst',assignmentGeneration:1,bindingGeneration:1,epoch:1,generatorId:'123',draftId:''},{assertCurrent:()=>undefined});return{boundVfs,fs:new FilesystemV2(boundVfs)};};const devContext=(tool:'generator_info'|'save_generator',args:Record<string,unknown>={},permissions=('READ_SOURCE,WRITE_SOURCE,SAVE'.split(',') as ('READ_SOURCE'|'WRITE_SOURCE'|'SAVE')[])):DevelopmentContext=>({envelope:{version:2,operationId:crypto.randomUUID(),operationKey:'k2.1795000000000.11111111-1111-4111-8111-111111111111',workspaceId:'fixture',connectorId:'conn',target:'w2.fixture.1.1',grantId:'grant',assignmentGeneration:1,bindingGeneration:1,epoch:1,bindingRevision:1,policyRevision:1,permissionRevision:1,tabInstanceId:'tab',deadlineMs:Date.now()+60000,tool,args,permissions,traceId:'trace'},vfs,signal:new AbortController().signal,assertCurrent:async()=>{},permit:async()=>{},recordStep:async()=>{},additional:async()=>{}});return{page,files,adapter,vfs,store,filesystem,scope,boundFs,devContext,manualPjs:(v:string)=>{pjs=v;},switchDraft:(v:string)=>{draft=v;}};}
const rejectsCode=(code:string)=>(error:unknown)=>error instanceof BrowserError&&error.code===code;
test('read-only probe projects identifiers without native store credentials',async()=>{const f=fixture();(f.page.app as unknown as {store:unknown}).store={sessionToken:'SENSITIVE'};const report=await f.adapter.probe();assert.equal(report.ready,true);assert.equal(report.identity?.generatorId,'123');assert.equal(report.identity?.draftId,'');assert.ok(!JSON.stringify(report).includes('SENSITIVE'));});
test('identity mismatch and unresolved draft picker block mutation',async()=>{const f=fixture();f.adapter.bind((await f.adapter.snapshot()).identity);f.switchDraft('other');await assert.rejects(f.vfs.snapshot(),rejectsCode('BINDING_MISMATCH'));f.switchDraft('');f.page.__draftChoiceSettled=false;await assert.rejects(f.vfs.writeBatch([{path:'main.pjs',bytes:utf8.encode('new')}]),rejectsCode('TAB_BUSY'));});
test('unsafe paths, Unicode aliases and casing collisions rejected before effect',async()=>{const f=fixture();for(const path of ['/main.pjs','src/../escape','scratch/a/./b','scratch/é','src/%2e%2e/file','scratch/a\\b'])assert.throws(()=>canonicalPath(path),rejectsCode('PATH_DENIED'));const before=await f.vfs.snapshot();await assert.rejects(f.vfs.writeBatch([{path:'src/EMPTY.bin',bytes:utf8.encode('x')}],before.revision),rejectsCode('PATH_DENIED'));assert.equal(f.files.get('empty.bin')?.length,0);});
test('source/scratch replacement preserves binary, empty, unrelated files and reload state',async()=>{const f=fixture();const before=await f.vfs.snapshot();const result=await f.vfs.writeBatch([{path:'main.pjs',bytes:utf8.encode('output = new\n')},{path:'scratch/b.bin',bytes:new Uint8Array([0,255])},{path:'src/new.bin',bytes:new Uint8Array()}],before.revision);assert.equal(result.status,'SUCCEEDED');assert.deepEqual([...f.files.get('bytes.bin')!],[0,255,1,128,10]);const reloaded=new VirtualFileSystem(f.adapter,f.store,'fixture');assert.deepEqual([...await reloaded.read('scratch/b.bin')],[0,255]);assert.equal((await reloaded.snapshot()).revision,result.revision);assert.equal(f.files.get('new.bin')!.length,0);});
test('manual source edit invalidates prior revision without overwriting it',async()=>{const f=fixture();const before=await f.vfs.snapshot();f.manualPjs('human edit');await assert.rejects(f.vfs.writeBatch([{path:'index.html',bytes:utf8.encode('agent')}],before.revision),rejectsCode('STALE_REVISION'));assert.equal(decodeText(await f.vfs.read('main.pjs')),'human edit');assert.match(decodeText(await f.vfs.read('index.html')),/Fixture/);});
test('native partial effect is durable and blocks automatic replay after reload',async()=>{const f=fixture();const write=f.page.srcState.writeFile;f.page.srcState.writeFile=(path,bytes)=>{write(path,bytes);throw new Error('lost receipt');};const before=await f.vfs.snapshot();const result=await f.vfs.writeBatch([{path:'src/new.txt',bytes:utf8.encode('landed')}],before.revision);assert.equal(result.status,'SUCCEEDED','exact full-source readback resolves lost native acknowledgement');assert.equal(decodeText(f.files.get('new.txt')!),'landed');const reloaded=new VirtualFileSystem(f.adapter,f.store,'fixture');assert.equal((await reloaded.unresolved()).length,0);const next=await reloaded.writeBatch([{path:'scratch/x',bytes:utf8.encode('x')}]);assert.equal(next.status,'SUCCEEDED');assert.equal((await reloaded.unresolved()).length,0,'no effect replay after verified bytes');});
test('REM-R12 native readback keeps the verified receipt through a second lost acknowledgement',async t=>{
  for(const committedReceipt of [false,true])await t.test(committedReceipt?'receipt committed before its lost acknowledgement':'receipt storage failed',async()=>{
    const f=fixture(),path='src/recovered.txt',source=utf8.encode('verified original provider write');
    const write=f.page.srcState.writeFile;
    let invocations=0;
    f.page.srcState.writeFile=(name,bytes)=>{
      invocations++;
      write(name,bytes);
      throw new Error('Synthetic loss of the original provider acknowledgement.');
    };
    const attempts:string[]=[];
    const set=f.store.set.bind(f.store);
    f.store.set=async(key,value)=>{
      if(key.startsWith(f.vfs.prefix+':journal:')&&value&&typeof value==='object'&&'state' in value){
        attempts.push(String(value.state));
        if(value.state==='SUCCEEDED'){
          if(committedReceipt)await set(key,value);
          throw new Error('Synthetic loss of the independently verified receipt write acknowledgement.');
        }
      }
      await set(key,value);
    };
    const before=await f.vfs.snapshot();
    const result=await f.vfs.writeBatch([{path,bytes:source}],before.revision);
    const current=await f.vfs.snapshot();
    assert.equal(invocations,1);
    assert.deepEqual(f.files.get('recovered.txt'),source);
    assert.equal(result.status,committedReceipt?'SUCCEEDED':'PARTIAL');
    assert.equal(result.revision,current.revision);
    assert.deepEqual(result.committed,[path]);
    assert.equal(attempts.at(-1),'SUCCEEDED');
    const [journalKey]=await f.store.list().then(keys=>keys.filter(key=>key.startsWith(f.vfs.prefix+':journal:')));
    assert.ok(journalKey);
    const journal=await f.store.get<{state:string;checkpointId:string;plannedPaths:Record<string,string>;inspectedRevision?:string}>(journalKey);
    assert.ok(journal?.checkpointId);
    assert.equal(journal.plannedPaths[path],await digest(source));
    if(committedReceipt){
      assert.equal(journal.state,'SUCCEEDED');
      assert.equal(journal.inspectedRevision,current.revision);
    }else{
      assert.notEqual(journal.state,'SUCCEEDED');
      f.store.set=set;
      const restarted=new VirtualFileSystem(f.adapter,f.store,'fixture');
      assert.equal((await restarted.reconcileRetained())[0]?.mode,'VERIFIED_INTENDED_BYTES');
      assert.equal(invocations,1);
    }
  });
});
test('multi-file readback mismatch preserves manual edits and enumerates committed subset',async()=>{const f=fixture();const write=f.page.srcState.writeFile;f.page.srcState.writeFile=(path,bytes)=>{write(path,bytes);f.manualPjs('human concurrent');};const result=await f.vfs.writeBatch([{path:'index.html',bytes:utf8.encode('first')},{path:'src/new.txt',bytes:utf8.encode('second')}],(await f.vfs.snapshot()).revision);assert.equal(result.status,'PARTIAL');assert.deepEqual(result.committed,['index.html']);assert.equal(decodeText(await f.vfs.read('main.pjs')),'human concurrent');assert.equal((await f.vfs.unresolved()).length,1);});
test('checkpoint restores complete source without Save and preserves new current snapshot',async()=>{const f=fixture();const cp=await f.vfs.checkpoint('baseline',true);await f.vfs.writeBatch([{path:'main.pjs',bytes:utf8.encode('changed')},{path:'scratch/new.txt',bytes:utf8.encode('new')}],(await f.vfs.snapshot()).revision);const result=await f.vfs.restore(cp.id,(await f.vfs.snapshot()).revision);assert.equal(result.status,'SUCCEEDED');assert.equal(decodeText(await f.vfs.read('main.pjs')),'animal\n  otter\n');await assert.rejects(f.vfs.read('scratch/new.txt'),rejectsCode('FILE_NOT_FOUND'));assert.ok((await f.vfs.checkpointList()).length>=3);});
test('checkpoints reject another Draft identity',async()=>{const f=fixture();const cp=await f.vfs.checkpoint();f.switchDraft('other');await assert.rejects(f.vfs.restore(cp.id,(await f.vfs.snapshot()).revision),rejectsCode('BINDING_MISMATCH'));});
test('chunk pointer remains old on interruption and verifies missing/corrupt chunks',async()=>{const store=new MemoryStore();const blobs=new ChunkStore(store,'test',500000);await blobs.put('x',new Uint8Array([1,2]));const originalSet=store.set.bind(store);store.set=async(key,value)=>{if(key==='test:manifest:x')throw new Error('quota');await originalSet(key,value);};await assert.rejects(blobs.put('x',new Uint8Array([3,4])),rejectsCode('QUOTA_EXCEEDED'));assert.deepEqual([...(await blobs.get('x'))!],[1,2]);store.set=originalSet;const chunk=(await store.list()).find(k=>k.startsWith('test:blob:x:')&&k.endsWith(':0'));assert.ok(chunk);await store.delete(chunk!);await assert.rejects(blobs.get('x'),rejectsCode('STORAGE_CORRUPT'));});
test('public Generator ID is projected from validated native editor metadata, mismatches remain unknown',async()=>{
 const f=fixture();
 const source=f.page as unknown as Record<string,unknown>;
 source.generatorPublicId='a'.repeat(32);
 const info=await f.adapter.generatorMetadata();
 assert.deepEqual(info.publicId,{known:true,value:'a'.repeat(32),provenance:'native-editor-public-id'});
 const g=f.page.app.data.generator as typeof f.page.app.data.generator & {publicId?:string};
 g.publicId='b'.repeat(32);
 const conflict=await f.adapter.generatorMetadata();
 assert.deepEqual(conflict.publicId,{known:false,value:null,provenance:'unknown-or-conflicting-native-id'});
});
test('native external Save stays gated despite ordinary source permission',async()=>{const f=fixture();const snapshot=await f.adapter.snapshot();await assert.rejects(f.adapter.save(snapshot.revision,{operationId:'op',permission:true,previousSavedSnapshot:snapshot,readSavedSnapshot:async()=>snapshot}),rejectsCode('UNSUPPORTED_INTERFACE'));});
test('native Save verified fixture handles saved, stale and missing receipt without bypass API',async()=>{const f=fixture();const adapter=new NativeAdapter(f.page,{externalWritesVerified:true});const previous=await adapter.snapshot();f.manualPjs('intended');const intended=await adapter.snapshot();let saved=previous;f.page.app.saveGenerator=async()=>{saved=intended;return{status:'saved'};};const context={operationId:'op',permission:true,previousSavedSnapshot:previous,readSavedSnapshot:async()=>saved};const result=await adapter.save(intended.revision,context);assert.equal(result.status,'SUCCEEDED');saved=previous;f.page.app.saveGenerator=async()=>({status:'stale'});await assert.rejects(adapter.save(intended.revision,context),rejectsCode('NATIVE_CONFLICT'));f.page.app.saveGenerator=async()=>({status:'created'});assert.equal((await adapter.save(intended.revision,context)).status,'UNKNOWN');});
test('native write guard is fail-closed for missing or active real Helper/cross-tab state',async()=>{const f=fixture();const page=f.page as unknown as Record<string,unknown>;delete page.aiAgentActivityState;let report=await f.adapter.probe();assert.equal(report.ready,true);assert.equal(report.sourceWrite,false);assert.match(report.sourceWriteBlocked.join(' '),/interface unavailable/);await assert.rejects(f.adapter.applyFiles([{path:'main.pjs',bytes:utf8.encode('agent')}],(await f.adapter.snapshot()).revision),rejectsCode('UNSUPPORTED_INTERFACE'));page.aiAgentActivityState=()=>({active:true,unknown:false,reason:'active',queueHeldOnly:false});report=await f.adapter.probe();assert.equal(report.sourceWrite,false);await assert.rejects(f.adapter.applyFiles([{path:'main.pjs',bytes:utf8.encode('agent')}],(await f.adapter.snapshot()).revision),rejectsCode('TAB_BUSY'));assert.equal(decodeText((await f.adapter.snapshot()).files['main.pjs']!),'animal\n  otter\n');page.aiAgentActivityState=()=>({active:false,unknown:false,reason:'',queueHeldOnly:false});page.__aiGeneratorGuard={blocked:()=>true};assert.equal((await f.adapter.probe()).sourceWrite,false);});
test('real native readiness/readOnly/collaboration/handoff flags fence every native mutation',async()=>{for(const [key,value]of [['__editorReady',undefined],['__draftChoiceSettled',undefined],['editorCollabInitialSyncIsPending',true],['__collabRoomFailed',true],['yjsProvider',{}],['__generatorIdentityTransition',true],['__draftHandoffClosed',true]] as const){const f=fixture();(f.page as unknown as Record<string,unknown>)[key]=value;assert.equal((await f.adapter.probe()).sourceWrite,false,String(key));assert.throws(()=>f.adapter.assertMutationReady(),e=>e instanceof BrowserError,String(key));}const f=fixture();f.page.modelTextEditor.state.readOnly=true;assert.equal((await f.adapter.probe()).sourceWrite,false);await assert.rejects(f.adapter.undoRedo('pjs','undo'),rejectsCode('TAB_BUSY'));});
test('read-only native status probe never wakes Helper sessions or invokes mutation blocker',async()=>{const f=fixture();let calls=0;const page=f.page as unknown as Record<string,unknown>;page.__generatorAiMutationBlock=()=>{calls++;throw new Error('would wake Helper boot check');};page.__aiAgentWakeBootCheck=()=>{calls++;};assert.equal((await f.adapter.probe()).sourceWrite,true);f.adapter.assertMutationReady();assert.equal(calls,0);page.aiAgentActivityState=()=>({active:false,unknown:true,reason:'boot-checking'});assert.equal((await f.adapter.probe()).sourceWrite,false);assert.equal(calls,0);});
test('Operator reconciliation preserves original unknown outcome and records inspected revision',async()=>{const f=fixture();f.page.srcState.writeFile=(path,bytes)=>{f.files.set(path,bytes);f.manualPjs('human edit concurrent with lost receipt');throw new Error('lost');};const result=await f.vfs.writeBatch([{path:'src/new.txt',bytes:utf8.encode('possible')}]);assert.equal(result.status,'UNKNOWN','diverged full-source proof cannot assert original success');const unresolved=await f.vfs.unresolved();assert.equal(unresolved.length,1);const inspected=(await f.vfs.snapshot()).revision;await assert.rejects(f.vfs.acknowledgeReconciliation(unresolved[0]!.id,'wrong'),rejectsCode('STALE_REVISION'));await f.vfs.acknowledgeReconciliation(unresolved[0]!.id,inspected);assert.equal((await f.vfs.unresolved()).length,0);const row=await f.store.get<{state:string;resolvedByOperator:boolean;inspectedRevision:string}>(`${f.vfs.prefix}:journal:${unresolved[0]!.id}`);assert.equal(row?.state,'UNKNOWN');assert.equal(row?.resolvedByOperator,true);assert.equal(row?.inspectedRevision,inspected);});
test('read-only source observations cannot rewrite or erase immutable imported cache payload',async()=>{const f=fixture();await f.vfs.importSnapshot('public',{'main.pjs':utf8.encode('v1')});let payloadWrites=0;const set=f.store.set.bind(f.store);f.store.set=async(key,value)=>{if(key===`${f.vfs.prefix}:manifest:local`)payloadWrites++;await set(key,value);};await Promise.all(Array.from({length:10},()=>f.vfs.snapshot()));assert.equal(payloadWrites,0);await f.vfs.importSnapshot('public',{'main.pjs':utf8.encode('v2'),'src/empty':new Uint8Array()});const snapshots=await Promise.all(Array.from({length:10},()=>f.vfs.snapshot()));assert.ok(snapshots.every(snapshot=>decodeText(snapshot.files['imports/public/main.pjs']!)==='v2'));assert.equal(payloadWrites,1);assert.equal((await f.vfs.read('imports/public/src/empty')).length,0);});
test('source read/write round trip preserves initial UTF-8 BOM and unrelated bytes',async()=>{const f=fixture();const content='\uFEFFoutput = old\n';const bytes=utf8.encode(content);assert.equal(decodeText(bytes),content);const snap=await f.vfs.snapshot();await f.vfs.writeBatch([{path:'main.pjs',bytes},{path:'scratch/bom.txt',bytes}],snap.revision);assert.deepEqual([...await f.vfs.read('main.pjs')],[...bytes]);assert.deepEqual([...await f.vfs.read('scratch/bom.txt')],[...bytes]);const expected=utf8.encode('\uFEFFoutput = new\n');await f.vfs.writeBatch([{path:'main.pjs',bytes:expected},{path:'scratch/bom.txt',bytes:expected}],(await f.vfs.snapshot()).revision);assert.deepEqual([...await f.vfs.read('main.pjs')],[...expected]);assert.deepEqual([...await f.vfs.read('scratch/bom.txt')],[...expected]);});
test('orphan cleanup preserves chunks belonging to a concurrent staged checkpoint',async()=>{const store=new MemoryStore();const chunks=new ChunkStore(store,'concurrent');const set=store.set.bind(store);let unblock:()=>void=()=>{};let staged:()=>void=()=>{};const stagedPromise=new Promise<void>(resolve=>{staged=resolve;});const wait=new Promise<void>(resolve=>{unblock=resolve;});store.set=async(key,value)=>{await set(key,value);if(key.startsWith('concurrent:blob:checkpoint:')&&key.endsWith(':0')){staged();await wait;}};const saving=chunks.put('checkpoint',new Uint8Array([1,2,3]));await stagedPromise;assert.equal(await chunks.collectOrphans(),0);unblock();await saving;assert.deepEqual([...(await chunks.get('checkpoint'))!],[1,2,3]);});
test('native busy/readiness change after a committed file remains PARTIAL, never known-no-effect',async()=>{const f=fixture();const original=f.page.outputTemplateEditor.setValue;f.page.outputTemplateEditor.setValue=(value)=>{original(value);f.page.aiAgentActivityState=()=>({active:true,unknown:false,reason:'active',queueHeldOnly:false});};const result=await f.vfs.writeBatch([{path:'index.html',bytes:utf8.encode('committed before Helper activity')},{path:'src/later.txt',bytes:utf8.encode('must not run')}]);assert.equal(result.status,'PARTIAL');assert.deepEqual(result.committed,['index.html']);assert.ok(!f.files.has('later.txt'));const unresolved=await f.vfs.unresolved();assert.equal(unresolved[0]?.state,'PARTIAL');});
test('manifest publication that commits then loses acknowledgement returns verified committed bytes',async()=>{const store=new MemoryStore();const chunks=new ChunkStore(store,'lost-ack');await chunks.put('x',new Uint8Array([1]));const set=store.set.bind(store);store.set=async(key,value)=>{await set(key,value);if(key==='lost-ack:manifest:x')throw new Error('ack lost after commit');};await chunks.put('x',new Uint8Array([2,3]));assert.deepEqual([...(await chunks.get('x'))!],[2,3]);assert.equal((await store.list()).filter(key=>key.startsWith('lost-ack:pending:')).length,0);});
test('unreadable pointer after failed publication is UNKNOWN and retains old and new generations',async()=>{const store=new MemoryStore();const chunks=new ChunkStore(store,'uncertain');await chunks.put('x',new Uint8Array([1]));const set=store.set.bind(store),get=store.get.bind(store);let publishing=false;store.set=async(key,value)=>{await set(key,value);if(key==='uncertain:manifest:x'){publishing=true;throw new Error('ack lost');}};store.get=async<T>(key:string)=>{if(publishing&&key==='uncertain:manifest:x')throw new Error('readback unavailable');return get<T>(key);};await assert.rejects(chunks.put('x',new Uint8Array([2,3])),rejectsCode('EFFECT_UNKNOWN'));store.set=set;store.get=get;const before=(await store.list()).filter(key=>key.startsWith('uncertain:blob:'));assert.equal(before.length,2);assert.equal(await chunks.collectOrphans(),0);assert.deepEqual((await store.list()).filter(key=>key.startsWith('uncertain:blob:')),before);assert.equal((await store.list()).filter(key=>key.startsWith('uncertain:pending:')).length,1);assert.deepEqual([...(await chunks.get('x'))!],[2,3]);});
test('failed publication never rolls back or overwrites a concurrently replaced pointer',async()=>{const store=new MemoryStore();const chunks=new ChunkStore(store,'competing');await chunks.put('x',new Uint8Array([1]));await chunks.put('peer',new Uint8Array([9]));const peer=await store.get('competing:manifest:peer');const set=store.set.bind(store);store.set=async(key,value)=>{if(key==='competing:manifest:x'){await set(key,peer);throw new Error('concurrent pointer');}await set(key,value);};await assert.rejects(chunks.put('x',new Uint8Array([2])),rejectsCode('EFFECT_UNKNOWN'));assert.deepEqual(await store.get('competing:manifest:x'),peer);});
test('import publication lost acknowledgement is verified once; unavailable readback holds writes',async()=>{const f=fixture();await f.vfs.importSnapshot('public',{'main.pjs':utf8.encode('old')});const set=f.store.set.bind(f.store);f.store.set=async(key,value)=>{await set(key,value);if(key===`${f.vfs.prefix}:manifest:local`)throw new Error('commit then lost ack');};await f.vfs.importSnapshot('public',{'main.pjs':utf8.encode('new')},(await f.vfs.snapshot()).revision);assert.equal(decodeText(await f.vfs.read('imports/public/main.pjs')),'new');assert.equal((await f.vfs.unresolved()).length,0);const get=f.store.get.bind(f.store);let failed=false;f.store.set=async(key,value)=>{await set(key,value);if(key===`${f.vfs.prefix}:manifest:local`){failed=true;throw new Error('lost ack');}};f.store.get=async<T>(key:string)=>{if(failed&&key===`${f.vfs.prefix}:manifest:local`)throw new Error('unavailable pointer');return get<T>(key);};await assert.rejects(f.vfs.importSnapshot('public',{'main.pjs':utf8.encode('possible')},(await f.vfs.snapshot()).revision),rejectsCode('EFFECT_UNKNOWN'));f.store.get=get;f.store.set=set;const held=await f.vfs.unresolved();assert.equal(held.length,1);assert.equal(held[0]?.kind,'IMPORT');assert.equal(held[0]?.state,'UNKNOWN');const next=await f.vfs.writeBatch([{path:'scratch/later',bytes:utf8.encode('independent')}]);assert.equal(next.status,'SUCCEEDED','import uncertainty never blocks unrelated scratch work');assert.equal(decodeText(await f.vfs.read('imports/public/main.pjs')),'possible');});
test('invalid pointer after failed publication is UNKNOWN and prevents destructive cleanup',async()=>{const store=new MemoryStore();const chunks=new ChunkStore(store,'invalid-publication');await chunks.put('x',new Uint8Array([1]));const set=store.set.bind(store);store.set=async(key,value)=>{if(key==='invalid-publication:manifest:x'){await set(key,null);throw new Error('corrupt pointer');}await set(key,value);};await assert.rejects(chunks.put('x',new Uint8Array([2])),rejectsCode('EFFECT_UNKNOWN'));await assert.rejects(chunks.get('x'),rejectsCode('STORAGE_CORRUPT'));await assert.rejects(chunks.collectOrphans(),rejectsCode('STORAGE_CORRUPT'));assert.equal((await store.list()).filter(key=>key.startsWith('invalid-publication:blob:')).length,2);});

test('list_files returns stable paths plus byte-accurate sizes without changing source',async()=>{
 const f=fixture();
 const {boundVfs,fs}=await f.boundFs();
 const before=await boundVfs.snapshot();
 const entries:{path:string;bytes:number|null;sha256:string|null}[]=[];
 let cursor:string|null=null;
 do{
  const page=await fs.list({recursive:true,limit:2,...(cursor?{cursor}:{})},f.scope) as {
   files:{path:string;bytes:number|null;sha256:string|null}[];nextCursor:string|null;sourceRevision:{verified:boolean};
  };
  assert.equal(page.sourceRevision.verified,false);
  entries.push(...page.files);
  cursor=page.nextCursor;
 }while(cursor);
 assert.deepEqual(entries.find(x=>x.path==='index.html'),{
  path:'index.html',bytes:null,sha256:null
 });
 assert.deepEqual(entries.find(x=>x.path==='main.pjs'),{
  path:'main.pjs',bytes:null,sha256:null
 });
 assert.equal(entries.find(x=>x.path==='src/empty.bin')?.bytes,0);
 assert.equal(entries.find(x=>x.path==='src/bytes.bin')?.bytes,5);
 assert.equal((await boundVfs.snapshot()).revision,before.revision);
});
test('generator_info distinguishes known ownership and edit access',async()=>{
 const f=fixture();
 const first=await f.adapter.generatorMetadata();
 assert.deepEqual(first.ownership,{known:true,owned:true});
 assert.deepEqual(first.editAccess,{known:true,allowed:true});
 assert.deepEqual(first.listing,{known:false,value:null});
 const owner=f.page as unknown as Record<string,unknown>;
 const generator=f.page.app.data.generator as typeof f.page.app.data.generator & {listing?:string};
 owner.userCanSaveThisGenerator=()=>true;
 generator.listing='unlisted';
 const second=await f.adapter.generatorMetadata();
 assert.deepEqual(second.editAccess,{known:true,allowed:true});
 assert.deepEqual(second.listing,{known:true,value:'unlisted'});
 owner.userCanSaveThisGenerator=()=>{throw new Error('private token LEAK-ME')};
 generator.listing='unrecognized';
 const third=await f.adapter.generatorMetadata();
 assert.deepEqual(third.editAccess,{known:false,allowed:null});
 assert.deepEqual(third.listing,{known:false,value:null});
 assert.doesNotMatch(JSON.stringify(third),/LEAK-ME/);
});

test('checkpoint receipt is readback-verified and includes source identity, binary bytes and pin status',async()=>{
 const f=fixture();
 const before=await f.vfs.snapshot();
 const receipt=await f.vfs.checkpoint('binary fixture',true);
 assert.equal(receipt.revision,before.revision);
 assert.equal(receipt.sha256.length,64);
 assert.equal(receipt.pinned,true);
 assert.equal(receipt.identity.generatorId,'123');
 assert.equal(receipt.fileCount,Object.keys(before.files).length);
 assert.equal(receipt.sourceBytes,Object.values(before.files).reduce((n,b)=>n+b.length,0));
 assert.ok(receipt.bytes>receipt.sourceBytes,'checkpoint includes base64/manifest metadata');
 const listed=await f.vfs.checkpointList();
 assert.ok(listed.some(row=>row.id===receipt.id &&
  row.sha256===receipt.sha256&&row.pinned===true));
});
test('successful text/base64 write receipts include byte-accurate SHA-256; failed writes do not fabricate receipts',async()=>{
 const f=fixture();
 const {boundVfs,fs}=await f.boundFs();
 const contents='Żółw 🐢\r\n';
 const written=await fs.publishWrites({files:[{path:'scratch/utf8.txt',encoding:'utf8',content:contents,ifAbsent:true}]},f.scope) as {
  status:string;committed:string[];localRevision:{value:string};
 };
 assert.equal(written.status,'SUCCEEDED');
 assert.deepEqual(written.committed,['scratch/utf8.txt']);
 const readBack=await fs.read({files:[{path:'scratch/utf8.txt'}]},f.scope);
 const utfEntry=readBack.files[0] as {totalBytes:number;sha256:string};
 assert.equal(utfEntry.totalBytes,utf8.encode(contents).length);
 assert.equal(utfEntry.sha256,await digest(utf8.encode(contents)));
 const empty=await fs.publishWrites({files:[{path:'scratch/empty.bin',encoding:'base64',content:'',ifAbsent:true}]},f.scope) as {
  status:string;committed:string[];
 };
 assert.deepEqual(empty.committed,['scratch/empty.bin']);
 const emptyRead=await fs.read({files:[{path:'scratch/empty.bin'}]},f.scope);
 const emptyEntry=emptyRead.files[0] as {totalBytes:number;sha256:string};
 assert.equal(emptyEntry.totalBytes,0);
 assert.equal(emptyEntry.sha256,await digest(new Uint8Array()));
 const before=await boundVfs.snapshot();
 await assert.rejects(fs.publishWrites({
  files:[{path:'scratch/fail.txt',encoding:'utf8',content:'new',ifAbsent:true}],
  expectedLocalRevision:'stale',
 },f.scope),rejectsCode('STALE_REVISION'));
 assert.equal((await boundVfs.snapshot()).revision,before.revision);
});

test('restore fails before effects on mismatched durable checkpoint digest, preserves current draft',async()=>{
 const f=fixture();
 const before=await f.vfs.snapshot();
 const receipt=await f.vfs.checkpoint('checksum fixture',true);
 const key=`${f.vfs.prefix}:checkpoint:${receipt.id}`;
 const prior=await f.store.get<Record<string,unknown>>(key);
 assert.ok(prior);
 await f.store.set(key,{...prior,sha256:'0'.repeat(64)});
 await assert.rejects(f.vfs.restore(receipt.id,before.revision),rejectsCode('STORAGE_CORRUPT'));
 assert.equal((await f.vfs.snapshot()).revision,before.revision);
 assert.equal(decodeText(await f.vfs.read('main.pjs')),'animal\n  otter\n');
 await f.store.set(key,prior);
 await assert.rejects(f.vfs.restore(receipt.id,'stale-revision'),rejectsCode('STALE_REVISION'));
 assert.equal((await f.vfs.snapshot()).revision,before.revision);
});

test('base64 conversion remains bounded for multi-megabyte files and rejects malformed structure',()=>{
  const input = new Uint8Array(4 * 1024 * 1024 + 1);
  for (let i=0;i<input.length;i++) input[i]=i%251;
  const encoded=bytesToBase64(input);
  assert.equal(encoded,Buffer.from(input).toString('base64'));
  assert.ok(equalBytes(base64ToBytes(encoded),input));
  for (const malformed of ['A','AA=A','====','A===','AA =','AAAA\n','AAé='])
    assert.throws(()=>base64ToBytes(malformed),rejectsCode('INVALID_INPUT'));
  assert.equal(base64ToBytes('').length,0);
  for(const input of [Uint8Array.of(255), Uint8Array.of(0,255), Uint8Array.of(1,2,3)])
    assert.ok(equalBytes(base64ToBytes(bytesToBase64(input)),input));
});

test('public import accepts exact cross-realm bytes and validates bad types before effects',async()=>{
  const f=fixture();
  const before=await f.vfs.snapshot();
  const foreign=runInNewContext('new Uint8Array([0,255,128])') as Uint8Array;
  assert.equal(foreign instanceof Uint8Array,false);
  assert.equal(isUint8Array(foreign),true);
  assert.equal(isUint8Array(runInNewContext('new Uint16Array([255])')),false);
  assert.equal(isUint8Array(new DataView(new ArrayBuffer(2))),false);
  assert.equal(isUint8Array({[Symbol.toStringTag]:'Uint8Array'}),false);
  const receipt=await f.vfs.importSnapshot('reference',{'main.pjs':foreign,'index.html':new Uint8Array()},before.revision);
  assert.deepEqual(receipt.paths,['imports/reference/index.html','imports/reference/main.pjs']);
  assert.ok(equalBytes(await f.vfs.read('imports/reference/main.pjs'),Uint8Array.of(0,255,128)));
  assert.equal((await f.vfs.read('imports/reference/index.html')).length,0);
  const committed=await f.vfs.snapshot();
  await assert.rejects(f.vfs.importSnapshot('invalid',{'main.pjs':new Uint16Array(1) as unknown as Uint8Array},committed.revision),
    (e:BrowserError)=>e.code==='INVALID_INPUT'&&e.message.includes('file #1'));
  assert.equal((await f.vfs.snapshot()).revision,committed.revision);
  assert.equal((await f.vfs.unresolved()).length,0);
  await assert.rejects(f.vfs.importSnapshot('REFERENCE',{'main.pjs':foreign},committed.revision),rejectsCode('PATH_DENIED'));
  assert.equal((await f.vfs.snapshot()).revision,committed.revision);
});

test('large existing scratch and multi-megabyte public import coexist with exact readback',async()=>{
  const f=fixture();
  const scratch=new Uint8Array(713148).fill(13);
  const source=new Uint8Array(4*1024*1024+2).fill(193);
  const write=await f.vfs.writeBatch([{path:'scratch/reference.html',bytes:scratch}]);
  assert.equal(write.status,'SUCCEEDED');
  const before=await f.vfs.snapshot();
  const receipt=await f.vfs.importSnapshot('large',{'main.pjs':source,'index.html':new Uint8Array()},before.revision);
  assert.notEqual(receipt.revision,before.revision);
  assert.ok(equalBytes(await f.vfs.read('scratch/reference.html'),scratch));
  assert.ok(equalBytes(await f.vfs.read('imports/large/main.pjs'),source));
  assert.equal((await f.vfs.unresolved()).length,0);
});

test('native metadata handles bounded async predicates, listing conflicts and non-boolean results',async()=>{
 const f=fixture();const app=f.page as unknown as Record<string,unknown>;
 const gen=f.page.app.data.generator as unknown as Record<string,unknown>;
 app.userOwnsThisGenerator=function(this:Record<string,unknown>){return Promise.resolve(this===app)};
 app.userCanSaveThisGenerator=true;gen.isPrivate=true;
 assert.deepEqual((await f.adapter.generatorMetadata()).ownership,{known:true,owned:true});
 assert.deepEqual((await f.adapter.generatorMetadata()).editAccess,{known:true,allowed:true});
 assert.deepEqual((await f.adapter.generatorMetadata()).listing,{known:true,value:'unlisted'});
 gen.isListed=true;
 assert.deepEqual((await f.adapter.generatorMetadata()).listing,{known:false,value:null});
 app.userOwnsThisGenerator=()=>Promise.resolve('true');app.userCanSaveThisGenerator='true';
 assert.deepEqual((await f.adapter.generatorMetadata()).ownership,{known:false,owned:null});
 assert.deepEqual((await f.adapter.generatorMetadata()).editAccess,{known:false,allowed:null});
});
test('foreign ArrayBuffer copies exact native bytes and rejects tagged impostors',async()=>{
 const foreign=runInNewContext('new Uint8Array([0,255,17]).buffer');
 assert.deepEqual([...copyArrayBuffer(foreign)!],[0,255,17]);
 assert.equal(copyArrayBuffer({[Symbol.toStringTag]:'ArrayBuffer',byteLength:3}),null);
 const f=fixture();f.files.set('foreign.bin',foreign);
 const snapshot=await f.adapter.snapshot();
 assert.deepEqual([...snapshot.files['src/foreign.bin']!],[0,255,17]);
});
test('Save retries only independent readback and dispatches exactly once',async()=>{
 const f=fixture();const adapter=new NativeAdapter(f.page,{externalWritesVerified:true});
 const before=await adapter.snapshot();f.manualPjs('settlement target');
 const after=await adapter.snapshot();let calls=0,reads=0,dispatches=0;
 f.page.app.saveGenerator=async()=>{calls++;return {status:'saved'}};
 const result=await adapter.save(after.revision,{
  operationId:'settle',permission:true,previousSavedSnapshot:before,
  readSavedSnapshot:async()=>++reads<3?before:after,
  onDispatch:async()=>{dispatches++;}
 });
 assert.equal(result.status,'SUCCEEDED');assert.equal(calls,1);
 assert.equal(dispatches,1);assert.equal(reads,3);
});
test('durable native Save dispatch survives loss and blocks automatic replay',async()=>{
 const f=fixture({externalWritesVerified:true});const base=await f.adapter.snapshot();
 f.manualPjs('changed before save');const snapshot=await f.adapter.snapshot();
 let calls=0;f.page.app.saveGenerator=async()=>{calls++;return {status:'stale'}};
 const ctx=f.devContext('save_generator',{});
 await assert.rejects(saveDevelopment({intendedSourceRevision:snapshot.revision,expectedSavedRevision:base.revision},ctx,async()=>base),
  (error:unknown)=>error instanceof BrowserError&&error.code==='EFFECT_UNKNOWN');
 assert.equal(calls,1);
 const key=f.vfs.prefix+':journal:'+ctx.envelope.operationId;
 assert.equal((await f.store.get<{state:string}>(key))?.state,'UNKNOWN');
 await f.store.set(f.vfs.prefix+':journal:simulated-crash',{
  id:'simulated-crash',state:'DISPATCHED',paths:['main.pjs'],
  baseRevision:snapshot.revision,createdAt:Date.now()});
 assert.ok((await f.vfs.unresolved()).some(j=>j.id==='simulated-crash'));
 await assert.rejects(saveDevelopment({intendedSourceRevision:snapshot.revision,expectedSavedRevision:base.revision},f.devContext('save_generator',{}),async()=>base),
  rejectsCode('EFFECT_UNKNOWN'));
 await assert.rejects(f.vfs.writeBatch([{path:'main.pjs',bytes:utf8.encode('unsafe replay')}]),
  rejectsCode('NATIVE_CONFLICT'));
 const independent=await f.vfs.writeBatch([{path:'scratch/independent.txt',bytes:utf8.encode('safe')}]);
 assert.equal(independent.status,'SUCCEEDED');
 assert.equal(calls,1);
});
test('REM-R08 Save rechecks the original window after the final scope proof',async t=>{
 let elapsed=0;
 const wall=Date.now();
 t.mock.method(Date,'now',()=>wall);
 t.mock.method(performance,'now',()=>elapsed);
 for(const delay of [4_999,5_000,5_001]){
  const f=fixture({externalWritesVerified:true});
  const base=await f.adapter.snapshot();
  f.manualPjs('intended Save fixture');
  const intended=await f.adapter.snapshot();
  const context=f.devContext('save_generator',{});
  const journal=f.vfs.prefix+':journal:'+context.envelope.operationId;
  let saved=base,calls=0,permits=0,delayed=false;
  context.permit=async kind=>{
   assert.equal(kind,'save');
   permits++;
   return retainSegmentPermit({issuedAt:wall,expiresAt:wall+5_000},()=>{},()=>false);
  };
  context.assertCurrent=async()=>{
   const state=(await f.store.get<{state:string}>(journal))?.state;
   if(state==='DISPATCHED'&&!delayed){delayed=true;elapsed+=delay;}
  };
  f.page.app.saveGenerator=async()=>{calls++;saved=intended;return {status:'saved'};};
  const result=saveDevelopment({intendedSourceRevision:intended.revision,expectedSavedRevision:base.revision},context,async()=>saved);
  if(delay<5_000)assert.equal((await result).status,'SUCCEEDED');
  else await assert.rejects(result,{code:'TIMEOUT'});
  assert.equal(permits,1);
  assert.equal(calls,delay<5_000?1:0);
  assert.equal(saved.revision,delay<5_000?intended.revision:base.revision);
  assert.equal((await f.store.get<{state:string}>(journal))?.state,delay<5_000?'SUCCEEDED':'REJECTED');
 }
});
test('verified native Save and concurrent manual edits preserve two revisions',async()=>{
 const f=fixture({externalWritesVerified:true});const before=await f.adapter.snapshot();
 f.manualPjs('intended provider Save');const intended=await f.adapter.snapshot();
 let saved=before;let sawDispatch=false;
 const ctx=f.devContext('save_generator',{});
 f.page.app.saveGenerator=async()=>{
  const row=await f.store.get<{state:string}>(f.vfs.prefix+':journal:'+ctx.envelope.operationId);
  sawDispatch=row?.state==='DISPATCHED';
  saved=intended;f.manualPjs('later manual edit');return{status:'saved'};
 };
 const value=await saveDevelopment({intendedSourceRevision:intended.revision,expectedSavedRevision:before.revision},ctx,async()=>saved) as {
  status:string;revision:string;savedRevision:{value:string;verified:boolean};sourceRevision:{value:string;verified:boolean};
 };
 assert.equal(sawDispatch,true);assert.equal(value.status,'SUCCEEDED');
 assert.equal(value.savedRevision.value,intended.revision);
 assert.notEqual((await f.adapter.snapshot()).revision,value.savedRevision.value);
});
test('REM-R12 verified Save retains its exact saved revision across terminal receipt faults',async t=>{
  for(const committedReceipt of [false,true])await t.test(committedReceipt?'lost acknowledgement':'failed receipt write',async()=>{
    const f=fixture({externalWritesVerified:true}),base=await f.adapter.snapshot();
    f.manualPjs('independently verified saved source');
    const intended=await f.adapter.snapshot(),context=f.devContext('save_generator',{});
    const key=f.vfs.prefix+':journal:'+context.envelope.operationId;
    let saved=base,invocations=0;
    f.page.app.saveGenerator=async()=>{invocations++;saved=intended;return {status:'saved'};};
    const set=f.store.set.bind(f.store),attempted:string[]=[];
    f.store.set=async(address,value)=>{
      if(address===key&&value&&typeof value==='object'&&'state' in value){
        attempted.push(String(value.state));
        if(value.state==='SUCCEEDED'){
          if(committedReceipt)await set(address,value);
          throw new Error('Synthetic loss of the verified Save journal acknowledgement.');
        }
      }
      await set(address,value);
    };
    const progress:{state:string;revision?:string}[]=[];
    context.observePublication=value=>progress.push(value);
    const outcome=saveDevelopment({intendedSourceRevision:intended.revision,expectedSavedRevision:base.revision},context,async()=>saved);
    if(committedReceipt)assert.equal((await outcome).status,'SUCCEEDED');
    else await assert.rejects(outcome,{code:'PARTIAL_EFFECT'});
    assert.equal(invocations,1);
    assert.deepEqual(saved.files,intended.files);
    assert.deepEqual(attempted,['INTENT','DISPATCHED','SUCCEEDED']);
    assert.equal(progress.at(-1)?.state,'COMMITTED_VERIFIED');
    assert.equal(progress.at(-1)?.revision,intended.revision);
    const journal=await f.store.get<{state:string;verifiedNativeRevision?:string;checkpointId:string}>(key);
    assert.ok(journal?.checkpointId);
    assert.equal(journal.state,committedReceipt?'SUCCEEDED':'DISPATCHED');
    assert.equal(journal.verifiedNativeRevision,committedReceipt?intended.revision:undefined);
  });
});
test('REM-R13 a native Save challenge or conflict retains its cause and never replays',async t=>{
  for(const [status,causeCode] of [['captcha-needed','CHALLENGE_REQUIRED'],['stale','NATIVE_CONFLICT']] as const)
    await t.test(status,async()=>{
      const f=fixture({externalWritesVerified:true}),saved=await f.adapter.snapshot();
      f.manualPjs('original staged Save fixture');
      const intended=await f.adapter.snapshot(),context=f.devContext('save_generator',{});
      let invocations=0;
      f.page.app.saveGenerator=async()=>{invocations++;return {status};};
      const save=()=>saveDevelopment({intendedSourceRevision:intended.revision,expectedSavedRevision:saved.revision},
        context,async()=>saved);
      await assert.rejects(save(),{code:'EFFECT_UNKNOWN',causeCode});
      const journal=await f.store.get<{state:string;causeCode:string;checkpointId:string}>(f.vfs.prefix+':journal:'+context.envelope.operationId);
      assert.equal(journal?.state,'UNKNOWN');
      assert.equal(journal?.causeCode,causeCode);
      assert.ok(journal?.checkpointId);
      await assert.rejects(save(),{code:'EFFECT_UNKNOWN'});
      assert.equal(invocations,1);
      assert.equal((await f.adapter.snapshot()).revision,intended.revision);
    });
});

test('HAR native owner and Save-access predicates are page globals; no fork on nonowner',async()=>{
 const f=fixture();let calls=0;
 f.page.app.saveGenerator=async()=>{calls++;return{status:'saved'}};
 const adapter=new NativeAdapter(f.page,{externalWritesVerified:true});
 const before=await adapter.snapshot();f.manualPjs('candidate Save');
 const intended=await adapter.snapshot();
 f.page.userOwnsThisGenerator=false;
 await assert.rejects(adapter.save(intended.revision,{
   operationId:'owner-check',permission:true,previousSavedSnapshot:before,
   readSavedSnapshot:async()=>before,
 }),rejectsCode('SCOPE_DENIED'));
 assert.equal(calls,0,'a nonowner must never trigger the native fork/save dialog');
});


test('foreign-native file snapshots remain exact for mixed empty and binary assets',async()=>{
 const f=fixture();
 f.files.set('foreign.bin',runInNewContext('new Uint8Array([0,255,128,17]).buffer'));
 f.files.set('foreign-empty.bin',runInNewContext('new Uint8Array(0).buffer'));
 const snapshot=await f.adapter.snapshot();
 assert.deepEqual([...snapshot.files['src/foreign.bin']!],[0,255,128,17]);
 assert.equal(snapshot.files['src/foreign-empty.bin']!.byteLength,0);
 const spoof={byteLength:100,[Symbol.toStringTag]:'ArrayBuffer'};
 assert.equal(copyArrayBuffer(spoof),null);
});
