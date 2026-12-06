import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { build } from 'esbuild';
import { JSDOM } from 'jsdom';
import { strToU8, zipSync } from 'fflate';
import { createCapacityHarness, type CapacityFixture } from './gateway-capacity-harness.js';
import {
  activateSyntheticNative,
  developmentFixtureFlags,
  fixtureSnapshot,
  issueSyntheticToken,
  metricDelta,
  syntheticMcp,
  syntheticMcpResult,
} from '../fixtures/optimization-client.js';
import { captureFixtures } from '../fixtures/capture-images.js';
import { encodeTarget } from '../../packages/contracts/src/target.js';
import { ResourceError, readSafeZip } from '../../packages/resource-library/src/index.js';
import { NativeAdapter } from '../../apps/extension/src/adapter.js';
import { BoundObjectStore, resolveBindingStorage } from '../../apps/extension/src/binding-storage.js';
import { executeCompute, ExecutionError } from '../../apps/extension/src/compute.js';
import { BrowserController } from '../../apps/extension/src/controller.js';
import { DevelopmentPreview, type PreviewCapturePort } from '../../apps/extension/src/development-preview.js';
import { developmentInfo, saveDevelopment } from '../../apps/extension/src/development-save.js';
import { executeDevelopment, type DevelopmentContext } from '../../apps/extension/src/development-v2.js';
import { mountManager, type ManagerClient } from '../../apps/extension/src/editor-manager.js';
import { digest, snapshotRevision, utf8, type NativeIdentity } from '../../apps/extension/src/native-types.js';
import { createSourceArchive, inspectSourceArchive } from '../../apps/extension/src/operator-backup.js';
import { MemoryStore } from '../../apps/extension/src/storage.js';
import { GatewayTransport } from '../../apps/extension/src/transport.js';
import { VirtualFileSystem } from '../../apps/extension/src/vfs.js';
import { buildAgentKnowledge } from '../../scripts/agent-knowledge.js';
import { capacityModel } from '../../scripts/capacity-model.js';

const ADMIN = '/api/v1/admin';

function mcpHeaders(token: string) {
  return {
    Authorization: 'Bearer ' + token,
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
    'MCP-Protocol-Version': '2025-11-25',
  };
}

async function rawMcp(
  h: Awaited<ReturnType<typeof createCapacityHarness>>,
  connectorId: string,
  token: string,
  name: string,
  args: Record<string, unknown>,
) {
  const res = await h.mf.dispatchFetch('https://capacity.test/mcp/' + connectorId, {
    method: 'POST',
    headers: mcpHeaders(token),
    body: JSON.stringify({ jsonrpc: '2.0', id: crypto.randomUUID(), method: 'tools/call', params: { name, arguments: args } }),
  });
  const body = await res.json() as {
    result?: { isError?: boolean; structuredContent: Record<string, unknown>; content: Array<{ type: string; text?: string }> };
    error?: { code: number; message: string };
  };
  return { status: res.status, body };
}

function opKey(offsetMs = 0) {
  return `k2.${Date.now() + offsetMs}.${crypto.randomUUID()}`;
}

function payloadOf(res: Record<string, unknown>): Record<string, unknown> {
  const outer = (res.data ?? {}) as Record<string, unknown>;
  return (outer.data ?? outer) as Record<string, unknown>;
}

