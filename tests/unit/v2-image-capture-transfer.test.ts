import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { uploadCaptureImageResult } from "../../apps/extension/src/image-transfer.js";

const operation={
  operationId:"d43f4e78-73f1-43b7-8b09-a3a5949cc06c",
  workspaceId:"workspace",epoch:2,bindingRevision:3,tabInstanceId:"tab",
};

test("v2 capture uploads one 192KiB-chunked image and retains compact MCP reference",async()=>{
  const pixels=Buffer.alloc(712_000,0x3f);
  const sha256=createHash("sha256").update(pixels).digest("hex");
  const original={content:[{type:"image",mimeType:"image/png",
    data:pixels.toString("base64")}],width:640,height:480,sourceRevision:"rev",previewRevision:"rev"};
  let nextOffset=0,calls=0,chunkCalls=0;
  const published:Uint8Array[]=[];
  const uploaded=await uploadCaptureImageResult(original,{
    operation,send:async body=>{
      calls++;
      assert.equal(body.operationId,operation.operationId);
      assert.equal(body.workspaceId,operation.workspaceId);
      assert.equal(body.epoch,operation.epoch);
      assert.equal(body.bindingRevision,operation.bindingRevision);
      assert.equal(body.tabInstanceId,operation.tabInstanceId);
      assert.equal(body.index,0);
      if(body.action==="start"){
        assert.equal(body.byteLength,pixels.length);
        assert.equal(body.sha256,sha256);
        assert.equal(body.mimeType,"image/png");assert.equal(body.width,640);assert.equal(body.height,480);
        return {operationId:operation.operationId,index:0,nextOffset,committed:false};
      }
      if(body.action==="chunk"){
        chunkCalls++;
        assert.equal(body.offset,nextOffset);
        const bytes=Buffer.from(String(body.data),"base64");
        assert.ok(bytes.length<=192*1024);
        published.push(bytes);
        nextOffset+=bytes.length;
        return {operationId:operation.operationId,index:0,nextOffset,committed:false};
      }
      if(body.action==="commit"){
        assert.equal(nextOffset,pixels.length);
        return {operationId:operation.operationId,index:0,nextOffset,committed:true};
      }
      assert.fail("Unexpected image transfer action");
    },
  }) as {content:Array<{type:string;mimeType:string;imageTransfer:{
    operationId:string;index:number;byteLength:number;sha256:string
  }}>;sourceRevision:string;previewRevision:string};
  assert.equal(chunkCalls,4);
  assert.equal(calls,6);
  assert.deepEqual(Buffer.concat(published.map(b=>Buffer.from(b))),pixels);
  assert.deepEqual(uploaded.content,[{type:"image",mimeType:"image/png",
    imageTransfer:{operationId:operation.operationId,index:0,
      byteLength:pixels.length,sha256}}]);
  assert.equal(uploaded.sourceRevision,"rev");
  assert.ok(JSON.stringify(uploaded).length<1024);
});

test("v2 screenshot fails closed on empty, multi-block or unsupported MIME success",async()=>{
  let sent=0;
  const send=async()=>{sent++;return {};};
  const args={operation,send};
  for(const invalid of [null,{}, {content:[]},
    {content:[{type:"image",mimeType:"image/png",data:"eA=="},{type:"image",mimeType:"image/png",data:"eA=="}]},
    {content:[{type:"image",mimeType:"image/gif",data:"eA=="}]},
    {content:[{type:"text",text:"image unavailable"}]},
  ])await assert.rejects(()=>uploadCaptureImageResult(invalid,args),/exactly one supported capture image/);
  assert.equal(sent,0);
});

test("v2 screenshot never replays image upload after ambiguous chunk acknowledgement",async()=>{
  let sends=0;
  const bytes=Buffer.alloc(100);
  await assert.rejects(()=>uploadCaptureImageResult({
    content:[{type:"image",mimeType:"image/png",data:bytes.toString("base64")}],width:1,height:1,
  },{
    operation,send:async body=>{
      sends++;
      if(body.action==="start")
        return {operationId:operation.operationId,index:0,nextOffset:0,committed:false};
      throw new Error("ACK_LOST");
    },
  }),/ACK_LOST/);
  assert.equal(sends,2);
});
