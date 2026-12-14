import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  chunksWithCandidates, intersect, leadCandidates, mergeRecent, nextWindow,
  type Candidate, type Chunk, type ClauseLists, type Seg,
} from '../src/client/plan.ts';
import type { DocTuple } from '../src/format.ts';

const seg: Seg = { info: { path: 'seg/x', docs: 0, minId: 0, maxId: 0, minTs: 0, maxTs: 0, dict: [''], dead: [] }, dead: new Set() };

// a list of loaded chunks from keys (descending), split into chunks of the given sizes
function list(keys: number[], sizes: number[]): ClauseLists['lists'][number] {
  const chunks: Chunk[] = [];
  let i = 0;
  for (const n of sizes) {
    const k = keys.slice(i, i + n);
    chunks.push({ seg, hiKey: k[0], loKey: k[k.length - 1], count: k.length, ref: null, keys: k });
    i += n;
  }
  return { seg, chunks };
}

const range = (hi: number, lo: number, step = 1) => {
  const out: number[] = [];
  for (let k = hi; k >= lo; k -= step) out.push(k);
  return out;
};

// every candidate key in [lo, hi) present in all clauses, by brute force
function bruteForce(clauses: ClauseLists[], lo: number, hi: number): number[] {
  const sets = clauses.map(c => new Set(c.lists.flatMap(l => l.chunks.flatMap(ch => ch.keys!))));
  return [...sets[0]].filter(k => k >= lo && k < hi && sets.every(s => s.has(k))).sort((a, b) => b - a);
}

// walks all windows from `start`, as search.ts does, collecting the intersection
function walk(clauses: ClauseLists[], start: number): number[] {
  const out: number[] = [];
  let hi = start;
  let windowChunks = 1;
  for (;;) {
    const w = nextWindow(clauses, hi, -Infinity, windowChunks);
    if (w == null) break;
    let candidates = leadCandidates(w, hi, () => true);
    for (const ch of chunksWithCandidates(w.others, candidates)) assert.fail(`chunk ${ch.hiKey}..${ch.loKey} not loaded`);
    candidates = intersect(candidates, w.others, w.lo, hi);
    out.push(...candidates.map(c => c.key));
    if (w.lo === -Infinity) break;
    assert.ok(w.lo < hi, 'windows make progress');
    hi = w.lo;
    windowChunks = Math.min(windowChunks * 2, 16);
  }
  return out;
}

test('windows cover every key once, with uneven lists, in both directions, from any cursor', () => {
  // a prefix-like clause: two lists with very different chunking; and a dense clause
  const a: ClauseLists = { lists: [list(range(100, 1, 3), [5, 5, 5, 5, 5, 5, 4]), list(range(99, 50, 7), [2, 2, 2, 1])] };
  const b: ClauseLists = { lists: [list(range(100, 1, 2), [10, 10, 10, 10, 10])] };
  // oldest first: keys are negated ids
  const neg = (c: ClauseLists): ClauseLists => ({
    lists: c.lists.map(l => list(l.chunks.flatMap(ch => ch.keys!).map(k => -k).reverse(), l.chunks.map(ch => ch.count).reverse())),
  });
  for (const clauses of [[a, b], [b, a], [neg(a), neg(b)]]) {
    const chunkBounds = clauses.flatMap(c => c.lists.flatMap(l => l.chunks.flatMap(ch => [ch.hiKey, ch.loKey, ch.loKey + 1, ch.hiKey + 1])));
    for (const start of [Infinity, ...chunkBounds]) {
      assert.deepEqual(walk(clauses, start), bruteForce(clauses, -Infinity, start), `from ${start}`);
    }
  }
});

test('nextWindow: the lead is the clause with fewest postings below hi, and lists stay complete over the window', () => {
  const sparse: ClauseLists = { lists: [list([90, 80, 70, 60], [2, 2])] };
  const dense: ClauseLists = { lists: [list(range(100, 1), [50, 50])] };
  const w = nextWindow([dense, sparse], Infinity, -Infinity, 1)!;
  assert.equal(w.lead, sparse);
  assert.deepEqual(w.selected.map(c => c.keys), [[90, 80]]);
  assert.equal(w.lo, 80);
  // a cursor exactly on a chunk's low key: that chunk is done
  const w2 = nextWindow([dense, sparse], 80, -Infinity, 1)!;
  assert.deepEqual(w2.selected.map(c => c.keys), [[70, 60]]);
  assert.equal(w2.lo, -Infinity);
  assert.equal(nextWindow([dense, sparse], 60, -Infinity, 1), null);
  // the date bound limits the window
  assert.equal(nextWindow([dense, sparse], 80, 65, 1)!.lo, 65);
});

test('mergeRecent interleaves recent matches at or above lo, in key order', () => {
  const doc = (id: number): DocTuple => [id, id, '', {}, null];
  const recent: Candidate[] = [12, 9, 5, 1].map(k => ({ key: k, seg: null, doc: doc(k) }));
  const indexed: Candidate[] = [10, 8, 6].map(k => ({ key: k, seg, doc: null }));
  const [merged, pos] = mergeRecent(indexed, recent, 0, 6);
  assert.deepEqual(merged.map(c => c.key), [12, 10, 9, 8, 6]);
  assert.equal(pos, 2);
  const [rest, end] = mergeRecent([], recent, pos, -Infinity);
  assert.deepEqual(rest.map(c => c.key), [5, 1]);
  assert.equal(end, 4);
});
