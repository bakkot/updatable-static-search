import { test } from 'node:test';
import assert from 'node:assert/strict';

import { ByteLru } from '../src/client/lru.ts';

test('ByteLru evicts least recently used entries over budget', () => {
  const c = new ByteLru<string>(10);
  c.set('a', 'A', 4);
  c.set('b', 'B', 4);
  assert.equal(c.get('a'), 'A'); // a is now more recent than b
  c.set('c', 'C', 4);
  assert.equal(c.get('b'), undefined);
  assert.equal(c.get('a'), 'A');
  assert.equal(c.get('c'), 'C');
  assert.equal(c.size, 8);
  // an entry bigger than the budget evicts everything, itself included
  c.set('d', 'D', 11);
  assert.equal(c.size, 0);
  assert.equal(c.get('a'), undefined);
});

test('ByteLru keeps entries without a size (in flight) until they get one', () => {
  const c = new ByteLru<string>(10);
  c.set('pending', 'P');
  c.set('a', 'A', 6);
  c.set('b', 'B', 6); // over budget: a goes, though pending is older
  assert.equal(c.get('a'), undefined);
  assert.equal(c.get('pending'), 'P');
  c.resize('pending', 'P', 5); // over budget again: b is now the least recently used
  assert.equal(c.get('b'), undefined);
  assert.equal(c.get('pending'), 'P');
  assert.equal(c.size, 5);
});

test('ByteLru ignores resizes and deletes for an entry that was replaced', () => {
  const c = new ByteLru<string>(100);
  c.set('k', 'old');
  c.set('k', 'new', 10);
  c.resize('k', 'old', 50);
  assert.equal(c.size, 10);
  c.delete('k', 'old');
  assert.equal(c.get('k'), 'new');
  c.delete('k', 'new');
  assert.equal(c.get('k'), undefined);
  assert.equal(c.size, 0);
});

test('ByteLru deleteWhere', () => {
  const c = new ByteLru<number>(100);
  for (const k of ['seg/a/t0', 'seg/a/t1', 'seg/b/t0']) c.set(k, 1, 1);
  c.deleteWhere(k => k.startsWith('seg/a/'));
  assert.equal(c.size, 1);
  assert.equal(c.get('seg/b/t0'), 1);
});
