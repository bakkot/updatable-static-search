import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { Indexer, parseOptionAssignments, validateIndexerOptions } from '../src/build/indexer.ts';
import { tmpDir } from './helpers.ts';

test('invalid indexer options are rejected at once, saving nothing', () => {
  const dir = tmpDir('opts');
  const state = path.join(dir, 'state.db');
  const out = path.join(dir, 'out');
  new Indexer(state, out, { mergeFactor: 3 }).close();
  for (const [opts, re] of [
    [{ mergeFactor: 1 }, /mergeFactor must be an integer from 2/],
    [{ mergeFactor: 2.5 }, /mergeFactor/],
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

test('option assignments from a command line', () => {
  assert.deepEqual(parseOptionAssignments(['recentMaxDocs=10', 'commonMinFraction=0.5']), { recentMaxDocs: 10, commonMinFraction: 0.5 });
  assert.throws(() => parseOptionAssignments(['recentMaxDocs=oops']), /recentMaxDocs must be a number, not "oops"/);
  assert.throws(() => parseOptionAssignments(['recentMaxDocs=']), /malformed/);
  assert.throws(() => parseOptionAssignments(['recentMaxDocs']), /malformed/);
  assert.throws(() => parseOptionAssignments(['toString=1']), /unknown option toString/);
  assert.throws(() => parseOptionAssignments(['mergeFactor=1']), /mergeFactor/);
});

test('documents without keys are always added; with keys, replaced', () => {
  const dir = tmpDir('keys');
  const ix = new Indexer(path.join(dir, 'state.db'), path.join(dir, 'out'));
  assert.deepEqual(ix.upsert([{ ts: 1, text: 'x' }]), { added: 1, updated: 0, unchanged: 0 });
  assert.deepEqual(ix.upsert([{ ts: 1, text: 'x' }]), { added: 1, updated: 0, unchanged: 0 });
  assert.deepEqual(ix.upsert([{ key: 'k', ts: 1, text: 'x' }]), { added: 1, updated: 0, unchanged: 0 });
  assert.deepEqual(ix.upsert([{ key: 'k', ts: 1, text: 'x' }]), { added: 0, updated: 0, unchanged: 1 });
  assert.deepEqual(ix.upsert([{ key: 'k', ts: 1, text: 'y' }]), { added: 0, updated: 1, unchanged: 0 });
  ix.close();
});

test('publishing refuses an output directory that lost segments the state database records', () => {
  const dir = tmpDir('missing');
  const state = path.join(dir, 'state.db');
  const out = path.join(dir, 'out');
  let ix = new Indexer(state, out, { recentMaxDocs: 2 });
  ix.upsert([{ key: 'a', ts: 1, text: 'one' }, { key: 'b', ts: 2, text: 'two' }]);
  assert.equal(ix.publish().flushed, true);
  ix.close();
  const manifest = fs.readFileSync(path.join(out, 'manifest.json'), 'utf8');
  fs.rmSync(out, { recursive: true });
  fs.mkdirSync(out);
  fs.writeFileSync(path.join(out, 'manifest.json'), manifest);
  ix = new Indexer(state, out);
  ix.upsert([{ key: 'c', ts: 3, text: 'three' }]);
  assert.throws(() => ix.publish(), /is missing from .*restore the output directory, or delete the state database/s);
  // nothing was published
  assert.equal(fs.readFileSync(path.join(out, 'manifest.json'), 'utf8'), manifest);
  ix.close();
});
