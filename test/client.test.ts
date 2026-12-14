import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { Indexer, type InputDoc } from '../src/build/indexer.ts';
import { SearchIndex } from '../src/client/search.ts';
import type { FetchFn } from '../src/client/fetcher.ts';
import { fsFetch, tmpDir } from './helpers.ts';

// An index with every kind of file: segments with posting packs, a recent segment,
// a facet, and timestamp indexes.
function buildIndex(): string {
  const dir = tmpDir('client');
  const out = path.join(dir, 'out');
  const indexer = new Indexer(path.join(dir, 'state.db'), out, { recentMaxDocs: 100, inlineBytes: 0, bucketBits: 2 });
  const docs: InputDoc[] = [];
  for (let i = 0; i < 150; i++) docs.push({ key: String(i), ts: i * 86400_000, text: `common word${i % 10}`, facets: { author: `a${i % 3}` } });
  indexer.upsert(docs.slice(0, 100));
  indexer.publish();
  indexer.upsert(docs.slice(100));
  indexer.publish();
  indexer.close();
  return out;
}

// A fetch which holds requests matching `gate` until released.
function gatedFetch(out: string, gate: RegExp) {
  const inner = fsFetch(out);
  let release!: () => void;
  const released = new Promise<void>(res => (release = res));
  let onStart!: () => void;
  const started = new Promise<void>(res => (onStart = res));
  const urls: string[] = [];
  const fetch: FetchFn = async (url, init) => {
    urls.push(url);
    if (gate.test(url)) {
      onStart();
      await released;
    }
    return inner(url, init);
  };
  return { fetch, started, release, urls };
}

test('a search aborted while waiting for any kind of file rejects with the reason', async () => {
  const out = buildIndex();
  const cases: [string, RegExp][] = [
    ['common', /\/t\d+\.bin$/], // dictionary
    ['common word3', /\/p\d+\.bin$/], // postings
    ['word3', /\/d[0-9a-z]+\.bin$/], // documents
    ['word3', /recent\.json/], // recent segment
    ['common after:1970-02-01', /\/ts\.bin$/], // timestamp index
    ['author:a1', /facets\/author\.json/], // facet values
  ];
  for (const [query, gate] of cases) {
    const g = gatedFetch(out, gate);
    // (open doesn't wait for the recent segment, so this works for it too)
    const index = await SearchIndex.open('mem:/', { fetch: g.fetch });
    const ac = new AbortController();
    const search = index.search(query, { signal: ac.signal });
    await g.started;
    // let the stage's other requests start, then abort
    await new Promise(res => setTimeout(res, 5));
    ac.abort(new Error(`aborted at ${gate}`));
    const requested = g.urls.length;
    g.release();
    await assert.rejects(search, (e: Error) => e.message === `aborted at ${gate}`, `${query} ${gate}`);
    // nothing after the stage was requested
    assert.equal(g.urls.length, requested, `${query} ${gate}: ${g.urls.slice(requested)}`);
    // and the same search, not aborted, works
    assert.ok((await index.search(query)).results.length > 0, `${query} ${gate}`);
  }
});

test('a search aborted before it starts rejects, even if it would need no requests', async () => {
  const out = buildIndex();
  const index = await SearchIndex.open('mem:/', { fetch: fsFetch(out) });
  await index.search('common');
  const ac = new AbortController();
  ac.abort(new Error('superseded'));
  await assert.rejects(index.search('common', { signal: ac.signal }), /superseded/);
  await assert.rejects(index.search('nonexistentword', { signal: ac.signal }), /superseded/);
});

test('invalid client options are rejected', async () => {
  const out = buildIndex();
  await assert.rejects(SearchIndex.open('mem:/', { fetch: fsFetch(out), maxConcurrent: 0 }), RangeError);
  await assert.rejects(SearchIndex.open('mem:/', { fetch: fsFetch(out), maxConcurrent: 1.5 }), RangeError);
  await assert.rejects(SearchIndex.open('mem:/', { fetch: fsFetch(out), cacheBytes: -1 }), RangeError);
  const index = await SearchIndex.open('mem:/', { fetch: fsFetch(out), maxConcurrent: 1, cacheBytes: 0, logLimit: Infinity });
  await assert.rejects(index.search('common', { limit: 0 }), RangeError);
  await assert.rejects(index.search('common', { limit: NaN }), RangeError);
  await assert.rejects(index.search('common', { cursor: 1.5 }), RangeError);
  await assert.rejects(index.search('common', { order: 'sideways' as 'newest' }), RangeError);
  // with one request at a time and no cache, everything still works
  assert.equal((await index.search('common', { limit: 200 })).results.length, 150);
});

