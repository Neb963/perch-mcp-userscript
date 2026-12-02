import {test} from 'node:test';
import assert from 'node:assert/strict';
import {inspectCaptureImage} from '../../packages/contracts/src/capture-image.js';
import {captureFixtures} from '../fixtures/capture-images.js';
test('bounded capture structure independently identifies native codec dimensions and rejects corrupt encodings',()=>{
  for(const [mime,data] of Object.entries(captureFixtures)){
    const bytes=Uint8Array.from(Buffer.from(data,'base64'));
    assert.deepEqual(inspectCaptureImage(bytes,mime),{width:2,height:3},mime);
    for(const invalid of [bytes.subarray(0,bytes.length-1),Uint8Array.from([...bytes,0]),new Uint8Array(12)]){
      assert.throws(()=>inspectCaptureImage(invalid,mime),{code:'INVALID_IMAGE'},mime);
    }
    for(const other of Object.keys(captureFixtures).filter(x=>x!==mime))
      assert.throws(()=>inspectCaptureImage(bytes,other),{code:'INVALID_IMAGE'});
  }
});
