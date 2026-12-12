// The tokenizer, shared by the indexer and the client so they always agree.
//
// A token is a maximal run of letters and numbers (combining marks may continue a token but not
// start one); everything else separates tokens. Tokens are folded: compatibility-decomposed (so
// "ﬁ" is "fi" and full-width letters are ASCII), stripped of diacritics, and lowercased.
//
// Punctuation therefore splits words: `Array.prototype.at` is the tokens `array prototype at`, and
// `don't` is `don t`. Queries treat such words as phrases (see query.ts).

const TOKEN_RE = /[\p{L}\p{N}][\p{L}\p{N}\p{M}]*/gu;
const ASCII_RE = /^[\x00-\x7f]*$/;
const MARKS_RE = /\p{M}+/gu;

export function fold(token: string): string {
  if (ASCII_RE.test(token)) {
    return token.toLowerCase();
  }
  // final sigma lowercases differently depending on position; fold it to the ordinary sigma
  return token.normalize('NFKD').replace(MARKS_RE, '').toLowerCase().replace(/ς/g, 'σ');
}

export function tokenize(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(TOKEN_RE)) {
    const t = fold(m[0]);
    if (t !== '') out.push(t);
  }
  return out;
}

export interface Span {
  token: string;
  start: number;
  end: number;
}

// tokens with their positions in `text`, e.g. for highlighting
export function tokenSpans(text: string): Span[] {
  const out: Span[] = [];
  for (const m of text.matchAll(TOKEN_RE)) {
    const t = fold(m[0]);
    if (t !== '') out.push({ token: t, start: m.index, end: m.index + m[0].length });
  }
  return out;
}
