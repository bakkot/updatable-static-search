// The search client: evaluates queries against a published index, fetching only the blocks it needs.
//
// Evaluation, for one page of results:
// 1. Look up every query term in every segment's dictionary (one block per term per segment, all in
//    parallel, along with the recent segment and anything else that doesn't depend on them). Rare
//    terms' postings are stored inline, so their lookup is complete.
// 2. Walk the id space in windows, in result order. Each window is bounded by chunks of the "lead"
//    clause (the one with fewest remaining postings): its candidates are exactly known. Chunks of the
//    other clauses are fetched only if they can contain a candidate; those that will very likely be
//    needed are fetched speculatively alongside the lead's chunks, saving a round trip.
//    Phrases add a clause per adjacent pair of words: bigrams of common words are indexed, so a rare
//    phrase of common words ("spec the") doesn't mean checking every document with both words.
// 3. Check surviving candidates against the document store, in order, until the page is full. The
//    store is authoritative: this is where phrases, date ranges and (for safety) every other part of
//    the query are checked. Stale postings of edited or deleted documents are dropped earlier, by the
//    segments' dead lists.
//
// Results are ordered by id (which is timestamp order). Directions are handled uniformly with
// "keys": key = id when newest first, -id when oldest first, and windows walk keys downwards.

import { ByteReader, decoder } from '../bytes.ts';
import {
  bigramTerm, bucketName, decodeDictBlock, decodePostings, decodeTsIndex, fieldTerm,
  type ChunkRef, type DictEntry, type DocTuple, type FieldValues, type Manifest, type RecentSegment, type SegmentInfo,
} from '../format.ts';
import { matches, parseQuery, resolveFieldValue, QueryError, type FieldFilter, type ParsedQuery } from '../query.ts';
import { tokenize } from '../tokenizer.ts';
import { ByteLru } from './lru.ts';
import { Fetcher, NotFoundError, type FetchFn, type FetchLogEntry } from './fetcher.ts';

export { QueryError, NotFoundError };

export interface SearchOptions {
  order?: 'newest' | 'oldest';
  limit?: number;
  // the id of the last result of the previous page
  cursor?: number | null;
  // stops the search (with the signal's reason) when aborted, e.g. when the user has typed more;
  // requests other searches share are not cancelled
  signal?: AbortSignal;
}

export interface Result {
  id: number;
  ts: number;
  text: string;
  fields: Record<string, string[]>;
  payload: unknown;
}

export interface SearchStats {
  requests: number;
  bytes: number;
  ms: number;
  candidatesChecked: number;
  candidatesRejected: number;
  manifestReloads: number;
}

export interface SearchPage {
  results: Result[];
  // pass as `cursor` to get the next page; null if there are no more results. (A full page always has
  // a cursor, so the next page may be empty.) It's the id of the page's last result in id order, which
  // is not necessarily its last result: results are sorted by timestamp within a page.
  cursor: number | null;
  stats: SearchStats;
}

export interface OpenOptions {
  fetch?: FetchFn;
  maxConcurrent?: number;
  // roughly how much memory to use for cached index files (default 64 MB)
  cacheBytes?: number;
  // how many entries of the request log to keep (default 1000)
  logLimit?: number;
}

// parsed dictionary blocks and documents take a few times the memory of their bytes
const PARSED_SIZE_FACTOR = 3;

interface Seg {
  info: SegmentInfo;
  dead: Set<number>;
}

interface Chunk {
  seg: Seg;
  hiKey: number;
  loKey: number;
  count: number;
  ref: ChunkRef | null;
  // descending, dead ids removed; null until loaded
  keys: number[] | null;
}

interface List {
  seg: Seg;
  chunks: Chunk[];
}

interface ClauseLists {
  lists: List[];
}

interface RecentDoc {
  tuple: DocTuple;
  tokens: string[];
}

interface Candidate {
  key: number;
  seg: Seg | null; // null: from the recent segment, already checked
  doc: DocTuple | null;
}

