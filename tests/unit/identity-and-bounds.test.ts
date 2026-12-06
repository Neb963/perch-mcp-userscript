import {acceptFixtureComputeStartup} from '../fixtures/compute-startup.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import {
  encodeTarget, nextGeneration, parseTarget, validGeneration, workspaceStatusV2Schema,
} from '../../packages/contracts/src/target.js';
import {
  browserEnvelopeV2, issuedAt, maxFutureOperationMs, maxNewOperationAgeMs, operationKeySchema,
} from '../../packages/contracts/src/operations-v2.js';
import { ToolError } from '../../packages/contracts/src/errors.js';
import { parseDevelopmentCall } from '../../packages/contracts/src/development-v2.js';
import { executeCompute, createComputeWorkerClient, ExecutionError } from '../../apps/extension/src/compute.js';
import {
  ApiError, binding, errorResponse, gatewayBuildIdentity, id, json, origin, randomSecret,
} from '../../apps/gateway/src/common.js';
import { validateIngress, OAuthAuditAdmission } from '../../apps/gateway/src/ingress.js';
import { resolveTarget, requireAssignment } from '../../apps/gateway/src/assignments.js';
import { OperationKeys, keyScope } from '../../apps/gateway/src/operation-keys.js';
import {
  AUTHORIZATION_CODE_TTL_MS, DEFAULT_ACCESS_TOKEN_TTL_SECONDS, grantLifecycleState,
  MAX_ACCESS_TOKEN_TTL_SECONDS, MAX_SINGLE_TIMER_MS, persistentAccessTokenTTL,
} from '../../apps/gateway/src/oauth-lifetime.js';
import { validateRegistryCore } from '../../apps/gateway/src/registry-core.js';
import { SqlRecords } from '../../apps/gateway/src/sql.js';
import type { DurableObjectStorage } from '@cloudflare/workers-types';

function memorySqlDb() {
  const raw = new DatabaseSync(':memory:');
  const storage = {
    sql: {
      exec(sql: string, ...args: (string | number)[]) {
        const stmt = raw.prepare(sql);
        const rows = sql.trim().toUpperCase().startsWith('SELECT') ? stmt.all(...args) : (stmt.run(...args), []);
        return { toArray: () => rows as Record<string, string | number>[] };
      },
    },
    transactionSync<T>(fn: () => T): T {
      raw.exec('BEGIN IMMEDIATE');
      try { const v = fn(); raw.exec('COMMIT'); return v; }
      catch (e) { raw.exec('ROLLBACK'); throw e; }
    },
  } as unknown as DurableObjectStorage;
  return { raw, db: new SqlRecords(storage) };
}

test('ID-001 target resolution uses only authenticated connector and fails closed on slugs/hints/foreign IDs', () => {
  const { raw, db } = memorySqlDb();
  try {
    db.put('workspace/ws_alpha', {
      id: 'ws_alpha', label: 'Alpha', revision: 3, contractVersion: 2,
      connectorId: 'conn_1', agentId: null, assignmentGeneration: 2, bindingGeneration: 5,
      bindingRevision: 5, epoch: 4, paused: false, transition: null,
      permissions: ['READ_SOURCE'], permissionRevision: 1,
      binding: { generatorId: '9007199254740993123', slug: 'alpha-slug', draftId: '', browserInstallationId: 'inst_1' },
    });
    const resolved = resolveTarget(db, 'conn_1', 'w2.ws_alpha.2.5');
    assert.equal(resolved.id, 'ws_alpha');
    assert.throws(() => resolveTarget(db, 'conn_other', 'w2.ws_alpha.2.5'), (e: unknown) => e instanceof ApiError && e.code === 'TARGET_NOT_FOUND');
    assert.throws(() => resolveTarget(db, 'conn_1', 'alpha-slug'), (e: unknown) => e instanceof ToolError && e.code === 'INVALID_INPUT');
    assert.throws(() => resolveTarget(db, 'conn_1', 'w2.ws_alpha.2.4'), (e: unknown) => e instanceof ApiError && e.code === 'STALE_TARGET');
  } finally { raw.close(); }
});

