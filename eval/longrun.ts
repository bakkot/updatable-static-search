// Publishes a room's whole history one day at a time, from an empty index, committing each publish to
// a git repository to measure what it would push, through several merge tiers. Each day also edits
// and deletes a few random older messages (more than the archive really sees), so that dead lists
// accumulate and segments get rewritten. At the end, runs the room's queries against the result.
//
// Usage: node eval/longrun.ts [tc39|whatwg] [--edits N] [--deletes N]

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

import { Indexer } from '../src/build/indexer.ts';
import { SearchIndex } from '../src/client/search.ts';
import { fsFetch, rng } from '../test/helpers.ts';
import { readRows } from './extract.ts';
import { OUT, ROOMS, toDoc } from './common.ts';
import { QUERIES } from './queries.ts';
import { cli, num } from './args.ts';

const { values, positionals, fail } = cli('usage: node eval/longrun.ts [tc39|whatwg] [--edits N (default 5)] [--deletes N (default 2)]', {
  edits: { type: 'string', default: '5' },
  deletes: { type: 'string', default: '2' },
}, { max: 1 });
const room = ROOMS[positionals[0] ?? 'tc39'] ?? positionals[0];
const EDITS = num(values.edits, '--edits', fail)!;
const DELETES = num(values.deletes, '--deletes', fail)!;
const DIR = path.join(OUT, 'longrun', room);
const out = path.join(DIR, 'site');

function git(...args: string[]): string {
  return execFileSync('git', ['-C', out, '-c', 'user.name=longrun', '-c', 'user.email=longrun@example.invalid', ...args], { encoding: 'utf8', maxBuffer: 1 << 30 });
}

function commit(): { bytes: number; files: number } {
  if (fs.realpathSync(git('rev-parse', '--show-toplevel').trim()) !== fs.realpathSync(out)) throw new Error(`${out} is not its own repository`);
  git('add', '-A');
  git('commit', '-q', '--allow-empty', '-m', 'update');
  const files = git('diff', '--name-only', 'HEAD~1', 'HEAD').split('\n').filter(Boolean).length;
  const pack = execFileSync('git', ['-C', out, 'pack-objects', '--revs', '--thin', '--stdout', '-q'], { input: 'HEAD\n^HEAD~1\n', maxBuffer: 1 << 30 });
  return { bytes: pack.length, files };
}

function pct(xs: number[], p: number): number {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(p * s.length))];
}

fs.rmSync(DIR, { recursive: true, force: true });
fs.mkdirSync(out, { recursive: true });
git('init', '-q');
git('commit', '-q', '--allow-empty', '-m', 'empty');

const rows = readRows(room).sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : 0));
const days = [...new Set(rows.map(r => r.day))].sort();
const indexer = new Indexer(path.join(DIR, 'state.db'), out);
const r = rng(7);
const published: typeof rows = [];
const deleted = new Set<string>();
interface Entry { day: string; docs: number; bytes: number; files: number; ms: number; flushed: boolean; merged: number; rewritten: number; segments: number; manifest: number }
const log: Entry[] = [];
let i = 0;
for (const day of days) {
  const today: typeof rows = [];
  while (i < rows.length && rows[i].day === day) today.push(rows[i++]);
  const docs = today.map(toDoc);
  // edits and deletions of random earlier messages
  for (let k = 0; k < EDITS + DELETES && published.length > 0; k++) {
    const old = published[Math.floor(r() * published.length)];
    if (deleted.has(old.key)) continue;
    if (k < EDITS) docs.push({ ...toDoc(old), text: old.content + ' (edited)' });
    else {
      indexer.delete([old.key]);
      deleted.add(old.key);
    }
  }
  indexer.upsert(docs);
  published.push(...today);
  const t0 = performance.now();
  const res = indexer.publish();
  const ms = performance.now() - t0;
  const push = commit();
  log.push({
    day, docs: today.length, ...push, ms, flushed: res.flushed, merged: res.merged, rewritten: res.rewritten,
    segments: res.manifest.segments.length, manifest: fs.statSync(path.join(out, 'manifest.json')).size,
  });
}
indexer.close();

const bytes = log.map(l => l.bytes);
const total = bytes.reduce((a, b) => a + b, 0);
const kb = (n: number) => (n / 1024).toFixed(1);
console.log(`${room}: ${log.length} daily publishes of ${rows.length} messages, with ${EDITS} edits and ${DELETES} deletions of earlier messages a day`);
console.log(`push: median ${kb(pct(bytes, 0.5))} KB, p90 ${kb(pct(bytes, 0.9))} KB, p99 ${kb(pct(bytes, 0.99))} KB, max ${kb(Math.max(...bytes))} KB, total ${(total / 1048576).toFixed(1)} MB (${kb(total / log.length)} KB a day)`);
const plain = log.filter(l => !l.flushed && l.merged === 0 && l.rewritten === 0);
const flushOnly = log.filter(l => l.flushed && l.merged === 0 && l.rewritten === 0);
const merges = log.filter(l => l.merged > 0);
const rewrites = log.filter(l => l.rewritten > 0);
console.log(`days with no flush: ${plain.length}, median ${kb(pct(plain.map(l => l.bytes), 0.5))} KB`);
console.log(`flushes only: ${flushOnly.length}, median ${kb(pct(flushOnly.map(l => l.bytes), 0.5))} KB`);
console.log(`with merges: ${merges.length} (${merges.reduce((a, l) => a + l.merged, 0)} merges), median ${kb(pct(merges.map(l => l.bytes), 0.5))} KB, max ${kb(Math.max(0, ...merges.map(l => l.bytes)))} KB`);
console.log(`with segment rewrites: ${rewrites.length} (${rewrites.reduce((a, l) => a + l.rewritten, 0)} rewrites)`);
console.log(`publish time: median ${pct(log.map(l => l.ms), 0.5).toFixed(0)} ms, max ${Math.max(...log.map(l => l.ms)).toFixed(0)} ms`);
console.log(`final: ${log[log.length - 1].segments} segments, manifest ${kb(log[log.length - 1].manifest)} KB`);
console.log('\nlargest pushes:');
for (const l of [...log].sort((a, b) => b.bytes - a.bytes).slice(0, 5)) {
  console.log(`  ${l.day}: ${kb(l.bytes)} KB, ${l.files} files${l.flushed ? ', flush' : ''}${l.merged ? `, ${l.merged} merges` : ''}${l.rewritten ? `, ${l.rewritten} rewrites` : ''}`);
}

console.log('\n| Query | results | requests | KB | rejected candidates |');
console.log('|---|---:|---:|---:|---:|');
for (const q of QUERIES[room]) {
  const index = await SearchIndex.open('mem:/', { fetch: fsFetch(out) });
  await index.search('zzzzwarmup');
  const p = await index.search(q);
  console.log(`| \`${q}\` | ${p.results.length} | ${p.stats.requests} | ${kb(p.stats.bytes)} | ${p.stats.candidatesRejected} |`);
}
