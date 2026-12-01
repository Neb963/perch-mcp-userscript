import assert from 'node:assert/strict';
import test from 'node:test';
import {
  assertNoPathCollisions, canonicalPath, LIMITS, permissions,
  replyEnvelopeSchema, sha256, ToolError, toolResultSchema, validateGlob,
} from '../../packages/contracts/src/index.js';
import { developmentToolDefinitions, parseDevelopmentCall, requiredPermissionsV2 } from '../../packages/contracts/src/development-v2.js';
import { parsePublicFetchDestination } from '../../packages/contracts/src/public-fetch.js';
import { v2DefaultPermissions, v2Permissions, developmentProfilePermissions } from '../../packages/contracts/src/target.js';

// Re-export check: index.ts keeps legacy permission vocabulary decodable alongside v2 schemas.
const rejects = (name: string, input: unknown) =>
  assert.throws(() => parseDevelopmentCall(name, input), (e: unknown) => e instanceof ToolError && ['INVALID_INPUT', 'LIMIT_EXCEEDED', 'PATH_DENIED'].includes(e.code));

const target = 'w2.workspace.1.1';
const operationKey = 'k2.1795000000000.11111111-1111-4111-8111-111111111111';

test('historical permission vocabulary retains persisted Grant identifiers alongside 19 v2 tools', () => {
  assert.equal(permissions.length, 19);
  assert.ok(permissions.includes('READ_RESOURCES'));
  assert.equal(developmentToolDefinitions.length, 19);
  assert.equal(v2Permissions.length, 9);
  assert(!v2DefaultPermissions.includes('SAVE'));
  assert(!v2DefaultPermissions.includes('PREVIEW_EXECUTE'));
  assert.ok(developmentProfilePermissions.includes('COMPUTE'));
  assert.ok(developmentProfilePermissions.includes('CAPTURE_PREVIEW'));
});

test('development-v2 validation rejects routing overrides, bad targets and out-of-range inputs before effects', () => {
  assert.equal(parseDevelopmentCall('read', { target, files: [{ path: 'main.pjs' }] }).name, 'read');
  rejects('workspace_status', { workspaceId: 'another-workspace' });
  rejects('read', { target, agentId: 'another-agent', files: [{ path: 'main.pjs' }] });
  rejects('read', { target, confirm: true, files: [{ path: 'main.pjs' }] });
  rejects('read', null);
  rejects('read', []);
  rejects('page_eval', { target });
  rejects('page_eval', { target, js: 'return 1', path: 'scratch/eval.js' });
  rejects('page_eval', { target, js: 'return 1', timeoutMs: 120001 });
  rejects('execute_js', { target, js: 'return 1', access: {}, timeoutMs: 3600001 });
  rejects('set_viewport_size', { target, width: 199, height: 150 });
  rejects('set_viewport_size', { target, width: 200, height: 149 });
  rejects('set_viewport_size', { target, width: 4097, height: 150 });
  rejects('save_generator', { target, intendedSourceRevision: 'a'.repeat(64), expectedSavedRevision: 'b'.repeat(64) });
  rejects('save_generator', { target, operationKey, intendedSourceRevision: 'short', expectedSavedRevision: 'b'.repeat(64) });
  rejects('write', { target, operationKey, files: [] });
  assert.throws(() => parsePublicFetchDestination('http://example.com'), (e: unknown) => e instanceof ToolError && e.code === 'PATH_DENIED');
  assert.throws(() => parsePublicFetchDestination('https://user:password@example.com'), (e: unknown) => e instanceof ToolError && e.code === 'PATH_DENIED');
  rejects('fetch_url', { target, operationKey, requests: [{ method: 'GET', url: 'https://example.com', path: 'scratch/x', body: 'x', ifAbsent: true }] });
});

test('paths deny traversal, absolute names, ambiguity, imports writes and case collisions', () => {
  for (const path of ['../secret', '/main.pjs', 'scratch/../main.pjs', 'scratch//x', 'scratch/x/', 'scratch\\x', 'scratch/.hidden', 'scratch/%2e%2e/x', 'scratch/é', 'scratch/\0x', 'src', 'SRC/x'])
    assert.throws(() => canonicalPath(path), ToolError, path);
  assert.equal(canonicalPath('main.pjs', { write: true }), 'main.pjs');
  assert.equal(canonicalPath('index.html'), 'index.html');
  assert.equal(canonicalPath('', { directory: true }), '');
  assert.equal(canonicalPath('src', { directory: true }), 'src');
  assert.equal(canonicalPath('imports/pinned/file.js'), 'imports/pinned/file.js');
  assert.throws(() => canonicalPath('imports/pinned/file.js', { write: true }), ToolError);
  assert.throws(() => assertNoPathCollisions(['src/A.js', 'src/a.js']), ToolError);
  assert.throws(() => assertNoPathCollisions(['src/a.js', 'src/a.js']), ToolError);
  assert.doesNotThrow(() => assertNoPathCollisions(['src/a.js', 'src/b.js']));
  for (const pattern of ['/etc/*', '../*', 'src/../*', 'src\\*', 'src/\0*']) assert.throws(() => validateGlob(pattern), ToolError);
});

