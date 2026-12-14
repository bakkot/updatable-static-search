import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

import { Indexer, type InputDoc } from '../src/build/indexer.ts';
import { SearchIndex, type SearchPage } from '../src/client/search.ts';
import { matches, parseQuery, resolveFacetValue, type FacetFilter } from '../src/query.ts';
import { tokenize } from '../src/tokenizer.ts';
import { fsFetch, rng, tmpDir } from './helpers.ts';

// a small vocabulary with a skewed distribution, so there are dense, sparse and inline lists
const WORDS = ['the', 'spec', 'stage', 'shadow', 'dom', 'array', 'prototype', 'at', 'decorators', 'decorated',
  'decoration', 'temporal', 'xylophone', 'tc39', 'user', 'don', 't', 'is', 'of', 'a'];
const AUTHORS = ['alice', 'bob', 'carol', 'dave'];

function makeText(r: () => number): string {
  const n = 1 + Math.floor(r() * 8);
  const out: string[] = [];
  for (let i = 0; i < n; i++) {
    const w = WORDS[Math.floor(WORDS.length * r() ** 2)];
    const sep = [' ', ' ', ' ', '.', "'", ', '][Math.floor(r() * 6)];
    out.push(r() < 0.1 ? w.toUpperCase() : w, sep);
  }
  return out.join('').trim();
}

const QUERIES = [
  'the', 'spec', 'the spec', '"the spec"', 'spec the', '"spec the"', 'stage 3', 'xylophone', 'shadow dom',
  '"shadow dom"', 'Array.prototype.at', 'array prototype at', "don't", '@user', '#tc39', 'decorat*', 'deco*',
  '"the decorat"*', 'author:alice', 'author:bo the', 'author:nobody', 'the after:2021-01-01', 'spec before:2020-06',
  'the during:2020-03', 'the after:2020-03-15T12:30 before:2020-05-01T06', 'spec during:2020-02-10T00', 'author:carol during:2020', 'a of is the', 'temporal temporal', 'nonexistent', 'the nonexistent',
];