test('a client refuses an index in another format, before reading anything else', async () => {
  const out = buildIndex();
  const manifest = JSON.parse(fs.readFileSync(path.join(out, 'manifest.json'), 'utf8'));
  const index = await SearchIndex.open('mem:/', { fetch: fsFetch(out) });
  fs.writeFileSync(path.join(out, 'manifest.json'), JSON.stringify({ ...manifest, format: 99 }));
  const requested: string[] = [];
  const inner = fsFetch(out);
  await assert.rejects(
    SearchIndex.open('mem:/', { fetch: (url, init) => (requested.push(url), inner(url, init)) }),
    /format 99, but this client reads format 4/,
  );
  assert.deepEqual(requested, ['mem:/manifest.json']);
  // a client already open keeps working with what it has
  await assert.rejects(index.reload(), /format 99/);
  assert.equal(index.manifest.format, 4);
  assert.equal((await index.search('word3')).results.length, 15);
});

test('date filters skip all files of segments outside the requested dates', async () => {
  const dir = tmpDir('date-filter');
  const out = path.join(dir, 'out');
  using indexer = new Indexer(path.join(dir, 'state.db'), out, { recentMaxDocs: 2, activeMaxDocs: 2, inlineBytes: 0 });
  const day = 86400_000;
  // Separate upserts preserve arrival order, including the late arrival in the middle segment.
  for (const n of [0, 1, 3, 2, 4, 5, 6]) {
    indexer.upsert([{ ts: n * day, text: 'common word', facets: { author: 'alice' } }]);
    indexer.publish();
  }
  const index = await SearchIndex.open('mem:/', { fetch: fsFetch(out) });
  const [, middle] = index.manifest.segments;
  assert.deepEqual([middle.minTs, middle.maxTs], [2 * day, 3 * day]);
  const page = await index.search('"common word" author:alice after:1970-01-04 before:1970-01-05');
  assert.deepEqual(page.results.map(r => r.ts), [3 * day]);
  const files = index.fetcher.log.map(r => r.path).filter(p => p.startsWith('seg/'));
  assert.ok(files.includes(middle.path + '/ts.bin'));
  assert.ok(files.every(p => p.startsWith(middle.path + '/')), files.join(', '));

  // The recent segment still contributes when every indexed segment is out of range.
  const recent = await index.search('common during:1970-01-07');
  assert.deepEqual(recent.results.map(r => r.ts), [6 * day]);
  assert.equal(recent.stats.requests, 0);
});

test('an indexed pair replaces both word lists only in segments that index it', async () => {
  const dir = tmpDir('pairs');
  const out = path.join(dir, 'out');
  using indexer = new Indexer(path.join(dir, 'state.db'), out, {
    recentMaxDocs: 4, activeMaxDocs: 4, commonWords: 2, inlineBytes: 1, packBytes: 1,
  });
  // Only the pair fits inline in the first segment. In the second, neither word is common.
  for (const texts of [['red fox', ...Array(30).fill('fox red')], ['red fox', 'blue sky', 'blue sky', 'blue sky']]) {
    indexer.upsert(texts.map(text => ({ text, ts: 1 })));
    indexer.publish();
  }
  const index = await SearchIndex.open('mem:/', { fetch: fsFetch(out) });
  const [first] = index.manifest.segments;
  const page = await index.search('"red fox" red');
  assert.deepEqual(page.results.map(r => r.id), [31, 0]);
  assert.ok(!index.requestLog().some(r => r.path.startsWith(first.path + '/p')));
  assert.deepEqual((await index.search('"red red"')).results, []);
});

test('newest ids fill the first page without a posting fetch, then continue into chunks', async () => {
  const dir = tmpDir('inline');
  const out = path.join(dir, 'out');
  using indexer = new Indexer(path.join(dir, 'state.db'), out, { recentMaxDocs: 60, inlineBytes: 0, chunkBytes: 8 });
  indexer.upsert(Array.from({ length: 60 }, (_, ts) => ({ key: String(ts), ts, text: 'example' })));
  indexer.publish();
  const index = await SearchIndex.open('mem:/', { fetch: fsFetch(out) });
  const postings = () => index.requestLog().filter(r => /\/p\d+\.bin$/.test(r.path));
  const ids = Array.from({ length: 60 }, (_, i) => 59 - i);
  const first = await index.search('example');
  assert.deepEqual(first.results.map(r => r.id), ids.slice(0, 25));
  assert.equal(postings().length, 0);
  const second = await index.search('example', { cursor: first.cursor });
  assert.deepEqual(second.results.map(r => r.id), ids.slice(25, 50));
  assert.ok(postings().length > 0);
  assert.deepEqual((await index.search('example', { order: 'oldest', limit: 60 })).results.map(r => r.id), ids.toReversed());

  indexer.delete(['59', '40']);
  indexer.publish();
  const fresh = await SearchIndex.open('mem:/', { fetch: fsFetch(out) });
  assert.deepEqual((await fresh.search('example')).results.map(r => r.id), ids.filter(id => id !== 59 && id !== 40).slice(0, 25));
});
