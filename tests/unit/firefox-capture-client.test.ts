import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { deflateSync } from "node:zlib";
import { JSDOM } from "jsdom";
import { createFirefoxPreviewCapturePort } from "../../apps/extension/src/capture-client.js";
import type { BrowserEnvelopeV2 } from "../../packages/contracts/src/operations-v2.js";
import type { NativeIdentity } from "../../apps/extension/src/native-types.js";

/** Synthetic, CRC-valid and deflated RGBA PNG; no browser compositor is mocked
 * as a successful real Firefox proof by this fixture. */
function syntheticPng(width:number,height:number):Uint8Array {
  const u32=(value:number)=>[(value>>>24)&255,(value>>>16)&255,
    (value>>>8)&255,value&255];
  const crc=(data:Uint8Array)=>{
    let value=0xffffffff;
    for(const byte of data){
      value^=byte;
      for(let bit=0;bit<8;bit++)
        value=value&1 ? (value>>>1)^0xedb88320 : value>>>1;
    }
    return (value^0xffffffff)>>>0;
  };
  const chunk=(name:string,payload:Uint8Array)=>{
    const body=Uint8Array.from([...name].map(x=>x.charCodeAt(0))
      .concat(Array.from(payload)));
    return [...u32(payload.length),...body,...u32(crc(body))];
  };
  const scanlines=Buffer.alloc(height*(width*4+1));
  return Uint8Array.from([
    137,80,78,71,13,10,26,10,
    ...chunk("IHDR",Uint8Array.from([...u32(width),...u32(height),8,6,0,0,0])),
    ...chunk("IDAT",deflateSync(scanlines)),...chunk("IEND",new Uint8Array()),
  ]);
}
function fixture(){
  const dom=new JSDOM("<!doctype html><html><body><iframe id='outputIframeEl' style='background-color:white;transform:none;border:0px;padding:0px'></iframe></body></html>",{
    pretendToBeVisual:true,url:"https://perchance.org/sample-generator",
  });
  const doc=dom.window.document,frame=doc.querySelector("iframe")!;
  for(let parent=frame.parentElement;parent;parent=parent.parentElement)
    parent.setAttribute("style","transform:none");
  Object.defineProperties(frame,{clientWidth:{configurable:true,value:640},clientHeight:{configurable:true,value:480}});
  Object.defineProperty(frame,"getBoundingClientRect",{
    configurable:true,value:()=>new dom.window.DOMRect(11,23,640,480),
  });
  const envelope={
    version:2,target:"w2.ws1.1.1",workspaceId:"ws1",bindingRevision:2,
    assignmentGeneration:1,bindingGeneration:1,connectorId:"connector",
    grantId:"grant",epoch:3,tabInstanceId:"tabid",operationId:"operation",
    operationKey:"k2.1.a10a8aa4-e1f8-4a33-a777-123456789abc",
    policyRevision:4,permissionRevision:5,
    deadlineMs:Date.now()+20_000,tool:"capture_page_image",args:{},
    permissions:["PREVIEW_CONTROL","CAPTURE_PREVIEW"],traceId:"trace",
  } as BrowserEnvelopeV2;
  const identity={
    generatorId:"generator",draftId:"draft",slug:"sample-generator",
  } satisfies NativeIdentity;
  return {dom,doc,frame,envelope,identity};
}
test("extension capture port binds exact current Grant, revision and iframe rectangle",async()=>{
  const v=fixture();
  const raw=syntheticPng(640,480);
  const data=Buffer.from(raw).toString("base64");
  const sha256=createHash("sha256").update(raw).digest("hex");
  let calls=0;
  const port=createFirefoxPreviewCapturePort({
    id:"perch-mcp@neb963.local",
    getURL:()=> "moz-extension://test/",
    onMessage:{addListener:()=>{}},
    sendMessage:async input=>{
    calls++;
    const request=input as Record<string,any>;
    assert.equal(request.type,"PERCH_PREVIEW_CAPTURE_V1");
    assert.equal(request.scope.target,v.envelope.target);
    assert.equal(request.scope.grantId,v.envelope.grantId);
    assert.equal(request.scope.generatorId,v.identity.generatorId);
    assert.equal(request.scope.draftId,v.identity.draftId);
    assert.equal(request.scope.previewRevision,"r");
    assert.equal(request.scope.previewEpoch,2);
    assert.deepEqual(request.region,{x:11,y:23,width:640,height:480,
      viewportWidth:1024,viewportHeight:768,scrollX:0,scrollY:0,dpr:1,displayScale:1,logicalWidth:640,logicalHeight:480});
    return {ok:true,requestId:request.requestId,
      content:[{type:"image",mimeType:"image/png",data}],
      sha256,byteLength:raw.length,width:640,height:480,capturedAt:Date.now()};
  }},async()=>({width:640,height:480}));
  const result=await port.capture({
    envelope:v.envelope,identity:v.identity,frame:v.frame,document:v.doc,
    sourceRevision:"r",previewRevision:"r",previewEpoch:2,
    maxDimension:1024,signal:new AbortController().signal,
    verifyCurrent:async()=>{},
  });
  assert.equal(calls,1);
  assert.equal(result.content[0].data,data);
  assert.equal(result.region.logicalWidth,640);
  assert.equal(result.region.displayScale,1);
  assert.ok(result.capturedAt<=Date.now());
  v.dom.window.close();
});
test("extension capture client rejects mismatched digest and requested resizing",async()=>{
  const v=fixture();
  let calls=0;
  const port=createFirefoxPreviewCapturePort({
    id:"perch-mcp@neb963.local",
    getURL:()=> "moz-extension://test/",
    onMessage:{addListener:()=>{}},
    sendMessage:async input=>{
    calls++;
    const request=input as Record<string,any>;
    return {ok:true,requestId:request.requestId,
      content:[{type:"image",mimeType:"image/png",data:"eA=="}],
      sha256:"0".repeat(64),byteLength:1,width:640,height:480,capturedAt:Date.now()};
  }});
  const input={
    envelope:v.envelope,identity:v.identity,frame:v.frame,document:v.doc,
    sourceRevision:"r",previewRevision:"r",previewEpoch:2,
    maxDimension:1024 as const,signal:new AbortController().signal,
    verifyCurrent:async()=>{},
  };
  await assert.rejects(()=>port.capture(input),/digest or byte length/);
  await assert.rejects(()=>port.capture({...input,maxWidth:300}),/resizing/);
  assert.equal(calls,1);
  v.dom.window.close();
});

