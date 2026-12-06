import {acceptFixtureComputeStartup} from '../fixtures/compute-startup.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { executeCompute, createComputeWorkerClient, runComputeWorker, ExecutionError, type ComputeFileBroker, type ComputeWrite } from '../../apps/extension/src/compute.js';
import { PreviewAdapter, createNativePreviewBridge } from '../../apps/extension/src/preview.js';
import { fetchPublic, validatePublicFetchUrl } from '../../apps/extension/src/public-fetch.js';

function fixture() {
  const files = new Map<string, Uint8Array>([['main.pjs', new TextEncoder().encode('hello')], ['scratch/binary', new Uint8Array([0, 255, 128])]]);
  let revision = 1;
  const broker: ComputeFileBroker = {
    revision: async () => String(revision), list: async () => [...files.keys()].sort(),
    read: async p => { const value = files.get(p); if (!value) throw new ExecutionError('INVALID_INPUT', 'Missing file.'); return value.slice(); },
    writeBatch: async (writes: ComputeWrite[], expected: string) => {
      if (expected !== String(revision)) throw new ExecutionError('STALE_REVISION', 'Manual edits changed the revision.');
      for (const write of writes) write.bytes === null ? files.delete(write.path) : files.set(write.path, write.bytes.slice());
      return { revision: String(++revision) };
    },
  };
  return { files, broker, manual: () => revision++ };
}

test('QuickJS has no ambient DOM, networking, manager or host process capabilities', async () => {
  const f = fixture();
  const result = await executeCompute({ js: 'return [typeof window,typeof document,typeof fetch,typeof XMLHttpRequest,typeof WebSocket,typeof GM_getValue,typeof process,typeof require,typeof __perchBroker];', files: f.broker });
  assert.deepEqual(result.result, Array(9).fill('undefined'));
});

test('isolated async filesystem keeps immediate staged visibility and exact binary bytes', async () => {
  const f = fixture();
  const result = await executeCompute({ js: 'const t=await fs.readTextFile("main.pjs");await fs.writeTextFile("scratch/count.txt",String(t.length)); await fs.writeFile("scratch/copy",await fs.readFile("scratch/binary")); console.log(await fs.stat("scratch/copy")); return await fs.readTextFile("scratch/count.txt");', files: f.broker });
  assert.equal(result.result, '5');
  assert.deepEqual([...f.files.get('scratch/copy')!], [0,255,128]);
  assert.deepEqual(result.filesWritten, ['scratch/copy','scratch/count.txt']);
  assert.equal(result.effects[0]?.kind, 'files');
});

test('REM-R49 the QuickJS bridge copies only the exact byte view and enforces the declared stage boundary',async()=>{
  const f=fixture();
  const ceiling=512*1024;
  const input=new Uint8Array(ceiling);
  for(let offset=0;offset<input.length;offset++)input[offset]=offset%251;
  f.files.set('scratch/large',input);
  const access={read:['scratch/large'],write:['scratch/copied'],maxReads:1,maxWrites:1};
  const result=await executeCompute({js:`const input=await fs.readFile('scratch/large');
    const view=input.subarray(11,input.length-9);
    Object.defineProperty(view,'byteOffset',{value:0});
    await fs.writeFile('scratch/copied',view);
    input.fill(0);
    return view.length;`,files:f.broker,fileAccess:access,maxStagedBytes:ceiling});
  assert.equal(result.result,ceiling-20);
  assert.deepEqual(f.files.get('scratch/copied'),input.slice(11,input.length-9));
  const exact=await executeCompute({js:`await fs.writeFile('scratch/copied',new Uint8Array(${ceiling}).fill(129)); return 1;`,
    files:f.broker,fileAccess:access,maxStagedBytes:ceiling});
  assert.equal(exact.result,1);
  const previous=f.files.get('scratch/copied')!;
  assert.equal(previous.length,ceiling);
  await assert.rejects(executeCompute({js:`await fs.writeFile('scratch/copied',new Uint8Array(${ceiling+1}));`,
    files:f.broker,fileAccess:access,maxStagedBytes:ceiling}),{code:'LIMIT_EXCEEDED',effectState:'NONE'});
  assert.deepEqual(f.files.get('scratch/copied'),previous);
});

test('failed compute discards staged writes and rejects traversal/import writes', async () => {
  const f = fixture();
  await assert.rejects(executeCompute({ js: 'await fs.writeTextFile("scratch/uncommitted","x");throw new Error("intentional");', files: f.broker }), (e: ExecutionError) => e.effectState === 'NONE');
  assert.equal(f.files.has('scratch/uncommitted'), false);
  for (const p of ['scratch/../main.pjs', '/main.pjs','imports/readonly']) await assert.rejects(executeCompute({ js: `await fs.writeTextFile(${JSON.stringify(p)},"no");`, files: f.broker }), {code:'PATH_DENIED',effectState:'NONE'});
});

