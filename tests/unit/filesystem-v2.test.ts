import assert from 'node:assert/strict';
import test from 'node:test';
import { executeDevelopment, type DevelopmentContext } from '../../apps/extension/src/development-v2.js';
import { NativeAdapter } from '../../apps/extension/src/adapter.js';
import { FilesystemV2, type FilesystemCallScope } from '../../apps/extension/src/filesystem-v2.js';
import { BrowserError, bytesToBase64, digest, type KeyValueStore } from '../../apps/extension/src/native-types.js';
import { MemoryStore } from '../../apps/extension/src/storage.js';
import { BoundObjectStore } from '../../apps/extension/src/binding-storage.js';
import { chunkBytes } from '../../apps/extension/src/transfer-state.js';
import { VirtualFileSystem } from '../../apps/extension/src/vfs.js';
import { retainSegmentPermit } from '../../apps/extension/src/segment-invocation.js';
import type {ResultPublication} from '../../packages/contracts/src/operations-v2.js';

async function fixture(n = 4, store = new MemoryStore()) {
  let pjs = 'output\n  line\n';
  let reads = 0, permits = 0;
  const files: Map<string, Uint8Array> = new Map(Array.from({length: n}, (_a, i) =>
    ['f' + i + '.bin', Uint8Array.of(i, 0, 255)]));
  const page = {
    app: {data: {generator: {id: 123, name: 'fixture'}}},
    modelTextEditor: {state: {readOnly: false}, getValue: () => pjs, setValue: (value: string) => { pjs = value; }},
    outputTemplateEditor: {state: {readOnly: false}, getValue: () => '<p>Fixture</p>', setValue: () => undefined},
    srcState: {
      ready: async () => undefined, idle: async () => undefined, getDraftId: () => '',
      list: () => [...files.keys()], readFile: (name: string) => { reads++; return files.get(name)!; },
      writeFile: (name: string, bytes: Uint8Array) => { files.set(name, bytes.slice()); },
      deleteFile: (name: string) => { files.delete(name); },
    },
    aiAgentActivityState: () => ({active: false, unknown: false, reason: ''}),
    __aiGeneratorGuard: {blocked: () => false},
    __editorReady: true, __draftChoiceSettled: true, currentInterfaceMode: 'edit', perchanceSaveState: 'unsaved',
  };
  const adapter = new NativeAdapter(page);
  const tuple = {workspaceId: 'fixture', installationId: 'inst', assignmentGeneration: 1, bindingGeneration: 1,
    epoch: 1, generatorId: '123', draftId: ''};
  const vfs = await VirtualFileSystem.openBound(adapter, store, tuple, {assertCurrent: () => undefined});
  const filesystem = new FilesystemV2(vfs);
  const scope: FilesystemCallScope = {
    operationId: 'synthetic', target: 'w2.fixture.1.1', grantId: 'grant',
    assertCurrent: () => undefined, authorizePublication: async () => { permits++; },
  };
  return {files, page, filesystem, scope, vfs, adapter, tuple, store, reads: () => reads, permits: () => permits,
    edit: (value: string) => { pjs = value; }};
}
const expectCode = (code: string) => (error: unknown) => error instanceof BrowserError && error.code === code;

test('panel reads and metadata list use zero unrelated native content reads', async () => {
  const f = await fixture(100);
  const pjs = await f.filesystem.read({files: [{path: 'main.pjs'}]}, f.scope);
  assert.ok(pjs.files[0] && 'content' in pjs.files[0]);
  assert.equal(pjs.files[0].content, 'output\n  line\n');
  assert.deepEqual(pjs.sourceRevision, {value: null, verified: false});
  const metadata = await f.filesystem.list({directories: ['src'], limit: 10}, f.scope);
  assert.equal(metadata.files.length, 10);
  assert.ok(metadata.files.every(row => row.bytes === null && row.sha256 === null));
  const next = await f.filesystem.list({directories: ['src'], limit: 10, cursor: metadata.nextCursor!}, f.scope);
  assert.ok(next.files[0]!.path > metadata.files.at(-1)!.path);
  assert.equal(f.reads(), 0);
  const result = await f.filesystem.read({files: [{path: 'src/f0.bin', encoding: 'base64'}, {path: 'src/f2.bin'}]}, f.scope);
  assert.ok(result.files[0] && 'content' in result.files[0]);
  assert.equal(result.files[0].content, 'AAD/');
  assert.ok(result.files[1] && 'error' in result.files[1]);
  assert.equal(result.files[1].error?.code, 'BINARY_FILE');
  assert.equal(f.reads(), 4);
  f.files.set('new.bin', Uint8Array.of(42));
  await assert.rejects(f.filesystem.list({directories: ['src'], limit: 10, cursor: metadata.nextCursor!}, f.scope), expectCode('STALE_REVISION'));
});

test('REM-R31 listing pins the verified snapshot cursor and preserves an existing legacy cursor',async()=>{
  const f=await fixture(1);
  await f.filesystem.run('write',{files:[{path:'scratch/a.txt',encoding:'utf8',content:'A',ifAbsent:true},
    {path:'scratch/b.txt',encoding:'utf8',content:'B',ifAbsent:true}]},f.scope);
  const query={directories:['scratch'],limit:1};
  const old=await f.filesystem.list(query,f.scope);
  assert.match(old.nextCursor??'',/^[a-f0-9]{64}\|scratch\/a\.txt$/);
  const local=await f.vfs.localView();
  assert.ok(local.manifestDigest);
  let manifestDigest=local.manifestDigest,calls=0;
  const scope={...f.scope,operationId:crypto.randomUUID()};
  (f.store as KeyValueStore).snapshotBindingManifest=async(prefix,request)=>{
    assert.equal(prefix,f.vfs.scope?.epochPrefix);
    assert.equal(request.operationId,scope.operationId);
    assert.deepEqual(request.query,query);
    calls++;
    return {manifestDigest,revision:local.revision,afterExists:request.after===''||request.after==='scratch/a.txt',
      files:local.files.filter(file=>file.path>request.after)};
  };
  const legacy=await f.filesystem.list({...query,cursor:old.nextCursor!},scope);
  assert.deepEqual(legacy.files,[local.files.find(file=>file.path==='scratch/b.txt')!]);
  assert.equal(calls,0);
  const current=await f.filesystem.list(query,scope);
  assert.match(current.nextCursor??'',/^v1:[a-f0-9]{64}\|scratch\/a\.txt$/);
  assert.deepEqual(current.files,old.files);
  assert.deepEqual(await f.filesystem.list({...query,cursor:current.nextCursor!},scope),legacy);
  assert.equal(calls,2);
  manifestDigest='v1:'+'0'.repeat(64);
  await assert.rejects(f.filesystem.list({...query,cursor:current.nextCursor!},scope),{code:'STALE_REVISION'});
});

