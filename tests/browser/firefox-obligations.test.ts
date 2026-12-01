import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import test from 'node:test';
import { createBrowserFixture } from './firefox-harness.js';

const key = () => `k2.${Date.now()}.${randomUUID()}`;

const payloadOf = (resp: { structuredContent: Record<string, unknown> }): Record<string, unknown> => {
  const outer = resp.structuredContent.data as Record<string, unknown>;
  return (outer.data && typeof outer.data === 'object' ? outer.data : outer) as Record<string, unknown>;
};

const errorCodeOf = (resp: {
  isError: boolean;
  structuredContent: Record<string, unknown>;
}): string => {
  const topErr = resp.structuredContent.error as Record<string, unknown> | undefined;
  const innerErr = (resp.structuredContent.data as Record<string, unknown> | undefined)?.error as Record<string, unknown> | undefined;
  return String((topErr ?? innerErr)?.code ?? resp.structuredContent.phase);
};

test(
  'Packaged Firefox lifecycle, activation gate, isolation, recovery export, restart persistence and revocation fencing',
  { timeout: 180_000 },
  async () => {
    const h = await createBrowserFixture();
    try {
      // 1. REL-001:manifest-and-diagnostics & SYS-001:firefox-lifecycle manifest inspection
      const meta = await h.getExtensionMeta();
      assert.equal(meta.id, 'perch-mcp@neb963.local');
      assert.equal(meta.active, true);
      assert.ok(meta.permissions.includes('storage'));
      assert.ok(meta.permissions.includes('tabs'));

      // 2. REL-001:activation-gate & UI-004 compact layout on manager.html (desktop + mobile)
      const initial = await h.evalPage<{ state: string; disabled: boolean }>(
        'return { state: document.getElementById("state").textContent, disabled: document.getElementById("activate").disabled };',
      );
      assert.match(initial.state, /^Inactive/);
      assert.equal(initial.disabled, true);

      // Partial acknowledgements (2 of 3) must keep activation disabled
      await h.evalPage('document.getElementById("ack-legacy").click(); document.getElementById("ack-effects").click();');
      assert.equal(
        await h.evalPage<boolean>('return document.getElementById("activate").disabled;'),
        true,
      );
      await h.evalPage('document.getElementById("ack-legacy").click(); document.getElementById("ack-effects").click();');

      for (const [width, height] of [[1024, 768], [390, 844]] as const) {
        await h.marionette('WebDriver:SetWindowRect', { width, height });
        const overflow = await h.evalPage<boolean>(
          'return document.documentElement.scrollWidth > window.innerWidth;',
        );
        assert.equal(overflow, false, `manager.html overflowed horizontally at ${width}x${height}`);
      }
      await h.marionette('WebDriver:SetWindowRect', { width: 1280, height: 900 });

      // Debug dump before activation must stay secret-free and exclude Library UI
      await h.evalPage('for (const d of document.querySelectorAll("details")) d.open = true;');
      const preDump = await h.getDebugDump();
      assert.ok(!preDump.includes(h.bootstrap) && !preDump.includes(h.recoverySecret));
      const mgrText = await h.evalPage<string>('return document.body.textContent || "";');
      assert.doesNotMatch(mgrText, /Create generator|Resource editor/i);

      // 3. Activate, open editor, check closed ShadowRoot & secret-free DOM (SYS-003:console-credentials)
      const act = await h.activateInManager();
      assert.match(act.activeState, /^Active/);
      await h.openEditor();
      const shadowClosed = await h.evalPage<{ closed: boolean; hasSecretInput: boolean }>(
        `const host = document.querySelector("[data-perch-mcp-operator]");
         const inputs = [...document.querySelectorAll("input, textarea")];
         return { closed: Boolean(host) && host.shadowRoot === null, hasSecretInput: inputs.length > 0 };`,
      );
      assert.equal(shadowClosed.closed, true, 'Operator console must use closed ShadowRoot');
      assert.equal(shadowClosed.hasSecretInput, false, 'Secret credentials must not live in page DOM inputs');

      await h.clickLauncherAndPair();
      await h.approvePairingInManager();
      const dev = await h.setupDevelopmentAssignment();
      await h.openEditor();
      const beforeRestart = await h.waitForConnected(15_000, dev.workspaceId);

      // Persist scratch file before restart
      const wr = await h.mcpCall(dev.connectorId, dev.accessToken, 'write', {
        target: dev.target,
        operationKey: key(),
        files: [{ path: 'scratch/persist.txt', encoding: 'utf8', content: 'survived-restart', ifAbsent: true }],
      });
      assert.equal(wr.structuredContent.phase, 'SUCCEEDED', JSON.stringify(wr));

      // 4. SYS-003:preview-message forged postMessage isolation & SYS-002:controller-editor identity check
      const refreshed = await h.mcpCall(dev.connectorId, dev.accessToken, 'page_refresh', {
        target: dev.target,
        operationKey: key(),
      });
      assert.equal(refreshed.structuredContent.phase, 'SUCCEEDED', JSON.stringify(refreshed));

      // Dispatch forged preview reply from page context; trusted eval must still return authentic result
      await h.evalPage(
        'window.postMessage({ type: "evaluateJsResponse", callerId: "forged-caller", result: "HIJACKED", error: null }, "*");',
      );
      const safeEval = await h.mcpCall(dev.connectorId, dev.accessToken, 'page_eval', {
        target: dev.target,
        operationKey: key(),
        js: 'return "authentic-eval";',
      });
      assert.equal(safeEval.structuredContent.phase, 'SUCCEEDED', JSON.stringify(safeEval));
      assert.equal(payloadOf(safeEval).result, 'authentic-eval');

      // 5. SYS-002:operator-boundary non-catalog admin tool rejection
      const adminToolCall = await h.mf.dispatchFetch(`${h.gatewayOrigin}/mcp/${dev.connectorId}`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${dev.accessToken}`,
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          'MCP-Protocol-Version': '2025-11-25',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: randomUUID(),
          method: 'tools/call',
          params: { name: 'admin_pair', arguments: {} },
        }),
      });
      const adminBody = (await adminToolCall.json()) as { error?: unknown; result?: { isError?: boolean } };
      assert.ok(Boolean(adminBody.error) || adminBody.result?.isError === true);

      // 6. Clean Firefox restart on same profile -> SYS-001:firefox-lifecycle & SCOPE-007 & SCOPE-005:recovery-export
      // Navigate away from the editor tab first so pagehide releases the prior XPI lease cleanly before process exit.
      await h.marionette('WebDriver:Navigate', { url: 'about:blank' });
      await new Promise((r) => setTimeout(r, 500));
      await h.restartBrowser();
      await h.openManager();
      const postRestartState = await h.evalPage<string>('return document.getElementById("state").textContent;');
      assert.match(postRestartState, /^Active/, 'Activation state must persist cleanly across Firefox restart');

      // Inspect & export offline recovery archive in manager.html before opening any editor tab
      await h.evalPage('for (const d of document.querySelectorAll("details")) d.open = true;');
      const inspEl = await h.marionette('WebDriver:FindElement', { using: 'id', value: 'recovery-inspect' });
      const inspRef = String(Object.values((inspEl as { value?: Record<string, string> }).value ?? inspEl)[0]);
      await h.marionette('WebDriver:ElementClick', { id: inspRef });
      let exportMsg = '';
      for (let i = 0; i < 30; i++) {
        const opts = await h.evalPage<string[]>(
          'return [...document.getElementById("recovery-scope").options].map(o => o.value).filter(Boolean);',
        );
        if (opts.length > 0) {
          await h.evalPage(
            `const sel = document.getElementById("recovery-scope");
             sel.value = ${JSON.stringify(opts[0])};
             sel.dispatchEvent(new Event("change", { bubbles: true }));`,
          );
          break;
        }
        await new Promise((r) => setTimeout(r, 100));
      }
      const expEl = await h.marionette('WebDriver:FindElement', { using: 'id', value: 'recovery-export' });
      const expRef = String(Object.values((expEl as { value?: Record<string, string> }).value ?? expEl)[0]);
      await h.marionette('WebDriver:ElementClick', { id: expRef });
      for (let i = 0; i < 30; i++) {
        exportMsg = await h.evalPage<string>('return document.getElementById("recovery-error").textContent || "";');
        if (exportMsg.includes('SHA-256:')) break;
        await new Promise((r) => setTimeout(r, 100));
      }
      assert.match(exportMsg, /Archive prepared for download\. SHA-256: [a-f0-9]{64}/);

      // Re-open editor -> extension reconnects automatically without re-pairing & retains scratch bytes
      await h.openEditor();
      const afterRestart = await h.waitForConnected(20_000, dev.workspaceId, beforeRestart.epoch + 1);
      assert.ok(afterRestart.epoch > beforeRestart.epoch);
      const readAfterRestart = await h.mcpCall(dev.connectorId, dev.accessToken, 'read', {
        target: dev.target,
        operationKey: key(),
        files: [{ path: 'scratch/persist.txt', encoding: 'utf8' }],
      });
      assert.equal(readAfterRestart.structuredContent.phase, 'SUCCEEDED', JSON.stringify(readAfterRestart));
      assert.match(JSON.stringify(payloadOf(readAfterRestart)), /survived-restart/);

      // 7. SYS-002:controller-editor — native identity mismatch must fence execution without mutating model or calling saveGenerator
      const snap = payloadOf(await h.mcpCall(dev.connectorId, dev.accessToken, 'read', {
        target: dev.target,
        operationKey: key(),
        files: [{ path: 'main.pjs' }],
      }));
      const mainSha = (snap.files as Array<{ sha256: string }>)[0]!.sha256;
      const sourceRev = String(payloadOf(refreshed).sourceRevision);
      await h.evalPage('window.app.data.generator.id = 9999;');
      const badIdentityWrite = await h.mcpCall(dev.connectorId, dev.accessToken, 'write', {
        target: dev.target,
        operationKey: key(),
        timeoutMs: 2500,
        waitMs: 3000,
        expectedSourceRevision: sourceRev,
        files: [{ path: 'main.pjs', encoding: 'utf8', content: 'tampered\n', ifSha256: mainSha }],
      });
      assert.notEqual(badIdentityWrite.structuredContent.phase, 'SUCCEEDED');
      assert.equal(await h.evalPage<number>('return window.__saveCalls;'), 0, 'Controller must never invoke native Save');
      assert.equal(await h.evalPage<string>('return window.modelTextEditor.getValue();'), 'animal\n  otter\n');
      await h.evalPage('window.app.data.generator.id = 4242;');

      // 8. Grant revocation fencing (SCOPE-007): revoked Grant blocks MCP while offline manager recovery remains accessible
      const grants = (await h.adminRequest('GET', '/api/v1/admin/grants')).items as Record<string, unknown>[];
      const grant = grants.find((g) => g.id === dev.grantId)!;
      await h.adminRequest('POST', `/api/v1/admin/grants/${dev.grantId}/revoke`, {
        expectedRevision: grant.revision,
      });
      const revokedRead = await h.mcpCall(dev.connectorId, dev.accessToken, 'read', {
        target: dev.target,
        operationKey: key(),
        files: [{ path: 'scratch/persist.txt' }],
      });
      assert.equal(errorCodeOf(revokedRead), 'REVOKED');
    } finally {
      await h.close();
    }
  },
);

test(
  'Packaged Firefox QuickJS declarations, restricted publication, budget interruption, chunked FS-005 transfer and PREVIEW-004 diagnostics/syntax/navigation',
  { timeout: 180_000 },
  async () => {
    const h = await createBrowserFixture();
    try {
      await h.activateInManager();
      await h.openEditor('https://perchance.org/fixture-gen#edit');
      await h.clickLauncherAndPair();
      await h.approvePairingInManager();

      // 1. COMPUTE-001/002: source-free COMPUTE-only grant (no READ_SOURCE, no WRITE_SOURCE)
      const pure = await h.setupDevelopmentAssignment(['COMPUTE'], { generatorId: '4242', slug: 'fixture-gen' });
      await h.openEditor('https://perchance.org/fixture-gen#edit');
      await h.waitForConnected(15_000, pure.workspaceId);

      const pureOk = await h.mcpCall(pure.connectorId, pure.accessToken, 'execute_js', {
        target: pure.target,
        operationKey: key(),
        js: 'return 6 * 7;',
        access: {},
      });
      assert.equal(pureOk.structuredContent.phase, 'SUCCEEDED', JSON.stringify(pureOk));
      assert.equal(payloadOf(pureOk).result, 42);

      const pureReadDenied = await h.mcpCall(pure.connectorId, pure.accessToken, 'execute_js', {
        target: pure.target,
        operationKey: key(),
        js: 'return await fs.readTextFile("main.pjs");',
        access: { read: ['main.pjs'] },
      });
      assert.equal(errorCodeOf(pureReadDenied), 'SCOPE_DENIED');

      // 2. COMPUTE-002: restricted write-only COMPUTE + WRITE_SOURCE (no READ_SOURCE)
      const wo = await h.setupDevelopmentAssignment(
        ['COMPUTE', 'WRITE_SOURCE'],
        { generatorId: '4343', slug: 'fixture-gen-2' },
      );
      await h.openEditor('https://perchance.org/fixture-gen-2#edit');
      await h.waitForConnected(15_000, wo.workspaceId);

      const woWrite = await h.mcpCall(wo.connectorId, wo.accessToken, 'execute_js', {
        target: wo.target,
        operationKey: key(),
        js: 'await fs.writeTextFile("scratch/wo.txt", "restricted-write-ok"); return "written";',
        access: { write: ['scratch/wo.txt'], maxWrites: 1 },
      });
      assert.equal(woWrite.structuredContent.phase, 'SUCCEEDED', JSON.stringify(woWrite));
      assert.equal(payloadOf(woWrite).result, 'written');

      const woReadDenied = await h.mcpCall(wo.connectorId, wo.accessToken, 'execute_js', {
        target: wo.target,
        operationKey: key(),
        js: 'return await fs.readTextFile("main.pjs");',
        access: { read: ['main.pjs'] },
      });
      assert.equal(errorCodeOf(woReadDenied), 'SCOPE_DENIED');

      // 3. Full Development profile on /fixture-gen-3: declarations, staged visibility/discard, OOM recovery, FS-005 & PREVIEW-004
      const dev = await h.setupDevelopmentAssignment(undefined, { generatorId: '4444', slug: 'fixture-gen-3' });
      await h.openEditor('https://perchance.org/fixture-gen-3#edit');
      await h.waitForConnected(15_000, dev.workspaceId);

      // Undeclared path & mismatched module SHA rejection (COMPUTE-002)
      const undeclared = await h.mcpCall(dev.connectorId, dev.accessToken, 'execute_js', {
        target: dev.target,
        operationKey: key(),
        js: 'return await fs.readTextFile("index.html");',
        access: { read: ['main.pjs'], maxReads: 1 },
      });
      assert.notEqual(undeclared.structuredContent.phase, 'SUCCEEDED');

      const badMod = await h.mcpCall(dev.connectorId, dev.accessToken, 'execute_js', {
        target: dev.target,
        operationKey: key(),
        js: 'return 1;',
        access: { maxReads: 1 },
        modules: [{ specifier: '@bad/mod@1.0.0', path: 'src/lib/mod.js', sha256: '0'.repeat(64) }],
      });
      assert.notEqual(badMod.structuredContent.phase, 'SUCCEEDED');

      // Staged write + read + delete visibility + kept file publication (COMPUTE-003)
      const stagedRes = await h.mcpCall(dev.connectorId, dev.accessToken, 'execute_js', {
        target: dev.target,
        operationKey: key(),
        js: `
          await fs.writeTextFile("scratch/ephemeral.txt", "temp-1");
          const seen = await fs.readTextFile("scratch/ephemeral.txt");
          await fs.deleteFile("scratch/ephemeral.txt");
          let goneAfterDelete = false;
          try { await fs.readTextFile("scratch/ephemeral.txt"); } catch { goneAfterDelete = true; }
          await fs.writeTextFile("scratch/kept.txt", "kept-1:" + seen + ":" + goneAfterDelete);
          return { seen, goneAfterDelete };
        `,
        access: {
          read: ['scratch/ephemeral.txt'],
          write: ['scratch/ephemeral.txt', 'scratch/kept.txt'],
          maxReads: 4,
          maxWrites: 4,
        },
      });
      assert.equal(stagedRes.structuredContent.phase, 'SUCCEEDED', JSON.stringify(stagedRes));
      assert.deepEqual(payloadOf(stagedRes).result, { seen: 'temp-1', goneAfterDelete: true });

      // Guest throw discards staged write cleanly (COMPUTE-003)
      const discarded = await h.mcpCall(dev.connectorId, dev.accessToken, 'execute_js', {
        target: dev.target,
        operationKey: key(),
        js: 'await fs.writeTextFile("scratch/aborted.txt", "never-publish"); throw new Error("abort-guest");',
        access: { write: ['scratch/aborted.txt'], maxWrites: 1 },
      });
      assert.notEqual(discarded.structuredContent.phase, 'SUCCEEDED');
      const verifyDiscarded = await h.mcpCall(dev.connectorId, dev.accessToken, 'read', {
        target: dev.target,
        operationKey: key(),
        files: [{ path: 'scratch/aborted.txt' }, { path: 'scratch/kept.txt', encoding: 'utf8' }],
      });
      const filesOut = payloadOf(verifyDiscarded).files as Array<Record<string, unknown>>;
      assert.ok(filesOut[0]?.error, 'Aborted guest write must not persist');
      assert.equal(filesOut[1]?.content, 'kept-1:temp-1:true');

      // Budget exhaustion (COMPUTE-004): OOM / allocation limit terminates Worker cleanly without harming subsequent calls
      const oom = await h.mcpCall(dev.connectorId, dev.accessToken, 'execute_js', {
        target: dev.target,
        operationKey: key(),
        js: 'const bag = []; while (true) bag.push(new Array(50000).fill(1));',
        timeoutMs: 4000,
        access: {},
      });
      assert.notEqual(oom.structuredContent.phase, 'SUCCEEDED');
      const afterOom = await h.mcpCall(dev.connectorId, dev.accessToken, 'execute_js', {
        target: dev.target,
        operationKey: key(),
        js: 'return 100 + 23;',
        access: {},
      });
      assert.equal(afterOom.structuredContent.phase, 'SUCCEEDED', JSON.stringify(afterOom));
      assert.equal(payloadOf(afterOom).result, 123);

      // 4. FS-005:packaged-transfer chunked write start -> chunk -> commit + readback
      const chunkBytes = 192 * 1024;
      const chunkPayload = Buffer.from('chunked-browser-' + 'Z'.repeat(chunkBytes), 'utf8');
      const chunkSha = createHash('sha256').update(chunkPayload).digest('hex');
      const start = await h.mcpCall(dev.connectorId, dev.accessToken, 'write', {
        target: dev.target,
        operationKey: key(),
        mode: 'start',
        path: 'scratch/chunked-browser.txt',
        totalBytes: chunkPayload.length,
        sha256: chunkSha,
        encoding: 'utf8',
        ifAbsent: true,
      });
      assert.equal(start.structuredContent.phase, 'SUCCEEDED', JSON.stringify(start));
      const transferId = String(payloadOf(start).transferId);
      for (const [offset, slice] of [[0, chunkPayload.subarray(0, chunkBytes)], [chunkBytes, chunkPayload.subarray(chunkBytes)]] as const) {
        const ch = await h.mcpCall(dev.connectorId, dev.accessToken, 'write', {
          target: dev.target,
          operationKey: key(),
          mode: 'chunk',
          transferId,
          offset,
          data: slice.toString('base64'),
        });
        assert.equal(ch.structuredContent.phase, 'SUCCEEDED', JSON.stringify(ch));
      }
      const committed = await h.mcpCall(dev.connectorId, dev.accessToken, 'write', {
        target: dev.target,
        operationKey: key(),
        mode: 'commit',
        transferId,
      });
      assert.equal(committed.structuredContent.phase, 'SUCCEEDED', JSON.stringify(committed));
      let reassembled = '';
      let nextCont: { unit: string; offset: number; length: number; ifSha256?: string } | undefined;
      for (let page = 0; page < 32; page++) {
        const readChunked = await h.mcpCall(dev.connectorId, dev.accessToken, 'read', {
          target: dev.target,
          operationKey: key(),
          files: [{
            path: 'scratch/chunked-browser.txt',
            encoding: 'utf8',
            ...(nextCont ? { range: { unit: nextCont.unit, offset: nextCont.offset, length: nextCont.length }, ifSha256: nextCont.ifSha256 } : {}),
          }],
        });
        assert.equal(readChunked.structuredContent.phase, 'SUCCEEDED', JSON.stringify(readChunked));
        const fileEntry = (payloadOf(readChunked).files as Array<{
          content?: string; sha256?: string; totalBytes?: number;
          next?: { unit: string; offset: number; length: number; ifSha256?: string } | null;
        }>)[0]!;
        assert.equal(fileEntry.sha256, chunkSha);
        assert.equal(fileEntry.totalBytes, chunkPayload.length);
        reassembled += fileEntry.content ?? '';
        if (!fileEntry.next) break;
        nextCont = fileEntry.next;
      }
      assert.equal(reassembled, chunkPayload.toString('utf8'));

      // 5. PREVIEW-004:packaged-diagnostics — console, runtime error, native warnings, native syntax, unavailable, navigation epoch reset
      await h.evalPage(
        `window.getEditorSyntaxErrors = () => [{ path: "main.pjs", line: 2, column: 3, message: "ff-native-syntax-error" }];`,
      );
      const diagRefresh = await h.mcpCall(dev.connectorId, dev.accessToken, 'page_refresh', {
        target: dev.target,
        operationKey: key(),
        preambleJs: 'window.codeWarningsArray = ["ff-native-warning"]; console.log("ff-diag-hello"); console.warn("ff-diag-warn");',
      });
      assert.equal(diagRefresh.structuredContent.phase, 'SUCCEEDED', JSON.stringify(diagRefresh));

      const runtimeErr = await h.mcpCall(dev.connectorId, dev.accessToken, 'page_eval', {
        target: dev.target,
        operationKey: key(),
        js: 'window.dispatchEvent(new ErrorEvent("error", { message: "ff-runtime-boom", lineno: 3, colno: 2 })); return "errored";',
      });
      assert.equal(runtimeErr.structuredContent.phase, 'SUCCEEDED', JSON.stringify(runtimeErr));

      const diag1 = await h.mcpCall(dev.connectorId, dev.accessToken, 'preview_diagnostics', {
        target: dev.target,
      });
      assert.equal(diag1.structuredContent.phase, 'SUCCEEDED', JSON.stringify(diag1));
      const d1 = payloadOf(diag1) as {
        previewEpoch: number;
        entries: Array<{ content: string; channel: string }>;
        diagnosticsAvailability: Record<string, string>;
        syntaxErrors?: unknown[];
        nextCursor: { previewEpoch: number; lastSequence: number };
      };
      assert.equal(d1.diagnosticsAvailability.console, 'captured');
      assert.equal(d1.diagnosticsAvailability.syntax, 'captured');
      const allContent = JSON.stringify(d1.entries);
      assert.match(allContent, /ff-diag-hello/);
      assert.match(allContent, /ff-diag-warn/);
      assert.match(allContent, /ff-runtime-boom/);
      assert.match(allContent, /ff-native-warning/);
      assert.match(allContent, /ff-native-syntax-error/);

      // Cursor repeat returns no duplicate entries
      const diag2 = await h.mcpCall(dev.connectorId, dev.accessToken, 'preview_diagnostics', {
        target: dev.target,
        cursor: d1.nextCursor,
      });
      assert.equal((payloadOf(diag2).entries as unknown[]).length, 0);

      // Unavailable native syntax collector reports syntax === 'unavailable', never verified clean
      await h.evalPage('delete window.getEditorSyntaxErrors;');
      const diagUnavail = await h.mcpCall(dev.connectorId, dev.accessToken, 'preview_diagnostics', {
        target: dev.target,
      });
      assert.equal((payloadOf(diagUnavail).diagnosticsAvailability as Record<string, string>).syntax, 'unavailable');

      // Frame replacement / navigation increments previewEpoch and rejects stale cursor with STALE_EPOCH
      await h.evalPage('window.__fixtureControl.swapFrame(false);');
      await new Promise((r) => setTimeout(r, 400));
      const staleDiag = await h.mcpCall(dev.connectorId, dev.accessToken, 'preview_diagnostics', {
        target: dev.target,
        cursor: d1.nextCursor,
      });
      assert.equal(errorCodeOf(staleDiag), 'STALE_EPOCH');
    } finally {
      await h.close();
    }
  },
);