const MAX_WINDOW_CHUNKS = 16;

export class SearchIndex {
  readonly fetcher: Fetcher;
  manifest!: Manifest;
  private segs: Seg[] = [];
  private recent: Promise<RecentDoc[]> = Promise.resolve([]);
  private segByPath = new Map<string, Seg>();
  // dictionary blocks, posting packs, document buckets and timestamp indexes, by path
  private cache: ByteLru<Promise<unknown>>;

  private constructor(fetcher: Fetcher, cacheBytes: number) {
    this.fetcher = fetcher;
    this.cache = new ByteLru(cacheBytes);
  }

  static async open(baseUrl: string, opts: OpenOptions = {}): Promise<SearchIndex> {
    const idx = new SearchIndex(new Fetcher(baseUrl, opts.fetch, opts.maxConcurrent, opts.logLimit), opts.cacheBytes ?? 64 * 1024 * 1024);
    await idx.reload();
    return idx;
  }

  // Fetches the current manifest. Called automatically (with `bust`) when a file of the old one has gone.
  async reload(bust = false): Promise<void> {
    const m = await this.fetcher.fresh<Manifest>('manifest.json', bust);
    this.manifest = m;
    const segByPath = new Map<string, Seg>();
    this.segs = m.segments.map(info => {
      const old = this.segByPath.get(info.path);
      // segments are immutable, so cached blocks stay valid; only the dead list changes
      const seg: Seg = old != null && old.info.dead.length === info.dead.length ? old : { info, dead: new Set(info.dead) };
      segByPath.set(info.path, seg);
      return seg;
    });
    this.segByPath = segByPath;
    // forget the files of segments which are gone
    this.cache.deleteWhere(key => !segByPath.has(key.slice(0, key.lastIndexOf('/'))));
    const recent = m.recent;
    this.recent = recent == null
      ? Promise.resolve([])
      : this.fetcher.versioned<RecentSegment>(recent.path, recent.version).then(r => r.docs.map(tuple => ({ tuple, tokens: tokenize(tuple[2]) })));
    // don't let an unobserved failure here be an unhandled rejection; search() will see it
    this.recent.catch(() => {});
  }

  get fieldNames(): string[] {
    return Object.keys(this.manifest.fields);
  }

  async fieldValues(field: string): Promise<[string, string[]][]> {
    const f = this.manifest.fields[field];
    if (f == null) return [];
    return (await this.fetcher.versioned<FieldValues>(f.path, f.version)).values;
  }

  parse(query: string): ParsedQuery {
    return parseQuery(query, this.fieldNames);
  }

  async search(query: string, opts: SearchOptions = {}): Promise<SearchPage> {
    const q = this.parse(query);
    const startRequests = this.fetcher.requests;
    const startBytes = this.fetcher.bytes;
    const t0 = globalThis.performance?.now() ?? Date.now();
    let reloads = 0;
    for (;;) {
      try {
        opts.signal?.throwIfAborted();
        const page = await this.evaluate(q, opts);
        // (an abort during the last stage still rejects)
        opts.signal?.throwIfAborted();
        page.stats.requests = this.fetcher.requests - startRequests;
        page.stats.bytes = this.fetcher.bytes - startBytes;
        page.stats.ms = (globalThis.performance?.now() ?? Date.now()) - t0;
        page.stats.manifestReloads = reloads;
        return page;
      } catch (e) {
        // the index was republished and a file we wanted was removed: start again from the cursor
        if (e instanceof NotFoundError && reloads < 3) {
          reloads++;
          await this.reload(true);
          opts.signal?.throwIfAborted();
          continue;
        }
        throw e;
      }
    }
  }

  requestLog(): FetchLogEntry[] {
    return this.fetcher.log;
  }

  // ---- dictionary ----