test('REM-R31 a private Base64 read pins one manifest without loading it into the editor',async t=>{
  const f=await fixture(0);
  const path='scratch/target';
  await f.filesystem.run('write',{files:[{path,encoding:'base64',content:'AQID',ifAbsent:true}]},f.scope);
  const local=await f.vfs.localView();
  const {manifestDigest,revision}=local;
  assert.ok(manifestDigest);
  t.mock.method(f.vfs,'localView',async()=>{throw new Error('Editor loaded a complete manifest.');});
  const scope={...f.scope,operationId:crypto.randomUUID()};
  let observed:string[]=[];
  let replace=false;
  (f.store as KeyValueStore).readCurrentBindingRange=async(prefix,request)=>{
    assert.equal(prefix,f.vfs.scope?.epochPrefix);
    assert.equal(request.operationId,scope.operationId);
    assert.equal(request.expectedLocalRevision,revision.value);
    observed.push(request.path);
    if(request.path==='scratch/missing'){
      assert.equal(request.manifestDigest,undefined);
      return {manifestDigest,revision,file:{error:{code:'FILE_NOT_FOUND',message:'Binding-local file does not exist.'}}};
    }
    assert.equal(request.manifestDigest,manifestDigest);
    const file=await local.readRange(path,request.offset,request.length);
    return {manifestDigest:replace?'v1:'+'0'.repeat(64):manifestDigest,revision,file};
  };
  const args={expectedLocalRevision:revision.value,files:[{path:'scratch/missing',encoding:'base64' as const},
    {path,encoding:'base64' as const,range:{unit:'bytes' as const,offset:1,length:2}}]};
  const actual=await f.filesystem.read(args,scope);
  assert.deepEqual(actual.files,[{path:'scratch/missing',error:{code:'FILE_NOT_FOUND',message:'Binding-local file does not exist.'}},
    {path,encoding:'base64',content:'AgM=',totalBytes:3,returnedBytes:2,offset:1,sha256:await digest(Uint8Array.of(1,2,3)),next:null}]);
  assert.deepEqual(actual.localRevision,revision);
  assert.deepEqual(observed,['scratch/missing',path]);
  replace=true;observed=[];
  await assert.rejects(f.filesystem.read(args,scope),{code:'STALE_REVISION'});
  assert.deepEqual(observed,['scratch/missing',path]);
});

test('long minified lines continue with digest and same-size edits invalidate the requested range', async () => {
  const f = await fixture();
  f.edit('λ'.repeat(90_000));
  const output = await f.filesystem.read({files: [{path: 'main.pjs', range: {unit: 'lines', start: 1, count: 1}}]}, f.scope);
  const page = output.files[0]!;
  assert.ok('content' in page && page.next && page.content && page.content.length < 90_000);
  f.edit('μ'.repeat(90_000));
  const stale = await f.filesystem.read({files: [{path: 'main.pjs', range: page.next, ifSha256: page.sha256}]}, f.scope);
  assert.ok(stale.files[0] && 'error' in stale.files[0]);
  assert.equal(stale.files[0].error?.code, 'STALE_REVISION');
});

test('REM-R31 Base64 byte ranges verify only intersecting chunks and keep the original manifest reader',async()=>{
  class ObservedStore extends MemoryStore {
    chunkReads:string[]=[];
    override async get<T>(key:string):Promise<T|undefined>{
      if(key.includes(':chunk:'))this.chunkReads.push(key);
      return super.get<T>(key);
    }
  }
  const store=new ObservedStore();
  const f=await fixture(0,store);
  const objects=new BoundObjectStore(store,f.vfs.scope!,f.vfs.maxBytes);
  const file=new Uint8Array(16*1024*1024);
  for(let offset=0;offset<file.length;offset+=chunkBytes)file.fill(offset/chunkBytes,offset,offset+chunkBytes);
  const path='scratch/target';
  const contents=Object.fromEntries(Array.from({length:998},(_,index)=>['scratch/file-'+index,'']));
  contents[path]=bytesToBase64(file);
  contents['scratch/unrelated']=bytesToBase64(new Uint8Array(256*1024).fill(231));
  await objects.put('local',new TextEncoder().encode(JSON.stringify({version:1,files:contents,lastHash:'',generation:1})));
  const sha256=await digest(file),offset=chunkBytes-2;
  const args={files:[{path,encoding:'base64',range:{unit:'bytes',offset,length:5},ifSha256:sha256}]} as const;
  store.chunkReads=[];
  const first=await f.filesystem.run('read',args,f.scope) as {files:Record<string,unknown>[]};
  assert.deepEqual(first.files[0],{path,encoding:'base64',sha256,totalBytes:file.length,returnedBytes:5,offset,
    content:bytesToBase64(file.subarray(offset,offset+5)),next:{unit:'bytes',offset:offset+5,length:chunkBytes,ifSha256:sha256}});
  const addresses=await Promise.all([0,chunkBytes].map(start=>digest(file.subarray(start,start+chunkBytes))));
  assert.deepEqual(store.chunkReads,addresses.map(address=>`${f.vfs.prefix}:chunk:${address}:${chunkBytes}`));

  const rootKey=f.vfs.prefix+':root:local';
  const retained=await store.get<{manifestDigest:string;fields:{generation:number}}>(rootKey);
  assert.match(retained?.manifestDigest??'',/^v1:[a-f0-9]{64}$/);
  store.chunkReads=[];
  await store.set(rootKey,{...retained,fields:{...retained!.fields,generation:2}});
  const corrupt=await f.filesystem.run('read',args,f.scope) as {files:{error:{code:string}}[]};
  assert.equal(corrupt.files[0]?.error.code,'STORAGE_CORRUPT');
  assert.deepEqual(store.chunkReads,[]);

  const {manifestDigest:_,...legacy}=retained!;
  await store.set(rootKey,legacy);
  const compatible=await f.filesystem.run('read',args,f.scope) as {files:Record<string,unknown>[]};
  assert.deepEqual(compatible.files,first.files);
  assert.equal(store.chunkReads.length,Math.ceil(file.length/chunkBytes));
  assert.deepEqual(await store.get(rootKey),legacy);
});

