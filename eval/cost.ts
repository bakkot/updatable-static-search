// Measures the cost of each query in the fixed set against our index, in Node, over a simulated network:
// requests, bytes, the longest chain of dependent requests, and the time to the first page at
// 40 ms latency and 10 Mbit/s. "warm" has the manifest (and recent segment) cached; "cold" doesn't.
//
// Usage: node eval/cost.ts tc39|whatwg [dir]

import fs from 'node:fs';
import path from 'node:path';

import { SearchIndex } from '../src/client/search.ts';
import type { FetchFn, FetchLogEntry } from '../src/client/fetcher.ts';
import { ROOMS, roomDir } from './common.ts';
import { QUERIES } from './queries.ts';
import { cli } from './args.ts';

// A network where every request takes `latency` ms plus its share of a link of `rate` bytes/ms.
export function simulatedFetch(root: string, latency: number, rate: number): FetchFn {
  let linkFree = 0;
  return async (url: string) => {
    const rel = decodeURIComponent(new URL(url).pathname).replace(/^\//, '');
    const file = path.join(root, rel);
    const start = performance.now();
    if (!fs.existsSync(file)) {
      await sleep(latency);
      return new Response('not found', { status: 404 });
    }
    const body = fs.readFileSync(file);
    const arrive = Math.max(start + latency, linkFree) + body.length / rate;
    linkFree = arrive;
    await sleep(arrive - performance.now());
    return new Response(body);
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise(res => setTimeout(res, Math.max(0, ms)));
}

export interface Cost {
  requests: number;
  bytes: number;
  chain: number;
  ms: number;
  results: number;
}

// Runs the query on a fresh client; `warm` opens the index (manifest, recent segment) first.
export async function measure(dir: string, query: string, warm: boolean, opts: { order?: 'newest' | 'oldest' } = {}): Promise<Cost> {
  // chain length: with a fixed latency and unlimited bandwidth, a request's depth is one more than
  // that of the deepest request which finished before it started
  const chainRun = async () => {
    const idx = await SearchIndex.open('mem:/', { fetch: simulatedFetch(dir, 30, Infinity), logLimit: Infinity });
    if (warm) await idx.search('zzzzzzzz'); // load the recent segment
    const n = idx.fetcher.log.length;
    await idx.search(query, opts);
    return chainLength(idx.fetcher.log.slice(warm ? n : 0));
  };
  const chain = await chainRun();
  const fetch = simulatedFetch(dir, 40, 10e6 / 8 / 1000);
  const t0 = performance.now();
  const idx = await SearchIndex.open('mem:/', { fetch, logLimit: Infinity });
  if (warm) await idx.search('zzzzzzzz');
  const before = idx.fetcher.log.length;
  const t1 = performance.now();
  const page = await idx.search(query, opts);
  const ms = performance.now() - (warm ? t1 : t0);
  const log = idx.fetcher.log.slice(warm ? before : 0);
  return { requests: log.length, bytes: log.reduce((a, e) => a + e.bytes, 0), chain, ms, results: page.results.length };
}

export function chainLength(log: FetchLogEntry[]): number {
  const depth: number[] = [];
  let max = 0;
  for (const [i, e] of log.entries()) {
    let d = 1;
    for (const [j, f] of log.entries()) if (j !== i && f.end <= e.start) d = Math.max(d, depth[j] + 1);
    depth[i] = d;
    max = Math.max(max, d);
  }
  return max;
}

async function main() {
  const { positionals } = cli('usage: node eval/cost.ts tc39|whatwg [index dir]', {}, { min: 1, max: 2 });
  const room = ROOMS[positionals[0]] ?? positionals[0];
  const dir = positionals[1] ?? path.join(roomDir(room), 'idx');
  console.log(`| Query | results | warm: requests | KB | chain | ms | cold: requests | KB | chain | ms |`);
  console.log(`|---|---|---|---|---|---|---|---|---|---|`);
  for (const q of QUERIES[room]) {
    const w = await measure(dir, q, true);
    const c = await measure(dir, q, false);
    const f = (x: Cost) => `${x.requests} | ${(x.bytes / 1024).toFixed(0)} | ${x.chain} | ${x.ms.toFixed(0)}`;
    console.log(`| \`${q}\` | ${w.results} | ${f(w)} | ${f(c)} |`);
  }
}

if (import.meta.main) await main();
