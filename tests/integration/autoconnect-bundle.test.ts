import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { build } from "esbuild";
import { JSDOM } from "jsdom";

test("bundled extension controller restores unique existing Workspace lease on page startup without rebind or credential exposure", { timeout: 16000 }, async () => {
  const bundled = await build({
    entryPoints: ["tests/fixtures/extension-controller-entry.ts"],
    bundle: true, write: false, platform: "browser", format: "iife",
    target: "firefox128",
    define: { __COMPUTE_WORKER_SOURCE__: JSON.stringify("/* compute not invoked */") },
  });
  const dom = new JSDOM("<!doctype html><html><body></body></html>", {
    url: "https://perchance.org/aleph-alpha#edit",
  });
  const values = new Map<string, unknown>([
    ["perch:pairing", {
      schemaVersion: 1, origin: "https://gateway.example.workers.dev",
      browserInstallationId: "browser-fixture",
      adminCredential: "DO-NOT-LEAK-ADMIN",
      executionCredential: "DO-NOT-LEAK-EXEC",
    }],
    ["perch:installation-id", "browser-fixture"],
  ]);
  let claims = 0, polls = 0, releases = 0, errors: string[] = [];
  let capturedShadow: ShadowRoot | undefined;
  const nativeAttach = dom.window.Element.prototype.attachShadow;
  dom.window.Element.prototype.attachShadow = function (options: ShadowRootInit) {
    const result = nativeAttach.call(this, options);
    capturedShadow = result;
    return result;
  };
  let source = "output = 'hello'";
  const page = {
    app: { data: { generator: { id: 142, name: "aleph-alpha" } } },
    srcState: {
      getDraftId: () => "", ready: async () => {},
      idle: async () => {}, list: () => ({}),
      readFile: async () => new Uint8Array(0),
    },
    modelTextEditor: { getValue: () => source, state: { readOnly: false } },
    outputTemplateEditor: { getValue: () => "<div>hello</div>", state: { readOnly: false } },
    currentInterfaceMode: "edit", __editorReady: true, __draftChoiceSettled: true,
    aiAgentActivityState: () => ({ active: false, unknown: false, reason: "" }),
    __aiGeneratorGuard: { blocked: () => false },
  };
  const mockedFetch: typeof fetch = (async (url, init) => {
    const path = new URL(String(url)).pathname;
    const respond = (value: unknown) => Response.json(value);
    if (path === "/live") return respond({ok:true,xpiWriterExclusionVersion:1,xpiStorageScopeVersion:1});
    if (path === "/health") return respond({ version: "0.1.4", schemaVersion: 1, paired: true });
    if (path === "/api/v1/admin/workspaces")
      return respond({
        items: [{
          id: "workspace-fixture", label: "aleph-alpha",
          revision: 1, paused: false,contractVersion:2,connectorId:"connector-fixture",assignmentGeneration:1,bindingGeneration:1,
          binding: { generatorId: "142", slug: "aleph-alpha", draftId: "", browserInstallationId: "browser-fixture" },
        }],
        revision: 1, cursor: null,
      });
    if (path === "/api/v1/tab/claim") {
      claims++;
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      assert.equal((body.binding as Record<string, unknown>).generatorId, "142");
      return respond({
        workspaceId: "workspace-fixture", epoch: 1, bindingRevision: 1,
        contractVersion:2,installationId:"browser-fixture",generatorId:"142",draftId:"",connectorId:"connector-fixture",
        assignmentGeneration:1,bindingGeneration:1,xpiWriterExclusionVersion:1,
        tabInstanceId: body.tabInstanceId, leaseCredential: "synthetic-lease",
        expiresAt: Date.now() + 180000, permissions: ["READ_SOURCE"],
      });
    }
    if (path === "/api/v1/tab/heartbeat") return respond({expiresAt:Date.now()+180000,permissions:["READ_SOURCE"]});
    if (path === "/api/v1/tab/poll") {
      polls++;
      // Actual Worker may wait 25 seconds. Here we verify a real Controller
      // starts its recurring poll without attempting another Workspace claim.
      await new Promise((resolve) => setTimeout(resolve, 25));
      return respond({ operations: [], expiresAt: Date.now() + 180000 });
    }
    if (path === "/api/v1/tab/release") {
      releases++;
      return respond({ ok: true });
    }
    throw new Error("Unexpected synthetic gateway path " + path);
  }) as typeof fetch;
  // VM timers are Node timers, not owned by JSDOM. Always dispose them,
  // even if an assertion fails before the normal pagehide path.
  const timers=new Set<ReturnType<typeof setTimeout>>();
  const trackedTimeout=(fn:()=>void,ms:number)=>{const timer=setTimeout(()=>{timers.delete(timer);fn();},ms);timer.unref();timers.add(timer);return timer;};
  const trackedInterval=(fn:()=>void,ms:number)=>{const timer=setInterval(fn,ms);timer.unref();timers.add(timer);return timer;};
  const clearTimer=(timer:ReturnType<typeof setTimeout>)=>{timers.delete(timer);clearTimeout(timer);};
  const context = vm.createContext({
    window: dom.window, document: dom.window.document, location: dom.window.location,
    __fixturePlatform: {
      store: {
        get: async (key:string)=>values.get(key),
        set: async (key:string,value:unknown)=>{values.set(key,value);},
        delete: async (key:string)=>{values.delete(key);},
        list: async ()=>[...values.keys()],
      },
      page:page,
      cloneInto:(value:unknown)=>value,
      environment:{injectInto:"content",name:"Firefox WebExtension fixture",version:"synthetic"},
      copy:async()=>{},
      registerMenu:()=>{},
      localPairingStatus:async()=>true,
      openPairingSetup:async()=>{},
      storageLease:{bindLease:async()=>{},unbindLease:async()=>{}},
      capture:{capture:async()=>{throw Error("Unexpected capture");}},
      createComputeWorker:()=>{throw Error("Unexpected compute");},
    },
    crypto, performance: dom.window.performance, fetch: mockedFetch, Response, Headers, Request,
    TextEncoder, TextDecoder, Blob, URL, AbortSignal, AbortController, console: {
      ...console, warn: (message: unknown) => { errors.push(String(message)); },
    },
    setTimeout:trackedTimeout, clearTimeout:clearTimer, setInterval:trackedInterval, clearInterval:clearTimer, structuredClone, atob, btoa,
  });
  try {
    vm.runInContext(bundled.outputFiles[0]!.text, context);
    dom.window.document.dispatchEvent(new dom.window.Event("DOMContentLoaded"));
    const deadline = Date.now() + 9000;
    while (Date.now() < deadline && (!claims || !polls ||
      !capturedShadow?.querySelector("button")?.getAttribute("aria-label")?.includes("connected")))
      await new Promise((r) => setTimeout(r, 25));
    assert.equal(claims, 1, "exact-bound editor auto-claims only once");
    assert.ok(polls > 0, "browser actually starts polling the Gateway");
    assert.match(capturedShadow?.querySelector("button")?.getAttribute("aria-label")??"",/connected/);
    assert.equal(source, "output = 'hello'", "auto-reconnect must not modify native source");
    assert.deepEqual(
      values.get("perch:pairing"),
      {
        schemaVersion: 1, origin: "https://gateway.example.workers.dev",
        browserInstallationId: "browser-fixture",
        adminCredential: "DO-NOT-LEAK-ADMIN",
        executionCredential: "DO-NOT-LEAK-EXEC",
      },
    );
    assert.doesNotMatch(capturedShadow?.textContent ?? "", /DO-NOT-LEAK/);
    assert.equal("store" in page,false,"page cannot access extension storage");
    assert.deepEqual(errors, []);
    dom.window.dispatchEvent(new dom.window.Event("pagehide"));
    const end = Date.now() + 1000;
    while (!releases && Date.now() < end)
      await new Promise((r) => setTimeout(r, 25));
    assert.equal(releases, 1, "document closing releases its exact lease");
  } finally {
    dom.window.dispatchEvent(new dom.window.Event("pagehide"));
    for(const timer of timers)clearTimeout(timer);
    timers.clear();
    dom.window.close();
  }
});
