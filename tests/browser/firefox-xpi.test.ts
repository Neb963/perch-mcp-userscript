import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import test from 'node:test';
import { inflateSync } from 'node:zlib';
import { createBrowserFixture,type BrowserFixture } from './firefox-harness.js';
import { inspectCaptureImage } from '../../packages/contracts/src/capture-image.js';

/** Independently parse an encoded PNG's raw RGBA/RGB pixels using DEFLATE/zlib,
 * verifying that actual captured compositor pixels belong only to #outputIframeEl. */
function decodePngPixels(bytes: Uint8Array): { width: number; height: number; samples: Array<[number, number, number]> } {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let width = 0, height = 0, colorType = 0;
  const idat: Uint8Array[] = [];
  let offset = 8;
  while (offset + 12 <= bytes.length) {
    const len = view.getUint32(offset);
    const kind = String.fromCharCode(...bytes.subarray(offset + 4, offset + 8));
    const data = bytes.subarray(offset + 8, offset + 8 + len);
    if (kind === 'IHDR') {
      width = view.getUint32(offset + 8);
      height = view.getUint32(offset + 12);
      colorType = data[9]!;
    } else if (kind === 'IDAT') {
      idat.push(data);
    } else if (kind === 'IEND') break;
    offset += 12 + len;
  }
  const bpp = colorType === 6 ? 4 : colorType === 2 ? 3 : 0;
  assert.ok(bpp > 0 && width > 0 && height > 0, `Unsupported PNG colorType=${colorType}`);
  const raw = inflateSync(Buffer.concat(idat));
  const stride = width * bpp + 1;
  assert.equal(raw.length, stride * height);
  const scanlines = new Uint8Array(width * height * bpp);
  const paeth = (a: number, b: number, c: number) => {
    const p = a + b - c;
    const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
    return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
  };
  for (let y = 0; y < height; y++) {
    const filter = raw[y * stride]!;
    const rowOut = y * width * bpp;
    const rowIn = y * stride + 1;
    for (let x = 0; x < width * bpp; x++) {
      const val = raw[rowIn + x]!;
      const left = x >= bpp ? scanlines[rowOut + x - bpp]! : 0;
      const up = y > 0 ? scanlines[rowOut - width * bpp + x]! : 0;
      const upLeft = y > 0 && x >= bpp ? scanlines[rowOut - width * bpp + x - bpp]! : 0;
      const decoded = filter === 0 ? val : filter === 1 ? val + left : filter === 2 ? val + up
        : filter === 3 ? val + ((left + up) >> 1) : val + paeth(left, up, upLeft);
      scanlines[rowOut + x] = decoded & 0xff;
    }
  }
  const samples: Array<[number, number, number]> = [];
  const coords: Array<[number, number]> = [[0, 0], [width - 1, 0], [0, height - 1], [width - 1, height - 1], [width >> 1, height >> 1]];
  for (const [sx, sy] of coords) {
    const idx = (sy * width + sx) * bpp;
    samples.push([scanlines[idx]!, scanlines[idx + 1]!, scanlines[idx + 2]!]);
  }
  return { width, height, samples };
}

const payloadOf = (resp: { structuredContent: Record<string, unknown> }): Record<string, unknown> => {
  const outer = resp.structuredContent.data as Record<string, unknown>;
  return (outer.data && typeof outer.data === 'object' ? outer.data : outer) as Record<string, unknown>;
};

const imageOf = (resp: { content: Array<Record<string, unknown>> }, expectedMime?: string): Buffer => {
  assert.equal(resp.content.length, 2, `Expected [text, image] MCP content blocks: ${JSON.stringify(resp.content.map((c) => c.type))}`);
  assert.equal(resp.content[0]!.type, 'text');
  const img = resp.content[1]!;
  assert.equal(img.type, 'image');
  if (expectedMime) assert.equal(img.mimeType, expectedMime);
  return Buffer.from(String(img.data), 'base64');
};

