import assert from 'node:assert/strict';
import test from 'node:test';
import {DeliveryWaiters} from '../../apps/gateway/src/delivery-wait.js';

test('delivery wait subscribes before recheck, releases all listeners on terminal',async()=>{
  const w=new DeliveryWaiters(),signal=new AbortController().signal;
  const p=w.wait('a',10000,signal,()=>{assert.equal(w.size,1);w.notify('a');return false;});
  await p;assert.equal(w.size,0);
});
test('delivery waits are bounded, independent, and clean up on abort/timeout',async()=>{
  const w=new DeliveryWaiters(2,1),a=new AbortController(),b=new AbortController();
  const p=w.wait('a',10000,a.signal,()=>false);
  const q=w.wait('b',10000,b.signal,()=>false);
  assert.equal(w.size,2);
  await w.wait('a',10000,a.signal,()=>{throw Error('unbounded waiter');});
  await w.wait('c',10000,a.signal,()=>{throw Error('unbounded waiter');});
  w.notify('a');assert.equal(w.size,1);await p;assert.equal(w.size,1);
  b.abort();assert.equal(w.size,0);
  // Reuse the released slot before the aborted request resumes.
  const replacement=w.wait('b',10000,new AbortController().signal,()=>false);
  await q;assert.equal(w.size,1);
  w.notify('b');await replacement;assert.equal(w.size,0);
  await w.wait('c',5,a.signal,()=>false);assert.equal(w.size,0);
  await w.wait('d',10000,b.signal,()=>{throw Error('already aborted');});
  assert.equal(w.size,0);
});
test('delivery wait recheck failure releases resources',async()=>{
  const w=new DeliveryWaiters();
  await assert.rejects(w.wait('a',10000,new AbortController().signal,()=>{throw Error('read failed');}),/read failed/);
  assert.equal(w.size,0);
});

test('delivery wait immediately releases a terminal recheck and never subscribes for zero',async()=>{
  const w=new DeliveryWaiters(),signal=new AbortController().signal;
  await w.wait('terminal',10000,signal,()=>{assert.equal(w.size,1);return true;});
  assert.equal(w.size,0);
  await w.wait('zero',0,signal,()=>{throw Error('zero delivery must not subscribe');});
  assert.equal(w.size,0);
});
