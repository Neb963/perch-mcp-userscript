import assert from 'node:assert/strict';
import test from 'node:test';
import { boundEpochChunkKeys, BoundObjectStore, hasQuarantinedWorkspaceData, inspectBoundStage,
  readBoundCheckpoint, resolveBindingStorage } from '../../apps/extension/src/binding-storage.js';
import { MemoryStore } from '../../apps/extension/src/storage.js';
import { acknowledgeHistoricalStage, unresolvedHistoricalStages, exportHistoricalRecovery, listHistoricalRecoveryScopes } from '../../apps/extension/src/historical-recovery.js';
import { BrowserError, bytesToBase64, digest } from '../../apps/extension/src/native-types.js';
import { VirtualFileSystem, adoptBoundLocal, publishBoundPrivateFiles } from '../../apps/extension/src/vfs.js';
import type { NativeAdapter } from '../../apps/extension/src/adapter.js';

const tuple = { workspaceId: 'workspace-1', installationId: 'inst-1', assignmentGeneration: 1,
  bindingGeneration: 2, epoch: 3, generatorId: 'id-1', draftId: '' };
const encoder = new TextEncoder();
const payload = (files: Record<string, string>, label = 'snapshot') =>
  encoder.encode(JSON.stringify({version: 1, files, label}));
const fixtureBytes = Uint8Array.from([0, 255, 128, 17, 0]);
const checkpoint1 = 'checkpoint:11111111-1111-4111-8111-111111111111';
const checkpoint2 = 'checkpoint:22222222-2222-4222-8222-222222222222';

test('a transient Binding cleanup failure retries under the same authority and Stop cancels queued cleanup', async () => {
  let markSuccess!: () => void;
  const succeeded = new Promise<void>(resolve => { markSuccess = resolve; });
  class RetentionStore extends MemoryStore {
    calls = 0;
    alwaysUnavailable = false;
    async collectBindingOrphans() {
      this.calls++;
      if (this.calls === 1 || this.alwaysUnavailable)
        throw new BrowserError('STORAGE_UNAVAILABLE', 'Synthetic strict transaction abort.');
      markSuccess();
      return 0;
    }
  }
  const store = new RetentionStore();
  const scope = await resolveBindingStorage(tuple, () => undefined);
  const vfs = new VirtualFileSystem({} as NativeAdapter, store, tuple.workspaceId, undefined, scope);
  await assert.rejects(vfs.settleCheckpointRetention(), { code: 'STORAGE_UNAVAILABLE' });
  let deadline: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([succeeded, new Promise<never>((_, reject) => {
      deadline = setTimeout(() => reject(new Error('Retention did not retry independently.')), 2500);
    })]);
  } finally { clearTimeout(deadline); }
  assert.equal(store.calls, 2);

  store.alwaysUnavailable = true;
  await assert.rejects(vfs.settleCheckpointRetention(), { code: 'STORAGE_UNAVAILABLE' });
  vfs.closeRetentionMaintenance();
  await new Promise(resolve => setTimeout(resolve, 650));
  assert.equal(store.calls, 3);
});

test('Binding objects deduplicate unchanged binary chunks and preserve bytes, including empty files', async () => {
  const store = new MemoryStore();
  const scope = await resolveBindingStorage(tuple, () => undefined);
  const objects = new BoundObjectStore(store, scope, 4 * 1024 * 1024);
  const files = {'scratch/fixture.bin': bytesToBase64(fixtureBytes), 'scratch/empty.txt': ''};
  const local = payload(files);
  await objects.put('local', local);
  await objects.put(checkpoint1, local);
  const next = payload({...files, 'scratch/change.txt': 'dGV4dA=='}, 'next checkpoint');
  await objects.put(checkpoint2, next);
  assert.deepEqual(await objects.get('local'), local);
  assert.deepEqual(await objects.get(checkpoint2), next);
  const view = await objects.localView();
  assert.equal(view.files.length, 2);
  assert.deepEqual(await view.read('scratch/fixture.bin'), fixtureBytes);
  assert.equal((await view.read('scratch/empty.txt')).length, 0);
  assert.equal((await store.list()).filter((key) => key.includes(':chunk:')).length, 2);
  await objects.delete(checkpoint2);
  assert.equal(await objects.collectOrphans(), 0);
  assert.equal((await store.list()).filter(key=>key.includes(':chunk:')).length,2);
  assert.deepEqual(await objects.get(checkpoint1), local);
});

