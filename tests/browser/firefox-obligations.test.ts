import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import test from 'node:test';
import { createBrowserFixture, type BrowserFixture } from './firefox-harness.js';
import { sha256, verifyHistoricalDownload } from './historical-archive.js';

const key = () => `k2.${Date.now()}.${randomUUID()}`;

async function observeReceipt(h:BrowserFixture,connectorId:string,accessToken:string,tool:string,args:Record<string,unknown>){
  let reply=await h.mcpCall(connectorId,accessToken,tool,args);
  const operationId=reply.structuredContent.operationId;
  for(let attempt=0;attempt<5&&['ADMITTED','DISPATCHED','RUNNING'].includes(String(reply.structuredContent.phase));attempt++){
    assert.ok(typeof operationId==='string'&&typeof args.operationKey==='string'&&typeof args.target==='string');
    reply=await h.mcpCall(connectorId,accessToken,'operation_status',{
      target:args.target,operationKey:args.operationKey,waitMs:5000,
    });
    assert.equal(reply.structuredContent.operationId,operationId);
  }
  assert.ok(!['ADMITTED','DISPATCHED','RUNNING'].includes(String(reply.structuredContent.phase)),JSON.stringify(reply));
  return reply;
}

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
  { timeout: 210_000 },
  async (t) => {
    const h = await createBrowserFixture({ packagedWorker: true });
    try {
      let dev!: Awaited<ReturnType<typeof h.setupDevelopmentAssignment>>;
      let beforeRestart!: { workspaceId: string; epoch: number };
      let refreshed!: Awaited<ReturnType<typeof h.mcpCall>>;
      let writtenOperationId!: string;

      await t.test('REL-001/OBS-001 manifest declares bounded permissions, non-auto-activation and sanitized diagnostics', async () => {
        const meta = await h.getExtensionMeta();
        assert.equal(meta.id, 'perch-mcp@neb963.local');
        assert.equal(meta.active, true);
        assert.ok(meta.permissions.includes('storage'));
        assert.ok(meta.permissions.includes('tabs'));

        const activation = () => h.evalPage<{ state: string; disabled: boolean }>(
          'return { state: document.getElementById("state").textContent, disabled: document.getElementById("activate").disabled };',
        );
        let initial=await activation();
        const deadline=Date.now()+5000;
        while(initial.state==='Unavailable — runtime not verified'&&Date.now()<deadline){
          await new Promise(resolve=>setTimeout(resolve,100));
          initial=await activation();
        }
        assert.match(initial.state, /^Inactive/);
        assert.equal(initial.disabled, true);

        await h.evalPage('document.getElementById("ack-legacy").click(); document.getElementById("ack-effects").click();');
        assert.equal(
          await h.evalPage<boolean>('return document.getElementById("activate").disabled;'),
          true,
        );
        await h.evalPage('document.getElementById("ack-legacy").click(); document.getElementById("ack-effects").click();');

        await h.evalPage('for (const d of document.querySelectorAll("details")) d.open = true;');
        const preDump = await h.getDebugDump();
        assert.ok(!preDump.includes(h.bootstrap) && !preDump.includes(h.recoverySecret));
        const mgrText = await h.evalPage<string>('return document.body.textContent || "";');
        assert.doesNotMatch(mgrText, /Create generator|Resource editor/i);
      });

      await t.test('UI-004/STORE-004 packaged manager layout keeps zero overflow across viewports without Library panes', async () => {
        for (const [width, height] of [[1024, 768], [390, 844]] as const) {
          await h.marionette('WebDriver:SetWindowRect', { width, height });
          const layout = await h.evalPage<{ overflow: boolean; text: string }>(
            'return { overflow: document.documentElement.scrollWidth > window.innerWidth, text: document.body.textContent || "" };',
          );
          assert.equal(layout.overflow, false, `manager.html overflowed horizontally at ${width}x${height}`);
          assert.doesNotMatch(layout.text, /\bResource Library\b|\bManage Resources\b/i);
        }
        await h.marionette('WebDriver:SetWindowRect', { width: 1280, height: 900 });
      });

      await t.test('AUTH-008/SYS-003/PREVIEW-001/SYS-002 page origin blocks pairing/admin routes, closed ShadowRoot isolates console and forged postMessage is rejected', async () => {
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

        const pagePairBlocked = await h.evalPage<boolean>(
          `return fetch(${JSON.stringify(h.gatewayOrigin + '/api/v1/admin/pair')}, {
             method: 'POST', headers: { 'Content-Type': 'application/json' },
             body: JSON.stringify({ bootstrapSecret: 'invalid', origin: ${JSON.stringify(h.gatewayOrigin)} }),
           }).then(r => !r.ok, () => true);`,
        );
        assert.equal(pagePairBlocked, true, 'External page origin must not complete gateway pairing');

        await h.clickLauncherAndPair();
        await h.approvePairingInManager();
        dev = await h.setupDevelopmentAssignment();
        await h.openEditor();
        beforeRestart = await h.waitForConnected(15_000, dev.workspaceId);

        const writeKey = key();
        let wr = await h.mcpCall(dev.connectorId, dev.accessToken, 'write', {
          target: dev.target,
          operationKey: writeKey,
          files: [{ path: 'scratch/persist.txt', encoding: 'utf8', content: 'survived-restart', ifAbsent: true }],
        });
        const operationId = wr.structuredContent.operationId;
        for (let poll = 0; poll < 3 && ['ADMITTED', 'DISPATCHED', 'RUNNING'].includes(String(wr.structuredContent.phase)); poll++) {
          wr = await h.mcpCall(dev.connectorId, dev.accessToken, 'operation_status', {
            target: dev.target, operationKey: writeKey, waitMs: 5000,
          });
          assert.equal(wr.structuredContent.operationId, operationId);
        }
        assert.equal(wr.structuredContent.phase, 'SUCCEEDED', JSON.stringify(wr));
        assert.ok(typeof operationId === 'string');
        writtenOperationId=operationId;

        refreshed = await h.mcpCall(dev.connectorId, dev.accessToken, 'page_refresh', {
          target: dev.target,
          operationKey: key(),
        });
        assert.equal(refreshed.structuredContent.phase, 'SUCCEEDED', JSON.stringify(refreshed));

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
      });

      await t.test('SYS-001/SCOPE-005/SCOPE-007/FS-007/STORE-003/UI-003 restart retains storage, exports historical evidence and fences competing dual writer', async () => {
        const wsListBefore = (await h.adminRequest('GET', '/api/v1/admin/workspaces')).items as Record<string, unknown>[];
        const wsBefore = wsListBefore.find((w) => w.id === dev.workspaceId)!;
        const firstTabHandle = String((await h.marionette('WebDriver:GetWindowHandle')).value);
        const createdTab = (await h.marionette('WebDriver:NewWindow', { type: 'tab' })) as { handle?: string; value?: { handle?: string } };
        const tab2 = String(createdTab.handle ?? createdTab.value?.handle);
        await h.marionette('WebDriver:SwitchToWindow', { handle: tab2 });
        await h.marionette('WebDriver:Navigate', { url: 'https://perchance.org/fixture-gen#edit' });
        await new Promise((r) => setTimeout(r, 900));
        const wsListDual = (await h.adminRequest('GET', '/api/v1/admin/workspaces')).items as Record<string, unknown>[];
        const wsDual = wsListDual.find((w) => w.id === dev.workspaceId)!;
        assert.equal(wsDual.epoch, wsBefore.epoch, 'Competing second tab must not steal active bound lease');
        await h.marionette('WebDriver:CloseWindow');
        await h.marionette('WebDriver:SwitchToWindow', { handle: firstTabHandle });

        await h.marionette('WebDriver:Navigate', { url: 'about:blank' });
        await new Promise((r) => setTimeout(r, 500));
        await h.restartBrowser();
        await h.openManager();
        const postRestartState = await h.evalPage<string>('return document.getElementById("state").textContent;');
        assert.match(postRestartState, /^Active/, 'Activation state must persist cleanly across Firefox restart');

        await h.evalPage('for (const d of document.querySelectorAll("details")) d.open = true;');
        const inspEl = await h.marionette('WebDriver:FindElement', { using: 'id', value: 'recovery-inspect' });
        const inspRef = String(Object.values((inspEl as { value?: Record<string, string> }).value ?? inspEl)[0]);
        await h.marionette('WebDriver:ElementClick', { id: inspRef });
        let scopeId: string | undefined;
        for (let i = 0; i < 30; i++) {
          const opts = await h.evalPage<{ id: string; label: string }[]>(
            'return [...document.getElementById("recovery-scope").options].map(o => ({ id: o.value, label: o.textContent }));',
          );
          scopeId = opts.find(o => o.label.startsWith(dev.workspaceId + ' / ') &&
            o.label.includes(` / E${beforeRestart.epoch} / `))?.id;
          if (scopeId) {
            await h.evalPage(
              `const sel = document.getElementById("recovery-scope");
               sel.value = ${JSON.stringify(scopeId)};
               sel.dispatchEvent(new Event("change", { bubbles: true }));`,
            );
            break;
          }
          await new Promise((r) => setTimeout(r, 100));
        }
        assert.ok(scopeId && /^[a-f0-9]{64}$/.test(scopeId), 'The original Workspace Epoch must be selectable.');
        const expEl = await h.marionette('WebDriver:FindElement', { using: 'id', value: 'recovery-export' });
        const expRef = String(Object.values((expEl as { value?: Record<string, string> }).value ?? expEl)[0]);
        await h.marionette('WebDriver:ElementClick', { id: expRef });
        const download = await h.readDownload(`perch-historical-${scopeId.slice(0, 16)}.json`);
        const exportMsg = await h.evalPage<string>('return document.getElementById("recovery-error").textContent || "";');
        const announcedDigest = /SHA-256: ([a-f0-9]{64})$/.exec(exportMsg)?.[1];
        const installationId = h.getPairing()?.browserInstallationId;
        assert.ok(announcedDigest && installationId);
        const expected = { scopeId, installationId, workspaceId: dev.workspaceId, epoch: beforeRestart.epoch,
          operationId: writtenOperationId, path: 'scratch/persist.txt', contents: 'survived-restart' };
        const archive = verifyHistoricalDownload(download, announcedDigest, expected);
        assert.throws(() => verifyHistoricalDownload(Buffer.from(exportMsg), announcedDigest, expected), /Downloaded bytes/);
        const tampered = structuredClone(archive);
        const chunk = tampered.records.find(record => record.key.includes(':chunk:'));
        assert.ok(chunk);
        chunk.row = 'AA==';
        chunk.sha256 = sha256(JSON.stringify(chunk.row));
        const badChunk = Buffer.from(JSON.stringify(tampered));
        assert.throws(() => verifyHistoricalDownload(badChunk, sha256(badChunk), expected), /chunk/i);
        const missing = { ...archive, records: archive.records.filter(record => !record.key.endsWith(':operation:' + writtenOperationId)) };
        const missingEvidence = Buffer.from(JSON.stringify(missing));
        assert.throws(() => verifyHistoricalDownload(missingEvidence, sha256(missingEvidence), expected), /exact write operation evidence/);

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
      });

      await t.test('FS-006/SYS-002/SAVE-001/SAVE-002 readiness guards, identity mismatch and Save gate fail closed without mutating draft or invoking saveGenerator', async () => {
        const snap = payloadOf(await h.mcpCall(dev.connectorId, dev.accessToken, 'read', {
          target: dev.target,
          operationKey: key(),
          files: [{ path: 'main.pjs' }],
        }));
        const mainSha = (snap.files as Array<{ sha256: string }>)[0]!.sha256;
        const sourceRev = String(payloadOf(refreshed).sourceRevision);

        await h.evalPage('window.__blockerWoken = 0; window.__generatorAiMutationBlock = () => { window.__blockerWoken++; }; window.modelTextEditor.state.readOnly = true;');
        const readOnlyWrite = await h.mcpCall(dev.connectorId, dev.accessToken, 'write', {
          target: dev.target,
          operationKey: key(),
          timeoutMs: 2500,
          waitMs: 3000,
          expectedSourceRevision: sourceRev,
          files: [{ path: 'main.pjs', encoding: 'utf8', content: 'readonly-blocked\n', ifSha256: mainSha }],
        });
        assert.notEqual(readOnlyWrite.structuredContent.phase, 'SUCCEEDED');
        assert.equal(await h.evalPage<number>('return window.__blockerWoken;'), 0);
        assert.equal(await h.evalPage<string>('return window.modelTextEditor.getValue();'), 'animal\n  otter\n');
        await h.evalPage('window.modelTextEditor.state.readOnly = false;');

        const saveGate = await h.mcpCall(dev.connectorId, dev.accessToken, 'save_generator', {
          target: dev.target,
          operationKey: key(),
          intendedSourceRevision: sourceRev,
          expectedSavedRevision: '0'.repeat(64),
        });
        assert.notEqual(saveGate.structuredContent.phase, 'SUCCEEDED');
        assert.equal(await h.evalPage<number>('return window.__saveCalls;'), 0);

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
      });

      await t.test('AUTH-003/SCOPE-006/UI-002 revoked Grant fences MCP effects and unload navigation releases lease cleanly', async () => {
        await h.openEditor();
        const recoveryPath=`/api/v1/admin/workspaces/${dev.workspaceId}/recovery`;
        const lease=(row:Record<string,unknown>)=>{
          assert.equal(row.schemaVersion,1);
          assert.equal(row.workspaceId,dev.workspaceId);
          assert.ok(Object.hasOwn(row,'activeLease'),'Recovery must return the authoritative lease field.');
          if(row.activeLease===null)return null;
          const current=row.activeLease as {epoch:number;bindingRevision:number;expiresAt:number}|undefined;
          assert.ok(current&&Number.isSafeInteger(current.epoch)&&Number.isSafeInteger(current.bindingRevision)&&
            Number.isSafeInteger(current.expiresAt));
          return current;
        };
        const connectDeadline=Date.now()+15_000;
        let before=await h.adminRequest('GET',recoveryPath);
        let original=lease(before);
        while(original===null&&Date.now()<connectDeadline){
          await new Promise(resolve=>setTimeout(resolve,100));
          before=await h.adminRequest('GET',recoveryPath);
          original=lease(before);
        }
        assert.ok(original,'The Workspace must acquire a live lease before navigation.');
        const connected=await h.waitForConnected(15_000,dev.workspaceId,original.epoch);
        assert.equal(original.epoch,connected.epoch);
        assert.ok(original.expiresAt>Date.now()+10_000,'The lease must outlive the unload observation window.');
        const {activeLease:_,...missing}=before;
        assert.throws(()=>lease(missing),/authoritative lease field/);
        await h.marionette('WebDriver:Navigate', { url: 'about:blank' });
        const deadline=Date.now()+5000;
        let current=lease(await h.adminRequest('GET',recoveryPath));
        while(current!==null&&Date.now()<deadline){
          await new Promise(resolve=>setTimeout(resolve,100));
          current=lease(await h.adminRequest('GET',recoveryPath));
        }
        assert.equal(current,null,'Unload must release the original Workspace lease.');

        await h.openEditor('https://perchance.org/fixture-gen#edit');
        await h.waitForConnected(15_000,dev.workspaceId,original.epoch+1);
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
      });
    } finally {
      await h.close();
    }
  },
);