test('ID-002 canonical records fail closed on malformed fields', () => {
  assert.throws(() => validateRegistryCore(undefined), /SQLITE_RECORD_CORRUPT/);
  assert.throws(() => validateRegistryCore({ schemaVersion: 99 }), /incompatible with this Worker/);
  assert.throws(() => binding({ generatorId: 123, slug: 's', draftId: '', browserInstallationId: 'inst_1' }), (e: unknown) => e instanceof ApiError && e.code === 'INVALID_INPUT');
  assert.throws(() => binding({ generatorId: '1', slug: 's', draftId: 0, browserInstallationId: 'inst_1' }), /Draft ID/);
  assert.equal(binding({ generatorId: '1', slug: 's', draftId: '', browserInstallationId: 'inst_1' }).draftId, '');
  assert.throws(() => requireAssignment({
    id: 'w1', label: 'w', revision: 1, contractVersion: 2, connectorId: 'c1', agentId: null,
    assignmentGeneration: -1, bindingGeneration: 1, bindingRevision: 1, epoch: 1, paused: false,
    transition: null, permissions: [], permissionRevision: 1, binding: null,
  } as never), /SQLITE_RECORD_CORRUPT/);
  assert.equal(browserEnvelopeV2.safeParse({
    version: 2, target: 'w2.w1.1.1', workspaceId: 'w1', bindingRevision: 1,
    assignmentGeneration: 1, bindingGeneration: 1, connectorId: 'c1', grantId: 'g1',
    epoch: 1, tabInstanceId: 't1', operationId: 'op1',
    operationKey: 'k2.1795000000000.11111111-1111-4111-8111-111111111111',
    policyRevision: 1, permissionRevision: 1, deadlineMs: 1795000030000,
    tool: 'read', args: {}, permissions: ['READ_SOURCE'], traceId: 'tr1',
  }).success, true);
});

test('ID-002 secrets meet 256-bit entropy, Generator IDs stay lossless and safe generations overflow safely', () => {
  const s = randomSecret();
  assert.ok(/^[A-Za-z0-9_-]{43}$/.test(s), '32 random bytes base64url is 43 chars');
  assert.notEqual(randomSecret(), s);
  const b = binding({ generatorId: '900719925474099999999', slug: 'big', draftId: '', browserInstallationId: 'inst_2' });
  assert.equal(b.generatorId, '900719925474099999999');
  assert.equal(id('aB_-1'), 'aB_-1');
  assert.equal(validGeneration(0), true);
  assert.equal(validGeneration(-1), false);
  assert.equal(nextGeneration(0), 1);
  assert.throws(() => nextGeneration(Number.MAX_SAFE_INTEGER), (e: unknown) => e instanceof ToolError && e.code === 'LIMIT_EXCEEDED');
});

test('ID-004 Target grammar validates strict canonical bounds and status argument rules', () => {
  const maxWs = 'a'.repeat(128);
  const maxTarget = encodeTarget({ workspaceId: maxWs, assignmentGeneration: 999999999999999, bindingGeneration: 999999999999999 });
  assert.ok(maxTarget.length <= 180);
  assert.deepEqual(parseTarget(maxTarget), { workspaceId: maxWs, assignmentGeneration: 999999999999999, bindingGeneration: 999999999999999 });
  assert.deepEqual(parseTarget('w2.ws.0.0'), { workspaceId: 'ws', assignmentGeneration: 0, bindingGeneration: 0 });
  for (const bad of [
    '', 'w1.ws.1.1', 'w2.ws.01.1', 'w2.ws.1.01', 'w2..1.1', 'w2.ws/a.1.1',
    `w2.${'a'.repeat(129)}.1.1`, 'w2.ws.' + String(Number.MAX_SAFE_INTEGER + 1) + '.1', 'w2.ws.1.1.extra',
    'w2.ws.0.0' + '0'.repeat(175),
  ]) {
    assert.throws(() => parseTarget(bad), (e: unknown) => e instanceof ToolError && e.code === 'INVALID_INPUT', bad);
  }
  assert.equal(workspaceStatusV2Schema.safeParse({ target: 'w2.ws.1.1', limit: 10 }).success, false);
  assert.equal(workspaceStatusV2Schema.safeParse({ verifySource: true }).success, false);
  assert.equal(workspaceStatusV2Schema.safeParse({ target: 'w2.ws.1.1', verifySource: true }).success, true);
});

