// The indexer: keeps the collection's state in a local SQLite database, and publishes it as static files.
//
// Documents get numeric ids in (timestamp, arrival) order, never reused: within a batch they are
// sorted by timestamp, and each new document gets the next id. A document added later with an older
// timestamp than existing ones still gets the next id, so results are in id order, which is nearly
// but not exactly timestamp order.
//
// Publishing is LSM-style:
// - New documents, and new versions of edited ones, go in the "recent" segment: one unindexed JSON
//   file, rewritten on every publish (cheap to push, since git delta-compresses it against the
//   previous version), which the client indexes in memory.
// - When the recent segment grows past a threshold, it is flushed to an immutable indexed segment.
// - When `mergeFactor` indexed segments of similar size accumulate, they are merged into one.
// - An edit or deletion of a document in an indexed segment adds its id to that segment's `dead`
//   list in the manifest; the stale postings are dropped at the next merge involving that segment.

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DatabaseSync, type StatementSync } from 'node:sqlite';

import { writeSegment, sha, DEFAULT_SEGMENT_OPTIONS, type SegmentOptions } from './segment.ts';
import { FIELD_NAME_RE, RESERVED_FIELD_NAMES } from '../query.ts';
import { FORMAT, type DocTuple, type Manifest, type SegmentInfo, type Versioned } from '../format.ts';

export type FieldInput = string | { value: string; aliases?: string[] };

export interface InputDoc {
  // the document's identity in the source, used to edit or delete it later; omit if it has none
  key?: string;
  ts: number;
  text: string;
  // filterable fields: each value is indexed as a term (e.g. author:<value>), and its aliases are
  // published so the client can resolve partial or alternate names to values
  fields?: Record<string, FieldInput | FieldInput[]>;
  // anything JSON-serializable, returned with results
  payload?: unknown;
}

export interface IndexerOptions extends SegmentOptions {
  // flush the recent segment once it has this many documents...
  recentMaxDocs: number;
  // ... or this many bytes of JSON
  recentMaxBytes: number;
  // merge this many indexed segments of similar size
  mergeFactor: number;
  // rewrite a segment when more than this fraction of its documents are obsolete (edited or deleted)
  maxDeadFraction: number;
}

export const DEFAULT_OPTIONS: IndexerOptions = {
  ...DEFAULT_SEGMENT_OPTIONS,
  recentMaxDocs: 1000,
  recentMaxBytes: 128 * 1024,
  mergeFactor: 4,
  maxDeadFraction: 0.25,
};

export interface PublishOptions {
  // rewrite every segment holding obsolete versions of documents, so that no published file has the
  // text of a deleted document or the old text of an edited one (git history aside)
  purge?: boolean;
}

export interface PublishResult {
  manifest: Manifest;
  flushed: boolean;
  merged: number;
  // segments rewritten to drop obsolete documents
  rewritten: number;
  removedFiles: string[];
}

interface SegRow {
  path: string;
  docs: number;
  min_id: number;
  max_id: number;
  dict: string;
}

export class Indexer {
  readonly db: DatabaseSync;
  readonly out: string;
  readonly opts: IndexerOptions;
  private stmts: Record<string, StatementSync>;

