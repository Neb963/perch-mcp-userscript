import { nextGeneration } from '../../../packages/contracts/src/target.js';
import { assertNoFilePathConflicts } from '../../../packages/contracts/src/paths.js';
import { ToolError } from '../../../packages/contracts/src/errors.js';
import { isCanonicalUuid } from '../../../packages/contracts/src/uuid.js';
import { NativeAdapter, NativeEffectNotInvoked } from './adapter.js';
import { BindingPublicationRejected, BoundObjectStore, readBoundCheckpoint, resolveBindingStorage, type BindingStorageIdentity, type BindingStorageScope } from './binding-storage.js';
import { unresolvedHistoricalStages } from './historical-recovery.js';
import { ChunkStore } from './storage.js';
import type { ActiveSegmentPermit } from './segment-invocation.js';
import type { PublicationProgress } from './native-types.js';
import type { TransferPublication } from './transfer-state.js';
import { BrowserError, base64ToBytes, bytesToBase64, canonicalPath, digest, equalBytes, equalIdentity, isUint8Array, snapshotRevision, utf8, type FileWrite, type KeyValueStore, type MutationResult, type NativeIdentity, type NativeSnapshot } from './native-types.js';
export interface WorkspaceSnapshot extends NativeSnapshot { nativeRevision: string; generation: number }
interface StoredSource { version: 1; identity: NativeIdentity; files: Record<string, string>; revision: string; createdAt: number; label: string; pinned: boolean }
export interface CheckpointSummary {
  id: string; revision: string; createdAt: number; label: string; pinned: boolean; bytes: number;
  sha256?: string; fileCount?: number; sourceBytes?: number; epoch?: number;
}
export interface LocalState { version: 1; files: Record<string, string>; lastHash: string; generation: number }
type AssertOperationCurrent = () => void | Promise<void>;
type AuthorizePublication = () => Promise<ActiveSegmentPermit|void>;
type ObservePublication = (progress:PublicationProgress)=>void;
function validatePublicationManifest(files:Record<string,unknown>):void {
  try{assertNoFilePathConflicts(Object.keys(files));}
  catch(error){if(error instanceof ToolError)throw new BrowserError(error.code,error.message,error.recovery);throw error;}
}
export interface Journal { id: string; state: 'INTENT' | 'DISPATCHED' | 'SUCCEEDED' | 'PARTIAL' | 'UNKNOWN' | 'REJECTED'; paths: string[]; baseRevision: string; checkpointId?: string; kind?: 'SOURCE'|'IMPORT'|'SAVE'; createdAt: number; resolvedByOperator?: boolean; inspectedRevision?: string; resolvedAt?: number; operatorEvidence?: string;
  gatewayOperationId?: string; plannedHash?: string; plannedPaths?: Record<string,string|null>; identity?: NativeIdentity;
  plannedLocalRevision?:string;
  operatorStageId?:string;
  committed?: string[]; uncertainPaths?: string[]; verifiedNativeRevision?: string;
  causeCode?:string;
  resolvedByReadback?: boolean; resolutionMode?: 'VERIFIED_INTENDED_BYTES'|'ADOPTED_CURRENT_SAVED_SOURCE'|'ADOPTED_CURRENT_DRAFT'|'ADOPTED_CURRENT_IMPORT_CACHE'|'SUPERSEDED_BINDING';
}
interface OperatorFilePublication {
  journalId: string;
  stageId: string;
  path: string;
  sha256: string;
  expectedLocalRevision: string;
}
/** Read only the journal correlated to the exact original transfer publication. */
export async function readTransferPublicationReceipt(store:KeyValueStore,scope:Pick<BindingStorageScope,'bindingPrefix'|'epoch'>|undefined,
    operationId:string,path:string,epochPrefix:string) {
    if (!scope || !/^[A-Za-z0-9_-]{1,128}$/.test(operationId) || canonicalPath(path) !== path ||
        !epochPrefix.startsWith(scope.bindingPrefix + ':epoch:') ||
        !/^[1-9][0-9]{0,15}$/.test(epochPrefix.slice(scope.bindingPrefix.length + ':epoch:'.length)) ||
        Number(epochPrefix.slice(scope.bindingPrefix.length + ':epoch:'.length)) > scope.epoch)
      throw new BrowserError('BINDING_MISMATCH', 'Transfer journal requires the exact Binding and Epoch.');
    const prefix = epochPrefix + ':journal:';
    const keys = (await store.list()).filter(key => key.startsWith(prefix));
    if (keys.length > 4096) throw new BrowserError('LIMIT_EXCEEDED', 'Transfer journal scope exceeds its record limit.');
    let matched: Journal | undefined;
    for (const key of keys) {
      const row = await store.get<Journal>(key);
      if (row?.gatewayOperationId !== operationId || row.kind !== 'SOURCE' || row.paths?.length !== 1 || row.paths[0] !== path) continue;
      if (matched || key !== prefix + row.id || !['INTENT', 'DISPATCHED', 'SUCCEEDED', 'REJECTED', 'PARTIAL', 'UNKNOWN'].includes(row.state))
        throw new BrowserError('STORAGE_CORRUPT', 'Exact transfer publication journal is ambiguous.');
      matched = row;
    }
    if (!matched) return undefined;
    const state = ['INTENT', 'DISPATCHED'].includes(matched.state) ? 'UNKNOWN' : matched.state;
    return {state, revision: matched.inspectedRevision, nativeRevision: matched.verifiedNativeRevision,
      committed: matched.committed ?? [], uncertainPaths: matched.uncertainPaths ?? [],
      settled: matched.resolvedByReadback === true || matched.resolvedByOperator === true};
}

function verifyCheckpointMetadata(value: unknown, id: string, epoch?: number): CheckpointSummary {
  const row = value as CheckpointSummary | undefined;
  if (!row || row.id !== id || !/^[a-f0-9-]{36}$/.test(id) || typeof row.revision !== 'string' ||
      !Number.isSafeInteger(row.createdAt) || typeof row.label !== 'string' ||
      typeof row.pinned !== 'boolean' || !Number.isSafeInteger(row.bytes) || row.bytes < 0 ||
      (row.sha256 !== undefined && !/^[a-f0-9]{64}$/.test(row.sha256)))
    throw new BrowserError('STORAGE_CORRUPT', 'Checkpoint metadata is malformed and was preserved.');
  return {...row, ...(epoch !== undefined ? {epoch} : {})};
}

export async function listCheckpointMetadata(store: KeyValueStore, prefix: string, epoch?: number,
    keys?: string[]): Promise<CheckpointSummary[]> {
  const marker = prefix + ':checkpoint:';
  const exact = (keys ?? await store.list()).filter(key => key.startsWith(marker));
  if (exact.length > 4096) throw new BrowserError('LIMIT_EXCEEDED', 'Checkpoint metadata exceeds its retained scope budget.');
  const result: CheckpointSummary[] = [];
  for (const key of exact) {
    const id = key.slice(marker.length);
    result.push(verifyCheckpointMetadata(await store.get(key), id, epoch));
  }
  return result.sort((a,b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id));
}

export async function pinCheckpointMetadata(store: KeyValueStore, prefix: string, id: string, pinned: boolean): Promise<void> {
  if (!/^[a-f0-9-]{36}$/.test(id) || typeof pinned !== 'boolean')
    throw new BrowserError('INVALID_INPUT', 'Choose an exact checkpoint and pin state.');
  const key = prefix + ':checkpoint:' + id;
  const row = verifyCheckpointMetadata(await store.get(key), id);
  if (row.pinned === pinned) return;
  await store.set(key, {...row, pinned});
  const observed = verifyCheckpointMetadata(await store.get(key), id);
  if (observed.pinned !== pinned || observed.sha256 !== row.sha256)
    throw new BrowserError('EFFECT_UNKNOWN', 'Checkpoint pin change could not be verified.');
}

async function readCheckpointData(store: KeyValueStore, prefix: string, id: string,
  raw: Uint8Array | undefined): Promise<StoredSource> {
  if (!/^[a-f0-9-]{36}$/.test(id)) throw new BrowserError('INVALID_INPUT', 'Invalid Checkpoint ID.');
  if (!raw) throw new BrowserError('FILE_NOT_FOUND', 'Checkpoint missing.');
  const metadata = verifyCheckpointMetadata(await store.get(`${prefix}:checkpoint:${id}`), id);
  if ((metadata.sha256 && await digest(raw) !== metadata.sha256) || raw.length !== metadata.bytes)
    throw new BrowserError('STORAGE_CORRUPT', 'Checkpoint bytes differ from the persisted receipt.');
  try {
    const saved = JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(raw)) as StoredSource;
    if (!saved || saved.version !== 1 || !saved.identity || !saved.files ||
        typeof saved.files !== 'object' || Array.isArray(saved.files) ||
        saved.revision !== metadata.revision || !/^\d+:[a-f0-9]{64}$/.test(saved.revision))
      throw new Error('invalid-checkpoint');
    return saved;
  } catch {
    throw new BrowserError('STORAGE_CORRUPT', 'Checkpoint contents are malformed and were preserved.');
  }
}