test('Epoch adoption verifies the old local snapshot and refuses uncertainty without crossing a Binding', async () => {
  const store = new MemoryStore();
  const scope = await resolveBindingStorage(tuple, () => undefined);
  const old = new BoundObjectStore(store, scope, 256 * 1024);
  await old.put('local', payload({'scratch/fixture.bin': bytesToBase64(fixtureBytes)}));
  await store.set('perch:workspace:workspace-1:journal:legacy', {id: 'legacy'});
  assert.equal(await hasQuarantinedWorkspaceData(store, tuple.workspaceId), true);
  const adapter = {} as NativeAdapter; // Adoption requires no native or network access.
  const next = await VirtualFileSystem.openBound(adapter, store, {...tuple, epoch: 4}, {assertCurrent: () => undefined});
  assert.deepEqual(await (await next.localView()).read('scratch/fixture.bin'), fixtureBytes);
  await store.set(scope.epochPrefix + ':journal:held', {
    id: 'held', state: 'UNKNOWN', paths: ['scratch/fixture.bin'], baseRevision: 'opaque',
  });
  await assert.rejects(VirtualFileSystem.openBound(adapter, store, {...tuple, epoch: 5}, {assertCurrent: () => undefined}),
    /Earlier Epoch has unresolved/);
  const replaced = await VirtualFileSystem.openBound(adapter, store, {...tuple, assignmentGeneration: 2, epoch: 5}, {assertCurrent: () => undefined});
  assert.deepEqual((await replaced.localView()).files, []);
  assert.equal(await hasQuarantinedWorkspaceData(store, tuple.workspaceId), true);
});

test('F06 repeated verified reconnects retain 5 and 20 MiB without new writes or records', async (context) => {
  class CountedStore extends MemoryStore {
    writes = 0;
    override async set<T>(key: string, value: T): Promise<void> {
      this.writes++;
      await super.set(key, value);
    }
    override async delete(key: string): Promise<void> {
      this.writes++;
      await super.delete(key);
    }
  }
  for (const sizeMiB of [5, 20]) {
    const store = new CountedStore();
    const scope = await resolveBindingStorage(tuple, () => undefined);
    const initial = new BoundObjectStore(store, scope, 64 * 1024 * 1024);
    const files: Record<string, string> = {};
    for (let file = 0; file < sizeMiB / 5; file++) {
      const bytes = new Uint8Array(5 * 1024 * 1024);
      // Unique chunks avoid accidentally benchmarking a repeated fill string.
      for (let offset = 0; offset < bytes.length; offset += 192 * 1024) {
        bytes[offset] = file;
        bytes[offset + 1] = offset / (192 * 1024);
      }
      files[`scratch/fixture-${file}.bin`] = bytesToBase64(bytes);
    }
    await initial.put('local', payload(files));
    const keys = await store.list();
    const writes = store.writes;
    const physicalBytes = (await Promise.all(keys.map(async key =>
      encoder.encode(key).length + encoder.encode(JSON.stringify(await store.get(key))).length)))
      .reduce((total, bytes) => total + bytes, 0);
    for (const epoch of [4, 5, 6, 7, 8, 33]) {
      const next = await VirtualFileSystem.openBound({} as NativeAdapter, store, {...tuple, epoch}, {assertCurrent: () => undefined});
      const view = await next.localView();
      assert.equal(view.files.reduce((total, file) => total + file.bytes, 0), sizeMiB * 1024 * 1024);
      assert.equal(await digest(await view.read('scratch/fixture-0.bin')), view.files[0]!.sha256);
      assert.deepEqual(await store.list(), keys, 'reconnect creates neither copied chunks nor duplicate root metadata');
      assert.equal(store.writes, writes, 'read-only adoption performs no GM-style set/delete');
    }
    context.diagnostic(`${sizeMiB} MiB decoded: ${keys.length} keys, ${physicalBytes} serialized bytes, unchanged over 6 reconnects`);
  }
});

