import test from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import vm from "node:vm";
import { JSDOM } from "jsdom";
test("single bundled extension controller starts offline without blocking or changing the native editor", async () => {
  const bundled = await build({
    entryPoints: ["tests/fixtures/extension-controller-entry.ts"],
    bundle: true,
    write: false,
    platform: "browser",
    format: "iife",
    target: "firefox128",
    define: {
      __COMPUTE_WORKER_SOURCE__: JSON.stringify(
        "/* no compute invoked in this startup test */",
      ),
    },
  });
  const dom = new JSDOM(
    '<!doctype html><body><textarea id="native-editor">Operator draft</textarea></body>',
    { url: "https://perchance.org/fixture#edit" },
  );
  const original = dom.window.document.querySelector("textarea")!.value;
  const values = new Map<string, unknown>();
  let capturedShadow: ShadowRoot | undefined, menu: (() => void) | undefined;
  const nativeAttach = dom.window.Element.prototype.attachShadow;
  dom.window.Element.prototype.attachShadow = function (init: ShadowRootInit) {
    const shadow = nativeAttach.call(this, init);
    capturedShadow = shadow;
    return shadow;
  };
  const context = vm.createContext({
    window: dom.window,
    document: dom.window.document,
    location: dom.window.location,
    __fixturePlatform: {
      store: {
        get: async (key:string)=>values.get(key),
        set: async (key:string,value:unknown)=>{values.set(key,value);},
        delete: async (key:string)=>{values.delete(key);},
        list: async ()=>[...values.keys()],
      },
      page:{},
      cloneInto:(value:unknown)=>value,
      environment:{injectInto:"content",name:"Firefox WebExtension fixture",version:"synthetic"},
      copy:async()=>{},
      registerMenu:(_label:string,callback:()=>void)=>{menu=callback;},
      localPairingStatus:async()=>true,
      openPairingSetup:async()=>{},
      storageLease:{bindLease:async()=>{},unbindLease:async()=>{}},
      capture:{capture:async()=>{throw Error("Unexpected capture");}},
      createComputeWorker:()=>{throw Error("Unexpected compute");},
    },
    crypto,
    fetch: async () => {
      throw new Error("offline");
    },
    TextEncoder,
    TextDecoder,
    Blob,
    URL,
    AbortSignal,
    AbortController,
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    structuredClone,
    atob,
    btoa,
  });
  vm.runInContext(bundled.outputFiles[0]!.text, context);
  dom.window.document.dispatchEvent(new dom.window.Event("DOMContentLoaded"));
  for (
    let i = 0;
    i < 20 && !dom.window.document.querySelector("[data-perch-mcp-operator]");
    i++
  )
    await new Promise((r) => setTimeout(r, 5));
  const host = dom.window.document.querySelector("[data-perch-mcp-operator]")!;
  assert.ok(host, "offline manager is mounted");
  assert.equal(dom.window.document.querySelector("textarea")!.value, original);
  assert.equal(
    host.shadowRoot,
    null,
    "production UI is closed to page selectors",
  );
  const shadow = capturedShadow!;
  assert.ok(shadow.querySelector("button"));
  assert.equal(shadow.querySelector("dialog")!.hasAttribute("open"), false);
  // The launcher can open the local read-only UI; no privileged action is authorized by opening it.
  assert.equal(values.has("perch:pairing"),false);
  assert.ok(menu);
  menu();
  await new Promise((r) => setTimeout(r, 10));
  assert.ok(shadow.querySelector("dialog")!.hasAttribute("open"));
  assert.equal(shadow.querySelector('input[type="password"]'), null);
  assert.ok(shadow.textContent!.includes("Pair new gateway"));
  dom.window.close();
});
