import { test } from 'node:test';
import assert from 'node:assert/strict';

import { ByteReader, ByteWriter } from '../src/bytes.ts';
import { decodeDictBlock, decodeTsIndex, encodeDictEntry, encodeTsIndex, type DictEntry } from '../src/format.ts';

test('varints round-trip up to 2^53', () => {
  const values = [0, 1, 127, 128, 16383, 16384, 2 ** 31, 2 ** 32 + 5, Number.MAX_SAFE_INTEGER];
  const w = new ByteWriter();
  for (const v of values) w.varint(v);
  const r = new ByteReader(w.finish());
  assert.deepEqual(values.map(() => r.varint()), values);
  assert.ok(r.done);
  assert.throws(() => new ByteWriter().varint(-1));
});

test('dictionary blocks round-trip, including surrogate pairs and both kinds of entry', () => {
  const entries: DictEntry[] = [
    { term: '\u0001author\u0001@x:y', df: 2, common: false, ids: [9, 3], chunks: null },
    { term: '\u0002of the', df: 1, common: false, ids: [5], chunks: null },
    { term: 'apple', df: 3, common: true, ids: [100, 50, 1], chunks: null },
    { term: 'applesauce', df: 5025, common: true, ids: Array.from({ length: 25 }, (_, i) => 100024 - i), chunks: [
      { pack: 0, offset: 0, length: 4000, count: 3000, maxId: 99999, minId: 50000 },
      { pack: 1, offset: 17, length: 3000, count: 2000, maxId: 49000, minId: 3 },
    ] },
    { term: 'x😀a', df: 1, common: false, ids: [7], chunks: null },
    { term: 'x😁', df: 1, common: false, ids: [8], chunks: null },
  ];
  const w = new ByteWriter();
  let prev = '';
  for (const e of entries) {
    encodeDictEntry(w, prev, e);
    prev = e.term;
  }
  assert.deepEqual(decodeDictBlock(w.finish()), entries);
});

test('timestamp indexes round-trip, including timestamps that go backwards', () => {
  const entries: [number, number, number][] = [[0, 1000, 5000], [1, 900, 6000], [7, 1_700_000_000_000, 1_700_000_100_000]];
  assert.deepEqual(decodeTsIndex(encodeTsIndex(entries)), entries);
});
