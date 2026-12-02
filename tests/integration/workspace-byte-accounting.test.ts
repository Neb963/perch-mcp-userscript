import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseDevelopmentCall } from '../../packages/contracts/src/development-v2.js';
import { createCapacityHarness } from './gateway-capacity-harness.js';
import {
  activateSyntheticNative, developmentFixtureFlags, issueSyntheticToken,
  syntheticMcp, upgradeSyntheticDevelopment,
} from '../fixtures/optimization-client.js';

const entryPoint = 'tests/fixtures/workspace-byte-accounting.ts';
const budget = 8 * 1024 * 1024;
const argumentBudget = 2 * 1024 * 1024;
const encodings = [
  ['ASCII', 'a'], ['supplementary', '😀'], ['CJK', '漢'],
  ['combining', 'é'], ['escape', '\\'], ['unpaired surrogate', '\ud800'],
] as const;
const scenarios = [-1, 0, 1].flatMap(delta =>
  encodings.map(([label, character]) => ({ delta, label, character })));

test('REM-R21 Workspace retention uses exact UTF-8 at the 8 MiB boundary and always keeps the receipt',
  { timeout: 90_000 }, async (t) => {
    for (const mode of ['legacy', 'native'] as const) {
      const h = await createCapacityHarness(scenarios.length, {
        ...developmentFixtureFlags, CANONICAL_STORAGE_MODE: mode,
      }, { entryPoint });
      try {
        for (const [i, scenario] of scenarios.entries()) {
          await t.test(mode + ' / ' + scenario.delta + ' / ' + scenario.label, async () => {
            const f = h.fixtures[i]!;
            if (mode === 'native') await activateSyntheticNative(h, f);
            const target = await upgradeSyntheticDevelopment(h, f);
            const token = await issueSyntheticToken(h, f);
            const admitted = await syntheticMcp(h, f, token, 'read', {
              target, operationKey: 'k2.' + Date.now() + '.' + crypto.randomUUID(),
              files: [{ path: 'main.pjs' }],
            });
            assert.equal(admitted.phase, 'ADMITTED');
            const operationId = admitted.operationId;
            const stub = h.wns.get(h.wns.idFromName(f.workspaceId));
            const result = { operationId, status: 'SUCCEEDED', effectState: 'NONE', data: { text: 'fixture' } };
            const priorBytes = budget + scenario.delta - Buffer.byteLength(JSON.stringify(result), 'utf8');
            const history = await h.internal(stub, '/__e0_store_history', {
              mode, bytes: priorBytes, character: scenario.character,
            });
            assert.equal(history.exactBytes, priorBytes);
            assert.equal(history.native, mode === 'native');
            const poll = await h.browser(f, 'poll', { waitMs: 0 });
            assert.equal((poll.operations as Array<{operationId:string}>)[0]?.operationId, operationId);
            await h.browser(f, 'reply', { operationId, phase: 'RUNNING' });
            const reply = await h.browser(f, 'reply', { operationId, phase: 'SUCCEEDED', result });
            assert.equal(reply.terminalAccepted, true);
            const terminal = await h.internal(stub, '/__e0_read_exact', { mode, operationId });
            assert.equal(terminal.phase, 'SUCCEEDED');
            assert.equal(typeof terminal.digest, 'string');
            assert.match(terminal.digest as string, /^[0-9a-f]{64}$/);
            assert.equal(terminal.hasResult, scenario.delta <= 0);
          });
        }
      } finally {
        await h.close();
      }
    }
  });

test('REM-R21 Workspace admission uses exact UTF-8 at the 2 MiB argument boundary',
  { timeout: 90_000 }, async (t) => {
    for (const mode of ['legacy', 'native'] as const) {
      const h = await createCapacityHarness(scenarios.length, {
        ...developmentFixtureFlags, CANONICAL_STORAGE_MODE: mode,
      }, { entryPoint });
      try {
        for (const [i, { delta, character, label }] of scenarios.entries()) {
          await t.test(mode + ' / ' + delta + ' / ' + label, async () => {
            const f = h.fixtures[i]!;
            if (mode === 'native') await activateSyntheticNative(h, f);
            const target = await upgradeSyntheticDevelopment(h, f);
            const token = await issueSyntheticToken(h, f);
            const args = { target, files: [{ path: 'main.pjs' }], waitMs: 0,
              operationKey: 'k2.' + Date.now() + '.' + crypto.randomUUID() };
            const incoming = parseDevelopmentCall('read', args).args;
            const bytes = argumentBudget + delta - Buffer.byteLength(JSON.stringify(incoming), 'utf8');
            const stub = h.wns.get(h.wns.idFromName(f.workspaceId));
            const history = await h.internal(stub, '/__e0_store_history', { mode, bytes, character, active: true });
            assert.equal(history.exactBytes, bytes);
            assert.equal(history.native, mode === 'native');
            assert.equal(history.rows, 6);
            const response = await h.mf.dispatchFetch('https://capacity.test/mcp/' + f.agentId, {
              method: 'POST', headers: { Authorization: 'Bearer ' + token,
                'Content-Type': 'application/json', Accept: 'application/json, text/event-stream',
                'MCP-Protocol-Version': '2025-11-25' },
              body: JSON.stringify({ jsonrpc: '2.0', id: 'argument-fixture', method: 'tools/call',
                params: { name: 'read', arguments: args } }),
            });
            assert.equal(response.status, 200);
            const { result } = await response.json() as {result:{isError:boolean;structuredContent:Record<string,unknown>}};
            const operation = result.structuredContent;
            if (delta <= 0) {
              assert.equal(result.isError, false);
              assert.equal(operation.phase, 'ADMITTED');
            } else {
              assert.equal(result.isError, true);
              assert.equal((operation.error as {code:string}).code, 'QUOTA_EXCEEDED');
              assert.equal(operation.phase, 'REJECTED');
              assert.equal(operation.operationId, null);
            }
          });
        }
      } finally {
        await h.close();
      }
    }
  });