test("document proof challenge verifies current revision and denies spoofed background",async()=>{
  const v=fixture();
  let proofHandler:((message:unknown,sender:{id?:string;url?:string})=>Promise<unknown>|undefined)|undefined;
  let proofCalls=0;
  const port=createFirefoxPreviewCapturePort({
    id:"perch-mcp@neb963.local",
    getURL:()=> "moz-extension://test/",
    onMessage:{addListener:handler=>{proofHandler=handler;}},
    sendMessage:async input=>{
      const req=input as {requestId:string;scope:Record<string,unknown>;region:unknown};
      assert.ok(proofHandler);
      const challenge={type:"PERCH_PREVIEW_CAPTURE_PROOF_V1",requestId:req.requestId};
      assert.equal(await proofHandler!(challenge,{id:"foreign"}),undefined);
      const proof=await proofHandler!(challenge,{
        id:"perch-mcp@neb963.local",url:"moz-extension://test/background.html",
      }) as Record<string,unknown>;
      assert.equal(proof.ok,true);
      assert.equal(proof.requestId,req.requestId);
      assert.deepEqual(proof.region,req.region);
      assert.deepEqual(proof.scope,req.scope);
      return {ok:false,requestId:req.requestId};
    },
  });
  await assert.rejects(()=>port.capture({
    envelope:v.envelope,identity:v.identity,frame:v.frame,document:v.doc,
    sourceRevision:"r",previewRevision:"r",previewEpoch:2,
    maxDimension:1024,signal:new AbortController().signal,
    verifyCurrent:async()=>{proofCalls++;},
  }),/response/);
  assert.equal(proofCalls,1);
  assert.equal(await proofHandler!({
    type:"PERCH_PREVIEW_CAPTURE_PROOF_V1",
    requestId:"unknown",
  },{id:"perch-mcp@neb963.local"}),undefined);
  v.dom.window.close();
});

test("capture boundary rejects correctly hashed non-PNG bytes and mismatched dimensions",async()=>{
  const v=fixture();
  const invalid=Uint8Array.from([3,4,5]);
  const invalidData=Buffer.from(invalid).toString("base64");
  const invalidSha=createHash("sha256").update(invalid).digest("hex");
  const invalidPort=createFirefoxPreviewCapturePort({
    id:"perch-mcp@neb963.local",
    getURL:()=> "moz-extension://test/",
    onMessage:{addListener:()=>{}},
    sendMessage:async raw=>{
      const request=raw as {requestId:string};
      return {ok:true,requestId:request.requestId,
        content:[{type:"image",mimeType:"image/png",data:invalidData}],
        sha256:invalidSha,byteLength:invalid.length,width:640,height:480,capturedAt:Date.now()};
    },
  },async()=>({width:640,height:480}));
  const input={
    envelope:v.envelope,identity:v.identity,frame:v.frame,document:v.doc,
    sourceRevision:"r",previewRevision:"r",previewEpoch:2,
    maxDimension:1024 as const,signal:new AbortController().signal,
    verifyCurrent:async()=>{},
  };
  await assert.rejects(()=>invalidPort.capture(input),/PNG signature/);
  const png=syntheticPng(640,480);
  const data=Buffer.from(png).toString("base64");
  const sha256=createHash("sha256").update(png).digest("hex");
  const mismatched=createFirefoxPreviewCapturePort({
    id:"perch-mcp@neb963.local",
    getURL:()=> "moz-extension://test/",
    onMessage:{addListener:()=>{}},
    sendMessage:async raw=>{
      const request=raw as {requestId:string};
      return {ok:true,requestId:request.requestId,
        content:[{type:"image",mimeType:"image/png",data}],
        sha256,byteLength:png.length,width:639,height:480,capturedAt:Date.now()};
    },
  },async()=>({width:640,height:480}));
  await assert.rejects(()=>mismatched.capture(input),/metadata differs/);
  v.dom.window.close();
});