test('child tool sees flushed files; subsequent error enumerates committed partial effects', async () => {
  const f = fixture();
  await assert.rejects(executeCompute({ js: 'await fs.writeTextFile("scratch/a","staged"); await tools.page_eval({js:"return 1"}); throw new Error("later");', files: f.broker, tools: { call: async () => { assert.equal(new TextDecoder().decode(f.files.get('scratch/a')), 'staged'); return { result: 1 }; } } }), (e: ExecutionError) => e.effectState === 'PARTIAL' && e.effects.length === 2);
});

test('manual revision change rejects staged commit without overwriting', async () => {
  const f = fixture();
  const original = f.broker.read;
  f.broker.read = async p => { const b = await original(p); f.manual(); return b; };
  await assert.rejects(executeCompute({ js: 'await fs.readTextFile("main.pjs"); await fs.writeTextFile("scratch/a","x");', files: f.broker }), (e: ExecutionError) => e.code === 'STALE_REVISION');
  assert.equal(f.files.has('scratch/a'),false);
});

test('infinite loops and allocation are bounded; the next runtime remains usable', async () => {
  const f = fixture();
  await assert.rejects(executeCompute({ js: 'while(true){}', timeoutMs: 30, files: f.broker }), (e: ExecutionError) => e.code === 'TIMEOUT');
  await assert.rejects(executeCompute({ js: 'const a=[];while(true)a.push(new Uint8Array(65536));', timeoutMs: 5000, memoryLimitBytes: 1_048_576, files: f.broker }),
    (error: unknown) => error instanceof ExecutionError && error.code === 'LIMIT_EXCEEDED' && error.effectState === 'NONE');
  assert.equal((await executeCompute({ js: 'return 2+2;', files: f.broker })).result,4);
});

test('broker response heap exhaustion settles the guest and discards staging', async () => {
  let reads = 0;
  let writes = 0;
  const options = {
    js: `const held = new Uint8Array(800000);
         await fs.writeTextFile('scratch/output', 'staged only');
         try { return (await fs.readTextFile('scratch/input')).length + held.length; }
         catch { return 'caught'; }`,
    files: {
      revision: async () => 'r1', list: async () => [],
      read: async () => { reads++; return new Uint8Array(230000).fill(65); },
      writeBatch: async () => { writes++; return { revision: 'r2' }; },
    },
    fileAccess: { read: ['scratch/input'], write: ['scratch/output'], maxReads: 1, maxWrites: 1 },
    timeoutMs: 2000,
  };
  await assert.rejects(executeCompute({...options,memoryLimitBytes:1_048_576}),
    (error: unknown) => error instanceof ExecutionError && error.code === 'LIMIT_EXCEEDED' && error.effectState === 'NONE');
  assert.equal(reads, 1);
  assert.equal(writes, 0);
  assert.equal((await executeCompute({...options,memoryLimitBytes:8*1_048_576})).result, 1030000);
  assert.equal(reads, 2);
  assert.equal(writes, 1);
});

test('REM-R49 deadline and cancellation cover broker startup and an invoked direct publication',async()=>{
  const f=fixture();
  let opened=0;
  await assert.rejects(executeCompute({js:'return 1;',timeoutMs:75,files:{...f.broker,
    revision:async()=>{opened++;return new Promise<string>(()=>{});},
  }}),{code:'TIMEOUT',effectState:'NONE'});
  assert.equal(opened,1);
  const abort=new AbortController();
  let invoked=0;
  await assert.rejects(executeCompute({js:'await fs.writeTextFile("scratch/pending", "value");',
    signal:abort.signal,files:{...f.broker,writeBatch:async()=>{
      invoked++;
      queueMicrotask(()=>abort.abort());
      return new Promise<{revision:string}>(()=>{});
    }},
  }),error=>{
    assert.ok(error instanceof ExecutionError);
    assert.equal(error.code,'CANCELLED');
    assert.equal(error.effectState,'UNKNOWN');
    assert.deepEqual(error.effects,[{kind:'files',paths:['scratch/pending'],outcome:'unknown'}]);
    return true;
  });
  assert.equal(invoked,1);
  assert.equal((await executeCompute({js:'return 42;',files:f.broker})).result,42);
});

test('only explicitly pinned modules load without network access', async () => {
  const f = fixture();
  assert.equal((await executeCompute({ js: 'return (await import("sum@1.0.0")).sum(2,3);', modules: { 'sum@1.0.0': 'export const sum=(a,b)=>a+b' }, files: f.broker })).result,5);
  await assert.rejects(executeCompute({ js: 'return await import("https://evil.invalid/x.js");', files: f.broker }), /approved pinned/);
});

