import assert from 'node:assert/strict';
import test from 'node:test';
import { NativeAdapter } from '../../apps/extension/src/adapter.js';
import { executeCompute, ExecutionError } from '../../apps/extension/src/compute.js';
import { executeDevelopment, type DevelopmentContext } from '../../apps/extension/src/development-v2.js';
import { digest, utf8 } from '../../apps/extension/src/native-types.js';
import { MemoryStore } from '../../apps/extension/src/storage.js';
import { VirtualFileSystem } from '../../apps/extension/src/vfs.js';
import { parseDevelopmentCall } from '../../packages/contracts/src/development-v2.js';

async function fixture(args: Record<string, unknown>) {
  let panel = 'native source';
  const readAssets: string[] = [];
  const native = new Map(Array.from({length:100}, (_, i) => ['unrelated-' + i, utf8.encode('fixture')]));
  native.set('lib/module.js', utf8.encode('export const value=42'));
  const adapter = new NativeAdapter({
    app: {data: {generator: {id:123, name:'fixture'}}},
    modelTextEditor: {state:{readOnly:false},getValue:()=>panel,setValue:(value:string)=>{panel=value;}},
    outputTemplateEditor: {state:{readOnly:false},getValue:()=>'',setValue:()=>undefined},
    srcState: {
      ready:async()=>undefined,idle:async()=>undefined,getDraftId:()=>'',
      list:()=>[...native.keys()],readFile:(path:string)=>{readAssets.push(path);return native.get(path)!;},
      writeFile:(path:string,bytes:Uint8Array)=>{native.set(path,bytes.slice());},deleteFile:(path:string)=>{native.delete(path);},
    },
    aiAgentActivityState:()=>({active:false,unknown:false,reason:''}),__aiGeneratorGuard:{blocked:()=>false},
    __editorReady:true,__draftChoiceSettled:true,currentInterfaceMode:'edit',perchanceSaveState:'unsaved',
  });
  const store = new MemoryStore();
  const vfs = await VirtualFileSystem.openBound(adapter,store,{
    workspaceId:'fixture',installationId:'inst',assignmentGeneration:1,bindingGeneration:1,epoch:1,generatorId:'123',draftId:'',
  },{assertCurrent:()=>undefined});
  const permits: string[] = [];
  const context: DevelopmentContext = {
    envelope:{version:2,target:'w2.fixture.1.1',workspaceId:'fixture',bindingRevision:1, assignmentGeneration:1,
      bindingGeneration:1,connectorId:'connector',grantId:'grant',epoch:1,tabInstanceId:'tab',operationId:'operation',
      operationKey:`k2.${Date.now()}.${crypto.randomUUID()}`,policyRevision:1,permissionRevision:1,
      deadlineMs:Date.now()+30_000,tool:'execute_js',args,permissions:['COMPUTE','READ_SOURCE','WRITE_SOURCE'],traceId:'trace'},
    vfs,signal:AbortSignal.timeout(30000),assertCurrent:async()=>undefined,
    permit:async kind=>{permits.push(kind);},recordStep:async()=>undefined,additional:async()=>undefined,
  };
  return {context,permits,readAssets,native,setPanel:(value:string)=>{panel=value;}};
}

test('REM-R48 scoped QuickJS exposes only declared file actions and removes dynamic constructor access',async()=>{
  let hostReads=0,published=0;
  const files={revision:async()=> 'original',read:async()=>{hostReads++;return utf8.encode('private fixture');},
    list:async()=>{hostReads++;return ['scratch/existing'];},
    writeBatch:async()=>{published++;return {revision:'verified'};}};
  const fileAccess={read:[],write:['scratch/existing','main.pjs'],maxReads:1,maxWrites:2};
  const guest=await executeCompute({files,fileAccess,js:`
    const staged=await fs.writeTextFile('scratch/existing','new text');
    return {actions:Object.keys(fs).sort(),visible:await fs.list(),staged,
      functionTypes:[typeof eval,typeof (0,globalThis.eval),typeof Function,typeof (()=>{}).constructor,
        typeof (async()=>{}).constructor,typeof (function*(){}).constructor,typeof (async function*(){}).constructor,typeof tools],
      compiled:(()=>42)()};`});
  assert.deepEqual(guest.result,{actions:['deleteFile','list','readFile','readTextFile','writeFile','writeTextFile'],
    visible:[],staged:{path:'scratch/existing',staged:true},functionTypes:Array(8).fill('undefined'),compiled:42});
  assert.equal(hostReads,0);
  assert.equal(published,1);
  await assert.rejects(executeCompute({files,fileAccess,js:`await fs.deleteFile('main.pjs');`}),{code:'PATH_DENIED',effectState:'NONE'});
  await assert.rejects(executeCompute({files,fileAccess,js:`
    await fs.writeTextFile('scratch/existing','unpublished');
    throw Object.assign(new Error('fixture'),{code:'EFFECT_UNKNOWN',effectState:'UNKNOWN'});`}),
    {code:'COMPUTE_GUEST_ERROR',effectState:'NONE'});
  await assert.rejects(executeCompute({files,fileAccess,js:`
    try {await fs.readTextFile('scratch/existing');}
    catch(error) {error.code='EFFECT_UNKNOWN';throw error;}`}),{code:'SCOPE_DENIED',effectState:'NONE'});
  assert.equal(hostReads,0);
  assert.equal(published,1);
});

