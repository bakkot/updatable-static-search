# static-search

Client-side search for large static sites with incremental updates, e.g. chatlogs. If you're fine
rebuilding the whole index whenever something changes, you should probably use something like
[Pagefind](https://pagefind.app/).

Built for [matrix-archive-bot](https://github.com/bakkot/matrix-archive-bot). On an archive of 1.08
million chat messages, the published index is 83 MB and a typical query takes 3 round trips once the
manifest is loaded (0.15–0.3 s at 40 ms latency). In a busy room updated every five minutes, a
typical update, published with git, pushes under 1 KB.

Requires Node 24+ to build (it uses `node:sqlite`, `using`, and runs TypeScript directly); the
client runs in any modern browser (it uses `fetch` and `DecompressionStream`).

## Usage

The package isn't published. From a checkout:

```sh
npm ci
npm run build   # dist/: the indexer, client and CLI as JS with type declarations,
                # and dist/search-client.min.js, the client as one ES module for browsers
```

State for the index is maintained in a sqlite db that does not need to be published, from which the
published index files are derived. You upload the index files and point the client's search script
at that directory.

### Building and updating an index

```ts
import { Indexer } from 'static-search/build';

// takes the state database and the output directory
// if you don't use the `using` syntax, you must manually call `indexer.close()` when you're done
// with it
using indexer = new Indexer('state/search.db', 'site/search');
indexer.upsert([
  {
    // key is unique within the index; used to edit or delete it later
    // if omitted, a random key is generated
    key: '$event-id',
    ts: 1796740455565,           // ms since the epoch
    text: 'Array.prototype.at is stage 4',
    // searchable by `author:bakkot` (or `author:@bakkot:matrix.org`); optional
    facets: { author: { value: '@bakkot:matrix.org', aliases: ['bakkot'] } },
    // not searchable: anything JSON, returned with each result, for displaying it; optional
    payload: { url: '2026-12-01#L42' },
  },
]);
indexer.delete(['$other-event-id']);
indexer.publish();   // writes a new version of site/search/ to disk
```

The `Indexer` constructor takes an optional third argument of tuning options, such as how many new
documents to collect before indexing them (see `IndexerOptions`). The defaults should suit most
uses.

`facets` is for filtering: an object whose keys are facet names (here `author`) and whose values are
the document's value for that facet, or an array of several. A query `name:x` keeps the documents
with a matching value for facet `name`. Each value is either a string, or `{ value, aliases }`: a
query matches a value by the value itself or any of its aliases (an exact match if there is one,
otherwise by prefix), so the value can be a stable id (`@bakkot:matrix.org`) while people search by
name (`author:bakkot`). Facet names are lowercase letters, digits and `_`, starting with a letter
(`after`, `before` and `during` are reserved for dates). To resolve queries involving a facet the
client downloads and caches the list of all of that facet's values and their aliases, so facets suit
things with a modest number of distinct values, like authors or channel names.

`payload` is for display: it isn't indexed or searched, just stored and handed back with each result
(a link to the message, say). Results also include the document's facet values (without aliases).

Call `upsert`/`delete`/`publish` as often as you like. Upserting a document whose key already exists
replaces that document, or does nothing if it's unchanged, and a publish with nothing new does
nothing. A document without a key is always added as a new one, so if you may add the same document
again (re-reading a day's log, say), give it a stable key of your own (e.g. day and line number).

Edited and deleted documents stop matching at once, but their old text stays in published segment
files until the segment is rewritten: when over a quarter of it is obsolete (`maxDeadFraction`),
when it is merged, or on `publish({ purge: true })` (`--purge`), which rewrites every segment
holding obsolete text. If you want to ensure deleted things become inaccessible you'll need to purge
(and also rewrite git history and any other caches, of course).

There is also a CLI, which reads `.jsonl` files (or stdin) whose lines are JSON objects in the
format expected by `upsert` or `{"delete": key}`, applies them, and publishes:

```sh
node src/cli.ts --state state/search.db --out site/search updates.jsonl    # in a checkout
static-search --state state/search.db --out site/search updates.jsonl      # once installed
```

### Publishing

The first time you `.publish()` it will write the whole index to the output directory. Subsequent
calls will do nothing if there have been no changes; with changes, a few small files are rewritten
and sometimes segment directories under `seg/` are added or removed. To deploy, sync the whole
directory, deletions included (e.g. commit with `git add -A` and push). If the upload isn't atomic,
upload `manifest.json` last. Files under `seg/` never change (although they may be deleted), so they
can be cached indefinitely.

`.publish()` may remove anything else in the output directory, so don't put your own stuff there.

### Searching

Copy `dist/search-client.min.js` to your site and import it (or, if your site is built with a
bundler, import `static-search/client`). Open the index at the URL where you published the output
directory:

```js
import { SearchIndex } from './search-client.min.js';

const index = await SearchIndex.open('./search/');
const query = 'author:bakkot "array prototype" after:2024';
const options = { order: 'newest', limit: 25 };
const page = await index.search(query, options);
for (const r of page.results) console.log(r.ts, r.text, r.payload);
if (page.cursor !== null) {
  // the next page: the same query and order, and the cursor as returned
  const next = await index.search(query, { ...options, cursor: page.cursor });
  // (a full page always has a cursor, so the next page may be empty)
}
```

Results come in the order documents were first added (by timestamp, among documents added in the
same `upsert` call).

To get the next page, pass the previous page's `cursor` along with the same query and options.
Documents added in between don't shift the pages.

`search` also takes a `signal` (an `AbortSignal`), to abandon a search that's no longer wanted.
`SearchIndex.open` takes `cacheBytes`, roughly how much memory to use for caching (default 64 MB),
and `maxConcurrent`, how many requests to have in flight at once (default 32). An invalid query
throws a `QueryError`.

Query syntax:

| | |
|---|---|
| `word` | documents containing the word |
| `two words` | documents containing both words, not necessarily in sequence |
| `"a phrase"` | the words in sequence |
| `Array.prototype.at`, `don't` | a word with punctuation inside it is a phrase: the same as `"Array prototype at"` |
| `decorat*` | words starting with `decorat` (at least 3 characters); also `"a phr"*` |
| `author:bakkot` | documents with that facet value, matched by value, alias or prefix |
| `after:2024-01`, `before:2024`, `during:2024-03-05`, `after:2024-03-05T14:30` | timestamp filters (UTC) |

All parts must match. Matching ignores case, accents on Latin, Greek and Cyrillic letters, and
punctuation around words. Chinese and Japanese text isn't split into words, so a search finds only
whole runs of characters between spaces or punctuation.

If the index is republished while someone is searching it, the client picks up the new version by
itself. After upgrading this library, rebuild indexes and update the client together: a client
refuses an index in a format it doesn't know.

## Design

### Published layout

```
manifest.json          lists the segments, the recent segment's and facet files' versions
recent.json            the recent segment: the newest documents, and new versions of edited ones
                         however old, unindexed
facets/author.json     facet values and their aliases
seg/<hash>/            an immutable indexed segment:
  t<n>.bin               dictionary blocks
  p<n>.bin               posting packs
  d<bucket>.bin          document store: ids id>>6 == bucket (64 ids per bucket by default)
  ts.bin                 timestamp range of each group of 1024 ids (by default)
```

All `.bin` files are deflate-compressed (`DecompressionStream` decompresses them in the browser).

**Dictionary.** Each segment's terms, sorted and front-coded, in ~8 KB blocks. The manifest records
where each block starts, so looking up a term takes one fetch per segment, and all lookups happen in
parallel. An entry holds the term's document count and either its postings, if they're small (as
most are), or a list of posting chunks with their id ranges.

**Postings.** Document ids, newest first, as varint gaps, in ~8 KB chunks. Chunks of several terms
are packed into ~16 KB files. Facet values (`author:…`) are terms too.

**Pairs of common words.** Each segment also indexes every adjacent pair of its most common words
(up to 2000 of them) as a term. Without this, a rare phrase made of common words, like `"spec the"`,
could only be found by reading every document containing both words. With it, the client looks up
the pair directly. This adds about 30% to the index.

**Document store.** Each segment's documents (text, timestamp, facets and payload), 64 to a file,
grouped by id, so the client can tell from an id which file holds it.

### Evaluating a query

1. Look up every term in every segment's dictionary, all in parallel, along with anything else
   needed (the recent segment, a facet's values, timestamp indexes for date filters).
2. Walk through the matching ids in result order, a window at a time. Each window is bounded by
   postings of the rarest term, so its candidates are known exactly; other terms' postings are
   fetched only where they could contain a candidate. Windows grow as the search goes on.
3. Check candidates against the stored documents, in order, until the page is full. This is where
   phrases and dates are checked exactly.

Typically, once the manifest is loaded, that's three round trips: dictionary, postings (none for
rare terms, whose postings are in the dictionary) and documents.

### Updates

Updates work like a log-structured merge tree:

- New documents, and new versions of edited ones, go into the **recent segment**, `recent.json`:
  unindexed, one document per line, and rewritten on every publish. Because it keeps the same path,
  git stores each version as a small diff against the last, so a typical update pushes well under a
  kilobyte.
- When the recent segment reaches 1000 documents or 128 KB, it becomes an indexed segment, and when
  4 segments of similar size build up they're merged into one. So the big segments holding old
  documents are rarely rewritten.
- Editing or deleting a document in an indexed segment adds its id to that segment's list of
  obsolete ids in the manifest, which the client skips. The segment drops the old version when it's
  next rewritten.

The state database holds every document and records which segment each one is in.

## Comparison to FTS5 + sql.js-httpvfs

matrix-archive-bot's original search was an SQLite FTS5 database per room, queried in the browser by
SQLite compiled to wasm (sql.js-httpvfs) reading the database file with range requests. On the same
data, measured in headless Chrome at 40 ms latency and 10 Mbit/s:

| | FTS5 + sql.js-httpvfs | static-search |
|---|---|---|
| Size, all 35 rooms | 447.5 MB | 105.1 MB |
| Typical query, index already opened | 15–60 sequential requests, 0.7–2.7 s | 3 rounds of parallel requests, 0.15–0.3 s |
| Typical query, nothing loaded | 2.3–4.5 s (incl. 1.3 MB of wasm) | 0.25–0.4 s (incl. 16 KB of JS) |
| Slowest query tested | over 60 s | 0.5–0.6 s |
| Typical update push (5-minute batch, busy day) | 16.8 KB | 0.9 KB |

## Contributing

```sh
npm ci
npm run typecheck
npm run test
npm run test:dist
```
