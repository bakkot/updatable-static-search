// The tokenizer, shared by the indexer and the client so they always agree.
//
// A token is a maximal run of letters and numbers (combining marks may continue a token but not
// start one); everything else separates tokens. Tokens are folded:
// - compatibility-decomposed (NFKD), so "ﬁ" is "fi" and full-width letters are ASCII;
// - stripped of accents on Latin, Greek and Cyrillic letters, so "café" is "cafe" (in other
//   scripts, such as Devanagari or Japanese kana, combining marks are part of the letter, and kept);
// - case-folded, with Unicode's full mappings, so "Straße" is "strasse"; and Greek final sigma is
//   folded to the ordinary one;
// - recomposed (NFC).
// Chinese and Japanese text has no spaces between words, and isn't split into words: a run of
// Han or kana characters is one token.
//
// Punctuation therefore splits words: `Array.prototype.at` is the tokens `array prototype at`, and
// `don't` is `don t`. Queries treat such words as phrases (see query.ts).

const TOKEN_RE = /[\p{L}\p{N}][\p{L}\p{N}\p{M}]*/gu;
const ASCII_RE = /^[\x00-\x7f]*$/;
// combining marks on a letter of a script where they're accents
const ACCENTS_RE = /([\p{Script=Latin}\p{Script=Greek}\p{Script=Cyrillic}])\p{M}+/gu;

export function fold(token: string): string {
  if (ASCII_RE.test(token)) {
    return token.toLowerCase();
  }
  const stripped = token.normalize('NFKD').replace(ACCENTS_RE, '$1');
  // Upper- then lowercasing applies Unicode's full case mappings (ß → SS → ss), which is close to
  // full case folding; JavaScript has no case-folding function. The differences: capital ẞ upper-
  // cases to itself, and final sigma lowercases differently depending on position.
  return stripped.toUpperCase().toLowerCase().replace(/ß/g, 'ss').replace(/ς/g, 'σ').normalize('NFC');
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