const errorCodeOf = (resp: { isError: boolean; content: Array<Record<string, unknown>>; structuredContent: Record<string, unknown> }): string => {
  assert.equal(resp.content.some((c) => c.type === 'image'), false);
  const topErr = resp.structuredContent.error as Record<string, unknown> | undefined;
  const innerErr = (resp.structuredContent.data as Record<string, unknown> | undefined)?.error as Record<string, unknown> | undefined;
  if (!resp.isError) assert.equal(resp.structuredContent.phase, 'REJECTED', JSON.stringify(resp.structuredContent));
  return String((topErr ?? innerErr)?.code);
};

async function settledCall(h:BrowserFixture,scope:{connectorId:string;accessToken:string;target:string},
    tool:string,args:Record<string,unknown>){
  let result=await h.mcpCall(scope.connectorId,scope.accessToken,tool,args);
  const operationId=result.structuredContent.operationId;
  const pending=()=>['ADMITTED','DISPATCHED','RUNNING'].includes(String(result.structuredContent.phase));
  const deadline=performance.now()+25_000;
  while(pending()){
    assert.ok(typeof operationId==='string',`${tool} must identify the original admitted Operation.`);
    const remaining=Math.floor(deadline-performance.now());
    assert.ok(remaining>0,`${tool} did not settle the original Operation within the fixture deadline.`);
    result=await h.mcpCall(scope.connectorId,scope.accessToken,'operation_status',{
      target:scope.target,operationId,waitMs:Math.min(5_000,remaining),
    });
    assert.equal(result.structuredContent.operationId,operationId);
  }
  return result;
}

