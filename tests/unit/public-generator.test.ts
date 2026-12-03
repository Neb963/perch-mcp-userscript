import { createHash } from 'node:crypto';
import test from "node:test";
import assert from "node:assert/strict";
import { readPublicGenerator } from "../../apps/extension/src/public-generator.js";
const generator = {
  id: 42,
  name: "fixture",
  modelText: "output = test",
  outputTemplate: "[output]",
  srcManifest: {
    "empty.bin": { key: "empty", size: 0 },
    "binary.bin": { key: "binary", size: 3 },
  },
};
test("complete public snapshot verifies exact binary and zero bytes without credentials", async () => {
  const calls: RequestInit[] = [];
  const f = (async (url: string | URL | Request, init: RequestInit) => {
    calls.push(init);
    return String(url).includes("getGeneratorPageData")
      ? Response.json({ status: "success", generator })
      : new Response(
          String(url).endsWith("/empty")
            ? new Uint8Array()
            : new Uint8Array([0, 255, 1]),
        );
  }) as typeof fetch;
  const s = await readPublicGenerator("fixture", f);
  assert.equal(s.generatorId, "42");
  assert.equal(s.files["src/empty.bin"]!.length, 0);
  assert.deepEqual(s.files["src/binary.bin"], new Uint8Array([0, 255, 1]));
  assert.ok(
    calls.every((c) => c.credentials === "omit" && c.redirect === "error"),
  );
});

test('REM-R43 public source compares normalized manifest forms and rejects malformed evidence before asset reads',async()=>{
  let observations=0,assets=0;
  const metadata={...generator,modelText:'supplementary 😀'};
  const endpoint=(async(url:string|URL|Request)=>{
    if(String(url).includes('getGeneratorPageData')){
      const source=++observations%2?metadata.srcManifest:[{path:'binary.bin',size:3,key:'binary'},
        {key:'empty',path:'empty.bin',size:0}];
      return Response.json({generator:{...metadata,srcManifest:source}});
    }
    assets++;
    return new Response(String(url).endsWith('/empty')?new Uint8Array():Uint8Array.of(0,255,1));
  }) as typeof fetch;
  const first=await readPublicGenerator('fixture',endpoint);
  assert.equal((await readPublicGenerator('fixture',endpoint)).revision,first.revision);
  assert.equal(new TextDecoder().decode(first.files['main.pjs']),metadata.modelText);
  assert.deepEqual([...first.files['src/binary.bin']!],[0,255,1]);
  assert.equal(assets,4);
  for(const {record,code} of [
    {record:{...metadata,srcManifest:{'one':'a','one/next':'b'}},code:'PATH_DENIED'},
    {record:{...metadata,srcManifest:{'Bin':'a','bin':'b'}},code:'PATH_DENIED'},
    {record:{...metadata,modelText:'broken\uD800'},code:'INVALID_INPUT'},
  ]){
    const provider=(async(url:string|URL|Request)=>{
      assert.match(String(url),/getGeneratorPageData/);
      return Response.json({generator:record});
    }) as typeof fetch;
    await assert.rejects(readPublicGenerator('fixture',provider),{code});
  }
});
test("saved revision drift rejects; absent manifest is explicitly panels-only, never a complete backup", async () => {
  let n = 0;
  const f = (async (url: string | URL | Request) =>
    String(url).includes("getGeneratorPageData")
      ? Response.json({
          status: "success",
          generator: { ...generator, saveCount: ++n },
        })
      : new Response(
          String(url).endsWith("/empty")
            ? new Uint8Array()
            : new Uint8Array([0, 255, 1]),
        )) as typeof fetch;
  await assert.rejects(
    readPublicGenerator("fixture", f),
    (e) => (e as { code: string }).code === "STALE_REVISION",
  );
  const partial = await readPublicGenerator("fixture", (async () =>
    Response.json({
      status: "success",
      generator: { ...generator, srcManifest: undefined },
    })) as typeof fetch);
  assert.equal(partial.completeness, 'panels-only');
  assert.equal(partial.missingManifest, true);
  assert.deepEqual(Object.keys(partial.files).sort(), ['index.html','main.pjs']);
});