export async function readHistoricalCheckpoint(store: KeyValueStore, prefix: string, id: string): Promise<StoredSource> {
  return readCheckpointData(store, prefix, id, await readBoundCheckpoint(store, prefix, id));
}
export async function readLocalState(chunks:ChunkStore|BoundObjectStore): Promise<LocalState> { const raw = await chunks.get('local'); if (!raw) return { version: 1, files: {}, lastHash: '', generation: 0 }; try { const data = JSON.parse(new TextDecoder().decode(raw)) as LocalState; if (data.version !== 1 || !data.files || !Number.isSafeInteger(data.generation) || data.generation < 0) throw new Error(); for (const path of Object.keys(data.files)) if (!canonicalPath(path).startsWith('scratch/') && !path.startsWith('imports/')) throw new Error(); return data; } catch { throw new BrowserError('STORAGE_CORRUPT', 'Local filesystem manifest is invalid; export and recover it before writing.'); } }

export async function readUnresolvedJournals(store:KeyValueStore,prefix:string,keys?:readonly string[]):Promise<Journal[]> {
  const result: Journal[] = [];
  for (const key of (keys ?? await store.list()).filter(k => k.startsWith(`${prefix}:journal:`))) {
    const row = await store.get<Journal>(key);
    if (!row || typeof row !== 'object' || Array.isArray(row) ||
        typeof row.id !== 'string' || key !== `${prefix}:journal:${row.id}` ||
        !['INTENT','DISPATCHED','PARTIAL','UNKNOWN','SUCCEEDED','REJECTED'].includes(row.state) ||
        !Array.isArray(row.paths) || row.paths.some(path=>typeof path!=='string') ||
        typeof row.baseRevision !== 'string')
      throw new BrowserError('STORAGE_CORRUPT','A local operation journal is malformed. It has not been removed or acknowledged.');
    if (['INTENT','DISPATCHED','PARTIAL','UNKNOWN'].includes(row.state) &&
        row.resolvedByOperator !== true && row.resolvedByReadback !== true) result.push(row);
  }
  return result;
}

export function computeConflictingJournals(unresolved: readonly Journal[], paths: readonly string[]): Journal[] {
  const hasNative = paths.some(path => !path.startsWith('scratch/'));
  const targetPaths = new Set(paths);
  return unresolved.filter(j => j.kind !== 'IMPORT' &&
    ((j.kind === 'SAVE' && hasNative) || j.paths.some(path => targetPaths.has(path))));
}

export async function planSourceWrites(
  beforeFiles: Record<string, Uint8Array>,
  writes: readonly FileWrite[],
  maxBytes: number,
): Promise<{ planned: Record<string, Uint8Array>; plannedPaths: Record<string, string | null> }> {
  if (!writes.length || writes.length > 1000) throw new BrowserError('LIMIT_EXCEEDED', 'Batch requires 1–1000 files.');
  validatePublicationManifest(beforeFiles);
  const planned = { ...beforeFiles };
  const seen = new Set<string>();
  for (const write of writes) {
    canonicalPath(write.path);
    if (write.path.startsWith('imports/')) throw new BrowserError('PATH_DENIED', 'Imported source snapshots are read-only.');
    const lower = write.path.toLowerCase();
    if (seen.has(lower)) throw new BrowserError('PATH_DENIED', 'Duplicate path in batch.');
    seen.add(lower);
    if (Object.keys(planned).some(path => path !== write.path && path.toLowerCase() === lower))
      throw new BrowserError('PATH_DENIED', 'Case-colliding path.');
    if (write.bytes === null) {
      if (write.path === 'main.pjs' || write.path === 'index.html')
        throw new BrowserError('PATH_DENIED', 'Native panels cannot be deleted.');
      if (!(write.path in planned)) throw new BrowserError('FILE_NOT_FOUND', 'Delete target missing.');
      delete planned[write.path];
    } else {
      if (write.bytes.length > 16 * 1024 * 1024)
        throw new BrowserError('QUOTA_EXCEEDED', 'File exceeds configured 16 MiB inline local file budget.');
      if (write.path === 'main.pjs' || write.path === 'index.html')
        new TextDecoder('utf-8', { fatal: true }).decode(write.bytes);
      planned[write.path] = write.bytes.slice();
    }
  }
  validatePublicationManifest(planned);
  if (Object.values(planned).reduce((n, b) => n + b.length, 0) > maxBytes)
    throw new BrowserError('QUOTA_EXCEEDED', 'Workspace exceeds configured total local budget.');
  const plannedPaths: Record<string, string | null> = {};
  for (const write of writes) plannedPaths[write.path] = write.bytes === null ? null : await digest(write.bytes);
  return { planned, plannedPaths };
}

export async function observeWorkspaceRevision(
  store: KeyValueStore,
  prefix: string,
  local: LocalState,
  identity: NativeIdentity,
  files: Record<string, Uint8Array>,
  writeObservation: boolean,
): Promise<{ hash: string; generation: number; revision: string }> {
  const hash = await snapshotRevision(identity, files);
  const key = `${prefix}:observation`;
  const persisted = await store.get<{ generation: number; hash: string }>(key);
  const observed = persisted ?? { generation: local.generation, hash: local.lastHash };
  if (!Number.isSafeInteger(observed.generation) || observed.generation < 0 || typeof observed.hash !== 'string')
    throw new BrowserError('STORAGE_CORRUPT', 'Invalid local revision observation.');
  if (hash !== observed.hash) {
    observed.generation++;
    observed.hash = hash;
    if (writeObservation) await store.set(key, observed);
  }
  return { hash, generation: observed.generation, revision: `${observed.generation}:${hash}` };
}

export async function matchesPlannedFiles(
  files: Record<string, Uint8Array>,
  plannedPaths: Record<string, string | null> | undefined,
  plannedHash: string | undefined,
): Promise<boolean> {
  if (!plannedPaths || !plannedHash) return false;
  for (const [path, hash] of Object.entries(plannedPaths)) {
    const bytes = files[path];
    if (hash === null ? bytes !== undefined : !bytes || await digest(bytes) !== hash) return false;
  }
  return true;
}

export async function listBindingCheckpoints(store: KeyValueStore, bindingPrefix: string): Promise<CheckpointSummary[]> {
  const marker = bindingPrefix + ':epoch:';
  const keys = (await store.list()).filter(key => key.startsWith(marker) &&
    /^\d+:checkpoint:[a-f0-9-]{36}$/.test(key.slice(marker.length)));
  if (keys.length > 4096) throw new BrowserError('LIMIT_EXCEEDED', 'Binding checkpoint retention is too large.');
  const rows: CheckpointSummary[] = [];
  for (const key of keys) {
    const match = /^(\d+):checkpoint:([a-f0-9-]{36})$/.exec(key.slice(marker.length))!;
    const epoch = Number(match[1]);
    if (!Number.isSafeInteger(epoch) || epoch < 1)
      throw new BrowserError('STORAGE_CORRUPT', 'Checkpoint Epoch metadata is malformed.');
    rows.push(verifyCheckpointMetadata(await store.get(key), match[2]!, epoch));
  }
  return rows.sort((a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id));
}

export async function createBoundCheckpointRecord(
  store: KeyValueStore,
  chunks: ChunkStore | BoundObjectStore,
  prefix: string,
  source: { identity: NativeIdentity; files: Record<string, Uint8Array>; revision: string },
  label: string,
  pinned: boolean,
  assertWritable: () => Promise<void>,
  checkNonBoundQuota?: (encodedLength: number) => Promise<void>,
): Promise<{
  id: string; revision: string; sha256: string; bytes: number;
  identity: NativeIdentity; pinned: boolean; fileCount: number; sourceBytes: number;
}> {
  await assertWritable();
  const id = crypto.randomUUID();
  const entries = Object.entries(source.files);
  const sourceBytes = entries.reduce((sum, [, bytes]) => sum + bytes.length, 0);
  const data: StoredSource = {
    version: 1, identity: source.identity,
    files: Object.fromEntries(entries.map(([path, bytes]) => [path, bytesToBase64(bytes)])),
    revision: source.revision, createdAt: Date.now(), label: label.slice(0, 200), pinned,
  };
  const encoded = utf8.encode(JSON.stringify(data));
  const sha256 = await digest(encoded);
  if (checkNonBoundQuota) await checkNonBoundQuota(encoded.length);
  await chunks.put(`checkpoint:${id}`, encoded);
  const observed = await chunks.get(`checkpoint:${id}`);
  if (!observed || await digest(observed) !== sha256)
    throw new BrowserError('STORAGE_CORRUPT',
      'Checkpoint bytes did not survive readback. Source unchanged; do not rely on this checkpoint.');
  await assertWritable();
  await store.set(`${prefix}:checkpoint:${id}`, {
    id, revision: data.revision, createdAt: data.createdAt, label: data.label,
    pinned, bytes: encoded.length, sha256, fileCount: entries.length, sourceBytes,
  });
  return {
    id, revision: source.revision, sha256, bytes: encoded.length,
    identity: structuredClone(source.identity), pinned, fileCount: entries.length, sourceBytes,
  };
}