test('exact multi-file preflight, zero-byte scratch and protected native rename', async () => {
  const f = await fixture();
  await f.filesystem.run('write', {files: [{path: 'scratch/empty', encoding: 'base64', content: '', ifAbsent: true}]}, f.scope);
  assert.equal(f.reads(), 0);
  const revision = (await f.vfs.localView()).revision.value;
  assert.equal((await (await f.vfs.localView()).read('scratch/empty')).length, 0);
  await assert.rejects(f.filesystem.run('write', {files: [
    {path: 'scratch/new', encoding: 'utf8', content: 'first', ifAbsent: true},
    {path: 'scratch/empty/subfile', encoding: 'utf8', content: 'second', ifAbsent: true},
  ]}, f.scope), expectCode('PATH_DENIED'));
  assert.equal((await f.vfs.localView()).revision.value, revision);
  const source = f.files.get('f0.bin')!;
  await f.filesystem.run('rename', {moves: [{from: 'src/f0.bin', to: 'src/replacement.bin',
    ifSha256: await digest(source), destination: 'absent'}]}, f.scope);
  assert.equal(f.files.has('f0.bin'), false);
  assert.deepEqual(f.files.get('replacement.bin'), source);
  assert.equal(f.permits(), 2);
});

test('REM-R08 native publication rechecks the segment immediately after the durable dispatch await',async t=>{
  let monotonic=0,delay=0;
  const wall=Date.now();
  t.mock.method(Date,'now',()=>wall);
  t.mock.method(performance,'now',()=>monotonic);
  class DelayedDispatchStore extends MemoryStore {
    override async set<T>(key:string,value:T):Promise<void>{
      await super.set(key,value);
      if(key.includes(':journal:')&&value&&typeof value==='object'&&'state' in value&&value.state==='DISPATCHED')
        monotonic+=delay;
    }
  }
  for(delay of [4_999,5_000,5_001]){
    const f=await fixture(1,new DelayedDispatchStore());
    let permits=0;
    const scope={...f.scope,authorizePublication:async()=>{
      permits++;
      const now=Date.now();
      return retainSegmentPermit({issuedAt:now,expiresAt:now+5_000},()=>{},()=>false);
    }};
    const result=f.filesystem.run('write',{files:[{path:'src/segment.bin',encoding:'utf8',content:'fixture',ifAbsent:true}]},scope);
    if(delay<5_000)await result;
    else await assert.rejects(result,expectCode('TIMEOUT'));
    assert.equal(permits,1);
    assert.equal(f.files.has('segment.bin'),delay<5_000);
    const journals=(await f.store.list()).filter(key=>key.includes(':journal:'));
    assert.equal(journals.length,1);
    assert.equal((await f.store.get<{state:string}>(journals[0]!))?.state,delay<5_000?'SUCCEEDED':'REJECTED');
  }
});

test('REM-R08 expired scratch publication leaves staged bytes and the original pointer',async t=>{
  let monotonic=0,armed=false;
  t.mock.method(performance,'now',()=>monotonic);
  class DelayedPointerStore extends MemoryStore {
    override async get<T>(key:string):Promise<T|undefined>{
      const value=await super.get<T>(key);
      if(armed&&key.endsWith(':root:local')){armed=false;monotonic+=5000;}
      return value;
    }
  }
  const f=await fixture(1,new DelayedPointerStore({atomicBindingRoots:true}));
  const previous=(await f.vfs.localView()).revision.value;
  const scope={...f.scope,authorizePublication:async()=>{
    assert.ok((await f.store.list()).some(key=>key.includes(':stage:')));
    const now=Date.now();
    armed=true;
    return retainSegmentPermit({issuedAt:now,expiresAt:now+5000},()=>{},()=>false);
  }};
  await assert.rejects(f.filesystem.run('write',{files:[{path:'scratch/segment.txt',encoding:'utf8',content:'fixture',ifAbsent:true}]},scope),
    expectCode('TIMEOUT'));
  assert.equal((await f.vfs.localView()).revision.value,previous);
  assert.equal((await f.vfs.localView()).files.length,0);
  assert.ok((await f.store.list()).some(key=>key.includes(':stage:')));
});