test('realistic public API envelope without status and string-key srcManifest fetches complete snapshot',async()=>{
 const calls: string[]=[];
 const f=(async (url:string|URL|Request, init:RequestInit)=>{
  calls.push(String(url));
  if(String(url).endsWith('getGeneratorPageData'))return Response.json({generator:{
    id:'pub-42',name:'text-to-image-plugin',
    modelText:'plugin = {import:some-file}',outputTemplate:'<p>Plugin</p>',
    srcManifest:{'assets/empty.bin':'zero','assets/data.bin':{key:'bin',size:3}},
  }});
  if(String(url).endsWith('/zero'))return new Response(new Uint8Array());
  if(String(url).endsWith('/bin'))return new Response(new Uint8Array([0,255,4]));
  throw new Error('No unexpected network or Helper API');
 }) as typeof fetch;
 const result=await readPublicGenerator('text-to-image-plugin',f);
 assert.equal(result.completeness,'complete');
 assert.equal(result.missingManifest,false);
 assert.equal(result.count,4);
 assert.equal(result.files['src/assets/empty.bin']?.length,0);
 assert.deepEqual(result.files['src/assets/data.bin'],new Uint8Array([0,255,4]));
 assert.equal(calls.filter(x=>x.includes('getGeneratorPageData')).length,2);
 assert.ok(calls.every(x=>x.startsWith('https://perchance.org/api/getGeneratorPageData')||x.startsWith('https://user.uploads.dev/file/')));
});
test('public missing src manifest exposes panels-only without falsely claiming complete backup',async()=>{
 const result=await readPublicGenerator('fixture', (async()=>Response.json({
  generator:{id:'abc',name:'fixture',modelText:'hello',outputTemplate:'<p>hello</p>'}
 })) as typeof fetch);
 assert.equal(result.completeness,'panels-only');
 assert.equal(result.missingManifest,true);
 assert.deepEqual(Object.keys(result.files).sort(),['index.html','main.pjs']);
});
test('public failures are classified by stage and contain no provider response text',async()=>{
 for(const [status,phrase]of [[403,'not-public'],[404,'not-found'],[429,'rate-limited'],[503,'upstream-unavailable']] as const){
  const f=(async()=>new Response('CONFIDENTIAL-PROVIDER-BODY',{status})) as typeof fetch;
  await assert.rejects(readPublicGenerator('fixture',f),(e)=>{
   const error=e as {code:string;message:string};
   return error.code==='PROVIDER_REJECTED'&&error.message.includes(phrase)
    &&!error.message.includes('CONFIDENTIAL');
  });
 }
});
test('reject provider identity change, revision drift and malformed public asset before cache publication',async()=>{
 let n=0;
 const drift=(async()=>Response.json({generator:{
  id:42,name:'fixture',modelText:'v'+(++n),outputTemplate:'page',srcManifest:{}
 }})) as typeof fetch;
 await assert.rejects(readPublicGenerator('fixture',drift),(e)=> (e as {code:string}).code==='STALE_REVISION');
 const corrupted=(async(url:string|URL|Request)=>String(url).includes('getGeneratorPageData')
  ?Response.json({generator:{...generator,srcManifest:{'a.bin':{key:'missing',size:7}}}})
  :new Response(new Uint8Array([1,2]))) as typeof fetch;
 await assert.rejects(readPublicGenerator('fixture',corrupted),(e)=>(e as {code:string}).code==='NATIVE_CONFLICT');
});

test('explicit zero-byte public asset with absent Response.body is complete',async()=>{
 const fetcher=(async(url:string|URL|Request)=>String(url).includes('getGeneratorPageData')
   ? Response.json({generator:{...generator,srcManifest:{'empty.bin':{key:'zero',size:0}}}})
   : new Response(null,{status:204})) as typeof fetch;
 const result=await readPublicGenerator('fixture',fetcher);
 assert.equal(result.completeness,'complete');
 assert.equal(result.files['src/empty.bin']!.length,0);
});

test('F12 source manifest SHA-256 is independently verified before import exposure',async()=>{
  const bytes=new Uint8Array([0,255,1]);
  const hash=createHash('sha256').update(bytes).digest('hex');
  const mk=(sha256:string)=>({generator:{...generator,srcManifest:{'binary.bin':{key:'binary',size:3,sha256}}}});
  const fetcher=(sha:string)=>(async(url:string|URL|Request)=>{
    return String(url).includes('getGeneratorPageData')?Response.json(mk(sha)):
      new Response(bytes);
  }) as typeof fetch;
  const matched=await readPublicGenerator('fixture',fetcher(hash));
  assert.equal(matched.completeness,'complete');
  assert.deepEqual(matched.files['src/binary.bin'],bytes);
  await assert.rejects(readPublicGenerator('fixture',fetcher('0'.repeat(64))),
    (error)=>(error as {code:string}).code==='NATIVE_CONFLICT');
  await assert.rejects(readPublicGenerator('fixture',fetcher('NOT_SHA256')),
    (error)=>(error as {code:string}).code==='UNSUPPORTED_INTERFACE');
});
