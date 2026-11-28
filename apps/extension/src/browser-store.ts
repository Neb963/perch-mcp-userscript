import { BrowserError, type KeyValueStore } from "../../userscript/src/native-types.js";

/** Extension-owned storage.local, never page localStorage or legacy GM.
 * Per-key writes are independently published. Multi-key writes are not
 * transactions; the existing ChunkStore manifests/journals remain mandatory.
 */
export interface FirefoxStorageArea {
  get(key: string): Promise<Record<string, unknown>>;
  set(items: Record<string, unknown>): Promise<void>;
  remove(key: string): Promise<void>;
  getKeys?(): Promise<string[]>;
}
export class FirefoxKeyValueStore implements KeyValueStore {
  constructor(private readonly area: FirefoxStorageArea) {}
  async get<T>(key: string): Promise<T | undefined> {
    this.validateKey(key);
    const result = await this.area.get(key);
    if (!result || typeof result !== "object" || Array.isArray(result))
      throw new BrowserError("STORAGE_CORRUPT", "Firefox storage returned an invalid result.");
    return Object.prototype.hasOwnProperty.call(result, key)
      ? result[key] as T : undefined;
  }
  async set<T>(key: string, value: T): Promise<void> {
    this.validateKey(key);
    // Rejections can be an unknown commit: the caller must reconcile exact
    // readback before retrying an externally observable publication.
    await this.area.set({ [key]: value });
  }
  async delete(key: string): Promise<void> {
    this.validateKey(key);
    await this.area.remove(key);
  }
  async list(): Promise<string[]> {
    // get(null) would hydrate every source chunk. Require metadata-only keys.
    if (typeof this.area.getKeys !== "function")
      throw new BrowserError("STORAGE_UNSUPPORTED",
        "Firefox storage metadata-only enumeration is unavailable.");
    const keys = await this.area.getKeys();
    if (!Array.isArray(keys) || keys.some(k => typeof k !== "string"))
      throw new BrowserError("STORAGE_CORRUPT", "Firefox storage key enumeration was invalid.");
    return keys;
  }
  private validateKey(key: string): void {
    if (typeof key !== "string" || key.length === 0 || key.length > 512 || key.includes("\0"))
      throw new BrowserError("STORAGE_KEY_INVALID", "Invalid extension storage key.");
  }
}
