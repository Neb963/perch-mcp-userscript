import assert from 'node:assert/strict';
import { test } from 'node:test';
import { build } from 'esbuild';
import { createBrowserFixture } from './firefox-harness.js';

test('REM-R32 Firefox aborts a queued revoked transaction and retains the exact atomic publication after restart',
  { timeout: 90_000 }, async () => {
    const bundle = await build({
      entryPoints: ['tests/fixtures/firefox-transaction-fence.ts'],
      bundle: true, write: false, format: 'iife', globalName: 'perchFenceFixture', target: 'firefox153',
    });
    const harness = await createBrowserFixture();
    try {
      const db = JSON.stringify('perch-fence-fixture-' + crypto.randomUUID());
      await harness.openManager();
      const result = await harness.evalPage<{
        retained: string; outcome: string; commits: boolean[]; ids: string[]; durability: string;
      }>(bundle.outputFiles[0]!.text + '\nreturn perchFenceFixture.run(' + db + ');');
      assert.equal(result.outcome, 'SCOPE_DENIED');
      assert.equal(result.retained, 'prior');
      assert.equal(result.durability, 'strict');
      assert.equal(result.commits.filter(Boolean).length, 1);
      await harness.restartBrowser();
      await harness.openManager();
      const reread = await harness.evalPage<{
        value: string; root: { fields: { generation: number } }; phases: string[];
      }>(bundle.outputFiles[0]!.text + '\nreturn perchFenceFixture.run(' + db + ',' + JSON.stringify(result.ids) + ');');
      assert.equal(reread.value, 'prior');
      assert.equal(reread.root.fields.generation, result.commits.indexOf(true) + 1);
      assert.deepEqual(reread.phases, result.commits.map(commit => commit ? 'PUBLISHED' : 'PUBLISHING'));
    } finally {
      await harness.close();
    }
  });