async function callDevTool(
  h: Awaited<ReturnType<typeof createCapacityHarness>>,
  f: CapacityFixture,
  token: string,
  tool: string,
  args: Record<string, unknown>,
  expected: 'success' | 'failure' = 'success',
) {
  const key = typeof args.operationKey === 'string' ? args.operationKey : opKey();
  const fullArgs = tool === 'workspace_status' || tool === 'cancel_operation'
    ? args
    : ['generator_info', 'preview_diagnostics'].includes(tool)
      ? { waitMs: 5_000, ...args }
      : { operationKey: key, waitMs: 5_000, ...args };
  const {structuredContent:first, isError} = await syntheticMcpResult(h, f, token, tool, fullArgs);
  const terminal = ['SUCCEEDED', 'REJECTED', 'CANCELLED', 'PARTIAL', 'UNKNOWN'].includes(String(first.phase));
  assert.equal(isError, terminal && expected === 'failure', JSON.stringify(first));
  if (terminal || tool === 'cancel_operation') return first;
  let last = first;
  for (let i = 0; i < 40; i++) {
    last = await syntheticMcp(h, f, token, 'operation_status', {
      target: args.target,
      ...(first.operationId ? { operationId: first.operationId } : { operationKey: key }),
      waitMs: 500,
    });
    if (['SUCCEEDED', 'REJECTED', 'CANCELLED', 'PARTIAL', 'UNKNOWN'].includes(String(last.phase))) return last;
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.fail(`callDevTool timed out on ${tool}: ${JSON.stringify(last)}`);
}

async function setupControllerWorkspace(options: {
  permissions?: string[];
  saveCalls?: { count: number; hang?: boolean; mutateAfter?: boolean; onSave?: () => void };
  externalWritesVerified?: boolean;
  userOwnsThisGenerator?: boolean;
  userCanSaveThisGenerator?: boolean;
  extraFlags?: Record<string, string>;
  readSpy?: (path: string) => void;
  postFetch?: typeof fetch;
  previewHook?: boolean;
  capturePort?: PreviewCapturePort;
  tabRequests?: string[];
} = {}) {
  const h = await createCapacityHarness(0, { ...developmentFixtureFlags, ...options.extraFlags });
  const store = new MemoryStore();
  await store.set('perch:installation-id', 'capacity-browser');
  await store.set('perch:pairing', h.syntheticPairing());
  await store.set('perch:fetch-approved-hosts', ['cdn.perchance.org']);
  const permissions = options.permissions ?? [
    'READ_SOURCE', 'WRITE_SOURCE', 'PREVIEW_CONTROL', 'PREVIEW_EXECUTE', 'COMPUTE', 'CAPTURE_PREVIEW',
  ];
  const connector = await h.request(`${ADMIN}/connectors`, {
    expectedRevision: (await h.get(`${ADMIN}/state`)).revision,
    label: 'Conformance Connector',
    permissionCeiling: permissions,
  });
  const ws = await h.request(`${ADMIN}/workspaces`, {
    label: 'Conformance Workspace',
    contractVersion: 2,
    connectorId: connector.id,
    expectedConnectorRevision: connector.revision,
    permissions,
  });
  const binding = { generatorId: 'conf-gen', slug: 'conf-gen', draftId: '', browserInstallationId: 'capacity-browser' };
  const proof = await h.executionRequest('/api/v1/tab/rebind-proof', {
    workspaceId: ws.id, expectedRevision: ws.revision, binding, tabInstanceId: 'conf-tab', adapterVersion: '2',
  });
  const bound = await h.request(`${ADMIN}/workspaces/${ws.id}/rebind`, {
    expectedRevision: ws.revision, expectedConnectorRevision: connector.revision, binding, bindingProof: proof.proof,
  });
  const claimedLease: Record<string, unknown> = {};
  const transport = new GatewayTransport(
    store,
    (async (url: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      const u = new URL(String(url));
      options.tabRequests?.push(u.pathname);
      if (String(url).endsWith('/api/v1/tab/poll') && typeof init?.body === 'string') {
        const parsed = JSON.parse(init.body) as Record<string, unknown>;
        if (parsed.waitMs === undefined) parsed.waitMs = 0;
        const response = await h.mf.dispatchFetch(String(url), { ...init, body: JSON.stringify(parsed) } as never);
        if (response.ok) {
          const cloned = await response.clone().json() as { operations?: unknown[] };
          if (!cloned.operations?.length) await new Promise((r) => setTimeout(r, 40));
        }
        return response;
      }
      const response = await h.mf.dispatchFetch(String(url), init as never);
      if (response.ok && String(url).endsWith('/api/v1/tab/claim')) {
        Object.assign(claimedLease, await response.clone().json() as Record<string, unknown>);
      }
      return response;
    }) as unknown as typeof fetch,
  );
  await transport.initialize();

  let modelText = 'title = hello\n';
  let templateText = '<p>[title]</p>';
  let srcMap = new Map<string, Uint8Array>([['a.js', utf8.encode('export const a = 1;\n')], ['b.js', utf8.encode('export const b = 2;\n')]]);
  let saveCalls = 0;
  const pageState: Record<string, unknown> = {
    generatorPublicId: 'b95e4473dace29730b4433ad33b4c64c',
    ...(options.userOwnsThisGenerator === undefined ? {} : { userOwnsThisGenerator: options.userOwnsThisGenerator }),
    ...(options.userCanSaveThisGenerator === undefined ? {} : { userCanSaveThisGenerator: options.userCanSaveThisGenerator }),
    app: {
      data: { generator: { id: 'conf-gen', name: 'conf-gen' } },
      saveGenerator: async () => {
        saveCalls++;
        if (options.saveCalls) options.saveCalls.count++;
        if (options.saveCalls?.hang) return new Promise(() => undefined);
        options.saveCalls?.onSave?.();
        return { ok: true };
      },
    },
    modelTextEditor: { state: { readOnly: false }, getValue: () => modelText, setValue: (v: string) => { modelText = v; } },
    outputTemplateEditor: { state: { readOnly: false }, getValue: () => templateText, setValue: (v: string) => { templateText = v; } },
    srcState: {
      ready: async () => undefined,
      idle: async () => undefined,
      getDraftId: () => '',
      list: () => [...srcMap.keys()].sort(),
      readFile: (path: string) => { options.readSpy?.(path); return srcMap.get(path)?.slice(); },
      writeFile: (path: string, bytes: Uint8Array) => { srcMap.set(path, bytes.slice()); },
      deleteFile: (path: string) => { srcMap.delete(path); },
      manifestForIframe: () => Object.fromEntries([...srcMap.entries()].map(([k, v]) => [k, { key: String(v.byteLength) }])),
      hasPending: () => false,
    },
    __editorReady: true,
    __draftChoiceSettled: true,
    currentInterfaceMode: 'edit',
    aiAgentActivityState: () => ({ active: false, unknown: false, reason: '' }),
    __aiGeneratorGuard: { blocked: () => false },
  };

  let preview: DevelopmentPreview | undefined;
  let dom: JSDOM | undefined;
  let generation: string | null = null;
  let frameEpoch = 0;
  let mutateDuringRefresh = false;

  if (options.previewHook) {
    dom = new JSDOM(`<div id="host"><iframe id="outputIframeEl" src="https://${pageState.generatorPublicId}.perchance.org/conf-gen" style="width:640px;height:480px;border:0"></iframe></div>`, {
      url: 'https://perchance.org/conf-gen#edit',
      pretendToBeVisual: true,
    });
    const frame = dom.window.document.querySelector('#outputIframeEl')! as HTMLIFrameElement;
    Object.defineProperties(frame, {
      clientWidth: { configurable: true, get: () => frame.style.width ? parseInt(frame.style.width, 10) : 640 },
      clientHeight: { configurable: true, get: () => frame.style.height ? parseInt(frame.style.height, 10) : 480 },
    });
    pageState.hardReloadOutputIframe = async () => {
      generation = /generation:"([^"]+)"/.exec(String(pageState.__aiAgentPreambleJs))?.[1] ?? null;
      frameEpoch++;
      if (mutateDuringRefresh) { modelText = 'concurrent manual edit\n'; mutateDuringRefresh = false; }
    };
    frame.contentWindow!.postMessage = ((req: Record<string, unknown>) => {
      queueMicrotask(async () => {
        const isDiag = String(req.js).startsWith('return (() => { const p=document.__perchanceInternal');
        const panelHash = await digest(JSON.stringify(['conf-gen', modelText, templateText]));
        const srcHash = await digest(JSON.stringify([...srcMap.entries()].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([k, v]) => [k, String(v.byteLength)])));
        const payload = isDiag
          ? {
            receipt: { revision: panelHash, srcRevision: srcHash, epoch: frameEpoch, srcHasPending: false, srcChangedDuringRender: false },
            generation,
            consoleOutput: frameEpoch ? ['log: preview-epoch-' + frameEpoch] : [],
            errors: [],
            warnings: ['native-warn-' + frameEpoch],
            preambleRan: !!generation,
          }
          : String(req.js).includes('innerWidth')
            ? {
              width: frame.style.width ? parseInt(frame.style.width, 10) : 640,
              height: frame.style.height ? parseInt(frame.style.height, 10) : 480,
              devicePixelRatio: 1,
              visualViewportScale: 1,
              generation: generation && frameEpoch ? `${generation}:${frameEpoch}` : null,
            }
            : req.js === 'return 6 * 7;'
              ? 42
              : String(req.js).includes('data:') ? 'data:text/plain;base64,ZXZhbC1vayE=' : 'eval-ok';
        dom!.window.dispatchEvent(new dom!.window.MessageEvent('message', {
          source: frame.contentWindow as unknown as Window,
          origin: `https://${pageState.generatorPublicId}.perchance.org`,
          data: { type: 'evaluateJsResponse', callerId: req.callerId, result: payload, error: null },
        }));
      });
    }) as Window['postMessage'];
  }

  const adapter = new NativeAdapter(pageState as never, { externalWritesVerified: options.externalWritesVerified === true });
  const fetcher: typeof fetch = options.postFetch ?? (async (url, init) => {
    const raw = String(url);
    if (raw === 'https://cdn.perchance.org/src.txt') {
      return new Response(init?.method === 'POST' ? 'posted:' + String(init.body ?? '') : 'src-fetched', {
        status: 200, headers: { 'content-type': 'text/plain' },
      });
    }
    if (raw === 'https://perchance.org/api/getGeneratorPageData') {
      return new Response(JSON.stringify({
        generator: { id: 'g-pub', name: 'public-demo', modelText: 'demo = 1', outputTemplate: '<p>demo</p>', srcManifest: {} },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    throw new Error('UNEXPECTED_TEST_NETWORK:' + raw);
  }) as typeof fetch;

  const controller = new BrowserController(
    adapter, store, transport,
    {
      callDevelopment: (context) => executeDevelopment({
        ...context,
        additional: async (name, args, scope, stepIndex) => {
          if (name === 'generator_info') return developmentInfo(args, context);
          if (name === 'save_generator') return saveDevelopment(args, context);
          if (dom && options.previewHook) {
            preview ??= new DevelopmentPreview(pageState, dom.window.document, async () => (await adapter.snapshot()).revision, options.capturePort);
            return preview.run(name, args, context, scope, stepIndex);
          }
          throw new Error('UNSUPPORTED_INTERFACE');
        },
      }, { execute: executeCompute }, fetcher),
    },
    () => undefined, undefined, undefined, {
      bindLease: async () => undefined,
      unbindLease: async () => undefined,
    },
  );
  await controller.attach(bound);
  const f: CapacityFixture = {
    workspaceId: String(ws.id), agentId: String(connector.id), binding, lease: claimedLease, props: {}, permissions,
  };
  const token = await issueSyntheticToken(h, f);
  const target = encodeTarget({
    workspaceId: f.workspaceId,
    assignmentGeneration: Number(bound.assignmentGeneration),
    bindingGeneration: Number(bound.bindingGeneration),
  });
  return {
    h, store, adapter, controller, f, token, target,
    setModel: (next: string) => { modelText = next; },
    getModel: () => modelText,
    getSrc: (p: string) => srcMap.get(p),
    getSaveCalls: () => saveCalls,
    setMutateDuringRefresh: (v: boolean) => { mutateDuringRefresh = v; },
    swapFrame: () => {
      const old = dom!.window.document.querySelector('#outputIframeEl')!;
      const next = dom!.window.document.createElement('iframe');
      next.id = 'outputIframeEl';
      next.setAttribute('src', `https://${pageState.generatorPublicId}.perchance.org/swapped`);
      old.replaceWith(next);
    },
    close: async () => { preview?.dispose(); dom?.window.close(); await controller.pause(); await h.close(); },
  };
}

test('ID-001/ID-004/SYS-003/SYS-004 connector isolation, explicit target routing, save gate and secret boundaries', { timeout: 60_000 }, async (t) => {
  const ctx = await setupControllerWorkspace({ permissions: ['READ_SOURCE', 'WRITE_SOURCE'] });
  try {
    await t.test('ID-001:connector-isolation', async () => {
      const c2 = await ctx.h.request(`${ADMIN}/connectors`, {
        expectedRevision: (await ctx.h.get(`${ADMIN}/state`)).revision, label: 'Isolated C2',
      });
      const w2 = await ctx.h.request(`${ADMIN}/workspaces`, {
        label: 'W2 Isolated', contractVersion: 2, connectorId: c2.id, expectedConnectorRevision: c2.revision,
      });
      const t2 = await issueSyntheticToken(ctx.h, { workspaceId: String(w2.id), agentId: String(c2.id), binding: {}, lease: {}, props: {}, permissions: [] });
      const c1StatusA = await rawMcp(ctx.h, ctx.f.agentId, ctx.token, 'workspace_status', {});
      const c1StatusB = await rawMcp(ctx.h, ctx.f.agentId, await issueSyntheticToken(ctx.h, ctx.f), 'workspace_status', {});
      assert.equal(c1StatusA.status, 200);
      assert.equal(c1StatusB.status, 200);
      const c2Status = await rawMcp(ctx.h, String(c2.id), t2, 'workspace_status', {});
      assert.equal((c2Status.body.result!.structuredContent.workspaces as { target: unknown }[])[0]!.target, null);
    });

    await t.test('ID-004:explicit-target-routing', async () => {
      for (const [tool, args] of [
        ['read', { operationKey: opKey(), files: [{ path: 'main.pjs' }] }],
        ['generator_info', {}],
        ['operation_status', { operationKey: opKey() }],
        ['cancel_operation', { operationKey: opKey() }],
        ['batch', { operationKey: opKey(), actions: [{ tool: 'read', args: { target: ctx.target, files: [{ path: 'main.pjs' }] } }] }],
      ] as const) {
        const denied = await rawMcp(ctx.h, ctx.f.agentId, ctx.token, tool, args);
        assert.equal(denied.body.result?.isError, true, tool);
      }
    });

    await t.test('SYS-003:secret-boundary', async () => {
      const adminOverMcp = await rawMcp(ctx.h, ctx.f.agentId, ctx.token, 'admin_pair', { bootstrapSecret: 'x'.repeat(64) });
      assert.equal(adminOverMcp.body.result?.isError, true);
    });

    await t.test('SYS-004:source-save', async () => {
      const saveDenied = await rawMcp(ctx.h, ctx.f.agentId, ctx.token, 'save_generator', {
        target: ctx.target, operationKey: opKey(), intendedSourceRevision: 'a'.repeat(64), expectedSavedRevision: 'b'.repeat(64),
      });
      assert.equal(saveDenied.body.result?.structuredContent.error && (saveDenied.body.result.structuredContent.error as { code: string }).code, 'SCOPE_DENIED');
      assert.equal(ctx.getSaveCalls(), 0);
    });
  } finally {
    await ctx.close();
  }

  let savedModel = 'title = hello\n';
  let saveCounter = 0;
  let throwOnSave = false;
  const saveCtx = await setupControllerWorkspace({
    permissions: ['READ_SOURCE', 'WRITE_SOURCE', 'SAVE'],
    externalWritesVerified: true,
    userOwnsThisGenerator: true,
    userCanSaveThisGenerator: true,
    extraFlags: { PROVIDER_WRITES_ENABLED: 'true' },
    saveCalls: { count: 0, onSave: () => { saveCounter++; if (throwOnSave) throw new Error('SAVE_ACK_LOST'); savedModel = saveCtx.getModel(); } },
  });
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input, init) => {
    const raw = String(input);
    if (raw === 'https://perchance.org/api/getGeneratorPageData') {
      return new Response(JSON.stringify({
        generator: {
          id: 'conf-gen', name: 'conf-gen', modelText: savedModel, outputTemplate: '<p>[title]</p>',
          srcManifest: {
            'a.js': { key: 'k-a', size: utf8.encode('export const a = 1;\n').length },
            'b.js': { key: 'k-b', size: utf8.encode('export const b = 2;\n').length },
          },
        },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (raw === 'https://user.uploads.dev/file/k-a') return new Response('export const a = 1;\n', { status: 200 });
    if (raw === 'https://user.uploads.dev/file/k-b') return new Response('export const b = 2;\n', { status: 200 });
    return realFetch(input, init);
  }) as typeof fetch;
  try {
    let savedRev0 = '';
    let intendedRev1 = '';
    await t.test('SAVE-001:admission-context', async () => {
      const info0 = await callDevTool(saveCtx.h, saveCtx.f, saveCtx.token, 'generator_info', {
        target: saveCtx.target, verifySaved: true,
      });
      assert.equal(info0.phase, 'SUCCEEDED', JSON.stringify(info0));
      savedRev0 = String(((payloadOf(info0).savedRevision as { value?: string }).value));
      const draftWr = await callDevTool(saveCtx.h, saveCtx.f, saveCtx.token, 'write', {
        target: saveCtx.target,
        files: [{ path: 'main.pjs', encoding: 'utf8', content: 'title = saved-v2\n' }],
        expectedSourceRevision: (await saveCtx.adapter.snapshot()).revision,
      });
      assert.equal(draftWr.phase, 'SUCCEEDED', JSON.stringify(draftWr));
      intendedRev1 = (await saveCtx.adapter.snapshot()).revision;
      const staleSave = await callDevTool(saveCtx.h, saveCtx.f, saveCtx.token, 'save_generator', {
        target: saveCtx.target, intendedSourceRevision: intendedRev1, expectedSavedRevision: '0'.repeat(64),
      }, 'failure');
      assert.equal(staleSave.phase, 'REJECTED');
      assert.equal(saveCounter, 0);
    });

    await t.test('SAVE-002:independent-readback', async () => {
      const savedOk = await callDevTool(saveCtx.h, saveCtx.f, saveCtx.token, 'save_generator', {
        target: saveCtx.target, intendedSourceRevision: intendedRev1, expectedSavedRevision: savedRev0,
      });
      assert.equal(savedOk.phase, 'SUCCEEDED', JSON.stringify(savedOk));
      assert.equal(savedOk.effectState, 'KNOWN');
      assert.equal((payloadOf(savedOk).savedRevision as { value?: string; verified?: boolean }).value, intendedRev1);
      assert.equal(saveCounter, 1);
    });

    await t.test('STORE-003:save-pin-release', async () => {
      const checkpointsAfterSave = (await saveCtx.store.list()).filter((k) => k.includes(':checkpoint:'));
      const metaList = await Promise.all(checkpointsAfterSave.map((k) => saveCtx.store.get<{ pinned?: boolean }>(k)));
      assert.equal(metaList.some((m) => m?.pinned === true), false);
      const wr2 = await callDevTool(saveCtx.h, saveCtx.f, saveCtx.token, 'write', {
        target: saveCtx.target,
        files: [{ path: 'main.pjs', encoding: 'utf8', content: 'title = saved-v3\n' }],
        expectedSourceRevision: intendedRev1,
      });
      assert.equal(wr2.phase, 'SUCCEEDED');
      const rev2 = (await saveCtx.adapter.snapshot()).revision;
      throwOnSave = true;
      const uncertainSave = await callDevTool(saveCtx.h, saveCtx.f, saveCtx.token, 'save_generator', {
        target: saveCtx.target, intendedSourceRevision: rev2, expectedSavedRevision: intendedRev1,
      }, 'failure');
      assert.equal(uncertainSave.phase, 'UNKNOWN', JSON.stringify(uncertainSave));
      assert.ok((await saveCtx.store.list()).some((k) => k.includes(':journal:')));
    });
  } finally {
    globalThis.fetch = realFetch;
    await saveCtx.close();
  }
});

test('AUTH-007/AUTH-008/SCOPE-001..005 grant budget, 100-approval cap, writer reservation, ops and recovery', { timeout: 60_000 }, async (t) => {
  const recoverySecret = 'conf-recovery-secret-'.padEnd(64, 'r');
  const h = await createCapacityHarness(0, {
    ...developmentFixtureFlags,
    RECOVERY_SECRET: recoverySecret,
    REGISTRY_GRANT_BUDGET: '1',
  }, { entryPoint: 'tests/fixtures/oauth-refresh-runtime.ts' });
  try {
    const c = await h.request(`${ADMIN}/connectors`, { expectedRevision: (await h.get(`${ADMIN}/state`)).revision, label: 'Budgeted' });
    const reg = await h.mf.dispatchFetch('https://capacity.test/register', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ client_name: 'Budget Client', redirect_uris: ['https://client.test/cb'], token_endpoint_auth_method: 'none' }),
    });
    const client = await reg.json() as { client_id: string };
    const verifier = 'v'.repeat(64);
    const challenge = Buffer.from(await crypto.subtle.digest('SHA-256', utf8.encode(verifier))).toString('base64url');
    const createApproval = async () => {
      const r = await h.mf.dispatchFetch('https://capacity.test/authorize?' + new URLSearchParams({
        client_id: client.client_id, redirect_uri: 'https://client.test/cb', response_type: 'code',
        scope: 'mcp', resource: String(c.endpoint), state: 's', code_challenge: challenge, code_challenge_method: 'S256',
      }));
      const html = await r.text();
      return { r, id: /name="id" value="([^"]+)"/.exec(html)?.[1], handle: /name="handle" value="([^"]+)"/.exec(html)?.[1] };
    };
    await t.test('SCOPE-005:bootstrap-recovery', async () => {
      const shortRes = await h.mf.dispatchFetch('https://capacity.test/api/v1/admin/pair', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ bootstrapSecret: 'too-short', browserInstallationId: 'capacity-browser' }),
      });
      assert.equal(shortRes.status, 401);
      const repeatPair = await h.mf.dispatchFetch('https://capacity.test/api/v1/admin/pair', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ bootstrapSecret: 'capacity-test-'.padEnd(64, 'x'), browserInstallationId: 'capacity-browser' }),
      });
      assert.equal(repeatPair.status, 409);
    });

    let token1 = '';
    await t.test('AUTH-007:grant-budget', async () => {
      const first = await createApproval();
      const list1 = await h.get(`${ADMIN}/approvals`);
      const app1 = (list1.items as Record<string, unknown>[]).find((x) => x.id === first.id)!;
      assert.equal('handleHash' in app1, false);
      await h.request(`${ADMIN}/approvals/${first.id}/decision`, { expectedRevision: app1.revision, digest: app1.digest, decision: 'approve' });
      const cb1 = await h.mf.dispatchFetch('https://capacity.test/authorize/complete', {
        method: 'POST', redirect: 'manual', headers: { Origin: 'https://capacity.test', 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ id: first.id!, handle: first.handle! }),
      });
      assert.equal(cb1.status, 302);
      const code1 = new URL(cb1.headers.get('location')!).searchParams.get('code')!;
      const tok1 = await h.mf.dispatchFetch('https://capacity.test/token', {
        method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ grant_type: 'authorization_code', client_id: client.client_id, redirect_uri: 'https://client.test/cb', code: code1, code_verifier: verifier, resource: String(c.endpoint) }),
      });
      assert.equal(tok1.status, 200);

      const second = await createApproval();
      const app2 = ((await h.get(`${ADMIN}/approvals`)).items as Record<string, unknown>[]).find((x) => x.id === second.id)!;
      await h.request(`${ADMIN}/approvals/${second.id}/decision`, { expectedRevision: app2.revision, digest: app2.digest, decision: 'approve' });
      const cb2 = await h.mf.dispatchFetch('https://capacity.test/authorize/complete', {
        method: 'POST', redirect: 'manual', headers: { Origin: 'https://capacity.test', 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ id: second.id!, handle: second.handle! }),
      });
      assert.equal(cb2.status, 429);
      assert.match(await cb2.text(), /QUOTA_EXCEEDED/);
      token1 = (await tok1.json() as { access_token: string }).access_token;
      assert.equal((await rawMcp(h, String(c.id), token1, 'workspace_status', {})).status, 200);
    });

    await t.test('AUTH-008:approval-lifecycle', async () => {
      const baseAt = Date.now();
      await h.internal(h.registry, '/__fixture_clock', { now: baseAt });
      for (let i = 0; i < 98; i++) {
        const p = await h.internal(h.registry, '/internal/oauth/pending', {
          request: { resource: c.endpoint, clientId: 'fixture-capacity-' + i, redirectUri: 'https://client.test/cb', scope: ['mcp'] },
          originClass:i%2===0?'same':'chatgpt',
        });
        assert.ok(p.id);
      }
      await assert.rejects(
        h.internal(h.registry, '/internal/oauth/pending', {
          request: { resource: c.endpoint, clientId: 'fixture-capacity-overflow', redirectUri: 'https://client.test/cb', scope: ['mcp'] },
        }),
        /QUEUE_FULL/,
      );
      await h.internal(h.registry, '/__fixture_clock', { now: baseAt + 301_000 });
      const expiredCheck = await createApproval();
      assert.equal(expiredCheck.r.status, 200);
      await h.internal(h.registry, '/__fixture_clock', { now: null });
    });

    let wA!: Record<string, unknown>;
    let boundA!: Record<string, unknown>;
    await t.test('SCOPE-001:writer-reservation', async () => {
      wA = await h.request(`${ADMIN}/workspaces`, { contractVersion: 2, label: 'WA', connectorId: c.id, expectedConnectorRevision: c.revision });
      const wB = await h.request(`${ADMIN}/workspaces`, { contractVersion: 2, label: 'WB', connectorId: c.id, expectedConnectorRevision: (await h.get(`${ADMIN}/agents/${c.id}`)).revision });
      const bSame = { generatorId: 'shared-gen-id', slug: 's', draftId: '', browserInstallationId: 'capacity-browser' };
      const pA = await h.executionRequest('/api/v1/tab/rebind-proof', { workspaceId: wA.id, expectedRevision: wA.revision, binding: bSame, tabInstanceId: 't1', adapterVersion: '2' });
      boundA = await h.request(`${ADMIN}/workspaces/${wA.id}/rebind`, {
        expectedRevision: wA.revision, expectedConnectorRevision: (await h.get(`${ADMIN}/agents/${c.id}`)).revision, binding: bSame, bindingProof: pA.proof,
      });
      const bDraft = { ...bSame, draftId: 'draft-2' };
      const pB = await h.executionRequest('/api/v1/tab/rebind-proof', { workspaceId: wB.id, expectedRevision: wB.revision, binding: bDraft, tabInstanceId: 't2', adapterVersion: '2' });
      await assert.rejects(
        h.request(`${ADMIN}/workspaces/${wB.id}/rebind`, {
          expectedRevision: wB.revision, expectedConnectorRevision: (await h.get(`${ADMIN}/agents/${c.id}`)).revision, binding: bDraft, bindingProof: pB.proof,
        }),
        /CONFLICT|TRANSITION_BLOCKED|RESERVED/i,
      );
    });

    let detachedRev = 0;
    await t.test('SCOPE-002:management-ops', async () => {
      const dk = crypto.randomUUID();
      const detached = await h.request(`${ADMIN}/workspaces/${wA.id}/detach`, {
        expectedRevision: boundA.revision,
        expectedConnectorRevision: (await h.get(`${ADMIN}/agents/${c.id}`)).revision,
        acknowledgeDirty: true,
      }, undefined, 'POST', dk);
      assert.equal(detached.binding, null);
      assert.deepEqual(await h.request(`${ADMIN}/workspaces/${wA.id}/detach`, {
        expectedRevision: boundA.revision,
        expectedConnectorRevision: (await h.get(`${ADMIN}/agents/${c.id}`)).revision,
        acknowledgeDirty: true,
      }, undefined, 'POST', dk), detached);
      detachedRev = Number(detached.revision);
    });

    await t.test('SCOPE-003:transition-recovery', async () => {
      const unassigned = await h.request(`${ADMIN}/workspaces/${wA.id}/unassign`, { expectedRevision: detachedRev, expectedConnectorRevision: (await h.get(`${ADMIN}/agents/${c.id}`)).revision });
      assert.equal(unassigned.connectorId, null);
    });

    await t.test('SCOPE-005:fresh-install', async () => {
      const st = await h.get(`${ADMIN}/state`);
      assert.equal(st.assignmentContractVersion, 2);
      const health = await (await h.mf.dispatchFetch('https://capacity.test/health')).json() as Record<string, unknown>;
      assert.ok(Number(health.storageSchemaVersion) >= 2);
      assert.equal(health.automaticRetirementSupported, true);
      const resPost = await h.mf.dispatchFetch('https://capacity.test/api/v1/admin/resources', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${h.syntheticPairing().adminCredential}`,
          Origin: 'https://capacity.test',
          'Idempotency-Key': crypto.randomUUID(),
          'content-type': 'application/json',
        },
        body: JSON.stringify({ path: 'legacy.json' }),
      });
      assert.equal(resPost.status, 410);
      const resExport = await h.mf.dispatchFetch('https://capacity.test/api/v1/admin/resources/export', {
        headers: { Authorization: `Bearer ${h.syntheticPairing().adminCredential}` },
      });
      assert.equal(resExport.status, 404);
    });

    let activeGrants: { id: string; revision: number; state: string }[] = [];
    await t.test('SCOPE-005:sealed-recovery', async () => {
      activeGrants = ((await h.get(`${ADMIN}/grants`)).items as { id: string; revision: number; state: string }[])
        .filter((g) => g.state === 'active');
      assert.ok(activeGrants.length >= 1);
      const legacy = await h.get(`${ADMIN}/legacy`);
      assert.equal(legacy.automaticRetirementSupported, true);
      assert.equal(legacy.blockedWorkspaces, 0);
      const storage = await h.get(`${ADMIN}/storage`) as { activity?: Record<string, unknown>; resources?: Record<string, unknown> };
      assert.ok(storage.activity && storage.resources);
      const recRead = await h.mf.dispatchFetch(`https://capacity.test${ADMIN}/workspaces/${wA.id}/recovery`, {
        headers: { Authorization: `Bearer ${h.syntheticPairing().adminCredential}` },
      });
      assert.equal(recRead.status, 200);
    });

    await t.test('AUTH-007:revoke-uncertain', async () => {
      const targetGrant = activeGrants[0]!;
      const revKey = crypto.randomUUID();
      const revRes = await h.request(`${ADMIN}/grants/${targetGrant.id}/revoke`, { expectedRevision: targetGrant.revision }, undefined, 'POST', revKey);
      assert.equal(revRes.state, 'revoked');
      const replay = await h.request(`${ADMIN}/grants/${targetGrant.id}/revoke`, { expectedRevision: targetGrant.revision }, undefined, 'POST', revKey);
      assert.deepEqual(replay, revRes);
      const again = await h.mf.dispatchFetch(`https://capacity.test${ADMIN}/grants/${targetGrant.id}/revoke`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${h.syntheticPairing().adminCredential}`,
          Origin: 'https://capacity.test',
          'Idempotency-Key': crypto.randomUUID(),
          'content-type': 'application/json',
        },
        body: JSON.stringify({ expectedRevision: targetGrant.revision }),
      });
      assert.equal(again.status, 409);
    });

    await t.test('AUTH-008:recovery-rotation', async () => {
      const rec = await h.request(`${ADMIN}/recover`, { recoverySecret, browserInstallationId: 'capacity-browser' }, '');
      assert.ok(rec.adminCredential);
      assert.equal(rec.paused, true);
      const replayRec = await h.mf.dispatchFetch(`https://capacity.test${ADMIN}/recover`, {
        method: 'POST',
        headers: { Origin: 'https://capacity.test', 'Idempotency-Key': crypto.randomUUID(), 'content-type': 'application/json' },
        body: JSON.stringify({ recoverySecret, browserInstallationId: 'capacity-browser' }),
      });
      assert.equal(replayRec.status, 409);
      const oldAdminRes = await h.mf.dispatchFetch('https://capacity.test/api/v1/admin/grants', {
        headers: { Authorization: `Bearer ${h.syntheticPairing().adminCredential}` },
      });
      assert.equal(oldAdminRes.status, 401);
      const afterGrants = (await h.mf.dispatchFetch('https://capacity.test/api/v1/admin/grants', {
        headers: { Authorization: `Bearer ${rec.adminCredential}` },
      }));
      assert.equal(afterGrants.status, 200);
      const list = await afterGrants.json() as { items: { state: string }[] };
      assert.ok(list.items.every((g) => g.state === 'revoked'));
      const mcpAfter = await rawMcp(h, String(c.id), token1, 'workspace_status', {});
      assert.equal(mcpAfter.body.result?.isError, true);
      assert.match(String((mcpAfter.body.result?.structuredContent?.error as { code?: string })?.code), /REVOKED|PAUSED/);
      const listAfter = await h.mf.dispatchFetch(`https://capacity.test/mcp/${c.id}`, {
        method: 'POST',
        headers: mcpHeaders(token1),
        body: JSON.stringify({ jsonrpc: '2.0', id: crypto.randomUUID(), method: 'tools/list', params: {} }),
      });
      assert.equal(listAfter.status, 403);
    });

    await t.test('SCOPE-005:activation-denial', async () => {
      const noCred = await h.mf.dispatchFetch('https://capacity.test/api/v1/admin/state');
      assert.equal(noCred.status, 401);
    });
  } finally {
    await h.close();
  }
});

