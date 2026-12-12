// Builds our index for every room in matrix-archive-bot and compares the total size with its FTS5 indexes.
// Usage: node eval/all-sizes.ts
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';

import { buildOurs, dirSize } from './build.ts';
import { readRows, dataFile } from './extract.ts';
import { OUT } from './common.ts';
import { cli } from './args.ts';

cli('usage: node eval/all-sizes.ts', {}, { max: 0 });

const BOT = path.join(import.meta.dirname, '..', 'matrix-archive-bot');
const require = createRequire(path.join(BOT, 'x.js'));
const { rooms, sanitizeRoomName } = require('./utils.js');

let ours = 0;
let fts = 0;
let files = 0;
console.log('| room | messages | FTS5 MB | ours MB |');
console.log('|---|---|---|---|');
for (const { room } of rooms as { room: string }[]) {
  const s = sanitizeRoomName(room);
  if (!fs.existsSync(dataFile(s))) execFileSync(process.execPath, [path.join(import.meta.dirname, 'extract.ts'), room], { stdio: 'ignore' });
  const rows = readRows(s);
  const ftsDir = path.join(BOT, 'logs', 'docs', '_indexes', s);
  const f = fs.existsSync(ftsDir) ? dirSize(ftsDir).bytes : 0;
  if (rows.length === 0) continue;
  const dir = path.join(OUT, 'all', s);
  buildOurs(s, rows, {}, dir, path.join(OUT, 'all', s + '.db')).close();
  const o = dirSize(dir);
  ours += o.bytes;
  files += o.files;
  fts += f;
  console.log(`| ${room} | ${rows.length} | ${(f / 1e6).toFixed(1)} | ${(o.bytes / 1e6).toFixed(1)} |`);
}
console.log(`| **total** | | **${(fts / 1e6).toFixed(1)}** | **${(ours / 1e6).toFixed(1)}** (${files} files) |`);