test('REM-R48 scoped compute enforces both source code-unit and UTF-8 limits before the broker opens',async()=>{
  let opened=0;
  const files={revision:async()=>{opened++;return 'original';},read:async()=>new Uint8Array(),list:async()=>[],
    writeBatch:async()=>assert.fail('Pure guest must not publish.')};
  const fileAccess={read:[],write:[],maxReads:0,maxWrites:0};
  const valid='return 7; //'.padEnd(131_072,'a');
  assert.equal(parseDevelopmentCall('execute_js',{target:'w2.fixture.1.1',js:valid,access:{read:[],write:[]}}).args.js,valid);
  assert.equal((await executeCompute({files,fileAccess,js:valid})).result,7);
  for(const js of [valid+'a','return 7; //'+ '€'.repeat(88_000)]){
    assert.throws(()=>parseDevelopmentCall('execute_js',{target:'w2.fixture.1.1',js,access:{read:[],write:[]}}));
    await assert.rejects(executeCompute({files,fileAccess,js}),{code:'INVALID_INPUT',effectState:'NONE'});
  }
  assert.equal(opened,1);
});

test('REM-R43 guest text and file paths reject malformed input before any publication',async()=>{
  const valid='scratch/'+ 'a'.repeat(504),long=valid+'b';
  assert.equal(valid.length,512);
  let published=0;
  const files={revision:async()=> 'original',read:async()=>new Uint8Array(),list:async()=>[],
    writeBatch:async()=>{published++;return {revision:'verified'};}};
  for (const [js,code] of [
    ['await fs.writeTextFile("scratch/output",String.fromCharCode(0xd800))','INVALID_INPUT'],
    ['await fs.writeTextFile("scratch/output",String.fromCharCode(0xdc00))','INVALID_INPUT'],
    [`await fs.writeTextFile(${JSON.stringify(long)},"valid")`,'PATH_DENIED'],
    ['await fs.writeTextFile("scratch/a","x"); await fs.writeTextFile("scratch/a/b","y")','PATH_DENIED'],
    ['await fs.writeTextFile("scratch/A","x"); await fs.writeTextFile("scratch/a","y")','PATH_DENIED'],
  ] as const)await assert.rejects(executeCompute({files,js}),{code,effectState:'NONE'});
  assert.equal(published,0);
  const decoded=await executeCompute({files:{...files,writeBatch:async(writes)=>{
    published++;
    assert.equal(writes[0]?.path,valid);
    assert.deepEqual(writes[0]?.bytes,new TextEncoder().encode('😀'));
    return {revision:'verified'};
  }},js:`await fs.writeTextFile(${JSON.stringify(valid)},String.fromCodePoint(0x1f600));return 'ok';`});
  assert.equal(decoded.result,'ok');
  assert.equal(published,1);
});

test('F09 100 repeated reads of one PJS use no unrelated native content or per-file permits', async () => {
  const f = await fixture({js:`let n=0;
    for(let i=0;i<100;i++) if(await fs.readTextFile("main.pjs")==="native source") n++;
    return n;`, access:{read:['main.pjs'],maxReads:100}});
  const response = await executeDevelopment(f.context,{execute:executeCompute}) as {result:unknown};
  assert.equal(response.result,100);
  assert.deepEqual(f.readAssets,[]);
  assert.deepEqual(f.permits,['read-view']);
});