test('FS-001..006 real gateway/controller bytes, preflight, read/list isolation, SDK chunk transfer and rename readback', { timeout: 60_000 }, async (t) => {
  const reads: string[] = [];
  const ctx = await setupControllerWorkspace({ readSpy: (p) => reads.push(p) });
  try {
    const bom = '\uFEFFpanel = 1\n';
    await t.test('FS-001:gateway-bytes', async () => {
      const bomWr = await callDevTool(ctx.h, ctx.f, ctx.token, 'write', {
        target: ctx.target,
        files: [
          { path: 'main.pjs', encoding: 'utf8', content: bom },
          { path: 'scratch/empty.txt', encoding: 'utf8', content: '', ifAbsent: true },
        ],
        expectedSourceRevision: (await ctx.adapter.snapshot()).revision,
      });
      assert.equal(bomWr.phase, 'SUCCEEDED', JSON.stringify(bomWr));
    });

    await t.test('FS-003:gateway-read', async () => {
      reads.length = 0;
      const panelRead = await callDevTool(ctx.h, ctx.f, ctx.token, 'read', {
        target: ctx.target, files: [{ path: 'main.pjs', encoding: 'utf8' }, { path: 'scratch/empty.txt', encoding: 'utf8' }],
      });
      assert.equal(reads.length, 0);
      const readFiles = payloadOf(panelRead).files as { content: string }[];
      assert.equal(readFiles[0]!.content, bom);
      assert.equal(readFiles[1]!.content, '');
    });

    await t.test('FS-004:gateway-list', async () => {
      reads.length = 0;
      const listed1 = await callDevTool(ctx.h, ctx.f, ctx.token, 'list_files', { target: ctx.target, directories: ['src'], limit: 1 });
      assert.equal(reads.length, 0);
      const ld1 = payloadOf(listed1) as { files: { path: string }[]; nextCursor: string };
      assert.deepEqual(ld1.files.map((x) => x.path), ['src/a.js']);
      const listed2 = await callDevTool(ctx.h, ctx.f, ctx.token, 'list_files', { target: ctx.target, directories: ['src'], limit: 1, cursor: ld1.nextCursor });
      assert.deepEqual((payloadOf(listed2) as { files: { path: string }[] }).files.map((x) => x.path), ['src/b.js']);
    });

    await t.test('FS-002:gateway-preflight', async () => {
      const prefail = await callDevTool(ctx.h, ctx.f, ctx.token, 'write', {
        target: ctx.target,
        files: [
          { path: 'scratch/never-written.txt', encoding: 'utf8', content: 'no', ifAbsent: true },
          { path: 'scratch/empty.txt', encoding: 'utf8', content: 'conflict', ifAbsent: true },
        ],
      }, 'failure');
      assert.equal(prefail.phase, 'REJECTED');
      const checkAbsent = await callDevTool(ctx.h, ctx.f, ctx.token, 'read', {
        target: ctx.target, files: [{ path: 'scratch/never-written.txt' }],
      });
      assert.ok((payloadOf(checkAbsent) as { files: { error?: unknown }[] }).files[0]?.error);
    });

    const chunkBytes = utf8.encode('sdk-chunk-payload-' + 'X'.repeat(1024));
    const chunkSha = createHash('sha256').update(chunkBytes).digest('hex');
    let xferId = '';
    await t.test('FS-005:sdk-start-scope', async () => {
      const started = await callDevTool(ctx.h, ctx.f, ctx.token, 'write', {
        target: ctx.target, mode: 'start', path: 'scratch/sdk-xfer.bin', totalBytes: chunkBytes.length, sha256: chunkSha, encoding: 'utf8', ifAbsent: true,
      });
      assert.equal(started.phase, 'SUCCEEDED');
      xferId = String((payloadOf(started) as { transferId: string }).transferId);
    });

    await t.test('FS-005:sdk-commit-replay', async () => {
      const chunked = await callDevTool(ctx.h, ctx.f, ctx.token, 'write', {
        target: ctx.target, mode: 'chunk', transferId: xferId, offset: 0, data: Buffer.from(chunkBytes).toString('base64'),
      });
      assert.equal(chunked.phase, 'SUCCEEDED');
      const cKey = opKey();
      const committed = await callDevTool(ctx.h, ctx.f, ctx.token, 'write', {
        target: ctx.target, mode: 'commit', transferId: xferId, operationKey: cKey,
      });
      assert.equal(committed.phase, 'SUCCEEDED');
      const replayed = await callDevTool(ctx.h, ctx.f, ctx.token, 'write', {
        target: ctx.target, mode: 'commit', transferId: xferId, operationKey: cKey,
      });
      assert.equal(replayed.operationId, committed.operationId);
    });

    await t.test('FS-006:revision-and-rename', async () => {
      const oldRev = (await ctx.adapter.snapshot()).revision;
      const renamed = await callDevTool(ctx.h, ctx.f, ctx.token, 'rename', {
        target: ctx.target, expectedSourceRevision: oldRev, moves: [{ from: 'src/a.js', to: 'src/a-moved.js', destination: 'absent' }],
      });
      assert.equal(renamed.phase, 'SUCCEEDED');
      assert.equal(ctx.getSrc('a.js'), undefined);
      assert.ok(ctx.getSrc('a-moved.js'));
      ctx.setModel(bom.replace('p', 'P'));
      const sameSizeEdit = await callDevTool(ctx.h, ctx.f, ctx.token, 'write', {
        target: ctx.target, expectedSourceRevision: oldRev, files: [{ path: 'scratch/after-edit.txt', encoding: 'utf8', content: 'no', ifAbsent: true }],
      }, 'failure');
      assert.equal(sameSizeEdit.phase, 'REJECTED');
    });
  } finally {
    await ctx.close();
  }
});

