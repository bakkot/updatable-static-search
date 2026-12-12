import { SearchIndex } from '../../src/client/search.ts';

export async function open(base: string) {
  const idx = await SearchIndex.open(base);
  await idx.search('zzzzzzzz'); // the recent segment is loaded with the manifest
  return idx;
}

export async function query(idx: SearchIndex, q: string, order: 'newest' | 'oldest' = 'newest', cursor: number | null = null) {
  const page = await idx.search(q, { order, cursor });
  return { results: page.results.length, cursor: page.cursor, stats: page.stats };
}
