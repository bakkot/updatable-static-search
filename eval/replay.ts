// Replays a day of TC39 Delegates messages as 5-minute batches, publishing both our index and the FTS5
// baseline after each batch and committing each to its own git repository, to measure what each update
// pushes. Edits within the day are replayed as they happened (each batch re-derives the day's rows from
// the events so far, as matrix-archive-bot does), and an edit and a deletion of year-old messages are
// injected midway.
//
// Setup: days before the replayed one are indexed in bulk, except for the last `seed` days, which are
// published one day at a time, so the recent segment and small segments are in a realistic state.
//
// Usage: node eval/replay.ts [--day YYYY-MM-DD] [--seed days]

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { DatabaseSync } from 'node:sqlite';

import { Indexer } from '../src/build/indexer.ts';
import { SearchIndex } from '../src/client/search.ts';
import { tokenize } from '../src/tokenizer.ts';
import { fsFetch } from '../test/helpers.ts';
import { keyFor, loadRoom, readRows, rowFor, rowids, type Row } from './extract.ts';
import { OUT, toDoc } from './common.ts';
import { splitDb } from './build.ts';
import { compareAll, openBaseline } from './compare.ts';
import { QUERIES } from './queries.ts';
import { cli, num } from './args.ts';

const require = createRequire(path.join(import.meta.dirname, '..', 'matrix-archive-bot', 'x.js'));
const { loadDays } = require('./model.js');
const { applyModifications, root } = require('./utils.js');

const ROOM = 'TC39 Delegates';
const SANITIZED = 'TC39_Delegates';
const { values, fail } = cli('usage: node eval/replay.ts [--day YYYY-MM-DD (default 2025-11-19)] [--seed days published daily before it (default 210)]', {
  day: { type: 'string', default: '2025-11-19' },
  seed: { type: 'string', default: '210' },
}, { max: 0 });
if (!/^\d{4}-\d\d-\d\d$/.test(values.day)) fail(`bad --day ${values.day}`);
const DAY = values.day;
const SEED = num(values.seed, '--seed', fail)!;
const DIR = path.join(OUT, 'replay');
const BATCH_MS = 5 * 60 * 1000;

function git(dir: string, ...args: string[]): string {
  return execFileSync('git', ['-C', dir, '-c', 'user.name=replay', '-c', 'user.email=replay@example.invalid', ...args], { encoding: 'utf8', maxBuffer: 1 << 30 });
}

interface Push {
  bytes: number;
  files: number;
}

// commits everything, and measures what a push of the commit would send: a thin pack against the previous commit
function commit(dir: string, first = false): Push {
  if (fs.realpathSync(git(dir, 'rev-parse', '--show-toplevel').trim()) !== fs.realpathSync(dir)) throw new Error(`${dir} is not its own repository`);
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '--allow-empty', '-m', 'update');
  if (first) return { bytes: 0, files: 0 };
  const files = git(dir, 'diff', '--name-only', 'HEAD~1', 'HEAD').split('\n').filter(Boolean).length;
  const pack = execFileSync('git', ['-C', dir, 'pack-objects', '--revs', '--thin', '--stdout', '-q'], { input: 'HEAD\n^HEAD~1\n', maxBuffer: 1 << 30 });
  return { bytes: pack.length, files };
}

class Fts5Site {
  db: DatabaseSync;
  file = path.join(DIR, 'fts5.sqlite3');
  site = path.join(DIR, 'fts5');
  upsert: ReturnType<DatabaseSync['prepare']>;
  remove: ReturnType<DatabaseSync['prepare']>;
  constructor(rows: Row[]) {
    fs.rmSync(this.file, { force: true });
    this.db = new DatabaseSync(this.file);
    this.db.exec('pragma page_size = 2048');
    this.db.exec(`create virtual table search using fts5(sender, ts UNINDEXED, idx UNINDEXED, content, thread UNINDEXED, thread_role UNINDEXED, prefix=3);`);
    this.upsert = this.db.prepare(`insert or replace into search (rowid, sender, ts, idx, content, thread, thread_role) values (?, ?, ?, ?, ?, ?, ?)`);
    this.remove = this.db.prepare('delete from search where rowid = ?');
    this.write(rows, []);
    this.db.exec(`insert into search(search) values ('optimize')`);
    this.db.exec('vacuum');
  }
  write(rows: Row[], removed: string[]) {
    this.db.exec('begin');
    for (const r of rows) this.upsert.run(BigInt(r.rowid), r.sender, BigInt(r.ts), BigInt(r.idx), r.content, r.thread, r.thread_role);
    for (const id of removed) this.remove.run(BigInt(id));
    this.db.exec('commit');
  }
  publish() {
    // as the bot does: rewrite every chunk file; git only sees the changed ones
    splitDb(this.file, this.site);
  }
}

