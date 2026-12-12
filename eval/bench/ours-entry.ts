import { SearchIndex } from '../../src/client/search.ts';

// warm: also wait for the recent segment, which is fetched as soon as the manifest arrives
export async function open(base: string, warm = true) {
  const idx = await SearchIndex.open(base);
  if (warm) await idx.search('zzzzzzzz');
  return idx;
}

export async function query(idx: SearchIndex, q: string, order: 'newest' | 'oldest' = 'newest', cursor: number | null = null) {
  const page = await idx.search(q, { order, cursor });
  return { results: page.results.length, cursor: page.cursor, stats: page.stats };
}