test('REM-R31 cached compute reads use the local lease and still require fresh authority for output',async()=>{
  const run=async(repetitions:number,revokeBeforeOutput=false)=>{
    const f=await fixture({js:`let n=0;
      for(let i=0;i<${repetitions};i++)if(await fs.readTextFile('main.pjs')==='native source')n++;
      return n;`,access:{read:['main.pjs'],maxReads:repetitions}});
    let checks=0,local=0,revoked=false;
    Object.assign(f.context,{assertLocalCurrent:()=>{local++;}});
    f.context.assertCurrent=async()=>{
      checks++;
      if(revoked)throw new ExecutionError('SCOPE_DENIED','The original scope was revoked.');
    };
    const execute=()=>executeDevelopment(f.context,{execute:async options=>{
      const outcome=await executeCompute(options);
      revoked=revokeBeforeOutput;
      return outcome;
    }});
    if(revokeBeforeOutput)await assert.rejects(execute(),{code:'SCOPE_DENIED'});
    else assert.equal((await execute() as {result:unknown}).result,repetitions);
    assert.deepEqual(f.permits,['read-view']);
    return {checks,local};
  };
  const single=await run(1),repeated=await run(100);
  assert.equal(repeated.checks,single.checks);
  assert.equal(repeated.local,100);
  await run(100,true);
});

test('F09 exact scoped pinned module loads through immutable view without granting guest file access', async () => {
  const path = 'src/lib/module.js';
  const module = {specifier:'@scope/math@1.2.3',path,sha256:await digest('export const value=42')};
  const f = await fixture({js:`const m=await import("@scope/math@1.2.3");
      let denied=false;try{await fs.readTextFile("src/lib/module.js");}catch(e){denied=e.code==="SCOPE_DENIED";}
      return {value:m.value,denied};`, access:{},modules:[module]});
  const response = await executeDevelopment(f.context,{execute:executeCompute}) as {result:unknown};
  assert.deepEqual(response.result,{value:42,denied:true});
  assert.deepEqual(f.readAssets,['lib/module.js','lib/module.js','lib/module.js','lib/module.js'],
    'Only the selected module is read twice for the initial view and twice for final revision proof.');
  const {args, target, operationKey} = f.context.envelope;
  for (const invalid of [[{...module,specifier:'math@1'}],[{...module,specifier:'math@1.02.3'}],
    [module,{...module,specifier:'other@1.2.3'}],[module,{...module,path:'src/lib/second.js'}]]) {
    assert.throws(()=>parseDevelopmentCall('execute_js',{...args,target,operationKey,modules:invalid}),/Invalid development/);
  }
  f.context.envelope.permissions = ['COMPUTE'];
  await assert.rejects(executeDevelopment(f.context,{execute:executeCompute}),/permission ceiling/);
});

test('F09 directory listing reads only metadata and preserves sorted permitted native paths', async () => {
  const f = await fixture({js:'return await fs.list();',access:{read:['src/lib/','src/lib/module.js','main.pjs']}});
  const response = await executeDevelopment(f.context,{execute:executeCompute}) as {result:unknown};
  assert.deepEqual(response.result,['main.pjs','src/lib/module.js']);
  assert.deepEqual(f.readAssets,[], 'Metadata-only listing must not hydrate source bytes.');
});

test('F09 same-size selected native edit between view and publication discards staged bytes', async () => {
  const f = await fixture({js:'await fs.writeTextFile("main.pjs","replace");',access:{write:['main.pjs']}});
  await assert.rejects(executeDevelopment(f.context,{execute:opts=>{
    f.setPanel('human change!');
    return executeCompute(opts);
  }}),(e:unknown)=>e instanceof ExecutionError && e.code==='STALE_REVISION' && e.effectState==='NONE');
  assert.deepEqual(f.permits,['read-view']);
  assert.equal(new TextDecoder().decode((await f.context.vfs.adapter.readSelectedSource(['main.pjs'])).get('main.pjs')!),
    'human change!');
});

