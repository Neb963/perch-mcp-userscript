import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

export const sha256 = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');

interface ArchivedRecord {
  key: string;
  row: unknown;
  sha256: string;
}

interface HistoricalArchive {
  format: string;
  scope: { id: string; installationId: string; workspaceId: string; epoch: number;
    assignmentGeneration: number; bindingGeneration: number; nativeIdentityDigest: string };
  records: ArchivedRecord[];
}

export function verifyHistoricalDownload(download: Uint8Array, expectedDigest: string, expected: {
  scopeId: string; installationId: string; workspaceId: string; epoch: number; operationId: string;
  path: string; contents: string;
}): HistoricalArchive {
  assert.equal(sha256(download), expectedDigest, 'Downloaded bytes must match the published archive digest.');
  const archive = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(download)) as HistoricalArchive;
  assert.equal(archive.format, 'perch-exact-historical-evidence-v1');
  const { scope } = archive;
  assert.equal(scope.id, expected.scopeId);
  assert.equal(scope.installationId, expected.installationId);
  assert.equal(scope.workspaceId, expected.workspaceId);
  assert.equal(scope.epoch, expected.epoch);
  assert.match(scope.nativeIdentityDigest, /^[a-f0-9]{64}$/);
  assert.ok(Number.isSafeInteger(scope.assignmentGeneration) && scope.assignmentGeneration >= 0);
  assert.ok(Number.isSafeInteger(scope.bindingGeneration) && scope.bindingGeneration >= 0);
  const binding = `perch:binding-v2:${scope.installationId}:${scope.workspaceId}:${scope.assignmentGeneration}:${scope.bindingGeneration}:${scope.nativeIdentityDigest}:epoch:`;
  const prefix = binding + scope.epoch;
  assert.equal(sha256(prefix), expected.scopeId);

  assert.ok(Array.isArray(archive.records) && archive.records.length > 0);
  const rows = new Map<string, unknown>();
  for (const record of archive.records) {
    assert.ok(record.key.startsWith(binding), 'Archive records must belong to the exact Binding.');
    assert.ok(!rows.has(record.key), 'Archive keys must be unique.');
    assert.doesNotMatch(record.key, /backup-signing-key|completion-signing-key/);
    assert.equal(record.sha256, sha256(JSON.stringify(record.row)), 'Record digest must verify.');
    rows.set(record.key, record.row);
    if (!record.key.includes(':chunk:')) continue;
    const identity = /:chunk:([a-f0-9]{64}):([1-9][0-9]*)$/.exec(record.key);
    assert.ok(identity && typeof record.row === 'string');
    const chunk = Buffer.from(record.row, 'base64');
    assert.equal(chunk.toString('base64'), record.row, 'Chunk bytes must use canonical base64.');
    assert.equal(chunk.length, Number(identity[2]), 'Chunk length must match its address.');
    assert.equal(sha256(chunk), identity[1], 'Chunk content must match its address.');
  }

  const local = rows.get(prefix + ':root:local') as { files: Record<string, {
    bytes: number; sha256: string; chunks: { sha256: string; bytes: number; epoch?: number }[];
  }> } | undefined;
  const file = local?.files[expected.path];
  assert.ok(file && file.chunks.length > 0, 'The retained root must reference the written file.');
  const chunks = file.chunks.map(ref => {
    const chunk = rows.get(binding + (ref.epoch ?? scope.epoch) + ':chunk:' + ref.sha256 + ':' + ref.bytes);
    assert.equal(typeof chunk, 'string', 'Every written file chunk must exist in the downloaded archive.');
    return Buffer.from(chunk as string, 'base64');
  });
  const contents = Buffer.concat(chunks);
  assert.equal(contents.length, file.bytes);
  assert.equal(sha256(contents), file.sha256);
  assert.deepEqual(contents, Buffer.from(expected.contents, 'utf8'));

  const operation = rows.get(prefix + ':operation:' + expected.operationId) as { operationId?: string; status?: string } | undefined;
  assert.equal(operation?.operationId, expected.operationId, 'The archive must retain the exact write operation evidence.');
  assert.equal(operation?.status, 'SUCCEEDED');
  return archive;
}