export async function pruneRetainedCheckpointsAndJournals(
  store: KeyValueStore,
  chunks: ChunkStore | BoundObjectStore,
  prefix: string,
  scope: Pick<BindingStorageScope, 'bindingPrefix' | 'epoch'> | undefined,
  assertWritable: () => Promise<void>,
): Promise<void> {
  await assertWritable();
  const keys = await store.list();
  const unresolved = await readUnresolvedJournals(store, prefix, keys);
  const list = scope ? await listBindingCheckpoints(store, scope.bindingPrefix) : await listCheckpointMetadata(store, prefix, undefined, keys);
  if (scope) {
    const epochs = new Set(list.map(item => item.epoch).filter(epoch => epoch !== undefined && epoch < scope.epoch));
    for (const epoch of epochs) {
      unresolved.push(...await readUnresolvedJournals(store, `${scope.bindingPrefix}:epoch:${epoch}`, keys));
    }
  }
  const pinnedByHold = new Set(unresolved.map(journal => journal.checkpointId));
  if (scope && store.pruneBindingCheckpoints) {
    // Privileged storage independently selects and atomically retires exact
    // ordinary checkpoints, including earlier Epochs of this Binding.
    await store.pruneBindingCheckpoints(scope.bindingPrefix, scope.epoch);
  } else {
    for (const item of list.filter(row => !row.pinned && !pinnedByHold.has(row.id)).slice(5, scope ? 13 : undefined)) {
      const itemPrefix = scope ? `${scope.bindingPrefix}:epoch:${item.epoch}` : prefix;
      const key = `${itemPrefix}:checkpoint:${item.id}`;
      const metadata = verifyCheckpointMetadata(await store.get(key), item.id);
      if (metadata.pinned) continue;
      await assertWritable();
      if (chunks instanceof BoundObjectStore && item.epoch !== undefined)
        await chunks.retireCheckpoint(item.id, item.epoch);
      else await chunks.delete(`checkpoint:${item.id}`);
      await store.delete(key);
    }
  }
  const journals: { key: string; row: Journal }[] = [];
  for (const key of keys.filter(k => k.startsWith(`${prefix}:journal:`))) {
    const row = await store.get<Journal>(key);
    if (row) journals.push({ key, row });
  }
  const settled = journals.filter(x => ['SUCCEEDED', 'REJECTED'].includes(x.row.state) || x.row.resolvedByOperator === true);
  for (const { key } of settled.sort((a, b) => b.row.createdAt - a.row.createdAt).slice(1000))
    await store.delete(key);
  await chunks.collectOrphans();
}

export async function publishBoundImportedFiles(
  chunks: BoundObjectStore,
  slugs: readonly string[],
  files: Record<string, Uint8Array>,
  expectedLocalRevision: string,
  gatewayOperationId: string | undefined,
  assertOperationCurrent?: AssertOperationCurrent,
  authorizePublication?:AuthorizePublication,
  observePublication?:ObservePublication,
) {
  const prefixes = slugs.map(slug => {
    if (!/^[a-z0-9][a-z0-9-]{0,119}$/.test(slug)) throw new BrowserError('INVALID_INPUT', 'Invalid import Slug.');
    return 'imports/' + slug + '/';
  });
  const old = await chunks.localView();
  if (old.revision.value !== expectedLocalRevision)
    throw new BrowserError('STALE_REVISION', 'Local import manifest changed before publication.');
  const archives = prefixes.map(prefix => prefix + 'perch-revisions/');
  const existing = new Map(old.files.map(file => [file.path, file]));
  // Retain revision-addressed verified source: changing the current Slug
  // pointer must never destroy a prior immutable snapshot. Conflicting bytes
  // at a previously published revision address fail *before* any effect.
  const writes: FileWrite[] = old.files.filter(file =>
    prefixes.some(prefix => file.path.startsWith(prefix)) &&
    !archives.some(prefix => file.path.startsWith(prefix)) &&
    !Object.hasOwn(files, file.path)).map(file => ({ path: file.path, bytes: null }));
  for (const [path, bytes] of Object.entries(files)) {
    if (!prefixes.some(prefix => path.startsWith(prefix)))
      throw new BrowserError('PATH_DENIED', 'Import outside the requested public namespace.');
    if (archives.some(prefix => path.startsWith(prefix)) && existing.has(path)) {
      const previous = existing.get(path)!;
      if (previous.bytes !== bytes.length || previous.sha256 !== await digest(bytes) ||
          !equalBytes(await old.read(path), bytes))
        throw new BrowserError('STORAGE_CORRUPT', 'Immutable public source revision differs; original archived bytes preserved.');
      continue;
    }
    writes.push({ path, bytes });
  }
  return publishBoundPrivateFiles(chunks,writes,expectedLocalRevision,gatewayOperationId,'IMPORT',
    assertOperationCurrent,authorizePublication,observePublication);
}

/** Internal publication primitive. Only an independently authorized, serialized
 * caller may supply the exact Binding object store and final effect fence. */
export async function publishBoundPrivateFiles(chunks:BoundObjectStore,writes:FileWrite[],expectedLocalRevision:string,
    gatewayOperationId:string|undefined,kind:'SOURCE'|'IMPORT',assertOperationCurrent?:AssertOperationCurrent,
    authorizePublication?:AuthorizePublication,observePublication?:ObservePublication,transfer?:TransferPublication,
    operatorFile?:OperatorFilePublication){
  const {store,scope}=chunks;
  if(scope.readOnly)throw new BrowserError('SCOPE_DENIED','Binding storage is read-only.');
  await scope.assertCurrent();
  const old = await chunks.localView();
  if (old.revision.value !== expectedLocalRevision)
    throw new BrowserError('STALE_REVISION', 'Private files changed before publication.');
  const pending = await readUnresolvedJournals(store,scope.epochPrefix);
  if (pending.some(row => row.paths.some(path => writes.some(write => write.path === path))))
    throw new BrowserError('NATIVE_CONFLICT', 'An unresolved local publication overlaps these files.');
  const local = await readLocalState(chunks);
  if ((await chunks.localView()).revision.value !== expectedLocalRevision)
    throw new BrowserError('STALE_REVISION', 'Private files changed during publication preparation.');
  const prefix = kind === 'SOURCE' ? 'scratch/' : 'imports/';
  validatePublicationManifest(local.files);
  for (const write of writes) {
    if (!canonicalPath(write.path).startsWith(prefix))
      throw new BrowserError('PATH_DENIED', 'Private publication does not match its authorized namespace.');
    if (write.bytes === null) delete local.files[write.path];
    else local.files[write.path] = bytesToBase64(write.bytes);
  }
  local.generation = nextGeneration(local.generation);
  validatePublicationManifest(local.files);
  const expectedFiles = new Map(old.files.map(file => [file.path, file]));
  for (const write of writes) {
    if (write.bytes === null) expectedFiles.delete(write.path);
    else expectedFiles.set(write.path, {path:write.path, bytes:write.bytes.length, sha256:await digest(write.bytes)});
  }
  const expectedHash = await digest(JSON.stringify([...expectedFiles.values()]
    .map(file => [file.path, file.sha256, file.bytes])
    .sort(([a],[b]) => String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0)));
  const expectedResultRevision = local.generation + ':' + expectedHash;
  const journal: Journal = {id: operatorFile?.journalId ?? crypto.randomUUID(), kind, state: 'INTENT',
    paths: writes.map(write => write.path), baseRevision: expectedLocalRevision, createdAt: Date.now(),
    gatewayOperationId,plannedLocalRevision:expectedResultRevision,
    ...(operatorFile?{operatorStageId:operatorFile.stageId,plannedPaths:{[operatorFile.path]:operatorFile.sha256}}:{})};
  const key = scope.epochPrefix + ':journal:' + journal.id;
  if(operatorFile&&await store.get(key)!==undefined)
    throw new BrowserError('EFFECT_UNKNOWN','The original private import journal already exists. Inspect its retained receipt.');
  await store.set(key, journal);
  let started = false;
  let verified=false;
  let permit:ActiveSegmentPermit|void;
  try {
    await chunks.put('local', utf8.encode(JSON.stringify(local)), async () => {
      await assertOperationCurrent?.();
      // A caller can race between the initial local view and put()'s own
      // pointer snapshot. Fence the original precondition as well as that snapshot.
      if ((await chunks.localView()).revision.value !== expectedLocalRevision)
        throw new BrowserError('STALE_REVISION', 'Private files changed before publication.');
      permit=await authorizePublication?.();
    },()=>{
      transfer?.fence.check();
      permit?.consume('source-publication');
      started = true;
      observePublication?.({state:'INVOKED_UNSETTLED',committed:[],uncertain:journal.paths});
      return permit?.rootPublication;
    },authorizePublication?gatewayOperationId:undefined,transfer);
    const updated = await chunks.localView();
    if (updated.revision.value !== expectedResultRevision)
      throw new BrowserError('EFFECT_UNKNOWN', 'Binding local readback differs from the complete planned manifest.');
    for (const write of writes) {
      const file = updated.files.find(file => file.path === write.path);
      if (write.bytes === null ? file !== undefined : file?.sha256 !== await digest(write.bytes))
        throw new BrowserError('EFFECT_UNKNOWN', 'Binding local readback differs from planned bytes.');
    }
    if(operatorFile){
      await updated.verifyManifest();
      if(await digest(await updated.read(operatorFile.path))!==operatorFile.sha256)
        throw new BrowserError('EFFECT_UNKNOWN','The published private file differs from its original stage.');
    }
    verified=true;
    observePublication?.({state:'COMMITTED_VERIFIED',committed:journal.paths,uncertain:[],revision:updated.revision.value});
    const terminal: Journal = {...journal, state: 'SUCCEEDED', inspectedRevision: updated.revision.value,
      ...(operatorFile?{committed:journal.paths,resolvedByReadback:true,resolutionMode:'VERIFIED_INTENDED_BYTES'}:{})};
    try { await store.set(key, terminal); }
    catch (error) {
      if(JSON.stringify(await store.get(key))!==JSON.stringify(terminal))throw error;
    }
    return updated.revision;
  } catch (error) {
    if(verified)throw new BrowserError('PARTIAL_EFFECT','The independently verified private publication receipt could not be persisted.');
    const known = !started || error instanceof BindingPublicationRejected;
    if(known)observePublication?.({state:'NOT_INVOKED',committed:[],uncertain:[]});
    const persisted = await store.set(key, {...journal, state: known ? 'REJECTED' : 'UNKNOWN'})
      .then(() => true, () => false);
    if (known && persisted) throw error;
    throw new BrowserError('EFFECT_UNKNOWN', 'Private file publication requires reconciliation.');
  }
}

