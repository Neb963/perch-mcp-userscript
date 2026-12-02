import assert from 'node:assert/strict';
import {test} from 'node:test';
import {retainSegmentPermit} from '../../apps/extension/src/segment-invocation.js';
import {BrowserError} from '../../apps/extension/src/native-types.js';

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