test('F06 successor publishes unchanged historical bytes by reference and old GC preserves adopted bytes', async () => {
  const store = new MemoryStore();
  const oldScope = await resolveBindingStorage(tuple, () => undefined);
  const old = new BoundObjectStore(store, oldScope, 4 * 1024 * 1024);
  const original = {'scratch/fixture.bin': bytesToBase64(fixtureBytes)};
  await old.put('local', payload(original));
  await old.put(checkpoint1, payload(original));

  const nextScope = await resolveBindingStorage({...tuple, epoch:4}, () => undefined);
  const next = new BoundObjectStore(store, nextScope, 4 * 1024 * 1024);
  assert.equal(await next.adoptLocal(old), true);
  const originalKeys = (await store.list()).filter(key => key.includes(':chunk:'));

  await old.put('local', payload({'scratch/replacement.txt': 'cmVwbGFjZW1lbnQ='}));
  await old.delete(checkpoint1);
  assert.equal(await old.collectOrphans(), 0, 'ever-adoptable source cannot be swept by its former writer');

  await next.put('local', payload({...original, 'scratch/new.txt': 'bmV3'}));
  await next.put(checkpoint2, payload(original));
  assert.deepEqual(await (await next.localView()).read('scratch/fixture.bin'), fixtureBytes);
  const nextChunks = (await store.list()).filter(key => key.startsWith(nextScope.epochPrefix + ':chunk:'));
  assert.equal(nextChunks.length, 1, 'one changed file produces one current-Epoch chunk');
  const checkpointRoot = `${nextScope.epochPrefix}:root:${checkpoint2}`;
  assert.deepEqual(await boundEpochChunkKeys(store, nextScope.epochPrefix, [checkpointRoot]), originalKeys);
  assert.deepEqual(await readBoundCheckpoint(store, nextScope.epochPrefix, checkpoint2.slice('checkpoint:'.length)), payload(original));
  const foreign = await resolveBindingStorage({...tuple, assignmentGeneration:2, epoch:4}, () => undefined);
  await assert.rejects(new BoundObjectStore(store, foreign, 4 * 1024 * 1024).adoptLocal(old), /exact Binding/);
});

test('F06 keeps exact old v2 roots readable and rejects forged v3 future-Epoch refs', async () => {
  const store = new MemoryStore();
  const scope = await resolveBindingStorage(tuple, () => undefined);
  const path = 'scratch/fixture.bin';
  const sha256 = await digest(fixtureBytes);
  const encoded = bytesToBase64(fixtureBytes);
  const data = payload({[path]:encoded});
  const oldRoot = {version:2, sourceHash:await digest(data), sourceBytes:data.length,
    fields:{version:1, files:null, label:'snapshot'},
    files:{[path]:{sha256, bytes:fixtureBytes.length, chunks:[{sha256, bytes:fixtureBytes.length}]}}};
  const key = scope.epochPrefix + ':root:local';
  await store.set(key, oldRoot);
  await store.set(`${scope.epochPrefix}:chunk:${sha256}:${fixtureBytes.length}`, encoded);
  const old = new BoundObjectStore(store, scope, 4 * 1024 * 1024);
  assert.deepEqual(await old.get('local'), data);
  const next = new BoundObjectStore(store, await resolveBindingStorage({...tuple, epoch:4}, () => undefined), 4 * 1024 * 1024);
  assert.equal(await next.adoptLocal(old), true);
  assert.deepEqual(await (await next.localView()).read(path), fixtureBytes);

  await store.set(key, {...oldRoot, version:3, files:{[path]:{...oldRoot.files[path], chunks:[{sha256, bytes:fixtureBytes.length, epoch:4}]}}});
  await assert.rejects(old.get('local'), /chunk reference/);
});

