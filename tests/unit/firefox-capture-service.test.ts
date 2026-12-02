import { test } from "node:test";
import assert from "node:assert/strict";
import { FirefoxCaptureService, parseCaptureRequest, type CaptureScope,
  type CaptureRequest } from "../../apps/extension/src/capture-service.js";
import type { ExtensionSender } from "../../apps/extension/src/state-broker.js";
import type { PreviewPixelRegion } from "../../apps/extension/src/capture-geometry.js";

const PNG="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR4nGNgAAIAAAUAAXpeqz8AAAAASUVORK5CYII=";
const sender:ExtensionSender={
  id:"perch-mcp@neb963.local",frameId:0,
  documentId:"abfca836-bc46-4141-8888-123456789abc",
  documentLifecycle:"active",origin:"https://perchance.org",
  url:"https://perchance.org/capture-probe",
  tab:{id:7,url:"https://perchance.org/capture-probe"},
};
const region:PreviewPixelRegion={x:1,y:2,width:1,height:1,
  viewportWidth:1024,viewportHeight:768,scrollX:0,scrollY:0,dpr:1,displayScale:1,logicalWidth:1,logicalHeight:1};
function request():CaptureRequest{
  const scope:CaptureScope={
    target:"w2.ws1.1.1",workspaceId:"ws1",connectorId:"connector",
    grantId:"grant",assignmentGeneration:1,bindingGeneration:1,
    bindingRevision:2,permissionRevision:3,policyRevision:4,epoch:5,
    tabInstanceId:"tabid",operationId:"operation",generatorId:"test",
    draftId:"draft",sourceRevision:"rev5",previewRevision:"rev5",
    previewEpoch:9,deadlineMs:Date.now()+20000,
  };
  return {type:"PERCH_PREVIEW_CAPTURE_V1",
    requestId:"cafebabe-1111-4111-8111-123456789abc",
    scope,region};
}
const decode=async()=>({width:1,height:1});
function proof(req:CaptureRequest){
  return {scope:req.scope,region:req.region,tabId:7,
    documentId:sender.documentId!,permitted:true as const};
}
test("capture bound service requests Firefox pixels from exactly one rectangle",async()=>{
  const calls:unknown[]=[];
  const service=new FirefoxCaptureService(sender.id!,{
    captureTab:async (tabId,options)=>{calls.push({tabId,options});return PNG;},
  },{revalidate:async(req)=>proof(req)},decode);
  const result=await service.captureCurrentPreview(request(),sender);
  assert.deepEqual(calls,[{tabId:7,options:{
    format:"png",scale:1,rect:{x:1,y:2,width:1,height:1},
  }}]);
  assert.equal(result.content.length,1);
  assert.equal(result.content[0].type,"image");
  assert.equal(result.content[0].mimeType,"image/png");
  assert.match(result.sha256,/^[a-f0-9]{64}$/);
  assert.equal(result.byteLength,68);
});
test('REM-R08 the privileged capture retains one flight and rejects expiry during final authorization',async t=>{
  let monotonic=0,captures=0,delayClaim=false;
  t.mock.method(performance,'now',()=>monotonic);
  const phases:string[]=[];
  const service=new FirefoxCaptureService(sender.id!,{
    captureTab:async()=>{captures++;return PNG;},
  },{revalidate:async(req,_sender,phase)=>{
    phases.push(phase);
    if(delayClaim){await Promise.resolve();monotonic+=5000;}
    return {...proof(req),expiresAt:req.scope.deadlineMs};
  }},decode);
  const sample=request();
  sample.captureSequence=0;
  sample.scope.deadlineMs=Date.now()+5000;
  await service.captureCurrentPreview(sample,sender);
  assert.deepEqual(phases,['claim','verify']);
  assert.equal(captures,1);
  delayClaim=true;
  await assert.rejects(service.captureCurrentPreview(sample,sender),{code:'TIMEOUT'});
  assert.deepEqual(phases,['claim','verify','claim']);
  assert.equal(captures,1);
  assert.throws(()=>parseCaptureRequest({...sample,captureSequence:128}),{code:'INVALID_INPUT'});
});
test("capture denies forged sender before browser capture",async()=>{
  let calls=0;
  const service=new FirefoxCaptureService(sender.id!,{
    captureTab:async()=>{calls++;return PNG;},
  },{revalidate:async(req)=>proof(req)},decode);
  await assert.rejects(()=>service.captureCurrentPreview(request(),
    {...sender,frameId:1}),/bound top-level/);
  assert.equal(calls,0);
});
test("capture discards result when Grant or preview revision changes post-image",async()=>{
  for(const mutation of ["revoke","epoch","rect"]){
    let calls=0;
    const service=new FirefoxCaptureService(sender.id!,{
      captureTab:async()=>PNG,
    },{revalidate:async req=>{
      calls++;
      if(calls===1)return proof(req);
      if(mutation==="revoke")return null;
      if(mutation==="epoch")return {...proof(req),scope:{...req.scope,epoch:6}};
      return {...proof(req),region:{...req.region,x:4}};
    }},decode);
    await assert.rejects(()=>service.captureCurrentPreview(request(),sender),
      /does not match/);
    assert.equal(calls,2);
  }
});
test("capture accepts exact empty native Draft ID without replacing identity",()=>{
 const r=request();r.scope.draftId="";assert.equal(parseCaptureRequest(r).scope.draftId,"");
 assert.throws(()=>parseCaptureRequest({...r,scope:{...r.scope,sourceRevision:"other"}}),/invalid/);
});
test("capture rejects wrong scope and expired request before any browser effect",()=>{
  const bad={...request(),scope:{...request().scope,workspaceId:"other"}};
  assert.throws(()=>parseCaptureRequest(bad),/invalid/);
  assert.throws(()=>parseCaptureRequest({...request(),scope:{
    ...request().scope,deadlineMs:Date.now()-10,
  }}),/deadline/);
  assert.throws(()=>parseCaptureRequest({...request(),region:{...region,x:-1}}),/invalid/);
});
test("a hung Firefox capture retains tab fence across timeout",async()=>{
  let resolveCapture:(value:string)=>void=()=>{};
  let captureCalls=0;
  const service=new FirefoxCaptureService(sender.id!,{
    captureTab:async()=>{
      captureCalls++;
      return new Promise<string>(resolve=>{resolveCapture=resolve;});
    },
  },{revalidate:async req=>proof(req)},decode);
  const short=request();short.scope.deadlineMs=Date.now()+30;
  await assert.rejects(()=>service.captureCurrentPreview(short,sender),/deadline/);
  await assert.rejects(()=>service.captureCurrentPreview(request(),sender),
    /already active/);
  assert.equal(captureCalls,1);
  resolveCapture(PNG);
  await Promise.resolve();
});

test("capture API failure releases the tab fence for a new authorized request",async()=>{
  for(const mode of ["throw","reject"]){
    let calls=0;
    const service=new FirefoxCaptureService(sender.id!,{
      captureTab:()=>{
        if(++calls===1){
          if(mode==="throw")throw new Error("synchronous Firefox API failure");
          return Promise.reject(new Error("asynchronous Firefox API failure"));
        }
        return Promise.resolve(PNG);
      },
    },{revalidate:async req=>proof(req)},decode);
    await assert.rejects(()=>service.captureCurrentPreview(request(),sender),{code:"CAPTURE_FAILED"});
    assert.equal((await service.captureCurrentPreview(request(),sender)).content[0].data,PNG.split(",")[1]);
    assert.equal(calls,2);
  }
});
