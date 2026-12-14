// The indexer: keeps the collection's state in a local SQLite database, and publishes it as static files.
//
// Documents get numeric ids in arrival order, never reused: within a batch they are sorted by
// timestamp, and each new document gets the next id. So a document added later with an older
// timestamp than existing ones still gets the next id; results are in id order, which is nearly but
// not exactly timestamp order.
//
// Publishing is LSM-style:
// - New documents, and new versions of edited ones, go in the "recent" segment: one unindexed JSON
//   file, rewritten on every publish (cheap to push, since git delta-compresses it against the
//   previous version), which the client indexes in memory.
// - When the recent segment grows past a threshold, it is flushed to an immutable indexed segment.
// - Keep one active segment below activeMaxDocs. Larger segments merge in groups of mergeFactor
//   within each size tier.
// - An edit or deletion of a document in an indexed segment adds its id to that segment's `dead`
//   list in the manifest. The obsolete version is dropped when the segment is next rewritten: by a
//   merge, when more than `maxDeadFraction` of it is obsolete, or on `publish({ purge: true })`.

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DatabaseSync, type StatementSync } from 'node:sqlite';

import { writeSegment, segmentOptions, sha, type SegmentOptions } from './segment.ts';
import { DEFAULT_OPTIONS, definedOptions, validateIndexerOptions, type IndexerOptions } from './options.ts';
import { FACET_NAME_RE, RESERVED_FACET_NAMES } from '../query.ts';
import { FORMAT, type DocTuple, type Manifest, type SegmentInfo, type Versioned } from '../format.ts';

export { DEFAULT_OPTIONS, OPTION_NAMES, validateIndexerOptions, type IndexerOptions } from './options.ts';

export interface InputDoc {
  /**
   * The document's identity, unique within the index, used to edit or delete it later. Upserting a
   * document with an existing key replaces that document (or does nothing if it's unchanged). If
   * omitted, a random key is made up (and returned by `upsert`), so the document is always added as
   * a new one: a source which may add the same document again (e.g. re-reading a day's log) should
   * give keys of its own.
   */
  key?: string;
  /** Milliseconds since the epoch. */
  ts: number;
  text: string;
  /**
   * Facets, for filtering: each value is indexed as a term (e.g. `author:<value>`). Facet names are
   * lowercase letters, digits and `_`, starting with a letter; `after`, `before` and `during` are
   * reserved. Other names for a value are set with `setAliases`.
   */
  facets?: Record<string, string | string[]>;
  /** Anything JSON-serializable, returned with results. */
  payload?: unknown;
}

export interface UpsertResult {
  /** The key of each document, in the order given (made up for those without one). */
  keys: string[];
  /** How many documents were new, how many replaced a different version, and how many were unchanged. */
  added: number;
  updated: number;
  unchanged: number;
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
  min_ts: number;
  max_ts: number;
  dict: string;
  opts: string;
}

interface KeyRow {
  id: number;
  ts: number;
  hash: string | null;
  doc: string | null;
  seg: string | null;
}

// a version of a document, with its hash
interface Version {
  doc: DocTuple;
  hash: string;
}

// a document as stored in the state database: JSON [text, facets, payload]
type DocJson = [text: string, facets: Record<string, string[]>, payload: unknown];

function checkFacetName(name: string): void {
  if (!FACET_NAME_RE.test(name) || RESERVED_FACET_NAMES.includes(name)) throw new Error(`bad facet name "${name}"`);
}

function prepareStatements(db: DatabaseSync) {
  const s = (sql: string): StatementSync => db.prepare(sql);
  return {
    byKey: s('select id, ts, hash, doc, seg from docs where key = ?'),
    saveVersion: s('insert or ignore into versions (id, hash, ts, doc) values (?, ?, ?, ?)'),
    insert: s('insert into docs (id, key, ts, hash, doc, seg) values (?, ?, ?, ?, ?, null)'),
    update: s('update docs set ts = ?, hash = ?, doc = ?, seg = null where id = ?'),
    remove: s('update docs set hash = null, doc = null, seg = null where id = ?'),
    valueInc: s('insert into facet_values (facet, value, n) values (?, ?, 1) on conflict do update set n = n + 1 returning n'),
    valueDec: s('update facet_values set n = n - 1 where facet = ? and value = ? returning n'),
    valueDel: s('delete from facet_values where facet = ? and value = ?'),
    aliasesOf: s('select alias from aliases where facet = ? and value = ? order by alias'),
    aliasesDel: s('delete from aliases where facet = ? and value = ?'),
    aliasAdd: s('insert into aliases (facet, value, alias) values (?, ?, ?)'),
    addDead: s('insert or ignore into dead (seg, id) values (?, ?)'),
    deadCount: s('select count(*) as n from dead where seg = ?'),
    deadIds: s('select id from dead where seg = ? order by id'),
    writtenHash: s('select hash from written where path = ?'),
    setWritten: s('insert or replace into written (path, hash) values (?, ?)'),
  };
}

