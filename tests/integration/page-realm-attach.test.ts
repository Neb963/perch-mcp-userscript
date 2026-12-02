import test from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import vm from "node:vm";
import { JSDOM } from "jsdom";

test("bundled Firefox wrapper and native adapter probe exact page identity without privileged storage", async () => {
  const bundled = await build({
    stdin:{contents:`import {NativeAdapter} from "./apps/extension/src/adapter.js";
import {resolveNativePageRealm} from "./apps/extension/src/page-context.js";
globalThis.probePromise = new NativeAdapter(resolveNativePageRealm(globalThis.isolatedWindow)).probe();`,
      resolveDir:process.cwd(),loader:"ts"},
    bundle: true,
    write: false,
    platform: "browser",
    format: "iife",
    target: "firefox128",
    define: { __COMPUTE_WORKER_SOURCE__: JSON.stringify("/* no compute invoked */") },
  });
  const dom = new JSDOM("<!doctype html><body></body>", {
    url: "https://perchance.org/aleph-alpha#edit",
  });
  const page = {
    app: { data: { generator: { id: 142, name: "aleph-alpha" } } },
    srcState: {
      getDraftId: () => "",
      ready: async () => {},
      list: () => ({}),
      readFile: () => new Uint8Array(0),
    },
    modelTextEditor: { getValue: () => "output = 'hello'", state: { readOnly: false } },
    outputTemplateEditor: { getValue: () => "<div>hello</div>", state: { readOnly: false } },
    currentInterfaceMode: "edit",
    __editorReady: true,
    __draftChoiceSettled: true,
    aiAgentActivityState: () => ({ active: false, unknown: false, reason: "" }),
    __aiGeneratorGuard: { blocked: () => false },
  };
  const isolatedWindow={wrappedJSObject:page,storage:()=>assert.fail("No privileged access")};
  const context=vm.createContext({window:dom.window,document:dom.window.document,
    location:dom.window.location,isolatedWindow,crypto,TextEncoder,TextDecoder,
    Blob,URL,AbortSignal,AbortController,console,setTimeout,clearTimeout,structuredClone,atob,btoa});
  try {
    vm.runInContext(bundled.outputFiles[0]!.text,context);
    const probe=await context.probePromise;
    assert.equal(probe.ready,true);
    assert.equal(probe.identity.generatorId,"142");
    assert.equal(probe.identity.slug,"aleph-alpha");
    assert.equal(probe.identity.draftId,"");
    assert.equal("storage" in page,false);
  }finally{dom.window.close();}
});