test('F09 guest rejects unauthorized staged writes before exposing stage or invoking publication', async () => {
  const f = await fixture({js:`let failure;try{await fs.writeTextFile("scratch/foreign","new");}catch(e){failure=e.code;}
    return {failure,list:await fs.list()};`,access:{read:['scratch/'],write:['scratch/allowed']}});
  const response = await executeDevelopment(f.context,{execute:executeCompute}) as {result:unknown};
  assert.deepEqual(response.result,{failure:'SCOPE_DENIED',list:[]});
  assert.deepEqual(f.permits,['read-view']);
});


test('F09 oversized declared prefix rejects before any native content read or guest start', async () => {
  const f = await fixture({js:'return await fs.list();',access:{read:['src/']}});
  for (let i=0;i<200;i++) f.native.set('more-' + i,utf8.encode('fixture'));
  await assert.rejects(executeDevelopment(f.context,{execute:async()=>{
    assert.fail('Guest started after an oversized view');
  }}),/selected file limit/);
  assert.deepEqual(f.readAssets,[]);
  assert.deepEqual(f.permits,['read-view']);
});

test('F09 total selected bytes over budget reject before guest start or publication', async () => {
  const f = await fixture({js:'return await fs.list();',access:{read:['src/lib/'],maxBytes:5}});
  await assert.rejects(executeDevelopment(f.context,{execute:async()=>{
    assert.fail('Guest started after a view capacity refusal');
  }}),/Selected source exceeded its byte limit/);
  assert.deepEqual(f.readAssets,['lib/module.js']);
  assert.deepEqual(f.permits,['read-view']);
});

test('F09 console and result share one serialized output budget before staged writes publish', async () => {
  const f = await fixture({js:`await fs.writeTextFile("scratch/staged","fixture");
    console.log("λ".repeat(3500));
    return "λ".repeat(98000);`,access:{write:['scratch/staged']}});
  await assert.rejects(executeDevelopment(f.context,{execute:executeCompute}),
    (e:unknown)=>e instanceof ExecutionError&&e.code==='LIMIT_EXCEEDED'&&e.effectState==='NONE');
  assert.deepEqual((await f.context.vfs.localView()).files,[]);
  assert.deepEqual(f.permits,['read-view']);
});


test('F09 selected module edit before read-only compute result rejects the stale receipt', async () => {
  const module={specifier:'math@1.2.3',path:'src/lib/module.js',sha256:await digest('export const value=42')};
  const f=await fixture({js:'return (await import("math@1.2.3")).value;',access:{},modules:[module]});
  await assert.rejects(executeDevelopment(f.context,{execute:async opts=>{
    const receipt=await executeCompute(opts);
    f.native.set('lib/module.js',utf8.encode('export const value=43'));
    return receipt;
  }}),(error:unknown)=>error instanceof ExecutionError && error.code==='STALE_REVISION');
  assert.deepEqual(f.permits,['read-view']);
  assert.deepEqual(f.readAssets,['lib/module.js','lib/module.js','lib/module.js','lib/module.js']);
});

test('F09 pure compute and native-only reads never access private manifest metadata', async () => {
  const f=await fixture({js:'return {value: 6*7, files: await fs.list()};',access:{}});
  f.context.envelope.permissions=['COMPUTE'];
  f.context.vfs.localView=async()=>assert.fail('Private manifest read without source access');
  f.context.vfs.snapshot=async()=>assert.fail('Native snapshot without source access');
  f.context.vfs.adapter.listSourceMetadata=async()=>assert.fail('Native enumeration without source access');
  const pure=await executeDevelopment(f.context,{execute:executeCompute}) as {result:unknown};
  assert.deepEqual(pure.result,{value:42,files:[]});
  assert.deepEqual(f.permits,[]);
  assert.deepEqual(f.readAssets,[]);
  f.context.envelope.permissions=['COMPUTE','READ_SOURCE'];
  f.context.envelope.args={js:'return await fs.readTextFile("main.pjs");',access:{read:['main.pjs']}};
  const read=await executeDevelopment(f.context,{execute:executeCompute}) as {result:unknown};
  assert.equal(read.result,'native source');
  assert.deepEqual(f.permits,['read-view']);
});