test('binary transfer retry is scoped, exact and cannot commit twice', async () => {
  const f = await fixture();
  const bytes = Uint8Array.of(0, 1, 128, 255);
  const start = await f.filesystem.run('write', {mode: 'start', path: 'scratch/asset',
    totalBytes: bytes.length, sha256: await digest(bytes), encoding: 'base64', ifAbsent: true}, f.scope) as {transferId: string};
  const chunk = {mode: 'chunk', transferId: start.transferId, offset: 0, data: bytesToBase64(bytes)};
  await assert.rejects(f.filesystem.run('write', chunk, {...f.scope, grantId: 'replacement'}), expectCode('NOT_FOUND'));
  await assert.rejects(f.filesystem.run('write', {...chunk, offset: 1}, f.scope), expectCode('INVALID_INPUT'));
  assert.deepEqual(await f.filesystem.run('write', chunk, f.scope), {offset: 4});
  assert.deepEqual(await f.filesystem.run('write', chunk, f.scope), {offset: 4});
  assert.deepEqual((await f.vfs.localView()).files, []);
  const commit = {mode: 'commit', transferId: start.transferId};
  assert.deepEqual(await f.filesystem.run('write', commit, f.scope), await f.filesystem.run('write', commit, f.scope));
  assert.deepEqual(await (await f.vfs.localView()).read('scratch/asset'), bytes);
  assert.equal(f.permits(), 1);
});

test('zero-length transfer chunks reject without corrupting a valid empty or completed prefix', async () => {
  const f=await fixture(0);
  for(const bytes of [new Uint8Array(),Uint8Array.of(7)]){
    const scope={...f.scope,operationId:crypto.randomUUID()};
    const path='scratch/'+(bytes.length?'one':'empty');
    const start=await f.filesystem.run('write',{mode:'start',path,totalBytes:bytes.length,
      sha256:await digest(bytes),encoding:'base64',ifAbsent:true},scope) as {transferId:string};
    if(bytes.length)await f.filesystem.run('write',{mode:'chunk',transferId:start.transferId,
      offset:0,data:bytesToBase64(bytes)},scope);
    const keys=await f.store.list();
    const metadata=keys.find(key=>key.endsWith(':transfer:'+start.transferId+':meta'))!;
    assert.ok(metadata);
    const before=await f.store.get(metadata);
    await assert.rejects(f.filesystem.run('write',{mode:'chunk',transferId:start.transferId,
      offset:bytes.length,data:''},scope),expectCode('INVALID_INPUT'));
    assert.deepEqual(await f.store.get(metadata),before);
    assert.deepEqual(await f.store.list(),keys);
    await f.filesystem.run('write',{mode:'commit',transferId:start.transferId},scope);
    assert.deepEqual(await (await f.vfs.localView()).read(path),bytes);
  }
  assert.equal(f.permits(),2);
});

class TransferFaultStore extends MemoryStore {
  fault?: (key: string, value: unknown) => 'before' | 'after' | undefined;
  override async set<T>(key: string, value: T): Promise<void> {
    const timing = this.fault?.(key, value);
    if (timing === 'before') throw new Error('Synthetic storage write failed');
    await super.set(key, value);
    if (timing === 'after') throw new Error('Synthetic storage acknowledgement was lost');
  }
}

const operation = (base: FilesystemCallScope, operationId: string): FilesystemCallScope => ({...base,
  operationId, operationKey: `k2.${Date.now()}.${crypto.randomUUID()}`});
const emptyStart = async (path: string) => ({mode: 'start', path, totalBytes: 0,
  sha256: await digest(new Uint8Array()), encoding: 'base64', ifAbsent: true});

test('REM-R30 the original transfer expires after chunk quota reads despite a backward wall jump',async t=>{
  let wall=Date.now(),elapsed=0;
  t.mock.method(Date,'now',()=>wall);
  t.mock.method(performance,'now',()=>elapsed);
  const f=await fixture(0);
  const bytes=Uint8Array.of(42);
  const {transferId,expiresAt}=await f.filesystem.run('write',{mode:'start',path:'scratch/expiring.bin',
    totalBytes:bytes.length,sha256:await digest(bytes),encoding:'base64',ifAbsent:true},operation(f.scope,'start')) as
    {transferId:string;expiresAt:number};
  const stem=`${f.vfs.prefix}:transfer:${transferId}`;
  const initial=await f.store.get(stem+':meta');
  t.mock.method(f.vfs,'assertLocalRoom',async()=>{
    elapsed+=600_000;
    wall-=300_000;
  });
  const chunk={mode:'chunk',transferId,offset:0,data:bytesToBase64(bytes)};
  await assert.rejects(f.filesystem.run('write',chunk,operation(f.scope,'late-chunk')),expectCode('RESULT_EXPIRED'));
  assert.equal(await f.store.get(stem+':chunk:0'),undefined);
  assert.deepEqual(await f.store.get(stem+':meta'),initial);
  wall=expiresAt;
  assert.deepEqual(await f.filesystem.run('write',{mode:'abort',transferId},operation(f.scope,'abort')),{aborted:true});
  assert.equal((await f.store.get<{state:string;expiresAt:number}>(stem+':meta'))?.expiresAt,expiresAt);
});

test('REM-R30 expiry after durable native dispatch leaves an exact rejection with no native setter',async t=>{
  let wall=Date.now(),elapsed=0,permitIssued=false,invocations=0;
  t.mock.method(Date,'now',()=>wall);
  t.mock.method(performance,'now',()=>elapsed);
  class DelayedDispatchStore extends MemoryStore {
    override async set<T>(key:string,value:T):Promise<void>{
      await super.set(key,value);
      if(key.includes(':journal:')&&value&&typeof value==='object'&&'state' in value&&value.state==='DISPATCHED'){
        assert.ok(permitIssued);
        elapsed+=10;
        wall-=300_000;
      }
    }
  }
  const f=await fixture(0,new DelayedDispatchStore());
  const {transferId,expiresAt}=await f.filesystem.run('write',await emptyStart('src/expiring.bin'),operation(f.scope,'start')) as
    {transferId:string;expiresAt:number};
  wall=expiresAt-10;
  const first={...operation(f.scope,'first-commit'),authorizePublication:async()=>{
    permitIssued=true;
    return retainSegmentPermit({issuedAt:wall,expiresAt:wall+5_000},()=>{},()=>false,{onConsume:()=>invocations++});
  }};
  const commit={mode:'commit',transferId};
  await assert.rejects(f.filesystem.run('write',commit,first),expectCode('RESULT_EXPIRED'));
  const meta=await f.store.get<{state:string;expiresAt:number;commit:{operationId:string}}>(`${f.vfs.prefix}:transfer:${transferId}:meta`);
  assert.equal(meta?.state,'REJECTED');
  assert.equal(meta?.expiresAt,expiresAt);
  assert.equal(meta?.commit.operationId,first.operationId);
  assert.equal(invocations,0);
  assert.equal(f.files.has('expiring.bin'),false);
  await assert.rejects(f.filesystem.run('write',commit,operation(f.scope,'later-commit')),expectCode('RESULT_EXPIRED'));
});

