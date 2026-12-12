import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tokenize } from '../src/tokenizer.ts';
import { parseQuery, QueryError, timeRange, matches, resolveFacetValue } from '../src/query.ts';

test('tokenize splits on punctuation and folds', () => {
  assert.deepEqual(tokenize('Array.prototype.at'), ['array', 'prototype', 'at']);
  assert.deepEqual(tokenize("don't"), ['don', 't']);
  assert.deepEqual(tokenize('@user #tc39'), ['user', 'tc39']);
  assert.deepEqual(tokenize('Café ÉCOLE naïve ﬁne'), ['cafe', 'ecole', 'naive', 'fine']);
  assert.deepEqual(tokenize('ΟΔΟΣ οδος'), ['οδοσ', 'οδοσ']);
  assert.deepEqual(tokenize('日本語 テキスト'), ['日本語', 'テキスト']);
  assert.deepEqual(tokenize('emoji 🎉 here'), ['emoji', 'here']);
  // full case folding
  assert.deepEqual(tokenize('Straße STRASSE straße ẞ'), ['strasse', 'strasse', 'strasse', 'ss']);
  assert.deepEqual(tokenize('İstanbul ISTANBUL'), ['istanbul', 'istanbul']);
  assert.deepEqual(tokenize('Ὀδυσσεύς ΟΔΥΣΣΕΥΣ'), ['οδυσσευσ', 'οδυσσευσ']);
  assert.deepEqual(tokenize('Ёлка ёлка елка'), ['елка', 'елка', 'елка']);
  // marks that aren't accents are kept
  assert.deepEqual(tokenize('किताब कुत्ता'), ['किताब', 'कुत्ता']);
  assert.notDeepEqual(tokenize('が'), tokenize('か'));
  assert.deepEqual(tokenize('が'), tokenize('か\u3099'));
  assert.deepEqual(tokenize('ガ'), tokenize('ｶﾞ'));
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
  const facets = new Map();
  const doc = (text: string) => ({ ts: 0, tokens: tokenize(text), facets: {} });
  assert.ok(matches(dont, doc("I don't know"), facets));
  assert.ok(!matches(dont, doc("don know t"), facets));
  assert.ok(!matches(dont, doc("don"), facets));
});

test('prefixes, facets, dates', () => {
  const q = parseQuery('decorat* author:bakkot after:2020 before:2021-06', ['author']);
  assert.deepEqual(q.clauses, [{ token: 'decorat', prefix: true }]);
  assert.deepEqual(q.facets, [{ facet: 'author', value: 'bakkot' }]);
  assert.equal(q.after, Date.UTC(2020, 0, 1));
  assert.equal(q.before, Date.UTC(2021, 5, 1));
  assert.deepEqual(timeRange('2020-02'), [Date.UTC(2020, 1, 1), Date.UTC(2020, 2, 1)]);
  assert.deepEqual(timeRange('2020-12'), [Date.UTC(2020, 11, 1), Date.UTC(2021, 0, 1)]);
  assert.deepEqual(timeRange('2020-02-29'), [Date.UTC(2020, 1, 29), Date.UTC(2020, 2, 1)]);
  // years before 100 aren't taken as 19xx
  assert.deepEqual(timeRange('0099').map(t => new Date(t).getUTCFullYear()), [99, 100]);
  assert.equal(new Date(timeRange('0050-02')[0]).getUTCFullYear(), 50);
  assert.throws(() => timeRange('0100-02-29'), QueryError);
  assert.doesNotThrow(() => timeRange('0004-02-29'));
  assert.deepEqual(timeRange('2024-03-05T14'), [Date.UTC(2024, 2, 5, 14), Date.UTC(2024, 2, 5, 15)]);
  assert.deepEqual(timeRange('2024-03-05T23:59'), [Date.UTC(2024, 2, 5, 23, 59), Date.UTC(2024, 2, 6)]);
  assert.deepEqual(timeRange('2024-03-05T14:30:15Z'), [Date.UTC(2024, 2, 5, 14, 30, 15), Date.UTC(2024, 2, 5, 14, 30, 16)]);
  assert.deepEqual(timeRange('2024-03-05t14:30z'), timeRange('2024-03-05T14:30'));
  for (const bad of ['2021-02-29', '2024-13', '2024-03-05T24', '2024-03-05T14:60', '2024-03-05T14:30:60', '2024-03-05 14:30', '2024-03-05T', '2024-03-05T14:3', 'yesterday', '2024-03-05T14:30+01:00']) {
    assert.throws(() => timeRange(bad), QueryError, bad);
  }
  const q2 = parseQuery('spec after:2024-03-05T14:30 before:2024-03-05T15', ['author']);
  assert.equal(q2.after, Date.UTC(2024, 2, 5, 14, 30));
  assert.equal(q2.before, Date.UTC(2024, 2, 5, 15));
  assert.equal(parseQuery('spec during:2024-03-05T14').before, Date.UTC(2024, 2, 5, 15));
  assert.throws(() => parseQuery('de*'), QueryError);
  assert.throws(() => parseQuery('!!!'), QueryError);
  // unknown facet names are text
  assert.deepEqual(parseQuery('foo:bar', ['author']).phrases, [{ tokens: ['foo', 'bar'], prefixLast: false }]);
  assert.deepEqual(parseQuery('author:"Some Name"', ['author']).facets, [{ facet: 'author', value: 'Some Name' }]);
  assert.deepEqual(parseQuery('"array proto"*').phrases, [{ tokens: ['array', 'proto'], prefixLast: true }]);
  // facet names may have digits and underscores
  assert.deepEqual(parseQuery('user_id2:bob', ['user_id2']).facets, [{ facet: 'user_id2', value: 'bob' }]);
  assert.deepEqual(parseQuery('user_id2:bob', ['user_id2']).clauses, []);
});

test('facet value resolution', () => {
  const values: [string, string[]][] = [
    ['@bakkot:matrix.org', ['bakkot', 'Kevin Gibbons']],
    ['@bakkot2:matrix.org', ['bakkot2']],
    ['@nicolo-ribaudo:matrix.org', ['nicolo-ribaudo']],
  ];
  assert.deepEqual(resolveFacetValue(values, 'bakkot'), ['@bakkot:matrix.org']);
  assert.deepEqual(resolveFacetValue(values, 'bak'), ['@bakkot:matrix.org', '@bakkot2:matrix.org']);
  assert.deepEqual(resolveFacetValue(values, 'nicolo'), ['@nicolo-ribaudo:matrix.org']);
  assert.deepEqual(resolveFacetValue(values, 'kevin gibbons'), ['@bakkot:matrix.org']);
  assert.deepEqual(resolveFacetValue(values, 'nobody'), []);
});
