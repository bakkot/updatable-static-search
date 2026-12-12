// The indexer: keeps the collection's state in a local SQLite database, and publishes it as static files.
//
// Documents get numeric ids in arrival order, never reused: within a batch they are sorted by
// timestamp, and each new document gets the next id. So a document added later with an older
// timestamp than existing ones still gets the next id; pages of results are in id order, which is
// nearly but not exactly timestamp order (the client sorts each page by timestamp).
//
// Publishing is LSM-style:
// - New documents, and new versions of edited ones, go in the "recent" segment: one unindexed JSON
//   file, rewritten on every publish (cheap to push, since git delta-compresses it against the
//   previous version), which the client indexes in memory.
// - When the recent segment grows past a threshold, it is flushed to an immutable indexed segment.
// - When `mergeFactor` indexed segments of similar size accumulate, they are merged into one.
// - An edit or deletion of a document in an indexed segment adds its id to that segment's `dead`
//   list in the manifest. The obsolete version is dropped when the segment is next rewritten: by a
//   merge, when more than `maxDeadFraction` of it is obsolete, or on `publish({ purge: true })`.

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DatabaseSync, type StatementSync } from 'node:sqlite';

import { writeSegment, sha } from './segment.ts';
import { DEFAULT_OPTIONS, definedOptions, validateIndexerOptions, type IndexerOptions } from './options.ts';
import { FACET_NAME_RE, RESERVED_FACET_NAMES } from '../query.ts';
import { FORMAT, type DocTuple, type Manifest, type SegmentInfo, type Versioned } from '../format.ts';

export { DEFAULT_OPTIONS, OPTION_NAMES, parseOptionAssignments, validateIndexerOptions, type IndexerOptions } from './options.ts';

export type FacetInput = string | { value: string; aliases?: string[] };

export interface InputDoc {
  /**
   * The document's identity in the source, used to edit or delete it later. Upserting a document
   * with an existing key replaces that document (or does nothing if it's unchanged). A document
   * without a key is always added as a new one, so a source which may replay documents (e.g.
   * re-reading a day's log) needs stable keys, synthetic if need be.
   */
  key?: string;
  /** Milliseconds since the epoch. */
  ts: number;
  text: string;
  /**
   * Facets, for filtering: each value is indexed as a term (e.g. `author:<value>`), and its aliases are
   * published so the client can resolve partial or alternate names to values. Facet names are
   * lowercase letters, digits and `_`, starting with a letter; `after`, `before` and `during` are
   * reserved.
   */
  facets?: Record<string, FacetInput | FacetInput[]>;
  /** Anything JSON-serializable, returned with results. */
  payload?: unknown;
}

export interface PublishOptions {
  /**
   * Rewrite every segment holding obsolete versions of documents, so that no published file has the
   * text of a deleted document or the old text of an edited one. (Git history and caches keep old
   * copies regardless.)
   */
  purge?: boolean;
}

export interface PublishResult {
  manifest: Manifest;
  /** Whether the recent segment was flushed to an indexed segment. */
  flushed: boolean;
  /** How many merges happened. */
  merged: number;
  /** How many segments were rewritten alone to drop obsolete documents. */
  rewritten: number;
  /** Published files and directories removed because the manifest no longer references them. */
  removedFiles: string[];
}

interface SegRow {
  path: string;
  docs: number;
  min_id: number;
  max_id: number;
  dict: string;
}

interface KeyRow {
  id: number;
  hash: string | null;
  doc: string | null;
  aliases: string | null;
}

function prepareStatements(db: DatabaseSync) {
  const s = (sql: string): StatementSync => db.prepare(sql);
  return {
    byKey: s('select id, hash, doc, aliases from docs where key = ?'),
    insert: s('insert into docs (id, key, ts, hash, doc, seg, aliases) values (?, ?, ?, ?, ?, null, ?)'),
    update: s('update docs set ts = ?, hash = ?, doc = ?, seg = null, aliases = ? where id = ?'),
    remove: s('update docs set hash = null, doc = null, seg = null, aliases = null where id = ?'),
    aliasInc: s('insert into aliases (facet, value, alias, n) values (?, ?, ?, 1) on conflict do update set n = n + 1 returning n'),
    aliasDec: s('update aliases set n = n - 1 where facet = ? and value = ? and alias = ? returning n'),
    aliasDel: s('delete from aliases where facet = ? and value = ? and alias = ?'),
    liveCount: s('select count(*) as n from docs where seg = ?'),
    dead: s('select m.id from members m join docs d on d.id = m.id where m.seg = ? and (d.seg is null or d.seg != m.seg or d.doc is null) order by m.id'),
  };
}