test('F06 lost publication receipt preserves exact typed stage and prior inherited bytes', async () => {
  let loseAck = false;
  let loseReadback = false;
  class LostAckStore extends MemoryStore {
    override async set<T>(key: string, value: T): Promise<void> {
      if (loseAck && key.endsWith(':epoch:4:root:local')) {
        loseReadback = true;
        throw new Error('synthetic store outage before root write');
      }
      await super.set(key, value);
    }
    override async get<T>(key: string): Promise<T|undefined> {
      if (loseReadback && key.endsWith(':epoch:4:root:local')) {
        loseReadback = false;
        throw new Error('synthetic readback outage');
      }
      return super.get<T>(key);
    }
  }
  const store = new LostAckStore();
  const oldScope = await resolveBindingStorage(tuple, () => undefined);
  const nextScope = await resolveBindingStorage({...tuple, epoch:4}, () => undefined);
  const prior = new BoundObjectStore(store, oldScope, 4 * 1024 * 1024);
  const next = new BoundObjectStore(store, nextScope, 4 * 1024 * 1024);
  await prior.put('local', payload({'scratch/fixture.bin': bytesToBase64(fixtureBytes)}));
  assert.equal(await next.adoptLocal(prior), true);
  loseAck = true;
  await assert.rejects(next.put('local', payload({'scratch/replacement.txt': 'cmVwbGFjZW1lbnQ='})), /requires exact readback/);
  const allKeys = await store.list();
  const stageKey = allKeys.find(key => key.startsWith(nextScope.epochPrefix + ':stage:'))!;
  assert.ok(stageKey);
  const observed = await inspectBoundStage(store, nextScope.epochPrefix, stageKey.split(':').at(-1)!);
  assert.equal(observed.objectName, 'local');
  assert.equal(observed.observedState, 'PREVIOUS_ROOT');
  assert.notEqual(observed.previousSourceHash, observed.stagedSourceHash);
  const protectedKeys = await boundEpochChunkKeys(store, nextScope.epochPrefix, [stageKey]);
  assert.equal(protectedKeys.length, 2);
  assert.ok(protectedKeys.every(key => allKeys.includes(key)));
  assert.equal(await next.collectOrphans(), 0);
});

test('F06 admission counts encoded historical bytes and reserves the exact transient key peak', async () => {
  const store = new MemoryStore();
  const scope = await resolveBindingStorage(tuple, () => undefined);
  const prior = new BoundObjectStore(store, scope, 512 * 1024);
  const file = Uint8Array.from({length:192 * 1024}, (_, offset) => offset % 251);
  await prior.put('local', payload({'scratch/fixture.bin':bytesToBase64(file)}));
  const nextScope = await resolveBindingStorage({...tuple, epoch:4}, () => undefined);
  const next = new BoundObjectStore(store, nextScope, 225 * 1024);
  // Decoded source fits this cap, but its already-retained encoding does not.
  await assert.rejects(next.assertStorageRoom(0), /physical storage/);
  assert.equal(await next.adoptLocal(prior), true);
  assert.deepEqual(await (await next.localView()).read('scratch/fixture.bin'), file);

  const roomy = new BoundObjectStore(store, nextScope, 64 * 1024 * 1024);
  const initial = (await store.list()).length;
  for (let i = initial; i < 4095; i++) await store.set(`${scope.epochPrefix}:operation:fixture-${i}`, 'retained');
  await roomy.assertStorageRoom(0);
  await assert.rejects(roomy.put(checkpoint2, payload({})), /physical storage/);
  assert.equal((await store.list()).length, 4095, 'stage plus checkpoint must fit before either is written');
  assert.equal(await roomy.get(checkpoint2), undefined);
});

test('Invalidated Epoch cannot publish; lost pointer acknowledgement verifies without repeating the effect', async () => {
  let valid = true;
  let writeAfterCommit = false;
  class FaultStore extends MemoryStore {
    override async set<T>(key: string, value: T): Promise<void> {
      await super.set(key, value);
      if (key.includes(':chunk:') && !writeAfterCommit) valid = false;
      if (key.endsWith(':root:local') && writeAfterCommit) throw new Error('synthetic lost acknowledgement');
    }
  }
  const store = new FaultStore();
  const scope = await resolveBindingStorage(tuple, () => {
    if (!valid) throw new Error('synthetic stale epoch');
  });
  const objects = new BoundObjectStore(store, scope, 256 * 1024);
  const source = payload({'scratch/fixture.bin': bytesToBase64(fixtureBytes)});
  await assert.rejects(objects.put('local', source), /stale epoch/);
  assert.equal(await objects.get('local'), undefined);
  writeAfterCommit = true;
  valid = true;
  await objects.put('local', source);
  assert.deepEqual(await objects.get('local'), source);
  assert.ok((await store.list()).every((key) => !key.includes(':stage:')));
  const constrained = new BoundObjectStore(new MemoryStore(), scope, 100);
  await assert.rejects(constrained.put('local', source), /physical storage/);
});