test('compute broker has no recursive or administration tool facade', async () => {
  const f = fixture();
  const value = await executeCompute({ js: 'return [typeof tools.execute_js,typeof tools.save_generator,typeof tools.revoke,typeof tools.delete_generator];',files:f.broker });
  assert.deepEqual(value.result,Array(4).fill('undefined'));
});

test('dedicated Worker protocol binds file broker and terminates each computation', async () => {
  const f = fixture(); let terminated = false;
  const client = createComputeWorkerClient('fixed source', () => {
    const endpoint = { onmessage: null as ((event: MessageEvent) => void) | null, postMessage: (message: unknown) => queueMicrotask(() => worker.onmessage?.({data:message} as MessageEvent)) };
    const worker = { onmessage: null as ((event: MessageEvent) => void) | null, onerror: null as ((event: ErrorEvent) => void) | null, postMessage: (message: unknown) => queueMicrotask(() => endpoint.onmessage?.({data:message} as MessageEvent)), terminate: () => { terminated = true; } };
    runComputeWorker(endpoint); return worker;
  });
  assert.equal((await client.execute({js:'return await fs.readTextFile("main.pjs");',files:f.broker})).result,'hello');
  assert.equal(terminated,true);
});

test('public fetch restricts exact trusted hosts and denies redirects/private addresses', async () => {
  for (const url of ['http://perchance.org/a','https://127.0.0.1/a','https://[::1]/a','https://localhost/a','https://user:pass@perchance.org/a','https://perchance.org.evil.org/a','https://perchance.org:444/a','https://perchance.org/a#fragment']) assert.throws(() => validatePublicFetchUrl(url,['perchance.org']));
  let seen: RequestInit | undefined;
  const result = await fetchPublic('https://perchance.org/data', { approvedHosts:['perchance.org'], fetchImpl: (async (_url,init) => { seen=init;return new Response(new Uint8Array([0,255,128]),{status:200,headers:{'content-type':'application/octet-stream'}}); }) as typeof fetch });
  assert.deepEqual([...result.bytes],[0,255,128]);
  assert.equal(seen?.credentials,'omit');assert.equal(seen?.redirect,'error');assert.equal(seen?.referrerPolicy,'no-referrer');
  await assert.rejects(fetchPublic('https://perchance.org/data',{approvedHosts:['perchance.org'],fetchImpl:(async()=>new Response(null,{status:302,headers:{location:'https://127.0.0.1/'}})) as typeof fetch}),/redirect/);
});

test('public fetch bounds streamed bytes and treats uncertain POST as unknown', async () => {
  const response = () => new Response(new ReadableStream({ start(c) {c.enqueue(new Uint8Array(8));c.enqueue(new Uint8Array(8));c.close();} }));
  await assert.rejects(fetchPublic('https://perchance.org/x',{approvedHosts:['perchance.org'],maxBytes:10,fetchImpl:(async()=>response()) as typeof fetch}), (e:ExecutionError)=>e.code==='LIMIT_EXCEEDED');
  await assert.rejects(fetchPublic('https://perchance.org/x',{approvedHosts:['perchance.org'],method:'POST',body:'x',allowPost:true,fetchImpl:(async()=>{throw new Error('network');}) as typeof fetch}), (e:ExecutionError)=>e.effectState==='UNKNOWN');
});

test('preview refuses activation without verified native protocol support', async () => {
  const dom = new JSDOM('<div><iframe id="p"></iframe></div>');
  const frame=dom.window.document.querySelector('iframe') as unknown as HTMLIFrameElement;
  const bridge=createNativePreviewBridge({editor:{handleReloadButtonClick:()=>undefined,evaluateText:()=>undefined}});
  assert.equal(bridge,undefined,'invented structured return contract is not used');
  const adapter=new PreviewAdapter({frame:()=>frame,revision:async()=>'r1',bridge});
  await assert.rejects(adapter.call('page_eval',{js:'return 1'}),/verified/);
});

