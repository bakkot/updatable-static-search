// Fetches index files relative to a base URL, with decompression, a concurrency limit, sharing of
// requests in flight, and a log of recent requests (for measuring). Caching of immutable files is up
// to the caller.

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
  readonly logLimit: number;
  // the most recent `logLimit` requests
  log: FetchLogEntry[] = [];
  // totals, over all requests
  requests = 0;
  bytes = 0;
  private inflight = new Map<string, Promise<Uint8Array>>();
  // the latest version of each versioned file
  private versions = new Map<string, { version: string; body: Promise<unknown> }>();
  private active = 0;
  private queue: (() => void)[] = [];

  constructor(base: string, fetchFn: FetchFn = (u, i) => fetch(u, i), maxConcurrent = 32, logLimit = 1000) {
    this.base = base.endsWith('/') ? base : base + '/';
    this.fetchFn = fetchFn;
    this.maxConcurrent = maxConcurrent;
    this.logLimit = logLimit;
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
      this.requests++;
      this.bytes += buf.length;
      this.log.push({ path, bytes: buf.length, start, end: now() });
      if (this.log.length > this.logLimit) this.log.splice(0, this.log.length - this.logLimit);
      return buf;
    } finally {
      this.active--;
      this.queue.shift()?.();
    }
  }

  // an immutable compressed file, decompressed
  bin(path: string): Promise<Uint8Array> {
    let p = this.inflight.get(path);
    if (p == null) {
      p = this.raw(path).then(inflate);
      this.inflight.set(path, p);
      const done = () => this.inflight.delete(path);
      p.then(done, done);
    }
    return p;
  }

  // a JSON file which changes in place, at the given version (which is in its "version" property);
  // the latest version asked for is kept
  versioned<T extends { version: string }>(path: string, version: string): Promise<T> {
    const cached = this.versions.get(path);
    if (cached?.version === version) return cached.body as Promise<T>;
    const url = `${path}?v=${encodeURIComponent(version)}`;
    const body = this.raw(url).then(buf => {
      const b = JSON.parse(new TextDecoder().decode(buf)) as T;
      // the site was republished since we read the manifest
      if (b.version !== version) throw new NotFoundError(url);
      return b;
    });
    const entry = { version, body };
    this.versions.set(path, entry);
    // don't keep failures
    body.catch(() => {
      if (this.versions.get(path) === entry) this.versions.delete(path);
    });
    return body;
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