test('REM-R34 fallback Binding collection preserves exact bytes even after the stage disappears', async () => {
  const store = new MemoryStore();
  const scope = await resolveBindingStorage(tuple, () => undefined);
  const objects = new BoundObjectStore(store, scope, 4 * 1024 * 1024);
  const files = Object.fromEntries(Array.from({length: 35}, (_, i) => [
    'scratch/file-' + i, bytesToBase64(Uint8Array.of(i)),
  ]));
  await objects.put(checkpoint1, payload(files));
  const root = await store.get(scope.epochPrefix + ':root:' + checkpoint1);
  await store.set(scope.epochPrefix + ':stage:unknown', {root});
  await objects.delete(checkpoint1);
  const retained=(await store.list()).filter(key=>key.includes(':chunk:')).sort();
  assert.equal(retained.length,35);
  assert.equal(await objects.collectOrphans(), 0);
  await store.delete(scope.epochPrefix + ':stage:unknown'); // Operator reconciled this synthetic intent.
  assert.equal(await objects.collectOrphans(), 0);
  assert.deepEqual((await store.list()).filter(key=>key.includes(':chunk:')).sort(),retained);
});

test('historical stage acknowledgement requires both retained manifests and rechecks their bytes', async () => {
  const store = new MemoryStore();
  await store.set('perch:installation-id', tuple.installationId);
  const scope = await resolveBindingStorage(tuple, () => undefined);
  const objects = new BoundObjectStore(store, scope, 4 * 1024 * 1024);
  const rootKey = scope.epochPrefix + ':root:local';
  const stageId = '12345678-1111-4111-8111-111111111111';
  const stageKey = scope.epochPrefix + ':stage:' + stageId;
  const ackKey = scope.epochPrefix + ':stage-ack:' + stageId;
  const prior = Uint8Array.of(1, 2, 3);
  const intended = Uint8Array.of(4, 5, 6);
  await objects.put('local', payload({'scratch/prior':bytesToBase64(prior)}));
  const previous = await store.get(rootKey);
  await objects.put('local', payload({'scratch/intended':bytesToBase64(intended)}));
  const root = await store.get(rootKey);
  await store.set(stageKey, {objectName:'local', root, previous});
  const priorChunk = scope.epochPrefix + ':chunk:' + await digest(prior) + ':3';
  const intendedChunk = scope.epochPrefix + ':chunk:' + await digest(intended) + ':3';

  // An observed valid current pointer cannot establish a missing previous file.
  await store.delete(priorChunk);
  await assert.rejects(inspectBoundStage(store, scope.epochPrefix, stageId), /chunk/);
  assert.equal(await store.get(ackKey), undefined);
  await store.set(priorChunk, bytesToBase64(prior));
  const inspected = await inspectBoundStage(store, scope.epochPrefix, stageId);
  assert.equal(inspected.observedState, 'STAGED_ROOT');
  await acknowledgeHistoricalStage(store, scope.epochPrefix, inspected, 'Verified both retained manifests.');
  assert.deepEqual(await unresolvedHistoricalStages(store, scope.epochPrefix, [stageKey]), []);

  // A later corrupt staged chunk invalidates acknowledgement without deleting evidence.
  await store.set(intendedChunk, bytesToBase64(prior));
  assert.deepEqual(await unresolvedHistoricalStages(store, scope.epochPrefix, [stageKey]), [stageKey]);
  assert.ok(await store.get(ackKey));
  assert.ok(await store.get(stageKey));
  await assert.rejects(VirtualFileSystem.openBound({} as NativeAdapter, store, {...tuple, epoch:4},
    {assertCurrent:() => undefined}), /Earlier Epoch has unresolved/);
});

test('invalid historical manifest paths remain exportable as quarantined raw evidence', async () => {
  const store = new MemoryStore();
  await store.set('perch:installation-id', tuple.installationId);
  const scope = await resolveBindingStorage(tuple, () => undefined);
  const key = scope.epochPrefix + ':root:local';
  const malformed = {version:3, sourceHash:'0'.repeat(64), sourceBytes:0, fields:{},
    files:{'../outside':{sha256:'0'.repeat(64), bytes:0, chunks:[]}}};
  await store.set(key, malformed);
  const selected = (await listHistoricalRecoveryScopes(store))[0]!;
  const archive = JSON.parse(await exportHistoricalRecovery(store, selected.id));
  assert.match(archive.metadataWarning, /could not be parsed/);
  assert.deepEqual(archive.records.find((r:{key:string}) => r.key === key).row, malformed);
  assert.deepEqual(await store.get(key), malformed);
});

