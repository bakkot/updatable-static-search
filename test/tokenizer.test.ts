import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tokenize } from '../src/tokenizer.ts';
import { parseQuery, QueryError, dateRange, matches, resolveFieldValue } from '../src/query.ts';

test('tokenize splits on punctuation and folds', () => {
  assert.deepEqual(tokenize('Array.prototype.at'), ['array', 'prototype', 'at']);
  assert.deepEqual(tokenize("don't"), ['don', 't']);
  assert.deepEqual(tokenize('@user #tc39'), ['user', 'tc39']);
  assert.deepEqual(tokenize('Café ÉCOLE naïve ﬁne'), ['cafe', 'ecole', 'naive', 'fine']);
  assert.deepEqual(tokenize('ΟΔΟΣ οδος'), ['οδοσ', 'οδοσ']);
  assert.deepEqual(tokenize('日本語 テキスト'), ['日本語', 'テキスト']);
  assert.deepEqual(tokenize('emoji 🎉 here'), ['emoji', 'here']);
  assert.deepEqual(tokenize('  '), []);
});

test('punctuated words are phrases', () => {
  const a = parseQuery('Array.prototype.at');
  const b = parseQuery('"Array prototype at"');
  assert.deepEqual(a, b);
  assert.deepEqual(a.phrases, [{ tokens: ['array', 'prototype', 'at'], prefixLast: false }]);
  assert.deepEqual(parseQuery('@user').clauses, [{ token: 'user', prefix: false }]);
  assert.deepEqual(parseQuery('#tc39').clauses, [{ token: 'tc39', prefix: false }]);
  const dont = parseQuery("don't");
  const fields = new Map();
  const doc = (text: string) => ({ ts: 0, tokens: tokenize(text), fields: {} });
  assert.ok(matches(dont, doc("I don't know"), fields));
  assert.ok(!matches(dont, doc("don know t"), fields));
  assert.ok(!matches(dont, doc("don"), fields));
});

test('prefixes, fields, dates', () => {
  const q = parseQuery('decorat* author:bakkot after:2020 before:2021-06', ['author']);
  assert.deepEqual(q.clauses, [{ token: 'decorat', prefix: true }]);
  assert.deepEqual(q.fields, [{ field: 'author', value: 'bakkot' }]);
  assert.equal(q.after, Date.UTC(2020, 0, 1));
  assert.equal(q.before, Date.UTC(2021, 5, 1));
  assert.deepEqual(dateRange('2020-02'), [Date.UTC(2020, 1, 1), Date.UTC(2020, 2, 1)]);
  assert.throws(() => parseQuery('de*'), QueryError);
  assert.throws(() => parseQuery('!!!'), QueryError);
  // unknown field names are text
  assert.deepEqual(parseQuery('foo:bar', ['author']).phrases, [{ tokens: ['foo', 'bar'], prefixLast: false }]);
  assert.deepEqual(parseQuery('author:"Some Name"', ['author']).fields, [{ field: 'author', value: 'Some Name' }]);
  assert.deepEqual(parseQuery('"array proto"*').phrases, [{ tokens: ['array', 'proto'], prefixLast: true }]);
  // field names may have digits and underscores
  assert.deepEqual(parseQuery('user_id2:bob', ['user_id2']).fields, [{ field: 'user_id2', value: 'bob' }]);
  assert.deepEqual(parseQuery('user_id2:bob', ['user_id2']).clauses, []);
});

test('field value resolution', () => {
  const values: [string, string[]][] = [
    ['@bakkot:matrix.org', ['bakkot', 'Kevin Gibbons']],
    ['@bakkot2:matrix.org', ['bakkot2']],
    ['@nicolo-ribaudo:matrix.org', ['nicolo-ribaudo']],
  ];
  assert.deepEqual(resolveFieldValue(values, 'bakkot'), ['@bakkot:matrix.org']);
  assert.deepEqual(resolveFieldValue(values, 'bak'), ['@bakkot:matrix.org', '@bakkot2:matrix.org']);
  assert.deepEqual(resolveFieldValue(values, 'nicolo'), ['@nicolo-ribaudo:matrix.org']);
  assert.deepEqual(resolveFieldValue(values, 'kevin gibbons'), ['@bakkot:matrix.org']);
  assert.deepEqual(resolveFieldValue(values, 'nobody'), []);
});