/**
 * Builds and incrementally updates a published index.
 *
 * The state database and the output directory belong together: keep both between runs. The output
 * directory must be the index's own (publishing removes unreferenced entries in its `seg/` and
 * `facets/`), and the state database must not be inside it. Losing the output directory means
 * restoring it (or deleting the state database too); losing the state database means rebuilding
 * from every source document.
 *
 * An Indexer is disposable: `using indexer = new Indexer(...)` closes it at the end of the block.
 * (Or call `close()`.)
 */
export class Indexer {
  readonly db: DatabaseSync;
  readonly out: string;
  readonly opts: IndexerOptions;
  private stmts: ReturnType<typeof prepareStatements>;

  /**
   * Opens (or creates) the state database at `statePath`, publishing to `outDir`. Options are saved
   * in the database; ones given here override saved ones (an option given as undefined doesn't),
   * except `bucketBits` and `tsGroupBits`, which can't change. Throws a RangeError, saving nothing, if an option is unknown or out of range.
   */
  constructor(statePath: string, outDir: string, given: Partial<IndexerOptions> = {}) {
    validateIndexerOptions(given);
    // (an option given as undefined must not override the saved value)
    const options = definedOptions(given);
    this.out = outDir;
    fs.mkdirSync(path.dirname(path.resolve(statePath)), { recursive: true });
    this.db = new DatabaseSync(statePath);
    try {
      this.db.exec(`
        pragma journal_mode = wal;
        pragma synchronous = normal;
        create table if not exists meta (k text primary key, v text) without rowid;
        -- seg: the segment holding the live version, or null for the recent segment
        -- doc: JSON [text, facets, payload], or null if deleted
        -- aliases: JSON [facet, value, alias][] of the live version (a value is its own alias), or null
        create table if not exists docs (
          id integer primary key, key text unique, ts integer not null, hash text, doc text, seg text, aliases text
        );
        create index if not exists docs_seg on docs(seg);
        create table if not exists segs (
          path text primary key, docs integer, min_id integer, max_id integer, dict text
        );
        -- every id with a version in each segment, live or not
        create table if not exists members (seg text, id integer, primary key (seg, id)) without rowid;
        -- n: how many live documents give the alias
        create table if not exists aliases (facet text, value text, alias text, n integer not null, primary key (facet, value, alias)) without rowid;
      `);
      const docCols = (this.db.prepare('pragma table_info(docs)').all() as { name: string }[]).map(c => c.name);
      const aliasCols = (this.db.prepare('pragma table_info(aliases)').all() as { name: string }[]).map(c => c.name);
      if (!docCols.includes('aliases') || !aliasCols.includes('facet')) {
        throw new Error(`${statePath} was made by an older version of this library; rebuild it from the source documents`);
      }
      const stored = this.getMeta('options');
      let opts: IndexerOptions;
      if (stored != null) {
        const s = JSON.parse(stored) as IndexerOptions;
        for (const k of ['bucketBits', 'tsGroupBits'] as const) {
          if (options[k] != null && s[k] != null && options[k] !== s[k]) throw new Error(`${k} cannot be changed for an existing index`);
        }
        opts = { ...DEFAULT_OPTIONS, ...s, ...options };
      } else {
        opts = { ...DEFAULT_OPTIONS, ...options };
      }
      validateIndexerOptions(opts, true);
      this.opts = opts;
      this.setMeta('options', JSON.stringify(this.opts));
      this.stmts = prepareStatements(this.db);
    } catch (e) {
      this.db.close();
      throw e;
    }
  }

  /** Closes the state database. Closing again does nothing. */
  close(): void {
    if (this.db.isOpen) this.db.close();
  }

  /** The same as `close()`, for `using`. */
  declare [Symbol.dispose]: () => void;

  static {
    this.prototype[Symbol.dispose] = this.prototype.close;
  }

  private getMeta(k: string): string | null {
    const row = this.db.prepare('select v from meta where k = ?').get(k) as { v: string } | undefined;
    return row?.v ?? null;
  }

  private setMeta(k: string, v: string): void {
    this.db.prepare('insert or replace into meta (k, v) values (?, ?)').run(k, v);
  }

  private transaction<T>(fn: () => T): T {
    this.db.exec('begin');
    try {
      const r = fn();
      this.db.exec('commit');
      return r;
    } catch (e) {
      this.db.exec('rollback');
      throw e;
    }
  }