test('failed Binding publication with exact unchanged pointer and verified bytes is a known quota rejection', async () => {
  class QuotaStore extends MemoryStore {
    rejectRoot = false;
    pointerAttempts = 0;
    phase: unknown;
    override async set<T>(key: string,value: T): Promise<void> {
      if (key.includes(':stage:')) this.phase=(value as {phase?:unknown}).phase;
      if (this.rejectRoot && key.endsWith(':root:local')) {
        this.pointerAttempts++;
        assert.equal(this.phase,'PUBLISHING','marker precedes attempted pointer write');
        throw new BrowserError('QUOTA_EXCEEDED','synthetic strict transaction quota rejection');
      }
      await super.set(key,value);
    }
  }
  const store = new QuotaStore();
  const scope = await resolveBindingStorage(tuple, () => undefined);
  const old = new BoundObjectStore(store,scope,4*1024*1024);
  const original = payload({'scratch/prior':'AQID'});
  const intended = payload({'scratch/next':'BAUG'});
  await old.put('local',original);
  const initial = await store.get(scope.epochPrefix+':root:local');
  store.rejectRoot=true;
  await assert.rejects(old.put('local',intended),(error:unknown) =>
    error instanceof BrowserError && error.code==='QUOTA_EXCEEDED');
  assert.equal(store.pointerAttempts,1);
  assert.deepEqual(await store.get(scope.epochPrefix+':root:local'),initial);
  assert.deepEqual(await old.get('local'),original);
  assert.ok((await store.list()).every(k=>!k.includes(':stage:')));

  const successorScope=await resolveBindingStorage({...tuple,epoch:4},()=>undefined);
  const successor=new BoundObjectStore(store,successorScope,4*1024*1024);
  await successor.adoptLocal(old);
  await assert.rejects(successor.put('local',intended),(error:unknown) =>
    error instanceof BrowserError && error.code==='QUOTA_EXCEEDED');
  assert.equal(store.pointerAttempts,2);
  assert.equal(await store.get(successorScope.epochPrefix+':root:local'),undefined);
  assert.deepEqual(await successor.get('local'),original);
  assert.deepEqual(await old.get('local'),original);
  assert.ok((await store.list()).every(k=>!k.includes(':stage:')));
});

test('Binding publication fences pointer changes during permit acquisition and successful byte readback', async () => {
  class RacingStore extends MemoryStore {
    rootKey = '';
    replacement: unknown;
    raceAfterRoot = false;
    readingPublished = false;
    attempts = 0;
    override async set<T>(key: string, value: T): Promise<void> {
      await super.set(key,value);
      if (key === this.rootKey) {
        this.attempts++;
        if (this.raceAfterRoot) this.readingPublished = true;
      }
    }
    override async get<T>(key: string): Promise<T|undefined> {
      const result = await super.get<T>(key);
      if (this.readingPublished && key.includes(':chunk:')) {
        this.readingPublished = false;
        await super.set(this.rootKey,this.replacement);
      }
      return result;
    }
  }
  const store = new RacingStore();
  const scope = await resolveBindingStorage(tuple,() => undefined);
  const objects = new BoundObjectStore(store,scope,4*1024*1024);
  store.rootKey = scope.epochPrefix + ':root:local';
  const prior = payload({'scratch/prior':'AQID'});
  const competing = payload({'scratch/competing':'BAUG'});
  const intended = payload({'scratch/intended':'BwgJ'});
  await objects.put('local',competing);
  store.replacement = await store.get(store.rootKey);
  await objects.put('local',prior);
  const priorRoot = await store.get(store.rootKey);
  const baseline = store.attempts;
  await assert.rejects(objects.put('local',intended,async () => {
    await store.set(store.rootKey,store.replacement);
  }), (error:unknown) => error instanceof BrowserError && error.code === 'STALE_REVISION');
  assert.equal(store.attempts,baseline+1,'Only the competing writer changed the pointer');
  assert.deepEqual(await objects.get('local'),competing);
  const conflicted = (await store.list()).filter(key=>key.includes(':stage:'));
  assert.equal(conflicted.length,1);
  assert.equal((await store.get<{phase:string}>(conflicted[0]!))?.phase,'PUBLISHING');

  await store.set(store.rootKey,priorRoot);
  store.raceAfterRoot = true;
  await assert.rejects(objects.put('local',intended), (error:unknown) =>
    error instanceof BrowserError && error.code === 'EFFECT_UNKNOWN');
  assert.deepEqual(await objects.get('local'),competing);
  const retained = (await store.list()).filter(key=>key.includes(':stage:'));
  assert.equal(retained.length,2);
  for(const key of retained)assert.equal((await store.get<{phase:string}>(key))?.phase,'PUBLISHING');
  assert.equal(await objects.collectOrphans(),0,'Both staged and prior bytes remain protected');
});