  constructor(statePath: string, outDir: string, options: Partial<IndexerOptions> = {}) {
    this.out = outDir;
    fs.mkdirSync(path.dirname(path.resolve(statePath)), { recursive: true });
    this.db = new DatabaseSync(statePath);
    this.db.exec(`
      pragma journal_mode = wal;
      pragma synchronous = normal;
      create table if not exists meta (k text primary key, v text) without rowid;
      -- seg: the segment holding the live version, or null for the recent segment
      -- doc: JSON [text, fields, payload], or null if deleted
      -- aliases: JSON [field, value, alias][] of the live version (a value is its own alias), or null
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
      create table if not exists aliases (field text, value text, alias text, n integer not null, primary key (field, value, alias)) without rowid;
    `);
    const docCols = (this.db.prepare('pragma table_info(docs)').all() as { name: string }[]).map(c => c.name);
    const aliasCols = (this.db.prepare('pragma table_info(aliases)').all() as { name: string }[]).map(c => c.name);
    if (!docCols.includes('aliases') || !aliasCols.includes('n')) {
      throw new Error(`${statePath} was made by an older version of this library; rebuild it from the source documents`);
    }
    const stored = this.getMeta('options');
    if (stored != null) {
      const s = JSON.parse(stored) as IndexerOptions;
      for (const k of ['bucketBits', 'tsGroupBits'] as const) {
        if (options[k] != null && s[k] != null && options[k] !== s[k]) throw new Error(`${k} cannot be changed for an existing index`);
      }
      this.opts = { ...DEFAULT_OPTIONS, ...s, ...options };
    } else {
      this.opts = { ...DEFAULT_OPTIONS, ...options };
    }
    this.setMeta('options', JSON.stringify(this.opts));
    this.stmts = {
      byKey: this.db.prepare('select id, hash, doc, aliases from docs where key = ?'),
      insert: this.db.prepare('insert into docs (id, key, ts, hash, doc, seg, aliases) values (?, ?, ?, ?, ?, null, ?)'),
      update: this.db.prepare('update docs set ts = ?, hash = ?, doc = ?, seg = null, aliases = ? where id = ?'),
      remove: this.db.prepare('update docs set hash = null, doc = null, seg = null, aliases = null where id = ?'),
      aliasInc: this.db.prepare('insert into aliases (field, value, alias, n) values (?, ?, ?, 1) on conflict do update set n = n + 1 returning n'),
      aliasDec: this.db.prepare('update aliases set n = n - 1 where field = ? and value = ? and alias = ? returning n'),
      aliasDel: this.db.prepare('delete from aliases where field = ? and value = ? and alias = ?'),
    };
  }