test('OP-002/OP-005/COMPUTE-001..004 batch execution, late evidence, failure/deadline isolation and parent effects', { timeout: 60_000 }, async (t) => {
  const ctx1 = await setupControllerWorkspace({ previewHook: true });
  const c2Requests: string[] = [];
  const ctx2 = await setupControllerWorkspace({ tabRequests: c2Requests });
  try {
    let batch!: Record<string, unknown>;
    await t.test('OP-005:batch-execution', async () => {
      batch = await callDevTool(ctx1.h, ctx1.f, ctx1.token, 'batch', {
        target: ctx1.target,
        actions: [
          { tool: 'write', args: { files: [{ path: 'scratch/b0.txt', encoding: 'utf8', content: 'b0-ok', ifAbsent: true }] } },
          { tool: 'read', args: { files: [{ path: 'scratch/b0.txt', encoding: 'utf8' }] } },
          { tool: 'delete', args: { paths: [{ path: 'scratch/nonexistent.txt', ifSha256: '0'.repeat(64) }] } },
          { tool: 'write', args: { files: [{ path: 'scratch/b2-skip.txt', encoding: 'utf8', content: 'skip', ifAbsent: true }] } },
        ],
      }, 'failure');
      assert.equal(batch.phase, 'PARTIAL', JSON.stringify(batch));
      const b0 = await callDevTool(ctx1.h, ctx1.f, ctx1.token, 'read', {
        target: ctx1.target, files: [{ path: 'scratch/b0.txt', encoding: 'utf8' }, { path: 'scratch/b2-skip.txt' }],
      });
      const bFiles = payloadOf(b0).files as { content?: string; error?: unknown }[];
      assert.equal(bFiles[0]?.content, 'b0-ok');
      assert.ok(bFiles[1]?.error);
    });

    await t.test('OP-002:late-evidence-reconcile', async () => {
      const ws = (await ctx1.h.get(`${ADMIN}/workspaces/${ctx1.f.workspaceId}`)) as Record<string, unknown>;
      await ctx1.h.request(`${ADMIN}/workspaces/${ctx1.f.workspaceId}/resolve`, {
        expectedRevision: ws.revision,
        operationId: batch.operationId,
        epoch: batch.epoch,
        bindingRevision: batch.bindingRevision,
        observedRevision: 'post-partial',
        observedDigest: 'a'.repeat(64),
        evidence: 'Verified scratch/b0.txt committed',
        acknowledgeUncertainty: true,
      });
      await assert.rejects(
        ctx1.h.browser(ctx1.f, 'reply', { operationId: batch.operationId, phase: 'SUCCEEDED', result: { operationId: batch.operationId, status: 'SUCCEEDED', effectState: 'VERIFIED' } }),
        /CONFLICT|STALE_EPOCH/,
      );
      await ctx1.controller.pause();
      await ctx1.controller.attach(await ctx1.h.get(`${ADMIN}/workspaces/${ctx1.f.workspaceId}`));
    });

    await t.test('COMPUTE-001:failure-isolation', async () => {
      const timeoutRes = await callDevTool(ctx1.h, ctx1.f, ctx1.token, 'execute_js', {
        target: ctx1.target, js: 'while (true) {}', timeoutMs: 80, access: {},
      }, 'failure');
      assert.equal(timeoutRes.phase, 'REJECTED');
      const c2Read = await callDevTool(ctx2.h, ctx2.f, ctx2.token, 'read', {
        target: ctx2.target, files: [{ path: 'main.pjs', encoding: 'utf8' }],
      });
      assert.equal(c2Read.phase, 'SUCCEEDED');
    });

    await t.test('SCOPE-007:storage-proof-cost', async () => {
      c2Requests.length = 0;
      const hundred = await callDevTool(ctx2.h, ctx2.f, ctx2.token, 'execute_js', {
        target: ctx2.target,
        js: 'let n = 0; for (let i = 0; i < 100; i++) { n += (await fs.readTextFile("main.pjs")).length; } return n;',
        access: { read: ['main.pjs'], maxReads: 100 },
      });
      assert.equal(hundred.phase, 'SUCCEEDED', JSON.stringify(hundred));
      assert.equal(c2Requests.filter((p) => p === '/api/v1/tab/storage-scope').length, 0);
      assert.equal(c2Requests.filter((p) => p === '/api/v1/tab/segment').length, 1);
    });

    await t.test('COMPUTE-003:publication-receipt', async () => {
      const pub = await callDevTool(ctx2.h, ctx2.f, ctx2.token, 'execute_js', {
        target: ctx2.target,
        js: 'await fs.writeTextFile("scratch/comp-pub.txt", "computed-pub"); return "done";',
        access: { write: ['scratch/comp-pub.txt'], maxWrites: 1 },
      });
      assert.equal(pub.phase, 'SUCCEEDED', JSON.stringify(pub));
      assert.equal(pub.effectState, 'KNOWN');
      assert.deepEqual(payloadOf(pub).filesWritten, ['scratch/comp-pub.txt']);
      const rd = await callDevTool(ctx2.h, ctx2.f, ctx2.token, 'read', {
        target: ctx2.target, files: [{ path: 'scratch/comp-pub.txt', encoding: 'utf8' }],
      });
      assert.equal((payloadOf(rd).files as { content: string }[])[0]?.content, 'computed-pub');
    });

    await t.test('COMPUTE-003:parent-effects', async () => {
      const f = {
        revision: async () => 'r1',
        list: async () => ['scratch/a'],
        read: async () => utf8.encode('a'),
        writeBatch: async (writes: { path: string; bytes: Uint8Array | null }[]) => {
          if (writes.some((w) => w.path === 'scratch/from-child')) return { revision: 'r2' };
          return { revision: 'r3' };
        },
      };
      await assert.rejects(
        executeCompute({
          js: 'await fs.writeTextFile("scratch/from-child", "hi"); await tools.page_eval({ js: "return 1;" }); throw new Error("boom");',
          files: f,
          tools: { call: async () => ({ result: 1 }) },
        }),
        (e: unknown) => e instanceof ExecutionError && e.effectState === 'PARTIAL' && e.effects.length === 2,
      );
    });
  } finally {
    await ctx1.close();
    await ctx2.close();
  }
});