test('preview revision/freshness, preamble, viewport/reset and frame generation are explicit', async () => {
  const dom = new JSDOM('<div><iframe id="p" style="border: 0"></iframe></div>');
  const frame=dom.window.document.querySelector('iframe') as unknown as HTMLIFrameElement;
  Object.defineProperty(frame,'clientWidth',{get:()=>frame.style.width?parseInt(frame.style.width):917});
  Object.defineProperty(frame,'clientHeight',{get:()=>frame.style.height?parseInt(frame.style.height):505});
  let revision='r1',generation='g1'; const receipt=()=>({consoleOutput:[],perchanceErrors:[],syntaxErrors:[],appliedRevision:revision,previewGeneration:generation,result:42});
  const adapter=new PreviewAdapter({frame:()=>frame,revision:async()=>revision,
    bridge:{refresh:async()=>receipt(),evaluate:async(js:string)=>js.includes('innerWidth')
      ? {...receipt(),result:{width:frame.style.width?parseInt(frame.style.width):917,
        height:frame.style.height?parseInt(frame.style.height):505}}
      : receipt()},
    verified:{refresh:true,evaluate:true}});
  await adapter.call('page_refresh',{});
  assert.deepEqual((await adapter.call('page_eval',{js:'return 42'} ) as {result:number}).result,42);
  revision='r2';assert.equal((await adapter.freshness()).pendingSrcChanges,true);
  await assert.rejects(adapter.call('page_refresh',{preambleJs:'window.x=1'}),/preamble/);
  const set=await adapter.call('set_viewport_size',{width:1024,height:768}) as {width:number;height:number};
  assert.equal(set.width,1024);assert.equal(set.height,768);
  assert.equal(frame.style.width,'1024px');
  const reset=await adapter.call('set_viewport_size',{reset:true}) as {width:number;emulationActive:boolean};
  assert.equal(frame.getAttribute('style'),'border: 0');
  assert.equal(reset.width,917);assert.equal(reset.emulationActive,false);
  generation='g2';await assert.rejects(adapter.call('page_eval',{js:'return 1'}),/document changed/);
});

test('guest cannot swallow unknown child effect and commit later writes',async()=>{
  const f=fixture();
  await assert.rejects(executeCompute({js:'try {await tools.page_eval({js:"return 1"})} catch {} await fs.writeTextFile("scratch/after","unsafe"); return "success";',files:f.broker,tools:{call:async()=>({status:'UNKNOWN'})}}),(e:ExecutionError)=>e.effectState==='UNKNOWN');
  assert.equal(f.files.has('scratch/after'),false);
});

test('uncertain VFS commit is reported as unknown rather than no-effect',async()=>{
  const f=fixture();f.broker.writeBatch=async()=>{throw new ExecutionError('EFFECT_UNKNOWN','Native write receipt lost.','UNKNOWN');};
  await assert.rejects(executeCompute({js:'await fs.writeTextFile("scratch/a","value");',files:f.broker}),(e:ExecutionError)=>e.effectState==='UNKNOWN' && e.effects[0]?.kind==='files');
});

test('viewport reset rejects false success when live child remains at emulated width',async()=>{
 const dom=new JSDOM('<div><iframe style="border:0"></iframe></div>');
 const frame=dom.window.document.querySelector('iframe') as unknown as HTMLIFrameElement;
 const parent=frame.parentElement!;
 Object.defineProperty(parent,'clientWidth',{get:()=>917});
 Object.defineProperty(frame,'clientWidth',{get:()=>frame.style.width?parseInt(frame.style.width):917});
 Object.defineProperty(frame,'clientHeight',{get:()=>frame.style.height?parseInt(frame.style.height):505});
 let stillEmulated=false;
 const bridge={
  refresh:async()=>({consoleOutput:[],perchanceErrors:[],syntaxErrors:[]}),
  evaluate:async(js:string)=>{
   assert.match(js,/innerWidth/);
   const emulated=frame.style.width?parseInt(frame.style.width):917;
   const natural=stillEmulated?390:emulated;
   return {consoleOutput:[],perchanceErrors:[],syntaxErrors:[],result:{
    width:natural,height:frame.style.height?parseInt(frame.style.height):505,
   }};
  },
 };
 const adapter=new PreviewAdapter({frame:()=>frame,revision:async()=> 'r1',bridge,verified:{evaluate:true}});
 const applied=await adapter.call('set_viewport_size',{width:390,height:844}) as {width:number};
 assert.equal(applied.width,390);
 stillEmulated=true;
 await assert.rejects(adapter.call('set_viewport_size',{reset:true}),
  (e:ExecutionError)=>e.code==='NATIVE_CONFLICT'&&e.effectState==='PARTIAL');
 assert.equal(frame.getAttribute('style'),'border:0',
  'reset removes only the adapter-owned CSS without damaging existing native style');
});

test('viewport reset waits through stale width and height samples before verified success',async()=>{
  const dom=new JSDOM('<div><iframe style="border:0"></iframe></div>');
  const frame=dom.window.document.querySelector('iframe') as unknown as HTMLIFrameElement;
  Object.defineProperty(frame,'clientWidth',{get:()=>frame.style.width?parseInt(frame.style.width):1249});
  Object.defineProperty(frame,'clientHeight',{get:()=>frame.style.height?parseInt(frame.style.height):505});
  let reset=false, samples=0;
  const receipt=()=>({consoleOutput:[],perchanceErrors:[],syntaxErrors:[]});
  const bridge={
    refresh:async()=>receipt(),
    evaluate:async()=>({...receipt(),result:42}),
    measureViewport:async()=>{
      if(!reset)return {width:390,height:844};
      samples++;
      if(samples===1)return {width:390,height:844};
      if(samples===2)return {width:1249,height:844};
      return {width:1249,height:505};
    }
  };
  const adapter=new PreviewAdapter({frame:()=>frame,revision:async()=> 'r1',bridge,verified:{evaluate:true}});
  await adapter.call('set_viewport_size',{width:390,height:844});
  reset=true;
  const result=await adapter.call('set_viewport_size',{reset:true}) as {width:number;height:number;measurementAttempts:number};
  assert.equal(result.width,1249);
  assert.equal(result.height,505);
  assert.equal(result.measurementAttempts,4);
  assert.equal(frame.getAttribute('style'),'border:0');
  dom.window.close();
});

