// The pure parts of evaluating a query against indexed segments: choosing windows of the key space,
// which posting chunks to read, and combining candidates. No I/O here; search.ts does the fetching.
//
// Keys: key = id when newest first, -id when oldest first, so that results always come in
// descending key order and windows walk the key space downwards. A window is the half-open key
// interval [lo, hi).

import type { ChunkRef, DocTuple, SegmentInfo } from '../format.ts';

export interface Seg {
  info: SegmentInfo;
  dead: Set<number>;
}

// A run of a posting list, with its key range; its keys are loaded on demand.
export interface Chunk {
  seg: Seg;
  hiKey: number;
  loKey: number;
  count: number;
  ref: ChunkRef | null;
  // descending, dead ids removed; null until loaded
  keys: number[] | null;
}

// One term's postings in one segment: chunks in descending key order, not overlapping.
export interface List {
  seg: Seg;
  chunks: Chunk[];
}

// A query clause: a document matches if it's in any of the lists (several for a prefix or a facet
// value with several matching terms, and one per segment).
export interface ClauseLists {
  lists: List[];
}

// A document which may match: from an indexed segment (to be checked against its document store),
// or from the recent segment (already checked).
export type Candidate =
  | { key: number; seg: Seg; doc: null }
  | { key: number; seg: null; doc: DocTuple };

export interface Window {
  // the clause with fewest postings below hi; its candidates in the window are exactly known
  lead: ClauseLists;
  others: ClauseLists[];
  // the lead's chunks overlapping the window
  selected: Chunk[];
  // the window is [lo, hi); lo is -Infinity if it reaches the end of the lead's postings
  lo: number;
}

/**
 * Chooses the next window below `hi`: up to `windowChunks` further chunks of each of the lead
 * clause's lists. Every lead list must be complete over the window, else a candidate could be
 * missed, so `lo` is the highest low key among the last selected chunks of lists that have more
 * chunks after them. Returns null if the lead clause has no postings below `hi`, so no indexed
 * document can match there.
 */
export function nextWindow(clauses: ClauseLists[], hi: number, loBound: number, windowChunks: number, tryInline = false): Window | null {
  const remaining = (c: ClauseLists) => {
    let n = 0;
    for (const l of c.lists) for (const ch of l.chunks) if (ch.loKey < hi) n += ch.count;
    return n;
  };
  const order = clauses.map(c => ({ c, n: remaining(c) })).sort((a, b) => a.n - b.n);
  if (order.length === 0 || order[0].n === 0) return null;
  const lead = order[0].c;
  const selected: Chunk[] = [];
  let lo = -Infinity;
  for (const list of lead.lists) {
    let i = 0;
    while (i < list.chunks.length && list.chunks[i].loKey >= hi) i++;
    // For intersections and filtered queries, include the first external chunk
    // alongside the inline ids so a short inline prefix doesn't cost a round trip.
    const extra = !tryInline && list.chunks[i]?.ref === null && list.chunks[i + 1]?.ref != null ? 1 : 0;
    const j = Math.min(i + windowChunks + extra, list.chunks.length);
    for (let k = i; k < j; k++) selected.push(list.chunks[k]);
    if (j > i && j < list.chunks.length) lo = Math.max(lo, list.chunks[j - 1].loKey);
  }
  return { lead, others: order.slice(1).map(o => o.c), selected, lo: Math.max(lo, loBound) };
}

/**
 * Other clauses' chunks worth fetching along with the lead's, before the candidates are known: those
 * expected (assuming evenly spread postings) to contain at least 2 of the window's candidates. This
 * only saves a round trip; which chunks are actually needed is decided by `chunksWithCandidates`.
 */
export function speculativeChunks(w: Window, hi: number): Chunk[] {
  let spanHi = -Infinity;
  let spanLo = Infinity;
  let expected = 0;
  for (const c of w.selected) {
    spanHi = Math.max(spanHi, Math.min(c.hiKey, hi - 1));
    spanLo = Math.min(spanLo, Math.max(c.loKey, w.lo));
    const width = c.hiKey - c.loKey + 1;
    const overlap = Math.max(0, Math.min(c.hiKey, hi - 1) - Math.max(c.loKey, w.lo) + 1);
    expected += c.count * (overlap / width);
  }
  const spanWidth = Math.max(1, spanHi - spanLo + 1);
  const out: Chunk[] = [];
  for (const c of w.others) {
    for (const l of c.lists) {
      for (const ch of l.chunks) {
        if (ch.keys != null || ch.hiKey < spanLo || ch.loKey > spanHi) continue;
        const overlap = Math.min(ch.hiKey, spanHi) - Math.max(ch.loKey, spanLo) + 1;
        if (expected * (overlap / spanWidth) >= 2) out.push(ch);
      }
    }
  }
  return out;
}

/** The lead's candidates in the window (its selected chunks must be loaded), in descending key order. */
export function leadCandidates(w: Window, hi: number, inBounds: (seg: Seg, key: number) => boolean): Candidate[] {
  const seen = new Map<number, Seg>();
  for (const c of w.selected) {
    for (const k of c.keys!) {
      if (k < hi && k >= w.lo && inBounds(c.seg, k)) seen.set(k, c.seg);
    }
  }
  return [...seen].map(([key, seg]): Candidate => ({ key, seg, doc: null })).sort((a, b) => b.key - a.key);
}

/** The other clauses' unloaded chunks whose key range contains a candidate (candidates descending). */
export function chunksWithCandidates(others: ClauseLists[], candidates: Candidate[]): Chunk[] {
  const hasCandidateIn = (c: Chunk) => {
    // the first candidate with key <= c.hiKey
    let a = 0;
    let b = candidates.length;
    while (a < b) {
      const m = (a + b) >> 1;
      if (candidates[m].key > c.hiKey) a = m + 1;
      else b = m;
    }
    return a < candidates.length && candidates[a].key >= c.loKey;
  };
  const out: Chunk[] = [];
  for (const c of others) {
    for (const l of c.lists) for (const ch of l.chunks) if (ch.keys == null && hasCandidateIn(ch)) out.push(ch);
  }
  return out;
}

/**
 * The candidates present in every other clause. Every chunk of theirs which contains a candidate
 * must be loaded (`chunksWithCandidates`); unloaded chunks are taken to contain none.
 */
export function intersect(candidates: Candidate[], others: ClauseLists[], lo: number, hi: number): Candidate[] {
  for (const c of others) {
    if (candidates.length === 0) break;
    const present = new Set<number>();
    for (const l of c.lists) {
      for (const ch of l.chunks) {
        if (ch.keys == null || ch.hiKey < lo || ch.loKey >= hi) continue;
        for (const k of ch.keys) present.add(k);
      }
    }
    candidates = candidates.filter(x => present.has(x.key));
  }
  return candidates;
}

/**
 * Merges the window's candidates with the recent segment's matches with keys >= lo, from
 * `recent[pos]` on (both descending). Returns the merged list and the new position in `recent`.
 */
export function mergeRecent(candidates: Candidate[], recent: Candidate[], pos: number, lo: number): [Candidate[], number] {
  const merged: Candidate[] = [];
  let i = 0;
  for (;;) {
    const r = pos < recent.length && recent[pos].key >= lo ? recent[pos] : null;
    if (r == null && i >= candidates.length) break;
    if (r != null && (i >= candidates.length || r.key > candidates[i].key)) {
      merged.push(r);
      pos++;
    } else {
      merged.push(candidates[i++]);
    }
  }
  return [merged, pos];
}
