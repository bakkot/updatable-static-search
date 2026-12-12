// Builds a room's index with several option sets and totals the query set's cost for each.
// Usage: node eval/tune.ts tc39|whatwg 'dictBlockBytes=8192,bucketBits=6' ...

import path from 'node:path';
import fs from 'node:fs';

import { buildOurs } from './build.ts';
import { parseOptionAssignments } from '../src/build/options.ts';
import { readRows } from './extract.ts';
import { OUT, ROOMS } from './common.ts';
import { QUERIES } from './queries.ts';
import { measure } from './cost.ts';
import { sizes } from './sizes.ts';
import { cli } from './args.ts';

const { positionals, fail } = cli("usage: node eval/tune.ts tc39|whatwg 'name=value,name=value' ...   ('' for the defaults)", {}, { min: 2, max: Infinity });
const room = ROOMS[positionals[0]] ?? positionals[0];
const specs = positionals.slice(1).map(spec => {
  try {
    return [spec, parseOptionAssignments(spec.split(',').filter(Boolean))] as const;
  } catch (e) {
    return fail((e as Error).message);
  }
});
const rows = readRows(room);
console.log('| options | MB | files | manifest KB | warm req | warm KB | warm max chain | warm ms (sum) | cold KB | cold ms (sum) |');
console.log('|---|---|---|---|---|---|---|---|---|---|');
for (const [spec, opts] of specs) {
  const dir = path.join(OUT, 'tune', room, spec || 'default');
  buildOurs(room, rows, opts, dir, path.join(OUT, 'tune', room, (spec || 'default') + '.db')).close();
  const s = sizes(dir);
  const total = Object.values(s).reduce((a, v) => a + v.bytes, 0);
  const files = Object.values(s).reduce((a, v) => a + v.files, 0);
  let wr = 0, wb = 0, wc = 0, wm = 0, cb = 0, cm = 0;
  for (const q of QUERIES[room]) {
    const w = await measure(dir, q, true);
    const c = await measure(dir, q, false);
    wr += w.requests; wb += w.bytes; wc = Math.max(wc, w.chain); wm += w.ms; cb += c.bytes; cm += c.ms;
  }
  const manifest = fs.statSync(path.join(dir, 'manifest.json')).size;
  console.log(`| ${spec || 'default'} | ${(total / 1e6).toFixed(1)} | ${files} | ${(manifest / 1024).toFixed(1)} | ${wr} | ${(wb / 1024).toFixed(0)} | ${wc} | ${wm.toFixed(0)} | ${(cb / 1024).toFixed(0)} | ${cm.toFixed(0)} |`);
}