test('unchanged publication, historical adoption and stage inspection reject pointer changes during byte readback', async () => {
  class ReadRaceStore extends MemoryStore {
    rootKey = '';
    replacement: unknown;
    armed = false;
    override async get<T>(key: string): Promise<T|undefined> {
      const value = await super.get<T>(key);
      if (this.armed && key.includes(':chunk:')) {
        this.armed = false;
        await super.set(this.rootKey, this.replacement);
      }
      return value;
    }
  }
  const store = new ReadRaceStore();
  const scope = await resolveBindingStorage(tuple, () => undefined);
  const objects = new BoundObjectStore(store, scope, 4 * 1024 * 1024);
  store.rootKey = scope.epochPrefix + ':root:local';
  const prior = payload({'scratch/prior':'AQID'});
  const competing = payload({'scratch/competing':'BAUG'});
  await objects.put('local', competing);
  store.replacement = await store.get(store.rootKey);
  await objects.put('local', prior);
  const oldRoot = await store.get(store.rootKey);
  const stale = (error: unknown) => error instanceof BrowserError && error.code === 'STALE_REVISION';

  store.armed = true;
  await assert.rejects(objects.put('local', prior), stale);
  assert.deepEqual(await objects.get('local'), competing);
  await store.set(store.rootKey, oldRoot);
  const successorScope = await resolveBindingStorage({...tuple, epoch:4}, () => undefined);
  const successor = new BoundObjectStore(store, successorScope, 4 * 1024 * 1024);
  store.armed = true;
  await assert.rejects(successor.adoptLocal(objects), stale);
  assert.equal(await successor.get('local'), undefined);

  // A stage read must not return evidence about a pointer replaced during
  // the final observed-root readback, even when both byte sets are valid.
  await store.set(store.rootKey, oldRoot);
  const stageId = '12345678-1111-4111-8111-111111111111';
  const stageKey = scope.epochPrefix + ':stage:' + stageId;
  await store.set(stageKey, {objectName:'local',root:oldRoot});
  let reads = 0;
  const originalGet = store.get.bind(store);
  store.get = async <T>(key:string): Promise<T|undefined> => {
    if (key.includes(':chunk:') && ++reads === 2) store.armed = true;
    return originalGet<T>(key);
  };
  await assert.rejects(inspectBoundStage(store,scope.epochPrefix,stageId), stale);
  assert.deepEqual(await store.get(stageKey), {objectName:'local',root:oldRoot});
  assert.equal(await store.get(scope.epochPrefix + ':stage-ack:' + stageId), undefined);
});


test('restricted current read-only Binding inherits verified earlier bytes without publication or mutation',async()=>{
  const store=new MemoryStore();
  const original=await resolveBindingStorage(tuple,()=>undefined);
  const prior=new BoundObjectStore(store,original,256*1024);
  await prior.put('local',payload({'scratch/fixture.bin':bytesToBase64(fixtureBytes)}));
  const before=await store.list();
  const snapshot=await Promise.all(before.map(async key=>[key,await store.get(key)]));
  const current=await VirtualFileSystem.openBound({} as NativeAdapter,store,{...tuple,epoch:4},
    {assertCurrent:()=>undefined,readOnly:true,attachReadOnly:true});
  assert.deepEqual(await (await current.localView()).read('scratch/fixture.bin'),fixtureBytes);
  assert.equal(current.scope?.readOnly,true);
  await assert.rejects(current.writeLocalBatch([{path:'scratch/change.txt',bytes:fixtureBytes}],(await current.localView()).revision.value),/read-only/);
  assert.deepEqual(await store.list(),before);
  assert.deepEqual(await Promise.all(before.map(async key=>[key,await store.get(key)])),snapshot);
  const historical=await VirtualFileSystem.openBound({} as NativeAdapter,store,{...tuple,epoch:4},
    {assertCurrent:()=>undefined,readOnly:true});
  assert.deepEqual((await historical.localView()).files,[]);
});