/** Canonical adoption for an independently authorized, exact Binding store.
 * No adapter or generic source permission is conferred by this internal helper. */
export async function adoptBoundLocal(current: BoundObjectStore): Promise<void> {
  const {store,scope,maxBytes}=current;
  await scope.assertCurrent();
  const keys=(await store.list()).filter(key=>key.startsWith(scope.bindingPrefix+':epoch:'));
  if(keys.length>4096)throw new BrowserError('QUOTA_EXCEEDED','Binding retention has reached its record limit.');
  const epochs=new Map<number,string[]>();
  for(const key of keys){
    const segment=key.slice(scope.bindingPrefix.length+7).split(':',1)[0];
    const epoch=Number(segment);
    if(!Number.isSafeInteger(epoch)||epoch<1||epoch>scope.epoch||segment!==String(epoch))
      throw new BrowserError('STALE_EPOCH','A newer Binding storage writer already exists.');
    if(epoch<scope.epoch){
      const epochKeys=epochs.get(epoch);
      if(epochKeys)epochKeys.push(key);else epochs.set(epoch,[key]);
    }
  }
  const priorEpochs=[...epochs.keys()].sort((a,b)=>b-a);
  const priorPrefix=(epoch:number)=>scope.bindingPrefix+':epoch:'+epoch;
  for(const epoch of priorEpochs){
    const prefix=priorPrefix(epoch),epochKeys=epochs.get(epoch)!;
    if((await unresolvedHistoricalStages(store,prefix,epochKeys)).length||
       (await readUnresolvedJournals(store,prefix,epochKeys)).length)
      throw new BrowserError('EFFECT_UNKNOWN','Earlier Epoch has unresolved local evidence. Reconcile that exact Epoch before adoption.');
  }
  if(await current.get('local')===undefined){
    for(const epoch of priorEpochs){
      const epochPrefix=priorPrefix(epoch);
      if(!epochs.get(epoch)!.includes(epochPrefix+':root:local'))continue;
      const prior=new BoundObjectStore(store,{...scope,epoch,epochPrefix,readOnly:true},maxBytes);
      if(await current.adoptLocal(prior))break;
    }
  }
  await scope.assertCurrent();
}

