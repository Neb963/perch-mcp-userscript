import assert from 'node:assert/strict';
import {test} from 'node:test';
import {retainSegmentPermit} from '../../apps/extension/src/segment-invocation.js';
import {BrowserError} from '../../apps/extension/src/native-types.js';
import {OperationTrace,redactOperationTrace} from '../../packages/contracts/src/operation-diagnostics.js';

test('REM-R08 original segment authority expires at five seconds across wall-clock rollback',t=>{
  let wall=1795000000000,monotonic=100;
  t.mock.method(Date,'now',()=>wall);
  t.mock.method(performance,'now',()=>monotonic);
  const original={issuedAt:wall,expiresAt:wall+5000};
  const permitted=retainSegmentPermit(original,()=>{},()=>false);
  const atDeadline=retainSegmentPermit(original,()=>{},()=>false);
  const afterDeadline=retainSegmentPermit(original,()=>{},()=>false);
  original.expiresAt+=9999;
  wall-=10000;
  monotonic+=4999;
  permitted.consume();
  assert.throws(()=>permitted.consume(),{code:'CONFLICT'});
  monotonic++;
  assert.throws(()=>atDeadline.consume(),{code:'TIMEOUT'});
  monotonic++;
  assert.throws(()=>afterDeadline.consume(),{code:'TIMEOUT'});
});

test('REM-R08 the final synchronous invocation rechecks cancellation and the acquisition budget',()=>{
  let revoked=false,requestExpired=false;
  const now=Date.now();
  const original=retainSegmentPermit({issuedAt:now,expiresAt:now+5000},()=>{
    if(revoked)throw new BrowserError('CANCELLED','Fixture cancelled before invocation.');
  },()=>requestExpired);
  original.assertCurrent();
  revoked=true;
  assert.throws(()=>original.consume(),{code:'CANCELLED'});
  revoked=false;
  requestExpired=true;
  assert.throws(()=>original.consume(),{code:'TIMEOUT'});
});

test('REM-R66 segment consumption emits one redacted invocation without changing permit authority',()=>{
  const trace=new OperationTrace();
  const operationId='11111111-1111-4111-8111-111111111111';
  const now=Date.now();
  let expired=false;
  const original=retainSegmentPermit({issuedAt:now,expiresAt:now+5000},()=>{},()=>expired,{
    onConsume(){
      trace.record({stage:'SEGMENT_INVOKED',operationId,segmentSequence:3});
      throw new Error('A diagnostic observer failed after receiving the event.');
    },
  });
  assert.equal(Object.hasOwn(original,'onConsume'),false);
  trace.record({stage:'SEGMENT_ISSUED',operationId,segmentSequence:3});
  expired=true;
  assert.throws(()=>original.consume(),{code:'TIMEOUT'});
  assert.equal(trace.snapshot().events.length,1);
  expired=false;
  assert.doesNotThrow(()=>original.consume());
  assert.throws(()=>original.consume(),{code:'CONFLICT'});
  const snapshot=trace.snapshot();
  const projected=redactOperationTrace({...snapshot,events:snapshot.events.map(row=>({
    ...row,source:'private-synthetic-source',segmentDigest:'private-content-address',token:'private-synthetic-token',
  }))});
  assert.deepEqual(projected.events.map(({stage,segmentSequence,receiptId})=>[stage,segmentSequence,receiptId]),[
    ['SEGMENT_ISSUED',3,null],['SEGMENT_INVOKED',3,null],
  ]);
  assert.ok(projected.events.every(event=>event.operationId===operationId));
  assert.doesNotMatch(JSON.stringify(projected),/private-/);
});
