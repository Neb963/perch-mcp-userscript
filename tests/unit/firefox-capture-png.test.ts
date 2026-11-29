import { test } from "node:test";
import assert from "node:assert/strict";
import { verifyCapturedPng } from "../../apps/extension/src/capture-png.js";

/** Deterministic tiny PNG with CRC-valid IHDR/IDAT/IEND; data are synthetic. */
function makePng(width=1,height=1):string{
  const crc=(b:Uint8Array)=>{
    let c=0xffffffff;
    for(const v of b){c^=v;for(let i=0;i<8;i++)c=c&1?(c>>>1)^0xedb88320:c>>>1;}
    return (c^0xffffffff)>>>0;
  };
  const u32=(x:number)=>[(x>>>24)&255,(x>>>16)&255,(x>>>8)&255,x&255];
  const chunk=(kind:string,payload:number[])=>{
    const body=[...kind].map(x=>x.charCodeAt(0)).concat(payload);
    return [...u32(payload.length),...body,...u32(crc(Uint8Array.from(body)))];
  };
  const ihdr=chunk("IHDR",[...u32(width),...u32(height),8,6,0,0,0]);
  const idat=chunk("IDAT",[120,156,99,96,0,2,0,0,5,0,1]);
  const end=chunk("IEND",[]);
  return "data:image/png;base64,"+Buffer.from([137,80,78,71,13,10,26,10,...ihdr,...idat,...end]).toString("base64");
}
test("Firefox PNG parser verifies exact image dimensions, digest and one MCP image block",async()=>{
  const result=await verifyCapturedPng(makePng(),{width:1,height:1},async()=>({width:1,height:1}));
  assert.deepEqual(result.content.map(x=>[x.type,x.mimeType]),[["image","image/png"]]);
  assert.equal(result.width,1);assert.equal(result.height,1);
  assert.match(result.sha256,/^[a-f0-9]{64}$/);
  assert.ok(result.length>50);
  assert.match(result.content[0].data,/^[A-Za-z0-9+/]*={0,2}$/);
});
test("Firefox PNG parser refuses invalid, wrong rectangle, oversized and corrupted images",async()=>{
  const original=makePng();
  for(const candidate of [
    original.slice(0,-5),original.replace("data:image/png","data:image/jpeg"),
    original.slice(0,-8)+"AAAAA===",
  ])await assert.rejects(()=>verifyCapturedPng(candidate,{width:1,height:1},async()=>({width:1,height:1})));
  await assert.rejects(()=>verifyCapturedPng(original,{width:2,height:1},async()=>({width:1,height:1})),/dimensions/);
  await assert.rejects(()=>verifyCapturedPng(original,{width:8,height:1},async()=>({width:1,height:1})),/dimensions/);
  await assert.rejects(()=>verifyCapturedPng(makePng(2050,1),{width:2050,height:1,maxDimension:2048},async()=>({width:2050,height:1})),/dimensions/);
  await assert.rejects(()=>verifyCapturedPng(makePng(1025,1),{width:1025,height:1},async()=>({width:1025,height:1})),/dimensions/);
});

test("capture rejects absent decoder and mismatched actual pixel raster",async()=>{
  const png=makePng();
  await assert.rejects(()=>verifyCapturedPng(png,{width:1,height:1},
    undefined as never),/decoder/);
  await assert.rejects(()=>verifyCapturedPng(png,{width:1,height:1},
    async()=>({width:2,height:1})),/Decoded pixels/);
  await assert.rejects(()=>verifyCapturedPng(png,{width:1,height:1},
    async()=>{throw new Error("invalid deflate");}),/decoder rejected/);
});
