// The search client: evaluates queries against a published index, fetching only the blocks it needs.
//
// Evaluation, for one page of results:
// 1. Look up every query term in every segment's dictionary (one block per term per segment, all in
//    parallel, along with the recent segment and anything else that doesn't depend on them). Rare
//    terms' postings are stored inline, so their lookup is complete.
// 2. Walk the id space in windows, in result order (plan.ts). Each window is bounded by chunks of the
//    "lead" clause (the one with fewest remaining postings): its candidates are exactly known. Chunks
//    of the other clauses are fetched only if they can contain a candidate; those that will very
//    likely be needed are fetched speculatively alongside the lead's chunks, saving a round trip.
//    Indexed pairs in phrases replace their individual words, so a rare
//    phrase of common words ("spec the") doesn't mean checking every document with both words.
// 3. Check surviving candidates against the document store, in order, until the page is full. The
//    store is authoritative: this is where phrases, date ranges and (for safety) every other part of
//    the query are checked. Stale postings of edited or deleted documents are dropped earlier, by the
//    segments' dead lists.
//
// Results are in id order, which is the order documents were first added (by timestamp within one
// upsert): newest first means highest id first. A page's cursor is its last result's id.

import { ByteReader, decoder } from '../bytes.ts';
import {
  bigramTerm, bucketName, decodeDictBlock, decodePostings, decodeTsIndex, facetTerm, FORMAT, INLINE_IDS,
  type DictEntry, type DocTuple, type FacetValues, type Manifest, type RecentSegment,
} from '../format.ts';
import { matches, parseQuery, resolveFacetValue, QueryError, type FacetFilter, type ParsedQuery } from '../query.ts';
import { tokenize } from '../tokenizer.ts';
import { ByteLru } from './lru.ts';
import { Fetcher, NotFoundError, type FetchFn, type FetchLogEntry } from './fetcher.ts';
import {
  chunksWithCandidates, intersect, leadCandidates, mergeRecent, nextWindow, speculativeChunks,
  type Candidate, type Chunk, type ClauseLists, type List, type Seg,
} from './plan.ts';

export { QueryError, NotFoundError };

export interface SearchOptions {
  /** `'newest'` (the default) or `'oldest'` first. */
  order?: 'newest' | 'oldest';
  /** Results per page, from 1; default 25. */
  limit?: number;
  /**
   * For the next page: the previous page's `cursor`, with the same query and order.
   */
  cursor?: number | null;
  /**
   * Stops the search when aborted (e.g. because the user has typed more): the search rejects with
   * the signal's reason, at whatever stage it was. Requests shared with other searches go on.
   */
  signal?: AbortSignal;
}

export interface Result {
  /** The document's id in the index (assigned by the indexer in arrival order). */
  id: number;
  /** Milliseconds since the epoch. */
  ts: number;
  text: string;
  facets: Record<string, string[]>;
  payload: unknown;
}

export interface SearchStats {
  /** Requests made, and bytes received, for this search. */
  requests: number;
  bytes: number;
  ms: number;
  /** Documents checked against the query, and how many of them didn't match. */
  candidatesChecked: number;
  candidatesRejected: number;
  /** How many times the index was found republished, and the manifest reloaded, during the search. */
  manifestReloads: number;
}

export interface SearchPage {
  /**
   * In the order documents were first added (newest first means added last), which is timestamp
   * order if they were added in timestamp order.
   */
  results: Result[];
  /**
   * Pass as `cursor`, with the same query and order, for the next page; null if there are no more
   * results. It's the last result's id. A full page always has a cursor, so the next page may be
   * empty.
   */
  cursor: number | null;
  stats: SearchStats;
}

export interface OpenOptions {
  /** The fetch function to use (default: the global `fetch`). */
  fetch?: FetchFn;
  /** The most requests to have in flight at once, from 1; default 32. */
  maxConcurrent?: number;
  /** Roughly how much memory to use for cached index files, in bytes; default 64 MB. */
  cacheBytes?: number;
  /** How many entries of the request log (`requestLog()`) to keep; default 1000. */
  logLimit?: number;
}

// parsed dictionary blocks and documents take a few times the memory of their bytes
const PARSED_SIZE_FACTOR = 3;

const MAX_WINDOW_CHUNKS = 16;

