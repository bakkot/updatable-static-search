// Builds the FTS5 baseline and our index for a room from its extracted rows.
//
// Usage: node eval/build.ts tc39|whatwg [fts5] [ours] [--opt name=value ...]

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

import { Indexer, parseOptionAssignments, type IndexerOptions } from '../src/build/indexer.ts';
import { readRows, type Row } from './extract.ts';
import { OUT, ROOMS, roomDir, toDoc } from './common.ts';
import { cli } from './args.ts';

// the baseline, exactly as matrix-archive-bot's render-sql.js builds it
const SCHEMA = `
  create virtual table search using fts5(
    sender, ts UNINDEXED, idx UNINDEXED, content, thread UNINDEXED, thread_role UNINDEXED,
    prefix=3
  );
`;

export function fts5DbPath(room: string): string {
  return path.join(OUT, 'fts5', room + '.sqlite3');
}

export function buildFts5(room: string, rows: Row[]): void {
  const file = fts5DbPath(room);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.rmSync(file, { force: true });
  const db = new DatabaseSync(file);
  db.exec('pragma page_size = 2048');
  db.exec(SCHEMA);
  const upsert = db.prepare(`insert or replace into search (rowid, sender, ts, idx, content, thread, thread_role) values (?, ?, ?, ?, ?, ?, ?)`);
  db.exec('begin');
  for (const r of rows) upsert.run(BigInt(r.rowid), r.sender, BigInt(r.ts), BigInt(r.idx), r.content, r.thread, r.thread_role);
  db.exec('commit');
  db.exec(`insert into search(search) values ('optimize')`);
  db.exec('vacuum');
  db.exec('analyze');
  db.close();
  splitDb(file, path.join(roomDir(room), 'fts5'));
}

const CHUNK = 1024 * 1024;
export function splitDb(file: string, outDir: string): void {
  fs.mkdirSync(outDir, { recursive: true });
  for (const f of fs.readdirSync(outDir)) if (f.startsWith('db.sqlite3.')) fs.rmSync(path.join(outDir, f));
  const buf = fs.readFileSync(file);
  for (let i = 0; i * CHUNK < buf.length; i++) {
    fs.writeFileSync(path.join(outDir, 'db.sqlite3.' + String(i).padStart(3, '0')), buf.subarray(i * CHUNK, (i + 1) * CHUNK));
  }
  const config = {
    serverMode: 'chunked', requestChunkSize: 2048, databaseLengthBytes: buf.length, serverChunkSize: CHUNK,
    urlPrefix: 'db.sqlite3.', suffixLength: 3, cacheBust: crypto.randomBytes(8).toString('hex'),
  };
  fs.writeFileSync(path.join(outDir, 'config.json'), JSON.stringify(config, null, 2) + '\n');
}

export function oursStatePath(room: string): string {
  return path.join(OUT, 'state', room + '.db');
}

export function buildOurs(room: string, rows: Row[], opts: Partial<IndexerOptions> = {}, out = path.join(roomDir(room), 'idx'), state = oursStatePath(room)): Indexer {
  fs.rmSync(out, { recursive: true, force: true });
  for (const s of ['', '-wal', '-shm']) fs.rmSync(state + s, { force: true });
  const indexer = new Indexer(state, out, opts);
  indexer.upsert(rows.map(toDoc));
  indexer.publish();
  return indexer;
}

export function dirSize(dir: string): { bytes: number; files: number } {
  let bytes = 0;
  let files = 0;
  for (const e of fs.readdirSync(dir, { withFileTypes: true, recursive: true })) {
    if (e.isFile()) {
      bytes += fs.statSync(path.join(e.parentPath, e.name)).size;
      files++;
    }
  }
  return { bytes, files };
}

if (import.meta.main) {
  const { values, positionals, fail } = cli('usage: node eval/build.ts tc39|whatwg [fts5] [ours] [--opt name=value ...]', {
    opt: { type: 'string', multiple: true, default: [] },
  }, { min: 2, max: 3 });
  const [which, ...rest] = positionals;
  for (const r of rest) if (r !== 'fts5' && r !== 'ours') fail(`unknown index kind ${r}`);
  const room = ROOMS[which] ?? which;
  let opts: Partial<IndexerOptions> = {};
  try {
    opts = parseOptionAssignments(values.opt);
  } catch (e) {
    fail((e as Error).message);
  }
  const rows = readRows(room);
  if (rest.includes('fts5')) {
    let t = performance.now();
    buildFts5(room, rows);
    const s = dirSize(path.join(roomDir(room), 'fts5'));
    console.log(`fts5: ${(s.bytes / 1e6).toFixed(1)} MB in ${s.files} files, ${((performance.now() - t) / 1000).toFixed(1)} s`);
  }
  if (rest.includes('ours')) {
    const t = performance.now();
    const ix = buildOurs(room, rows, opts);
    ix.close();
    const s = dirSize(path.join(roomDir(room), 'idx'));
    console.log(`ours: ${(s.bytes / 1e6).toFixed(1)} MB in ${s.files} files, ${((performance.now() - t) / 1000).toFixed(1)} s`);
  }
}
