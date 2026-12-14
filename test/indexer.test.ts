import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { Indexer, validateIndexerOptions, type InputDoc } from '../src/build/indexer.ts';
import { SearchIndex } from '../src/client/search.ts';
import { fsFetch, tmpDir } from './helpers.ts';

test('invalid indexer options are rejected at once, saving nothing', () => {
  const dir = tmpDir('opts');
  const state = path.join(dir, 'state.db');
  const out = path.join(dir, 'out');
  new Indexer(state, out, { mergeFactor: 3 }).close();
  for (const [opts, re] of [
    [{ mergeFactor: 1 }, /mergeFactor must be an integer from 2/],
    [{ mergeFactor: 2.5 }, /mergeFactor/],
    [{ activeMaxDocs: 0 }, /activeMaxDocs/],
    [{ recentMaxDocs: NaN }, /recentMaxDocs/],
    [{ recentMaxDocs: 0 }, /recentMaxDocs/],
    [{ commonMinFraction: 2 }, /commonMinFraction/],
    [{ maxDeadFraction: -0.1 }, /maxDeadFraction/],
    [{ bucketBits: 40 }, /bucketBits/],
    [{ nonsense: 1 }, /unknown option nonsense/],
  ] as [Record<string, number>, RegExp][]) {
    assert.throws(() => new Indexer(state, out, opts), (e: Error) => e instanceof RangeError && re.test(e.message), JSON.stringify(opts));
  }
  const ix = new Indexer(state, out);
  assert.equal(ix.opts.mergeFactor, 3);
  ix.close();
  // zero is fine where it means something
  new Indexer(state, out, { commonWords: 0, inlineBytes: 0, maxDeadFraction: 0 }).close();
  validateIndexerOptions({ commonWords: 0 });
});

test('documents without keys get random ones; with keys, are replaced', () => {
  const dir = tmpDir('keys');
  using ix = new Indexer(path.join(dir, 'state.db'), path.join(dir, 'out'));
  const a = ix.upsert([{ ts: 1, text: 'x' }, { key: 'k', ts: 0, text: 'x' }]);
  assert.deepEqual({ ...a, keys: undefined }, { keys: undefined, added: 2, updated: 0, unchanged: 0 });
  // keys come back in the order given (not timestamp order)
  assert.equal(a.keys[1], 'k');
  assert.match(a.keys[0], /^[0-9a-f-]{36}$/);
  const b = ix.upsert([{ ts: 1, text: 'x' }]);
  assert.equal(b.added, 1);
  assert.notEqual(b.keys[0], a.keys[0]);
  assert.deepEqual(ix.upsert([{ key: 'k', ts: 0, text: 'x' }]), { keys: ['k'], added: 0, updated: 0, unchanged: 1 });
  assert.deepEqual(ix.upsert([{ key: 'k', ts: 0, text: 'y' }]), { keys: ['k'], added: 0, updated: 1, unchanged: 0 });
  // a made-up key works like any other
  assert.deepEqual(ix.upsert([{ key: a.keys[0], ts: 1, text: 'x' }]).unchanged, 1);
  assert.equal(ix.delete([a.keys[0], b.keys[0]]), 2);
});

// every file in a directory, with its contents
function snapshot(dir: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const f of (fs.readdirSync(dir, { recursive: true }) as string[]).sort()) {
    const p = path.join(dir, f);
    if (fs.statSync(p).isFile()) out.set(f, fs.readFileSync(p).toString('base64'));
  }
  return out;
}