for (const commonWords of [0, 5, 1000]) test(`search matches brute force through updates, flushes and merges (commonWords ${commonWords})`, async () => {
  const dir = tmpDir('e2e');
  const out = path.join(dir, 'out');
  const indexer = new Indexer(path.join(dir, 'state.db'), out, {
    bucketBits: 3, tsGroupBits: 4, dictBlockBytes: 64, inlineBytes: 4, chunkBytes: 16, packBytes: 48,
    recentMaxDocs: 40, activeMaxDocs: 100, recentMaxBytes: 1e9, mergeFactor: 3, commonWords, commonMinDf: 2,
  });
  const r = rng(42 + commonWords);
  for (const a of AUTHORS) indexer.setAliases('author', `@${a}:example.org`, [a]);
  const live = new Map<string, InputDoc>();
  let nextKey = 0;
  let ts = Date.UTC(2020, 0, 1);
  const makeDoc = (key: string, at: number): InputDoc => {
    const author = AUTHORS[Math.floor(r() * AUTHORS.length)];
    return { key, ts: at, text: makeText(r), facets: { author: `@${author}:example.org` }, payload: { key } };
  };

  let index: SearchIndex | null = null;
  // a client with a tiny cache, which keeps almost nothing between requests
  let small: SearchIndex | null = null;
  let noSpeculation: SearchIndex | null = null;
  let sawFlush = false;
  let sawMerge = false;
  for (let round = 0; round < 25; round++) {
    // a batch: mostly new documents, with ties, some edits and deletes of old ones
    const batch: InputDoc[] = [];
    const n = round === 0 ? 150 : Math.floor(r() * 30);
    for (let i = 0; i < n; i++) {
      if (r() < 0.7) ts += Math.floor(r() * 3 * 86400_000);
      const d = makeDoc(String(nextKey++), ts);
      batch.push(d);
    }
    const keys = [...live.keys()];
    for (let i = 0; i < 3 && keys.length > 0; i++) {
      const k = keys[Math.floor(r() * keys.length)];
      const edited = { ...makeDoc(k, live.get(k)!.ts) };
      batch.push(edited);
    }
    indexer.upsert(batch);
    for (const d of batch) live.set(d.key!, d);
    if (round > 0) {
      const del = keys.filter(() => r() < 0.02);
      indexer.delete(del);
      for (const k of del) live.delete(k);
    }
    const res = indexer.publish();
    sawFlush ||= res.flushed;
    sawMerge ||= res.merged > 0;

    if (index == null) index = await SearchIndex.open('mem:/', { fetch: fsFetch(out) });
    // with the old manifest, queries still work: they see the old version, or reload on a 404
    let stale = 0;
    for (const query of QUERIES) {
      const p = await index.search(query, { limit: 3 });
      stale += p.stats.manifestReloads;
    }
    void stale;
    await index.reload();
    if (small == null) small = await SearchIndex.open('mem:/', { fetch: fsFetch(out), cacheBytes: 500, logLimit: 3 });
    else await small.reload();
    if (noSpeculation == null) noSpeculation = await SearchIndex.open('mem:/', { fetch: fsFetch(out) });
    else await noSpeculation.reload();

    const ids = new Map<string, number>();
    for (const row of indexer.db.prepare('select id, key from docs').iterate()) ids.set(String(row.key), Number(row.id));
    const facetValues: [string, string[]][] = AUTHORS.map(a => [`@${a}:example.org`, [a]]);

    for (const query of QUERIES) {
      const q = parseQuery(query, ['author']);
      const fv = new Map<FacetFilter, Set<string>>(q.facets.map(f => [f, new Set(resolveFacetValue(facetValues, f.value))]));
      const expected = [...live.values()]
        .filter(d => matches(q, { ts: d.ts, tokens: tokenize(d.text), facets: { author: [d.facets!.author as string] } }, fv))
        .map(d => ids.get(d.key!)!)
        .sort((a, b) => a - b);
      for (const order of ['newest', 'oldest'] as const) {
        const want = order === 'newest' ? [...expected].reverse() : expected;
        const got: number[] = [];
        let cursor: number | null = null;
        for (let page = 0; page < 100; page++) {
          const p: SearchPage = await index.search(query, { order, limit: 7, cursor });
          got.push(...p.results.map(x => x.id));
          for (const x of p.results) assert.equal((x.payload as { key: string }).key, [...ids].find(([, id]) => id === x.id)![0]);
          cursor = p.cursor;
          if (cursor == null) break;
        }
        assert.deepEqual(got, want, `round ${round}, query ${JSON.stringify(query)}, ${order}`);
        if (round % 5 === 0) {
          // speculation only changes which chunks are fetched early
          noSpeculation!.speculate = false;
          const unspeculative: SearchPage = await noSpeculation!.search(query, { order, limit: 7, cursor: null });
          assert.deepEqual(unspeculative.results.map(x => x.id), want.slice(0, 7), `no speculation: round ${round}, query ${JSON.stringify(query)}, ${order}`);
          const first: SearchPage = await small.search(query, { order, limit: 7 });
          assert.deepEqual(first.results.map(x => x.id), want.slice(0, 7), `small cache: round ${round}, query ${JSON.stringify(query)}, ${order}`);
          assert.ok(small.requestLog().length <= 3);
        }
      }
    }
  }
  assert.ok(sawFlush, 'flushed');
  assert.ok(sawMerge, 'merged');

  // every published file is referenced by the manifest
  const manifest = JSON.parse(fs.readFileSync(path.join(out, 'manifest.json'), 'utf8'));
  assert.deepEqual(fs.readdirSync(path.join(out, 'seg')).sort(), manifest.segments.map((s: { path: string }) => s.path.slice(4)).sort());
  indexer.close();
});

test('a client whose files were compacted away reloads the manifest and resumes', async () => {
  const dir = tmpDir('reload');
  const out = path.join(dir, 'out');
  const indexer = new Indexer(path.join(dir, 'state.db'), out, { recentMaxDocs: 10, mergeFactor: 2, bucketBits: 2 });
  let ts = 1_600_000_000_000;
  const add = (n: number, word: string) => {
    const docs: InputDoc[] = [];
    for (let i = 0; i < n; i++) docs.push({ ts: ts++, text: `${word} ${i}` });
    indexer.upsert(docs);
    return indexer.publish();
  };
  add(10, 'apple');
  const index = await SearchIndex.open('mem:/', { fetch: fsFetch(out) });
  const first = await index.search('apple', { limit: 4 });
  assert.deepEqual(first.results.map(r => r.text), ['apple 9', 'apple 8', 'apple 7', 'apple 6']);
  // flush and merge: the segment the client knows is replaced
  const res = add(10, 'banana');
  assert.ok(res.merged > 0 && res.removedFiles.length > 0);
  // the next page needs a document bucket it hasn't fetched, which is gone
  const second = await index.search('apple', { limit: 4, cursor: first.cursor });
  assert.equal(second.stats.manifestReloads, 1);
  assert.deepEqual(second.results.map(r => r.text), ['apple 5', 'apple 4', 'apple 3', 'apple 2']);
  assert.deepEqual((await index.search('banana', { limit: 2 })).results.map(r => r.text), ['banana 9', 'banana 8']);
  indexer.close();
});

