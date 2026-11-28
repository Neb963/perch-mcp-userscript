import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { JSDOM } from "jsdom";
import { createFirefoxPreviewCapturePort } from "../../apps/extension/src/capture-client.js";
import type { BrowserEnvelopeV2 } from "../../packages/contracts/src/operations-v2.js";
import type { NativeIdentity } from "../../apps/userscript/src/native-types.js";

function fixture(){
  const dom=new JSDOM("<!doctype html><html><body><iframe id='outputIframeEl' style='background-color:white;transform:none'></iframe></body></html>",{
    pretendToBeVisual:true,url:"https://perchance.org/sample-generator",
  });
  const doc=dom.window.document,frame=doc.querySelector("iframe")!;
  for(let parent=frame.parentElement;parent;parent=parent.parentElement)
    parent.setAttribute("style","transform:none");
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
  const raw=Uint8Array.from([3,4,5]);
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
      viewportWidth:1024,viewportHeight:768});
    return {ok:true,requestId:request.requestId,
      content:[{type:"image",mimeType:"image/png",data}],
      sha256,byteLength:raw.length,width:640,height:480};
  }});
  const result=await port.capture({
    envelope:v.envelope,identity:v.identity,frame:v.frame,document:v.doc,
    sourceRevision:"r",previewRevision:"r",previewEpoch:2,
    maxDimension:1024,signal:new AbortController().signal,
    verifyCurrent:async()=>{},
  });
  assert.equal(calls,1);
  assert.equal(result.content[0].data,data);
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
      sha256:"0".repeat(64),byteLength:1,width:640,height:480};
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
