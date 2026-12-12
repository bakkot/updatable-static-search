// Query parsing and matching, shared by the client and tests.
//
// Syntax:
//   word          documents containing the word. A word that tokenizes to several tokens
//                 (`Array.prototype.at`, `don't`) is a phrase of those tokens.
//   "a phrase"    the tokens, consecutively
//   word*         prefix search on the word's last token (at least MIN_PREFIX characters);
//                 also "a phr"* for a phrase ending in a prefix
//   facet:value   a facet filter (e.g. author:bakkot), for facets the index has; value may be "quoted"
//   after:TIME    on or after the start of TIME
//   before:TIME   before the start of TIME
//   during:TIME   within TIME
//                 TIME is a span in UTC: YYYY, YYYY-MM, YYYY-MM-DD, YYYY-MM-DDTHH, YYYY-MM-DDTHH:MM or
//                 YYYY-MM-DDTHH:MM:SS, optionally ending in Z (e.g. 2024-03-05T14:30 is that minute)
// All parts must match. Parts without any letters or numbers are ignored.

import { tokenize } from './tokenizer.ts';

export const MIN_PREFIX = 3;

export class QueryError extends Error {}

// Facet names: lowercase ASCII letters, digits and underscores, starting with a letter. The date
// operators can't be facet names.
export const FACET_NAME_RE = /^[a-z][a-z0-9_]*$/;
export const RESERVED_FACET_NAMES: readonly string[] = ['after', 'before', 'during'];

export interface Clause {
  token: string;
  prefix: boolean;
}

export interface Phrase {
  tokens: string[];
  prefixLast: boolean;
}

export interface FacetFilter {
  facet: string;
  value: string;
}

export interface ParsedQuery {
  // every token must be present; the client intersects posting lists for these
  clauses: Clause[];
  // multi-token sequences, checked against document text
  phrases: Phrase[];
  facets: FacetFilter[];
  // ts range: after <= ts < before
  after: number | null;
  before: number | null;
}