/** Serialized per active lease. Durable generation pointer stores scratch without page-origin storage. */
export class VirtualFileSystem {
  private chunks: ChunkStore | BoundObjectStore;
  private tail: Promise<unknown> = Promise.resolve();
  private observationTail: Promise<unknown> = Promise.resolve();
  private retentionTimer:ReturnType<typeof setTimeout>|undefined;
  private retentionFailures=0;
  private retentionClosed=false;
  readonly prefix: string;
  constructor(readonly adapter: NativeAdapter, readonly store: KeyValueStore, readonly workspaceId: string,
      readonly maxBytes = 64 * 1024 * 1024, readonly scope?: BindingStorageScope) {
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(workspaceId) || (scope && scope.workspaceId !== workspaceId))
      throw new BrowserError('INVALID_INPUT', 'Invalid local Workspace ID.');
    this.prefix = scope?.epochPrefix ?? `perch:workspace:${workspaceId}`;
    this.chunks = scope ? new BoundObjectStore(store, scope, maxBytes) : new ChunkStore(store, this.prefix, maxBytes);
  }
  static async openBound(adapter: NativeAdapter, store: KeyValueStore, identity: BindingStorageIdentity,
      options: {assertCurrent: BindingStorageScope['assertCurrent']; maxBytes?: number; readOnly?: boolean; attachReadOnly?: boolean}): Promise<VirtualFileSystem> {
    const scope = await resolveBindingStorage(identity, options.assertCurrent, options.readOnly);
    const current = new VirtualFileSystem(adapter, store, scope.workspaceId, options.maxBytes, scope);
    if (scope.readOnly && !options.attachReadOnly) return current;
    if (!(current.chunks instanceof BoundObjectStore))
      throw new BrowserError('INCOMPATIBLE_VERSION', 'A scoped Binding lease is required.');
    await adoptBoundLocal(current.chunks);
    return current;
  }
  private async assertPublication() {
    if (this.scope?.readOnly) throw new BrowserError('SCOPE_DENIED', 'Binding storage is read-only.');
    await this.scope?.assertCurrent();
  }
  async assertLocalRoom(additionalBytes: number,additionalRecords=0) {
    if (!(this.chunks instanceof BoundObjectStore))
      throw new BrowserError('INCOMPATIBLE_VERSION', 'A scoped Binding lease is required.');
    await this.chunks.assertStorageRoom(additionalBytes,additionalRecords);
  }
  async localView() {
    if (!(this.chunks instanceof BoundObjectStore))
      throw new BrowserError('INCOMPATIBLE_VERSION', 'A scoped Binding lease is required for targeted local reads.');
    return this.chunks.localView();
  }
  private local():Promise<LocalState>{return readLocalState(this.chunks);}
  async snapshot(): Promise<WorkspaceSnapshot> {
    const observe = async (): Promise<WorkspaceSnapshot> => {
      const native = await this.adapter.snapshot(); const local = await this.local(); const files = { ...native.files }; for (const [path, value] of Object.entries(local.files)) files[path] = base64ToBytes(value);
      const { revision, generation } = await observeWorkspaceRevision(this.store, this.prefix, local, native.identity, files, !this.scope?.readOnly);
      return { ...native, files, nativeRevision: native.revision, revision, generation };
    };
    const next = this.observationTail.then(observe,observe); this.observationTail=next.catch(()=>undefined); return next;
  }
  getSnapshot(): Promise<WorkspaceSnapshot> { return this.snapshot(); }
  async list(path = ''): Promise<string[]> { if (path && !['src', 'scratch', 'imports'].includes(path)) canonicalPath(path); const files = Object.keys((await this.snapshot()).files).sort(); return path ? files.filter(name => name === path || name.startsWith(`${path.replace(/\/$/, '')}/`)) : files; }
  async read(path: string): Promise<Uint8Array> { canonicalPath(path); const bytes = (await this.snapshot()).files[path]; if (!bytes) throw new BrowserError('FILE_NOT_FOUND', 'File does not exist in assigned Workspace.'); return bytes.slice(); }
  async writeLocalBatch(writes: FileWrite[], expectedLocalRevision: string, gatewayOperationId?: string,
      assertOperationCurrent?: AssertOperationCurrent,authorizePublication?:AuthorizePublication,observePublication?:ObservePublication,
      transfer?:TransferPublication) {
    return this.writePrivateFiles(writes, expectedLocalRevision, gatewayOperationId, 'SOURCE',
      assertOperationCurrent,authorizePublication,observePublication,transfer);
  }
  async writeOperatorPrivateFile(attempt:OperatorFilePublication,bytes:Uint8Array,
      assertOperationCurrent:AssertOperationCurrent,observePublication:ObservePublication){
    if(!isCanonicalUuid(attempt.stageId,4)||!isCanonicalUuid(attempt.journalId,4)||await digest(bytes)!==attempt.sha256)
      throw new BrowserError('STORAGE_CORRUPT','The private import attempt differs from its retained stage.');
    return this.writePrivateFiles([{path:attempt.path,bytes}],attempt.expectedLocalRevision,undefined,'SOURCE',
      assertOperationCurrent,undefined,observePublication,undefined,attempt);
  }
  async readOperatorPrivateFileReceipt(attempt:OperatorFilePublication):Promise<string|undefined>{
    if(!this.scope||!isCanonicalUuid(attempt.journalId,4))return undefined;
    await this.scope.assertCurrent();
    const row=await this.store.get<Journal>(`${this.scope.epochPrefix}:journal:${attempt.journalId}`);
    if(row?.id!==attempt.journalId||row.kind!=='SOURCE'||row.gatewayOperationId!==undefined||
        row.operatorStageId!==attempt.stageId||row.state!=='SUCCEEDED'||row.baseRevision!==attempt.expectedLocalRevision||
        row.paths?.length!==1||row.paths[0]!==attempt.path||row.plannedPaths?.[attempt.path]!==attempt.sha256||
        row.resolvedByReadback!==true||row.resolutionMode!=='VERIFIED_INTENDED_BYTES'||
        row.committed?.length!==1||row.committed[0]!==attempt.path||
        !row.plannedLocalRevision||!/^\d+:[a-f0-9]{64}$/.test(row.plannedLocalRevision)||
        row.plannedLocalRevision!==row.inspectedRevision)return undefined;
    await this.scope.assertCurrent();
    return row.inspectedRevision;
  }
  async publishImportedFiles(slugs: readonly string[], files: Record<string,Uint8Array>, expectedLocalRevision: string,
      gatewayOperationId: string, assertOperationCurrent?: AssertOperationCurrent,authorizePublication?:AuthorizePublication,
      observePublication?:ObservePublication) {
    return this.serial(async()=>{
      if(!this.scope||!(this.chunks instanceof BoundObjectStore))
        throw new BrowserError('INCOMPATIBLE_VERSION','Binding-local write requires a scoped store.');
      const revision=await publishBoundImportedFiles(this.chunks,slugs,files,expectedLocalRevision,gatewayOperationId,
        assertOperationCurrent,authorizePublication,observePublication);
      this.scheduleRetentionMaintenance();
      return revision;
    });
  }
  private writePrivateFiles(writes:FileWrite[],expectedLocalRevision:string,gatewayOperationId:string|undefined,
      kind:'SOURCE'|'IMPORT',assertOperationCurrent?:AssertOperationCurrent,authorizePublication?:AuthorizePublication,
      observePublication?:ObservePublication,transfer?:TransferPublication,operatorFile?:OperatorFilePublication){
    return this.serial(async()=>{
      if(!this.scope||!(this.chunks instanceof BoundObjectStore))
        throw new BrowserError('INCOMPATIBLE_VERSION','Binding-local write requires a scoped store.');
      const revision=await publishBoundPrivateFiles(this.chunks,writes,expectedLocalRevision,gatewayOperationId,kind,
        assertOperationCurrent,authorizePublication,observePublication,transfer,operatorFile);
      this.scheduleRetentionMaintenance();
      return revision;
    });
  }
  async writeBatch(writes: FileWrite[], expectedRevision?: string, gatewayOperationId?: string,
      assertOperationCurrent?: AssertOperationCurrent,authorizePublication?:AuthorizePublication,
      observePublication?:ObservePublication,transfer?:TransferPublication): Promise<MutationResult> {
    return this.serial(() => this.commit(writes, expectedRevision, gatewayOperationId,
      assertOperationCurrent,authorizePublication,observePublication,transfer));
  }
  private serial<T>(fn: () => Promise<T>): Promise<T> { const next = this.tail.then(fn, fn); this.tail = next.catch(() => undefined); return next; }
  private async commit(writes: FileWrite[], expectedRevision?: string, gatewayOperationId?: string,
      assertOperationCurrent?: AssertOperationCurrent,authorizePublication?:AuthorizePublication,
      observePublication?:ObservePublication,transfer?:TransferPublication): Promise<MutationResult> {
    await this.assertPublication();
    await this.reconcileRetainedUnlocked();
    // An old uncertain operation is *not* a Workspace-wide lock. The current
    // native source and the requested optimistic revision are authoritative.
    // Only a recent overlapping write, which may still be executing, is held.
    const unresolved = await this.unresolved();
    const conflicting = computeConflictingJournals(unresolved, writes.map(w => w.path));
    if (conflicting.length) throw new BrowserError('NATIVE_CONFLICT',
      `A recent source operation may still be settling (${conflicting.map(j=>j.paths.join(', ')).join('; ')}). `+
      'Refresh Workspace status and retry after the native editor has settled.',
      'The agent can continue reading, previewing, and modifying unaffected paths. Do not repeat the uncertain operation.');
    const before = await this.snapshot(); if (expectedRevision && before.revision !== expectedRevision) throw new BrowserError('STALE_REVISION', 'Workspace revision changed.');
    // Precompute the *complete intended result* before dispatch. No native or
    // scratch bytes are embedded in the journal; only immutable SHA-256 proofs.
    const { planned, plannedPaths } = await planSourceWrites(before.files, writes, this.maxBytes);
    const plannedHash = await snapshotRevision(before.identity, planned);
    const checkpoint = await this.createCheckpoint('Before source mutation', false, before);
    const journal: Journal = { id: crypto.randomUUID(), state: 'INTENT', kind:'SOURCE',
      paths: writes.map(w => w.path), baseRevision: before.revision,
      checkpointId: checkpoint.id, createdAt: Date.now(), plannedHash, plannedPaths, identity:before.identity,
      ...(gatewayOperationId && /^[A-Za-z0-9_-]{1,128}$/.test(gatewayOperationId) ? {gatewayOperationId} : {}),
    };
    const key = `${this.prefix}:journal:${journal.id}`;
    await this.store.set(key, journal);
    const finishVerified=async (readback:WorkspaceSnapshot):Promise<MutationResult>=>{
      const {revision,nativeRevision}=readback;
      observePublication?.({state:'COMMITTED_VERIFIED',committed:journal.paths,uncertain:[],revision});
      const receipt:Journal={...journal,state:'SUCCEEDED',committed:journal.paths,resolvedByReadback:true,
        resolutionMode:'VERIFIED_INTENDED_BYTES',resolvedAt:Date.now(),inspectedRevision:revision,verifiedNativeRevision:nativeRevision};
      let persisted=false;
      try{await this.store.set(key,receipt);persisted=true;}
      catch{
        try{persisted=JSON.stringify(await this.store.get(key))===JSON.stringify(receipt);}
        catch{ /* The publication remains verified while receipt storage is unavailable. */ }
      }
      const result={revision,committed:journal.paths,...(this.scope?{nativeRevision}:{})};
      if(persisted){
        this.scheduleRetentionMaintenance();
        return {...result,status:'SUCCEEDED'};
      }
      // The exact original intent and checkpoint remain available for recovery.
      return {...result,status:'PARTIAL',error:{code:'PARTIAL_EFFECT',
        message:'The verified publication receipt could not be persisted.',
        recovery:'Keep the original checkpoint and verify the current Workspace before making another change.'}};
    };
    const nativeWrites = writes.filter(w => !w.path.startsWith('scratch/'));
    let nativeResult: MutationResult = { status: 'SUCCEEDED', revision: before.nativeRevision, committed: [] };
    let dispatched = false;
    let permit:ActiveSegmentPermit|void;
    const assertNativeEffect = this.scope || assertOperationCurrent ? async () => {
      await this.assertPublication();
      await assertOperationCurrent?.();
    } : undefined;
    try {
      if (nativeWrites.length) nativeResult = await this.adapter.applyFiles(nativeWrites, before.nativeRevision, async () => {
        // A failed durable dispatch marker prevents *all* native effects.
        await assertNativeEffect?.();
        permit=await authorizePublication?.();
        await this.store.set(key,{...journal,state:'DISPATCHED'});
        journal.state='DISPATCHED'; dispatched = true;
      }, assertNativeEffect,alreadyInvoked=>{
        transfer?.fence.check();
        if(alreadyInvoked)permit?.assertCurrent('source-publication');
        else{
          permit?.consume('source-publication');
          observePublication?.({state:'INVOKED_UNSETTLED',committed:[],uncertain:nativeWrites.map(write=>write.path)});
        }
      });
    } catch (error) {
      const noNativeEffect = error instanceof NativeEffectNotInvoked || !dispatched;
      if(noNativeEffect)observePublication?.({state:'NOT_INVOKED',committed:[],uncertain:[]});
      journal.state = noNativeEffect ? 'REJECTED' : 'UNKNOWN';
      try { await this.store.set(key,journal); }
      catch {
        if (!dispatched) throw error;
        throw new BrowserError('EFFECT_UNKNOWN','Native dispatch journal could not be verified after failed publication.');
      }
      if (noNativeEffect) throw error instanceof NativeEffectNotInvoked ? error.cause : error;
      nativeResult = {status:'UNKNOWN',revision:before.nativeRevision,committed:[],
        uncertainPaths: nativeWrites.map(write => write.path),
        error:{code:'EFFECT_UNKNOWN',message:'Native effect was dispatched; inspect current bytes before retrying.',
          recovery:'No automatic repeat. Readback will reconcile exact intended bytes.'}};
    }
    if(nativeResult.committed.length||nativeResult.uncertainPaths?.length)
      observePublication?.({state:nativeResult.committed.length?'PARTIAL_PREFIX':'INVOKED_UNSETTLED',
        committed:nativeResult.committed,uncertain:nativeResult.uncertainPaths??[],revision:nativeResult.revision});
    if (nativeResult.status !== 'SUCCEEDED') {
      // The native method can throw *after* committing all of its bytes.
      // Complete current-state proof is sufficient; the reply is not.
      if (nativeWrites.length === writes.length) {
        const actual=await this.snapshot().catch(()=>undefined);
        if(actual?.revision.split(':')[1]===plannedHash&&await this.matchesPlannedPaths(actual,journal).catch(()=>false))
          return finishVerified(actual);
      }
      journal.state=nativeResult.status;
      journal.committed = nativeResult.committed;
      journal.uncertainPaths = nativeResult.uncertainPaths;
      await this.store.set(key,journal).catch(() => undefined);
      let currentRevision=before.revision;
      try { currentRevision=(await this.snapshot()).revision; } catch { /* Readback unavailable. */ }
      return {...nativeResult,revision:currentRevision};
    }
    const privatePaths = writes.filter(write => write.path.startsWith('scratch/')).map(write => write.path);
    let privatePublicationAttempted = false;
    try {
      const afterNative = await this.adapter.snapshot();
      const expectedNative = { ...before.files };
      for (const path of Object.keys(expectedNative)) if (path.startsWith('scratch/') || path.startsWith('imports/')) delete expectedNative[path];
      for (const w of nativeWrites) if (w.bytes === null) delete expectedNative[w.path]; else expectedNative[w.path] = w.bytes;
      if (afterNative.revision !== await snapshotRevision(before.identity, expectedNative))
        throw new BrowserError('STALE_REVISION', 'Manual edit interrupted final commit.');
      if (writes.some(w=>w.path.startsWith('scratch/'))) {
        const local = await this.local();
        for (const w of writes.filter(w => w.path.startsWith('scratch/')))
          if (w.bytes === null) delete local.files[w.path]; else local.files[w.path] = bytesToBase64(w.bytes);
        if (this.scope) local.generation = nextGeneration(local.generation);
        const expectedLocal = utf8.encode(JSON.stringify(local));
        if (this.chunks instanceof BoundObjectStore) {
          await this.chunks.put('local', expectedLocal, async () => {
            await assertOperationCurrent?.();
          },()=>{
            transfer?.fence.check();
            permit?.assertCurrent('source-publication');
            privatePublicationAttempted = true;
            observePublication?.({state:nativeResult.committed.length?'PARTIAL_PREFIX':'INVOKED_UNSETTLED',
              committed:nativeResult.committed,uncertain:privatePaths,revision:nativeResult.revision});
            return permit?.rootPublication;
          },authorizePublication?gatewayOperationId:undefined,transfer);
        } else {
          privatePublicationAttempted = true;
          await this.chunks.put('local', expectedLocal);
        }
      }
      const after = await this.snapshot();
      if (after.revision.split(':')[1] !== plannedHash || !(await this.matchesPlannedPaths(after,journal)))
        throw new BrowserError('STALE_REVISION', 'Workspace readback differs from planned complete source.');
      return finishVerified(after);
    } catch (error) {
      const privateRejected = error instanceof BindingPublicationRejected;
      if (privateRejected && !nativeWrites.length) {
        journal.state='REJECTED';
        try { await this.store.set(key,journal); }
        catch { throw new BrowserError('EFFECT_UNKNOWN','Private rejection journal could not be verified.'); }
        throw error; // Native MutationResult describes dispatched effects only.
      }
      journal.state = nativeWrites.length ? 'PARTIAL' : 'UNKNOWN';
      journal.committed = nativeResult.committed;
      journal.uncertainPaths = privatePublicationAttempted && !privateRejected ? privatePaths : undefined;
      await this.store.set(key,journal).catch(() => undefined);
      return { status: journal.state, revision: before.revision,
        committed: nativeResult.committed,
        ...(journal.uncertainPaths ? {uncertainPaths: journal.uncertainPaths} : {}),
        error: { code: 'PARTIAL_EFFECT', message: 'Native bytes or durable terminal record could not be verified.',
          recovery: 'The journal retains planned byte hashes. Read-only reconciliation can settle an exact match.' } };
    }
  }

  async checkpoint(label = 'Checkpoint', pinned = false): Promise<{
    id: string; revision: string; sha256: string; bytes: number;
    identity: NativeIdentity; pinned: boolean; fileCount: number; sourceBytes: number;
  }> { return this.serial(() => this.createCheckpoint(label, pinned)); }

  prepareSaveCheckpoint(intent: Omit<Journal, 'checkpointId'>): Promise<Journal> {
    return this.serial(async () => {
      if (intent.kind !== 'SAVE' || intent.state !== 'INTENT' || intent.gatewayOperationId !== intent.id ||
          !/^[A-Za-z0-9_-]{1,128}$/.test(intent.id))
        throw new BrowserError('INVALID_INPUT', 'Save checkpoint needs an exact operation intent.');
      const key = `${this.prefix}:journal:${intent.id}`;
      if (await this.store.get(key) !== undefined)
        throw new BrowserError('EFFECT_UNKNOWN', 'This exact Save has retained local evidence.');
      const checkpoint = await this.createCheckpoint('Before native Save', false);
      const row = {...intent, checkpointId: checkpoint.id};
      await this.persistSaveJournal(row);
      return row;
    });
  }

  async persistSaveJournal(row: Journal): Promise<void> {
    const key = `${this.prefix}:journal:${row.id}`;
    const expected = JSON.stringify(row);
    try { await this.store.set(key, row); }
    catch { /* Read back the exact intent after a lost acknowledgment. */ }
    if (JSON.stringify(await this.store.get(key)) !== expected)
      throw new BrowserError('EFFECT_UNKNOWN', 'The Save journal could not be verified.');
  }

  scheduleRetentionMaintenance(delayMs=0):void{
    if(this.retentionClosed||this.retentionTimer!==undefined||this.scope?.readOnly)return;
    this.retentionTimer=setTimeout(()=>{
      this.retentionTimer=undefined;
      void this.settleCheckpointRetention().catch(()=>undefined);
    },delayMs);
    (this.retentionTimer as unknown as {unref?:()=>void}).unref?.();
  }

  closeRetentionMaintenance():void{
    this.retentionClosed=true;
    if(this.retentionTimer!==undefined)clearTimeout(this.retentionTimer);
    this.retentionTimer=undefined;
  }

  settleCheckpointRetention(): Promise<void> {
    return this.serial(async()=>{
      if(this.retentionClosed)return;
      try{
        await pruneRetainedCheckpointsAndJournals(this.store,this.chunks,this.prefix,this.scope,()=>this.assertPublication());
        this.retentionFailures=0;
      }catch(error){
        if(this.scope&&error instanceof BrowserError&&
           (error.code==='STORAGE_UNAVAILABLE'||error.code==='STORAGE_EFFECT_UNKNOWN')){
          this.retentionFailures=Math.min(this.retentionFailures+1,7);
          this.scheduleRetentionMaintenance(500*2**(this.retentionFailures-1));
        }
        throw error;
      }
    });
  }

  private async createCheckpoint(label: string, pinned: boolean, snapshot?: WorkspaceSnapshot): Promise<{
    id: string; revision: string; sha256: string; bytes: number;
    identity: NativeIdentity; pinned: boolean; fileCount: number; sourceBytes: number;
  }> {
    await this.assertPublication();
    const source = snapshot ?? await this.snapshot();
    return createBoundCheckpointRecord(
      this.store, this.chunks, this.prefix, source, label, pinned, () => this.assertPublication(),
      !this.scope ? async (encodedLength) => {
        const checkpoints = await this.checkpointList();
        const retainedBytes = checkpoints.reduce((sum, row) => sum + row.bytes, 0);
        if (retainedBytes + encodedLength > this.maxBytes)
          throw new BrowserError('QUOTA_EXCEEDED',
            'Checkpoint budget exhausted. Export or delete unpinned checkpoints before mutation.');
      } : undefined,
    );
  }

  async checkpointList(): Promise<CheckpointSummary[]> {
    if (!this.scope) return listCheckpointMetadata(this.store, this.prefix);
    return listBindingCheckpoints(this.store, this.scope.bindingPrefix);
  }

  async restore(id: string, expectedRevision: string, gatewayOperationId?: string): Promise<MutationResult> {
    if (!/^[a-f0-9-]{36}$/.test(id)) throw new BrowserError('INVALID_INPUT','Invalid Checkpoint ID.');
    const checkpoints = (await this.checkpointList()).filter(row => row.id === id);
    if (checkpoints.length !== 1) throw new BrowserError('FILE_NOT_FOUND', 'An exact retained checkpoint is required.');
    const saved = this.scope
      ? await readHistoricalCheckpoint(this.store, `${this.scope.bindingPrefix}:epoch:${checkpoints[0]!.epoch}`, id)
      : await readCheckpointData(this.store, this.prefix, id, await this.chunks.get(`checkpoint:${id}`));
    const before=await this.snapshot();
    if (!equalIdentity(saved.identity,before.identity))
      throw new BrowserError('BINDING_MISMATCH','Checkpoint belongs to another generator or draft.');
    if (before.revision!==expectedRevision)
      throw new BrowserError('STALE_REVISION','Workspace changed before checkpoint restore preflight.');
    const restored:Record<string,Uint8Array>={};
    const entries=Object.entries(saved.files);
    if (entries.length>1000)
      throw new BrowserError('LIMIT_EXCEEDED','Checkpoint exceeds the 1000-file restoration budget.');
    let bytes=0;
    try {
      for(const [path,base64] of entries){
        canonicalPath(path);
        if(typeof base64!=='string')throw new Error('invalid-byte-string');
        const content=base64ToBytes(base64);
        if(content.length>16*1024*1024)throw new Error('file-limit');
        bytes+=content.length;
        if(bytes>this.maxBytes)throw new Error('storage-limit');
        restored[path]=content;
      }
    }catch{
      throw new BrowserError('STORAGE_CORRUPT',
        'Checkpoint contains invalid paths or oversized/corrupt bytes; source unchanged.');
    }
    if (await snapshotRevision(saved.identity,restored)!==saved.revision.split(':')[1])
      throw new BrowserError('STORAGE_CORRUPT',
        'Checkpoint full-source digest differs from its declared revision; source unchanged.');
    const paths=new Set([...Object.keys(before.files),...Object.keys(restored)]);
    const writes=[...paths].filter(path=>!path.startsWith('imports/'))
      .map(path=>({path,bytes:restored[path]??null}));
    // writeBatch atomically preflights the complete write set and preserves
    // the current draft as a separate checkpoint before mutation.
    return this.writeBatch(writes,expectedRevision,gatewayOperationId);
  }
  /** Trusted public-source adapter only. Agent write tools cannot mutate this revision-pinned cache. */
  async importSnapshot(id: string, files: Record<string, Uint8Array>, expectedRevision?: string): Promise<{ revision: string; paths: string[]; sha256: string }> {
    return this.serial(async () => {
      await this.assertPublication();
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(id) || id === '.' || id === '..') throw new BrowserError('PATH_DENIED', 'Invalid import snapshot ID.');
      // Imports are local read-only cache entries. They must not be fenced by
      // unrelated native source journals or imports with another prefix.
      await this.reconcileRetainedUnlocked();
      const importPrefix=`imports/${id}/`;
      if ((await this.unresolved()).some(j=>j.kind==='IMPORT' &&
          j.paths.some(path=>path.startsWith(importPrefix))))
        throw new BrowserError('NATIVE_CONFLICT','This import is still settling. Recheck its cache before replacing it.');
      const before = await this.snapshot(); if (expectedRevision && before.revision !== expectedRevision) throw new BrowserError('STALE_REVISION', 'Workspace changed before import publication.');
      const sourcePaths = Object.keys(files).sort(); if (sourcePaths.length > 1000 || !sourcePaths.length) throw new BrowserError('LIMIT_EXCEEDED', 'Import requires 1–1000 files.');
      const prefix = `imports/${id}/`;
      const retained = Object.entries(before.files).filter(([path]) => !path.startsWith(prefix));
      let total = retained.reduce((n, [, bytes]) => n + bytes.length, 0);
      const seen = new Set(retained.map(([path]) => path.toLowerCase()));
      const planned: [string, Uint8Array][] = [];
      for (const [index, path] of sourcePaths.entries()) {
        canonicalPath(path);
        if (path.startsWith('scratch/') || path.startsWith('imports/'))
          throw new BrowserError('PATH_DENIED', 'Import preflight: only public native source paths are allowed.');
        const target = canonicalPath(`${prefix}${path}`);
        if (seen.has(target.toLowerCase()))
          throw new BrowserError('PATH_DENIED', `Import preflight: file #${index + 1} collides with another path.`);
        seen.add(target.toLowerCase());
        const bytes = files[path];
        if (!isUint8Array(bytes))
          throw new BrowserError('INVALID_INPUT', `Import preflight: file #${index + 1} is not a Uint8Array.`);
        if (bytes.byteLength > 16 * 1024 * 1024)
          throw new BrowserError('QUOTA_EXCEEDED', `Import preflight: file #${index + 1} exceeds the 16 MiB file limit.`);
        total += bytes.byteLength;
        if (total > this.maxBytes)
          throw new BrowserError('QUOTA_EXCEEDED', 'Import preflight: snapshot exceeds Workspace byte budget.');
        planned.push([target, new Uint8Array(bytes)]);
      }
      const staged = Object.fromEntries(planned.map(([path, bytes]) => [path, bytesToBase64(bytes)]));
      const local = await this.local();
      for (const path of Object.keys(local.files)) if (path.startsWith(prefix)) delete local.files[path];
      Object.assign(local.files, staged);
      if ((await this.snapshot()).revision !== before.revision) throw new BrowserError('STALE_REVISION', 'Workspace changed during import preflight.');
      const journal:Journal={id:crypto.randomUUID(),state:'INTENT',kind:'IMPORT',paths:Object.keys(staged),baseRevision:before.revision,createdAt:Date.now(),identity:before.identity}; const journalKey=`${this.prefix}:journal:${journal.id}`;
      await this.store.set(journalKey,journal); // Durable intent precedes the cache manifest pointer.
      try { await this.chunks.put('local',utf8.encode(JSON.stringify(local))); }
      catch(error) {
        journal.state=error instanceof BrowserError&&error.code==='QUOTA_EXCEEDED'?'REJECTED':'UNKNOWN';
        try { await this.store.set(journalKey,journal); } catch { throw new BrowserError('EFFECT_UNKNOWN','Import publication failed and its terminal journal could not be persisted.','Inspect the retained intent and current imports without replaying publication.'); }
        if (journal.state === 'REJECTED') throw error;
        throw new BrowserError('EFFECT_UNKNOWN', 'Import manifest publication is uncertain; retained journal requires reconciliation.');
      }
      try {
        const after=await this.snapshot(); const expectedFiles={...before.files}; for(const path of Object.keys(expectedFiles))if(path.startsWith(`imports/${id}/`))delete expectedFiles[path]; for(const [path,value]of Object.entries(staged))expectedFiles[path]=base64ToBytes(value);
        if(after.revision.split(':')[1]!==await snapshotRevision(before.identity,expectedFiles))throw new BrowserError('EFFECT_UNKNOWN','Imported cache publication completed but complete Workspace readback differs.');
        journal.state='SUCCEEDED';await this.store.set(journalKey,journal);return{revision:after.revision,paths:Object.keys(staged),sha256:await digest(JSON.stringify(staged))};
      }catch{journal.state='UNKNOWN';try{await this.store.set(journalKey,journal);}catch{/* The durable INTENT remains held. */}throw new BrowserError('EFFECT_UNKNOWN','Imported cache may be published; its complete readback or terminal record is unavailable.','Inspect the retained import intent and current cache; do not replay publication.');}
    });
  }
  /**
   * Read-only native evidence may close a local write hold, without replaying
   * any effect. This mutates *only* local journal metadata, under VFS serial.
   */
  async reconcileRetained(): Promise<{id:string;mode:string;revision:string}[]> {
    return this.serial(() => this.reconcileRetainedUnlocked());
  }
  private async matchesPlannedPaths(snapshot: WorkspaceSnapshot, journal: Journal): Promise<boolean> {
    return matchesPlannedFiles(snapshot.files, journal.plannedPaths, journal.plannedHash);
  }
  /**
   * The current native draft is canonical once two independent snapshots
   * agree and the native editor has no active mutation. A local write journal
   * records uncertainty about an *old command*, not ownership of future
   * source revisions. Rebase old uncertain commands without claiming that the
   * old command succeeded. Preserve both its original state and checkpoint.
   *
   * A short grace period guards against delayed native effects. New requests
   * may still edit unrelated paths while a recent conflicting intent settles.
   */
  private async reconcileRetainedUnlocked(): Promise<{id:string;mode:string;revision:string}[]> {
    if (this.scope) return []; // Explicit exact-epoch recovery owns v2 acknowledgement.
    const held=await this.unresolved();
    if (!held.length) return [];
    let probe:Awaited<ReturnType<NativeAdapter['probe']>>;
    try { probe=await this.adapter.probe(); }
    catch{return [];}
    if (!probe.ready || probe.sourceRead!==true ||
        (probe.sourceWriteBlocked??[]).length) return [];
    let first:WorkspaceSnapshot, second:WorkspaceSnapshot;
    try {
      first=await this.snapshot();
      second=await this.snapshot();
      if (first.revision!==second.revision || first.nativeRevision!==second.nativeRevision ||
          !equalIdentity(first.identity,second.identity) ||
          (probe.identity && !equalIdentity(second.identity,probe.identity))) return [];
    } catch { return []; }
    const currentHash=second.revision.split(':')[1];
    const now=Date.now();
    const result:{id:string;mode:string;revision:string}[]=[];
    for (const journal of held) {
      if (journal.resolvedByOperator || journal.resolvedByReadback ||
          !Number.isSafeInteger(journal.createdAt)) continue;
      const intended = journal.kind!=='IMPORT' &&
        !!journal.plannedHash && /^[a-f0-9]{64}$/.test(journal.plannedHash) &&
        currentHash===journal.plannedHash && await this.matchesPlannedPaths(second,journal);
      // Exact intended bytes prove the old write outcome immediately. Other
      // outcomes only become a new baseline after any delayed effect window.
      if (!intended && now-journal.createdAt < 15000) continue;
      const mode:NonNullable<Journal['resolutionMode']> = intended
        ? 'VERIFIED_INTENDED_BYTES'
        : journal.identity && !equalIdentity(journal.identity,second.identity) ? 'SUPERSEDED_BINDING'
        : journal.kind==='IMPORT' ? 'ADOPTED_CURRENT_IMPORT_CACHE'
        : second.saveState==='saved' && !second.dirty
          ? 'ADOPTED_CURRENT_SAVED_SOURCE' : 'ADOPTED_CURRENT_DRAFT';
      const key=`${this.prefix}:journal:${journal.id}`;
      const latest=await this.store.get<Journal>(key);
      if (!latest || latest.id!==journal.id || latest.state!==journal.state ||
          latest.resolvedByOperator || latest.resolvedByReadback) continue;
      const terminal:Journal={...latest,resolvedByReadback:true,
        resolutionMode:mode,inspectedRevision:second.revision,resolvedAt:Date.now()};
      // Historical UNKNOWN is deliberately retained when current source is
      // adopted, because the original command's result remains unknowable.
      if (intended) { terminal.state='SUCCEEDED'; terminal.verifiedNativeRevision=second.nativeRevision; }
      await this.store.set(key,terminal);
      result.push({id:journal.id,mode,revision:second.revision});
    }
    return result;
  }
  async recentReconciliations():Promise<Array<{id:string;mode:string;revision:string;at:number;paths:string[];originalState:string}>> {
    const items:Array<{id:string;mode:string;revision:string;at:number;paths:string[];originalState:string}>=[];
    for(const key of (await this.store.list()).filter(k=>k.startsWith(`${this.prefix}:journal:`))) {
      const r=await this.store.get<Journal>(key);
      if(r?.resolvedByReadback && r.resolutionMode && r.inspectedRevision && r.resolvedAt)
        items.push({id:r.id,mode:r.resolutionMode,revision:r.inspectedRevision,at:r.resolvedAt,
          paths:r.paths.slice(0,30),originalState:r.resolutionMode==='VERIFIED_INTENDED_BYTES'?'SUCCEEDED':r.state});
    }
    return items.sort((a,b)=>b.at-a.at).slice(0,8);
  }
  async unresolved(keys?:readonly string[]):Promise<Journal[]>{return readUnresolvedJournals(this.store,this.prefix,keys);}
  async transferPublicationReceipt(operationId: string, path: string, epochPrefix = this.prefix) {
    return readTransferPublicationReceipt(this.store,this.scope,operationId,path,epochPrefix);
  }
  /** Operator-only acknowledgement: never exposed as an agent tool or automatic retry. */
  async acknowledgeReconciliation(id:string,inspectedRevision:string,operatorEvidence?:string,
    expected?:Journal,current:()=>boolean=()=>true):Promise<void>{
    await this.serial(async()=>{
      const rootKey=this.scope?this.scope.epochPrefix+':root:local':undefined;
      const root=rootKey?await this.store.get(rootKey):undefined;
      if(!current()||(await this.snapshot()).revision!==inspectedRevision)
        throw new BrowserError('STALE_REVISION','Source changed during reconciliation.');
      const key=`${this.prefix}:journal:${id}`;
      const row=await this.store.get<Journal>(key);
      if(!row)throw new BrowserError('FILE_NOT_FOUND','Journal entry missing.');
      if(!current()||expected&&JSON.stringify(row)!==JSON.stringify(expected))
        throw new BrowserError('STALE_REVISION','The inspected journal changed before acknowledgement.');
      const evidence=operatorEvidence?.trim();
      if(operatorEvidence!==undefined&&(!evidence||operatorEvidence.length>512))
        throw new BrowserError('INVALID_INPUT','Bounded operator evidence is required.');
      const acknowledged={...row,...(evidence?{operatorEvidence:evidence}:{}),
        resolvedByOperator:true,inspectedRevision,resolvedAt:Date.now()};
      if(this.store.compareAndSet){
        if(!await this.store.compareAndSet(key,row,acknowledged,undefined,rootKey?{key:rootKey,expected:root}:undefined))
          throw new BrowserError('STALE_REVISION','The inspected journal or local root changed before acknowledgement.');
      }else await this.store.set(key,acknowledged);
      if(JSON.stringify(await this.store.get(key))!==JSON.stringify(acknowledged))
        throw new BrowserError('STORAGE_EFFECT_UNKNOWN','The original journal acknowledgement could not be verified.');
    });
  }
  async exportBackup(): Promise<{ version: 1; identity: NativeIdentity; files: Record<string, string>; revision: string; sha256: string }> { const source = await this.snapshot(); const files = Object.fromEntries(Object.entries(source.files).map(([path, bytes]) => [path, bytesToBase64(bytes)])); return { version: 1, identity: source.identity, files, revision: source.revision, sha256: await digest(JSON.stringify(files)) }; }

  pinCheckpoint(prefix: string, id: string, pinned: boolean): Promise<void> {
    return this.serial(async () => {
      await this.assertPublication();
      if (this.scope && !(prefix === this.prefix || prefix.startsWith(this.scope.bindingPrefix + ':epoch:')))
        throw new BrowserError('BINDING_MISMATCH', 'Checkpoint pin changes require the current exact Binding.');
      if(this.scope&&this.store.setBindingCheckpointPin){
        const epochText=prefix.slice(this.scope.bindingPrefix.length+":epoch:".length);
        const ownerEpoch=Number(epochText);
        if(!Number.isSafeInteger(ownerEpoch)||ownerEpoch<1||ownerEpoch>this.scope.epoch||epochText!==String(ownerEpoch))
          throw new BrowserError('BINDING_MISMATCH','Checkpoint pin requires an exact retained Epoch.');
        await this.store.setBindingCheckpointPin(this.scope.bindingPrefix,this.scope.epoch,ownerEpoch,id,pinned);
      }else await pinCheckpointMetadata(this.store, prefix, id, pinned);
    });
  }

}
