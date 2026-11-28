import { test } from "node:test";
import assert from "node:assert/strict";
import { encodedEntryBytes, nextUsage } from "../../apps/extension/src/indexeddb-store.js";

test("extension storage quota accounts replacements and delete exactly",()=>{
  const a=encodedEntryBytes("perch:a",{x:"a"});
  const b=encodedEntryBytes("perch:a",{x:"bbb"});
  let state=nextUsage({bytes:0,count:0},null,a);
  assert.deepEqual(state,{bytes:a,count:1});
  state=nextUsage(state,a,b);
  assert.deepEqual(state,{bytes:b,count:1});
  state=nextUsage(state,b,null);
  assert.deepEqual(state,{bytes:0,count:0});
});

test("extension quota rejects oversized data, nonfinite or corrupt ledger",()=>{
  assert.throws(()=>encodedEntryBytes("",0),/Only bounded/);
  assert.throws(()=>encodedEntryBytes("perch:big","a".repeat(16*1024*1024)),/16 MiB/);
  assert.throws(()=>encodedEntryBytes("perch:bad",undefined),/Undefined/);
  assert.throws(()=>nextUsage({bytes:1,count:0},2,0),/underflow/);
  assert.throws(()=>nextUsage({bytes:0,count:4096},null,1),/limit reached/);
  assert.throws(()=>nextUsage({bytes:48*1024*1024,count:1},null,1),/limit reached/);
  assert.throws(()=>nextUsage({bytes:Number.NaN,count:1},null,1),/malformed/);
});

test("extension ledger charges UTF-8 payload and path bytes",()=>{
  assert.equal(encodedEntryBytes("perch:test","é"),
    new TextEncoder().encode("perch:test").length+
    new TextEncoder().encode('"é"').length);
});