/**
 * Builds and incrementally updates a published index.
 *
 * The output directory is a function of the state database (and this library's version): `publish`
 * writes whatever is missing or different, so a deleted output directory is recreated exactly. The
 * output directory must be the index's own (publishing removes unreferenced entries in its `seg/`
 * and `facets/`), and the state database must not be inside it. Losing the state database means
 * rebuilding from every source document.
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
        -- the live version of each document
        -- seg: the segment holding it, or null for the recent segment
        -- doc: JSON [text, facets, payload], or null if deleted
        -- hash: identifies the version
        create table if not exists docs (
          id integer primary key, key text not null unique, ts integer not null, hash text, doc text, seg text
        );
        create index if not exists docs_seg on docs(seg);
        -- older versions of documents, kept while a segment holds them, so that the segment can be
        -- written again
        create table if not exists versions (id integer, hash text, ts integer not null, doc text not null, primary key (id, hash)) without rowid;
        -- opts: the segment options it was written with
        create table if not exists segs (
          path text primary key, docs integer, min_id integer, max_id integer, min_ts integer, max_ts integer, dict text, opts text not null
        );
        -- the version of each document in each segment, live or not
        create table if not exists members (seg text, id integer, hash text not null, primary key (seg, id)) without rowid;
        create index if not exists members_version on members(id, hash);
        -- the members of each segment whose version there is obsolete (edited or deleted since)
        create table if not exists dead (seg text, id integer, primary key (seg, id)) without rowid;
        -- a hash of each mutable file last written to the output directory, to skip rewriting it
        -- (and reading it to compare)
        create table if not exists written (path text primary key, hash text not null) without rowid;
        -- each facet value of live documents; n: how many give it
        create table if not exists facet_values (facet text, value text, n integer not null, primary key (facet, value)) without rowid;
        -- other names for facet values, as set by setAliases, whether or not any document has the value
        create table if not exists aliases (facet text, value text, alias text, primary key (facet, value, alias)) without rowid;
      `);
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
      if (stored !== JSON.stringify(this.opts)) {
        this.setMeta('options', JSON.stringify(this.opts));
        // (new options may mean flushing or merging)
        this.noteChange();
      }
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

  // Counts a change to the state, so that the next publish doesn't skip its work.
  private noteChange(): void {
    this.setMeta('changes', String(Number(this.getMeta('changes') ?? 0) + 1));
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

  // Before a document's live version is replaced or deleted: if a segment holds it, keep it, and
  // note that it's obsolete there.
  private retire(row: KeyRow): void {
    if (row.seg == null || row.doc == null) return;
    this.stmts.saveVersion.run(row.id, row.hash, row.ts, row.doc);
    this.stmts.addDead.run(row.seg, row.id);
  }

  // Adds (+1) or removes (-1) a document's facet values, given its stored JSON.
  private countValues(json: string | null, delta: 1 | -1): void {
    if (json == null) return;
    const facets = (JSON.parse(json) as DocJson)[1];
    for (const [f, values] of Object.entries(facets)) {
      for (const v of values) {
        if (delta > 0) {
          if (Number((this.stmts.valueInc.get(f, v) as { n: number }).n) === 1) this.setMeta('facetsChanged', '1');
        } else {
          const row = this.stmts.valueDec.get(f, v) as { n: number } | undefined;
          if (row != null && Number(row.n) <= 0) {
            this.stmts.valueDel.run(f, v);
            this.setMeta('facetsChanged', '1');
          }
        }
      }
    }
  }

  /** The aliases of a facet value, as last set by `setAliases` (sorted), or [] if none. */
  getAliases(facet: string, value: string): string[] {
    return (this.stmts.aliasesOf.all(facet, value) as { alias: string }[]).map(r => r.alias);
  }

  /**
   * Sets the other names a facet value can be searched by, replacing any it had: e.g.
   * `setAliases('author', '@bakkot:matrix.org', ['bakkot'])` makes `author:bakkot` match documents
   * with that author. They apply to every document with the value, now or later, and are published
   * at the next `publish()` (only for values some document has).
   */
  setAliases(facet: string, value: string, aliases: string[]): void {
    checkFacetName(facet);
    const next = [...new Set(aliases)].filter(a => a !== value).sort();
    this.transaction(() => {
      const prev = this.getAliases(facet, value);
      if (prev.length === next.length && prev.every((a, i) => a === next[i])) return;
      this.stmts.aliasesDel.run(facet, value);
      for (const a of next) this.stmts.aliasAdd.run(facet, value, a);
      this.setMeta('facetsChanged', '1');
      this.noteChange();
    });
  }

  /**
   * Adds or replaces documents. A document whose key exists replaces that document, keeping its id;
   * if it is unchanged, nothing happens. Documents without keys are given random ones, so they're
   * always added. Changes take effect in the published index at the next `publish()`.
   */
  upsert(docs: InputDoc[]): UpsertResult {
    const keys = docs.map(d => d.key ?? crypto.randomUUID());
    const counts = { added: 0, updated: 0, unchanged: 0 };
    // stable sort, so ties keep arrival order
    const sorted = docs.map((d, i) => [d, i] as const).sort((a, b) => a[0].ts - b[0].ts || a[1] - b[1]);
    this.transaction(() => {
      let nextId = Number(this.getMeta('nextId') ?? 0);
      for (const [d, i] of sorted) {
        const key = keys[i];
        const facets: Record<string, string[]> = {};
        for (const [name, input] of Object.entries(d.facets ?? {})) {
          checkFacetName(name);
          facets[name] = [...new Set(Array.isArray(input) ? input : [input])];
        }
        const json = JSON.stringify([d.text, facets, d.payload ?? null]);
        const hash = sha(d.ts + '\0' + json).slice(0, 16);
        const existing = this.byKey(key);
        if (existing == null) {
          this.stmts.insert.run(nextId++, key, d.ts, hash, json);
          this.countValues(json, 1);
          counts.added++;
        } else if (existing.hash === hash) {
          counts.unchanged++;
        } else {
          // count the new values first, so that ones in both versions don't come and go
          this.countValues(json, 1);
          this.countValues(existing.doc, -1);
          this.retire(existing);
          this.stmts.update.run(d.ts, hash, json, existing.id);
          counts.updated++;
        }
      }
      this.setMeta('nextId', String(nextId));
      if (counts.added + counts.updated > 0) this.noteChange();
    });
    return { keys, ...counts };
  }

  /** Deletes documents by key, at the next `publish()`. Returns how many existed. */
  delete(keys: string[]): number {
    let n = 0;
    this.transaction(() => {
      for (const k of keys) {
        const row = this.byKey(k);
        if (row != null && row.doc != null) {
          this.countValues(row.doc, -1);
          this.retire(row);
          this.stmts.remove.run(row.id);
          n++;
        }
      }
      if (n > 0) this.noteChange();
    });
    return n;
  }

  // live versions of documents
  private loadDocs(where: string, ...params: (string | number)[]): Version[] {
    const out: Version[] = [];
    for (const row of this.db.prepare(`select id, ts, hash, doc from docs where doc is not null and (${where}) order by id`).iterate(...params)) {
      out.push({ doc: toTuple(row), hash: row.hash as string });
    }
    return out;
  }

  // the versions of documents a segment holds, live or not
  private segmentDocs(p: string): DocTuple[] {
    const out: DocTuple[] = [];
    for (const row of this.db.prepare(`
      select m.id, coalesce(v.ts, d.ts) as ts, coalesce(v.doc, d.doc) as doc from members m
      left join versions v on v.id = m.id and v.hash = m.hash
      left join docs d on d.id = m.id and d.hash = m.hash
      where m.seg = ? order by m.id
    `).iterate(p)) {
      if (row.doc == null) throw new Error(`the state database is missing a version of document ${row.id} in segment ${p}`);
      out.push(toTuple(row));
    }
    return out;
  }

  // Makes a segment of these documents, and records them as its members and as living there.
  private addSegment(docs: Version[]): string {
    const opts = segmentOptions(this.opts);
    const info = writeSegment(this.out, docs.map(d => d.doc), opts);
    // The same documents can make a segment identical to one still recorded: e.g. after an edit
    // that's reverted, every member of the
    // old segment has been replaced by an identical version. Then the old records go, and the
    // files stay.
    if (this.db.prepare('select 1 from segs where path = ?').get(info.path) != null) this.dropSegment(info.path);
    this.db.prepare('insert into segs (path, docs, min_id, max_id, min_ts, max_ts, dict, opts) values (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(info.path, info.docs, info.minId, info.maxId, info.minTs, info.maxTs, JSON.stringify(info.dict), JSON.stringify(opts));
    const member = this.db.prepare('insert into members (seg, id, hash) values (?, ?, ?)');
    const live = this.db.prepare('update docs set seg = ? where id = ?');
    for (const d of docs) {
      member.run(info.path, d.doc[0], d.hash);
      live.run(info.path, d.doc[0]);
    }
    return info.path;
  }

  private dropSegment(p: string): void {
    // older versions this segment holds, and no other does (versions is small: it holds only
    // superseded versions)
    this.db.prepare(`
      delete from versions
      where exists (select 1 from members m where m.seg = ? and m.id = versions.id and m.hash = versions.hash)
        and not exists (select 1 from members m where m.id = versions.id and m.hash = versions.hash and m.seg != ?)
    `).run(p, p);
    this.db.prepare('delete from segs where path = ?').run(p);
    this.db.prepare('delete from members where seg = ?').run(p);
    this.db.prepare('delete from dead where seg = ?').run(p);
  }

  private deadCount(p: string): number {
    return Number((this.stmts.deadCount.get(p) as { n: number }).n);
  }

  /**
   * Updates the state for a new version of the published index (flushing and merging segments as
   * needed), then writes the output directory to match the state: whatever segments are missing,
   * the recent segment, facet files and manifest, each only if it's different (the manifest last, so
   * a client never sees it before what it references), and removes files no longer referenced.
   */
  publish(opts: PublishOptions = {}): PublishResult {
    // nothing has changed since the last publish, and its output is all there: nothing to do
    const changes = this.getMeta('changes') ?? '0';
    if (!opts.purge && this.getMeta('publishedChanges') === changes) {
      const manifest = this.intactManifest();
      if (manifest != null) return { manifest, flushed: false, merged: 0, rewritten: 0, removedFiles: [] };
    }
    const { flushed, merged, rewritten } = this.transaction(() => this.compact(opts));
    const removedFiles = this.render();
    this.setMeta('publishedChanges', changes);
    const manifest = JSON.parse(fs.readFileSync(path.join(this.out, 'manifest.json'), 'utf8')) as Manifest;
    return { manifest, flushed, merged, rewritten, removedFiles };
  }

  // The published manifest, if it and every file and segment directory it references exist. (Files
  // inside segment directories aren't checked, to avoid touching thousands of files on every
  // publish: if one is lost, delete its segment's directory, and the next publish writes it again.)
  private intactManifest(): Manifest | null {
    const file = path.join(this.out, 'manifest.json');
    if (!fs.existsSync(file)) return null;
    const m = JSON.parse(fs.readFileSync(file, 'utf8')) as Manifest;
    const paths = [...m.segments.map(s => s.path), ...Object.values(m.facets).map(f => f.path), ...(m.recent == null ? [] : [m.recent.path])];
    return paths.every(p => fs.existsSync(path.join(this.out, p))) ? m : null;
  }

  // Writes the output directory as a function of the state. Returns the files removed.
  private render(): string[] {
    for (const row of this.db.prepare('select path, opts from segs').all() as unknown as SegRow[]) this.renderSegment(row);
    const recent = this.writeRecent();
    const facets = this.writeFacets();
    const manifest: Manifest = {
      format: FORMAT,
      bucketBits: this.opts.bucketBits,
      tsGroupBits: this.opts.tsGroupBits,
      recent,
      facets,
      segments: this.segmentInfos(),
    };
    this.writeIfChanged('manifest.json', stringifyManifest(manifest));
    return this.removeUnreferenced(manifest);
  }

  // Writes a segment's directory if it's missing, from the versions of documents it holds.
  private renderSegment(row: SegRow): void {
    if (fs.existsSync(path.join(this.out, row.path))) return;
    const info = writeSegment(this.out, this.segmentDocs(row.path), JSON.parse(row.opts) as SegmentOptions);
    if (info.path !== row.path) {
      fs.rmSync(path.join(this.out, info.path), { recursive: true, force: true });
      throw new Error(`segment ${row.path} can't be written again: it was made by a different version of this library. Delete the state database and rebuild.`);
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

    // Tier 0 holds the active segment and any new small flush. Larger tiers start
    // at activeMaxDocs, activeMaxDocs * mergeFactor, etc. Use the size on disk so
    // deleting a few documents doesn't move a segment back into the active tier.
    const { activeMaxDocs, mergeFactor } = this.opts;
    const fanout = (tier: number) => tier === 0 ? 2 : mergeFactor;
    for (;;) {
      const segs = this.db.prepare('select path, docs from segs order by min_id').all() as { path: string; docs: number }[];
      const tiers = new Map<number, string[]>();
      let empty: string | null = null;
      let stale: string | null = null;
      for (const { path: p, docs } of segs) {
        const n = docs - this.deadCount(p);
        if (n === 0) {
          empty = p;
          break;
        }
        if (stale == null && n < docs && (opts.purge || (docs - n) / docs > this.opts.maxDeadFraction)) stale = p;
        let tier = 0;
        for (let lower = activeMaxDocs; lower <= docs; lower *= mergeFactor) tier++;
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
      const full = [...tiers.entries()].sort((a, b) => a[0] - b[0]).find(([tier, list]) => list.length >= fanout(tier));
      if (full == null) break;
      const group = full[1].slice(0, fanout(full[0]));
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
    const lines = recentDocs.map(d => JSON.stringify(d.doc)).join(',\n');
    const version = sha(lines).slice(0, 16);
    const recent = { path: 'recent.json', version };
    this.writeIfChanged(recent.path, `{"version":"${version}","docs":[\n${lines}\n]}\n`);
    return recent;
  }

  // Each facet's values and aliases.
  private writeFacets(): Record<string, Versioned> {
    // unchanged since they were last written (and still there)
    const last = JSON.parse(this.getMeta('facets') ?? 'null') as Record<string, Versioned> | null;
    if (last != null && this.getMeta('facetsChanged') == null && Object.values(last).every(f => fs.existsSync(path.join(this.out, f.path)))) {
      return last;
    }
    // a facet stays (perhaps with no values) once it has had one, so that queries for it keep
    // meaning a facet filter
    const known = Object.keys(last ?? {});
    const byFacet = new Map<string, Map<string, string[]>>(known.map(f => [f, new Map()]));
    const rows = this.db.prepare(`
      select v.facet, v.value, a.alias from facet_values v left join aliases a on a.facet = v.facet and a.value = v.value
      order by v.facet, v.value, a.alias
    `).iterate();
    for (const row of rows) {
      const f = row.facet as string;
      if (!byFacet.has(f)) byFacet.set(f, new Map());
      const m = byFacet.get(f)!;
      if (!m.has(row.value as string)) m.set(row.value as string, []);
      if (row.alias != null) m.get(row.value as string)!.push(row.alias as string);
    }
    const out: Record<string, Versioned> = {};
    for (const [f, m] of byFacet) {
      const lines = [...m.entries()].map(v => JSON.stringify(v)).join(',\n');
      const version = sha(lines).slice(0, 16);
      out[f] = { path: `facets/${f}.json`, version };
      this.writeIfChanged(out[f].path, `{"version":"${version}","values":[${lines === '' ? '' : `\n${lines}\n`}]}\n`);
    }
    const names = [...byFacet.keys()].sort();
    const facets = Object.fromEntries(names.map(f => [f, out[f]]));
    this.setMeta('facets', JSON.stringify(facets));
    this.db.prepare(`delete from meta where k = 'facetsChanged'`).run();
    return facets;
  }

  private segmentInfos(): SegmentInfo[] {
    const segments: SegmentInfo[] = [];
    for (const row of this.db.prepare('select path, docs, min_id, max_id, min_ts, max_ts, dict from segs order by min_id').all() as unknown as SegRow[]) {
      const dead = (this.stmts.deadIds.all(row.path) as { id: number }[]).map(r => Number(r.id));
      segments.push({
        path: row.path, docs: Number(row.docs), minId: Number(row.min_id), maxId: Number(row.max_id),
        minTs: Number(row.min_ts), maxTs: Number(row.max_ts), dict: JSON.parse(row.dict), dead,
      });
    }
    return segments;
  }

  // Writes a file in the output directory, unless it's there and was last written with this content.
  private writeIfChanged(rel: string, body: string): void {
    const hash = sha(body);
    const file = path.join(this.out, rel);
    if ((this.stmts.writtenHash.get(rel) as { hash: string } | undefined)?.hash === hash && fs.existsSync(file)) return;
    writeFileAtomic(file, body);
    this.stmts.setWritten.run(rel, hash);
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

// Writes a file atomically.
function writeFileAtomic(file: string, body: string): void {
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

// a document from a database row with id, ts and doc (JSON [text, facets, payload])
function toTuple(row: Record<string, unknown>): DocTuple {
  const [text, facets, payload] = JSON.parse(row.doc as string);
  return [Number(row.id), Number(row.ts), text, facets, payload];
}