test('viewport verification cannot certify a replaced native frame even with matching dimensions',async()=>{
  const dom=new JSDOM('<div><iframe></iframe><iframe></iframe></div>');
  const frames=dom.window.document.querySelectorAll('iframe');
  let frame=frames[0] as unknown as HTMLIFrameElement;
  const receipt=()=>({consoleOutput:[],perchanceErrors:[],syntaxErrors:[]});
  const bridge={
    refresh:async()=>receipt(),
    evaluate:async()=>({...receipt(),result:42}),
    measureViewport:async()=>{
      frame=frames[1] as unknown as HTMLIFrameElement;
      return {width:390,height:844};
    }
  };
  const adapter=new PreviewAdapter({frame:()=>frame,revision:async()=> 'r1',bridge,verified:{evaluate:true}});
  await assert.rejects(adapter.call('set_viewport_size',{width:390,height:844}),
    (e:ExecutionError)=>e.code==='NATIVE_CONFLICT'&&e.effectState==='PARTIAL');
  adapter.restoreViewport();
  assert.equal(frames[0]?.getAttribute('style'),null);
  assert.equal(frames[1]?.getAttribute('style'),null);
  dom.window.close();
});

test('COMPUTE-004 guest cannot catch a read/write/console/broker limit and publish',async()=>{
  for(const js of [
    'await fs.writeTextFile("scratch/staged","x");try{await fs.readTextFile("main.pjs")}catch{}return 1;',
    'await fs.writeTextFile("scratch/staged","x");try{await fs.writeTextFile("scratch/staged","y")}catch{}return 1;',
    'await fs.writeTextFile("scratch/staged","x");try{console.log("x".repeat(65537))}catch{}return 1;',
    'await fs.writeTextFile("scratch/staged","x");for(let i=0;i<1001;i++)fs.list().catch(()=>{});return 1;',
  ]){
    const f=fixture();
    await assert.rejects(executeCompute({js,files:f.broker,
      fileAccess:{read:['main.pjs'],write:['scratch/staged'],maxReads:0,maxWrites:1}}),
      (error:ExecutionError)=>error.code==='LIMIT_EXCEEDED'&&error.effectState==='NONE');
    assert.equal(f.files.has('scratch/staged'),false);
  }
});

test('COMPUTE-001 failed Worker startup message terminates immediately and reports unavailable',async()=>{
  const f=fixture();let terminated=0;
  const client=createComputeWorkerClient('fixed',()=>({onmessage:null,onerror:null,
    postMessage(){throw new Error('synthetic startup failure');},terminate(){terminated++;}}));
  await assert.rejects(client.execute({js:'return 1;',files:f.broker}),{code:'UNSUPPORTED_INTERFACE'});
  assert.equal(terminated,1);
});


function fixtureWrite(runId:string,send:(message:Record<string,unknown>)=>void):void {
  send({type:'broker',runId,id:1,kind:'fs',name:'writeBatch',args:[[{path:'scratch/a',size:1}],'1']});
  send({type:'write-frame',runId,id:1,index:0,offset:0,bytes:Uint8Array.of(42)});
  send({type:'write-end',runId,id:1});
}

test('REM-R49 incomplete startup does not create a guest or ask for file authority',()=>{
  const sent:Array<Record<string,unknown>>=[];
  const endpoint={onmessage:null as ((event:MessageEvent)=>void)|null,postMessage(data:unknown){
    sent.push(data as Record<string,unknown>);
  }};
  const runId=crypto.randomUUID();
  runComputeWorker(endpoint);
  endpoint.onmessage?.({data:{type:'start',runId,resources:[{name:null,size:2}]}} as MessageEvent);
  assert.equal(sent.length,1);
  assert.deepEqual(sent[0],{type:'ready',runId});
  endpoint.onmessage?.({data:{type:'start-end',runId}} as MessageEvent);
  assert.equal(sent.length,2);
  assert.equal(sent[1]?.type,'error');
  assert.equal(sent[1]?.code,'INVALID_INPUT');
  assert.equal(endpoint.onmessage,null);
});

