import { ChunkStore } from "./storage.js";
import { BrowserError, digest, type KeyValueStore } from "./native-types.js";
export interface Artifact {
  id: string;
  workspaceId: string;
  bindingRevision: number;
  name: string;
  bytes: number;
  sha256: string;
  createdAt: number;
  expiresAt: number;
}
const artifactPrefix = "perch:artifact:";
const artifactId = /^[a-f0-9-]{36}$/;

/** Read-only operator access to attachments created by older packages. The
 * legacy TTL is not ownership evidence and cannot authorize deletion. */
export class ArtifactStore {
  private readonly chunks: Pick<ChunkStore, "get">;

  constructor(private readonly store: KeyValueStore, private readonly budget = 8 * 1024 * 1024) {
    this.chunks = new ChunkStore(store, "perch:artifacts", budget);
  }

  private async metadata(id: string): Promise<Artifact | undefined> {
    if (!artifactId.test(id)) return undefined;
    const value = await this.store.get<Artifact>(artifactPrefix + id);
    if (!value || value.id !== id || typeof value.workspaceId !== "string" ||
        !/^[A-Za-z0-9_-]{1,128}$/.test(value.workspaceId) ||
        !Number.isSafeInteger(value.bindingRevision) || value.bindingRevision < 1 ||
        typeof value.name !== "string" || !/^[A-Za-z0-9._-]{1,120}$/.test(value.name) ||
        !Number.isSafeInteger(value.bytes) || value.bytes < 0 || value.bytes > this.budget ||
        typeof value.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(value.sha256) ||
        !Number.isSafeInteger(value.createdAt) || value.createdAt < 0 ||
        !Number.isSafeInteger(value.expiresAt) || value.expiresAt < value.createdAt) return undefined;
    const { workspaceId, bindingRevision, name, bytes, sha256, createdAt, expiresAt } = value;
    return { id, workspaceId, bindingRevision, name, bytes, sha256, createdAt, expiresAt };
  }

  async list(): Promise<Artifact[]> {
    const result: Artifact[] = [];
    for (const key of await this.store.list()) {
      if (!key.startsWith(artifactPrefix)) continue;
      const metadata = await this.metadata(key.slice(artifactPrefix.length));
      if (metadata) result.push(metadata);
    }
    return result.sort((a, b) => b.createdAt - a.createdAt);
  }
  async read(
    id: string,
    workspaceId?: string,
    bindingRevision?: number,
  ): Promise<{ metadata: Artifact; bytes: Uint8Array }> {
    if (!artifactId.test(id)) throw new BrowserError("INVALID_INPUT", "Invalid artifact ID.");
    const metadata = await this.metadata(id);
    if (!metadata) throw new BrowserError("FILE_NOT_FOUND", "Verifiable attachment metadata is unavailable.");
    if (
      (workspaceId !== undefined && metadata.workspaceId !== workspaceId) ||
      (bindingRevision !== undefined &&
        metadata.bindingRevision !== bindingRevision)
    )
      throw new BrowserError("SCOPE_DENIED", "Artifact scope mismatch.");
    const bytes = await this.chunks.get(id);
    if (!bytes) throw new BrowserError("STORAGE_CORRUPT", "Attachment bytes are missing.");
    if (bytes.length !== metadata.bytes || (await digest(bytes)) !== metadata.sha256)
      throw new BrowserError("STORAGE_CORRUPT", "Attachment digest mismatch.");
    return { metadata, bytes };
  }
}
