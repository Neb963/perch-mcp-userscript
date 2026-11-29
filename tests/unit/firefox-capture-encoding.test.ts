import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {encodeVerifiedCapture} from '../../apps/extension/src/capture-encoding.js';
import {captureFixtures} from '../fixtures/capture-images.js';
import type {VerifiedPng} from '../../apps/extension/src/capture-png.js';

const png:VerifiedPng={width:2,height:3,length:1,sha256:'a'.repeat(64),
  content:[{type:'image',mimeType:'image/png',data:'AA=='}]};
const decode=async()=>({width:2,height:3});
const jpeg=Uint8Array.from(Buffer.from(captureFixtures['image/jpeg'],'base64'));
const webp=Uint8Array.from(Buffer.from(captureFixtures['image/webp'],'base64'));
test('capture encoding preserves PNG and verifies requested native codec output',async()=>{
  assert.deepEqual((await encodeVerifiedCapture(png)).content,png.content);
  for(const [format,bytes] of [['jpeg',jpeg],['webp',webp]] as const){
    const result=await encodeVerifiedCapture(png,format,undefined,async(input,w,h,mime,quality)=>{
      assert.deepEqual(input,Uint8Array.of(0));
      assert.equal(w,2);assert.equal(h,3);assert.equal(mime,'image/'+format);assert.equal(quality,0.8);
      return new Blob([bytes],{type:mime});
    },decode);
    assert.equal(result.content[0].mimeType,'image/'+format);
    assert.equal(result.sha256,createHash('sha256').update(bytes).digest('hex'));
    assert.equal(result.byteLength,bytes.length);
  }
});
test('capture conversion fails closed on quality, MIME substitution, corruption and dimensions',async()=>{
  await assert.rejects(encodeVerifiedCapture(png,'png',0.8),{code:'INVALID_INPUT'});
  await assert.rejects(encodeVerifiedCapture(png,'jpeg',0.01),{code:'INVALID_INPUT'});
  await assert.rejects(encodeVerifiedCapture(png,'webp',0.5,async()=>new Blob([jpeg],{type:'image/jpeg'}),decode),{code:'UNSUPPORTED_INTERFACE'});
  await assert.rejects(encodeVerifiedCapture(png,'jpeg',0.5,async()=>new Blob([webp],{type:'image/jpeg'}),decode),{code:'INVALID_IMAGE'});
  await assert.rejects(encodeVerifiedCapture(png,'jpeg',0.5,async()=>new Blob([jpeg],{type:'image/jpeg'}),async()=>({width:3,height:3})),{code:'INVALID_IMAGE'});
});
