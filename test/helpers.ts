import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

import type { FetchFn } from '../src/client/fetcher.ts';

export function tmpDir(name: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), `updatable-static-search-${name}-`));
}

// a fetch which serves files from `root`
export function fsFetch(root: string): FetchFn {
  return async (url: string) => {
    const rel = decodeURIComponent(new URL(url).pathname).replace(/^\//, '');
    const file = path.join(root, rel);
    if (!fs.existsSync(file)) return new Response('not found', { status: 404 });
    return new Response(fs.readFileSync(file));
  };
}

// deterministic PRNG
export function rng(seed: number): () => number {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = seed;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
