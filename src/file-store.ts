/** A Store kept in memory and saved to a JSON file, for a single Node process. */
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { Store } from "./store.js";

type Entries = Record<string, { value: string; expiresAt?: number }>;

export class FileStore implements Store {
  private entries: Entries = {};
  private loaded?: Promise<void>;
  private writing: Promise<void> = Promise.resolve();

  constructor(private readonly path: string) {}

  private load(): Promise<void> {
    this.loaded ??= readFile(this.path, "utf8")
      .then((text) => {
        this.entries = JSON.parse(text) as Entries;
      })
      .catch((err: NodeJS.ErrnoException) => {
        if (err.code !== "ENOENT") throw err;
      });
    return this.loaded;
  }

  private save(): Promise<void> {
    const now = Date.now();
    for (const [key, entry] of Object.entries(this.entries)) {
      if (entry.expiresAt !== undefined && entry.expiresAt <= now) delete this.entries[key];
    }
    const snapshot = JSON.stringify(this.entries);
    this.writing = this.writing.then(async () => {
      await mkdir(dirname(this.path), { recursive: true });
      const tmp = `${this.path}.tmp`;
      await writeFile(tmp, snapshot, { mode: 0o600 });
      await rename(tmp, this.path);
    });
    return this.writing;
  }

  async get(key: string): Promise<string | null> {
    await this.load();
    const entry = this.entries[key];
    if (!entry) return null;
    if (entry.expiresAt !== undefined && entry.expiresAt <= Date.now()) return null;
    return entry.value;
  }

  async put(key: string, value: string, ttlSeconds?: number): Promise<void> {
    await this.load();
    this.entries[key] = {
      value,
      expiresAt: ttlSeconds === undefined ? undefined : Date.now() + ttlSeconds * 1000,
    };
    await this.save();
  }

  async delete(key: string): Promise<void> {
    await this.load();
    if (!(key in this.entries)) return;
    delete this.entries[key];
    await this.save();
  }

  async take(key: string): Promise<string | null> {
    // Single process, and the read and delete happen without an await between
    // them, so this is atomic.
    await this.load();
    const entry = this.entries[key];
    if (!entry) return null;
    delete this.entries[key];
    void this.save();
    if (entry.expiresAt !== undefined && entry.expiresAt <= Date.now()) return null;
    return entry.value;
  }
}