test('Private publication fences the original revision across intent persistence and complete manifest readback', async () => {
  class IntentRaceStore extends MemoryStore {
    rootKey = '';
    replacement: unknown;
    race: 'intent'|'readback'|undefined;
    published = false;
    rootReads = 0;
    override async set<T>(key:string,value:T):Promise<void> {
      await super.set(key,value);
      if (this.race==='intent' && key.includes(':journal:')) {
        this.race=undefined;
        await super.set(this.rootKey,this.replacement);
      } else if (this.race==='readback' && key===this.rootKey) {
        this.published=true;
      }
    }
    override async get<T>(key:string):Promise<T|undefined> {
      // The object store verifies the exact new pointer twice. Only then
      // replace it, before the VFS projects the complete local revision.
      if(this.race==='readback' && this.published && key===this.rootKey && ++this.rootReads===3) {
        this.race=undefined;
        await super.set(this.rootKey,this.replacement);
      }
      return super.get<T>(key);
    }
  }
  const store=new IntentRaceStore();
  const scope=await resolveBindingStorage(tuple,()=>undefined);
  const objects=new BoundObjectStore(store,scope,4*1024*1024);
  store.rootKey=scope.epochPrefix+':root:local';
  const local=(generation:number,files:Record<string,string>)=>
    encoder.encode(JSON.stringify({version:1,files,lastHash:'',generation}));
  // Include the intended file in the competing manifest: checking only the
  // written file would falsely project its unrelated revision as success.
  const competing=local(3,{'scratch/other':'BAUG','scratch/intended':'BwgJ'});
  await objects.put('local',competing);
  store.replacement=await store.get(store.rootKey);
  const initial=local(1,{'scratch/prior':'AQID'});
  await objects.put('local',initial);
  const initialRoot=await store.get(store.rootKey);
  const before=(await objects.localView()).revision.value;
  const writes=[{path:'scratch/intended',bytes:Uint8Array.of(7,8,9)}];
  store.race='intent';
  await assert.rejects(publishBoundPrivateFiles(objects,writes,before,'fixture-intent','SOURCE'),{code:'STALE_REVISION'});
  assert.deepEqual(await objects.get('local'),competing);
  const journals=async()=>Promise.all((await store.list()).filter(key=>key.includes(':journal:'))
    .map(key=>store.get<{state:string;gatewayOperationId:string}>(key)));
  assert.equal((await journals()).find(row=>row?.gatewayOperationId==='fixture-intent')?.state,'REJECTED');
  await store.set(store.rootKey,initialRoot);
  store.race='readback';
  await assert.rejects(publishBoundPrivateFiles(objects,writes,before,'fixture-readback','SOURCE'),{code:'EFFECT_UNKNOWN'});
  assert.deepEqual(await objects.get('local'),competing);
  assert.equal((await journals()).find(row=>row?.gatewayOperationId==='fixture-readback')?.state,'UNKNOWN');
});


test('Adapter-free Binding adoption preserves exact scope and rejects stale authority before returning', async () => {
  class RevokingStore extends MemoryStore {
    revokeOnList=false;
    revoked=false;
    override async list(): Promise<string[]> {
      const keys=await super.list();
      if(this.revokeOnList)this.revoked=true;
      return keys;
    }
  }
  const store=new RevokingStore();
  const older=await resolveBindingStorage(tuple,()=>undefined);
  await new BoundObjectStore(store,older,4*1024*1024).put('local',payload({'scratch/old':'AQID'}));
  const scope=await resolveBindingStorage({...tuple,epoch:4},()=>{
    if(store.revoked)throw new BrowserError('SCOPE_DENIED','revoked');
  });
  const current=new BoundObjectStore(store,scope,4*1024*1024);
  const before=await store.list();
  await adoptBoundLocal(current);
  assert.deepEqual(await (await current.localView()).read('scratch/old'),Uint8Array.of(1,2,3));
  assert.deepEqual(await store.list(),before,'Adoption must not publish or duplicate retained bytes');
  const foreign=await resolveBindingStorage({...tuple,assignmentGeneration:2,epoch:4},scope.assertCurrent);
  const empty=new BoundObjectStore(store,foreign,4*1024*1024);
  await adoptBoundLocal(empty);
  assert.equal(await empty.get('local'),undefined);
  store.revokeOnList=true;
  await assert.rejects(adoptBoundLocal(new BoundObjectStore(store,foreign,4*1024*1024)),
    (error:unknown)=>error instanceof BrowserError&&error.code==='SCOPE_DENIED');
});
