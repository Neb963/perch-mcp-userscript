import test from "node:test";
import assert from "node:assert/strict";
import { ArtifactStore } from "../../apps/extension/src/artifacts.js";
import { bytesToBase64, digest } from "../../apps/extension/src/native-types.js";
import { MemoryStore } from "../../apps/extension/src/storage.js";

test("operator reads retain legacy attachment bytes and unknown ownership regardless of the previous TTL", async () => {
  const backing = new MemoryStore();
  const id = "11111111-1111-4111-8111-111111111111";
  const generation = "22222222-2222-4222-8222-222222222222";
  const bytes = Uint8Array.of(0, 255, 1, 128, 10);
  const sha256 = await digest(bytes);
  const metadata = { id, workspaceId: "w", bindingRevision: 1, name: "private.bin",
    bytes: bytes.length, sha256, createdAt: 1_000, expiresAt: 601_000 };
  const manifest = { version: 1, length: bytes.length, hash: sha256, chunks: 1, generation };
  const chunk = `perch:artifacts:blob:${id}:${generation}:0`;
  const manifestKey = `perch:artifacts:manifest:${id}`;
  const unknown = "33333333-3333-4333-8333-333333333333";
  const orphan = `perch:artifacts:blob:${unknown}:${generation}:0`;
  const legacyRecord = { ...metadata, data: "unrecognized extra field" };
  await backing.set(`perch:artifact:${id}`, legacyRecord);
  await backing.set(`perch:artifact:${unknown}`, { ...legacyRecord, workspaceId: "unproven" });
  await backing.set(manifestKey, manifest);
  await backing.set(chunk, bytesToBase64(bytes));
  await backing.set(orphan, "AA==");
  const reader = new ArtifactStore(backing);
  const original = await Promise.all((await backing.list()).sort().map(async key => [key, await backing.get(key)]));

  assert.deepEqual(await reader.list(), [metadata]);
  assert.deepEqual(await reader.read(id, "w", 1), { metadata, bytes });
  await assert.rejects(reader.read(id, "other", 1), { code: "SCOPE_DENIED" });
  await assert.rejects(reader.read(id, "w", 2), { code: "SCOPE_DENIED" });
  await assert.rejects(reader.read(unknown), { code: "FILE_NOT_FOUND" });
  assert.deepEqual(await Promise.all((await backing.list()).sort().map(async key => [key, await backing.get(key)])), original);

  await backing.set(manifestKey, { ...manifest, hash: await digest(Uint8Array.of(9)) });
  await assert.rejects(reader.read(id), { code: "STORAGE_CORRUPT" });
  assert.equal(await backing.get(chunk), bytesToBase64(bytes));
  assert.equal(await backing.get(orphan), "AA==");
});