const PART_RE = /([A-Za-z][A-Za-z0-9_]*):(?:"([^"]*)"?|(\S*))|"([^"]*)"?(\*?)|(\S+)/g;
const TIME_RE = /^(\d{4})(?:-(\d{1,2})(?:-(\d{1,2})(?:T(\d{1,2})(?::(\d{2})(?::(\d{2}))?)?)?)?)?Z?$/i;

export function parseQuery(input: string, facetNames: readonly string[] = []): ParsedQuery {
  const q: ParsedQuery = { clauses: [], phrases: [], facets: [], after: null, before: null };
  const seen = new Set<string>();
  const addClause = (token: string, prefix: boolean) => {
    const k = (prefix ? '*' : '=') + token;
    if (!seen.has(k)) {
      seen.add(k);
      q.clauses.push({ token, prefix });
    }
  };
  const addText = (text: string, prefix: boolean) => {
    const tokens = tokenize(text);
    if (tokens.length === 0) return;
    if (prefix && tokens[tokens.length - 1].length < MIN_PREFIX) {
      throw new QueryError(`a prefix search needs at least ${MIN_PREFIX} characters before the *`);
    }
    tokens.forEach((t, i) => addClause(t, prefix && i === tokens.length - 1));
    if (tokens.length > 1) q.phrases.push({ tokens, prefixLast: prefix });
  };

  for (const m of input.matchAll(PART_RE)) {
    const [whole, name, quotedValue, plainValue, phrase, phraseStar, word] = m;
    if (name != null) {
      const lower = name.toLowerCase();
      const value = quotedValue ?? plainValue ?? '';
      if (lower === 'after' || lower === 'before' || lower === 'during') {
        const [start, end] = timeRange(value);
        if (lower === 'after' || lower === 'during') q.after = Math.max(q.after ?? -Infinity, start);
        if (lower === 'before') q.before = Math.min(q.before ?? Infinity, start);
        if (lower === 'during') q.before = Math.min(q.before ?? Infinity, end);
        continue;
      }
      if (facetNames.includes(lower)) {
        if (value.trim() === '') throw new QueryError(`${lower}: needs a value`);
        q.facets.push({ facet: lower, value: value.trim() });
        continue;
      }
      // not a filter: treat it as ordinary text
      addText(whole.endsWith('*') ? whole.slice(0, -1) : whole, whole.endsWith('*'));
    } else if (phrase != null) {
      addText(phrase, phraseStar === '*');
    } else {
      const prefix = word.endsWith('*');
      addText(prefix ? word.slice(0, -1) : word, prefix);
    }
  }
  if (q.clauses.length === 0 && q.facets.length === 0) {
    throw new QueryError('enter at least one word or facet filter');
  }
  return q;
}

// [start, end) in ms of a time span in UTC: a year, month, day, hour, minute or second, written
// YYYY, YYYY-MM, YYYY-MM-DD, YYYY-MM-DDTHH, YYYY-MM-DDTHH:MM or YYYY-MM-DDTHH:MM:SS (optionally with a
// trailing Z)
export function timeRange(s: string): [number, number] {
  const m = TIME_RE.exec(s);
  if (m == null) throw new QueryError(`bad time "${s}": use YYYY, YYYY-MM, YYYY-MM-DD, or a time such as 2024-03-05T14:30 (UTC)`);
  const [y, mo, d, h, mi, sec] = m.slice(1).map(x => (x == null ? null : Number(x)));
  const check = (v: number | null, min: number, max: number, what: string) => {
    if (v != null && (v < min || v > max)) throw new QueryError(`bad ${what} in "${s}"`);
  };
  check(mo, 1, 12, 'month');
  check(d, 1, mo == null ? 31 : new Date(utc([y!, mo, 0, 0, 0, 0])).getUTCDate(), 'day');
  check(h, 0, 23, 'hour');
  check(mi, 0, 59, 'minute');
  check(sec, 0, 59, 'second');
  // the span's start, and the same with its last given part incremented
  const parts = [y!, (mo ?? 1) - 1, d ?? 1, h ?? 0, mi ?? 0, sec ?? 0];
  const given = [y, mo, d, h, mi, sec].filter(v => v != null).length;
  const end = [...parts];
  end[given - 1]++;
  return [utc(parts), utc(end)];
}

// ms since the epoch of [year, month (0-11), day, hour, minute, second] in UTC; out-of-range parts
// carry over. (Unlike Date.UTC, which takes years 0-99 to mean 1900-1999.)
function utc([y, mo, d, h, mi, sec]: number[]): number {
  const t = new Date(0);
  t.setUTCFullYear(y, mo, d);
  t.setUTCHours(h, mi, sec, 0);
  return t.getTime();
}

function hasSequence(tokens: string[], phrase: Phrase): boolean {
  const n = phrase.tokens.length;
  outer: for (let i = 0; i + n <= tokens.length; i++) {
    for (let j = 0; j < n; j++) {
      const want = phrase.tokens[j];
      const got = tokens[i + j];
      const ok = j === n - 1 && phrase.prefixLast ? got.startsWith(want) : got === want;
      if (!ok) continue outer;
    }
    return true;
  }
  return false;
}

// Whether a document matches. `facetValues` gives the values each facet filter resolved to.
export function matches(
  q: ParsedQuery,
  doc: { ts: number; tokens: string[]; facets: Record<string, string[]> },
  facetValues: ReadonlyMap<FacetFilter, ReadonlySet<string>>,
): boolean {
  if (q.after != null && doc.ts < q.after) return false;
  if (q.before != null && doc.ts >= q.before) return false;
  for (const f of q.facets) {
    const allowed = facetValues.get(f);
    if (allowed == null || !(doc.facets[f.facet] ?? []).some(v => allowed.has(v))) return false;
  }
  for (const c of q.clauses) {
    if (c.prefix ? !doc.tokens.some(t => t.startsWith(c.token)) : !doc.tokens.includes(c.token)) return false;
  }
  return q.phrases.every(p => hasSequence(doc.tokens, p));
}

// Resolves a facet filter's value against the facet's values and their aliases: values with an alias
// equal to it (ignoring case and a leading @), or failing that, values with an alias starting with it.
export function resolveFacetValue(
  values: readonly [string, string[]][],
  query: string,
): string[] {
  const norm = (s: string) => s.toLowerCase().replace(/^@/, '');
  const q = norm(query);
  const exact: string[] = [];
  const prefix: string[] = [];
  for (const [value, aliases] of values) {
    const all = [value, ...aliases].map(norm);
    if (all.some(a => a === q)) exact.push(value);
    else if (all.some(a => a.startsWith(q))) prefix.push(value);
  }
  return exact.length > 0 ? exact : prefix;
}
