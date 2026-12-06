import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { build } from 'esbuild';
import { createBrowserFixture } from './firefox-harness.js';

const digest = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');

test('REM-R41 Firefox Setup downloads the quarantined crash-stage attachment without changing retained bytes',
  { timeout: 60_000 }, async () => {
    const h = await createBrowserFixture({ packagedWorker: true });
    try {
      await h.openManager();
      const owner = '11111111-1111-4111-8111-111111111111';
      const stage = '22222222-2222-4222-8222-222222222222';
      const chunk = `perch:artifacts:blob:${owner}:${stage}:0`;
      const row = 'AAEC/w==';
      const seed = await build({ stdin: { contents: `
        import { FirefoxIndexedDbStore } from './apps/extension/src/indexeddb-store.js';
        const store = new FirefoxIndexedDbStore(indexedDB);
        export async function put() { await store.set(${JSON.stringify(chunk)}, ${JSON.stringify(row)}); }
        export async function read() { return await store.get(${JSON.stringify(chunk)}); }
      `, resolveDir: process.cwd(), sourcefile: 'legacy-attachment-fixture.ts' },
      bundle: true, write: false, format: 'iife', globalName: 'legacyAttachmentFixture', target: 'firefox153' });
      const script = seed.outputFiles[0]!.text;
      await h.evalPage(script + '\nreturn legacyAttachmentFixture.put();');
      await h.evalPage('document.getElementById("legacy-attachments-heading").parentElement.open = true;');
      const click = async (value: string) => {
        const result = await h.marionette('WebDriver:FindElement', { using: 'id', value });
        const element = (result.value ?? result) as Record<string, string>;
        await h.marionette('WebDriver:ElementClick', { id: element['element-6066-11e4-a52e-4f735466cecf'] });
      };
      await click('legacy-attachments-inspect');
      const scopeId = digest(JSON.stringify(['perch-legacy-artifact-evidence-v1', owner]));
      const deadline = Date.now() + 5000;
      let label = '';
      do {
        label = await h.evalPage<string>(`return [...document.getElementById('legacy-attachments-scope').options]
          .find(option => option.value === ${JSON.stringify(scopeId)})?.textContent ?? '';`);
        if (label) break;
        await new Promise(resolve => setTimeout(resolve, 100));
      } while (Date.now() < deadline);
      assert.match(label, new RegExp(owner));
      await h.evalPage(`const select = document.getElementById('legacy-attachments-scope');
        select.value = ${JSON.stringify(scopeId)}; select.dispatchEvent(new Event('change', { bubbles: true }));`);
      await click('legacy-attachments-export');
      const download = await h.readDownload(`perch-legacy-attachment-${scopeId.slice(0, 16)}.json`);
      const status = await h.evalPage<string>(`return document.getElementById('legacy-attachments-status').textContent;`);
      assert.equal(/SHA-256: ([a-f0-9]{64})$/.exec(status)?.[1], digest(download));
      assert.deepEqual(JSON.parse(new TextDecoder().decode(download)), {
        format: 'perch-legacy-artifact-evidence-v1', scopeId, artifactId: owner, ownership: 'UNVERIFIED',
        records: [{ key: chunk, row, sha256: digest(JSON.stringify(row)) }],
      });
      await h.restartBrowser();
      await h.openManager();
      assert.equal(await h.evalPage(script + '\nreturn legacyAttachmentFixture.read();'), row);
    } finally {
      await h.close();
    }
  });