test('REM-R49 incomplete and mismatched write frames never invoke their host publication',async()=>{
  for(const mode of ['partial','wrong-offset','wrong-run','terminal-before-end'] as const){
    const f=fixture();
    f.broker.writeBatch=async()=>assert.fail('Unverified staged bytes reached the broker.');
    const client=createComputeWorkerClient('fixed',()=>{
      const worker={onmessage:null as ((event:MessageEvent)=>void)|null,onerror:null,terminate(){},postMessage(raw:unknown){
        if(acceptFixtureComputeStartup(raw,worker.onmessage))return;
        const {runId}=raw as {runId:string};
        const send=(data:Record<string,unknown>)=>worker.onmessage?.({data} as MessageEvent);
        send({type:'broker',runId,id:1,kind:'fs',name:'writeBatch',args:[[{path:'scratch/a',size:1}],'1']});
        if(mode==='terminal-before-end')send({type:'result',runId,result:0,consoleOutput:[]});
        if(mode==='wrong-offset'||mode==='wrong-run')send({type:'write-frame',
          runId:mode==='wrong-run'?crypto.randomUUID():runId,id:1,index:0,offset:mode==='wrong-offset'?1:0,bytes:Uint8Array.of(42)});
        send({type:'write-end',runId,id:1});
      }};
      return worker;
    });
    await assert.rejects(client.execute({js:'return 1;',files:f.broker}),{code:'INVALID_INPUT',effectState:'NONE'});
  }
});

test('COMPUTE-001 cancellation before queued broker dispatch prevents invocation and reports no effect',async()=>{
  const f=fixture(),abort=new AbortController();
  let invoked=0,terminated=0;
  f.broker.writeBatch=async()=>{invoked++;return {revision:'unexpected'};};
  const client=createComputeWorkerClient('fixed',()=>{
    const worker={onmessage:null as ((event:MessageEvent)=>void)|null,onerror:null as ((event:ErrorEvent)=>void)|null,
      postMessage(message:unknown){
        if(acceptFixtureComputeStartup(message,worker.onmessage))return;
        const {type,runId}=message as {type:string;runId:string};
        if(type==='start-end'){
          fixtureWrite(runId,message=>worker.onmessage?.({data:message} as MessageEvent));
          abort.abort();
        }
      },terminate(){terminated++;}};
    return worker;
  });
  await assert.rejects(client.execute({js:'return 1;',files:f.broker,signal:abort.signal}),
    {code:'CANCELLED',effectState:'NONE'});
  await new Promise<void>(resolve=>queueMicrotask(resolve));
  assert.equal(invoked,0);
  assert.equal(terminated,1);
});

test('COMPUTE-001 failed broker reply terminates once without retry or unhandled rejection',async()=>{
  for(const failBroker of [false,true]){
    const f=fixture();let replies=0,terminated=0,invoked=0;
    f.broker.revision=async()=>{invoked++;if(failBroker)throw new Error('synthetic broker error');return '1';};
    const client=createComputeWorkerClient('fixed',()=>{
      const worker={onmessage:null as ((event:MessageEvent)=>void)|null,onerror:null as ((event:ErrorEvent)=>void)|null,
        postMessage(message:unknown){
          if(acceptFixtureComputeStartup(message,worker.onmessage))return;
          const {type,runId}=message as {type:string;runId:string};
          if(type==='start-end')
            worker.onmessage?.({data:{type:'broker',runId,id:1,kind:'fs',name:'revision',args:[]}} as MessageEvent);
          else {replies++;throw new Error('synthetic reply failure');}
        },terminate(){terminated++;}};
      return worker;
    });
    await assert.rejects(client.execute({js:'return 1;',files:f.broker,timeoutMs:1000}),
      {code:'UNSUPPORTED_INTERFACE',effectState:'NONE'});
    assert.equal(invoked,1);assert.equal(replies,1);assert.equal(terminated,1);
  }
});

test('COMPUTE-001 deadline before queued broker dispatch prevents invocation and reports no effect',async()=>{
  const f=fixture();let invoked=0,terminated=0;
  f.broker.writeBatch=async()=>{invoked++;return {revision:'unexpected'};};
  const now=Date.now;let clock=now();
  try{
    Date.now=()=>clock;
    const client=createComputeWorkerClient('fixed',()=>{
      const worker={onmessage:null as ((event:MessageEvent)=>void)|null,onerror:null as ((event:ErrorEvent)=>void)|null,
        postMessage(message:unknown){
          if(acceptFixtureComputeStartup(message,worker.onmessage))return;
          const {type,runId}=message as {type:string;runId:string};
          if(type==='start-end'){
            fixtureWrite(runId,message=>worker.onmessage?.({data:message} as MessageEvent));
            clock+=1000;
          }
        },terminate(){terminated++;}};
      return worker;
    });
    await assert.rejects(client.execute({js:'return 1;',files:f.broker,timeoutMs:1000}),
      {code:'TIMEOUT',effectState:'NONE'});
    assert.equal(invoked,0);assert.equal(terminated,1);
  }finally{Date.now=now;}
});