test(
  'Packaged Firefox QuickJS declarations, restricted publication, budget interruption, chunked FS-005 transfer and PREVIEW-004 diagnostics/syntax/navigation',
  { timeout: 360_000 },
  async (t) => {
    const h = await createBrowserFixture({packagedWorker:true});
    try {
      await h.activateInManager();
      await h.openEditor('https://perchance.org/fixture-gen#edit');
      await h.clickLauncherAndPair();
      await h.approvePairingInManager();

      let dev!: Awaited<ReturnType<typeof h.setupDevelopmentAssignment>>;

      await t.test('COMPUTE-002 QuickJS enforces source-free compute, write-only compute, undeclared paths and pinned module digests', async () => {
        const pure = await h.setupDevelopmentAssignment(['COMPUTE'], { generatorId: '4242', slug: 'fixture-gen' });
        await h.openEditor('https://perchance.org/fixture-gen#edit');
        await h.waitForConnected(15_000, pure.workspaceId);

        const pureOk = await observeReceipt(h, pure.connectorId, pure.accessToken, 'execute_js', {
          target: pure.target,
          operationKey: key(),
          js: 'return 6 * 7;',
          access: {},
        });
        assert.equal(pureOk.structuredContent.phase, 'SUCCEEDED', JSON.stringify(pureOk));
        assert.equal(payloadOf(pureOk).result, 42);

        const pureReadDenied = await observeReceipt(h, pure.connectorId, pure.accessToken, 'execute_js', {
          target: pure.target,
          operationKey: key(),
          js: 'return await fs.readTextFile("main.pjs");',
          access: { read: ['main.pjs'] },
        });
        assert.equal(errorCodeOf(pureReadDenied), 'SCOPE_DENIED');

        const wo = await h.setupDevelopmentAssignment(
          ['COMPUTE', 'WRITE_SOURCE', 'PREVIEW_CONTROL', 'PREVIEW_EXECUTE'],
          { generatorId: '4343', slug: 'fixture-gen-2' },
        );
        await h.openEditor('https://perchance.org/fixture-gen-2#edit');
        await h.waitForConnected(15_000, wo.workspaceId);

        const woWrite = await observeReceipt(h, wo.connectorId, wo.accessToken, 'execute_js', {
          target: wo.target,
          operationKey: key(),
          js: 'await fs.writeTextFile("scratch/wo.txt", "restricted-write-ok"); return "written";',
          access: { write: ['scratch/wo.txt'], maxWrites: 1 },
        });
        assert.equal(woWrite.structuredContent.phase, 'SUCCEEDED', JSON.stringify(woWrite));
        assert.equal(payloadOf(woWrite).result, 'written');

        const woReadDenied = await observeReceipt(h, wo.connectorId, wo.accessToken, 'execute_js', {
          target: wo.target,
          operationKey: key(),
          js: 'return await fs.readTextFile("main.pjs");',
          access: { read: ['main.pjs'] },
        });
        assert.equal(errorCodeOf(woReadDenied), 'SCOPE_DENIED');

        const woRefresh = await observeReceipt(h, wo.connectorId, wo.accessToken, 'page_refresh', {
          target: wo.target,
          operationKey: key(),
        });
        assert.equal(woRefresh.structuredContent.phase, 'SUCCEEDED', JSON.stringify(woRefresh));
        const woPreview = await observeReceipt(h, wo.connectorId, wo.accessToken, 'page_eval', {
          target: wo.target,
          operationKey: key(),
          js: 'return "data:text/plain;base64,cHJldmlldw==";',
          resultPath: 'scratch/preview.txt',
        });
        assert.equal(woPreview.structuredContent.phase, 'SUCCEEDED', JSON.stringify(woPreview));
        assert.equal(payloadOf(woPreview).savedTo, 'scratch/preview.txt');

        dev = await h.setupDevelopmentAssignment(undefined, { generatorId: '4444', slug: 'fixture-gen-3' });
        await h.openEditor('https://perchance.org/fixture-gen-3#edit');
        await h.waitForConnected(15_000, dev.workspaceId);

        const undeclared = await observeReceipt(h, dev.connectorId, dev.accessToken, 'execute_js', {
          target: dev.target,
          operationKey: key(),
          js: 'return await fs.readTextFile("index.html");',
          access: { read: ['main.pjs'], maxReads: 1 },
        });
        assert.equal(undeclared.structuredContent.phase, 'REJECTED',JSON.stringify(undeclared));
        assert.equal(undeclared.structuredContent.effectState,'NONE');

        const badMod = await observeReceipt(h, dev.connectorId, dev.accessToken, 'execute_js', {
          target: dev.target,
          operationKey: key(),
          js: 'return 1;',
          access: { maxReads: 1 },
          modules: [{ specifier: '@bad/mod@1.0.0', path: 'src/lib/mod.js', sha256: '0'.repeat(64) }],
        });
        assert.equal(badMod.structuredContent.phase, 'REJECTED',JSON.stringify(badMod));
        assert.equal(badMod.structuredContent.effectState,'NONE');
      });

      await t.test('COMPUTE-003/OP-005/OP-006 QuickJS staged writes, failure discard and ordered batch preserve prior receipts', async () => {
        const stagedRes = await observeReceipt(h, dev.connectorId, dev.accessToken, 'execute_js', {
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

        const discarded = await observeReceipt(h, dev.connectorId, dev.accessToken, 'execute_js', {
          target: dev.target,
          operationKey: key(),
          js: 'await fs.writeTextFile("scratch/aborted.txt", "never-publish"); throw new Error("abort-guest");',
          access: { write: ['scratch/aborted.txt'], maxWrites: 1 },
        });
        assert.equal(discarded.structuredContent.phase, 'REJECTED',JSON.stringify(discarded));
        assert.equal(discarded.structuredContent.effectState,'NONE');

        const batchFail = await observeReceipt(h, dev.connectorId, dev.accessToken, 'batch', {
          target: dev.target,
          operationKey: key(),
          actions: [
            { tool: 'write', args: { files: [{ path: 'scratch/batch-ok.txt', encoding: 'utf8', content: 'step0-ok', ifAbsent: true }] } },
            { tool: 'read', args: { files: [{ path: 'scratch/batch-ok.txt', encoding: 'utf8' }] } },
            { tool: 'delete', args: { paths: [{ path: 'scratch/missing-step.txt', ifSha256: '0'.repeat(64) }] } },
            { tool: 'write', args: { files: [{ path: 'scratch/batch-skip.txt', encoding: 'utf8', content: 'skipped', ifAbsent: true }] } },
          ],
        });
        assert.equal(batchFail.structuredContent.phase, 'PARTIAL', JSON.stringify(batchFail));

        const verify = await observeReceipt(h, dev.connectorId, dev.accessToken, 'read', {
          target: dev.target,
          operationKey: key(),
          files: [
            { path: 'scratch/aborted.txt' },
            { path: 'scratch/kept.txt', encoding: 'utf8' },
            { path: 'scratch/batch-ok.txt', encoding: 'utf8' },
            { path: 'scratch/batch-skip.txt' },
          ],
        });
        const filesOut = payloadOf(verify).files as Array<Record<string, unknown>>;
        assert.ok(filesOut[0]?.error, 'Aborted guest write must not persist');
        assert.equal(filesOut[1]?.content, 'kept-1:temp-1:true');
        assert.equal(filesOut[2]?.content, 'step0-ok');
        assert.ok(filesOut[3]?.error, 'Step after failure must be skipped');

        const blockedByHold = await observeReceipt(h, dev.connectorId, dev.accessToken, 'write', {
          target: dev.target,
          operationKey: key(),
          files: [{ path: 'scratch/blocked.txt', encoding: 'utf8', content: 'no', ifAbsent: true }],
        });
        assert.equal(errorCodeOf(blockedByHold), 'EFFECT_UNKNOWN');

        const wsRow = ((await h.adminRequest('GET', '/api/v1/admin/workspaces')).items as Record<string, unknown>[])
          .find((item) => item.id === dev.workspaceId)!;
        await h.adminRequest('POST', `/api/v1/admin/workspaces/${dev.workspaceId}/resolve`, {
          expectedRevision: wsRow.revision,
          operationId: batchFail.structuredContent.operationId,
          epoch: batchFail.structuredContent.epoch,
          bindingRevision: batchFail.structuredContent.bindingRevision,
          observedRevision: 'post-partial-inspection',
          observedDigest: 'a'.repeat(64),
          evidence: 'Inspected committed scratch/batch-ok.txt after partial batch failure',
          acknowledgeUncertainty: true,
        });
        await h.marionette('WebDriver:Refresh');
        await h.waitForConnected(15_000, dev.workspaceId);
      });

      await t.test('COMPUTE-004/OP-003 QuickJS OOM limit interruption and controller isolation protect subsequent calls', async () => {
        const oomKey = key();
        const oom = await observeReceipt(h, dev.connectorId, dev.accessToken, 'execute_js', {
          target: dev.target,
          operationKey: oomKey,
          js: `await fs.writeTextFile('scratch/oom-must-discard.txt', 'staged only');
               const bag = [];
               try { for (let n = 0; n < 96; n++) bag.push(new Array(50000).fill(n)); }
               catch { return 'caught'; }
               return bag.length;`,
          timeoutMs: 20_000,
          access: { write: ['scratch/oom-must-discard.txt'], maxWrites: 1 },
        });
        assert.equal(errorCodeOf(oom), 'LIMIT_EXCEEDED', JSON.stringify(oom));
        assert.equal(oom.structuredContent.effectState, 'NONE');
        const files = await observeReceipt(h, dev.connectorId, dev.accessToken, 'list_files', {
          target: dev.target, operationKey: key(),
        });
        assert.equal(files.structuredContent.phase, 'SUCCEEDED');
        assert.doesNotMatch(JSON.stringify(payloadOf(files)), /oom-must-discard\.txt/);
        const afterOom = await observeReceipt(h, dev.connectorId, dev.accessToken, 'execute_js', {
          target: dev.target,
          operationKey: key(),
          js: 'return 100 + 23;',
          access: {},
        });
        assert.equal(afterOom.structuredContent.phase, 'SUCCEEDED', JSON.stringify(afterOom));
        assert.equal(payloadOf(afterOom).result, 123);
      });

      await t.test('FS-002/FS-005/FETCH-002/FETCH-003 packaged inline write, chunked transfer, readback and unapproved/imports guards', async () => {
        const inlineWr = await observeReceipt(h, dev.connectorId, dev.accessToken, 'write', {
          target: dev.target,
          operationKey: key(),
          files: [{ path: 'scratch/inline-v2.txt', encoding: 'utf8', content: 'inline-ok', ifAbsent: true }],
        });
        assert.equal(inlineWr.structuredContent.phase, 'SUCCEEDED');
        const badRevisionWr = await observeReceipt(h, dev.connectorId, dev.accessToken, 'write', {
          target: dev.target,
          operationKey: key(),
          expectedSourceRevision: 'f'.repeat(64),
          files: [{ path: 'main.pjs', encoding: 'utf8', content: 'stale' }],
        });
        assert.equal(errorCodeOf(badRevisionWr), 'STALE_REVISION');

        const fetchDenied = await observeReceipt(h, dev.connectorId, dev.accessToken, 'fetch_url', {
          target: dev.target,
          operationKey: key(),
          requests: [{ url: 'https://unlisted.example/data.txt', path: 'scratch/denied.txt', ifAbsent: true }],
        });
        assert.equal(fetchDenied.structuredContent.phase, 'REJECTED',JSON.stringify(fetchDenied));
        assert.equal(fetchDenied.structuredContent.effectState,'NONE');

        const importDelDenied = await observeReceipt(h, dev.connectorId, dev.accessToken, 'delete', {
          target: dev.target,
          operationKey: key(),
          paths: [{ path: 'imports/fixture/main.pjs', ifSha256: '0'.repeat(64) }],
        });
        assert.equal(importDelDenied.isError, true);

        const chunkBytes = 192 * 1024;
        const chunkPayload = Buffer.from('chunked-browser-' + 'Z'.repeat(chunkBytes), 'utf8');
        const chunkSha = createHash('sha256').update(chunkPayload).digest('hex');
        const start = await observeReceipt(h, dev.connectorId, dev.accessToken, 'write', {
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
          const ch = await observeReceipt(h, dev.connectorId, dev.accessToken, 'write', {
            target: dev.target,
            operationKey: key(),
            mode: 'chunk',
            transferId,
            offset,
            data: slice.toString('base64'),
          });
          assert.equal(ch.structuredContent.phase, 'SUCCEEDED', JSON.stringify(ch));
        }
        const commitKey=key();
        const committed = await observeReceipt(h, dev.connectorId, dev.accessToken, 'write', {
          target: dev.target,
          operationKey: commitKey,
          mode: 'commit',
          transferId,
        });
        assert.equal(committed.structuredContent.phase, 'SUCCEEDED', JSON.stringify(committed));
        let reassembled = '';
        let nextCont: { unit: string; offset: number; length: number; ifSha256?: string } | undefined;
        for (let page = 0; page < 32; page++) {
          const readChunked = await observeReceipt(h, dev.connectorId, dev.accessToken, 'read', {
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
        const offset=chunkBytes-2;
        const binary=await observeReceipt(h,dev.connectorId,dev.accessToken,'read',{
          target:dev.target,operationKey:key(),files:[{path:'scratch/chunked-browser.txt',encoding:'base64',ifSha256:chunkSha,
            range:{unit:'bytes',offset,length:5}}],
        });
        assert.equal(binary.structuredContent.phase,'SUCCEEDED',JSON.stringify(binary.structuredContent));
        assert.deepEqual((payloadOf(binary).files as Record<string,unknown>[])[0],{
          path:'scratch/chunked-browser.txt',encoding:'base64',sha256:chunkSha,totalBytes:chunkPayload.length,
          returnedBytes:5,offset,content:chunkPayload.subarray(offset,offset+5).toString('base64'),
          next:{unit:'bytes',offset:offset+5,length:chunkPayload.length-offset-5,ifSha256:chunkSha},
        });
        const query={target:dev.target,directories:['scratch/chunked-browser.txt','scratch/inline-v2.txt'],limit:1};
        const first=await observeReceipt(h,dev.connectorId,dev.accessToken,'list_files',{...query,operationKey:key()});
        assert.equal(first.structuredContent.phase,'SUCCEEDED',JSON.stringify(first.structuredContent));
        const firstPage=payloadOf(first);
        assert.deepEqual(firstPage.files,[{path:'scratch/chunked-browser.txt',bytes:chunkPayload.length,sha256:chunkSha}]);
        const cursor=firstPage.nextCursor;
        assert.ok(typeof cursor==='string'&&/^v1:[a-f0-9]{64}\|scratch\/chunked-browser\.txt$/.test(cursor));
        const second=await observeReceipt(h,dev.connectorId,dev.accessToken,'list_files',{...query,operationKey:key(),cursor});
        assert.equal(second.structuredContent.phase,'SUCCEEDED',JSON.stringify(second.structuredContent));
        assert.deepEqual(payloadOf(second).files,[{path:'scratch/inline-v2.txt',bytes:9,sha256:createHash('sha256').update('inline-ok').digest('hex')}]);
        assert.equal(payloadOf(second).nextCursor,null);
        assert.deepEqual(payloadOf(second).localRevision,firstPage.localRevision);
      });

      await t.test('PREVIEW-004/PERF-001 preview diagnostics capture console, runtime error, native syntax, unavailable state and navigation STALE_EPOCH', async () => {
        await h.evalPage(
          `window.getEditorSyntaxErrors = () => [{ path: "main.pjs", line: 2, column: 3, message: "ff-native-syntax-error" }];`,
        );
        const diagRefresh = await observeReceipt(h, dev.connectorId, dev.accessToken, 'page_refresh', {
          target: dev.target,
          operationKey: key(),
          preambleJs: 'window.codeWarningsArray = ["ff-native-warning"]; console.log("ff-diag-hello"); console.warn("ff-diag-warn");',
        });
        assert.equal(diagRefresh.structuredContent.phase, 'SUCCEEDED', JSON.stringify(diagRefresh));

        const runtimeErr = await observeReceipt(h, dev.connectorId, dev.accessToken, 'page_eval', {
          target: dev.target,
          operationKey: key(),
          js: 'window.dispatchEvent(new ErrorEvent("error", { message: "ff-runtime-boom", lineno: 3, colno: 2 })); return "errored";',
        });
        assert.equal(runtimeErr.structuredContent.phase, 'SUCCEEDED', JSON.stringify(runtimeErr));

        const diag1 = await observeReceipt(h, dev.connectorId, dev.accessToken, 'preview_diagnostics', {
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

        const diag2 = await observeReceipt(h, dev.connectorId, dev.accessToken, 'preview_diagnostics', {
          target: dev.target,
          cursor: d1.nextCursor,
        });
        assert.equal((payloadOf(diag2).entries as unknown[]).length, 0);

        await h.evalPage('delete window.getEditorSyntaxErrors;');
        const diagUnavail = await observeReceipt(h, dev.connectorId, dev.accessToken, 'preview_diagnostics', {
          target: dev.target,
        });
        assert.equal((payloadOf(diagUnavail).diagnosticsAvailability as Record<string, string>).syntax, 'unavailable');

        await h.evalPage('window.__fixtureControl.swapFrame(false);');
        await new Promise((r) => setTimeout(r, 400));
        const staleDiag = await observeReceipt(h, dev.connectorId, dev.accessToken, 'preview_diagnostics', {
          target: dev.target,
          cursor: d1.nextCursor,
        });
        assert.equal(errorCodeOf(staleDiag), 'STALE_EPOCH');
      });
    } finally {
      await h.close();
    }
  },
);
