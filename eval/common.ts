import path from 'node:path';
import type { InputDoc } from '../src/build/indexer.ts';
import type { Row } from './extract.ts';

export const OUT = path.join(import.meta.dirname, '..', 'eval-out');
export const SITE = path.join(OUT, 'site');

export const ROOMS: Record<string, string> = {
  tc39: 'TC39_Delegates',
  whatwg: 'irc-whatwg',
};

export function roomDir(sanitized: string): string {
  return path.join(SITE, sanitized);
}

// strip the "(@user:server.tld)" disambiguation suffix some display names have (as the bot does)
export function shortSenderName(name: string): string {
  const m = name.match(/(.*) \(@[^\):\s]+:[^\):\s]+\.[^\):\s]+\)$/);
  return m != null ? m[1] : name;
}

export interface Payload {
  // display name, index on its page, thread slug, thread role
  n: string;
  i: number;
  t?: string;
  r?: 'root' | 'reply';
}

export function toDoc(row: Row): InputDoc {
  const short = shortSenderName(row.sender);
  const aliases = [...new Set([short, row.sender, row.senderId.replace(/@irc$/, '').replace(/^@([^:]+):.*$/, '$1')])];
  const payload: Payload = { n: row.sender, i: row.idx };
  if (row.thread != null) payload.t = row.thread;
  if (row.thread_role != null) payload.r = row.thread_role;
  return { key: row.key, ts: row.ts, text: row.content, fields: { author: { value: row.senderId, aliases } }, payload };
}
