// Extracts the search rows of matrix-archive-bot rooms to eval-out/data/<room>.jsonl, using the bot's own
// model (threads, edits, deletions) and mirroring rowFor/rowids in its render-sql.js.
//
// Usage: node eval/extract.ts "TC39 Delegates" "#whatwg"

import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { cli } from './args.ts';

const BOT = path.join(import.meta.dirname, '..', 'matrix-archive-bot');
const require = createRequire(path.join(BOT, 'x.js'));
const { prepareRoom, loadDays } = require('./model.js');
const { root, historicalRoot, sanitizeRoomName, isDeleted } = require('./utils.js');

export interface Row {
  key: string;
  rowid: string; // the FTS5 baseline's rowid, as a decimal string
  ts: number;
  day: string;
  sender: string;
  senderId: string;
  content: string;
  idx: number;
  thread: string | null;
  thread_role: 'root' | 'reply' | null;
}

export const DATA_DIR = path.join(import.meta.dirname, '..', 'eval-out', 'data');

export function dataFile(sanitized: string): string {
  return path.join(DATA_DIR, sanitized + '.jsonl');
}

export function readRows(sanitized: string): Row[] {
  return fs.readFileSync(dataFile(sanitized), 'utf8').split('\n').filter(l => l !== '').map(l => JSON.parse(l));
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Event = any;

export function rowFor(event: Event): Omit<Row, 'key' | 'rowid' | 'day'> | null {
  if (event.hidden || isDeleted(event)) return null;
  let position;
  if (event.thread != null) {
    position = { idx: event.threadIdx, thread: event.thread.slug, thread_role: 'reply' as const };
  } else if (event.threadRootOf != null) {
    position = { idx: event.dayIdx, thread: event.threadRootOf.slug, thread_role: 'root' as const };
  } else {
    position = { idx: event.dayIdx, thread: null, thread_role: null };
  }
  return { sender: event.senderName, senderId: event.senderId, ts: event.ts, content: event.content.body, ...position };
}

const SAME_TS_BITS = 10n;
export function rowids(events: Event[]): bigint[] {
  const out: bigint[] = [];
  let lastTs = null;
  let seq = 0;
  for (const e of events) {
    seq = e.ts === lastTs ? seq + 1 : 0;
    lastTs = e.ts;
    out.push((BigInt(e.ts) << SAME_TS_BITS) + BigInt(seq));
  }
  return out;
}

export function keyFor(event: Event): string {
  return event.id ?? `${event.day}/${event.dayIdx}`;
}

export function loadRoom(room: string) {
  const historical = !fs.existsSync(path.join(root, room));
  const jsonDir = path.join(historical ? historicalRoot : root, room);
  const ctx = prepareRoom({ room, historical, jsonDir, versions: { eval: 'x' }, outputsExist: { eval: false } });
  return ctx;
}

if (import.meta.main) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const { positionals } = cli('usage: node eval/extract.ts <room name> ...', {}, { min: 1, max: Infinity });
  for (const room of positionals) {
    const ctx = loadRoom(room);
    const days: string[] = ctx.structure.days.map((d: { day: string }) => d.day);
    const out = fs.openSync(dataFile(sanitizeRoomName(room)), 'w');
    let n = 0;
    for (let i = 0; i < days.length; i += 100) {
      const batch = days.slice(i, i + 100);
      const full = loadDays(ctx, batch);
      for (const day of batch) {
        const events = full.get(day);
        const ids = rowids(events);
        for (const [j, e] of events.entries()) {
          const row = rowFor(e);
          if (row == null) continue;
          fs.writeSync(out, JSON.stringify({ key: keyFor(e), rowid: String(ids[j]), day, ...row }) + '\n');
          n++;
        }
      }
    }
    fs.closeSync(out);
    console.log(`${room}: ${n} rows`);
  }
}
