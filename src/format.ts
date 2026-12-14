// The published format, shared by the indexer and the client.
//
// Layout of a published index (all paths relative to its base URL):
//
//   manifest.json          lists everything else
//   recent.json            the recent segment: newest documents, and new versions of edited ones
//                          (however old), unindexed; the client indexes them in memory
//   facets/<name>.json     a facet's values, with aliases, for resolving `author:…`
//   seg/<hash>/            an immutable indexed segment:
//     t<n>.bin             dictionary blocks (the manifest has a separator for each block: a string
//                          no greater than its first term, and greater than every term before it)
//     p<n>.bin             posting packs: posting chunks of several terms, referenced from the dictionary
//     d<bucket>.bin        document store: the segment's documents with id >> bucketBits == bucket (base 36)
//     ts.bin               timestamp range of each group of 2^tsGroupBits ids, for date filters
//
// Besides words, segments index facet values (facetTerm) and bigrams of common words (bigramTerm):
// each segment picks its most frequent words, flags them in the dictionary, and indexes every adjacent
// pair of them, so that phrases of common words don't have to be found by checking document text.
//
// Every .bin file is compressed with deflate-raw. Segment paths contain a hash of their contents, so
// a published segment file never changes. The manifest, recent segment and facet files change in
// place, so that git can delta-compress each version against the last (thin packs only find delta
// bases at the same path); the manifest gives the recent segment's and facet files' versions, which
// the client puts in their URLs (for caching) and checks against the version inside them.

import { ByteReader, ByteWriter } from './bytes.ts';

export const FORMAT = 4;
export const INLINE_IDS = 25;

export interface Manifest {
  format: number;
  // documents are bucketed in the document store by id >> bucketBits
  bucketBits: number;
  // the timestamp index has a range per group of ids, id >> tsGroupBits: conservative bounds for date
  // filters, which are checked exactly against documents
  tsGroupBits: number;
  recent: Versioned | null;
  facets: Record<string, Versioned>;
  segments: SegmentInfo[];
}

export interface Versioned {
  path: string;
  version: string;
}

export interface RecentSegment {
  version: string;
  docs: DocTuple[];
}

export interface SegmentInfo {
  path: string;
  docs: number;
  minId: number;
  maxId: number;
  // Inclusive bounds over all documents in the segment, including obsolete versions.
  minTs: number;
  maxTs: number;
  // a separator for each dictionary block: greater than every term in earlier blocks, and no greater
  // than any term in it or later ones
  dict: string[];
  // ids whose version in this segment has been superseded (edited or deleted)
  dead: number[];
}

// A document, as stored in the recent segment and document buckets.
export type DocTuple = [id: number, ts: number, text: string, facets: Record<string, string[]>, payload: unknown];

export interface FacetValues {
  version: string;
  // [value, aliases]
  values: [string, string[]][];
}

// Facets are indexed as terms which can never collide with tokens (which contain no control characters).
export function facetTerm(facet: string, value: string): string {
  return `\u0001${facet}\u0001${value}`;
}

// Never collides with a token or a prefix search for one.
export function bigramTerm(a: string, b: string): string {
  return `\u0002${a} ${b}`;
}

export function bucketName(bucket: number): string {
  return `d${bucket.toString(36)}.bin`;
}

/*
A dictionary block is a sequence of entries, sorted by term (in JS string order):
  shared prefix length with the previous term (UTF-16 code units), suffix (string)
  df * 4 + common * 2 + inline (common: this word's bigrams with other common words are indexed)
  inline: the postings, as in a posting chunk
  otherwise: the newest INLINE_IDS postings, then the number of remaining chunks, then for each chunk (newest first):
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

// The newest ids are always inline. Chunks cover only the remaining ids.
export type DictEntry = {
  term: string;
  df: number;
  common: boolean;
  ids: number[];
  chunks: ChunkRef[] | null;
};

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
  w.varint(e.df * 4 + (e.common ? 2 : 0) + (e.chunks == null ? 1 : 0));
  encodePostings(w, e.ids);
  if (e.chunks != null) {
    const chunks = e.chunks;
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
    const df = Math.floor(h / 4);
    const common = (h & 2) !== 0;
    if (h % 2 === 1) {
      out.push({ term, df, common, ids: decodePostings(r, df), chunks: null });
    } else {
      const ids = decodePostings(r, INLINE_IDS);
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
      out.push({ term, df, common, ids, chunks });
    }
    prev = term;
  }
  return out;
}

// ts.bin: for each group present (ascending): group gap, minTs (absolute for the first, else delta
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