test('F02 start metadata acknowledgement loss returns the exact stable transfer handle', async () => {
  const store = new TransferFaultStore();
  const f = await fixture(0, store);
  let losses = 0;
  store.fault = (key, value) => {
    if (/transfer:.*:meta$/.test(key) && (value as {state?: string}).state === 'OPEN' && losses++ === 0) return 'after';
  };
  const start = operation(f.scope, 'start');
  const input = await emptyStart('scratch/file');
  const first = await f.filesystem.run('write', input, start);
  const retry = await f.filesystem.run('write', input, start);
  assert.deepEqual(retry, first);
  assert.equal(losses, 1);
  await assert.rejects(f.filesystem.run('write', {...input, path: 'scratch/other'}, start), expectCode('IDEMPOTENCY_CONFLICT'));
});

test('F02 permit and quota rejection release both transfer reservations and retained abort stays idempotent', async () => {
  const f = await fixture(0);
  const start = (path: string, id: string) => emptyStart(path).then(input =>
    f.filesystem.run('write', input, operation(f.scope, id)) as Promise<{transferId: string}>);
  const one = await start('src/one', 'start-one');
  const two = await start('src/two', 'start-two');
  await assert.rejects(start('src/full', 'start-full'), expectCode('QUOTA_EXCEEDED'));
  for (const [index, [stage, code]] of [[one, 'REVOKED'], [two, 'QUOTA_EXCEEDED']].entries()) {
    const commit = {mode: 'commit', transferId: (stage as {transferId: string}).transferId};
    const scoped = {...operation(f.scope, 'commit-' + index), authorizePublication: async () => {
      throw new BrowserError(String(code), 'Synthetic pre-effect publication refusal');
    }};
    await assert.rejects(f.filesystem.run('write', commit, scoped), expectCode(String(code)));
    await assert.rejects(f.filesystem.run('write', commit, operation(f.scope, 'replay-' + index)), expectCode(String(code)));
  }
  assert.ok((await start('src/released', 'start-released')).transferId);
  assert.ok((await start('src/released-two', 'start-released-two')).transferId);
  const abort = {mode: 'abort', transferId: one.transferId};
  assert.deepEqual(await f.filesystem.run('write', abort, operation(f.scope, 'abort')), {aborted: true});
  assert.deepEqual(await f.filesystem.run('write', abort, operation(f.scope, 'abort-retry')), {aborted: true});
  assert.equal(f.files.size, 0);
});

test('F02 terminal transfer acknowledgement loss reads durable success and preserves original commit identity', async () => {
  const store = new TransferFaultStore();
  const f = await fixture(0, store);
  const start = await f.filesystem.run('write', await emptyStart('src/file'), operation(f.scope, 'start')) as {transferId: string};
  const first = operation(f.scope, 'first-commit');
  let drops = 0;
  store.fault = (key, value) => {
    if (/transfer:.*:meta$/.test(key) && (value as {state?: string}).state === 'COMMITTED' && drops++ === 0) return 'after';
  };
  const commit = {mode: 'commit', transferId: start.transferId};
  const receipt = await f.filesystem.run('write', commit, first) as Record<string, unknown>;
  assert.equal(drops, 1);
  assert.equal(receipt.status, 'SUCCEEDED');
  assert.equal(receipt.commitOperationId, first.operationId);
  assert.equal(receipt.commitOperationKey, first.operationKey);
  assert.equal(f.permits(), 1);
  const fresh = new FilesystemV2(await VirtualFileSystem.openBound(f.adapter, store, f.tuple, {assertCurrent: () => {}}));
  assert.deepEqual(await fresh.run('write', commit, operation(f.scope, 'second-commit')), receipt);
  assert.deepEqual(await fresh.run('write', {...commit, mode: 'abort'}, operation(f.scope, 'abort')),
    {...receipt, aborted: false, transferState: 'COMMITTED'});
  assert.equal(f.permits(), 1);
});

test('F02 a missing terminal transfer metadata write is reconciled from the exact successful VFS journal', async () => {
  for (const path of ['scratch/file', 'src/file']) {
    const store = new TransferFaultStore();
    const f = await fixture(0, store);
    const start = await f.filesystem.run('write', await emptyStart(path), operation(f.scope, 'start')) as {transferId: string};
    const commit = {mode: 'commit', transferId: start.transferId};
    const first = operation(f.scope, 'first-commit');
    let fault = true;
    store.fault = (key, value) => {
      if (/transfer:.*:meta$/.test(key) && (value as {state?: string}).state === 'COMMITTED' && fault) {
        fault = false;
        return 'before';
      }
    };
    const lost = await f.filesystem.run('write', commit, first) as Record<string, unknown>;
    assert.equal(lost.status, 'UNKNOWN');
    assert.equal(lost.commitOperationId, first.operationId);
    assert.equal(lost.commitOperationKey, first.operationKey);
    const fresh = new FilesystemV2(await VirtualFileSystem.openBound(f.adapter, store, f.tuple, {assertCurrent: () => {}}));
    const recovered = await fresh.run('write', commit, operation(f.scope, 'later-commit')) as Record<string, unknown>;
    assert.equal(recovered.status, 'SUCCEEDED');
    assert.equal(recovered.recovered, true);
    assert.equal(recovered.commitOperationId, first.operationId);
    assert.equal(f.permits(), 1, 'read-only recovery must not consume a publication permit');
  }
});