test('edits and deletions of documents in old segments are not found by their old text', async () => {
  const dir = tmpDir('edit');
  const out = path.join(dir, 'out');
  const indexer = new Indexer(path.join(dir, 'state.db'), out, { recentMaxDocs: 5 });
  const docs: InputDoc[] = [];
  for (let i = 0; i < 20; i++) docs.push({ key: `k${i}`, ts: 1000 + i, text: i === 3 ? 'oldword common' : i === 4 ? 'doomed common' : `common ${i}` });
  indexer.upsert(docs);
  indexer.publish();
  indexer.upsert([{ key: 'k3', ts: 1003, text: 'newword common' }]);
  indexer.delete(['k4']);
  const { manifest } = indexer.publish();
  assert.deepEqual(manifest.segments[0].dead, [3, 4]);
  const index = await SearchIndex.open('mem:/', { fetch: fsFetch(out) });
  assert.deepEqual((await index.search('oldword')).results, []);
  assert.deepEqual((await index.search('doomed')).results, []);
  assert.deepEqual((await index.search('newword')).results.map(r => r.id), [3]);
  const all = (await index.search('common', { order: 'oldest' })).results.map(r => r.id);
  assert.deepEqual(all, [0, 1, 2, 3, ...Array.from({ length: 15 }, (_, i) => i + 5)]);
  // unchanged upserts change nothing
  assert.deepEqual(indexer.upsert([{ key: 'k3', ts: 1003, text: 'newword common' }]), { keys: ['k3'], added: 0, updated: 0, unchanged: 1 });
  indexer.close();
});

test('a recent segment newer than the manifest makes the client reload the manifest', async () => {
  const dir = tmpDir('version');
  const out = path.join(dir, 'out');
  const indexer = new Indexer(path.join(dir, 'state.db'), out);
  indexer.upsert([{ key: 'a', ts: 1, text: 'first version' }]);
  indexer.publish();
  // hold the first request for recent.json until the index has been republished
  let release!: () => void;
  const gate = new Promise<void>(res => (release = res));
  let held = false;
  const inner = fsFetch(out);
  const index = await SearchIndex.open('mem:/', {
    fetch: async (url, init) => {
      if (url.includes('recent.json') && !held) {
        held = true;
        await gate;
      }
      return inner(url, init);
    },
  });
  indexer.upsert([{ key: 'a', ts: 1, text: 'second version' }]);
  indexer.publish();
  release();
  const page = await index.search('version');
  assert.equal(page.stats.manifestReloads, 1);
  assert.deepEqual(page.results.map(r => r.text), ['second version']);
  indexer.close();
});

