import { BrowserError, digest, utf8, type KeyValueStore } from './native-types.js';

const metadataPrefix = 'perch:artifact:';
const chunkPrefix = 'perch:artifacts:';
const legacyId = '[a-f0-9-]{36}';
const metadataKey = new RegExp('^' + metadataPrefix + '(' + legacyId + ')$');
const generationKey = new RegExp('^' + chunkPrefix + '(?:manifest:(' + legacyId + ')|pending:(' + legacyId +
  '):' + legacyId + '|blob:(' + legacyId + '):' + legacyId + ':(?:0|[1-9][0-9]{0,5}))$');
const maxRecords = 4096;
const maxArchiveBytes = 16 * 1024 * 1024;

interface LegacyArtifactInventory {
  scopeId: string;
  artifactId: string | null;
  metadataPresent: boolean;
  manifestPresent: boolean;
  pendingGenerations: number;
  chunks: number;
  records: number;
}

async function inventory(store: KeyValueStore) {
  const grouped = new Map<string | null, string[]>();
  let retained = 0;
  for (const key of await store.list()) {
    if (!key.startsWith(metadataPrefix) && !key.startsWith(chunkPrefix)) continue;
    if (++retained > maxRecords) throw new BrowserError('LIMIT_EXCEEDED', 'Legacy attachment inventory exceeds its record limit.');
    const metadata = metadataKey.exec(key);
    const generation = generationKey.exec(key);
    const artifactId = metadata?.[1] ?? generation?.[1] ?? generation?.[2] ?? generation?.[3] ?? null;
    const keys = grouped.get(artifactId);
    if (keys) keys.push(key);
    else grouped.set(artifactId, [key]);
  }
  return grouped;
}

const scopeFor = (artifactId: string | null) => digest(JSON.stringify(['perch-legacy-artifact-evidence-v1', artifactId]));

export async function listLegacyArtifactInventory(store: KeyValueStore): Promise<LegacyArtifactInventory[]> {
  const result: LegacyArtifactInventory[] = [];
  for (const [artifactId, keys] of await inventory(store)) {
    result.push({scopeId: await scopeFor(artifactId), artifactId, records: keys.length,
      metadataPresent: artifactId !== null && keys.includes(metadataPrefix + artifactId),
      manifestPresent: artifactId !== null && keys.includes(chunkPrefix + 'manifest:' + artifactId),
      pendingGenerations: keys.filter(key => key.startsWith(chunkPrefix + 'pending:')).length,
      chunks: keys.filter(key => key.startsWith(chunkPrefix + 'blob:')).length});
  }
  return result.sort((a, b) => (a.artifactId ?? '').localeCompare(b.artifactId ?? ''));
}

/** Global compatibility keys predate verifiable Binding ownership. Raw
 * records remain quarantined even when their artifact and stage IDs parse. */
export async function exportLegacyArtifactInventory(store: KeyValueStore, scopeId: string): Promise<string> {
  const grouped = await inventory(store);
  for (const [artifactId, group] of grouped) {
    if (await scopeFor(artifactId) !== scopeId) continue;
    const keys = group.sort();
    const header = JSON.stringify({format:'perch-legacy-artifact-evidence-v1', scopeId, artifactId, ownership:'UNVERIFIED'});
    let bytes = utf8.encode(header).length + 16;
    const records: string[] = [];
    const fingerprints = new Map<string, string>();
    for (const key of keys) {
      const row = await store.get(key);
      if (row === undefined) throw new BrowserError('STALE_REVISION', 'Legacy attachment inventory changed before export.');
      const sha256 = await digest(JSON.stringify(row));
      const encoded = JSON.stringify({key, row, sha256});
      bytes += utf8.encode(encoded).length + 1;
      if (bytes > maxArchiveBytes) throw new BrowserError('LIMIT_EXCEEDED', 'Legacy attachment archive exceeds 16 MiB.');
      records.push(encoded);
      fingerprints.set(key, sha256);
    }
    const latest = (await inventory(store)).get(artifactId)?.sort();
    if (JSON.stringify(latest) !== JSON.stringify(keys))
      throw new BrowserError('STALE_REVISION', 'Legacy attachment key inventory changed during export.');
    for (const [key, sha256] of fingerprints) {
      const row = await store.get(key);
      if (row === undefined || await digest(JSON.stringify(row)) !== sha256)
        throw new BrowserError('STALE_REVISION', 'Legacy attachment evidence changed during export.');
    }
    return header.slice(0, -1) + ',"records":[' + records.join(',') + ']}\n';
  }
  throw new BrowserError('FILE_NOT_FOUND', 'The selected legacy attachment inventory is unavailable.');
}