test('F02 a mismatching native setter preserves unknown effects through repeat commit and abort', async () => {
  const f = await fixture(0);
  let setters = 0;
  f.page.srcState.writeFile = name => { setters++; f.files.set(name, Uint8Array.of(42)); };
  const start = await f.filesystem.run('write', await emptyStart('src/file'), operation(f.scope, 'start')) as {transferId: string};
  const first = operation(f.scope, 'first-commit');
  const commit = {mode: 'commit', transferId: start.transferId};
  const held = await f.filesystem.run('write', commit, first) as Record<string, unknown>;
  assert.equal(held.status, 'UNKNOWN');
  assert.equal(held.transferState, 'HOLD');
  assert.deepEqual(held.uncertainPaths, ['src/file']);
  assert.equal(held.commitOperationKey, first.operationKey);
  assert.deepEqual((await f.vfs.unresolved()).map(row => row.gatewayOperationId), [first.operationId]);
  const fresh = new FilesystemV2(await VirtualFileSystem.openBound(f.adapter, f.store, f.tuple, {assertCurrent: () => {}}));
  assert.deepEqual(await fresh.run('write', commit, operation(f.scope, 'retry')), held);
  assert.deepEqual(await fresh.run('write', {...commit, mode: 'abort'}, operation(f.scope, 'abort')), held);
  assert.equal(setters, 1);
  assert.equal(f.permits(), 1);
  await assert.rejects(fresh.run('write', commit, {...operation(f.scope, 'foreign'), grantId: 'elsewhere'}), expectCode('NOT_FOUND'));
});

test('F02 a verified native write followed by a manual edit keeps partial publication evidence', async () => {
  const f = await fixture(0);
  const apply = f.adapter.applyFiles.bind(f.adapter);
  f.adapter.applyFiles = async (...args) => {
    const result = await apply(...args);
    f.files.set('manual-edit', Uint8Array.of(42));
    return result;
  };
  const start = await f.filesystem.run('write', await emptyStart('src/file'), operation(f.scope, 'start')) as {transferId: string};
  const first = operation(f.scope, 'first-commit');
  const commit = {mode: 'commit', transferId: start.transferId};
  const held = await f.filesystem.run('write', commit, first) as Record<string, unknown>;
  assert.equal(held.status, 'PARTIAL');
  assert.equal(held.transferState, 'HOLD');
  assert.deepEqual(held.committed, ['src/file']);
  assert.deepEqual((await f.vfs.unresolved()).map(row => row.committed), [['src/file']]);
  assert.deepEqual(await f.filesystem.run('write', {...commit, mode: 'abort'}, operation(f.scope, 'abort')), held);
  assert.equal(f.permits(), 1);
  assert.deepEqual(f.files.get('manual-edit'), Uint8Array.of(42));
});

test('F02 expired OPEN transfers are reclaimed while an uncorrelated legacy commit stays held', async () => {
  const f = await fixture(0);
  const start = (path: string, id: string) => emptyStart(path).then(input =>
    f.filesystem.run('write', input, operation(f.scope, id)) as Promise<{transferId: string}>);
  const legacy = await start('scratch/legacy', 'start-legacy');
  const expired = await start('scratch/expired', 'start-expired');
  for (const [id, state] of [[legacy.transferId, 'COMMITTING'], [expired.transferId, 'OPEN']]) {
    const key = `${f.vfs.prefix}:transfer:${id}:meta`;
    const row = await f.store.get<Record<string, unknown>>(key);
    const {version: _version, transitionId: _transition, start: _start, ...old} = row!;
    await f.store.set(key, {...old, state, expiresAt: 0});
  }
  assert.ok(await start('scratch/new', 'start-new'));
  assert.equal(await f.store.get(`${f.vfs.prefix}:transfer:${expired.transferId}:meta`), undefined);
  assert.ok(await f.store.get(`${f.vfs.prefix}:transfer:${legacy.transferId}:meta`));
  const held = await f.filesystem.run('write', {mode: 'abort', transferId: legacy.transferId}, operation(f.scope, 'abort'));
  assert.deepEqual(held, {status: 'UNKNOWN', transferState: 'HOLD', transferId: legacy.transferId,
    commitOperationId: null, commitOperationKey: null});
});

test('F02 restart during VERIFYING releases reservations without a native setter', async () => {
  const f = await fixture(0);
  const start = await f.filesystem.run('write', await emptyStart('src/file'), operation(f.scope, 'start')) as {transferId: string};
  const key = `${f.vfs.prefix}:transfer:${start.transferId}:meta`;
  const previous = await f.store.get<Record<string, unknown>>(key);
  const first = operation(f.scope, 'first-commit');
  await f.store.set(key, {...previous, state: 'VERIFYING', commit: {operationId: first.operationId, operationKey: first.operationKey}});
  const fresh = new FilesystemV2(await VirtualFileSystem.openBound(f.adapter, f.store, f.tuple, {assertCurrent: () => {}}));
  await assert.rejects(fresh.run('write', {mode: 'commit', transferId: start.transferId}, operation(f.scope, 'later')),
    expectCode('CONFLICT'));
  assert.equal((await f.store.get<{state: string}>(key))?.state, 'REJECTED');
  assert.deepEqual(await fresh.run('write', {mode: 'abort', transferId: start.transferId}, operation(f.scope, 'abort')), {aborted: true});
  assert.equal(f.permits(), 0);
  assert.equal(f.files.size, 0);
});