test('the output directory is a function of the state database', async () => {
  const dir = tmpDir('pure');
  const state = path.join(dir, 'state.db');
  const out = path.join(dir, 'out');
  using ix = new Indexer(state, out, { recentMaxDocs: 5, activeMaxDocs: 10, mergeFactor: 2, maxDeadFraction: 0.5 });
  let ts = 0;
  const words = ['apple', 'banana', 'cherry', 'date'];
  let maxVersions = 0;
  let merges = 0;
  for (let round = 0; round < 12; round++) {
    const docs: InputDoc[] = [];
    for (let i = 0; i < 4; i++, ts++) {
      docs.push({ key: `k${ts}`, ts, text: `${words[ts % 4]} ${ts}`, facets: { author: `a${ts % 3}` } });
    }
    // edits and deletions of older documents, whose old versions stay in segments for a while
    if (round > 2) docs.push({ key: `k${round}`, ts: round, text: `edited ${round}` });
    ix.upsert(docs);
    // aliases, including for values with no documents yet
    ix.setAliases('author', `a${round % 5}`, round % 4 === 0 ? [] : [`name${round}`, `n${round % 2}`]);
    if (round > 3) ix.delete([`k${round + 7}`]);
    merges += ix.publish({ purge: round === 9 }).merged;
    maxVersions = Math.max(maxVersions, (ix.db.prepare('select count(*) as n from versions').get() as { n: number }).n);
    const before = snapshot(out);
    // publishing again changes nothing
    const again = ix.publish();
    assert.deepEqual(again.removedFiles, []);
    assert.deepEqual(snapshot(out), before, `round ${round}: republished`);
    // and a deleted output directory is recreated exactly
    fs.rmSync(out, { recursive: true });
    ix.publish();
    assert.deepEqual(snapshot(out), before, `round ${round}: recreated`);
  }
  assert.ok(maxVersions > 0 && merges > 0, `${maxVersions} ${merges}`);
  const index = await SearchIndex.open('mem:/', { fetch: fsFetch(out) });
  assert.deepEqual((await index.search('edited')).results.length, 9);
  // old versions are kept only while a segment holds them
  ix.publish({ purge: true });
  assert.equal((ix.db.prepare('select count(*) as n from versions').get() as { n: number }).n, 0);
});

test('an option given as undefined keeps the saved value', async () => {
  const dir = tmpDir('undef');
  const state = path.join(dir, 'state.db');
  const out = path.join(dir, 'out');
  let ix = new Indexer(state, out, { bucketBits: 2, recentMaxDocs: 2 });
  ix.upsert([{ key: 'a', ts: 1, text: 'one' }, { key: 'b', ts: 2, text: 'two' }]);
  ix.publish();
  ix.close();
  ix = new Indexer(state, out, { bucketBits: undefined, tsGroupBits: undefined, recentMaxDocs: undefined, mergeFactor: undefined });
  assert.equal(ix.opts.bucketBits, 2);
  assert.equal(ix.opts.recentMaxDocs, 2);
  assert.equal(ix.opts.mergeFactor, 4);
  ix.upsert([{ key: 'c', ts: 3, text: 'three' }, { key: 'd', ts: 4, text: 'four' }]);
  assert.equal(ix.publish().manifest.bucketBits, 2);
  ix.close();
  const index = await SearchIndex.open('mem:/', { fetch: fsFetch(out) });
  assert.deepEqual((await index.search('one')).results.map(r => r.text), ['one']);
  assert.deepEqual((await index.search('three')).results.map(r => r.text), ['three']);
  // and on a new index, undefined means the default
  const fresh = new Indexer(path.join(dir, 'fresh.db'), path.join(dir, 'fresh'), { bucketBits: undefined });
  assert.equal(fresh.opts.bucketBits, 6);
  fresh.close();
  // the merged options must all have values
  assert.throws(() => validateIndexerOptions({ bucketBits: 6 }, true), /has no value/);
});

test('an indexer is disposable, and closing twice is harmless', () => {
  assert.equal(Indexer.prototype[Symbol.dispose], Indexer.prototype.close);
  const dir = tmpDir('dispose');
  let outer: Indexer;
  {
    using ix = new Indexer(path.join(dir, 'state.db'), path.join(dir, 'out'));
    outer = ix;
    ix.upsert([{ key: 'a', ts: 1, text: 'one' }]);
    ix.publish();
    assert.ok(ix.db.isOpen);
  }
  assert.ok(!outer.db.isOpen);
  outer.close();
  // the database can be opened again
  using again = new Indexer(path.join(dir, 'state.db'), path.join(dir, 'out'));
  assert.equal(again.upsert([{ key: 'a', ts: 1, text: 'one' }]).unchanged, 1);
});