test('COMPUTE-001 terminal success cannot bypass deadline or unsettled broker work',async()=>{
  for(const mode of ['deadline','queued','active','reply'] as const){
    const f=fixture();let invoked=0,terminated=0,replies=0;
    const now=Date.now;let clock=now();
    let release!: (value:{revision:string})=>void;
    f.broker.writeBatch=async()=>{invoked++;
      if(mode==='reply'){clock+=1000;return {revision:'2'};}
      return new Promise<{revision:string}>(resolve=>{release=resolve;});
    };
    try{
      Date.now=()=>clock;
      const client=createComputeWorkerClient('fixed',()=>{
        const worker={onmessage:null as ((event:MessageEvent)=>void)|null,onerror:null as ((event:ErrorEvent)=>void)|null,
          postMessage(message:unknown){
            if(acceptFixtureComputeStartup(message,worker.onmessage))return;
            const {type,runId}=message as {type:string;runId:string};
            if(type!=='start-end'){replies++;return;}
            const success=()=>worker.onmessage?.({data:{type:'result',runId,result:1,consoleOutput:[]}} as MessageEvent);
            if(mode==='deadline'){clock+=1000;success();return;}
            fixtureWrite(runId,message=>worker.onmessage?.({data:message} as MessageEvent));
            if(mode==='queued')success();
            if(mode==='active')queueMicrotask(success);
          },terminate(){terminated++;}};
        return worker;
      });
      await assert.rejects(client.execute({js:'return 1;',files:f.broker,timeoutMs:1000}),
        {code:mode==='deadline'||mode==='reply'?'TIMEOUT':'INVALID_INPUT',
          effectState:mode==='active'?'UNKNOWN':mode==='reply'?'PARTIAL':'NONE'});
      assert.equal(invoked,mode==='active'||mode==='reply'?1:0);
      assert.equal(terminated,1);assert.equal(replies,0);
    }finally{release?.({revision:'2'});Date.now=now;}
  }
});

test('REM-R49 stale Worker messages and a duplicate terminal cannot replace the original result',async()=>{
  const f=fixture();
  const stale=crypto.randomUUID();
  let invoked=0;
  let terminated=0;
  f.broker.revision=async()=>{invoked++;return 'r1';};
  const client=createComputeWorkerClient('fixed',()=>{
    const worker={onmessage:null as ((event:MessageEvent)=>void)|null,onerror:null as ((event:ErrorEvent)=>void)|null,
      postMessage(message:unknown){
        if(acceptFixtureComputeStartup(message,worker.onmessage))return;
        const {type,runId}=message as {type:string;runId:string};
        const deliver=worker.onmessage!;
        if(type==='start-end'){
          deliver({data:{type:'result',runId:stale,result:'stale',consoleOutput:[]}} as MessageEvent);
          deliver({data:{type:'broker',runId:stale,id:1,kind:'fs',name:'revision',args:[]}} as MessageEvent);
          deliver({data:{type:'broker',runId,id:1,kind:'fs',name:'revision',args:[]}} as MessageEvent);
          return;
        }
        deliver({data:{type:'result',runId,result:'original',consoleOutput:[]}} as MessageEvent);
        deliver({data:{type:'error',runId,code:'TIMEOUT',message:'Duplicate terminal.'}} as MessageEvent);
      },terminate(){terminated++;throw new Error('Synthetic termination failure.');}};
    return worker;
  });
  assert.deepEqual(await client.execute({js:'return 1;',files:f.broker}),
    {result:'original',consoleOutput:[],filesWritten:[],effects:[]});
  assert.equal(invoked,1);
  assert.equal(terminated,1);
});

test('REM-R49 the host independently checks the Worker result and console byte ceilings',async()=>{
  const f=fixture();
  const access={read:[],write:[],maxReads:0,maxWrites:0};
  const budget=192*1024-JSON.stringify({result:'',consoleOutput:[]}).length;
  for(const [result,consoleOutput,expected] of [
    ['é'.repeat(Math.floor(budget/2))+(budget%2?'x':''),[],'accepted'],
    ['é'.repeat(Math.floor(budget/2))+(budget%2?'xx':'x'),[],'LIMIT_EXCEEDED'],
    [1,['x'.repeat(65_537)],'LIMIT_EXCEEDED'],
  ] as const){
    const client=createComputeWorkerClient('fixed',()=>{
      const worker={onmessage:null as ((event:MessageEvent)=>void)|null,onerror:null as ((event:ErrorEvent)=>void)|null,
        postMessage(message:unknown){
          if(acceptFixtureComputeStartup(message,worker.onmessage))return;
          const {type,runId}=message as {type:string;runId:string};
          if(type==='start-end')worker.onmessage?.({data:{type:'result',runId,result,consoleOutput}} as MessageEvent);
        },terminate(){}};
      return worker;
    });
    const outcome=client.execute({js:'return 1;',files:f.broker,fileAccess:access});
    if(expected==='accepted')assert.equal((await outcome).result,result);
    else await assert.rejects(outcome,{code:expected,effectState:'NONE'});
  }
});

