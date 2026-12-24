/**
 * Key-value storage for the sign-in layer. Swap in any backend (Redis, a
 * database, a platform KV) by implementing this interface.
 *
 * Values are strings. `ttlSeconds`, when given, means the entry may be dropped
 * after that many seconds. `take` (get and delete in one step) is optional; if
 * your backend can do it atomically, implement it so one-time codes can't be
 * redeemed twice by racing requests.
 */
export interface Store {
  get(key: string): Promise<string | null>;
  put(key: string, value: string, ttlSeconds?: number): Promise<void>;
  delete(key: string): Promise<void>;
  take?(key: string): Promise<string | null>;
}

/** In-process store. Sign-ins are lost on restart; fine for one process and tests. */
export class MemoryStore implements Store {
  private readonly entries = new Map<string, { value: string; expiresAt?: number }>();

  async get(key: string): Promise<string | null> {
    const entry = this.entries.get(key);
    if (!entry) return null;
    if (entry.expiresAt !== undefined && entry.expiresAt <= Date.now()) {
      this.entries.delete(key);
      return null;
    }
    return entry.value;
  }

  async put(key: string, value: string, ttlSeconds?: number): Promise<void> {
    this.sweep();
    this.entries.set(key, {
      value,
      expiresAt: ttlSeconds === undefined ? undefined : Date.now() + ttlSeconds * 1000,
    });
  }

  async delete(key: string): Promise<void> {
    this.entries.delete(key);
  }

  async take(key: string): Promise<string | null> {
    const value = await this.get(key);
    this.entries.delete(key);
    return value;
  }

  /** Drops expired entries now and then so the map doesn't grow forever. */
  private sweep(): void {
    if (Math.random() > 0.01) return;
    const now = Date.now();
    for (const [key, entry] of this.entries) {
      if (entry.expiresAt !== undefined && entry.expiresAt <= now) this.entries.delete(key);
    }
  }
}
