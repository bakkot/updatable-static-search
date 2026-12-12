import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';

import { SearchIndex } from '../src/client/search.ts';
import { fsFetch, tmpDir } from './helpers.ts';

const CLI = path.join(import.meta.dirname, '..', 'src', 'cli.ts');

test('cli applies upserts and deletions, then publishes', async () => {
  const dir = tmpDir('cli');
  const state = path.join(dir, 'state.db');
  const out = path.join(dir, 'out');
  const input = path.join(dir, 'in.jsonl');
  fs.writeFileSync(input, [
    { key: 'a', ts: 1, text: 'hello world', facets: { author: { value: '@x:example.org', aliases: ['x'] } }, payload: { n: 1 } },
    { key: 'b', ts: 2, text: 'hello there' },
    { delete: 'b' },
  ].map(x => JSON.stringify(x)).join('\n'));
  const res = JSON.parse(execFileSync(process.execPath, [CLI, '--state', state, '--out', out, '--option', 'recentMaxDocs=1', input], { encoding: 'utf8' }));
  assert.deepEqual(res, { added: 2, updated: 0, unchanged: 0, deleted: 1, flushed: true, merged: 0, rewritten: 0, segments: 1, recentDocs: false, removedFiles: 0 });
  const index = await SearchIndex.open('mem:/', { fetch: fsFetch(out) });
  const page = await index.search('hello author:x');
  assert.deepEqual(page.results.map(r => [r.text, r.payload]), [['hello world', { n: 1 }]]);
});

test('cli rejects bad arguments with a usage message, before touching the state', () => {
  const dir = tmpDir('cli-bad');
  const state = path.join(dir, 'state.db');
  const run = (...args: string[]) => spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', input: '' });
  for (const [args, re] of [
    [['--state', state, '--out', dir, '--option', 'recentMaxDocs=oops'], /recentMaxDocs must be a number/],
    [['--state', state, '--out', dir, '--option', 'mergeFactor=1'], /mergeFactor must be an integer from 2/],
    [['--state', state, '--out', dir, '--option', 'nonsense=1'], /unknown option nonsense/],
    [['--state', state, '--out', dir, '--option', 'recentMaxDocs'], /malformed option/],
    [['--state', state, '--out', dir, '--bogus'], /Unknown option '--bogus'/],
    [['--out', dir], /--state and --out are required/],
  ] as [string[], RegExp][]) {
    const r = run(...args);
    assert.equal(r.status, 1, args.join(' '));
    assert.match(r.stderr, re);
    assert.match(r.stderr, /usage: static-search/);
  }
  assert.ok(!fs.existsSync(state));
  assert.equal(run('--help').status, 0);
});
