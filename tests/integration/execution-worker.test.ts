import test from 'node:test';
import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import { build } from 'esbuild';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { unzipSync } from 'fflate';
import { createComputeWorkerClient, type ComputeFileBroker, type ExecutionError } from '../../apps/extension/src/compute.js';

test('real dedicated Worker runs the bundled engine and timeout cannot freeze the controller', async () => {
  // Artifact verification supplies the exact XPI. The source-mode test is
  // integration evidence only; neither mode establishes Firefox CSP/ABI support.
  const xpiPath=process.env.PERCH_PACKAGED_XPI;
  let source:string;
  if(xpiPath){
    const xpi=await readFile(xpiPath);
    const entry=unzipSync(xpi)['compute-worker.js'];
    assert.ok(entry?.length,'XPI must contain the actual static Worker');
    source=new TextDecoder('utf-8',{fatal:true}).decode(entry);
    console.log(JSON.stringify({tier:'Integration',xpiSha256:createHash('sha256').update(xpi).digest('hex'),
      workerSha256:createHash('sha256').update(entry).digest('hex'),runtime:process.version}));
  }else{
    const built=await build({entryPoints:['apps/extension/src/compute-worker.ts'],bundle:true,format:'iife',
      platform:'browser',target:'firefox153',write:false,legalComments:'none',logLevel:'silent',define:{'import.meta.url':'""'}});
    source=built.outputFiles[0]!.text;
  }
  const broker: ComputeFileBroker = { revision:async()=>'r1',read:async()=>new Uint8Array([0,255]),list:async()=>['scratch/binary'],writeBatch:async()=>({revision:'r2'}) };
  const readFrames:number[]=[];
  const startupFrames:number[]=[];
  let adjustMessage:((message:Record<string,unknown>)=>unknown)|undefined;
  const client = createComputeWorkerClient(source, code => {
    const thread=new Worker(`const {parentPort}=require('node:worker_threads'); globalThis.fetch=()=>{throw new Error('Runtime network is forbidden')};globalThis.self={postMessage:m=>parentPort.postMessage(m),onmessage:null};parentPort.on('message',data=>self.onmessage?.({data}));\n${code}`,{eval:true});
    const adapter={onmessage:null as ((event:MessageEvent)=>void)|null,onerror:null as ((event:ErrorEvent)=>void)|null,postMessage:(message:unknown)=>{
      const frame=message as {type?:string;bytes?:Uint8Array};
      if(frame.type==='read-frame')readFrames.push(frame.bytes!.byteLength);
      if(frame.type==='startup-frame')startupFrames.push(frame.bytes!.byteLength);
      thread.postMessage(adjustMessage?adjustMessage(message as Record<string,unknown>):message);
    },terminate:()=>{void thread.terminate();}};
    thread.on('message',data=>adapter.onmessage?.({data} as MessageEvent));thread.on('error',()=>adapter.onerror?.({} as ErrorEvent));
    return adapter;
  });
  assert.deepEqual((await client.execute({js:'return Array.from(await fs.readFile("scratch/binary"));',files:broker,
    fileAccess:{read:['scratch/binary'],write:[],maxReads:1,maxWrites:0}})).result,[0,255]);
  const longRead=new Uint8Array(512*1024);
  for(let offset=0;offset<longRead.length;offset++)longRead[offset]=offset%251;
  let longReads=0;
  const readOnce={js:'const b=await fs.readFile("scratch/binary");return [b.length,b[196607],b[196608],b.at(-1)];',
    files:{...broker,read:async()=>{longReads++;return longRead;}},
    fileAccess:{read:['scratch/binary'],write:[],maxReads:1,maxWrites:0}};
  readFrames.length=0;
  await assert.rejects(client.execute({...readOnce,maxReadBytes:longRead.length-1}),{code:'LIMIT_EXCEEDED',effectState:'NONE'});
  assert.deepEqual(readFrames,[]);
  const observed=await client.execute({...readOnce,maxReadBytes:longRead.length});
  assert.deepEqual(observed.result,[longRead.length,longRead[196607],longRead[196608],longRead.at(-1)]);
  assert.deepEqual(readFrames,[192*1024,192*1024,128*1024]);
  assert.equal(longReads,2,'each logical guest request reads the host file once');
  let longPublications=0;
  const writeOnce={js:'const b=await fs.readFile("scratch/binary");await fs.writeFile("scratch/large-out",b);return b.length;',
    files:{...readOnce.files,writeBatch:async(writes:Parameters<ComputeFileBroker['writeBatch']>[0],revision:string)=>{
      longPublications++;assert.equal(revision,'r1');
      assert.deepEqual(writes,[{path:'scratch/large-out',bytes:longRead}]);return {revision:'r2'};
    }},
    fileAccess:{...readOnce.fileAccess,write:['scratch/large-out'],maxWrites:1},maxReadBytes:longRead.length};
  await assert.rejects(client.execute({...writeOnce,maxStagedBytes:longRead.length-1}),{code:'LIMIT_EXCEEDED',effectState:'NONE'});
  assert.equal(longPublications,0);
  assert.equal((await client.execute({...writeOnce,maxStagedBytes:longRead.length})).result,longRead.length);
  assert.equal(longPublications,1,'file frames must produce one exact host publication');
  const access={read:[],write:[],maxReads:0,maxWrites:0};
  assert.equal((await client.execute({js:'return 6*7;',files:{...broker,
    read:async()=>assert.fail('Pure guest read source'),list:async()=>assert.fail('Pure guest listed source'),
    writeBatch:async()=>assert.fail('Pure guest published source')},fileAccess:access})).result,42);
  const pinned=await client.execute({js:'const m=await import("fixture@1.0.0");return m.value;',files:broker,
    modules:{'fixture@1.0.0':'export const value=23;'},fileAccess:access});
  assert.equal(pinned.result,23);
  startupFrames.length=0;
  const expanded=await client.execute({js:'/*'+'€'.repeat(80_000)+
    '*/return (await import("first@1.0.0")).value+(await import("second@1.0.0")).value;',files:broker,fileAccess:access,
    modules:{'first@1.0.0':'/*'+'x'.repeat(215_000)+'*/export const value=19;',
      'second@1.0.0':'/*'+'x'.repeat(215_000)+'*/export const value=23;'}});
  assert.equal(expanded.result,42);
  assert.equal(startupFrames.length,6);
  assert.ok(startupFrames.every(size=>size>0&&size<=192*1024));
  assert.ok(startupFrames.reduce((total,size)=>total+size,0)>512*1024);
  await assert.rejects(client.execute({js:'return (await import("missing@1.0.0")).value;',files:broker,
    modules:{'fixture@1.0.0':'export const value=23;'},fileAccess:access}));
  let staged=0;
  const stagedResult=await client.execute({js:'await fs.writeTextFile("scratch/out","exact");return await fs.readTextFile("scratch/out");',
    files:{...broker,read:async()=>assert.fail('Staged read escaped guest'),
      writeBatch:async(writes,revision)=>{
        staged++;assert.equal(revision,'r1');
        assert.deepEqual(writes.map(w=>({path:w.path,bytes:Array.from(w.bytes??[])})),
          [{path:'scratch/out',bytes:[101,120,97,99,116]}]);return {revision:'r2'};
      }},fileAccess:{read:['scratch/out'],write:['scratch/out'],maxReads:1,maxWrites:1}});
  assert.equal(stagedResult.result,'exact');
  assert.equal(staged,1);
  assert.deepEqual(stagedResult.filesWritten,['scratch/out']);
  assert.deepEqual(stagedResult.effects,[{kind:'files',paths:['scratch/out'],revision:'r2',outcome:'verified'}]);
  const globals=await client.execute({js:'globalThis.fixtureMarker=42; return [typeof window,typeof document,typeof fetch,typeof browser,typeof chrome,typeof XMLHttpRequest,typeof WebSocket,typeof process,typeof require,typeof postMessage];',files:broker,fileAccess:access});
  assert.deepEqual(globals.result,Array(10).fill('undefined'));
  assert.equal((await client.execute({js:'return typeof fixtureMarker;',files:broker,fileAccess:access})).result,'undefined');
  let publications = 0;
  const limited = {...broker, writeBatch:async () => { publications++; return {revision:'r2'}; }};
  await assert.rejects(client.execute({
    js:'await fs.writeTextFile("scratch/staged","value"); await tools.page_eval({js:"return 1"});',
    files:limited,fileAccess:{read:[],write:['scratch/staged'],maxReads:0,maxWrites:1},
  }), (error:ExecutionError) => error.code==='COMPUTE_GUEST_ERROR' && error.effectState==='NONE');
  assert.equal(publications,0,'denied v2 child call must occur before flushing staged writes');
  for(const [kind,patch] of [
    ['startup-frame',{offset:1}], ['startup-frame',{bytes:new Uint8Array()}],
    ['read-frame',{offset:1}], ['read-frame',{bytes:new Uint8Array()}],
  ] as const){
    adjustMessage=message=>message.type===kind?{...message,...patch}:message;
    await assert.rejects(client.execute({
      js:'await fs.readFile("scratch/binary"); await fs.writeTextFile("scratch/staged","value");',
      files:limited,timeoutMs:2000,fileAccess:{read:['scratch/binary'],write:['scratch/staged'],maxReads:1,maxWrites:1},
    }),{code:'INVALID_INPUT',effectState:'NONE'});
    assert.equal(publications,0);
  }
  adjustMessage=undefined;
  const aggregate = {
    js: `await fs.writeTextFile('scratch/staged', 'value');
         const kept = [];
         try { for (let n = 0; n < 8; n++) kept.push(new Array(50000).fill(n)); }
         catch { return 'caught'; }
         return kept.length;`,
    files: limited, fileAccess: { read: [], write: ['scratch/staged'], maxReads: 0, maxWrites: 1 },
  };
  await assert.rejects(client.execute({...aggregate,memoryLimitBytes:1_048_576}),
    (error:ExecutionError) => error.code==='LIMIT_EXCEEDED' && error.effectState==='NONE');
  assert.equal(publications,0,'an aggregate heap rejection must discard guest staging');
  assert.equal((await client.execute({...aggregate,memoryLimitBytes:8*1_048_576})).result,8);
  assert.equal(publications,1);
  let controllerTicks=0;
  const timer=setInterval(()=>controllerTicks++,5);
  try{
    await assert.rejects(client.execute({js:'while(true){}',timeoutMs:100,files:broker,fileAccess:access}),
      (error:ExecutionError)=>error.code==='TIMEOUT');
    assert.ok(controllerTicks>=2,'parent controller remains responsive during runaway guest loop');
  }finally{clearInterval(timer);}
  const abort=new AbortController();
  let entered=false;
  await assert.rejects(client.execute({js:'while(true){}',timeoutMs:5000,signal:abort.signal,fileAccess:access,
    files:{...broker,revision:async()=>{entered=true;abort.abort();return 'r1';}}}),
    (error:ExecutionError)=>error.code==='CANCELLED'&&error.effectState==='NONE');
  assert.equal(entered,true,'cancellation occurs after real Worker broker entry');
});
