// Writes an immutable indexed segment (see format.ts for the layout).

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';

import { ByteWriter } from '../bytes.ts';
import { tokenize } from '../tokenizer.ts';
import {
  bigramTerm, bucketName, encodeDictEntry, encodePostings, encodeTsIndex, facetTerm, INLINE_IDS,
  type ChunkRef, type DictEntry, type DocTuple, type SegmentInfo,
} from '../format.ts';

export interface SegmentOptions {
  /** Documents are stored in buckets of ids with the same id >> bucketBits. Can't change once set. */
  bucketBits: number;
  /** The timestamp index has a range per group of 2^tsGroupBits ids. Can't change once set. */
  tsGroupBits: number;
  /** Target size of a dictionary block, before compression. */
  dictBlockBytes: number;
  /** Store entire lists up to this many bytes in the dictionary. The newest 25 ids always fit. */
  inlineBytes: number;
  /** Target size of a posting chunk. */
  chunkBytes: number;
  /** Target size of a posting pack (a file holding several chunks). */
  packBytes: number;
  /** Index bigrams of this many of each segment's most frequent words (0: none)... */
  commonWords: number;
  /**
   * ... among those in at least this many documents, or `commonMinFraction` of the segment's
   * documents if that's fewer (so that small segments index bigrams of the same words as large ones).
   */
  commonMinDf: number;
  commonMinFraction: number;
}

export const DEFAULT_SEGMENT_OPTIONS: SegmentOptions = {
  bucketBits: 6,
  tsGroupBits: 10,
  dictBlockBytes: 8 * 1024,
  inlineBytes: 1024,
  chunkBytes: 8 * 1024,
  packBytes: 16 * 1024,
  commonWords: 2000,
  commonMinDf: 100,
  commonMinFraction: 0.005,
};

export const SEGMENT_OPTION_NAMES = Object.keys(DEFAULT_SEGMENT_OPTIONS) as (keyof SegmentOptions)[];

/** Just the options which affect a segment's contents. */
export function segmentOptions(opts: SegmentOptions): SegmentOptions {
  return Object.fromEntries(SEGMENT_OPTION_NAMES.map(k => [k, opts[k]])) as unknown as SegmentOptions;
}

export function commonThreshold(docs: number, opts: SegmentOptions): number {
  return Math.max(2, Math.min(opts.commonMinDf, Math.ceil(docs * opts.commonMinFraction)));
}

export function compress(buf: Uint8Array | string): Buffer {
  return zlib.deflateRawSync(buf, { level: 9 });
}

export function sha(buf: Uint8Array | string): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