  close(): void {
    this.db.close();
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

  // Adds or replaces documents. Documents whose key exists keep their id; unchanged ones are ignored.
  upsert(docs: InputDoc[]): { added: number; updated: number; unchanged: number } {
    const counts = { added: 0, updated: 0, unchanged: 0 };
    // stable sort, so ties keep arrival order
    const sorted = docs.map((d, i) => [d, i] as const).sort((a, b) => a[0].ts - b[0].ts || a[1] - b[1]).map(p => p[0]);
    this.transaction(() => {
      let nextId = Number(this.getMeta('nextId') ?? 0);
      let aliasesChanged = false;
      for (const d of sorted) {
        const fields: Record<string, string[]> = {};
        const aliasSet = new Set<string>();
        for (const [name, input] of Object.entries(d.fields ?? {})) {
          if (!FIELD_NAME_RE.test(name) || RESERVED_FIELD_NAMES.includes(name)) throw new Error(`bad field name "${name}"`);
          const list = Array.isArray(input) ? input : [input];
          fields[name] = list.map(v => (typeof v === 'string' ? v : v.value));
          for (const v of list) {
            const value = typeof v === 'string' ? v : v.value;
            aliasSet.add(JSON.stringify([name, value, value]));
            if (typeof v !== 'string') for (const a of v.aliases ?? []) aliasSet.add(JSON.stringify([name, value, a]));
          }
        }
        const json = JSON.stringify([d.text, fields, d.payload ?? null]);
        const aliases = `[${[...aliasSet].sort().join(',')}]`;
        const hash = sha(d.ts + '\0' + json + '\0' + aliases).slice(0, 16);
        const existing = d.key == null ? undefined : (this.stmts.byKey.get(d.key) as { id: number; hash: string | null; aliases: string | null } | undefined);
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
      if (aliasesChanged) this.setMeta('fieldsDirty', '1');
    });
    return counts;
  }

  // Deletes documents by key. Returns how many existed.
  delete(keys: string[]): number {
    let n = 0;
    this.transaction(() => {
      let aliasesChanged = false;
      for (const k of keys) {
        const row = this.stmts.byKey.get(k) as { id: number; doc: string | null; aliases: string | null } | undefined;
        if (row != null && row.doc != null) {
          if (this.countAliases(row.aliases, -1)) aliasesChanged = true;
          this.stmts.remove.run(row.id);
          n++;
        }
      }
      if (aliasesChanged) this.setMeta('fieldsDirty', '1');
    });
    return n;
  }

  private loadDocs(where: string, ...params: (string | number)[]): DocTuple[] {
    const out: DocTuple[] = [];
    for (const row of this.db.prepare(`select id, ts, doc from docs where doc is not null and (${where}) order by id`).iterate(...params)) {
      const [text, fields, payload] = JSON.parse(row.doc as string);
      out.push([Number(row.id), Number(row.ts), text, fields, payload]);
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
    return Number((this.db.prepare('select count(*) as n from docs where seg = ?').get(p) as { n: number }).n);
  }

  // Writes the current state as a new version of the published index.
  publish(opts: PublishOptions = {}): PublishResult {
    let flushed = false;
    let merged = 0;
    let rewritten = 0;
    this.transaction(() => {
      // flush the recent segment if it's too big
      const recent = this.db.prepare('select count(*) as n, coalesce(sum(length(doc)), 0) as bytes from docs where seg is null and doc is not null').get() as { n: number; bytes: number };
      if (recent.n > 0 && (recent.n >= this.opts.recentMaxDocs || recent.bytes >= this.opts.recentMaxBytes)) {
        this.addSegment(this.loadDocs('seg is null'));
        flushed = true;
      }

      // merge segments of similar size: tier t holds segments with about recentMaxDocs * mergeFactor^t live documents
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
    });

    // the recent segment, one document per line so that git can delta-compress successive versions
    const recentDocs = this.loadDocs('seg is null');
    let recent: Versioned | null = null;
    if (recentDocs.length > 0) {
      const lines = recentDocs.map(d => JSON.stringify(d)).join(',\n');
      const version = sha(lines).slice(0, 16);
      recent = { path: 'recent.json', version };
      writeFileAtomic(path.join(this.out, recent.path), `{"version":"${version}","docs":[\n${lines}\n]}\n`);
    }

    // field values and aliases
    const fields: Record<string, Versioned> = JSON.parse(this.getMeta('fields') ?? '{}');
    if (this.getMeta('fieldsDirty') != null || Object.values(fields).some(f => !fs.existsSync(path.join(this.out, f.path)))) {
      // a field stays published (perhaps with no values) once it has been, so that queries for it
      // keep meaning a field filter
      const byField = new Map<string, Map<string, string[]>>(Object.keys(fields).map(f => [f, new Map()]));
      for (const row of this.db.prepare('select field, value, alias from aliases order by field, value, alias').iterate()) {
        const f = row.field as string;
        if (!byField.has(f)) byField.set(f, new Map());
        const m = byField.get(f)!;
        if (!m.has(row.value as string)) m.set(row.value as string, []);
        if (row.alias !== row.value) m.get(row.value as string)!.push(row.alias as string);
      }
      for (const k of Object.keys(fields)) delete fields[k];
      for (const [f, m] of byField) {
        const lines = [...m.entries()].map(v => JSON.stringify(v)).join(',\n');
        const version = sha(lines).slice(0, 16);
        fields[f] = { path: `fields/${f}.json`, version };
        writeFileAtomic(path.join(this.out, fields[f].path), `{"version":"${version}","values":[${lines === '' ? '' : `\n${lines}\n`}]}\n`);
      }
      this.setMeta('fields', JSON.stringify(fields));
      this.db.prepare(`delete from meta where k = 'fieldsDirty'`).run();
    }

    const segments: SegmentInfo[] = [];
    for (const row of this.db.prepare('select path, docs, min_id, max_id, dict from segs order by min_id').all() as unknown as SegRow[]) {
      const dead = (this.db.prepare(
        'select m.id from members m join docs d on d.id = m.id where m.seg = ? and (d.seg is null or d.seg != m.seg or d.doc is null) order by m.id',
      ).all(row.path) as { id: number }[]).map(r => Number(r.id));
      segments.push({ path: row.path, docs: Number(row.docs), minId: Number(row.min_id), maxId: Number(row.max_id), dict: JSON.parse(row.dict), dead });
    }
    const manifest: Manifest = {
      format: FORMAT,
      published: Date.now(),
      bucketBits: this.opts.bucketBits,
      tsGroupBits: this.opts.tsGroupBits,
      recent,
      fields,
      segments,
    };
    writeFileAtomic(path.join(this.out, 'manifest.json'), stringifyManifest(manifest));

    // remove files the manifest no longer references
    const keep = new Set<string>([...segments.map(s => s.path), ...Object.values(fields).map(f => f.path)]);
    const removedFiles: string[] = [];
    if (recent == null && fs.existsSync(path.join(this.out, 'recent.json'))) {
      fs.rmSync(path.join(this.out, 'recent.json'));
      removedFiles.push('recent.json');
    }
    for (const top of ['seg', 'fields']) {
      const d = path.join(this.out, top);
      if (!fs.existsSync(d)) continue;
      for (const name of fs.readdirSync(d)) {
        const rel = `${top}/${name}`;
        if (!keep.has(rel)) {
          fs.rmSync(path.join(d, name), { recursive: true, force: true });
          removedFiles.push(rel);
        }
      }
    }
    return { manifest, flushed, merged, rewritten, removedFiles };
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