test('PREVIEW-002..005/FETCH-001..003 verified refresh/eval, diagnostics cursor fencing, serialized viewport and governed fetch/import', { timeout: 60_000 }, async (t) => {
  let failPostNet = false;
  const ctx = await setupControllerWorkspace({
    permissions: ['READ_SOURCE', 'WRITE_SOURCE', 'PREVIEW_CONTROL', 'PREVIEW_EXECUTE', 'FETCH_PUBLIC', 'FETCH_POST', 'CAPTURE_PREVIEW'],
    previewHook: true,
    postFetch: (async (url, init) => {
      const raw = String(url);
      if (raw === 'https://cdn.perchance.org/src.txt') {
        if (init?.method === 'POST' && failPostNet) throw new Error('NETWORK_POST_AMBIGUOUS');
        return new Response('governed-src-body', { status: 200, headers: { 'content-type': 'text/plain' } });
      }
      if (raw === 'https://perchance.org/api/getGeneratorPageData') {
        return new Response(JSON.stringify({
          generator: { id: 'g-pub', name: 'public-demo', modelText: 'm=1', outputTemplate: '<p>demo</p>', srcManifest: {} },
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      throw new Error('BLOCKED_TEST_NET:' + raw);
    }) as typeof fetch,
  });
  try {
    await t.test('PREVIEW-002:verified-refresh', async () => {
      const ref1 = await callDevTool(ctx.h, ctx.f, ctx.token, 'page_refresh', { target: ctx.target, preambleJs: 'console.log("p1");' });
      assert.equal(ref1.phase, 'SUCCEEDED', JSON.stringify(ref1));
      ctx.setMutateDuringRefresh(true);
      const conflictRef = await callDevTool(ctx.h, ctx.f, ctx.token, 'page_refresh', { target: ctx.target }, 'failure');
      assert.equal(conflictRef.phase, 'PARTIAL');
      const wsRow = await ctx.h.get(`${ADMIN}/workspaces/${ctx.f.workspaceId}`);
      await ctx.h.request(`${ADMIN}/workspaces/${ctx.f.workspaceId}/resolve`, {
        expectedRevision: wsRow.revision, operationId: conflictRef.operationId, epoch: conflictRef.epoch,
        bindingRevision: conflictRef.bindingRevision, observedRevision: 'edited', observedDigest: 'a'.repeat(64),
        evidence: 'Observed concurrent edit', acknowledgeUncertainty: true,
      });
      await ctx.controller.pause();
      await ctx.controller.attach(await ctx.h.get(`${ADMIN}/workspaces/${ctx.f.workspaceId}`));
      const ref2 = await callDevTool(ctx.h, ctx.f, ctx.token, 'page_refresh', { target: ctx.target });
      assert.equal(ref2.phase, 'SUCCEEDED');
    });

    await t.test('PREVIEW-003:eval-and-result-path', async () => {
      const evalRes = await callDevTool(ctx.h, ctx.f, ctx.token, 'page_eval', {
        target: ctx.target, js: 'return "data:text/plain;base64,ZXZhbC1vayE=";', resultPath: 'scratch/eval-out.txt',
      });
      assert.equal(evalRes.phase, 'SUCCEEDED');
    });

    await t.test('PREVIEW-005:serialized-viewport', async () => {
      const vp = await callDevTool(ctx.h, ctx.f, ctx.token, 'set_viewport_size', { target: ctx.target, width: 390, height: 844 });
      assert.equal(vp.phase, 'SUCCEEDED');
      const vpReset = await callDevTool(ctx.h, ctx.f, ctx.token, 'set_viewport_size', { target: ctx.target, reset: true });
      assert.equal(vpReset.phase, 'SUCCEEDED');
    });

    await t.test('PREVIEW-004:cursor-fencing', async () => {
      const d1 = await callDevTool(ctx.h, ctx.f, ctx.token, 'preview_diagnostics', { target: ctx.target, limit: 1 });
      assert.equal(d1.phase, 'SUCCEEDED');
      const cursor = payloadOf(d1).nextCursor as Record<string, unknown>;
      ctx.swapFrame();
      const dSwapped = await callDevTool(ctx.h, ctx.f, ctx.token, 'preview_diagnostics', { target: ctx.target, cursor }, 'failure');
      assert.equal(dSwapped.phase, 'REJECTED');
    });

    await t.test('FETCH-001:gateway-policy', async () => {
      const deniedHost = await callDevTool(ctx.h, ctx.f, ctx.token, 'fetch_url', {
        target: ctx.target, requests: [{ url: 'https://evil.example/a', path: 'scratch/no.txt', ifAbsent: true }], timeoutMs: 2000,
      }, 'failure');
      assert.equal(deniedHost.phase, 'REJECTED');
    });

    await t.test('FETCH-002:governed-src', async () => {
      const getSrc = await callDevTool(ctx.h, ctx.f, ctx.token, 'fetch_url', {
        target: ctx.target, requests: [{ url: 'https://cdn.perchance.org/src.txt', path: 'src/fetched.txt', ifAbsent: true }], timeoutMs: 3000,
      });
      assert.equal(getSrc.phase, 'SUCCEEDED');
      assert.equal(new TextDecoder().decode(ctx.getSrc('fetched.txt')), 'governed-src-body');
      failPostNet = true;
      const postKey = opKey();
      const postUnknown = await callDevTool(ctx.h, ctx.f, ctx.token, 'fetch_url', {
        target: ctx.target, operationKey: postKey,
        requests: [{ method: 'POST', url: 'https://cdn.perchance.org/src.txt', body: 'hi', path: 'scratch/post.txt', ifAbsent: true }],
        timeoutMs: 3000,
      }, 'failure');
      assert.equal(postUnknown.phase, 'UNKNOWN', JSON.stringify(postUnknown));
      assert.equal((await callDevTool(ctx.h, ctx.f, ctx.token, 'fetch_url', {
        target: ctx.target, operationKey: postKey,
        requests: [{ method: 'POST', url: 'https://cdn.perchance.org/src.txt', body: 'hi', path: 'scratch/post.txt', ifAbsent: true }],
        timeoutMs: 3000,
      }, 'failure')).operationId, postUnknown.operationId);
      const wsResolve = await ctx.h.get(`${ADMIN}/workspaces/${ctx.f.workspaceId}`);
      await ctx.h.request(`${ADMIN}/workspaces/${ctx.f.workspaceId}/resolve`, {
        expectedRevision: wsResolve.revision,
        operationId: postUnknown.operationId,
        epoch: postUnknown.epoch,
        bindingRevision: postUnknown.bindingRevision,
        observedRevision: 'post-fetch-ok',
        observedDigest: 'b'.repeat(64),
        evidence: 'Verified POST retry did not land',
        acknowledgeUncertainty: true,
      });
      await ctx.controller.pause();
      await ctx.controller.attach(await ctx.h.get(`${ADMIN}/workspaces/${ctx.f.workspaceId}`));
    });

    await t.test('FETCH-003:gateway-import', async () => {
      const genImport = await callDevTool(ctx.h, ctx.f, ctx.token, 'fetch_generator', {
        target: ctx.target, generators: [{ slug: 'public-demo' }], timeoutMs: 3000,
      });
      assert.equal(genImport.phase, 'SUCCEEDED');
      const impRead = await callDevTool(ctx.h, ctx.f, ctx.token, 'read', {
        target: ctx.target, files: [{ path: 'imports/public-demo/main.pjs', encoding: 'utf8' }],
      });
      assert.equal((payloadOf(impRead).files as { content: string }[])[0]?.content, 'm=1');
    });
  } finally {
    await ctx.close();
  }
});

test('CAP-001..004/STORE-003/STORE-004 capture fences, storage isolation, backup provenance and ZIP32 archive bounds', { timeout: 60_000 }, async (t) => {
  const ctx = await setupControllerWorkspace({ previewHook: true });
  try {
    const ref = await callDevTool(ctx.h, ctx.f, ctx.token, 'page_refresh', { target: ctx.target });
    assert.equal(ref.phase, 'SUCCEEDED');
    const noCap = await callDevTool(ctx.h, ctx.f, ctx.token, 'capture_page_image', { target: ctx.target }, 'failure');
    assert.equal(noCap.phase, 'REJECTED');
  } finally {
    await ctx.close();
  }

  const pngB64 = captureFixtures['image/png'];
  const pngBytes = Uint8Array.from(Buffer.from(pngB64, 'base64'));
  const pngSha = createHash('sha256').update(pngBytes).digest('hex');
  const capReqs: string[] = [];
  let capturedRegion: Record<string, unknown> | undefined;
  let raceDuringCapture = false;
  let swapDuringCapture = false;
  const ctxCap = await setupControllerWorkspace({
    previewHook: true,
    tabRequests: capReqs,
    capturePort: {
      capture: async ({ frame, verifyCurrent, captureAuthority }) => {
        assert.equal(frame.id, 'outputIframeEl');
        assert.ok(captureAuthority&&captureAuthority.sequence===0&&captureAuthority.expiresAt>Date.now());
        await verifyCurrent();
        if (raceDuringCapture) ctxCap.setModel('race edit mid-capture\n');
        if (swapDuringCapture) ctxCap.swapFrame();
        capturedRegion = { x: 0, y: 0, width: 2, height: 3, viewportWidth: 1024, viewportHeight: 768, scrollX: 0, scrollY: 0, dpr: 1, displayScale: 1, logicalWidth: 2, logicalHeight: 3 };
        return {
          content: [{ type: 'image', mimeType: 'image/png', data: pngB64 }],
          sha256: pngSha,
          byteLength: pngBytes.length,
          width: 2,
          height: 3,
          capturedAt: Date.now(),
          region: capturedRegion as never,
        };
      },
    },
  });
  try {
    await t.test('CAP-001:privileged-rect', async () => {
      const ref = await callDevTool(ctxCap.h, ctxCap.f, ctxCap.token, 'page_refresh', { target: ctxCap.target });
      assert.equal(ref.phase, 'SUCCEEDED');
      capReqs.length = 0;
      const capOk = await callDevTool(ctxCap.h, ctxCap.f, ctxCap.token, 'capture_page_image', { target: ctxCap.target });
      assert.equal(capOk.phase, 'SUCCEEDED', JSON.stringify(capOk));
      assert.equal(capReqs.filter((p) => p === '/api/v1/tab/segment').length, 1);
      assert.ok(capReqs.includes('/api/v1/tab/image'));
    });

    await t.test('CAP-002:pattern-exclusion', async () => {
      assert.equal(capturedRegion?.width, 2);
      assert.equal(capturedRegion?.height, 3);
      assert.notEqual(capturedRegion?.width, capturedRegion?.viewportWidth);
    });

    await t.test('CAP-002:acquisition-races', async () => {
      capReqs.length = 0;
      swapDuringCapture = false;
      raceDuringCapture = true;
      const raced = await callDevTool(ctxCap.h, ctxCap.f, ctxCap.token, 'capture_page_image', { target: ctxCap.target }, 'failure');
      assert.equal(raced.phase, 'REJECTED');
      assert.equal(capReqs.includes('/api/v1/tab/image'), false);
    });

    await t.test('CAP-002:privacy-geometry', async () => {
      const ref = await callDevTool(ctxCap.h, ctxCap.f, ctxCap.token, 'page_refresh', { target: ctxCap.target });
      assert.equal(ref.phase, 'SUCCEEDED');
      capReqs.length = 0;
      raceDuringCapture = false;
      swapDuringCapture = true;
      const frameChanged = await callDevTool(ctxCap.h, ctxCap.f, ctxCap.token, 'capture_page_image', { target: ctxCap.target }, 'failure');
      assert.equal(frameChanged.phase, 'REJECTED');
      assert.equal(capReqs.includes('/api/v1/tab/image'), false);
    });
  } finally {
    await ctxCap.close();
  }

  const store = new MemoryStore();
  await store.set('perch:installation-id', 'install-1');
  const scopeA = await resolveBindingStorage({
    workspaceId: 'wsA', installationId: 'install-1', assignmentGeneration: 1, bindingGeneration: 1, epoch: 1, generatorId: 'genA', draftId: '',
  }, () => undefined);
  const scopeB = await resolveBindingStorage({
    workspaceId: 'wsB', installationId: 'install-1', assignmentGeneration: 1, bindingGeneration: 1, epoch: 1, generatorId: 'genB', draftId: '',
  }, () => undefined);
  const bosA = new BoundObjectStore(store, scopeA, 64 * 1024 * 1024);
  const bosB = new BoundObjectStore(store, scopeB, 64 * 1024 * 1024);
  const payload = utf8.encode('shared-content-' + 'Y'.repeat(512));

  await t.test('STORE-003:no-cross-scope-dedup', async () => {
    await bosA.put('local', utf8.encode(JSON.stringify({ generation: 1, files: { 'scratch/a.txt': Buffer.from(payload).toString('base64') } })));
    await bosB.put('local', utf8.encode(JSON.stringify({ generation: 1, files: { 'scratch/b.txt': Buffer.from(payload).toString('base64') } })));
    const aKeys = (await store.list()).filter((k) => k.includes(':wsA:'));
    const bKeys = (await store.list()).filter((k) => k.includes(':wsB:'));
    assert.ok(aKeys.some((k) => k.includes(':chunk:')));
    assert.ok(bKeys.some((k) => k.includes(':chunk:')));
    assert.equal(aKeys.some((k) => bKeys.includes(k)), false);
  });

  await t.test('STORE-003:physical-limits', async () => {
    const tightStore = new MemoryStore();
    await tightStore.set('perch:installation-id', 'install-1');
    const tightBos = new BoundObjectStore(tightStore, scopeA, 2048);
    const smallObj = utf8.encode(JSON.stringify({ generation: 1, files: { 'scratch/ok.txt': Buffer.from('ok').toString('base64') } }));
    const largeObj = utf8.encode(JSON.stringify({ generation: 2, files: { 'scratch/big.txt': Buffer.from('X'.repeat(4096)).toString('base64') } }));
    await tightBos.put('local', smallObj);
    await assert.rejects(
      tightBos.put('local', largeObj),
      (e: unknown) => e instanceof Error && /^(QUOTA_EXCEEDED|LIMIT_EXCEEDED)$/.test(String((e as { code?: unknown }).code)),
    );
    const retained = JSON.parse(new TextDecoder().decode((await tightBos.get('local'))!)) as { files: Record<string, string> };
    assert.equal(retained.files['scratch/ok.txt'], Buffer.from('ok').toString('base64'));
  });

  const identity: NativeIdentity = { generatorId: 'genA', draftId: '', slug: 'genA' };
  const backupFiles = { 'main.pjs': Buffer.from('pjs').toString('base64'), 'index.html': Buffer.from('<p/>').toString('base64') };
  const rev = await snapshotRevision(identity, { 'main.pjs': utf8.encode('pjs'), 'index.html': utf8.encode('<p/>') });
  const archive = await createSourceArchive(store, identity, rev, backupFiles, scopeA);
  const decoder = new TextDecoder();

  await t.test('STORE-003:backup-provenance', async () => {
    const exactOk = await inspectSourceArchive(store, archive, 'exact-binding', scopeA);
    assert.equal(decoder.decode(exactOk.files['main.pjs']!), 'pjs');
    await assert.rejects(
      inspectSourceArchive(store, archive, 'exact-binding', scopeB),
      (e: unknown) => e instanceof Error && (e as { code?: string }).code === 'BINDING_MISMATCH',
    );
  });

  await t.test('STORE-003:source-only-import', async () => {
    const sourceOnly = await inspectSourceArchive(store, archive, 'source-only');
    assert.equal(decoder.decode(sourceOnly.files['main.pjs']!), 'pjs');
  });

  const validZip = zipSync({ 'main.txt': strToU8('ok') });
  await t.test('STORE-004:archive-bounds', async () => {
    assert.deepEqual(readSafeZip(validZip), { 'main.txt': 'ok' });
  });

  await t.test('STORE-004:archive-isolation', async () => {
    const isolatedZip = zipSync({ 'src/a.txt': strToU8('a'), 'src/b.txt': strToU8('b') });
    assert.deepEqual(readSafeZip(isolatedZip), { 'src/a.txt': 'a', 'src/b.txt': 'b' });
    assert.throws(() => readSafeZip(zipSync({ '/abs.txt': strToU8('no') })), ResourceError);
    assert.throws(() => readSafeZip(zipSync({ 'dir\\win.txt': strToU8('no') })), ResourceError);
  });

  await t.test('STORE-004:archive-invalid', async () => {
    for(let bytes=0;bytes<validZip.length;bytes++)
      assert.throws(()=>readSafeZip(validZip.subarray(0,bytes)),ResourceError);
    assert.deepEqual(readSafeZip(validZip),{'main.txt':'ok'});
    const badCrc = new Uint8Array(validZip);
    badCrc[badCrc.length - 25] = (badCrc[badCrc.length - 25] ?? 0) ^ 0xff;
    assert.throws(() => readSafeZip(badCrc), ResourceError);
    assert.throws(() => readSafeZip(zipSync({ '../escape.txt': strToU8('no') })), ResourceError);
    assert.throws(() => readSafeZip(zipSync({ 'Dup.txt': strToU8('1'), 'dup.txt': strToU8('2') })), ResourceError);
  });
});

test('UI-003/OBS-001/PERF-002..003/REL-001..002 offline console, telemetry isolation, batch savings and package checks', { timeout: 60_000 }, async (t) => {
  await t.test('UI-003:offline-resilience', async () => {
    const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'https://perchance.org/offline-ui#edit', pretendToBeVisual: true });
    const downloads: string[] = [];
    const client: ManagerClient = {
      configuration: () => ({ origin: 'https://gateway.example', paired: true, browserInstallationId: 'install' }),
      request: async () => { throw new Error('OFFLINE_GATEWAY_DOWN'); },
      health: async () => { throw new Error('OFFLINE_GATEWAY_DOWN'); },
      pair: async () => { throw new Error('OFFLINE_GATEWAY_DOWN'); },
      currentIdentity: async () => ({ generatorId: '1', slug: 'offline-ui', draftId: '' }),
      copy: async () => undefined,
      download: (name) => { downloads.push(name); },
      fetchHosts: async () => ['cdn.perchance.org'],
      setFetchHosts: async () => undefined,
      sourceBackup: async () => ({ version: 2, files: {} }),
    };
    const manager = mountManager({ document: dom.window.document, version: '0.3.0', client, synthetic: true });
    const root = dom.window.document.querySelector('[data-perch-mcp-operator]')!.shadowRoot!;
    try {
      await manager.open('Settings');
      const backupBtn = [...root.querySelectorAll('button')].find((b) => b.textContent === 'Export source backup separately');
      assert.ok(backupBtn && !backupBtn.disabled);
      backupBtn.click();
      [...root.querySelectorAll('button')].find((b) => b.textContent === 'Confirm change')?.click();
      await new Promise((r) => setTimeout(r, 30));
      assert.deepEqual(downloads, ['perch-mcp-source-backup.json']);
    } finally {
      manager.destroy();
      dom.window.close();
    }
  });

  const persistence = await mkdtemp(join(tmpdir(), 'perch-warm-sql-'));
  const h = await createCapacityHarness(1, { ...developmentFixtureFlags, CANONICAL_STORAGE_MODE: 'native', BINARY_PAYLOADS_ENABLED: 'true' }, {
    entryPoint: 'tests/fixtures/optimization-runtime.ts', persistDirectory: persistence,
  });
  try {
    assert.equal((await h.mf.dispatchFetch('https://capacity.test/live')).status, 200);
    const f = h.fixtures[0]!;
    await activateSyntheticNative(h, f);
    const c = await h.get(`${ADMIN}/agents/${f.agentId}`);
    const w = await h.get(`${ADMIN}/workspaces/${f.workspaceId}`);
    const up = await h.request(`${ADMIN}/connectors/${f.agentId}/upgrade`, {
      expectedRevision: c.revision, expectedWorkspaceRevision: w.revision, acknowledgeReauthorization: true,
    });
    const upWs = up.workspace as Record<string, unknown>;
    f.lease = await h.executionRequest('/api/v1/tab/claim', {
      workspaceId: f.workspaceId, binding: f.binding, adapterVersion: '2', tabInstanceId: 'perf-doc',
    });
    const token = await issueSyntheticToken(h, f);
    const target = `w2.${f.workspaceId}.${upWs.assignmentGeneration}.${upWs.bindingGeneration}`;
    const begin = async (tool: string, args: Record<string, unknown>) => {
      const k = opKey();
      const adm = await syntheticMcp(h, f, token, tool, { target, operationKey: k, ...args });
      assert.equal(adm.phase, 'ADMITTED');
      const opId = String(adm.operationId);
      const polled = await h.browser(f, 'poll', { waitMs: 0 });
      assert.equal((polled.operations as { operationId: string }[])[0]?.operationId, opId);
      await h.browser(f, 'reply', { operationId: opId, phase: 'RUNNING' });
      return { k, opId };
    };
    const finish = async ({ k, opId }: Awaited<ReturnType<typeof begin>>) => {
      await h.browser(f, 'reply', { operationId: opId, phase: 'SUCCEEDED', result: { operationId: opId, status: 'SUCCEEDED', effectState: 'VERIFIED' } });
      const status = await syntheticMcp(h, f, token, 'operation_status', { target, operationKey: k });
      assert.equal(status.phase, 'SUCCEEDED');
    };
    const cycle = async (tool: string, args: Record<string, unknown>) => {
      await finish(await begin(tool, args));
    };

    await t.test('PERF-002:hot-path-meters', async () => {
      const poll = () => h.browser(f, 'poll', { waitMs: 0 });
      const measure = async (name: string, maxReads: number, run: () => Promise<void>) => {
        const before = await fixtureSnapshot(h, f);
        await run();
        const { workspace } = metricDelta(before, await fixtureSnapshot(h, f));
        assert.ok(workspace && workspace.requestSqlStatements! > 0, `${name}: missing request SQL evidence`);
        assert.equal(workspace.requests, 1, `${name}: expected one metered request`);
        const reads = workspace.requestSqlReads!;
        const writes = workspace.requestSqlWrites!;
        console.log(JSON.stringify({ kind: 'native-workspace-warm-sql', name, reads, writes, maxReads, maxWrites: 0 }));
        assert.ok(reads <= maxReads, `${name}: ${reads} reads exceeds ${maxReads}`);
        assert.equal(writes, 0, `${name}: expected zero writes`);
      };
      // Complete a real request lifecycle before sampling warm paths.
      await cycle('read', { files: [{ path: 'main.pjs' }] });
      await measure('idle poll', 10, async () => {
        assert.deepEqual((await poll()).operations, []);
      });
      const running = await begin('read', { files: [{ path: 'main.pjs' }] });
      await measure('active poll', 25, async () => {
        assert.deepEqual((await poll()).operations, []);
      });
      await measure('operation status', 5, async () => {
        const status = await syntheticMcp(h, f, token, 'operation_status', { target, operationKey: running.k });
        assert.equal(status.operationId, running.opId);
        assert.equal(status.phase, 'RUNNING');
      });
      await measure('invalid lease poll', 2, async () => {
        const response = await h.wns.get(h.wns.idFromName(f.workspaceId)).fetch('https://internal/api/v1/tab/poll', {
          method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + 'x'.repeat(64) },
          body: JSON.stringify({ workspaceId: f.workspaceId, epoch: f.lease.epoch, tabInstanceId: f.lease.tabInstanceId, waitMs: 0 }),
        });
        assert.equal(response.status, 409);
      });
      await finish(running);
      await h.restart();
      const migration = await h.get(`${ADMIN}/workspaces/${f.workspaceId}/storage-migration`);
      assert.equal(migration.stage, 'NATIVE');
      await measure('idle poll after restart', 10, async () => {
        assert.deepEqual((await poll()).operations, []);
      });
    });

    await t.test('PERF-003:read-write-batching', async () => {
      const files = Array.from({ length: 10 }, (_, i) => ({ path: `scratch/f-${i}`, encoding: 'utf8', content: 'x', ifAbsent: true }));
      const s1 = await fixtureSnapshot(h, f);
      for (const file of files) await cycle('write', { files: [file] });
      const dTen = metricDelta(s1, await fixtureSnapshot(h, f));
      const s2 = await fixtureSnapshot(h, f);
      await cycle('write', { files });
      const dOne = metricDelta(s2, await fixtureSnapshot(h, f));
      const combinedSql = (sample: ReturnType<typeof metricDelta>, key: 'sqlReads' | 'sqlWrites') => {
        const [registry, workspace] = [sample.registry?.[key], sample.workspace?.[key]];
        assert.ok(Number.isSafeInteger(registry) && Number.isSafeInteger(workspace), `Missing ${key} counters`);
        return registry! + workspace!;
      };
      const savings = (key: 'sqlReads' | 'sqlWrites') => {
        const separate = combinedSql(dTen, key);
        const grouped = combinedSql(dOne, key);
        assert.ok(separate > 0 && grouped > 0, `${key}: expected work in both samples`);
        return { separate, grouped, percent: 100 * (1 - grouped / separate) };
      };
      const reads = savings('sqlReads'), writes = savings('sqlWrites');
      const targetPercent = 80;
      console.log(JSON.stringify({ kind: 'native-ten-write-batching', reads, writes, targetPercent,
        status: Math.min(reads.percent, writes.percent) >= targetPercent ? 'MET' : 'UNMET' }));
    });
  } finally {
    await h.close();
    await rm(persistence, { recursive: true, force: true });
  }

  const tempDist = await mkdtemp(join(tmpdir(), 'perch-knowledge-check-'));
  try {
    await buildAgentKnowledge(tempDist, '0.3.0', '0'.repeat(40));
    const manifest = JSON.parse(await readFile(join(tempDist, 'perch-agent-knowledge/manifest.json'), 'utf8')) as {
      entries: { path: string; sha256: string }[];
    };
    await t.test('REL-001:knowledge-package', async () => {
      assert.equal(manifest.entries.filter((e) => e.path.startsWith('skills/') && e.path.endsWith('/SKILL.md')).length, 11);
      const schemas = JSON.parse(await readFile(join(tempDist, 'perch-agent-knowledge/tool-schemas.json'), 'utf8')) as { tools: unknown[] };
      assert.equal(schemas.tools.length, 19);
    });

    await t.test('REL-001:artifact-allowlist', async () => {
      const allowed = /^(START-HERE\.md|AGENT-INSTRUCTIONS\.md|TOOL-REFERENCE\.md|tool-schemas\.json|workflows\/generator-development\.md|references\/(public-source-review|engineering)\.md|skills\/[a-z0-9-]+\/SKILL\.md)$/;
      assert.ok(manifest.entries.every((e) =>
        allowed.test(e.path) && /^[a-f0-9]{64}$/.test(e.sha256) && !/(credential|password|\.env|\.pem|\.key|\.sqlite)/i.test(e.path),
      ));
    });

    await t.test('REL-001:package-isolation', async () => {
      const bundledWorker = await build({
        entryPoints: ['apps/gateway/src/index.ts'], bundle: true, write: false, format: 'esm',
        platform: 'browser', target: 'es2022', external: ['node:*', 'cloudflare:*'],
        conditions: ['workerd', 'worker', 'browser'], mainFields: ['browser', 'module', 'main'],
      });
      const workerCode = bundledWorker.outputFiles[0]!.text;
      assert.equal(workerCode.includes('ResourceLibrary.prototype.publish'), false);
    });

    await t.test('REL-002:exact-head-qualification', async () => {
      assert.equal(capacityModel({
        source: 's', runtime: 'r', fixture: 'f',
        startup: { worker: { requests: 0, sqlReads: 0, sqlWrites: 0, kvGet: 0, kvPut: 0, kvDelete: 0, kvList: 0, alarmGet: 0, alarmSet: 0, alarmDelete: 0, alarmInvocations: 0, sqlFailures: 0, wallMs: 0, responseBytes: 0 }, registry: { requests: 0, sqlReads: 0, sqlWrites: 0, kvGet: 0, kvPut: 0, kvDelete: 0, kvList: 0, alarmGet: 0, alarmSet: 0, alarmDelete: 0, alarmInvocations: 0, sqlFailures: 0, wallMs: 0, responseBytes: 0 }, workspace: { requests: 0, sqlReads: 0, sqlWrites: 0, kvGet: 0, kvPut: 0, kvDelete: 0, kvList: 0, alarmGet: 0, alarmSet: 0, alarmDelete: 0, alarmInvocations: 0, sqlFailures: 0, wallMs: 0, responseBytes: 0 } },
        oauth: { worker: { requests: 0, sqlReads: 0, sqlWrites: 0, kvGet: 0, kvPut: 0, kvDelete: 0, kvList: 0, alarmGet: 0, alarmSet: 0, alarmDelete: 0, alarmInvocations: 0, sqlFailures: 0, wallMs: 0, responseBytes: 0 }, registry: { requests: 0, sqlReads: 0, sqlWrites: 0, kvGet: 0, kvPut: 0, kvDelete: 0, kvList: 0, alarmGet: 0, alarmSet: 0, alarmDelete: 0, alarmInvocations: 0, sqlFailures: 0, wallMs: 0, responseBytes: 0 }, workspace: { requests: 0, sqlReads: 0, sqlWrites: 0, kvGet: 0, kvPut: 0, kvDelete: 0, kvList: 0, alarmGet: 0, alarmSet: 0, alarmDelete: 0, alarmInvocations: 0, sqlFailures: 0, wallMs: 0, responseBytes: 0 } },
        rows: [
          { path: 'http-idle', history: 0, wallMs: 1, usage: { worker: { requests: 1, sqlReads: 0, sqlWrites: 0, kvGet: 0, kvPut: 0, kvDelete: 0, kvList: 0, alarmGet: 0, alarmSet: 0, alarmDelete: 0, alarmInvocations: 0, sqlFailures: 0, wallMs: 0, responseBytes: 0 }, registry: { requests: 0, sqlReads: 0, sqlWrites: 0, kvGet: 0, kvPut: 0, kvDelete: 0, kvList: 0, alarmGet: 0, alarmSet: 0, alarmDelete: 0, alarmInvocations: 0, sqlFailures: 0, wallMs: 0, responseBytes: 0 }, workspace: { requests: 1, sqlReads: 10, sqlWrites: 0, kvGet: 0, kvPut: 0, kvDelete: 0, kvList: 0, alarmGet: 0, alarmSet: 0, alarmDelete: 0, alarmInvocations: 0, sqlFailures: 0, wallMs: 0, responseBytes: 0 } } },
          { path: 'full-mcp-lifecycle', history: 0, wallMs: 1, usage: { worker: { requests: 4, sqlReads: 0, sqlWrites: 0, kvGet: 4, kvPut: 0, kvDelete: 0, kvList: 0, alarmGet: 0, alarmSet: 0, alarmDelete: 0, alarmInvocations: 0, sqlFailures: 0, wallMs: 0, responseBytes: 0 }, registry: { requests: 2, sqlReads: 12, sqlWrites: 4, kvGet: 0, kvPut: 0, kvDelete: 0, kvList: 0, alarmGet: 0, alarmSet: 0, alarmDelete: 0, alarmInvocations: 0, sqlFailures: 0, wallMs: 0, responseBytes: 0 }, workspace: { requests: 4, sqlReads: 60, sqlWrites: 20, kvGet: 0, kvPut: 0, kvDelete: 0, kvList: 0, alarmGet: 1, alarmSet: 1, alarmDelete: 0, alarmInvocations: 0, sqlFailures: 0, wallMs: 0, responseBytes: 0 } } },
        ],
      }).projections.length > 0, true);
    });
  } finally {
    await rm(tempDist, { recursive: true, force: true });
  }
});