// Writes the documents (sorted by id) as a segment under `root`/seg/, returning its manifest entry.
// The segment's path is a hash of its uncompressed contents, so the same documents and options always
// make the same segment.
export function writeSegment(root: string, docs: DocTuple[], opts: SegmentOptions): Omit<SegmentInfo, 'dead'> {
  if (docs.length === 0) throw new Error('empty segment');
  // uncompressed
  const files = new Map<string, Uint8Array>();

  // the document store, and timestamp ranges per group
  const buckets = new Map<number, DocTuple[]>();
  let minTs = Infinity;
  let maxTs = -Infinity;
  const groups = new Map<number, [number, number]>();
  for (let i = 0; i < docs.length; i++) {
    if (i > 0 && docs[i][0] <= docs[i - 1][0]) throw new Error('segment documents must be sorted by id');
    const b = docs[i][0] >> opts.bucketBits;
    let list = buckets.get(b);
    if (list == null) buckets.set(b, (list = []));
    list.push(docs[i]);
    minTs = Math.min(minTs, docs[i][1]);
    maxTs = Math.max(maxTs, docs[i][1]);
    const g = Math.floor(docs[i][0] / 2 ** opts.tsGroupBits);
    const range = groups.get(g);
    if (range == null) groups.set(g, [docs[i][1], docs[i][1]]);
    else groups.set(g, [Math.min(range[0], docs[i][1]), Math.max(range[1], docs[i][1])]);
  }
  for (const [b, list] of buckets) files.set(bucketName(b), Buffer.from(JSON.stringify(list)));
  files.set('ts.bin', encodeTsIndex([...groups].map(([g, [min, max]]) => [g, min, max])));

  // postings, ascending
  const postings = new Map<string, number[]>();
  const add = (term: string, id: number) => {
    let list = postings.get(term);
    if (list == null) postings.set(term, (list = []));
    if (list[list.length - 1] !== id) list.push(id);
  };
  const tokens = docs.map(d => tokenize(d[2]));
  for (const [i, [id, , , facets]] of docs.entries()) {
    for (const t of tokens[i]) add(t, id);
    for (const [facet, values] of Object.entries(facets)) {
      for (const v of values) add(facetTerm(facet, v), id);
    }
  }
  const minDf = commonThreshold(docs.length, opts);
  const common = new Set(
    [...postings].filter(([t, ids]) => t.charCodeAt(0) > 2 && ids.length >= minDf)
      .sort((a, b) => b[1].length - a[1].length || (a[0] < b[0] ? -1 : 1))
      .slice(0, opts.commonWords)
      .map(([t]) => t),
  );
  for (const [i, [id]] of docs.entries()) {
    const t = tokens[i];
    for (let j = 0; j + 1 < t.length; j++) {
      if (common.has(t[j]) && common.has(t[j + 1])) add(bigramTerm(t[j], t[j + 1]), id);
    }
  }
  const terms = [...postings.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  const dict: string[] = [];
  let block = new ByteWriter();
  let prevTerm = '';
  const flushBlock = () => {
    files.set(`t${dict.length - 1}.bin`, block.finish());
    block = new ByteWriter();
  };
  let packs = 0;
  let pack = new ByteWriter();
  const flushPack = () => {
    files.set(`p${packs}.bin`, pack.finish());
    packs++;
    pack = new ByteWriter();
  };

  for (const term of terms) {
    const ids = postings.get(term)!.reverse();
    const all = new ByteWriter();
    encodePostings(all, ids);
    let entry: DictEntry;
    if (ids.length <= INLINE_IDS || all.length <= opts.inlineBytes) {
      entry = { term, df: ids.length, common: common.has(term), ids, chunks: null };
    } else {
      const chunks: ChunkRef[] = [];
      let start = INLINE_IDS;
      while (start < ids.length) {
        // grow the chunk until it reaches the target size
        let end = start + 1;
        let bytes = varintSize(ids[start]);
        while (end < ids.length && bytes < opts.chunkBytes) {
          bytes += varintSize(ids[end - 1] - ids[end]);
          end++;
        }
        if (pack.length > 0 && pack.length + bytes > opts.packBytes) flushPack();
        const offset = pack.length;
        encodePostings(pack, ids, start, end);
        chunks.push({ pack: packs, offset, length: pack.length - offset, count: end - start, maxId: ids[start], minId: ids[end - 1] });
        start = end;
      }
      entry = { term, df: ids.length, common: common.has(term), ids: ids.slice(0, INLINE_IDS), chunks };
    }
    if (dict.length === 0 || block.length >= opts.dictBlockBytes) {
      if (dict.length > 0) flushBlock();
      dict.push(separator(prevTerm, term));
      prevTerm = '';
    }
    encodeDictEntry(block, prevTerm, entry);
    prevTerm = term;
  }
  flushBlock();
  if (pack.length > 0) flushPack();
  // the first block's first term is irrelevant for lookups, and "" keeps the manifest short
  dict[0] = '';

  // name the segment by a hash of its contents
  const names = [...files.keys()].sort();
  const h = crypto.createHash('sha256');
  for (const n of names) h.update(n + '\0' + sha(files.get(n)!) + '\n');
  const rel = `seg/${h.digest('hex').slice(0, 16)}`;
  const dir = path.join(root, rel);
  if (!fs.existsSync(dir)) {
    const tmp = path.join(root, 'seg', `.tmp-${crypto.randomBytes(6).toString('hex')}`);
    fs.mkdirSync(tmp, { recursive: true });
    for (const n of names) fs.writeFileSync(path.join(tmp, n), compress(files.get(n)!));
    fs.renameSync(tmp, dir);
  }
  return { path: rel, docs: docs.length, minId: docs[0][0], maxId: docs[docs.length - 1][0], minTs, maxTs, dict };
}

// the shortest prefix of `term` which is greater than `prev`
function separator(prev: string, term: string): string {
  let i = 0;
  while (i < prev.length && prev.charCodeAt(i) === term.charCodeAt(i)) i++;
  return term.slice(0, i + 1);
}

function varintSize(n: number): number {
  let s = 1;
  while (n >= 0x80) {
    n = Math.floor(n / 0x80);
    s++;
  }
  return s;
}