test('a publish with nothing to do does nothing, unless the output is damaged or the options changed', () => {
  const dir = tmpDir('noop');
  const state = path.join(dir, 'state.db');
  const out = path.join(dir, 'out');
  {
    using ix = new Indexer(state, out, { recentMaxDocs: 10 });
    ix.upsert([1, 2, 3].map(i => ({ key: `k${i}`, ts: i, text: `doc ${i}` })));
    ix.publish();
    const manifest = path.join(out, 'manifest.json');
    fs.utimesSync(manifest, 0, 0);
    // unchanged documents, and deletions of nothing, aren't changes
    ix.upsert([{ key: 'k1', ts: 1, text: 'doc 1' }]);
    ix.delete(['nonexistent']);
    assert.deepEqual(ix.publish().removedFiles, []);
    assert.equal(fs.statSync(manifest).mtimeMs, 0, 'not rewritten');
    // a damaged output directory is repaired
    fs.rmSync(path.join(out, 'recent.json'));
    ix.publish();
    assert.ok(fs.existsSync(path.join(out, 'recent.json')));
  }
  // new options can mean a flush
  using ix = new Indexer(state, out, { recentMaxDocs: 2 });
  assert.equal(ix.publish().flushed, true);
});

test('a new segment identical to a recorded one replaces it', async () => {
  // an edit reverted before the next publish replaces every member with an identical version
  const dir = tmpDir('same-revert');
  const out = path.join(dir, 'out');
  using ix = new Indexer(path.join(dir, 'state.db'), out, { recentMaxDocs: 1 });
  ix.upsert([{ key: 'a', ts: 1, text: 'original' }]);
  ix.publish();
  ix.upsert([{ key: 'a', ts: 1, text: 'edited' }]);
  ix.upsert([{ key: 'a', ts: 1, text: 'original' }]);
  ix.publish();
  const index = await SearchIndex.open('mem:/', { fetch: fsFetch(out) });
  assert.deepEqual((await index.search('original')).results.map(r => r.id), [0]);
  assert.deepEqual((await index.search('edited')).results, []);
  assert.deepEqual(index.manifest.segments.map(s => s.dead), [[]]);
  const before = snapshot(out);
  fs.rmSync(out, { recursive: true });
  ix.publish();
  assert.deepEqual(snapshot(out), before);
});

test('small flushes grow one active segment and larger segments merge in size tiers', () => {
  const dir = tmpDir('tiers');
  using ix = new Indexer(path.join(dir, 'state.db'), path.join(dir, 'out'), { recentMaxDocs: 2, activeMaxDocs: 6 });
  let ts = 0;
  const add = (n: number) => {
    ix.upsert(Array.from({ length: n }, () => ({ key: String(ts), ts: ts++, text: 'message' })));
    return ix.publish().manifest.segments.map(s => s.docs);
  };
  assert.deepEqual(add(2), [2]);
  assert.deepEqual(add(2), [4]);
  assert.deepEqual(add(2), [6]);
  ix.delete(['0']); // a dead id doesn't reopen the first segment
  assert.deepEqual(add(2), [6, 2]);
  assert.deepEqual(add(5), [6, 7]);
  assert.deepEqual(add(6), [6, 7, 6]);
  assert.deepEqual(add(6), [24]); // four merged, dropping the deleted document
  assert.deepEqual(add(6), [24, 6]);
  assert.deepEqual(add(24), [24, 6, 24]);
  assert.deepEqual(add(24), [24, 6, 24, 24]);
  assert.deepEqual(add(24), [96, 6]);
});

test('a bulk import stays intact while subsequent small flushes merge', () => {
  const dir = tmpDir('bulk');
  using ix = new Indexer(path.join(dir, 'state.db'), path.join(dir, 'out'), {
    recentMaxDocs: 1, activeMaxDocs: 4, mergeFactor: 3,
  });
  const add = (n: number) => {
    ix.upsert(Array.from({ length: n }, () => ({ ts: 1, text: 'message' })));
    return ix.publish().manifest.segments;
  };
  const [bulk] = add(100);
  add(1);
  assert.deepEqual(add(1).map(s => s.docs), [100, 2]);
  assert.deepEqual(add(2).map(s => s.docs), [100, 4]);
  assert.deepEqual(add(4).map(s => s.docs), [100, 4, 4]);
  const segments = add(4);
  assert.deepEqual(segments.map(s => s.docs), [100, 12]);
  assert.deepEqual(segments[0], bulk);
});
