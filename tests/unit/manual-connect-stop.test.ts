import test from "node:test";
import assert from "node:assert/strict";
import {MemoryStore} from "../../apps/extension/src/storage.js";
import {clearManualStopMarker} from "../../apps/extension/src/autoconnect.js";

test("manual connection does not delete nonexistent stop metadata",async()=>{
  const store=new MemoryStore();let deletes=0;
  const remove=store.delete.bind(store);
  store.delete=async key=>{deletes++;await remove(key);};
  const read=async()=>await store.get('stop')===true;
  const clear=()=>store.delete('stop');
  await clearManualStopMarker(read,clear,()=>true);
  assert.equal(deletes,0);
  await store.set("stop",true);
  await clearManualStopMarker(read,clear,()=>true);
  assert.equal(deletes,1);assert.equal(await store.get("stop"),undefined);
});
test("manual connection fences superseded reads and refuses unknown marker effects",async()=>{
  const store=new MemoryStore();await store.set("stop",true);
  let active=true;const get=store.get.bind(store);
  store.get=async<T>(key:string)=>{const value=await get<T>(key);active=false;return value;};
  const read=async()=>await store.get('stop')===true;
  const clear=()=>store.delete('stop');
  await assert.rejects(clearManualStopMarker(read,clear,()=>active),/superseded/);
  assert.equal(await get("stop"),true);
  store.get=get;store.delete=async()=>{};
  await assert.rejects(clearManualStopMarker(read,clear,()=>true),/not cleared/);
});
