// Runs the query set in headless Chrome against our index and the FTS5 baseline, over a simulated
// network (40 ms latency, 10 Mbit/s) served by eval/server.ts, and reports per query: requests, KB
// transferred, the longest chain of dependent requests, and the time to the first page of 25 results.
//
// cold: nothing cached; the time includes loading the search library (and for FTS5, its wasm).
// warm: in the same fresh browser context, the library is loaded and the index opened first (ours:
//       manifest and recent segment; FTS5: worker, wasm, config and database header); only the query is timed.
//
// Usage: node eval/bench.ts tc39|whatwg [ours|fts5 ...]

import path from 'node:path';

import { Chrome, type Page } from './chrome.ts';
import { startServer, type LogEntry, type Server } from './server.ts';
import { buildBench } from './bench/build.ts';
import { OUT, ROOMS, SITE } from './common.ts';
import { QUERIES } from './queries.ts';
import { toFtsQuery } from './compare.ts';
import { cli } from './args.ts';

export interface Measure {
  requests: number;
  kb: number;
  chain: number;
  ms: number;
  results: number;
}

export function chainOf(log: LogEntry[]): number {
  const depth: number[] = [];
  let max = 0;
  const sorted = [...log].sort((a, b) => a.arrive - b.arrive);
  for (const [i, e] of sorted.entries()) {
    let d = 1;
    for (let j = 0; j < i; j++) if (sorted[j].done <= e.arrive) d = Math.max(d, depth[j] + 1);
    depth[i] = d;
    max = Math.max(max, d);
  }
  return max;
}

function summarize(log: LogEntry[], ms: number, results: number): Measure {
  return { requests: log.length, kb: log.reduce((a, e) => a + e.bytes, 0) / 1024, chain: chainOf(log), ms, results };
}

const LATENCY = 40;
const MBPS = 10;

export const TIMEOUT_MS = 60_000;

async function timed(server: Server, page: Page, expr: string): Promise<Measure> {
  server.setNetwork(LATENCY, MBPS);
  const start = server.log.length;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const r = await Promise.race([
    page.eval<{ ms: number; results: number }>(expr),
    new Promise<null>(res => (timer = setTimeout(() => res(null), TIMEOUT_MS))),
  ]);
  clearTimeout(timer);
  const log = server.log.slice(start);
  server.setNetwork(0, Infinity);
  // timed out: the page is closed by the caller, which stops its requests
  return summarize(log, r?.ms ?? Infinity, r?.results ?? NaN);
}

export async function benchOurs(chrome: Chrome, server: Server, room: string, q: string, warm: boolean, order = 'newest'): Promise<Measure> {
  const page = await chrome.newPage(`https://localhost:${server.port}/bench/index.html`);
  const base = `/${room}/idx/`;
  const q1 = JSON.stringify(q);
  let m: Measure;
  if (warm) {
    await page.eval(`(async () => { const m = await import('/bench/ours.js'); window.m = m; window.idx = await m.open(${JSON.stringify(base)}); })()`);
    m = await timed(server, page, `(async () => { const t = performance.now(); const r = await m.query(idx, ${q1}, '${order}'); return { ms: performance.now() - t, results: r.results }; })()`);
  } else {
    m = await timed(server, page, `(async () => { const t = performance.now(); const m = await import('/bench/ours.js'); const idx = await m.open(${JSON.stringify(base)}, false); const r = await m.query(idx, ${q1}, '${order}'); return { ms: performance.now() - t, results: r.results }; })()`);
  }
  await page.close();
  return m;
}

export async function benchFts5(chrome: Chrome, server: Server, room: string, q: string, warm: boolean): Promise<Measure> {
  const page = await chrome.newPage(`https://localhost:${server.port}/bench/index.html`);
  const config = JSON.stringify(`/${room}/fts5/config.json`);
  const sql = JSON.stringify(`select * from search where search match '${`content : (${toFtsQuery(q)})`.replace(/'/g, "''")}' order by rowid desc limit 25`);
  let m: Measure;
  if (warm) {
    await page.eval(`(async () => { const m = await import('/bench/fts5.js'); window.m = m; window.w = await m.open(${config}); })()`);
    m = await timed(server, page, `(async () => { const t = performance.now(); const r = await m.query(w, ${sql}); return { ms: performance.now() - t, results: r.length }; })()`);
  } else {
    m = await timed(server, page, `(async () => { const t = performance.now(); const m = await import('/bench/fts5.js'); const w = await m.open(${config}); const r = await m.query(w, ${sql}); return { ms: performance.now() - t, results: r.length }; })()`);
  }
  await page.close();
  return m;
}

async function main() {
  const { positionals, fail } = cli('usage: node eval/bench.ts tc39|whatwg [ours|fts5 ...]   (CHROME: path to Chrome)', {}, { min: 1, max: 3 });
  const room = ROOMS[positionals[0]] ?? positionals[0];
  const engines = positionals.length > 1 ? positionals.slice(1) : ['ours', 'fts5'];
  for (const e of engines) if (e !== 'ours' && e !== 'fts5') fail(`unknown engine ${e}`);
  buildBench();
  const server = await startServer(SITE, path.join(OUT, 'cert'));
  const chrome = await Chrome.launch();
  const f = (m: Measure | null) => (m == null ? 'n/a | | | ' : `${m.requests}${m.ms === Infinity ? '+' : ''} | ${m.kb.toFixed(0)} | ${m.chain} | ${m.ms === Infinity ? `> ${TIMEOUT_MS / 1000} s` : m.ms.toFixed(0)}`);
  console.log(`${room}, ${LATENCY} ms latency, ${MBPS} Mbit/s; per query: requests | KB | longest chain | ms to first page`);
  console.log(`| Query | results | ours warm | | | | ours cold | | | | FTS5 warm | | | | FTS5 cold | | | |`);
  console.log(`|---|---|${'---|'.repeat(16)}`);
  try {
    for (const q of QUERIES[room]) {
      const ow = engines.includes('ours') ? await benchOurs(chrome, server, room, q, true) : null;
      const oc = engines.includes('ours') ? await benchOurs(chrome, server, room, q, false) : null;
      // the baseline has no field or date filters
      const plain = !/\b(author|after|before|during):/.test(q);
      const fw = engines.includes('fts5') && plain ? await benchFts5(chrome, server, room, q, true) : null;
      const fc = engines.includes('fts5') && plain ? await benchFts5(chrome, server, room, q, false) : null;
      console.log(`| \`${q}\` | ${ow?.results ?? fw?.results} | ${f(ow)} | ${f(oc)} | ${f(fw)} | ${f(fc)} |`);
    }
  } finally {
    await chrome.close();
    await server.close();
  }
}

if (import.meta.main) await main();