test('OP-001 operationKey syntax and age window enforce exact 15m past and 60s future bounds', () => {
  const { raw, db } = memorySqlDb();
  try {
    const keys = new OperationKeys(db);
    const scope = keyScope('c1', 'g1', 'w2.ws.1.1');
    const now = 1795000000000;
    const uuid = '11111111-1111-4111-8111-111111111111';
    const okKey = `k2.${now}.${uuid}`;
    assert.ok(okKey.length <= 56);
    assert.equal(operationKeySchema.safeParse(okKey).success, true);
    assert.equal(issuedAt(okKey), now);
    for (const bad of [
      `k1.${now}.${uuid}`, `k2.0${now}.${uuid}`, `k2.${now}.11111111-1111-1111-8111-111111111111`,
      `k2.${now}.11111111-1111-4111-0111-111111111111`, `k2.${now}.${uuid}`.padEnd(57, '0'),
    ]) {
      assert.equal(operationKeySchema.safeParse(bad).success, false, bad);
    }
    db.transaction(() => {
      keys.add(scope, `k2.${now - maxNewOperationAgeMs}.${uuid}`, 'd1', 'op1', now);
      keys.add(scope, `k2.${now + maxFutureOperationMs}.22222222-2222-4222-8222-222222222222`, 'd2', 'op2', now);
    });
    assert.throws(() => db.transaction(() => {
      keys.add(scope, `k2.${now - maxNewOperationAgeMs - 1}.33333333-3333-4333-8333-333333333333`, 'd3', 'op3', now);
    }), (e: unknown) => e instanceof ApiError && e.code === 'OPERATION_KEY_EXPIRED');
    assert.throws(() => db.transaction(() => {
      keys.add(scope, `k2.${now + maxFutureOperationMs + 1}.44444444-4444-4444-8444-444444444444`, 'd4', 'op4', now);
    }), (e: unknown) => e instanceof ApiError && e.code === 'OPERATION_KEY_EXPIRED');
  } finally { raw.close(); }
});

test('AUTH-006 OAuth timing, timer overflow, origin checks and expiry ticks fail closed', () => {
  assert.equal(AUTHORIZATION_CODE_TTL_MS, 60_000);
  assert.equal(MAX_SINGLE_TIMER_MS, 2 ** 31 - 1);
  assert.ok(DEFAULT_ACCESS_TOKEN_TTL_SECONDS * 1000 <= MAX_SINGLE_TIMER_MS);
  assert.ok(25 * 86400 * 1000 > MAX_SINGLE_TIMER_MS);
  assert.equal(persistentAccessTokenTTL('60'), 60);
  assert.equal(persistentAccessTokenTTL(String(MAX_ACCESS_TOKEN_TTL_SECONDS)), MAX_ACCESS_TOKEN_TTL_SECONDS);
  for (const bad of ['59', '315360001', '0', '0900', '1.5', 'NaN']) {
    assert.throws(() => persistentAccessTokenTTL(bad));
  }
  const exp = 1795000000000;
  const grant = { state: 'active', expiresAt: exp, authorizationCodeExpiresAt: exp + 60_000 };
  assert.equal(grantLifecycleState(grant, exp - 1), 'provisional');
  assert.equal(grantLifecycleState(grant, exp), undefined);
  const y2038 = 2_147_483_648_000;
  assert.equal(grantLifecycleState({ state: 'active', expiresAt: y2038 }, y2038 - 1), 'active');
  assert.equal(grantLifecycleState({ state: 'active', expiresAt: y2038 }, y2038), undefined);
  assert.equal(origin('https://gateway.example/'), 'https://gateway.example');
  assert.equal(origin('http://127.0.0.1:8787/'), 'http://127.0.0.1:8787');
  assert.throws(() => origin('http://gateway.example/'));
  assert.throws(() => origin('https://user:pass@gateway.example/'));
});