test('COMPUTE-002 local and native declared read views share one preflight file and byte budget',async()=>{
  const f=await fixture({js:'return 42;',access:{read:['main.pjs','scratch/'],maxReads:2}});
  const local=await f.context.vfs.localView();
  await f.context.vfs.writeLocalBatch([
    {path:'scratch/a',bytes:utf8.encode('abc')},
    {path:'scratch/b',bytes:utf8.encode('def')},
  ],local.revision.value,'fixture-local',async()=>undefined);
  const noGuest={execute:async()=>assert.fail('Guest started after exceeding declared view budget')};
  await assert.rejects(executeDevelopment(f.context,noGuest),/selected file limit/);
  assert.deepEqual(f.readAssets,[]);
  f.context.envelope.args={js:'return 42;',access:{read:['main.pjs','scratch/'],maxReads:3,maxBytes:18}};
  await assert.rejects(executeDevelopment(f.context,noGuest),/Selected source exceeded its byte limit/);
  f.context.envelope.args={js:'return 42;',access:{read:['main.pjs','scratch/'],maxReads:3,maxBytes:19}};
  const result=await executeDevelopment(f.context,{execute:executeCompute}) as {result:unknown};
  assert.equal(result.result,42);
  assert.equal((await f.context.vfs.localView()).files.length,2);
  assert.equal(f.permits.every(kind=>kind==='read-view'),true);
});

test('COMPUTE-002 native write-only declaration does not consume the guest read allowance',async()=>{
  const f=await fixture({js:'await fs.writeTextFile("main.pjs","replacement");return 42;',
    access:{write:['main.pjs'],maxReads:0}});
  const result=await executeDevelopment(f.context,{execute:executeCompute}) as {result:unknown;filesWritten:string[]};
  assert.equal(result.result,42);
  assert.deepEqual(result.filesWritten,['main.pjs']);
  assert.equal(new TextDecoder().decode((await f.context.vfs.adapter.readSelectedSource(['main.pjs'])).get('main.pjs')!),'replacement');
  assert.deepEqual(f.permits,['read-view','source-publication']);

  // The write-only panel is larger than the explicit guest byte limit.
  // A separate allowed one-byte read and one-byte staged write must fit.
  const mixed=await fixture({
    js:'const value=await fs.readTextFile("scratch/one"); await fs.writeTextFile("main.pjs",value); return value;',
    access:{read:['scratch/one'],write:['main.pjs'],maxReads:1,maxBytes:1},
  });
  const local=await mixed.context.vfs.localView();
  await mixed.context.vfs.writeLocalBatch([{path:'scratch/one',bytes:utf8.encode('x')}],local.revision.value,'setup');
  const observed=await executeDevelopment(mixed.context,{execute:executeCompute}) as {result:unknown;filesWritten:string[]};
  assert.equal(observed.result,'x');
  assert.deepEqual(observed.filesWritten,['main.pjs']);
  assert.equal(new TextDecoder().decode((await mixed.context.vfs.adapter.readSelectedSource(['main.pjs'])).get('main.pjs')!),'x');
  assert.deepEqual(mixed.permits,['read-view','source-publication']);

  const restricted=await fixture({js:'await fs.writeTextFile("main.pjs","z");return 42;',
    access:{write:['main.pjs'],maxReads:0,maxBytes:1}});
  restricted.context.envelope.permissions=['COMPUTE','WRITE_SOURCE'];
  const writeOnly=await executeDevelopment(restricted.context,{execute:executeCompute}) as {result:unknown;filesWritten:string[]};
  assert.equal(writeOnly.result,42);
  assert.deepEqual(writeOnly.filesWritten,['main.pjs']);
  assert.deepEqual(restricted.permits,['read-view','source-publication']);
});