interface RecentDoc {
  tuple: DocTuple;
  tokens: string[];
}

type RecentCandidate = Extract<Candidate, { seg: null }>;

function check(name: string, v: number | undefined, min: number, integer: boolean, allowInfinity = false): void {
  if (v === undefined) return;
  const ok = typeof v === 'number' && v >= min && ((allowInfinity && v === Infinity) || (Number.isFinite(v) && (!integer || Number.isInteger(v))));
  if (!ok) throw new RangeError(`${name} must be ${integer ? 'an integer' : 'a number'} of at least ${min}, not ${String(v)}`);
}

/** A published index, opened from its base URL. */
export class SearchIndex {
  readonly fetcher: Fetcher;
  manifest!: Manifest;
  /**
   * Whether to fetch posting chunks which will probably be needed before it's known that they are,
   * to save round trips. Only affects cost, never results; for tuning and testing.
   */
  speculate = true;
  private segs: Seg[] = [];
  private recent: Promise<RecentDoc[]> = Promise.resolve([]);
  private segByPath = new Map<string, Seg>();
  // dictionary blocks, posting packs, document buckets and timestamp indexes, by path
  private cache: ByteLru<Promise<unknown>>;

  private constructor(fetcher: Fetcher, cacheBytes: number) {
    this.fetcher = fetcher;
    this.cache = new ByteLru(cacheBytes);
  }

  /** Opens the index at `baseUrl` (the directory holding manifest.json), fetching its manifest. */
  static async open(baseUrl: string, opts: OpenOptions = {}): Promise<SearchIndex> {
    check('maxConcurrent', opts.maxConcurrent, 1, true);
    check('cacheBytes', opts.cacheBytes, 0, false, true);
    check('logLimit', opts.logLimit, 0, true, true);
    const idx = new SearchIndex(new Fetcher(baseUrl, opts.fetch, opts.maxConcurrent, opts.logLimit), opts.cacheBytes ?? 64 * 1024 * 1024);
    await idx.reload();
    return idx;
  }