test('binary write validation preserves empty bytes and refuses malformed base64 or oversized payloads', () => {
  const empty = parseDevelopmentCall('write', { target, operationKey, files: [{ path: 'scratch/empty.bin', encoding: 'base64', content: '', ifAbsent: true }] });
  assert.equal((empty.args.files as { content: string }[])[0]!.content, '');
  rejects('write', { target, operationKey, files: [{ path: 'scratch/a', encoding: 'base64', content: 'AP8', ifAbsent: true }] });
  rejects('write', { target, operationKey, files: [{ path: 'scratch/a', encoding: 'base64', content: '!!!!', ifAbsent: true }] });
  rejects('write', { target, operationKey, files: [{ path: 'scratch/a', encoding: 'utf8', content: 'a', ifAbsent: true }, { path: 'scratch/A', encoding: 'utf8', content: 'b', ifAbsent: true }] });
  assert.equal(LIMITS.transportBytes, 512 * 1024);
});

test('dynamic permission intersection covers child writes, POST, preview seeds and file reads', () => {
  assert(requiredPermissionsV2('fetch_url', { requests: [{ method: 'POST', url: 'https://example.com', path: 'scratch/x', body: '', ifAbsent: true }] }).includes('FETCH_POST'));
  assert(!requiredPermissionsV2('fetch_url', { requests: [{ url: 'https://example.com', path: 'scratch/x', ifAbsent: true }] }).includes('FETCH_POST'));
  assert(requiredPermissionsV2('page_eval', { path: 'scratch/x.js', resultPath: 'scratch/x.png' }).includes('WRITE_SOURCE'));
  assert(requiredPermissionsV2('page_eval', { path: 'scratch/x.js' }).includes('READ_SOURCE'));
  assert(requiredPermissionsV2('page_refresh', { preambleJs: 'window.test=true' }).includes('PREVIEW_EXECUTE'));
  const mod = { specifier: 'fixture-math@1.2.3', path: 'scratch/modules/math.js', sha256: 'a'.repeat(64) };
  assert(requiredPermissionsV2('execute_js', { js: 'return 1', access: {}, modules: [mod] }).includes('READ_SOURCE'));
  assert(!requiredPermissionsV2('execute_js', { js: 'return 1', access: {} }).includes('READ_SOURCE'));
});

test('terminal results and reply envelopes distinguish verified, no effect, partial and unknown without retry claims', () => {
  const error = new ToolError('EFFECT_UNKNOWN', 'Native receipt lost', 'Reconcile only', true).toJSON();
  assert.equal(error.retryable, false);
  assert(toolResultSchema.safeParse({ operationId: 'op', status: 'UNKNOWN', effectState: 'POSSIBLE', error }).success);
  assert(!toolResultSchema.safeParse({ operationId: 'op', status: 'UNKNOWN', effectState: 'VERIFIED', error }).success);
  assert(!toolResultSchema.safeParse({ operationId: 'op', status: 'SUCCEEDED', effectState: 'VERIFIED', error }).success);
  assert(!toolResultSchema.safeParse({ operationId: 'op', status: 'CANCELLED', effectState: 'POSSIBLE', error }).success);
  assert(!toolResultSchema.safeParse({ operationId: 'op', status: 'REJECTED', effectState: 'NONE' }).success);
  for (const code of ['FILE_NOT_FOUND', 'PARSE_ERROR', 'STORAGE_CORRUPT'] as const) {
    assert(toolResultSchema.safeParse({ operationId: 'op', status: 'REJECTED', effectState: 'NONE', error: new ToolError(code, 'Rejected').toJSON() }).success);
  }
  assert(replyEnvelopeSchema.safeParse({ version: 1, operationId: 'op', epoch: 1, tabInstanceId: 'tab', status: 'ACK', effectState: 'NONE' }).success);
});

test('SHA-256 hashes exact bytes, including empty and binary values', async () => {
  assert.equal(await sha256(''), 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
  assert.equal(await sha256('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  assert.notEqual(await sha256(new Uint8Array([0, 255])), await sha256(new Uint8Array([0, 254])));
});