test('Packaged Firefox XPI activates, pairs, captures real cross-origin pixels (desktop/mobile/PNG/JPEG/WebP), runs QuickJS worker, and observes preview diagnostics', { timeout: 150_000 }, async (t) => {
  const h = await createBrowserFixture({packagedWorker:true});
  try {
    let dev!: Awaited<ReturnType<typeof h.setupDevelopmentAssignment>>;
    const call=(tool:string,args:Record<string,unknown>)=>settledCall(h,dev,tool,args);

    await t.test('SYS-003/UI-001 closed ShadowRoot isolation and native bootstrap pairing', async () => {
      const mgr = await h.activateInManager();
      assert.match(mgr.initialState, /^Inactive — activation requires owner consent/);
      assert.match(mgr.activeState, /^Active/);
      assert.doesNotMatch(mgr.debugText, new RegExp(h.bootstrap));
      assert.doesNotMatch(mgr.debugText, /https:\/\/capacity\.test/);
      assert.ok(mgr.debugText.length > 50, 'Sanitized debug JSON should render cleanly in manager.html');
      assert.match(mgr.recoveryText, /retained|Hold|scope|none|0/i);

      await h.openEditor();
      const isolation = await h.evalPage<{ present: boolean; shadowOpen: boolean }>(`
        const el = document.querySelector('[data-perch-mcp-operator]');
        return { present: Boolean(el), shadowOpen: Boolean(el && el.shadowRoot !== null) };
      `);
      assert.equal(isolation.present, true);
      assert.equal(isolation.shadowOpen, false, 'Production console ShadowRoot must remain closed to page JavaScript');

      const promptText = await h.clickLauncherAndPair();
      assert.match(promptText, /one-time bootstrap secret/);
      const approvedText = await h.approvePairingInManager();
      assert.match(approvedText, /Approved: YES/);
    });

    await t.test('ID-003/PREVIEW-002/PREVIEW-003 preview refresh aligns revisions and page_eval decodes result cleanly', async () => {
      dev = await h.setupDevelopmentAssignment();
      await h.openEditor();
      const connected = await h.waitForConnected();
      assert.equal(connected.workspaceId, dev.workspaceId);

      const statusBefore = await call('workspace_status', { target: dev.target, detail: true });
      assert.equal(statusBefore.isError, false);
      assert.equal((statusBefore.structuredContent.capabilities as Record<string, Record<string, unknown>>).capture?.availability, 'UNQUALIFIED');
      assert.equal((statusBefore.structuredContent.capabilities as Record<string, Record<string, unknown>>).compute?.availability, 'UNQUALIFIED');

      const probeRead = await call('read', {
        target: dev.target,
        operationKey: `k2.${Date.now()}.${randomUUID()}`,
        files: [{ path: 'main.pjs' }],
      });
      assert.equal(probeRead.isError, false, JSON.stringify(probeRead));
      assert.equal(probeRead.structuredContent.phase, 'SUCCEEDED', `read failed: ${JSON.stringify(probeRead)}`);

      const info = await call('generator_info', { target: dev.target });
      assert.equal((payloadOf(info).savedRevision as { verified: boolean }).verified, false);

      const refreshed = await call('page_refresh', {
        target: dev.target,
        operationKey: `k2.${Date.now()}.${randomUUID()}`,
        preambleJs: 'console.log("firefox-preview-ready"); window.__fxError = () => { console.error("fixture-err"); };',
      });
      assert.equal(refreshed.isError, false, JSON.stringify(refreshed));
      if (refreshed.structuredContent.phase !== 'SUCCEEDED') {
        assert.fail(`page_refresh=${JSON.stringify(refreshed)} console=${JSON.stringify(await h.getBrowserConsoleErrors())}`);
      }
      assert.equal(payloadOf(refreshed).previewRevision, payloadOf(refreshed).sourceRevision);

      const evaluated = await call('page_eval', {
        target: dev.target,
        operationKey: `k2.${Date.now()}.${randomUUID()}`,
        js: 'window.__fxError(); return 21 * 2;',
      });
      assert.equal(evaluated.isError, false, JSON.stringify(evaluated));
      assert.equal(payloadOf(evaluated).result, 42);

      const diag = await call('preview_diagnostics', {
        target: dev.target,
      });
      assert.equal(diag.isError, false, JSON.stringify(diag));
      const diagData = payloadOf(diag);
      assert.match(JSON.stringify(diagData.entries), /firefox-preview-ready/);
      assert.match(JSON.stringify(diagData.entries), /fixture-err/);
      assert.equal((diagData.diagnosticsAvailability as Record<string, unknown>).syntax, 'unavailable');

      await h.evalPage('window.__fixtureControl.setModel("edited-unrefreshed\\n");');
      const staleCapture = await call('capture_page_image', {
        target: dev.target,
        expectedPreviewRevision: String(payloadOf(refreshed).previewRevision),
      });
      assert.equal(staleCapture.structuredContent.phase,'REJECTED');
      assert.equal(errorCodeOf(staleCapture),'STALE_REVISION');
      await h.evalPage('window.__fixtureControl.setModel("animal\\n  otter\\n");');
      const reRefreshed = await call('page_refresh', {
        target: dev.target,
        operationKey: `k2.${Date.now()}.${randomUUID()}`,
      });
      assert.equal(reRefreshed.structuredContent.phase, 'SUCCEEDED', JSON.stringify(reRefreshed));
    });

    await t.test('CAP-001 privileged capture acquires bound cross-origin compositor PNG and updates live rollout', async () => {
      const capturePng = await call('capture_page_image', {
        target: dev.target,
        format: 'png',
      });
      assert.equal(capturePng.isError, false, JSON.stringify(capturePng));
      const pngBytes = imageOf(capturePng, 'image/png');
      const pngDecoded = decodePngPixels(pngBytes);
      assert.equal(pngDecoded.width, 320);
      assert.equal(pngDecoded.height, 240);
      for (const [r, g, b] of pngDecoded.samples) {
        assert.ok(r < 30 && g > 150 && b > 60 && b < 120, `Expected #0ab45a green preview pixel, got rgb(${r},${g},${b})`);
      }
      const pngData = payloadOf(capturePng);
      assert.equal(pngData.width, 320);
      assert.equal(pngData.height, 240);
      assert.equal(pngData.sha256, createHash('sha256').update(pngBytes).digest('hex'));

      let actualPixelCapture: unknown;
      for (let i = 0; i < 30; i++) {
        const stateAfterCapture = await h.adminRequest('GET', '/api/v1/admin/state');
        actualPixelCapture = (stateAfterCapture.rollout as Record<string, unknown>).actualPixelCapture;
        if (actualPixelCapture === 'READY') break;
        await new Promise((r) => setTimeout(r, 100));
      }
      assert.equal(actualPixelCapture, 'READY');
    });

    await t.test('CAP-003 compositor JPEG and WebP encoding preserve valid codec bytes and dimensions', async () => {
      for (const [format, mime] of [['jpeg', 'image/jpeg'], ['webp', 'image/webp']] as const) {
        const capFmt = await call('capture_page_image', {
          target: dev.target,
          format,
          quality: 0.85,
        });
        assert.equal(capFmt.isError, false, JSON.stringify(capFmt));
        assert.equal(capFmt.structuredContent.phase, 'SUCCEEDED', `${format} capture failed: ${JSON.stringify(capFmt)} console=${JSON.stringify(await h.getBrowserConsoleErrors())}`);
        const rawFmt = imageOf(capFmt, mime);
        assert.deepEqual(inspectCaptureImage(rawFmt, mime), { width: 320, height: 240 });
      }
    });

    await t.test('PREVIEW-005/CAP-002 mobile 390x844 and desktop 1024x768 viewports scale, clip and restore geometry safely', async () => {
      for (const [vw, vh] of [[390, 844], [1024, 768]] as const) {
        const resized = await call('set_viewport_size', {
          target: dev.target,
          operationKey: `k2.${Date.now()}.${randomUUID()}`,
          width: vw,
          height: vh,
        });
        assert.equal(resized.isError, false, JSON.stringify(resized));
        const resizedData = payloadOf(resized);
        assert.equal(resizedData.width, vw);
        assert.equal(resizedData.height, vh);
        if (vw === 390) {
          const refreshed = await call('page_refresh', {
            target: dev.target,
            operationKey: `k2.${Date.now()}.${randomUUID()}`,
          });
          assert.equal(refreshed.structuredContent.phase, 'SUCCEEDED', JSON.stringify(refreshed));
          assert.equal(await h.evalPage('return document.querySelector("#outputIframeEl").style.width;'), '390px');
        }

        const capScaled = await call('capture_page_image', {
          target: dev.target,
          format: 'png',
        });
        assert.equal(capScaled.isError, false, `${vw}x${vh} scaled capture failed: ${JSON.stringify(capScaled)}`);
        const scaledPng = decodePngPixels(imageOf(capScaled, 'image/png'));
        for (const [r, g, b] of scaledPng.samples) {
          assert.ok(r < 30 && g > 150 && b < 120, `Scaled ${vw}x${vh} leaked non-preview pixel rgb(${r},${g},${b})`);
        }
        const meta = payloadOf(capScaled);
        assert.deepEqual(meta.logicalViewport, { width: vw, height: vh });
        assert.ok(typeof meta.displayScale === 'number' && meta.displayScale > 0 && meta.displayScale <= 1);
      }
      const reset=await call('set_viewport_size', {
        target: dev.target,
        operationKey: `k2.${Date.now()}.${randomUUID()}`,
        reset: true,
      });
      assert.equal(reset.structuredContent.phase,'SUCCEEDED');

      await h.evalPage('window.__fixtureControl.addOverlay(true);');
      const overlayDenied = await call('capture_page_image', { target: dev.target });
      assert.equal(errorCodeOf(overlayDenied), 'CAPTURE_DENIED');
      await h.evalPage('window.__fixtureControl.addOverlay(false);');

      await h.evalPage('window.__fixtureControl.clipFrame(true);');
      const clipDenied = await call('capture_page_image', { target: dev.target });
      assert.equal(errorCodeOf(clipDenied), 'CAPTURE_DENIED');
      await h.evalPage('window.__fixtureControl.clipFrame(false);');
    });

    await t.test('COMPUTE-001 packaged QuickJS compute-worker executes under Firefox CSP, blocks ambient globals and interrupts infinite loop', async () => {
      const computeReadWrite = await call('execute_js', {
        target: dev.target,
        operationKey: `k2.${Date.now()}.${randomUUID()}`,
        js: `
          const mod = await import("@fixture/mod@1.0.0");
          const pjs = await fs.readTextFile("main.pjs");
          const ambient = [typeof window, typeof document, typeof fetch, typeof browser];
          await fs.writeTextFile("scratch/browser-proof.txt", pjs.trim() + ":" + mod.value);
          return { value: mod.value * 2, ambient };
        `,
        timeoutMs: 10000,
        access: { read: ['main.pjs'], write: ['scratch/browser-proof.txt'], maxReads: 2, maxWrites: 1 },
        modules: [{
          specifier: '@fixture/mod@1.0.0',
          path: 'src/lib/mod.js',
          sha256: createHash('sha256').update('export const value = 21;\n').digest('hex'),
        }],
      });
      assert.equal(computeReadWrite.isError, false, JSON.stringify(computeReadWrite));
      assert.equal(computeReadWrite.structuredContent.phase, 'SUCCEEDED', `computeReadWrite=${JSON.stringify(computeReadWrite)} console=${JSON.stringify(await h.getBrowserConsoleErrors())}`);
      const computeData = payloadOf(computeReadWrite);
      assert.deepEqual(computeData.result, { value: 42, ambient: ['undefined', 'undefined', 'undefined', 'undefined'] });

      const verifyWritten = await call('read', {
        target: dev.target,
        operationKey: `k2.${Date.now()}.${randomUUID()}`,
        files: [{ path: 'scratch/browser-proof.txt' }],
      });
      assert.equal(verifyWritten.isError, false, JSON.stringify(verifyWritten));
      assert.match(JSON.stringify(payloadOf(verifyWritten)), /animal.*otter.*:21/);

      // Give the parent time to deliver the QuickJS watchdog's own receipt.
      // The parent Operation deadline independently fences delivery.
      const computeTimeout = await call('batch', {
        target: dev.target,
        operationKey: `k2.${Date.now()}.${randomUUID()}`,
        timeoutMs: 15000,
        actions: [{tool:'execute_js',args:{js:'while (true) {}',timeoutMs:1500,access:{}}}],
      });
      assert.equal(computeTimeout.structuredContent.phase,'REJECTED');
      assert.equal(computeTimeout.structuredContent.effectState,'NONE');
      const steps=payloadOf(computeTimeout).steps as Array<{index:number;status:string;effectState:string;code:string}>;
      assert.equal(steps.length,1);
      assert.equal(steps[0]?.index,0);
      assert.equal(steps[0]?.status,'REJECTED');
      assert.equal(steps[0]?.effectState,'NONE');
      assert.equal(steps[0]?.code,'TIMEOUT');
    });
  } finally {
    await h.close();
  }
});