test('F02 chunk retry adopts exact durable bytes after lost metadata and rejects conflicting overlap', async () => {
  const store = new TransferFaultStore();
  const f = await fixture(0, store);
  const bytes = Uint8Array.of(123);
  const start = await f.filesystem.run('write', {mode: 'start', path: 'scratch/file', totalBytes: bytes.length,
    sha256: await digest(bytes), encoding: 'base64', ifAbsent: true}, operation(f.scope, 'start')) as {transferId: string};
  const chunk = {mode: 'chunk', transferId: start.transferId, offset: 0, data: bytesToBase64(bytes)};
  let missing = true;
  store.fault = (key, value) => {
    if (/transfer:.*:meta$/.test(key) && (value as {cursor?: number}).cursor === bytes.length && missing) {
      missing = false;
      return 'before';
    }
  };
  await assert.rejects(f.filesystem.run('write', chunk, operation(f.scope, 'first-chunk')), expectCode('EFFECT_UNKNOWN'));
  await assert.rejects(f.filesystem.run('write', {...chunk, data: bytesToBase64(Uint8Array.of(234))},
    operation(f.scope, 'conflict')), expectCode('INVALID_INPUT'));
  assert.deepEqual(await f.filesystem.run('write', chunk, operation(f.scope, 'retry')), {offset: 1});
  assert.ok((await f.vfs.localView()).files.length === 0);
  await f.filesystem.run('write', {mode: 'commit', transferId: start.transferId}, operation(f.scope, 'commit'));
  assert.deepEqual(await (await f.vfs.localView()).read('scratch/file'), bytes);
  assert.equal(f.permits(), 1);
});


test('REM-R12 grouped native commit remains verified after its terminal journal write fails',async()=>{
  const store=new TransferFaultStore(),f=await fixture(1,store);
  const path='src/f0.bin',before=await f.vfs.snapshot(),after=Uint8Array.of(7,8,9);
  let terminalFailures=0;
  store.fault=(key,value)=>{
    if(key.includes(':journal:')&&(value as {state?:unknown}).state==='SUCCEEDED'){
      terminalFailures++;
      return 'before';
    }
  };
  const group=await f.filesystem.publishCoherent([{tool:'write',args:{
    expectedSourceRevision:before.nativeRevision,
    files:[{path,encoding:'base64',content:bytesToBase64(after),ifSha256:await digest(before.files[path]!)}],
  }}],f.scope,async()=>undefined);
  assert.equal(terminalFailures,1);
  assert.equal(f.permits(),1);
  assert.deepEqual(f.files.get('f0.bin'),after);
  assert.equal(group.kind,'published');
  if(group.kind!=='published')throw Error('The publication must retain its observed effects.');
  assert.equal(group.result.status,'PARTIAL');
  assert.deepEqual(group.progress,{state:'COMMITTED_VERIFIED',committed:[path],uncertain:[],revision:(await f.vfs.snapshot()).revision});
});

test('FETCH-002 native and scratch retrieval preflight and one guarded publication', async()=>{
  const f=await fixture(1);
  await f.store.set('perch:fetch-approved-hosts',['example.com']);
  const calls:string[]=[],permits:string[]=[];
  let publicationProof:ResultPublication|undefined;
  const context:DevelopmentContext={
    envelope:{version:2,operationId:'fetch-native',operationKey:'k2.'+Date.now()+'.'+crypto.randomUUID(),
      target:'w2.fixture.1.1',workspaceId:'fixture',bindingRevision:1,tabInstanceId:'tab',assignmentGeneration:1,bindingGeneration:1,epoch:1,
      grantId:'grant',connectorId:'connector',policyRevision:1,permissionRevision:1,deadlineMs:Date.now()+30000,
      tool:'fetch_url',args:{requests:[]},permissions:['FETCH_PUBLIC','READ_SOURCE','WRITE_SOURCE'],traceId:'trace',resultPublicationVersion:1},
    vfs:f.vfs,signal:new AbortController().signal,assertCurrent:async()=>undefined,
    permit:async (kind,_digest,action)=>{permits.push(kind);if(kind==='source-publication')publicationProof=action?.resultPublication;},
    recordStep:async()=>undefined,
    additional:async()=>{throw Error('unexpected');},
  };
  const request=(path:string)=>({url:'https://example.com/data',path,ifAbsent:true});
  let change=false;
  const fetcher:typeof fetch=async input=>{
    calls.push(String(input));if(change)f.edit('manual change');
    return new Response(Uint8Array.of(0,255,1),{headers:{'content-type':'application/octet-stream'}});
  };
  for(const destinations of [['src/f0.bin'],['src/f0.bin/nested'],['src/new','src/new/nested'],['src/F0.bin']]){
    context.envelope.args={requests:destinations.map(request)};
    await assert.rejects(executeDevelopment(context,undefined,fetcher),(e:unknown)=>e instanceof BrowserError&&['STALE_REVISION','PATH_DENIED'].includes(e.code));
  }
  assert.deepEqual(calls,[]);assert.deepEqual(permits,[]);
  context.envelope.args={requests:[request('src/fetched.bin'),request('scratch/fetched.bin')]};
  change=true;
  await assert.rejects(executeDevelopment(context,undefined,fetcher),{code:'STALE_REVISION'});
  assert.equal(f.files.has('fetched.bin'),false);assert.equal((await f.vfs.localView()).files.length,0);
  assert.deepEqual(permits,['public-get']);
  change=false;context.envelope.operationId='fetch-native-2';
  const result=await executeDevelopment(context,undefined,fetcher) as {status:string;receipts:{path:string;sha256:string}[]};
  assert.equal(result.status,'SUCCEEDED');assert.equal(result.receipts.length,2);
  assert.deepEqual(f.files.get('fetched.bin'),Uint8Array.of(0,255,1));
  assert.deepEqual(await (await f.vfs.localView()).read('scratch/fetched.bin'),Uint8Array.of(0,255,1));
  assert.deepEqual(permits,['public-get','public-get','source-publication']);
  const hash=await digest(Uint8Array.of(0,255,1));
  assert.deepEqual(publicationProof,{writes:[['src/fetched.bin',hash],['scratch/fetched.bin',hash]]});
});


