// Smoke test of the built package (run with `npm run test:dist`, which builds it first): the public
// entry points, as a consumer imports them, and the README's example.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

import { Indexer } from 'static-search/build';
import { SearchIndex } from 'static-search/client';
import * as bundle from 'static-search/client.min.js';

const root = path.join(import.meta.dirname, '..', '..');

function fsFetch(dir) {
  return async url => {
    const file = path.join(dir, decodeURIComponent(new URL(url).pathname).replace(/^\/search\//, ''));
    return fs.existsSync(file) ? new Response(fs.readFileSync(file)) : new Response('not found', { status: 404 });
  };
}

test('the built package builds an index, and both client builds search it, page by page', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'static-search-dist-'));
  const out = path.join(dir, 'site', 'search');
  const indexer = new Indexer(path.join(dir, 'state', 'search.db'), out);
  try {
    const docs = [];
    for (let i = 0; i < 30; i++) {
      docs.push({
        key: `$event-${i}`,
        ts: Date.UTC(2024, 0, 1 + i),
        text: `Array.prototype.at is stage ${i}`,
        facets: { author: { value: '@bakkot:matrix.org', aliases: ['bakkot'] } },
        payload: { url: `2024-01-${i + 1}` },
      });
    }
    indexer.upsert(docs);
    indexer.publish();
  } finally {
    indexer.close();
  }

  for (const Client of [SearchIndex, bundle.SearchIndex]) {
    const index = await Client.open('https://example.invalid/search/', { fetch: fsFetch(out) });
    const query = 'author:bakkot "array prototype" after:2024';
    const options = { order: 'newest', limit: 25 };
    const page = await index.search(query, options);
    assert.equal(page.results.length, 25);
    assert.deepEqual(page.results[0].payload, { url: '2024-01-30' });
    assert.notEqual(page.cursor, null);
    const next = await index.search(query, { ...options, cursor: page.cursor });
    assert.equal(next.results.length, 5);
    assert.equal(next.cursor, null);
    // a full page has a cursor, and the page after it may be empty
    const exact = await index.search(query, { ...options, limit: 15, cursor: (await index.search(query, { ...options, limit: 15 })).cursor });
    assert.equal(exact.results.length, 15);
    assert.deepEqual((await index.search(query, { ...options, limit: 15, cursor: exact.cursor })).results, []);
  }
});

test('the built CLI', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'static-search-dist-cli-'));
  const input = path.join(dir, 'in.jsonl');
  fs.writeFileSync(input, JSON.stringify({ key: 'a', ts: 1, text: 'hello' }) + '\n');
  const res = JSON.parse(execFileSync(process.execPath, [path.join(root, 'dist', 'cli.js'), '--state', path.join(dir, 'state.db'), '--out', path.join(dir, 'out'), input], { encoding: 'utf8' }));
  assert.equal(res.added, 1);
  assert.ok(fs.existsSync(path.join(dir, 'out', 'manifest.json')));
});