test("capture response is discarded when native revision or frame changes after background reply",async()=>{
  const v=fixture();
  const png=syntheticPng(640,480);
  const data=Buffer.from(png).toString("base64");
  const sha256=createHash("sha256").update(png).digest("hex");
  let checks=0;
  let changeAfterBackground=false;
  const port=createFirefoxPreviewCapturePort({
    id:"perch-mcp@neb963.local",
    getURL:()=> "moz-extension://test/",
    onMessage:{addListener:()=>{}},
    sendMessage:async raw=>{
      const request=raw as {requestId:string};
      if(changeAfterBackground) {
        // Mutation happens after initial content rectangle admission but
        // before the simulated background response reaches the caller.
        Object.defineProperty(v.frame,"getBoundingClientRect",{
          configurable:true,value:()=>new v.dom.window.DOMRect(11,23,641,480),
        });
      }
      return {ok:true,requestId:request.requestId,
        content:[{type:"image",mimeType:"image/png",data}],
        sha256,byteLength:png.length,width:640,height:480,capturedAt:Date.now()};
    },
  },async()=>({width:640,height:480}));
  const input={
    envelope:v.envelope,identity:v.identity,frame:v.frame,document:v.doc,
    sourceRevision:"r",previewRevision:"r",previewEpoch:2,
    maxDimension:1024 as const,signal:new AbortController().signal,
    verifyCurrent:async()=>{ checks++;throw new Error("STALE_REVISION"); },
  };
  await assert.rejects(()=>port.capture(input),/STALE_REVISION/);
  assert.equal(checks,1,"final native proof must run after response was decoded");
  // The parent iframe's geometry can change after background capture even
  // when the native revision remains stable.
  changeAfterBackground=true;
  await assert.rejects(()=>port.capture({...input,verifyCurrent:async()=>{}}),
    /geometry changed/);
  v.dom.window.close();
});

test("capture expires at its exact publication deadline after decoding",async t=>{
  const v=fixture();
  try{
    let clock=Date.now(),elapsed=0;
    t.mock.method(Date,"now",()=>clock);
    t.mock.method(performance,'now',()=>elapsed);
    const png=syntheticPng(640,480),data=Buffer.from(png).toString("base64");
    const sha256=createHash("sha256").update(png).digest("hex");
    let deadline=0;
    const port=createFirefoxPreviewCapturePort({
      id:"perch-mcp@neb963.local",getURL:()=>"moz-extension://test/",
      onMessage:{addListener:()=>{}},sendMessage:async raw=>{
        const req=raw as {requestId:string;scope:{deadlineMs:number}};
        deadline=req.scope.deadlineMs;
        return {ok:true,requestId:req.requestId,content:[{type:"image",mimeType:"image/png",data}],
          sha256,byteLength:png.length,width:640,height:480,capturedAt:Date.now()};
      },
    },async()=>({width:640,height:480}));
    const input={envelope:v.envelope,identity:v.identity,frame:v.frame,document:v.doc,
      sourceRevision:"r",previewRevision:"r",previewEpoch:2,maxDimension:1024 as const,
      signal:new AbortController().signal};
    const result=await port.capture({...input,verifyCurrent:async()=>{clock=deadline-1;}});
    assert.equal(result.content[0].data,data);
    // Start another operation with fresh authority; expire during the final proof.
    v.envelope.deadlineMs=clock+20_000;
    await assert.rejects(()=>port.capture({...input,verifyCurrent:async()=>{clock=deadline;}}),{code:"TIMEOUT"});
    v.envelope.deadlineMs=clock+20_000;
    await assert.rejects(()=>port.capture({...input,verifyCurrent:async()=>{
      clock-=30_000;
      elapsed+=20_000;
    }}),{code:'TIMEOUT'});
  }finally{v.dom.window.close();}
});
