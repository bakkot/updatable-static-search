// Fetches index files relative to a base URL, with an in-memory cache, decompression, a concurrency
// limit, and a log of every request (for measuring).

export class NotFoundError extends Error {
  readonly path: string;
  constructor(path: string) {
    super(`not found: ${path}`);
    this.path = path;
  }
}

export interface FetchLogEntry {
  path: string;
  bytes: number;
  start: number;
  end: number;
}

export type FetchFn = (url: string, init?: RequestInit) => Promise<Response>;

export class Fetcher {
  readonly base: string;
  readonly fetchFn: FetchFn;
  readonly maxConcurrent: number;
  log: FetchLogEntry[] = [];
  private cache = new Map<string, Promise<unknown>>();
  private active = 0;
  private queue: (() => void)[] = [];

  constructor(base: string, fetchFn: FetchFn = (u, i) => fetch(u, i), maxConcurrent = 32) {
    this.base = base.endsWith('/') ? base : base + '/';
    this.fetchFn = fetchFn;
    this.maxConcurrent = maxConcurrent;
  }

  private async raw(path: string, init?: RequestInit): Promise<Uint8Array> {
    if (this.active >= this.maxConcurrent) {
      await new Promise<void>(res => this.queue.push(res));
    }
    this.active++;
    const start = now();
    try {
      const res = await this.fetchFn(this.base + path, init);
      if (res.status === 404) throw new NotFoundError(path);
      if (!res.ok) throw new Error(`fetching ${path}: HTTP ${res.status}`);
      const buf = new Uint8Array(await res.arrayBuffer());
      this.log.push({ path, bytes: buf.length, start, end: now() });
      return buf;
    } finally {
      this.active--;
      this.queue.shift()?.();
    }
  }

  private cached<T>(key: string, make: () => Promise<T>): Promise<T> {
    let p = this.cache.get(key) as Promise<T> | undefined;
    if (p == null) {
      p = make();
      // don't cache failures
      p.catch(() => this.cache.delete(key));
      this.cache.set(key, p);
    }
    return p;
  }

  // an immutable compressed file
  bin(path: string): Promise<Uint8Array> {
    return this.cached('b:' + path, async () => inflate(await this.raw(path)));
  }

  // a JSON file which changes in place, at the given version (which is in its "version" property)
  versioned<T extends { version: string }>(path: string, version: string): Promise<T> {
    const url = `${path}?v=${encodeURIComponent(version)}`;
    return this.cached('j:' + url, async () => {
      const body = JSON.parse(new TextDecoder().decode(await this.raw(url))) as T;
      // the site was republished since we read the manifest
      if (body.version !== version) throw new NotFoundError(url);
      return body;
    });
  }

  // a mutable JSON file, revalidated with the server; `bust` also bypasses caches in between
  // (e.g. a CDN which may serve a stale copy for a while)
  async fresh<T>(path: string, bust = false): Promise<T> {
    const url = bust ? `${path}?r=${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}` : path;
    return JSON.parse(new TextDecoder().decode(await this.raw(url, { cache: bust ? 'no-store' : 'no-cache' }))) as T;
  }
}

function now(): number {
  return globalThis.performance?.now() ?? Date.now();
}

export async function inflate(buf: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([buf as BlobPart]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}
