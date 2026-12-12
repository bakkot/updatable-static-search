// Browser entry point: the client as an ES module.
export { SearchIndex, QueryError, NotFoundError } from './search.ts';
export type { SearchOptions, SearchPage, Result, SearchStats } from './search.ts';
export { tokenSpans } from '../tokenizer.ts';
