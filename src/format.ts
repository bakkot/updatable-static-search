// The published format, shared by the indexer and the client.
//
// Layout of a published index (all paths relative to its base URL):
//
//   manifest.json          the only file that changes in place: lists everything else
//   recent/<hash>/docs.json the recent segment: newest documents (and new versions of edited ones),
//                          unindexed; the client indexes them in memory
//   fields/<hash>/<name>.json  the values of a filterable field, with aliases, for resolving `author:…`
//   seg/<hash>/            an immutable indexed segment:
//     t<n>.bin             dictionary blocks (the manifest has each block's first term)
//     p<n>.bin             posting packs: posting chunks of several terms, referenced from the dictionary
//     d<bucket>.bin        document store: the segment's documents with id >> bucketBits == bucket (base 36)
//     ts.bin               timestamp range of each document bucket, for date filters
//
// Every .bin file is compressed with deflate-raw. Every path except the manifest contains a hash of
// its contents, so a published file never changes.

import { ByteReader, ByteWriter } from './bytes.ts';

export const FORMAT = 1;

export interface Manifest {
  format: number;
  // when this version was published (ms since the epoch)
  published: number;
  // documents are bucketed in the document store by id >> bucketBits
  bucketBits: number;
  recent: string | null;
  // field name -> path of its FieldValues file
  fields: Record<string, string>;
  segments: SegmentInfo[];
}

export interface SegmentInfo {
  path: string;
  docs: number;
  minId: number;
  maxId: number;
  // first term of each dictionary block
  dict: string[];
  // ids whose version in this segment has been superseded (edited or deleted)
  dead: number[];
}

// [id, ts, text, fields, payload]
export type DocTuple = [number, number, string, Record<string, string[]>, unknown];

export interface FieldValues {
  // [value, aliases]
  values: [string, string[]][];
}

// Fields are indexed as terms which can never collide with tokens (which contain no control characters).
export function fieldTerm(field: string, value: string): string {
  return `\u0001${field}\u0001${value}`;
}

export function bucketName(bucket: number): string {
  return `d${bucket.toString(36)}.bin`;
}

/*
A dictionary block is a sequence of entries, sorted by term (in JS string order):
  shared prefix length with the previous term (UTF-16 code units), suffix (string)
  df * 2 + inline
  inline: the postings, as in a posting chunk
  otherwise: number of chunks, then for each chunk (newest first):
    pack number, offset and length within the (decompressed) pack, count,
    newest id (for the first chunk, absolute; otherwise the gap below the previous chunk's oldest id),
    newest id - oldest id

A posting chunk is document ids, newest first: the first absolute, the rest as gaps (>= 1).
*/

export interface ChunkRef {
  pack: number;
  offset: number;
  length: number;
  count: number;
  maxId: number;
  minId: number;
}

export interface DictEntry {
  term: string;
  df: number;
  // ids newest first, if stored inline
  ids: number[] | null;
  chunks: ChunkRef[] | null;
}

export function encodePostings(w: ByteWriter, idsDesc: ArrayLike<number>, start = 0, end = idsDesc.length): void {
  w.varint(idsDesc[start]);
  for (let i = start + 1; i < end; i++) {
    w.varint(idsDesc[i - 1] - idsDesc[i]);
  }
}

export function decodePostings(r: ByteReader, count: number): number[] {
  const out = new Array<number>(count);
  let id = r.varint();
  out[0] = id;
  for (let i = 1; i < count; i++) {
    id -= r.varint();
    out[i] = id;
  }
  return out;
}

export function encodeDictEntry(w: ByteWriter, prev: string, e: DictEntry): void {
  let p = 0;
  const max = Math.min(prev.length, e.term.length);
  while (p < max && prev.charCodeAt(p) === e.term.charCodeAt(p)) p++;
  // don't split a surrogate pair
  if (p > 0 && p < e.term.length && isLowSurrogate(e.term.charCodeAt(p))) p--;
  w.varint(p);
  w.string(e.term.slice(p));
  w.varint(e.df * 2 + (e.ids != null ? 1 : 0));
  if (e.ids != null) {
    encodePostings(w, e.ids);
  } else {
    const chunks = e.chunks!;
    w.varint(chunks.length);
    let prevMin = 0;
    for (const [i, c] of chunks.entries()) {
      w.varint(c.pack);
      w.varint(c.offset);
      w.varint(c.length);
      w.varint(c.count);
      w.varint(i === 0 ? c.maxId : prevMin - c.maxId);
      w.varint(c.maxId - c.minId);
      prevMin = c.minId;
    }
  }
}

function isLowSurrogate(c: number): boolean {
  return c >= 0xdc00 && c <= 0xdfff;
}

export function decodeDictBlock(buf: Uint8Array): DictEntry[] {
  const r = new ByteReader(buf);
  const out: DictEntry[] = [];
  let prev = '';
  while (!r.done) {
    const p = r.varint();
    const term = prev.slice(0, p) + r.string();
    const h = r.varint();
    const df = Math.floor(h / 2);
    if (h % 2 === 1) {
      out.push({ term, df, ids: decodePostings(r, df), chunks: null });
    } else {
      const n = r.varint();
      const chunks: ChunkRef[] = [];
      let prevMin = 0;
      for (let i = 0; i < n; i++) {
        const pack = r.varint();
        const offset = r.varint();
        const length = r.varint();
        const count = r.varint();
        const maxId = i === 0 ? r.varint() : prevMin - r.varint();
        const minId = maxId - r.varint();
        chunks.push({ pack, offset, length, count, maxId, minId });
        prevMin = minId;
      }
      out.push({ term, df, ids: null, chunks });
    }
    prev = term;
  }
  return out;
}

// ts.bin: for each bucket present (ascending): bucket gap, minTs (absolute for the first, else delta
// from the previous bucket's minTs, zigzag), maxTs - minTs
export function encodeTsIndex(entries: [number, number, number][]): Uint8Array {
  const w = new ByteWriter();
  w.varint(entries.length);
  let prevBucket = 0;
  let prevMin = 0;
  for (const [bucket, minTs, maxTs] of entries) {
    w.varint(bucket - prevBucket);
    w.varint(zigzag(minTs - prevMin));
    w.varint(maxTs - minTs);
    prevBucket = bucket;
    prevMin = minTs;
  }
  return w.finish();
}

export function decodeTsIndex(buf: Uint8Array): [number, number, number][] {
  const r = new ByteReader(buf);
  const n = r.varint();
  const out: [number, number, number][] = [];
  let bucket = 0;
  let min = 0;
  for (let i = 0; i < n; i++) {
    bucket += r.varint();
    min += unzigzag(r.varint());
    out.push([bucket, min, min + r.varint()]);
  }
  return out;
}

function zigzag(n: number): number {
  return n >= 0 ? n * 2 : -n * 2 - 1;
}

function unzigzag(n: number): number {
  return n % 2 === 0 ? n / 2 : -(n + 1) / 2;
}