  // a file, through the cache: `parse` makes what's cached from its bytes, and `factor` estimates its size
  private file<T>(path: string, factor: number, parse: (buf: Uint8Array) => T): Promise<T> {
    let p = this.cache.get(path) as Promise<T> | undefined;
    if (p == null) {
      const loaded = p = this.fetcher.bin(path).then(buf => {
        const value = parse(buf);
        // (after this promise is in the cache)
        queueMicrotask(() => this.cache.resize(path, loaded, Math.max(1, buf.length * factor)));
        return value;
      });
      loaded.catch(() => this.cache.delete(path, loaded));
      this.cache.set(path, loaded);
    }
    return p;
  }

  private dictBlock(seg: Seg, i: number): Promise<Map<string, DictEntry>> {
    return this.file(`${seg.info.path}/t${i}.bin`, PARSED_SIZE_FACTOR, buf => new Map(decodeDictBlock(buf).map(e => [e.term, e])));
  }

  private async lookup(seg: Seg, term: string, prefix: boolean): Promise<DictEntry[]> {
    const dict = seg.info.dict;
    // last block whose first term is <= term
    let lo = 0;
    let hi = dict.length;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (dict[mid] <= term) lo = mid;
      else hi = mid;
    }
    if (!prefix) {
      const e = (await this.dictBlock(seg, lo)).get(term);
      return e == null ? [] : [e];
    }
    // every term with this prefix is less than term + U+FFFF (which no token contains)
    const end = term + '\uffff';
    const blocks = [lo];
    for (let i = lo + 1; i < dict.length && dict[i] < end; i++) blocks.push(i);
    const maps = await Promise.all(blocks.map(i => this.dictBlock(seg, i)));
    const out: DictEntry[] = [];
    for (const m of maps) {
      for (const [t, e] of m) if (t.startsWith(term)) out.push(e);
    }
    return out;
  }

  // ---- postings ----

  private makeList(seg: Seg, e: DictEntry, keyOf: (id: number) => number, newest: boolean): List {
    let chunks: Chunk[];
    if (e.ids != null) {
      const ids = e.ids.filter(id => !seg.dead.has(id));
      const keys = newest ? ids : ids.map(keyOf).reverse();
      chunks = keys.length === 0 ? [] : [{ seg, hiKey: keys[0], loKey: keys[keys.length - 1], count: keys.length, ref: null, keys }];
    } else {
      chunks = e.chunks!.map(c => ({
        seg,
        hiKey: newest ? c.maxId : -c.minId,
        loKey: newest ? c.minId : -c.maxId,
        count: c.count,
        ref: c,
        keys: null,
      }));
      if (!newest) chunks.reverse();
    }
    return { seg, chunks };
  }

  private async loadChunk(c: Chunk, newest: boolean): Promise<void> {
    if (c.keys != null) return;
    const ref = c.ref!;
    const pack = await this.file(`${c.seg.info.path}/p${ref.pack}.bin`, 1, buf => buf);
    const ids = decodePostings(new ByteReader(pack, ref.offset, ref.offset + ref.length), ref.count).filter(id => !c.seg.dead.has(id));
    c.keys = newest ? ids : ids.map(id => -id).reverse();
  }

  // ---- documents ----

  private bucketPath(seg: Seg, id: number): string {
    return `${seg.info.path}/${bucketName(id >> this.manifest.bucketBits)}`;
  }

  private bucket(seg: Seg, id: number): Promise<Map<number, DocTuple>> {
    return this.file(this.bucketPath(seg, id), PARSED_SIZE_FACTOR, buf => new Map((JSON.parse(decoder.decode(buf)) as DocTuple[]).map(d => [d[0], d])));
  }

  // ---- evaluation ----

  private async evaluate(q: ParsedQuery, opts: SearchOptions): Promise<SearchPage> {
    const newest = (opts.order ?? 'newest') === 'newest';
    const limit = opts.limit ?? 25;
    const keyOf = (id: number) => (newest ? id : -id);
    const segs = this.segs;
    const stats: SearchStats = { requests: 0, bytes: 0, ms: 0, candidatesChecked: 0, candidatesRejected: 0, manifestReloads: 0 };

    // field filters resolve to sets of values
    const fieldValues = new Map<FieldFilter, Set<string>>();
    const resolving = Promise.all(q.fields.map(async f => {
      const values = await this.fieldValues(f.field);
      fieldValues.set(f, new Set(resolveFieldValue(values, f.value)));
    }));

    // each clause is a union of posting lists, across segments and (for prefixes and fields) terms
    const listsFor = async (terms: string[], prefix: boolean): Promise<ClauseLists> => {
      const lists: List[] = [];
      await Promise.all(segs.map(async seg => {
        for (const entries of await Promise.all(terms.map(t => this.lookup(seg, t, prefix)))) {
          for (const e of entries) lists.push(this.makeList(seg, e, keyOf, newest));
        }
      }));
      return { lists };
    };
    const clausePromises: Promise<ClauseLists>[] = [
      ...q.clauses.map(c => listsFor([c.token], c.prefix)),
      ...q.fields.map(async f => {
        await resolving;
        return listsFor([...fieldValues.get(f)!].map(v => fieldTerm(f.field, v)), false);
      }),
    ];
    // adjacent pairs in phrases: in segments where both words are common, the pair's bigram postings
    // are exact; elsewhere, fall back to the rarer word's (which the word's own clause requires anyway)
    const pairs = new Set<string>();
    for (const p of q.phrases) {
      for (let j = 0; j + 1 < p.tokens.length; j++) {
        if (p.prefixLast && j + 1 === p.tokens.length - 1) continue;
        pairs.add(JSON.stringify([p.tokens[j], p.tokens[j + 1]]));
      }
    }
    for (const pair of pairs) {
      const [a, b] = JSON.parse(pair) as [string, string];
      clausePromises.push((async () => {
        const lists: List[] = [];
        await Promise.all(segs.map(async seg => {
          const [ea, eb, ebi] = await Promise.all([this.lookup(seg, a, false), this.lookup(seg, b, false), this.lookup(seg, bigramTerm(a, b), false)]);
          if (ea.length === 0 || eb.length === 0) return;
          if (ea[0].common && eb[0].common) {
            if (ebi.length > 0) lists.push(this.makeList(seg, ebi[0], keyOf, newest));
          } else {
            lists.push(this.makeList(seg, ea[0].df <= eb[0].df ? ea[0] : eb[0], keyOf, newest));
          }
        }));
        return { lists };
      })());
    }

    // date filters bound the ids in each segment, via its timestamp index
    const segBounds = new Map<Seg, [number, number] | null>();
    const bounding = q.after == null && q.before == null ? [] : segs.map(async seg => {
      const index = await this.file(`${seg.info.path}/ts.bin`, PARSED_SIZE_FACTOR, decodeTsIndex);
      const after = q.after ?? -Infinity;
      const before = q.before ?? Infinity;
      const bits = this.manifest.tsGroupBits;
      let min = Infinity;
      let max = -Infinity;
      for (const [b, minTs, maxTs] of index) {
        if (maxTs >= after && minTs < before) {
          min = Math.min(min, b * 2 ** bits);
          max = Math.max(max, (b + 1) * 2 ** bits - 1);
        }
      }
      segBounds.set(seg, min <= max ? [min, max] : null);
    });

    const [clauses, recentDocs] = await Promise.all([Promise.all(clausePromises), this.recent, ...bounding, resolving]);
    opts.signal?.throwIfAborted();

    const recentMatches: Candidate[] = [];
    for (const d of recentDocs) {
      if (matches(q, { ts: d.tuple[1], tokens: d.tokens, fields: d.tuple[3] }, fieldValues)) {
        recentMatches.push({ key: keyOf(d.tuple[0]), seg: null, doc: d.tuple });
      }
    }
    recentMatches.sort((a, b) => b.key - a.key);

    // key range allowed by the date filters
    let loBound = -Infinity;
    let hiBound = Infinity;
    if (bounding.length > 0) {
      let min = Infinity;
      let max = -Infinity;
      for (const b of segBounds.values()) {
        if (b != null) {
          min = Math.min(min, b[0]);
          max = Math.max(max, b[1]);
        }
      }
      for (const c of recentMatches) {
        min = Math.min(min, c.doc![0]);
        max = Math.max(max, c.doc![0]);
      }
      if (min > max) return { results: [], cursor: null, stats };
      [loBound, hiBound] = newest ? [min, max] : [-max, -min];
    }
    const inSegBounds = (seg: Seg, key: number) => {
      if (bounding.length === 0) return true;
      const b = segBounds.get(seg);
      const id = keyOf(key);
      return b != null && id >= b[0] && id <= b[1];
    };

    const startKey = opts.cursor == null ? Infinity : keyOf(opts.cursor);
    let hi = Math.min(startKey, hiBound + 1);
    const results: Result[] = [];
    let recentPos = 0;
    while (recentPos < recentMatches.length && recentMatches[recentPos].key >= hi) recentPos++;
    // segments can only contribute if every clause has postings in some segment
    const segPossible = clauses.every(c => c.lists.some(l => l.chunks.length > 0));
    let windowChunks = 1;
    let acceptRate = 1;

    while (results.length < limit && hi > loBound) {
      let lo = -Infinity;
      let candidates: Candidate[] = [];

      if (segPossible) {
        const remaining = (c: ClauseLists) => {
          let n = 0;
          for (const l of c.lists) for (const ch of l.chunks) if (ch.loKey < hi) n += ch.count;
          return n;
        };
        const order = clauses.map(c => ({ c, n: remaining(c) })).sort((a, b) => a.n - b.n);
        const lead = order[0].c;
        if (order[0].n > 0) {
          // take the next few chunks of each of the lead's lists; the window is where they're all complete
          const selected: Chunk[] = [];
          for (const list of lead.lists) {
            let i = 0;
            while (i < list.chunks.length && list.chunks[i].loKey >= hi) i++;
            const j = Math.min(i + windowChunks, list.chunks.length);
            for (let k = i; k < j; k++) selected.push(list.chunks[k]);
            if (j > i && j < list.chunks.length) lo = Math.max(lo, list.chunks[j - 1].loKey);
          }
          lo = Math.max(lo, loBound);
          const others = order.slice(1).map(o => o.c);

          // speculatively fetch other clauses' chunks which will probably contain candidates
          let spanHi = -Infinity;
          let spanLo = Infinity;
          let expected = 0;
          for (const c of selected) {
            spanHi = Math.max(spanHi, Math.min(c.hiKey, hi - 1));
            spanLo = Math.min(spanLo, Math.max(c.loKey, lo));
            const width = c.hiKey - c.loKey + 1;
            const overlap = Math.max(0, Math.min(c.hiKey, hi - 1) - Math.max(c.loKey, lo) + 1);
            expected += c.count * (overlap / width);
          }
          const spanWidth = Math.max(1, spanHi - spanLo + 1);
          const speculative: Chunk[] = [];
          for (const c of others) {
            for (const l of c.lists) {
              for (const ch of l.chunks) {
                if (ch.keys != null || ch.hiKey < spanLo || ch.loKey > spanHi) continue;
                const overlap = Math.min(ch.hiKey, spanHi) - Math.max(ch.loKey, spanLo) + 1;
                if (expected * (overlap / spanWidth) >= 2) speculative.push(ch);
              }
            }
          }
          await Promise.all([...selected, ...speculative].map(c => this.loadChunk(c, newest)));
          opts.signal?.throwIfAborted();

          // the lead's candidates in the window
          const seen = new Map<number, Seg>();
          for (const c of selected) {
            for (const k of c.keys!) {
              if (k < hi && k >= lo && inSegBounds(c.seg, k)) seen.set(k, c.seg);
            }
          }
          candidates = [...seen].map(([key, seg]) => ({ key, seg, doc: null }));
          candidates.sort((a, b) => b.key - a.key);

          // fetch the other clauses' chunks which could contain a candidate
          const hasCandidateIn = (c: Chunk) => {
            // candidates are descending: find the first with key <= c.hiKey
            let a = 0;
            let b = candidates.length;
            while (a < b) {
              const m = (a + b) >> 1;
              if (candidates[m].key > c.hiKey) a = m + 1;
              else b = m;
            }
            return a < candidates.length && candidates[a].key >= c.loKey;
          };
          const needed: Chunk[] = [];
          for (const c of others) {
            for (const l of c.lists) for (const ch of l.chunks) if (ch.keys == null && hasCandidateIn(ch)) needed.push(ch);
          }
          await Promise.all(needed.map(c => this.loadChunk(c, newest)));
          opts.signal?.throwIfAborted();

          // intersect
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
        }
      }

      // merge in the recent segment's matches
      const merged: Candidate[] = [];
      let i = 0;
      while (i < candidates.length || (recentPos < recentMatches.length && recentMatches[recentPos].key >= lo)) {
        const r = recentPos < recentMatches.length && recentMatches[recentPos].key >= lo ? recentMatches[recentPos] : null;
        if (r != null && (i >= candidates.length || r.key > candidates[i].key)) {
          merged.push(r);
          recentPos++;
        } else {
          merged.push(candidates[i++]);
        }
      }

      // check candidates against the document store, in order, fetching documents in batches
      let pos = 0;
      while (pos < merged.length && results.length < limit) {
        const want = Math.min(500, Math.ceil((limit - results.length) / Math.max(acceptRate, 0.02)));
        // (held here, so that they stay available however the cache evicts)
        const batch = new Map<string, Promise<Map<number, DocTuple>>>();
        for (let j = pos; j < merged.length && j < pos + want; j++) {
          const c = merged[j];
          if (c.doc != null) continue;
          const p = this.bucketPath(c.seg!, keyOf(c.key));
          if (!batch.has(p)) batch.set(p, this.bucket(c.seg!, keyOf(c.key)));
        }
        await Promise.all(batch.values());
        opts.signal?.throwIfAborted();
        let checked = 0;
        let accepted = 0;
        for (; pos < merged.length && results.length < limit; pos++) {
          const c = merged[pos];
          let doc = c.doc;
          if (doc == null) {
            const p = batch.get(this.bucketPath(c.seg!, keyOf(c.key)));
            if (p == null) break; // not in this batch
            const bucket = await p;
            doc = bucket.get(keyOf(c.key)) ?? null;
            checked++;
            stats.candidatesChecked++;
            if (doc == null || !matches(q, { ts: doc[1], tokens: tokenize(doc[2]), fields: doc[3] }, fieldValues)) {
              stats.candidatesRejected++;
              continue;
            }
            accepted++;
          }
          results.push({ id: doc[0], ts: doc[1], text: doc[2], fields: doc[3], payload: doc[4] });
        }
        if (checked > 0) acceptRate = Math.max(0.02, accepted / checked);
      }

      if (lo === -Infinity) break;
      hi = lo;
      windowChunks = Math.min(windowChunks * 2, MAX_WINDOW_CHUNKS);
      opts.signal?.throwIfAborted();
    }

    // the cursor is a position in id order...
    const cursor = results.length >= limit ? results[results.length - 1].id : null;
    // ... but within a page, sort by timestamp, in case a late arrival or an edited timestamp put a
    // document out of timestamp order (ids follow arrival); across pages, order is by id
    const dir = newest ? -1 : 1;
    results.sort((a, b) => dir * (a.ts - b.ts || a.id - b.id));
    return { results, cursor, stats };
  }
}
