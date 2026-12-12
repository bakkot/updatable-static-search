// Query parsing and matching, shared by the client and tests.
//
// Syntax:
//   word          documents containing the word. A word that tokenizes to several tokens
//                 (`Array.prototype.at`, `don't`) is a phrase of those tokens.
//   "a phrase"    the tokens, consecutively
//   word*         prefix search on the word's last token (at least MIN_PREFIX characters);
//                 also "a phr"* for a phrase ending in a prefix
//   field:value   a field filter (e.g. author:bakkot), for fields the index has; value may be "quoted"
//   after:DATE    on or after DATE; DATE is YYYY, YYYY-MM or YYYY-MM-DD (UTC)
//   before:DATE   before DATE
//   during:DATE   within DATE
// All parts must match. Parts without any letters or numbers are ignored.

import { tokenize } from './tokenizer.ts';

export const MIN_PREFIX = 3;

export class QueryError extends Error {}

// Field names: lowercase ASCII letters, digits and underscores, starting with a letter. The date
// operators can't be field names.
export const FIELD_NAME_RE = /^[a-z][a-z0-9_]*$/;
export const RESERVED_FIELD_NAMES: readonly string[] = ['after', 'before', 'during'];

export interface Clause {
  token: string;
  prefix: boolean;
}

export interface Phrase {
  tokens: string[];
  prefixLast: boolean;
}

export interface FieldFilter {
  field: string;
  value: string;
}

export interface ParsedQuery {
  // every token must be present; the client intersects posting lists for these
  clauses: Clause[];
  // multi-token sequences, checked against document text
  phrases: Phrase[];
  fields: FieldFilter[];
  // ts range: after <= ts < before
  after: number | null;
  before: number | null;
}

const PART_RE = /([A-Za-z][A-Za-z0-9_]*):(?:"([^"]*)"?|(\S*))|"([^"]*)"?(\*?)|(\S+)/g;
const DATE_RE = /^(\d{4})(?:-(\d{1,2})(?:-(\d{1,2}))?)?$/;

export function parseQuery(input: string, fieldNames: readonly string[] = []): ParsedQuery {
  const q: ParsedQuery = { clauses: [], phrases: [], fields: [], after: null, before: null };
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
        const [start, end] = dateRange(value);
        if (lower === 'after' || lower === 'during') q.after = Math.max(q.after ?? -Infinity, start);
        if (lower === 'before') q.before = Math.min(q.before ?? Infinity, start);
        if (lower === 'during') q.before = Math.min(q.before ?? Infinity, end);
        continue;
      }
      if (fieldNames.includes(lower)) {
        if (value.trim() === '') throw new QueryError(`${lower}: needs a value`);
        q.fields.push({ field: lower, value: value.trim() });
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
  if (q.clauses.length === 0 && q.fields.length === 0) {
    throw new QueryError('enter at least one word or field filter');
  }
  return q;
}

// [start, end) of a YYYY, YYYY-MM or YYYY-MM-DD date in UTC, in ms
export function dateRange(s: string): [number, number] {
  const m = DATE_RE.exec(s);
  if (m == null) throw new QueryError(`bad date "${s}": use YYYY, YYYY-MM or YYYY-MM-DD`);
  const y = Number(m[1]);
  if (m[2] == null) return [Date.UTC(y, 0, 1), Date.UTC(y + 1, 0, 1)];
  const mo = Number(m[2]) - 1;
  if (mo < 0 || mo > 11) throw new QueryError(`bad month in "${s}"`);
  if (m[3] == null) return [Date.UTC(y, mo, 1), Date.UTC(y, mo + 1, 1)];
  const d = Number(m[3]);
  if (d < 1 || d > 31) throw new QueryError(`bad day in "${s}"`);
  return [Date.UTC(y, mo, d), Date.UTC(y, mo, d + 1)];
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

// Whether a document matches. `fieldValues` gives the values each field filter resolved to.
export function matches(
  q: ParsedQuery,
  doc: { ts: number; tokens: string[]; fields: Record<string, string[]> },
  fieldValues: ReadonlyMap<FieldFilter, ReadonlySet<string>>,
): boolean {
  if (q.after != null && doc.ts < q.after) return false;
  if (q.before != null && doc.ts >= q.before) return false;
  for (const f of q.fields) {
    const allowed = fieldValues.get(f);
    if (allowed == null || !(doc.fields[f.field] ?? []).some(v => allowed.has(v))) return false;
  }
  for (const c of q.clauses) {
    if (c.prefix ? !doc.tokens.some(t => t.startsWith(c.token)) : !doc.tokens.includes(c.token)) return false;
  }
  return q.phrases.every(p => hasSequence(doc.tokens, p));
}

// Resolves a field filter's value against the field's values and their aliases: values with an alias
// equal to it (ignoring case and a leading @), or failing that, values with an alias starting with it.
export function resolveFieldValue(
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
