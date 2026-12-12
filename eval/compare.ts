// Compares our results against the FTS5 baseline, on the same rows, for the fixed query set:
// first and second pages in both orders, and (for queries with up to EXHAUSTIVE matches) every result.
//
// FTS5 is queried as matrix-archive-bot does (its toFtsQuery), restricted to the message text, with
// author and date filters applied to its results here (it has no such syntax).
//
// Usage: node eval/compare.ts tc39|whatwg

import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { SearchIndex } from '../src/client/search.ts';
import { resolveFieldValue } from '../src/query.ts';
import { fsFetch } from '../test/helpers.ts';
import { readRows, type Row } from './extract.ts';
import { ROOMS, roomDir } from './common.ts';
import { fts5DbPath, oursStatePath } from './build.ts';
import { QUERIES } from './queries.ts';
import { cli } from './args.ts';

const EXHAUSTIVE = 5000;
const PAGE = 25;

// from matrix-archive-bot's scripts/search.js
export function toFtsQuery(input: string): string {
  const terms: string[] = [];
  for (const [, phrase, phrasePrefix, word] of input.matchAll(/"([^"]*)"?(\*?)|(\S+)/g)) {
    let text = phrase ?? word;
    const prefix = phrase != null ? phrasePrefix === '*' : word.endsWith('*');
    if (phrase == null && prefix) text = text.slice(0, -1);
    if (!/[\p{L}\p{N}]/u.test(text)) continue;
    terms.push('"' + text.replace(/"/g, '""') + '"' + (prefix ? '*' : ''));
  }
  return terms.join(' ');
}

const FILTER_RE = /\b(author|after|before|during):("[^"]*"|\S*)/g;

export interface Baseline {
  db: DatabaseSync;
  byRowid: Map<string, Row>;
  all: string[];
}

export function openBaseline(room: string, rows: Row[], file = fts5DbPath(room)): Baseline {
  const byRowid = new Map(rows.map(r => [r.rowid, r]));
  return { db: new DatabaseSync(file, { readOnly: true }), byRowid, all: rows.map(r => r.rowid) };
}

// all matching rowids, oldest first
export async function baselineResults(b: Baseline, index: SearchIndex, query: string): Promise<string[]> {
  const q = index.parse(query);
  const fts = toFtsQuery(query.replace(FILTER_RE, ' '));
  let rowids: string[];
  if (fts !== '') {
    rowids = (b.db.prepare('select rowid from search where search match ? order by rowid').all(`content : (${fts})`) as { rowid: number | bigint }[])
      .map(r => String(r.rowid));
  } else {
    rowids = [...b.all].sort((x, y) => (BigInt(x) < BigInt(y) ? -1 : 1));
  }
  const authors: Set<string>[] = [];
  for (const f of q.fields) authors.push(new Set(resolveFieldValue(await index.fieldValues(f.field), f.value)));
  return rowids.filter(id => {
    const row = b.byRowid.get(id)!;
    if (q.after != null && row.ts < q.after) return false;
    if (q.before != null && row.ts >= q.before) return false;
    return authors.every(s => s.has(row.senderId));
  });
}

export function idToRowid(statePath: string, rows: Row[]): Map<number, string> {
  const byKey = new Map(rows.map(r => [r.key, r.rowid]));
  const db = new DatabaseSync(statePath, { readOnly: true });
  const out = new Map<number, string>();
  for (const r of db.prepare('select id, key from docs where doc is not null').iterate()) out.set(Number(r.id), byKey.get(String(r.key))!);
  db.close();
  return out;
}

// Compares every query; prints a table if `print`, and returns the number of differences.
export async function compareAll(index: SearchIndex, base: Baseline, toRowid: Map<number, string>, queries: string[], print = true): Promise<number> {
  let failures = 0;
  const log = print ? console.log : () => {};
  log(`| Query | FTS5 matches | ours | pages 1–2 newest | pages 1–2 oldest | all results |`);
  log(`|---|---|---|---|---|---|`);
  for (const query of queries) {
    const expected = await baselineResults(base, index, query);
    const cells: string[] = [];
    let total = 0;
    for (const order of ['newest', 'oldest'] as const) {
      const want = order === 'newest' ? [...expected].reverse() : expected;
      const got: string[] = [];
      let cursor: number | null = null;
      const pages = expected.length <= EXHAUSTIVE ? Infinity : 2;
      for (let p = 0; p < pages; p++) {
        const page = await index.search(query, { order, limit: PAGE, cursor });
        got.push(...page.results.map(r => toRowid.get(r.id)!));
        cursor = page.cursor;
        if (cursor == null) break;
      }
      if (pages === Infinity) total = got.length;
      const first = (xs: string[]) => xs.slice(0, 2 * PAGE).join();
      const ok = first(got) === first(want);
      cells.push(ok ? 'same' : `**differs** at ${diffAt(got, want)}`);
      if (!ok) failures++;
      if (order === 'oldest') {
        if (pages === Infinity) {
          const same = got.join() === want.join();
          cells.push(same ? 'same' : `**differs** (${got.length} vs ${want.length}) at ${diffAt(got, want)}`);
          if (!same) {
            failures++;
            showDiff(base, got, want);
          }
        } else {
          cells.push('(not compared)');
        }
      }
    }
    log(`| \`${query}\` | ${expected.length} | ${total || ''} | ${cells.join(' | ')} |`);
  }
  return failures;
}

async function main() {
  const { positionals } = cli('usage: node eval/compare.ts tc39|whatwg', {}, { min: 1, max: 1 });
  const room = ROOMS[positionals[0]] ?? positionals[0];
  const rows = readRows(room);
  const base = openBaseline(room, rows);
  const toRowid = idToRowid(oursStatePath(room), rows);
  const index = await SearchIndex.open('mem:/', { fetch: fsFetch(path.join(roomDir(room), 'idx')) });
  const failures = await compareAll(index, base, toRowid, QUERIES[room]);
  console.log(failures === 0 ? '\nall same' : `\n${failures} differences`);
}

function diffAt(a: string[], b: string[]): number {
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  return i;
}

function showDiff(base: Baseline, got: string[], want: string[]) {
  const g = new Set(got);
  const w = new Set(want);
  const extra = got.filter(x => !w.has(x)).slice(0, 3);
  const missing = want.filter(x => !g.has(x)).slice(0, 3);
  for (const x of extra) console.error('  only ours:', JSON.stringify(base.byRowid.get(x)?.content.slice(0, 200)));
  for (const x of missing) console.error('  only FTS5:', JSON.stringify(base.byRowid.get(x)?.content.slice(0, 200)));
}

if (import.meta.main) await main();