test('OBS-001 separates uncached live/health ingress, bounds OAuth audit maps and redacts error responses', async () => {
  validateIngress(new Request('https://gateway.test/live'), {});
  validateIngress(new Request('https://gateway.test/health'), {});
  const uncached = json({ status: 'ok' });
  assert.equal(uncached.headers.get('cache-control'), 'no-store');
  assert.equal(uncached.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(gatewayBuildIdentity({}).sourceCommitOrigin, 'UNKNOWN');
  const gate = new OAuthAuditAdmission();
  for (let i = 0; i < 20; i++) {
    gate.allow('token', 'POST', 'chatgpt', 200, 'TOKEN_EXCHANGE_SUCCEEDED', 60_000);
  }
  const errResp = errorResponse(new Error('SECRET_TOKEN_SHOULD_NOT_LEAK'));
  assert.equal(errResp.status, 500);
  const body = await errResp.text();
  assert.doesNotMatch(body, /SECRET_TOKEN_SHOULD_NOT_LEAK/);
  assert.match(body, /INTERNAL_ERROR/);
});

test('COMPUTE-004:input-memory-stack enforces script CU, UTF-8 byte, heap 1-64 MiB, stack 256 KiB and 1000 broker call limits', async () => {
  const validTarget = 'w2.workspace.1.1';
  const validKey = `k2.${Date.now()}.11111111-1111-4111-8111-111111111111`;
  assert.throws(() => parseDevelopmentCall('execute_js', {
    target: validTarget, operationKey: validKey, js: 'a'.repeat(131_073),
  }), (e: unknown) => e instanceof ToolError && e.code === 'INVALID_INPUT');
  const files = {
    revision: async () => 'r1',
    list: async () => ['main.pjs'],
    read: async () => new Uint8Array(1),
    writeBatch: async () => ({ revision: 'r2' }),
  };
  await assert.rejects(executeCompute({
    js: '😀'.repeat(70_000), files, fileAccess: { read: [], write: [], maxReads: 0, maxWrites: 0 },
  }), (e: unknown) => e instanceof ExecutionError && e.code === 'INVALID_INPUT');
  for (const badMem of [1_048_575, 64 * 1024 * 1024 + 1, 1.5]) {
    await assert.rejects(executeCompute({
      js: 'return 1;', memoryLimitBytes: badMem, files, fileAccess: { read: [], write: [], maxReads: 0, maxWrites: 0 },
    }), (e: unknown) => e instanceof ExecutionError && e.code === 'INVALID_INPUT');
  }
  await assert.rejects(executeCompute({
    js: 'function f(){ return 1 + f(); } return f();',
    files,
    fileAccess: { read: [], write: [], maxReads: 0, maxWrites: 0 },
  }), (e: unknown) => e instanceof ExecutionError);
  await assert.rejects(executeCompute({
    js: 'for (let i = 0; i < 1005; i++) await fs.list(); return 1;',
    files,
    fileAccess: { read: ['main.pjs'], write: [], maxReads: 1005, maxWrites: 0 },
  }), (e: unknown) => e instanceof ExecutionError && e.code === 'LIMIT_EXCEEDED');
});

test('COMPUTE-004:malformed-guest rejects duplicate modules, prototype pollution keys and unserializable results without publishing', async () => {
  const validTarget = 'w2.workspace.1.1';
  const validKey = `k2.${Date.now()}.22222222-2222-4222-8222-222222222222`;
  assert.throws(() => parseDevelopmentCall('execute_js', {
    target: validTarget,
    operationKey: validKey,
    js: 'return 1;',
    modules: [
      { specifier: 'mod@1.0.0', path: 'src/a.js', sha256: 'a'.repeat(64) },
      { specifier: 'mod@1.0.0', path: 'src/b.js', sha256: 'b'.repeat(64) },
    ],
  }), (e: unknown) => e instanceof ToolError && e.code === 'INVALID_INPUT');
  let published = 0;
  const files = {
    revision: async () => 'r1',
    list: async () => ['scratch/out.txt'],
    read: async () => new Uint8Array(),
    writeBatch: async () => { published++; return { revision: 'r2' }; },
  };
  await assert.rejects(executeCompute({
    js: 'await fs.writeTextFile("scratch/out.txt", "no"); return JSON.parse(\'{"__proto__": {"polluted": true}}\');',
    files,
    fileAccess: { read: [], write: ['scratch/out.txt'], maxReads: 0, maxWrites: 1 },
  }), (e: unknown) => e instanceof ExecutionError && e.code === 'INVALID_INPUT');
  assert.equal(({} as Record<string, unknown>).polluted, undefined);
  await assert.rejects(executeCompute({
    js: 'await fs.writeTextFile("scratch/out.txt", "no"); return 1n;',
    files,
    fileAccess: { read: [], write: ['scratch/out.txt'], maxReads: 0, maxWrites: 1 },
  }), (e: unknown) => e instanceof ExecutionError);
  let terminated = 0;
  const reentrantClient = createComputeWorkerClient('fixed', () => {
    const worker = {
      onmessage: null as ((event: MessageEvent) => void) | null,
      onerror: null as ((event: ErrorEvent) => void) | null,
      postMessage(message: unknown) {
        if(acceptFixtureComputeStartup(message,worker.onmessage))return;
        const {type,runId}=message as {type:string;runId:string};
        if (type === 'start-end') {
          worker.onmessage?.({ data: { type: 'broker', runId, id: 1, kind: 'fs', name: 'list', args: [] } } as MessageEvent);
          worker.onmessage?.({ data: { type: 'broker', runId, id: 1, kind: 'fs', name: 'list', args: [] } } as MessageEvent);
        }
      },
      terminate() { terminated++; },
    };
    return worker;
  });
  await assert.rejects(reentrantClient.execute({ js: 'return 1;', files }), (e: unknown) => e instanceof ExecutionError && e.code === 'LIMIT_EXCEEDED');
  assert.equal(terminated, 1);
  assert.equal(published, 0);
});

test('COMPUTE-001:interrupt-lifecycle terminates on timeout, cancellation, memory exhaustion and startup failure cleanly', async () => {
  const files = {
    revision: async () => 'r1',
    list: async () => ['scratch/a.txt'],
    read: async () => new Uint8Array([65]),
    writeBatch: async () => ({ revision: 'r2' }),
  };
  await assert.rejects(
    executeCompute({ js: 'while (true) {}', timeoutMs: 30, files, fileAccess: { read: [], write: [], maxReads: 0, maxWrites: 0 } }),
    (e: unknown) => e instanceof ExecutionError && e.code === 'TIMEOUT' && e.effectState === 'NONE',
  );
  const abort = new AbortController();
  const abortingFiles = {
    ...files,
    list: async () => { abort.abort(); return ['scratch/a.txt']; },
  };
  await assert.rejects(
    executeCompute({ js: 'await fs.list(); while (true) {}', timeoutMs: 5000, signal: abort.signal, files: abortingFiles, fileAccess: { read: ['scratch/a.txt'], write: [], maxReads: 1, maxWrites: 0 } }),
    (e: unknown) => e instanceof ExecutionError && e.code === 'CANCELLED' && e.effectState === 'NONE',
  );
  assert.equal(abort.signal.aborted,true);
  const boundedAllocation={
    js:'return new Uint8Array(2097152).length;',
    timeoutMs:5000,files,fileAccess:{read:[],write:[],maxReads:0,maxWrites:0},
  };
  await assert.rejects(
    executeCompute({...boundedAllocation,memoryLimitBytes:1_048_576}),
    (e: unknown) => e instanceof ExecutionError && e.effectState === 'NONE' && e.code==='LIMIT_EXCEEDED',
  );
  assert.equal((await executeCompute({...boundedAllocation,memoryLimitBytes:8*1_048_576})).result,2_097_152);
  let published = 0;
  const aggregateAllocation = {
    ...boundedAllocation,
    files: { ...files, writeBatch: async () => { published++; return { revision: 'r2' }; } },
    fileAccess: { read: [], write: ['scratch/test.txt'], maxReads: 0, maxWrites: 1 },
    js: `await fs.writeTextFile('scratch/test.txt', 'staged');
         const kept = [];
         try { for (let n = 0; n < 8; n++) kept.push(new Array(50000).fill(n)); }
         catch { return 'caught'; }
         return kept.length;`,
  };
  await assert.rejects(executeCompute({...aggregateAllocation,memoryLimitBytes:1_048_576}),
    (e: unknown) => e instanceof ExecutionError && e.effectState === 'NONE' && e.code === 'LIMIT_EXCEEDED');
  assert.equal(published, 0, 'A guest catch cannot publish staging after an engine budget breach.');
  assert.equal((await executeCompute({...aggregateAllocation,memoryLimitBytes:8*1_048_576})).result, 8);
  assert.equal(published, 1);
  let term = 0;
  const badWasm = createComputeWorkerClient('fixed', () => ({
    onmessage: null,
    onerror: null,
    postMessage() { throw new Error('WASM init blocked'); },
    terminate() { term++; },
  }));
  await assert.rejects(badWasm.execute({ js: 'return 1;', files }), (e: unknown) => e instanceof ExecutionError && e.code === 'UNSUPPORTED_INTERFACE');
  assert.equal(term, 1);
  const next = await executeCompute({ js: 'return 9;', files, fileAccess: { read: [], write: [], maxReads: 0, maxWrites: 0 } });
  assert.equal(next.result, 9);
});

test('COMPUTE-002:declaration-matrix enforces 64 declarations, 16 pinned modules, specifier bounds, imports write denial and collisions', () => {
  const validTarget = 'w2.workspace.1.1';
  const k = () => `k2.${Date.now()}.11111111-1111-4111-8111-111111111111`;
  const read64 = Array.from({ length: 64 }, (_, i) => `src/r-${i}.js`);
  const write64 = Array.from({ length: 64 }, (_, i) => `scratch/w-${i}.txt`);
  const mods16 = Array.from({ length: 16 }, (_, i) => ({
    specifier: `@pkg/m${i}@1.0.0`,
    path: `src/m-${i}.js`,
    sha256: 'a'.repeat(64),
  }));
  const parsedOk = parseDevelopmentCall('execute_js', {
    target: validTarget,
    operationKey: k(),
    js: 'return 1;',
    access: { read: read64, write: write64, maxReads: 256, maxWrites: 64 },
    modules: mods16,
  });
  assert.equal(parsedOk.name, 'execute_js');
  for (const bad of [
    { access: { read: [...read64, 'src/r-64.js'] } },
    { access: { write: [...write64, 'scratch/w-64.txt'] } },
    { access: { write: ['imports/pub/a.js'] } },
    { access: { read: ['src/Dup.js', 'src/dup.js'] }, modules: [{ specifier: '@a/b@1.0.0', path: 'src/Dup.js', sha256: 'a'.repeat(64) }, { specifier: '@a/c@1.0.0', path: 'src/dup.js', sha256: 'a'.repeat(64) }] },
    { access: {}, modules: [...mods16, { specifier: '@pkg/m16@1.0.0', path: 'src/m-16.js', sha256: 'a'.repeat(64) }] },
    { access: {}, modules: [{ specifier: 'bad specifier', path: 'src/a.js', sha256: 'a'.repeat(64) }] },
    { access: {}, modules: [{ specifier: `@s/${'x'.repeat(200)}@1.0.0`, path: 'src/a.js', sha256: 'a'.repeat(64) }] },
    { access: {}, modules: [{ specifier: '@a/b@1.0.0', path: 'src/a.js', sha256: 'z'.repeat(64) }] },
  ]) {
    assert.throws(() => parseDevelopmentCall('execute_js', {
      target: validTarget, operationKey: k(), js: 'return 1;', ...bad,
    }), (e: unknown) => e instanceof ToolError && e.code === 'INVALID_INPUT');
  }
});

test('REM-R22 legacy Operation keys retain their original digest through additive canonical migration',()=>{
  const {raw,db}=memorySqlDb();
  try{
    raw.exec('CREATE TABLE operation_key_v2(scope TEXT NOT NULL,key TEXT NOT NULL,digest TEXT NOT NULL,operationId TEXT NOT NULL,retainUntil INTEGER NOT NULL,PRIMARY KEY(scope,key)) WITHOUT ROWID');
    const issued=1795000000000;
    const prior='k2.'+issued+'.11111111-1111-4111-8111-111111111111';
    const next='k2.'+issued+'.22222222-2222-4222-8222-222222222222';
    const oldDigest='a'.repeat(64),newDigest='b'.repeat(64),canonical='v2:'+'c'.repeat(64);
    raw.prepare('INSERT INTO operation_key_v2 VALUES(?,?,?,?,?)').run('fixture',prior,oldDigest,'old',issued+10000);
    const keys=new OperationKeys(db);
    assert.equal(keys.get('fixture',prior)?.digest,oldDigest);
    assert.equal(keys.get('fixture',prior)?.canonicalDigest,null);
    db.transaction(()=>keys.add('fixture',next,newDigest,'next',issued,canonical));
    assert.equal(raw.prepare('SELECT digest FROM operation_key_v2 WHERE key=?').get(next)?.digest,newDigest);
    assert.equal(new OperationKeys(db).get('fixture',next)?.canonicalDigest,canonical);
    assert.equal(raw.prepare('SELECT digest FROM operation_key_v2 WHERE key=?').get(prior)?.digest,oldDigest);
  }finally{raw.close();}
});
