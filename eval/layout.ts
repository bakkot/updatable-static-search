// Measures query costs for a given segment layout and segment options, without a browser: rebuilds
// each segment of a published index (from its build state) with the given options, keeping the same
// documents in each segment and the same recent segment, then runs queries against the files with a
// fresh client per query and reports requests, bytes and rejected candidates.
//
// Usage: node eval/layout.ts <state.db> <site dir> [--bulk] [--opts '{"commonMinDf":10}'] [query...]
//   --bulk   put all indexed documents in one segment instead

import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { writeSegment, DEFAULT_SEGMENT_OPTIONS, type SegmentOptions } from '../src/build/segment.ts';
import { FORMAT, type DocTuple, type Manifest, type SegmentInfo } from '../src/format.ts';
import { SearchIndex } from '../src/client/search.ts';
import { fsFetch } from '../test/helpers.ts';
import { OUT } from './common.ts';

const args = process.argv.slice(2);
const flag = (name: string) => {
  const i = args.indexOf(name);
  if (i < 0) return null;
  const v = args[i + 1];
  args.splice(i, 2);
  return v;
};
const bulk = args.includes('--bulk');
if (bulk) args.splice(args.indexOf('--bulk'), 1);
const optsJson = flag('--opts');
const [statePath, site, ...queries] = args;
if (statePath == null || site == null) throw new Error('usage: node eval/layout.ts <state.db> <site dir> [--bulk] [--opts JSON] [query...]');

const db = new DatabaseSync(statePath, { readOnly: true });
const stored = JSON.parse((db.prepare(`select v from meta where k = 'options'`).get() as { v: string }).v);
const opts: SegmentOptions = { ...DEFAULT_SEGMENT_OPTIONS, ...stored, ...(optsJson ? JSON.parse(optsJson) : {}) };
if (optsJson == null || !('commonMinFraction' in JSON.parse(optsJson))) opts.commonMinFraction ??= DEFAULT_SEGMENT_OPTIONS.commonMinFraction;

const groups = new Map<string, DocTuple[]>();
for (const row of db.prepare('select id, ts, doc, seg from docs where doc is not null and seg is not null order by id').iterate()) {
  const g = bulk ? 'all' : (row.seg as string);
  if (!groups.has(g)) groups.set(g, []);
  const [text, fields, payload] = JSON.parse(row.doc as string);
  groups.get(g)!.push([Number(row.id), Number(row.ts), text, fields, payload]);
}

const out = path.join(OUT, 'layout');
fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(out, { recursive: true });
const manifest = JSON.parse(fs.readFileSync(path.join(site, 'manifest.json'), 'utf8')) as Manifest;
for (const f of ['recent.json', ...Object.values(manifest.fields).map(f => f.path)]) {
  if (fs.existsSync(path.join(site, f))) fs.cpSync(path.join(site, f), path.join(out, f));
}
const segments: SegmentInfo[] = [];
for (const docs of [...groups.values()].sort((a, b) => a[0][0] - b[0][0])) {
  segments.push({ ...writeSegment(out, docs, opts), dead: [] });
}
fs.writeFileSync(path.join(out, 'manifest.json'), JSON.stringify({ ...manifest, format: FORMAT, segments }));

let segBytes = 0;
for (const s of segments) for (const f of fs.readdirSync(path.join(out, s.path))) segBytes += fs.statSync(path.join(out, s.path, f)).size;
console.log(`${segments.length} segments (${segments.map(s => s.docs).join(', ')} docs), ${segBytes} bytes, options ${JSON.stringify({ commonWords: opts.commonWords, commonMinDf: opts.commonMinDf, commonMinFraction: opts.commonMinFraction })}`);

console.log('| query | results | requests | bytes | rejected |');
console.log('|---|---:|---:|---:|---:|');
for (const q of queries.length > 0 ? queries : ['"spec the"', '"prototype the"', '"is the"', '"in the spec"']) {
  for (const order of ['newest', 'oldest'] as const) {
    const index = await SearchIndex.open('mem:/', { fetch: fsFetch(out) });
    await index.search('zzzzwarmup');
    const p = await index.search(q, { order });
    const s = p.stats;
    console.log(`| ${q} ${order} | ${p.results.length} | ${s.requests} | ${s.bytes} | ${s.candidatesRejected} |`);
  }
}