  private byKey(key: string): KeyRow | undefined {
    return this.stmts.byKey.get(key) as KeyRow | undefined;
  }

  // Adds (+1) or removes (-1) a document's aliases; returns whether the set of aliases changed.
  private countAliases(json: string | null, delta: 1 | -1): boolean {
    if (json == null) return false;
    let changed = false;
    for (const [f, v, a] of JSON.parse(json) as [string, string, string][]) {
      if (delta > 0) {
        if (Number((this.stmts.aliasInc.get(f, v, a) as { n: number }).n) === 1) changed = true;
      } else {
        const row = this.stmts.aliasDec.get(f, v, a) as { n: number } | undefined;
        if (row != null && Number(row.n) <= 0) {
          this.stmts.aliasDel.run(f, v, a);
          changed = true;
        }
      }
    }
    return changed;
  }

  /**
   * Adds or replaces documents. A document whose key exists replaces that document, keeping its id;
   * if it is unchanged, nothing happens. Documents without keys are always added. Changes take
   * effect in the published index at the next `publish()`.
   */
  upsert(docs: InputDoc[]): { added: number; updated: number; unchanged: number } {
    const counts = { added: 0, updated: 0, unchanged: 0 };
    // stable sort, so ties keep arrival order
    const sorted = docs.map((d, i) => [d, i] as const).sort((a, b) => a[0].ts - b[0].ts || a[1] - b[1]).map(p => p[0]);
    this.transaction(() => {
      let nextId = Number(this.getMeta('nextId') ?? 0);
      let aliasesChanged = false;
      for (const d of sorted) {
        const facets: Record<string, string[]> = {};
        const aliasSet = new Set<string>();
        for (const [name, input] of Object.entries(d.facets ?? {})) {
          if (!FACET_NAME_RE.test(name) || RESERVED_FACET_NAMES.includes(name)) throw new Error(`bad facet name "${name}"`);
          const list = Array.isArray(input) ? input : [input];
          facets[name] = list.map(v => (typeof v === 'string' ? v : v.value));
          for (const v of list) {
            const value = typeof v === 'string' ? v : v.value;
            aliasSet.add(JSON.stringify([name, value, value]));
            if (typeof v !== 'string') for (const a of v.aliases ?? []) aliasSet.add(JSON.stringify([name, value, a]));
          }
        }
        const json = JSON.stringify([d.text, facets, d.payload ?? null]);
        const aliases = `[${[...aliasSet].sort().join(',')}]`;
        const hash = sha(d.ts + '\0' + json + '\0' + aliases).slice(0, 16);
        const existing = d.key == null ? undefined : this.byKey(d.key);
        if (existing == null) {
          this.stmts.insert.run(nextId++, d.key ?? null, d.ts, hash, json, aliases);
          if (this.countAliases(aliases, 1)) aliasesChanged = true;
          counts.added++;
        } else if (existing.hash === hash) {
          counts.unchanged++;
        } else {
          // count the new aliases first, so that ones in both versions don't come and go
          if (this.countAliases(aliases, 1)) aliasesChanged = true;
          if (this.countAliases(existing.aliases, -1)) aliasesChanged = true;
          this.stmts.update.run(d.ts, hash, json, aliases, existing.id);
          counts.updated++;
        }
      }
      this.setMeta('nextId', String(nextId));
      if (aliasesChanged) this.setMeta('facetsDirty', '1');
    });
    return counts;
  }

  /** Deletes documents by key, at the next `publish()`. Returns how many existed. */
  delete(keys: string[]): number {
    let n = 0;
    this.transaction(() => {
      let aliasesChanged = false;
      for (const k of keys) {
        const row = this.byKey(k);
        if (row != null && row.doc != null) {
          if (this.countAliases(row.aliases, -1)) aliasesChanged = true;
          this.stmts.remove.run(row.id);
          n++;
        }
      }
      if (aliasesChanged) this.setMeta('facetsDirty', '1');
    });
    return n;
  }

  private loadDocs(where: string, ...params: (string | number)[]): DocTuple[] {
    const out: DocTuple[] = [];
    for (const row of this.db.prepare(`select id, ts, doc from docs where doc is not null and (${where}) order by id`).iterate(...params)) {
      const [text, facets, payload] = JSON.parse(row.doc as string);
      out.push([Number(row.id), Number(row.ts), text, facets, payload]);
    }
    return out;
  }