test('COMPUTE-002 module integrity and aggregate budgets fail without guest publication',async()=>{
  const good=utf8.encode('export const value=42');
  const malformed=new Uint8Array([0xff,0xfe]);
  const oversized=utf8.encode(' '.repeat(262145));
  const pin=async(path:string,bytes:Uint8Array,specifier='math@1.2.3')=>({path,sha256:await digest(bytes),specifier});
  const path='src/lib/module.js';
  const scenarios=[
    {bytes:undefined,pin:await pin(path,good),code:'FILE_NOT_FOUND'},
    {bytes:good,pin:{...await pin(path,good),sha256:'0'.repeat(64)},code:'STALE_REVISION'},
    {bytes:malformed,pin:await pin(path,malformed),code:'INVALID_INPUT'},
    {bytes:oversized,pin:await pin(path,oversized),code:'LIMIT_EXCEEDED'},
  ];
  for(const scenario of scenarios){
    const f=await fixture({js:'return 1;',access:{},modules:[scenario.pin]});
    if(scenario.bytes)f.native.set('lib/module.js',scenario.bytes);else f.native.delete('lib/module.js');
    await assert.rejects(executeDevelopment(f.context,{execute:async()=>assert.fail('Invalid pin started a guest')}),{code:scenario.code});
    assert.deepEqual(f.permits,['read-view']);
    assert.deepEqual((await f.context.vfs.localView()).files,[]);
  }
  const bytes=utf8.encode(' '.repeat(180*1024)),paths=['src/lib/a.js','src/lib/b.js','src/lib/c.js'];
  const pins=await Promise.all(paths.map((path,i)=>pin(path,bytes,'pkg'+i+'@1.0.0')));
  const aggregate=await fixture({js:'return 1;',access:{},modules:pins});
  for(const path of paths)aggregate.native.set(path.slice(4),bytes);
  await assert.rejects(executeDevelopment(aggregate.context,{execute:async()=>assert.fail('Oversized aggregate started a guest')}),{code:'LIMIT_EXCEEDED'});
  assert.deepEqual(aggregate.permits,['read-view']);
  const transitive=utf8.encode('import "unapproved@1.0.0"; export const value=42;');
  const f=await fixture({js:'await fs.writeTextFile("scratch/staged","x");return await import("math@1.2.3");',
    access:{write:['scratch/staged']},modules:[await pin(path,transitive)]});
  f.native.set('lib/module.js',transitive);
  await assert.rejects(executeDevelopment(f.context,{execute:executeCompute}),/approved pinned/);
  assert.deepEqual(f.permits,['read-view']);
  assert.deepEqual((await f.context.vfs.localView()).files,[]);
});

test('COMPUTE-003 scoped staged additions and deletions remain private until successful publication',async()=>{
  const f=await fixture({js:`
    await fs.writeTextFile("scratch/new","value");
    await fs.deleteFile("scratch/old");
    return {text:await fs.readTextFile("scratch/new"),paths:await fs.list()};
  `,access:{read:['scratch/'],write:['scratch/']}});
  const initial=await f.context.vfs.localView();
  await f.context.vfs.writeLocalBatch([{path:'scratch/old',bytes:utf8.encode('old')}],initial.revision.value,'setup',async()=>undefined);
  const result=await executeDevelopment(f.context,{execute:async options=>{
    const outcome=await executeCompute(options);
    assert.deepEqual((await f.context.vfs.localView()).files.map(x=>x.path),['scratch/old']);
    assert.deepEqual(f.permits,['read-view']);
    return outcome;
  }}) as {result:unknown;filesWritten:string[];effects:unknown[]};
  assert.deepEqual(result.result,{text:'value',paths:['scratch/new']});
  assert.deepEqual(result.filesWritten,['scratch/new','scratch/old']);
  assert.deepEqual((await f.context.vfs.localView()).files.map(x=>x.path),['scratch/new']);
  assert.deepEqual(f.permits,['read-view','source-publication']);
  assert.equal(result.effects.length,1);
});

test('COMPUTE-003 guest failure, cancellation and revocation discard uncommitted staging',async()=>{
  for(const reason of ['throw','timeout','cancel','revoke'] as const){
    const f=await fixture({js:reason==='throw'?'await fs.writeTextFile("scratch/new","value");throw new Error("intentional");':
      'await fs.writeTextFile("scratch/new","value");return 42;',access:{write:['scratch/new']}});
    const controller=new AbortController();
    f.context.signal=controller.signal;
    let revoked=false;
    f.context.assertCurrent=async()=>{if(revoked)throw new ExecutionError('REVOKED','fixture revocation');};
    await assert.rejects(executeDevelopment(f.context,{execute:async options=>{
      const result=await executeCompute(options);
      if(reason==='timeout')throw new ExecutionError('TIMEOUT','fixture timeout');
      if(reason==='cancel')controller.abort();
      if(reason==='revoke')revoked=true;
      return result;
    }}),(error:unknown)=>error instanceof ExecutionError&&error.effectState==='NONE');
    assert.deepEqual((await f.context.vfs.localView()).files,[]);
    assert.deepEqual(f.permits,['read-view']);
  }
});
