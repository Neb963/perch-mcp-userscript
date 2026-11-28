import { test } from "node:test";
import assert from "node:assert/strict";
import { FirefoxKeyValueStore, type FirefoxStorageArea } from "../../apps/extension/src/browser-store.js";

test("extension store enumerates metadata without fetching unrelated payloads", async () => {
  const data = new Map<string, unknown>();
  let fullReads = 0;
  const api: FirefoxStorageArea = {
    get: async key => { fullReads++; return data.has(key) ? { [key]: data.get(key) } : {}; },
    set: async values => { for (const [k,v] of Object.entries(values)) data.set(k,structuredClone(v)); },
    remove: async key => { data.delete(key); },
    getKeys: async () => [...data.keys()],
  };
  const store = new FirefoxKeyValueStore(api);
  await store.set("perch:test", { safe: true });
  assert.deepEqual(await store.get("perch:test"), { safe: true });
  const before = fullReads;
  assert.deepEqual(await store.list(), ["perch:test"]);
  assert.equal(fullReads, before);
  await store.delete("perch:test");
  assert.equal(await store.get("perch:test"), undefined);
});

test("extension store fails closed without safe key enumeration", async () => {
  const store = new FirefoxKeyValueStore({
    get: async () => ({}), set: async () => {}, remove: async () => {},
  });
  await assert.rejects(() => store.list(), (error:unknown) =>
    !!error && typeof error === "object" && "code" in error &&
    error.code === "STORAGE_UNSUPPORTED");
  await assert.rejects(() => store.set("", 1), /Invalid extension storage key/);
  await assert.rejects(() => store.get("x\0y"), /Invalid extension storage key/);
});

test("extension store propagates ambiguous publication failures", async () => {
  let committed: unknown;
  const api: FirefoxStorageArea = {
    get: async () => ({ k: committed }),
    set: async entries => { committed = entries.k; throw new Error("ACK_LOST"); },
    remove: async () => {}, getKeys: async () => ["k"],
  };
  const store = new FirefoxKeyValueStore(api);
  await assert.rejects(() => store.set("k", "new"), /ACK_LOST/);
  assert.equal(await store.get("k"), "new");
  // The journal/manifest layer, not this primitive, must resolve the effect.
});