test('facet values follow the live documents; aliases are set separately', async () => {
  const dir = tmpDir('aliases');
  const out = path.join(dir, 'out');
  const indexer = new Indexer(path.join(dir, 'state.db'), out, { recentMaxDocs: 3 });
  assert.throws(() => indexer.upsert([{ ts: 0, text: 'x', facets: { before: 'x' } }]), /bad facet name/);
  assert.throws(() => indexer.upsert([{ ts: 0, text: 'x', facets: { User: 'x' } }]), /bad facet name/);
  assert.throws(() => indexer.setAliases('during', 'x', ['y']), /bad facet name/);
  indexer.upsert([
    { key: 'a', ts: 1, text: 'hello', facets: { author: 'bob' } },
    { key: 'b', ts: 2, text: 'hello', facets: { author: 'bobby' } },
    { key: 'c', ts: 3, text: 'hello', facets: { author: 'carol' } },
    { key: 'd', ts: 4, text: 'hello', facets: { author: ['carol', 'carol'] } },
    { key: 'e', ts: 5, text: 'hello', facets: { room_2: 'lobby' } },
  ]);
  indexer.setAliases('author', 'bobby', ['robert']);
  // duplicates and the value itself are dropped
  indexer.setAliases('author', 'carol', ['cc', 'carol', 'cc', 'c2']);
  // a value no document has yet
  indexer.setAliases('author', 'dave', ['dd']);
  assert.deepEqual(indexer.getAliases('author', 'carol'), ['c2', 'cc']);
  assert.deepEqual(indexer.getAliases('author', 'dave'), ['dd']);
  assert.deepEqual(indexer.getAliases('author', 'nobody'), []);
  indexer.publish();
  const values = async () => {
    const index = await SearchIndex.open('mem:/', { fetch: fsFetch(out) });
    return Object.fromEntries(await Promise.all(index.facetNames.map(async f => [f, await index.facetValues(f)])));
  };
  assert.deepEqual(await values(), {
    author: [['bob', []], ['bobby', ['robert']], ['carol', ['c2', 'cc']]],
    room_2: [['lobby', []]],
  });
  const index = await SearchIndex.open('mem:/', { fetch: fsFetch(out) });
  assert.deepEqual((await index.search('room_2:lobby')).results.map(r => r.id), [4]);
  assert.deepEqual((await index.search('author:bob')).results.map(r => r.id), [0]);
  assert.deepEqual((await index.search('author:cc', { order: 'oldest' })).results.map(r => r.id), [2, 3]);

  // deleting the only document by bob makes author:bob find bobby; setting aliases replaces them;
  // a value's aliases appear once a document has it; a facet with no values left is still a facet
  indexer.delete(['a', 'e']);
  indexer.upsert([{ key: 'f', ts: 6, text: 'room_2 lobby' }, { key: 'g', ts: 7, text: 'hello', facets: { author: 'dave' } }]);
  indexer.setAliases('author', 'bobby', [...indexer.getAliases('author', 'bobby'), 'rob']);
  indexer.setAliases('author', 'carol', ['cc']);
  indexer.publish();
  assert.deepEqual(await values(), { author: [['bobby', ['rob', 'robert']], ['carol', ['cc']], ['dave', ['dd']]], room_2: [] });
  const fresh = await SearchIndex.open('mem:/', { fetch: fsFetch(out) });
  assert.deepEqual((await fresh.search('author:bob')).results.map(r => r.id), [1]);
  assert.deepEqual((await fresh.search('author:dd')).results.map(r => r.id), [6]);
  assert.deepEqual((await fresh.search('room_2:lobby')).results, []);
  assert.deepEqual((await fresh.search('"room_2 lobby"')).results.map(r => r.id), [5]);

  // a change of aliases alone is published; an unchanged one publishes nothing new
  indexer.setAliases('author', 'carol', []);
  indexer.publish();
  assert.deepEqual(await values(), { author: [['bobby', ['rob', 'robert']], ['carol', []], ['dave', ['dd']]], room_2: [] });
  const manifest = fs.readFileSync(path.join(out, 'manifest.json'), 'utf8');
  indexer.setAliases('author', 'carol', ['carol']);
  indexer.publish();
  assert.equal(fs.readFileSync(path.join(out, 'manifest.json'), 'utf8'), manifest);
  indexer.close();
});

// Results are in id order. Ids follow timestamps within a batch, but a document added in a later batch
// with an older timestamp, or an edit that changes a timestamp, is out of timestamp order. This is
// accepted (sources are expected to arrive in roughly chronological order); what matters is that
// pagination returns every match exactly once.
test('late arrivals and timestamp-changing edits are found, in id order', async () => {
  const dir = tmpDir('late');
  const out = path.join(dir, 'out');
  const indexer = new Indexer(path.join(dir, 'state.db'), out, { recentMaxDocs: 4, mergeFactor: 2 });
  for (let b = 0; b < 6; b++) {
    const docs: InputDoc[] = [];
    for (let i = 0; i < 3; i++) docs.push({ key: `${b}/${i}`, ts: b % 2 === 0 ? 100 * b + i : 5, text: `word ${b} ${i}` });
    indexer.upsert(docs);
    indexer.publish();
  }
  indexer.upsert([{ key: '0/0', ts: 10_000, text: 'word moved' }]);
  indexer.publish();
  const index = await SearchIndex.open('mem:/', { fetch: fsFetch(out) });
  // id 3b + i was document i of batch b
  const tsOf = (id: number) => (id === 0 ? 10_000 : Math.floor(id / 3) % 2 === 0 ? 100 * Math.floor(id / 3) + (id % 3) : 5);
  for (const order of ['newest', 'oldest'] as const) {
    const ids = Array.from({ length: 18 }, (_, i) => i);
    if (order === 'newest') ids.reverse();
    const pages: number[][] = [];
    let cursor: number | null = null;
    do {
      const p: SearchPage = await index.search('word', { order, limit: 4, cursor });
      for (const r of p.results) assert.equal(r.ts, tsOf(r.id));
      pages.push(p.results.map(r => r.id));
      cursor = p.cursor;
    } while (cursor != null);
    const want: number[][] = [];
    for (let i = 0; i < ids.length; i += 4) want.push(ids.slice(i, i + 4));
    assert.deepEqual(pages, want, order);
  }
  assert.deepEqual((await index.search('word after:1970-01-01 before:1970-01-01')).results, []);
  assert.deepEqual((await index.search('moved')).results.map(r => r.ts), [10_000]);
  indexer.close();
});