  /**
   * Fetches the current manifest. Called automatically (with `bust`, which also bypasses caches in
   * between) when a file of the old one has gone. Throws if the index is in a format this client
   * doesn't read, keeping the previous state.
   */
  async reload(bust = false): Promise<void> {
    const m = await this.fetcher.fresh<Manifest>('manifest.json', bust);
    if (m == null || typeof m !== 'object' || m.format !== FORMAT) {
      throw new Error(`the index is in format ${JSON.stringify((m as Manifest | null)?.format)}, but this client reads format ${FORMAT}; update the client`);
    }
    this.manifest = m;
    const segByPath = new Map<string, Seg>();
    this.segs = m.segments.map(info => {
      const old = this.segByPath.get(info.path);
      // segments are immutable, so cached blocks stay valid; only the dead list grows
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

  /** The index's facets (e.g. `author`), which queries can filter on. */
  get facetNames(): string[] {
    return Object.keys(this.manifest.facets);
  }

  /** A facet's values, with their aliases. */
  async facetValues(facet: string): Promise<[string, string[]][]> {
    const f = this.manifest.facets[facet];
    if (f == null) return [];
    return (await this.fetcher.versioned<FacetValues>(f.path, f.version)).values;
  }

  /** Parses a query, throwing a QueryError if it's invalid. */
  parse(query: string): ParsedQuery {
    return parseQuery(query, this.facetNames);
  }

  /**
   * Finds a page of documents matching `query`. Rejects with a QueryError for an invalid query, a
   * RangeError for invalid options, or the signal's reason if aborted. If the index is republished
   * during the search and a file it needs has gone, reloads the manifest and resumes.
   */
  async search(query: string, opts: SearchOptions = {}): Promise<SearchPage> {
    if (opts.order != null && opts.order !== 'newest' && opts.order !== 'oldest') throw new RangeError(`order must be 'newest' or 'oldest', not ${String(opts.order)}`);
    check('limit', opts.limit, 1, true);
    if (opts.cursor != null && !Number.isSafeInteger(opts.cursor)) throw new RangeError(`cursor must be an integer or null, not ${String(opts.cursor)}`);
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

  /** The most recent requests (up to `logLimit`), for measuring. */
  requestLog(): FetchLogEntry[] {
    return this.fetcher.log;
  }

  // ---- files ----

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

  // ---- dictionary ----

  private dictBlock(seg: Seg, i: number): Promise<Map<string, DictEntry>> {
    return this.file(`${seg.info.path}/t${i}.bin`, PARSED_SIZE_FACTOR, buf => new Map(decodeDictBlock(buf).map(e => [e.term, e])));
  }

  private async lookup(seg: Seg, term: string, prefix: boolean): Promise<DictEntry[]> {
    const dict = seg.info.dict;
    // the last block whose separator is <= term (separators are no greater than their block's first
    // term, and greater than every term in earlier blocks)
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
    const end = term + '￿';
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
    const chunks: Chunk[] = [];
    const ids = e.ids.filter(id => !seg.dead.has(id));
    if (ids.length) {
      const keys = newest ? ids : ids.map(keyOf).reverse();
      chunks.push({ seg, hiKey: keys[0], loKey: keys[keys.length - 1], count: keys.length, ref: null, keys });
    }
    for (const c of e.chunks ?? []) {
      chunks.push({
        seg,
        hiKey: newest ? c.maxId : -c.minId,
        loKey: newest ? c.minId : -c.maxId,
        count: c.count,
        ref: c,
        keys: null,
      });
    }
    if (!newest) chunks.reverse();
    return { seg, chunks };
  }

  private async loadChunk(c: Chunk, newest: boolean): Promise<void> {
    const ref = c.ref;
    if (c.keys != null || ref == null) return;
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

  // Each segment chooses its own common words. Where a phrase's bigram is indexed,
  // it implies both individual words, even when the query also asks for them separately.
  private async wordLists(segs: Seg[], q: ParsedQuery, keyOf: (id: number) => number, newest: boolean): Promise<ClauseLists[]> {
    const words = q.clauses.filter(c => !c.prefix).map(c => c.token);
    if (!words.length) return [];
    const pairs = new Map<string, [string, string]>();
    for (const { tokens, prefixLast } of q.phrases) {
      const end = tokens.length - (prefixLast ? 1 : 0);
      for (let i = 1; i < end; i++) {
        const a = tokens[i - 1], b = tokens[i];
        pairs.set(bigramTerm(a, b), [a, b]);
      }
    }
    const terms = [...words, ...pairs.keys()];
    const perSegment = await Promise.all(segs.map(async seg => {
      const entries = new Map<string, DictEntry>();
      await Promise.all(terms.map(async term => {
        const [entry] = await this.lookup(seg, term, false);
        if (entry) entries.set(term, entry);
      }));
      if (words.some(w => !entries.has(w))) return [];
      const required = new Set(words);
      for (const [pair, [a, b]] of pairs) {
        if (!entries.get(a)!.common || !entries.get(b)!.common) continue;
        if (!entries.has(pair)) return []; // both common, but never adjacent
        required.delete(a);
        required.delete(b);
        required.add(pair);
      }
      return [...required].map(t => entries.get(t)!)
        .sort((a, b) => a.df - b.df)
        .map(e => this.makeList(seg, e, keyOf, newest));
    }));

    // Each live id belongs to just one segment. Intersecting the first list of each
    // segment with the second, etc., therefore works even when they represent different
    // terms. Repeat the shortest list for segments needing fewer conditions.
    const matching = perSegment.filter(lists => lists.length);
    // Keep one empty clause if no segment matched, so a prefix or facet can't match alone.
    const count = matching.reduce((n, lists) => Math.max(n, lists.length), 1);
    return Array.from({ length: count }, (_, i) => ({ lists: matching.map(lists => lists[i] ?? lists[0]) }));
  }

  private async clauseLists(
    segs: Seg[],
    q: ParsedQuery, keyOf: (id: number) => number, newest: boolean,
    facetValues: Map<FacetFilter, Set<string>>, resolving: Promise<unknown>, signal: AbortSignal | undefined,
  ): Promise<ClauseLists[]> {
    const listsFor = async (terms: string[], prefix: boolean): Promise<ClauseLists> => {
      const lists: List[] = [];
      await Promise.all(segs.map(async seg => {
        for (const entries of await Promise.all(terms.map(t => this.lookup(seg, t, prefix)))) {
          for (const e of entries) lists.push(this.makeList(seg, e, keyOf, newest));
        }
      }));
      return { lists };
    };
    const [words, ...other] = await Promise.all([
      this.wordLists(segs, q, keyOf, newest),
      ...q.clauses.filter(c => c.prefix).map(c => listsFor([c.token], true)),
      ...q.facets.map(async f => {
        await resolving;
        signal?.throwIfAborted();
        return listsFor([...facetValues.get(f)!].map(v => facetTerm(f.facet, v)), false);
      }),
    ]);
    return [...words, ...other];
  }

  // The range of ids each segment may have within the date filters, from its timestamp index (null
  // for a segment with none); null if the query has no date filter.
  private async dateBounds(segs: Seg[], q: ParsedQuery): Promise<Map<Seg, [number, number] | null> | null> {
    if (q.after == null && q.before == null) return null;
    const after = q.after ?? -Infinity;
    const before = q.before ?? Infinity;
    const bits = this.manifest.tsGroupBits;
    const bounds = new Map<Seg, [number, number] | null>();
    await Promise.all(segs.map(async seg => {
      const index = await this.file(`${seg.info.path}/ts.bin`, PARSED_SIZE_FACTOR, decodeTsIndex);
      let min = Infinity;
      let max = -Infinity;
      for (const [b, minTs, maxTs] of index) {
        if (maxTs >= after && minTs < before) {
          min = Math.min(min, b * 2 ** bits);
          max = Math.max(max, (b + 1) * 2 ** bits - 1);
        }
      }
      bounds.set(seg, min <= max ? [min, max] : null);
    }));
    return bounds;
  }

  // Checks candidates, in order, against the document store, appending matches to `results` until
  // it has `limit`. Fetches documents a batch at a time, the batch sized by the acceptance rate so
  // far; returns the new acceptance rate.
  private async verify(
    q: ParsedQuery, facetValues: Map<FacetFilter, Set<string>>, candidates: Candidate[], keyOf: (key: number) => number,
    results: Result[], limit: number, acceptRate: number, stats: SearchStats, signal: AbortSignal | undefined,
  ): Promise<number> {
    let pos = 0;
    while (pos < candidates.length && results.length < limit) {
      const want = Math.min(500, Math.ceil((limit - results.length) / Math.max(acceptRate, 0.02)));
      // The batch's buckets are held here rather than looked up in the cache later, so that they
      // stay available however the cache evicts.
      const batch = new Map<string, Promise<Map<number, DocTuple>>>();
      for (let j = pos; j < candidates.length && j < pos + want; j++) {
        const c = candidates[j];
        if (c.seg == null) continue;
        const p = this.bucketPath(c.seg, keyOf(c.key));
        if (!batch.has(p)) batch.set(p, this.bucket(c.seg, keyOf(c.key)));
      }
      await Promise.all(batch.values());
      signal?.throwIfAborted();
      let checked = 0;
      let accepted = 0;
      for (; pos < candidates.length && results.length < limit; pos++) {
        const c = candidates[pos];
        let doc: DocTuple | null;
        if (c.seg == null) {
          doc = c.doc;
        } else {
          const p = batch.get(this.bucketPath(c.seg, keyOf(c.key)));
          if (p == null) break; // not in this batch
          doc = (await p).get(keyOf(c.key)) ?? null;
          checked++;
          stats.candidatesChecked++;
          if (doc == null || !matches(q, { ts: doc[1], tokens: tokenize(doc[2]), facets: doc[3] }, facetValues)) {
            stats.candidatesRejected++;
            continue;
          }
          accepted++;
        }
        results.push({ id: doc[0], ts: doc[1], text: doc[2], facets: doc[3], payload: doc[4] });
      }
      if (checked > 0) acceptRate = Math.max(0.02, accepted / checked);
    }
    return acceptRate;
  }

  private async evaluate(q: ParsedQuery, opts: SearchOptions): Promise<SearchPage> {
    const newest = (opts.order ?? 'newest') === 'newest';
    const limit = opts.limit ?? 25;
    const signal = opts.signal;
    const keyOf = (id: number) => (newest ? id : -id);
    const stats: SearchStats = { requests: 0, bytes: 0, ms: 0, candidatesChecked: 0, candidatesRejected: 0, manifestReloads: 0 };

    // Exclude whole segments before fetching either dictionaries or timestamp indexes.
    const segs = q.after == null && q.before == null ? this.segs : this.segs.filter(({ info }) =>
      info.maxTs >= (q.after ?? -Infinity) && info.minTs < (q.before ?? Infinity));

    // everything which doesn't depend on postings, in parallel
    const facetValues = new Map<FacetFilter, Set<string>>();
    const resolving = Promise.all(q.facets.map(async f => {
      facetValues.set(f, new Set(resolveFacetValue(await this.facetValues(f.facet), f.value)));
    }));
    const [clauses, recentDocs, segBounds] = await Promise.all([
      this.clauseLists(segs, q, keyOf, newest, facetValues, resolving, signal), this.recent, this.dateBounds(segs, q), resolving,
    ]);
    signal?.throwIfAborted();

    const recentMatches: RecentCandidate[] = [];
    for (const d of recentDocs) {
      if (matches(q, { ts: d.tuple[1], tokens: d.tokens, facets: d.tuple[3] }, facetValues)) {
        recentMatches.push({ key: keyOf(d.tuple[0]), seg: null, doc: d.tuple });
      }
    }
    recentMatches.sort((a, b) => b.key - a.key);

    // the key range allowed by the date filters
    let loBound = -Infinity;
    let hiBound = Infinity;
    if (segBounds != null) {
      let min = Infinity;
      let max = -Infinity;
      for (const b of segBounds.values()) {
        if (b != null) {
          min = Math.min(min, b[0]);
          max = Math.max(max, b[1]);
        }
      }
      for (const c of recentMatches) {
        min = Math.min(min, c.doc[0]);
        max = Math.max(max, c.doc[0]);
      }
      if (min > max) return { results: [], cursor: null, stats };
      [loBound, hiBound] = newest ? [min, max] : [-max, -min];
    }
    const inSegBounds = (seg: Seg, key: number) => {
      if (segBounds == null) return true;
      const b = segBounds.get(seg);
      const id = keyOf(key);
      return b != null && id >= b[0] && id <= b[1];
    };

    // walk windows [lo, hi) downwards from the cursor
    let hi = Math.min(opts.cursor == null ? Infinity : keyOf(opts.cursor), hiBound + 1);
    const results: Result[] = [];
    let recentPos = 0;
    while (recentPos < recentMatches.length && recentMatches[recentPos].key >= hi) recentPos++;
    // segments can only contribute if every clause has postings in some segment
    const segPossible = clauses.every(c => c.lists.some(l => l.chunks.length > 0));
    // One list per segment (or a union for prefixes and facets) can fill a page
    // from its inline ids. If edits or verification leave gaps, keep walking.
    const tryInline = newest && opts.cursor == null && limit <= INLINE_IDS && clauses.length === 1 && segBounds == null;
    let windowChunks = 1;
    let acceptRate = 1;

    while (results.length < limit && hi > loBound) {
      // no window: no indexed document matches below hi, so only the recent segment is left
      const w = segPossible ? nextWindow(clauses, hi, loBound, windowChunks, tryInline) : null;
      const lo = w?.lo ?? -Infinity;
      let candidates: Candidate[] = [];
      if (w != null) {
        await Promise.all([...w.selected, ...(this.speculate ? speculativeChunks(w, hi) : [])].map(c => this.loadChunk(c, newest)));
        signal?.throwIfAborted();
        candidates = leadCandidates(w, hi, inSegBounds);
        await Promise.all(chunksWithCandidates(w.others, candidates).map(c => this.loadChunk(c, newest)));
        signal?.throwIfAborted();
        candidates = intersect(candidates, w.others, lo, hi);
      }
      let merged: Candidate[];
      [merged, recentPos] = mergeRecent(candidates, recentMatches, recentPos, lo);
      acceptRate = await this.verify(q, facetValues, merged, keyOf, results, limit, acceptRate, stats, signal);

      if (lo === -Infinity) break;
      hi = lo;
      windowChunks = Math.min(windowChunks * 2, MAX_WINDOW_CHUNKS);
      signal?.throwIfAborted();
    }

    const cursor = results.length >= limit ? results[results.length - 1].id : null;
    return { results, cursor, stats };
  }
}