test('Packaged Firefox XPI HiDPI DPR=2 capture preserves exact preview pixels and reports DPR=2', { timeout: 90_000 }, async () => {
  const h = await createBrowserFixture({ packagedWorker:true,devPixelsPerPx: '2.0' });
  try {
    await h.activateInManager();
    await h.openEditor();
    await h.clickLauncherAndPair();
    await h.approvePairingInManager();
    const dev = await h.setupDevelopmentAssignment();
    const call=(tool:string,args:Record<string,unknown>)=>settledCall(h,dev,tool,args);
    await h.openEditor();
    await h.waitForConnected();

    const pr2 = await call('page_refresh', {
      target: dev.target,
      operationKey: `k2.${Date.now()}.${randomUUID()}`,
    });
    assert.equal(pr2.structuredContent.phase, 'SUCCEEDED', `pr2=${JSON.stringify(pr2)} console=${JSON.stringify(await h.getBrowserConsoleErrors())}`);
    const cap = await call('capture_page_image', {
      target: dev.target,
      format: 'png',
    });
    assert.equal(cap.isError, false, JSON.stringify(cap));
    const data = payloadOf(cap);
    assert.equal(data.devicePixelRatio, 2, `cap=${JSON.stringify(cap)} console=${JSON.stringify(await h.getBrowserConsoleErrors())}`);
    const decoded = decodePngPixels(imageOf(cap, 'image/png'));
    assert.equal(decoded.width, 320);
    assert.equal(decoded.height, 240);
    for (const [r, g, b] of decoded.samples) {
      assert.ok(r < 30 && g > 150 && b < 120, `HiDPI capture leaked non-preview pixel rgb(${r},${g},${b})`);
    }
  } finally {
    await h.close();
  }
});