test('the client cache stays within its budget and forgets segments which are gone', async () => {
  const dir = tmpDir('cache');
  const out = path.join(dir, 'out');
  const indexer = new Indexer(path.join(dir, 'state.db'), out, { recentMaxDocs: 50, mergeFactor: 2, bucketBits: 2 });
  let ts = 0;
  const add = (n: number) => {
    const docs: InputDoc[] = [];
    for (let i = 0; i < n; i++) docs.push({ ts: ts++, text: `common w${ts} ${ts % 7 === 0 ? 'seven' : ''}` });
    indexer.upsert(docs);
    return indexer.publish();
  };
  add(50);
  add(50);
  const budget = 20_000;
  const index = await SearchIndex.open('mem:/', { fetch: fsFetch(out), cacheBytes: budget });
  const cache = (index as unknown as { cache: { size: number; get(k: string): unknown } }).cache;
  for (let i = 0; i < 100; i += 3) await index.search(`w${i}`);
  await index.search('common', { limit: 100 });
  assert.ok(cache.size <= budget, `${cache.size}`);
  assert.equal((await index.search('seven', { limit: 100 })).results.length, 14);
  const before = index.manifest.segments.map(s => s.path);
  assert.ok(before.some(p => cache.get(`${p}/t0.bin`) != null));
  // merge the two segments into one
  add(50);
  add(50);
  await index.reload();
  assert.ok(before.every(p => !index.manifest.segments.some(s => s.path === p)));
  assert.ok(before.every(p => cache.get(`${p}/t0.bin`) == null));
  assert.equal((await index.search('seven', { limit: 100 })).results.length, 28);

  indexer.close();
});

test('segments are rewritten when mostly obsolete, or all of them on purge', async () => {
  const dir = tmpDir('purge');
  const out = path.join(dir, 'out');
  const indexer = new Indexer(path.join(dir, 'state.db'), out, { recentMaxDocs: 10, activeMaxDocs: 20 });
  const docs: InputDoc[] = [];
  for (let i = 0; i < 40; i++) docs.push({ key: `k${i}`, ts: i, text: `doc${i} common` });
  indexer.upsert(docs);
  indexer.publish();
  // everything published, as text in some file (document buckets are deflated JSON)
  const published = () => {
    let all = '';
    for (const f of fs.readdirSync(out, { recursive: true }) as string[]) {
      const p = path.join(out, f);
      if (!fs.statSync(p).isFile()) continue;
      all += f.endsWith('.bin') ? zlib.inflateRawSync(fs.readFileSync(p)).toString('latin1') : fs.readFileSync(p, 'latin1');
    }
    return all;
  };
  assert.ok(published().includes('doc3 common'));

  // 10% obsolete: kept, with a dead list
  indexer.delete(['k1', 'k2', 'k3', 'k4']);
  let res = indexer.publish();
  assert.equal(res.rewritten, 0);
  assert.deepEqual(res.manifest.segments[0].dead, [1, 2, 3, 4]);
  assert.ok(published().includes('doc3 common'));
  // purge: rewritten without them
  res = indexer.publish({ purge: true });
  assert.equal(res.rewritten, 1);
  assert.deepEqual(res.manifest.segments.map(s => [s.docs, s.dead]), [[36, []]]);
  assert.ok(!published().includes('doc3 common'));

  // over 25% obsolete: rewritten
  indexer.upsert(Array.from({ length: 10 }, (_, i) => ({ key: `k${10 + i}`, ts: 10 + i, text: `edited${i} common` })));
  res = indexer.publish();
  assert.equal(res.rewritten, 1);
  assert.equal(res.flushed, true);
  assert.deepEqual(res.manifest.segments.map(s => s.dead), [[], []]);
  const index = await SearchIndex.open('mem:/', { fetch: fsFetch(out) });
  const all = await index.search('common', { limit: 100, order: 'oldest' });
  assert.deepEqual(all.results.map(r => r.id), [0, ...Array.from({ length: 35 }, (_, i) => i + 5)]);
  assert.equal((await index.search('edited3')).results[0].id, 13);
  indexer.close();
});
