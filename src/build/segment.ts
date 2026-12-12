// Writes an immutable indexed segment (see format.ts for the layout).

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';

import { ByteWriter } from '../bytes.ts';
import { tokenize } from '../tokenizer.ts';
import {
  bucketName, encodeDictEntry, encodePostings, encodeTsIndex, fieldTerm,
  type ChunkRef, type DictEntry, type DocTuple, type SegmentInfo,
} from '../format.ts';

export interface SegmentOptions {
  bucketBits: number;
  // target size of a dictionary block, before compression
  dictBlockBytes: number;
  // posting lists up to this many bytes are stored in the dictionary
  inlineBytes: number;
  // target size of a posting chunk
  chunkBytes: number;
  // target size of a posting pack (a file holding several chunks)
  packBytes: number;
}

export const DEFAULT_SEGMENT_OPTIONS: SegmentOptions = {
  bucketBits: 7,
  dictBlockBytes: 24 * 1024,
  inlineBytes: 48,
  chunkBytes: 8 * 1024,
  packBytes: 16 * 1024,
};

export function compress(buf: Uint8Array | string): Buffer {
  return zlib.deflateRawSync(buf, { level: 9 });
}

export function sha(buf: Uint8Array | string): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

// Writes the documents (sorted by id) as a segment under `root`/seg/, returning its manifest entry.
export function writeSegment(root: string, docs: DocTuple[], opts: SegmentOptions): Omit<SegmentInfo, 'dead'> {
  if (docs.length === 0) throw new Error('empty segment');
  const files = new Map<string, Buffer>();

  // the document store, and timestamps per bucket
  const buckets = new Map<number, DocTuple[]>();
  for (let i = 0; i < docs.length; i++) {
    if (i > 0 && docs[i][0] <= docs[i - 1][0]) throw new Error('segment documents must be sorted by id');
    const b = docs[i][0] >> opts.bucketBits;
    let list = buckets.get(b);
    if (list == null) buckets.set(b, (list = []));
    list.push(docs[i]);
  }
  const tsIndex: [number, number, number][] = [];
  for (const [b, list] of buckets) {
    files.set(bucketName(b), compress(JSON.stringify(list)));
    let min = Infinity;
    let max = -Infinity;
    for (const d of list) {
      min = Math.min(min, d[1]);
      max = Math.max(max, d[1]);
    }
    tsIndex.push([b, min, max]);
  }
  files.set('ts.bin', compress(encodeTsIndex(tsIndex)));

  // postings, ascending
  const postings = new Map<string, number[]>();
  const add = (term: string, id: number) => {
    let list = postings.get(term);
    if (list == null) postings.set(term, (list = []));
    if (list[list.length - 1] !== id) list.push(id);
  };
  for (const [id, , text, fields] of docs) {
    for (const t of new Set(tokenize(text))) add(t, id);
    for (const [field, values] of Object.entries(fields)) {
      for (const v of values) add(fieldTerm(field, v), id);
    }
  }
  const terms = [...postings.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  const dict: string[] = [];
  let block = new ByteWriter();
  let prevTerm = '';
  const flushBlock = () => {
    files.set(`t${dict.length - 1}.bin`, compress(block.finish()));
    block = new ByteWriter();
  };
  let packs = 0;
  let pack = new ByteWriter();
  const flushPack = () => {
    files.set(`p${packs}.bin`, compress(pack.finish()));
    packs++;
    pack = new ByteWriter();
  };

  for (const term of terms) {
    const ids = postings.get(term)!.reverse();
    const all = new ByteWriter();
    encodePostings(all, ids);
    let entry: DictEntry;
    if (all.length <= opts.inlineBytes) {
      entry = { term, df: ids.length, ids, chunks: null };
    } else {
      const chunks: ChunkRef[] = [];
      let start = 0;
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
      entry = { term, df: ids.length, ids: null, chunks };
    }
    if (dict.length === 0 || block.length >= opts.dictBlockBytes) {
      if (dict.length > 0) flushBlock();
      dict.push(term);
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
    for (const n of names) fs.writeFileSync(path.join(tmp, n), files.get(n)!);
    fs.renameSync(tmp, dir);
  }
  return { path: rel, docs: docs.length, minId: docs[0][0], maxId: docs[docs.length - 1][0], dict };
}

function varintSize(n: number): number {
  let s = 1;
  while (n >= 0x80) {
    n = Math.floor(n / 0x80);
    s++;
  }
  return s;
}