  // Makes a segment of these documents, and records them as its members and as living there.
  private addSegment(docs: DocTuple[]): string {
    const info = writeSegment(this.out, docs, this.opts);
    // (if a live segment has identical content, these documents' versions are already its members)
    this.db.prepare('insert or ignore into segs (path, docs, min_id, max_id, dict) values (?, ?, ?, ?, ?)')
      .run(info.path, info.docs, info.minId, info.maxId, JSON.stringify(info.dict));
    const member = this.db.prepare('insert or ignore into members (seg, id) values (?, ?)');
    const live = this.db.prepare('update docs set seg = ? where id = ?');
    for (const d of docs) {
      member.run(info.path, d[0]);
      live.run(info.path, d[0]);
    }
    return info.path;
  }

  private dropSegment(p: string): void {
    this.db.prepare('delete from segs where path = ?').run(p);
    this.db.prepare('delete from members where seg = ?').run(p);
  }

  private liveCount(p: string): number {
    return Number((this.stmts.liveCount.get(p) as { n: number }).n);
  }

  /**
   * Writes the current state as a new version of the published index: flushes and merges segments
   * as needed, writes the recent segment, facet files and manifest (the manifest last, so a client
   * never sees it before what it references), and removes files the manifest no longer references.
   * Throws, changing nothing, if a segment recorded in the state database is missing from the output
   * directory.
   */
  publish(opts: PublishOptions = {}): PublishResult {
    this.checkSegmentsExist();
    const { flushed, merged, rewritten } = this.transaction(() => this.compact(opts));
    const recent = this.writeRecent();
    const facets = this.writeFacets();
    const segments = this.segmentInfos();
    const manifest: Manifest = {
      format: FORMAT,
      published: Date.now(),
      bucketBits: this.opts.bucketBits,
      tsGroupBits: this.opts.tsGroupBits,
      recent,
      facets,
      segments,
    };
    writeFileAtomic(path.join(this.out, 'manifest.json'), stringifyManifest(manifest));
    const removedFiles = this.removeUnreferenced(manifest);
    return { manifest, flushed, merged, rewritten, removedFiles };
  }

  private checkSegmentsExist(): void {
    for (const { path: p } of this.db.prepare('select path from segs').all() as { path: string }[]) {
      if (!fs.existsSync(path.join(this.out, p, 'ts.bin'))) {
        throw new Error(
          `segment ${p}, recorded in the state database, is missing from ${this.out}. The state database and ` +
          'the output directory must be kept together: restore the output directory, or delete the state ' +
          'database and rebuild from every source document.',
        );
      }
    }
  }

  // Flushes the recent segment if it's too big, then merges segments of similar size and rewrites
  // mostly-obsolete ones until neither applies.
  private compact(opts: PublishOptions): { flushed: boolean; merged: number; rewritten: number } {
    let flushed = false;
    let merged = 0;
    let rewritten = 0;
    const recent = this.db.prepare('select count(*) as n, coalesce(sum(length(doc)), 0) as bytes from docs where seg is null and doc is not null').get() as { n: number; bytes: number };
    if (recent.n > 0 && (recent.n >= this.opts.recentMaxDocs || recent.bytes >= this.opts.recentMaxBytes)) {
      this.addSegment(this.loadDocs('seg is null'));
      flushed = true;
    }

    // Tier t holds segments with about recentMaxDocs * mergeFactor^t live documents. Each step drops
    // a segment (an empty one, or mergeFactor >= 2 merged into one) or rewrites one so that it has no
    // obsolete documents, so the loop ends.
    for (;;) {
      const segs = this.db.prepare('select path, docs from segs order by min_id').all() as { path: string; docs: number }[];
      const tiers = new Map<number, string[]>();
      let empty: string | null = null;
      let stale: string | null = null;
      for (const { path: p, docs } of segs) {
        const n = this.liveCount(p);
        if (n === 0) {
          empty = p;
          break;
        }
        if (stale == null && n < docs && (opts.purge || (docs - n) / docs > this.opts.maxDeadFraction)) stale = p;
        const tier = Math.max(0, Math.floor(Math.log(n / this.opts.recentMaxDocs) / Math.log(this.opts.mergeFactor) + 1e-9));
        if (!tiers.has(tier)) tiers.set(tier, []);
        tiers.get(tier)!.push(p);
      }
      if (empty != null) {
        this.dropSegment(empty);
        continue;
      }
      if (stale != null) {
        const docs = this.loadDocs('seg = ?', stale);
        this.dropSegment(stale);
        this.addSegment(docs);
        rewritten++;
        continue;
      }
      const full = [...tiers.entries()].sort((a, b) => a[0] - b[0]).find(([, list]) => list.length >= this.opts.mergeFactor);
      if (full == null) break;
      const group = full[1].slice(0, this.opts.mergeFactor);
      const docs = this.loadDocs(`seg in (${group.map(() => '?').join(',')})`, ...group);
      for (const p of group) this.dropSegment(p);
      this.addSegment(docs);
      merged++;
    }
    return { flushed, merged, rewritten };
  }