test('REM-R49 a Worker error cannot erase queued, invoked or committed host publication evidence',async()=>{
  for(const progress of ['queued','invoked','committed','untyped-rejection'] as const){
    const f=fixture();
    let invoked=0;
    let terminated=0;
    let release:((receipt:{revision:string})=>void)|undefined;
    f.broker.writeBatch=async()=>{
      invoked++;
      if(progress==='invoked')return new Promise(resolve=>{release=resolve;});
      if(progress==='untyped-rejection')throw {code:'STALE_REVISION',effectState:'NONE'};
      return {revision:'verified-revision'};
    };
    const client=createComputeWorkerClient('fixed',()=>{
      const worker={onmessage:null as ((event:MessageEvent)=>void)|null,onerror:null as ((event:ErrorEvent)=>void)|null,
        postMessage(message:unknown){
          if(acceptFixtureComputeStartup(message,worker.onmessage))return;
          const {type,runId}=message as {type:string;runId:string};
          const failure=()=>worker.onmessage?.({data:{type:'error',runId,code:'LIMIT_EXCEEDED',message:'Synthetic terminal.',
            effectState:'NONE',effects:[]}} as MessageEvent);
          if(type==='reply'){failure();return;}
          fixtureWrite(runId,message=>worker.onmessage?.({data:message} as MessageEvent));
          if(progress==='queued')failure();
          if(progress==='invoked')queueMicrotask(failure);
        },terminate(){terminated++;throw new Error('Synthetic termination failure.');}};
      return worker;
    });
    try {
      await assert.rejects(client.execute({js:'return 1;',files:f.broker,timeoutMs:1000}),error=>{
        assert.ok(error instanceof ExecutionError);
        assert.equal(error.code,progress==='queued'||progress==='invoked'?'INVALID_INPUT':'LIMIT_EXCEEDED');
        assert.equal(error.effectState,progress==='queued'?'NONE':progress==='committed'?'PARTIAL':'UNKNOWN');
        assert.deepEqual(error.effects,progress==='queued'?[]:progress==='committed'
          ?[{kind:'files',paths:['scratch/a'],outcome:'verified',revision:'verified-revision'}]
          :[{kind:'files',paths:['scratch/a'],outcome:'unknown'}]);
        return true;
      });
    } finally {release?.({revision:'verified-revision'});}
    assert.equal(invoked,progress==='queued'?0:1);
    assert.equal(terminated,1);
  }
});

test('COMPUTE-001 scoped guest denies child tools locally and cannot list undeclared host paths',async()=>{
  const f=fixture(),fileAccess={read:['main.pjs'],write:[],maxReads:8,maxWrites:0};
  const source='return {files:await fs.list(),ambient:[typeof window,typeof document,typeof fetch,typeof XMLHttpRequest,typeof WebSocket,typeof process,typeof require,typeof browser,typeof __perchBroker]};';
  const client=createComputeWorkerClient('fixed source',()=>{
    const endpoint={onmessage:null as ((event:MessageEvent)=>void)|null,postMessage:(message:unknown)=>queueMicrotask(()=>worker.onmessage?.({data:message} as MessageEvent))};
    const worker={onmessage:null as ((event:MessageEvent)=>void)|null,onerror:null as ((event:ErrorEvent)=>void)|null,postMessage:(message:unknown)=>queueMicrotask(()=>endpoint.onmessage?.({data:message} as MessageEvent)),terminate:()=>undefined};
    runComputeWorker(endpoint);return worker;
  });
  const expected={files:['main.pjs'],ambient:Array(9).fill('undefined')};
  for(const execute of [executeCompute,client.execute]){
    assert.deepEqual((await execute({js:source,files:f.broker,fileAccess})).result,expected);
    for(const name of ['page_eval','save','execute_js','arbitrary_host_rpc']){
      await assert.rejects(execute({js:'return await tools['+JSON.stringify(name)+']({});',files:f.broker,fileAccess}),
        (error:ExecutionError)=>error.code==='COMPUTE_GUEST_ERROR'&&error.effectState==='NONE');
    }
    await assert.rejects(execute({js:'return await import("unapproved@1.0.0")',files:f.broker,fileAccess}),/approved pinned/);
    await assert.rejects(execute({js:'return 1;',files:f.broker,fileAccess,tools:{call:async()=>assert.fail('Child tool invoked')}}),{code:'SCOPE_DENIED'});
    await assert.rejects(execute({js:'return await fs.readTextFile("scratch/binary");',files:f.broker,fileAccess}),{code:'SCOPE_DENIED'});
  }
  assert.deepEqual([...f.files.keys()],['main.pjs','scratch/binary']);
});