test("F02 mismatched committed transfer receipt stays held without replay or cleanup",async()=>{
  const f=await fixture(0);
  const start=await f.filesystem.run('write',await emptyStart('scratch/file'),operation(f.scope,'start')) as {transferId:string};
  const commit={mode:'commit',transferId:start.transferId};
  const first=operation(f.scope,'commit');
  const receipt=await f.filesystem.run('write',commit,first) as Record<string,unknown>;
  assert.equal(receipt.status,'SUCCEEDED');
  const key=`${f.vfs.prefix}:transfer:${start.transferId}:meta`;
  const original=(await f.store.get<Record<string,unknown>>(key))!;
  for(const altered of [
    {...receipt,transferId:crypto.randomUUID()},
    {...receipt,commitOperationId:'another-operation'},
    {...receipt,commitOperationKey:operation(f.scope,'another').operationKey},
    {...receipt,committed:['scratch/foreign']}
  ]){
    const corrupt={...original,result:altered};
    await f.store.set(key,corrupt);
    const replay=await f.filesystem.run('write',commit,operation(f.scope,'retry')) as Record<string,unknown>;
    assert.equal(replay.status,'UNKNOWN');
    assert.equal(replay.transferState,'HOLD');
    assert.equal(replay.commitOperationId,first.operationId);
    assert.equal(replay.commitOperationKey,first.operationKey);
    assert.equal(replay.committed,undefined);
    assert.deepEqual(await f.store.get(key),corrupt);
  }
  assert.equal(f.permits(),1);
  assert.deepEqual(await (await f.vfs.localView()).read('scratch/file'),new Uint8Array());
});

test('active transfer rejects corrupt acknowledged chunk metadata without modifying staged bytes or publishing',async()=>{
  const f=await fixture(0);
  const bytes=Uint8Array.of(1);
  const start=await f.filesystem.run('write',{mode:'start',path:'scratch/exact',totalBytes:1,
    sha256:await digest(bytes),encoding:'base64',ifAbsent:true},operation(f.scope,'start')) as {transferId:string};
  const chunk={mode:'chunk',transferId:start.transferId,offset:0,data:bytesToBase64(bytes)};
  await f.filesystem.run('write',chunk,operation(f.scope,'chunk'));
  const stem=f.vfs.prefix+':transfer:'+start.transferId,key=stem+':meta';
  const original=(await f.store.get<Record<string,unknown>>(key))!;
  const refs=original.chunks as unknown[];
  for(const corrupt of [{...original,cursor:0},{...original,chunks:[]},{...original,chunks:[...refs,...refs]}]){
    await f.store.set(key,corrupt);
    await assert.rejects(f.filesystem.run('write',chunk,operation(f.scope,'retry')),expectCode('STORAGE_CORRUPT'));
    assert.deepEqual(await f.store.get(key),corrupt);
    assert.equal(await f.store.get(stem+':chunk:0'),chunk.data);
    assert.equal(f.permits(),0);
    assert.equal((await f.vfs.localView()).files.length,0);
  }
  await f.store.set(key,original);
  const result=await f.filesystem.run('write',{mode:'commit',transferId:start.transferId},operation(f.scope,'commit')) as Record<string,unknown>;
  assert.equal(result.status,'SUCCEEDED');
  assert.deepEqual(await (await f.vfs.localView()).read('scratch/exact'),bytes);
});

test('contradictory terminal transfer is retained despite expired settlement marker and later start',async()=>{
  const f=await fixture(0);
  const start=await f.filesystem.run('write',await emptyStart('scratch/first'),operation(f.scope,'start')) as {transferId:string};
  await f.filesystem.run('write',{mode:'commit',transferId:start.transferId},operation(f.scope,'commit'));
  const key=f.vfs.prefix+':transfer:'+start.transferId+':meta';
  const original=(await f.store.get<Record<string,unknown>>(key))!;
  const corrupt={...original,expiresAt:0,retainUntil:0,retentionSettled:true,
    result:{...(original.result as Record<string,unknown>),transferId:crypto.randomUUID()}};
  await f.store.set(key,corrupt);
  const later=await f.filesystem.run('write',await emptyStart('scratch/second'),operation(f.scope,'new-start')) as {transferId:string};
  assert.ok(later.transferId);
  assert.deepEqual(await f.store.get(key),corrupt);
  const held=await f.filesystem.run('write',{mode:'abort',transferId:start.transferId},operation(f.scope,'abort')) as Record<string,unknown>;
  assert.equal(held.status,'UNKNOWN');assert.equal(held.transferState,'HOLD');
  assert.deepEqual(await f.store.get(key),corrupt);
  assert.equal(f.permits(),1);
});

test('FS-005 invalid transfer start never reserves bytes or changes retained records', async () => {
  const f=await fixture(), sha256=await digest(new Uint8Array());
  const start={mode:'start',path:'scratch/example',totalBytes:0,sha256,encoding:'utf8'};
  const beforeKeys=await f.store.list();
  const before=await Promise.all(beforeKeys.map(async key=>[key,await f.store.get(key)]));
  for (const invalid of [
    {}, {expectedSourceRevision:sha256}, {ifAbsent:true,ifSha256:sha256},
    {path:'main.pjs',ifAbsent:true}, {path:'index.html',ifAbsent:true},
    {path:'src/example',expectedLocalRevision:'1:'+sha256}
  ]) await assert.rejects(f.filesystem.run('write',{...start,...invalid},f.scope),expectCode('INVALID_INPUT'));
  assert.deepEqual(await f.store.list(),beforeKeys);
  assert.deepEqual(await Promise.all(beforeKeys.map(async key=>[key,await f.store.get(key)])),before);
  assert.equal(f.permits(),0);
  assert.equal(f.reads(),0);
  assert.equal(f.page.modelTextEditor.getValue(),'output\n  line\n');
  const begun=await f.filesystem.run('write',{...start,ifAbsent:true},f.scope) as {transferId:string;offset:number};
  assert.match(begun.transferId,/^[a-f0-9-]{36}$/);
  assert.equal(begun.offset,0);
  assert.equal(f.permits(),0);
});