  // The recent segment, one document per line so that git can delta-compress successive versions.
  private writeRecent(): Versioned | null {
    const recentDocs = this.loadDocs('seg is null');
    if (recentDocs.length === 0) return null;
    const lines = recentDocs.map(d => JSON.stringify(d)).join(',\n');
    const version = sha(lines).slice(0, 16);
    const recent = { path: 'recent.json', version };
    writeFileAtomic(path.join(this.out, recent.path), `{"version":"${version}","docs":[\n${lines}\n]}\n`);
    return recent;
  }

  // Facet values and aliases, rewritten when they've changed.
  private writeFacets(): Record<string, Versioned> {
    const facets: Record<string, Versioned> = JSON.parse(this.getMeta('facets') ?? '{}');
    if (this.getMeta('facetsDirty') == null && Object.values(facets).every(f => fs.existsSync(path.join(this.out, f.path)))) return facets;
    // a facet stays published (perhaps with no values) once it has been, so that queries for it
    // keep meaning a facet filter
    const byFacet = new Map<string, Map<string, string[]>>(Object.keys(facets).map(f => [f, new Map()]));
    for (const row of this.db.prepare('select facet, value, alias from aliases order by facet, value, alias').iterate()) {
      const f = row.facet as string;
      if (!byFacet.has(f)) byFacet.set(f, new Map());
      const m = byFacet.get(f)!;
      if (!m.has(row.value as string)) m.set(row.value as string, []);
      if (row.alias !== row.value) m.get(row.value as string)!.push(row.alias as string);
    }
    const out: Record<string, Versioned> = {};
    for (const [f, m] of byFacet) {
      const lines = [...m.entries()].map(v => JSON.stringify(v)).join(',\n');
      const version = sha(lines).slice(0, 16);
      out[f] = { path: `facets/${f}.json`, version };
      writeFileAtomic(path.join(this.out, out[f].path), `{"version":"${version}","values":[${lines === '' ? '' : `\n${lines}\n`}]}\n`);
    }
    this.setMeta('facets', JSON.stringify(out));
    this.db.prepare(`delete from meta where k = 'facetsDirty'`).run();
    return out;
  }

  private segmentInfos(): SegmentInfo[] {
    const segments: SegmentInfo[] = [];
    for (const row of this.db.prepare('select path, docs, min_id, max_id, dict from segs order by min_id').all() as unknown as SegRow[]) {
      const dead = (this.stmts.dead.all(row.path) as { id: number }[]).map(r => Number(r.id));
      segments.push({ path: row.path, docs: Number(row.docs), minId: Number(row.min_id), maxId: Number(row.max_id), dict: JSON.parse(row.dict), dead });
    }
    return segments;
  }

  // Removes published files which the manifest no longer references; returns their paths.
  private removeUnreferenced(manifest: Manifest): string[] {
    const keep = new Set<string>([...manifest.segments.map(s => s.path), ...Object.values(manifest.facets).map(f => f.path)]);
    const removed: string[] = [];
    if (manifest.recent == null && fs.existsSync(path.join(this.out, 'recent.json'))) {
      fs.rmSync(path.join(this.out, 'recent.json'));
      removed.push('recent.json');
    }
    for (const top of ['seg', 'facets']) {
      const d = path.join(this.out, top);
      if (!fs.existsSync(d)) continue;
      for (const name of fs.readdirSync(d)) {
        const rel = `${top}/${name}`;
        if (!keep.has(rel)) {
          fs.rmSync(path.join(d, name), { recursive: true, force: true });
          removed.push(rel);
        }
      }
    }
    return removed;
  }
}

function writeFileAtomic(file: string, body: string | Uint8Array): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${crypto.randomBytes(4).toString('hex')}`;
  fs.writeFileSync(tmp, body);
  fs.renameSync(tmp, file);
}

// one segment per line, so that successive versions diff well
function stringifyManifest(m: Manifest): string {
  const { segments, ...rest } = m;
  const head = JSON.stringify(rest).slice(0, -1);
  return `${head},"segments":[\n${segments.map(s => JSON.stringify(s)).join(',\n')}\n]}\n`;
}
