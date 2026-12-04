import { test } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import { BrowserError } from "../../apps/extension/src/native-types.js";
import { DevelopmentPreview } from "../../apps/extension/src/development-preview.js";
import type { DevelopmentContext } from "../../apps/extension/src/development-v2.js";
import type { FilesystemCallScope } from "../../apps/extension/src/filesystem-v2.js";
import { retainSegmentPermit } from '../../apps/extension/src/segment-invocation.js';

/** The real DevelopmentPreview.run capture branch is used. The native
 * adapter, Firefox pixel port and Registry permits remain synthetic; these
 * tests do not qualify live Firefox compositor pixels or real Grants.
 */
function harness(revalidate:()=>Promise<void> = async()=>{},beforePixels:()=>void = ()=>{}) {
  const dom=new JSDOM("<!doctype html><html><body><iframe id='outputIframeEl'></iframe></body></html>",{
    url:"https://perchance.org/test-generator#edit",pretendToBeVisual:true,
  });
  let revision="r1",epoch=7,permitCount=0,captureCount=0,assertCount=0,postPixelChecks=0,finishedPixels=false;
  const freshness=async()=>({
    sourceRevision:revision,previewRevision:"r1",
    pendingSrcChanges:false,pageFreshnessUnknown:false,
  });
  const preview=Object.assign(Object.create(DevelopmentPreview.prototype),{
    document:dom.window.document,
    preview:{freshness,currentEpoch:()=>epoch},
    capturePort:{capture:async (input:{verifyCurrent:()=>Promise<void>})=>{
      captureCount++;
      await input.verifyCurrent();
      beforePixels();
      finishedPixels=true;
      return {content:[{type:"image",mimeType:"image/png",data:"AA=="}],
        sha256:"f".repeat(64),byteLength:1,width:100,height:100,capturedAt:Date.now(),
        region:{x:0,y:0,width:100,height:100,logicalWidth:100,logicalHeight:100,dpr:1,displayScale:1}};
    }},
    epoch:7,sequence:0,dropped:0,retainedBytes:0,diagnostics:[],
    previousDiagnostics:new Map(),
  }) as DevelopmentPreview;
  const envelope={
    target:"w2.ws1.1.1",workspaceId:"ws1",connectorId:"connector",
    grantId:"grant",epoch:1,bindingRevision:1,policyRevision:1,
    permissionRevision:1,operationId:"operation",deadlineMs:Date.now()+20_000,
    permissions:["PREVIEW_CONTROL","CAPTURE_PREVIEW"],
  } as unknown as DevelopmentContext["envelope"];
  const context={
    envelope,
    signal:new AbortController().signal,
    assertCurrent:async()=>{
      assertCount++;
      if(finishedPixels&&++postPixelChecks===2)await revalidate();
    },
    permit:async(kind:string,_digest:string)=>{
      assert.equal(kind,"capture");
      permitCount++;
      const now=Date.now();
      return retainSegmentPermit({issuedAt:now,expiresAt:now+5_000},()=>undefined,()=>false);
    },
    vfs:{adapter:{
      snapshot:async()=>({revision}),
      identity:async()=>({generatorId:"generator",draftId:"draft"}),
    }},
  } as unknown as DevelopmentContext;
  return {
    run:()=>preview.run("capture_page_image",{},context,{} as FilesystemCallScope),
    mutateSource:()=>{revision="r2";},
    changePreview:()=>{epoch++;},
    count:()=>({permitCount,captureCount,assertCount}),
    close:()=>dom.window.close(),
  };
}

test("REM-R08 capture revalidates the original permit without reacquiring after Firefox pixels",async()=>{
  const testCase=harness();
  try{
    const result=await testCase.run() as Record<string,unknown>;
    assert.equal(testCase.count().permitCount,1);
    assert.equal(testCase.count().captureCount,1);
    assert.equal(result.sourceRevision,"r1");
    assert.equal(result.previewRevision,"r1");
    assert.equal(Array.isArray(result.content),true);
    assert.equal(result.target,"w2.ws1.1.1");
    assert.deepEqual(result.logicalViewport,{width:100,height:100});
    assert.equal(result.previewFreshness,"FRESH");
  }finally{testCase.close();}
});

test("Grant revoked after capture denies image publication instead of returning pixels",async()=>{
  const testCase=harness(async()=>{
    throw new BrowserError("REVOKED","Original Grant revoked during capture.");
  });
  try {
    await assert.rejects(()=>testCase.run(),
      (error:unknown)=>error instanceof BrowserError&&error.code==="REVOKED");
    assert.equal(testCase.count().captureCount,1);
    assert.equal(testCase.count().permitCount,1);
  }finally{testCase.close();}
});

test("source changes during post-pixel verification discard captured pixels",async()=>{
  let mutateSource=()=>{};
  const testCase=harness(async()=>{
    mutateSource();
  });
  mutateSource=testCase.mutateSource;
  try {
    await assert.rejects(()=>testCase.run(),
      (error:unknown)=>error instanceof BrowserError&&error.code==="STALE_REVISION");
    assert.equal(testCase.count().captureCount,1);
    assert.equal(testCase.count().permitCount,1);
  }finally{testCase.close();}
});

test('REM-R08 post-capture readback cannot extend the original five-second window',async t=>{
  let elapsed=0,wall=Date.now();
  t.mock.method(performance,'now',()=>elapsed);
  t.mock.method(Date,'now',()=>wall);
  for(const ms of [4_999,5_000,5_001]){
    const testCase=harness(async()=>{elapsed+=ms;},()=>{wall-=10_000;});
    try{
      if(ms<5_000)assert.ok(await testCase.run());
      else await assert.rejects(testCase.run(),{code:'TIMEOUT'});
      assert.equal(testCase.count().captureCount,1);
      assert.equal(testCase.count().permitCount,1);
    }finally{testCase.close();}
  }
});