async function main() {
  fs.rmSync(DIR, { recursive: true, force: true });
  fs.mkdirSync(DIR, { recursive: true });
  const allRows = readRows(SANITIZED);
  const before = allRows.filter(r => r.day < DAY);
  const days = [...new Set(before.map(r => r.day))].sort();
  const seedDays = days.slice(-SEED);
  const bulk = before.filter(r => r.day < seedDays[0]);
  console.log(`replaying ${DAY}, after ${bulk.length} messages in bulk and ${SEED} days (${before.length - bulk.length} messages) published daily`);

  const beforeByKey = new Map(before.map(r => [r.key, r]));
  // the current rows of every message, by key
  const current = new Map<string, Row>(before.map(r => [r.key, r]));

  // our index
  const out = path.join(DIR, 'ours');
  const indexer = new Indexer(path.join(DIR, 'ours.db'), out);
  indexer.upsert(bulk.map(toDoc));
  indexer.publish();
  // FTS5, as the bot builds it from scratch, then updates it day by day
  const fts = new Fts5Site(bulk);
  for (const day of seedDays) {
    const rows = before.filter(r => r.day === day);
    indexer.upsert(rows.map(toDoc));
    indexer.publish();
    fts.write(rows, []);
  }
  fts.publish();
  for (const d of [out, fts.site]) {
    git(d, 'init', '-q');
    commit(d, true);
  }

  // the day's events, and their final annotations (threads, cross-day edits)
  const raw = JSON.parse(fs.readFileSync(path.join(root, ROOM, DAY + '.json'), 'utf8'));
  const ctx = loadRoom(ROOM);
  const annotated = new Map<string, any>(loadDays(ctx, [DAY]).get(DAY).map((e: any) => [e.id, e]));

  // pick two year-old messages with words found nowhere else: edit one word away, delete the other
  const df = new Map<string, number>();
  for (const r of allRows) for (const t of new Set(tokenize(r.content))) df.set(t, (df.get(t) ?? 0) + 1);
  const yearAgo = Date.parse(DAY) - 365 * 86400_000;
  const unique = bulk.filter(r => r.ts < yearAgo).map(r => ({ r, w: tokenize(r.content).find(t => df.get(t) === 1 && /^[a-z]{8,}$/.test(t)) }))
    .filter(x => x.w != null);
  const [toEdit, toDelete] = [unique[Math.floor(unique.length / 3)], unique[Math.floor((2 * unique.length) / 3)]];
  const editedText = toEdit.r.content.replace(new RegExp(toEdit.w!, 'i'), 'replayeditedword');
  console.log(`will edit ${toEdit.r.day} "${toEdit.r.content.slice(0, 80)}" (removing "${toEdit.w}"), delete ${toDelete.r.day} "${toDelete.r.content.slice(0, 80)}" ("${toDelete.w}")`);
  const specialQueries = [toEdit.w!, 'replayeditedword', toDelete.w!];

  const start = Date.parse(DAY + 'T00:00:00Z');
  let dayRows = new Map<string, Row>();
  let injected = false;
  const log: { t: string; changed: number; ours: Push; fts: Push; flushed: boolean; merged: number }[] = [];
  let failures = 0;

  for (let T = start + BATCH_MS; T <= start + 86400_000; T += BATCH_MS) {
    const events = raw.filter((e: any) => e.ts < T).map((e: any) => structuredClone(e));
    const mods = applyModifications(events);
    const ids = rowids(mods);
    const next = new Map<string, Row>();
    const ftsRows: Row[] = [];
    const ftsRemoved: string[] = [];
    for (const [i, e] of mods.entries()) {
      e.day = DAY;
      e.dayIdx = i;
      const a = annotated.get(e.id);
      if (a != null) Object.assign(e, { hidden: a.hidden, thread: a.thread, threadIdx: a.threadIdx, threadRootOf: a.threadRootOf });
      const r = rowFor(e);
      if (r == null) {
        ftsRemoved.push(String(ids[i]));
        continue;
      }
      const row: Row = { key: keyFor(e), rowid: String(ids[i]), day: DAY, ...r };
      next.set(row.key, row);
      ftsRows.push(row);
    }
    // edits of messages on earlier days
    const crossDay: Row[] = [];
    for (const e of events) {
      const target = e.content?.['m.relates_to']?.rel_type === 'm.replace' ? e.content['m.relates_to'].event_id : null;
      const final = target != null ? beforeByKey.get(target) : undefined;
      if (final != null && current.get(final.key)?.content !== final.content) crossDay.push(final);
    }

    const upserts = [...next.values()].filter(r => JSON.stringify(dayRows.get(r.key)) !== JSON.stringify(r)).concat(crossDay);
    const deletes = [...dayRows.keys()].filter(k => !next.has(k));
    if (!injected && T >= start + 12 * 3600_000 && upserts.length > 0) {
      injected = true;
      const edited = { ...toEdit.r, content: editedText };
      upserts.push(edited);
      deletes.push(toDelete.r.key);
      console.log(`injected the edit and deletion at ${new Date(T).toISOString().slice(11, 16)}`);
    }
    if (upserts.length === 0 && deletes.length === 0) continue;

    for (const r of upserts) current.set(r.key, r);
    for (const k of deletes) current.delete(k);
    dayRows = next;

    indexer.upsert(upserts.map(toDoc));
    indexer.delete(deletes);
    const res = indexer.publish();
    const ours = commit(out);

    // the bot rewrites every row of a changed day
    const injectedRows = upserts.filter(r => r.day !== DAY);
    fts.write([...ftsRows, ...injectedRows], [...ftsRemoved, ...deletes.filter(k => k === toDelete.r.key).map(() => toDelete.r.rowid)]);
    fts.publish();
    const f = commit(fts.site);

    log.push({ t: new Date(T).toISOString().slice(11, 16), changed: upserts.length + deletes.length, ours, fts: f, flushed: res.flushed, merged: res.merged });

    if (injected && (log.length % 20 === 0 || upserts.some(r => r.key === toEdit.r.key) || res.flushed || res.merged > 0)) {
      failures += await check(out, current, specialQueries, false);
    }
  }
  indexer.close();

  // results
  console.log(`\n| batch | changed rows | ours: bytes pushed | files changed | FTS5: bytes pushed | files changed | note |`);
  console.log(`|---|---|---|---|---|---|---|`);
  for (const l of log) {
    const note = [l.flushed ? 'flush' : '', l.merged ? `${l.merged} merge` : ''].filter(Boolean).join(', ');
    console.log(`| ${l.t} | ${l.changed} | ${l.ours.bytes} | ${l.ours.files} | ${l.fts.bytes} | ${l.fts.files} | ${note} |`);
  }
  const stats = (xs: number[]) => {
    const s = [...xs].sort((a, b) => a - b);
    return `median ${s[Math.floor(s.length / 2)]}, max ${s[s.length - 1]}, total ${s.reduce((a, b) => a + b, 0)}`;
  };
  console.log(`\n${log.length} updates`);
  console.log(`ours: bytes ${stats(log.map(l => l.ours.bytes))}; files ${stats(log.map(l => l.ours.files))}`);
  console.log(`FTS5: bytes ${stats(log.map(l => l.fts.bytes))}; files ${stats(log.map(l => l.fts.files))}`);

  console.log('\nfinal state, compared with the replayed FTS5 database:');
  failures += await check(out, current, [...specialQueries, ...QUERIES[SANITIZED]], true);
  console.log(failures === 0 ? 'all same' : `${failures} differences`);
}

async function check(out: string, current: Map<string, Row>, queries: string[], print: boolean): Promise<number> {
  const rows = [...current.values()];
  const base = openBaseline(SANITIZED, rows, path.join(DIR, 'fts5.sqlite3'));
  const byKey = new Map(rows.map(r => [r.key, r.rowid]));
  const db = new DatabaseSync(path.join(DIR, 'ours.db'), { readOnly: true });
  const toRowid = new Map<number, string>();
  for (const r of db.prepare('select id, key from docs where doc is not null').iterate()) toRowid.set(Number(r.id), byKey.get(String(r.key))!);
  db.close();
  const index = await SearchIndex.open('mem:/', { fetch: fsFetch(out) });
  const n = await compareAll(index, base, toRowid, queries, print);
  base.db.close();
  if (n > 0 && !print) console.log(`differences after an update: ${n}`);
  return n;
}

await main();
