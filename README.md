# updatable-static-search

Client-side search for large static sites with incremental updates, e.g. chatlogs. If you're fine rebuilding the whole index whenever something changes, you should probably use something like [Pagefind](https://pagefind.app/).

Built for [matrix-archive-bot](https://github.com/bakkot/matrix-archive-bot). On an archive of 1.08 million chat messages, the published index is 83 MB on disk. The first search downloads about 75 KB (7 KB of code, 12 KB to open the index and 56 KB for the query itself). Later searches in the same tab download about 40 KB each. That's typically 4 round trips for the first search and 2 for later ones, under half a second on a decent connection. A typical update pushes under 1 KB, though a merge can push several MB.

Requires Node 24+ to build (it uses `node:sqlite` and `using`); the client runs in any modern browser (it uses `fetch` and `DecompressionStream`).

**Warning**: vibecoded. I had a hand in the design but the code is almost pure LLM output, as is most of this readme. Sorry.

## Usage

```sh
npm install updatable-static-search
```

### Building and updating an index

```ts
import { Indexer } from 'updatable-static-search/build';

// takes the state database and the output directory
// if you don't use the `using` syntax, you must manually call `indexer.close()` when you're done with it
using indexer = new Indexer('state/search.db', 'site/search');
indexer.upsert([
  {
    // key is unique within the index; used to edit or delete it later
    // if omitted, a random key is generated
    key: '$event-id',
    ts: 1796740455565,           // ms since the epoch
    text: 'Array.prototype.at is stage 4',
    // searchable by `author:@bakkot:matrix.org` (or `author:bakkot`, with the alias below); optional
    facets: { author: '@bakkot:matrix.org' },
    // not searchable: anything JSON, returned with each result, for displaying it; optional
    payload: { url: '2026-12-01#L42' },
  },
]);
// other names to search for a facet value by
indexer.setAliases('author', '@bakkot:matrix.org', ['bakkot']);
indexer.delete(['$other-event-id']);
indexer.publish();   // writes a new version of site/search/ to disk
```

Keep the SQLite database between builds, outside the output directory.

The `Indexer` constructor takes an optional third argument of tuning options, such as how many new documents to collect before indexing them (see `IndexerOptions`). The defaults should suit most uses.

`facets` is for filtering: an object whose keys are facet names (here `author`) and whose values are the document's value for that facet, or an array of values if it has several (a message in several channels, say). A query `name:x` matches the documents with a matching value (or alias for that value, see below) for facet `name`; if no value or alias matches exactly, it matches values or aliases that start with `x`. To resolve queries involving a facet the client downloads and caches the list of all of that facet's values and their aliases, so facets should be used for things with a modest number of distinct values, like authors or channel names. Facet names must match `[a-z][a-z0-9_]*` and cannot be `before`, `during`, or `after`.

Aliases are other names for a facet value, for example the display names associated with a stable user identifier. `setAliases(facet, value, aliases)` replaces a value's aliases; if you just want to add one, look up current aliases with `getAliases(facet, value)` and then append and set.

`payload` is for values that are not searchable but should be associated with each result (a link to the message, say). Results also include the document's facet values (without aliases).

Upserting a document whose key already exists replaces that document, or does nothing if it's unchanged, and a publish with nothing new does nothing. Upserting a document without a key creates a new one.

**Deleted or edited text can remain in public files** even after it disappears from search results. To remove obsolete versions immediately, use `publish({ purge: true })` and sync deletions. Git history and caches may still contain copies.

### Publishing

The first time you `.publish()` (or if the output directory has been deleted) it will write the whole index to the output directory. Subsequent calls will do nothing if there have been no changes; with changes, a few small files are rewritten and sometimes directories under `seg/` are added or removed. To deploy, sync the whole directory, deletions included (e.g. commit with `git add -A` and push). If the upload isn't atomic, upload `manifest.json` last. Files under `seg/` never change (although they may be deleted), so they can be cached indefinitely.

The browser appends `?v=<version>` to requests for `recent.json` and the facet files so each version gets a distinct URL in the browser cache. Your host must serve the file at the requested path even with the query string attached.

`.publish()` may remove anything else in the output directory, so don't put your own stuff there.

### Searching

Copy `node_modules/updatable-static-search/dist/search-client.min.js` to your site and import it (or, if your site is built with a bundler, import `updatable-static-search/client`). Open the index at the URL where you published the output directory:

```js
import { SearchIndex } from './search-client.min.js';

const index = await SearchIndex.open('./search/');
const query = 'author:bakkot "array prototype" after:2024';
let cursor = null;
do {
  const page = await index.search(query, { order: 'newest', limit: 25, cursor });
  for (const r of page.results) console.log(r.ts, r.text, r.payload);
  cursor = page.cursor;
  // the last page has a null cursor
  // it is possible for the last page to be empty
} while (cursor !== null);
```

Results are ordered by when documents were first added (by timestamp within each `upsert`).

`search` also takes a `signal` (an `AbortSignal`), to cancel a search that's no longer wanted. `SearchIndex.open` takes `cacheBytes`, roughly how much memory to use for caching (default 64 MB), and `maxConcurrent`, how many requests to have in flight at once (default 32). An invalid query throws a `QueryError`.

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

All parts must match. Matching ignores case, accents on Latin, Greek and Cyrillic letters, and punctuation around words. Chinese and Japanese text isn't split into words, so a search finds only whole runs of characters between spaces or punctuation.

To pick up updates in a long-lived tab, call `await index.reload()`. If you change index formats (i.e. update the library to a new major), you will need to update the client too.

## Design

The browser does all the searching. The server just serves files. The indexer gives each message a numeric **id**. For each word, it builds a list of the ids of messages containing that word. The browser can use these lists to search a million messages without downloading them all.

A new message could change dozens of those lists. To keep updates small, the indexer collects messages in batches called **segments**: one small **recent segment** of the most recent messages, plus **indexed segments** for older batches, with per-segment word lists.

### How the browser finds a page of results

Suppose we want the three newest messages containing both `array` and `prototype`. Here's a worked example with an empty cache.

```js
const index = await SearchIndex.open('./search/');
const page = await index.search('array prototype', { limit: 3 });
```

**1. Find the segments.** The browser requests the **manifest** (`manifest.json`). Suppose it lists three indexed segments (we'll call their directories `A`, `B` and `C`) and a recent segment. The browser starts downloading `recent.json`, which contains the messages in the recent segment.

**2. Decide which dictionary files to fetch.** Each indexed segment has a **dictionary** with an entry for every distinct word in its messages. The dictionary is split alphabetically across small files. The manifest gives the boundaries between them. The browser searches A, B and C in parallel. Let's follow A. Suppose the manifest gives these starting points for A's dictionary files, numbered from zero.

```
""  ap  b  d  g  j  m  o  pr  s
```

In A, `array` falls between `ap` and `b`, so the browser requests `A/t1.bin`. Likewise, `prototype` falls between `pr` and `s`, so it requests `A/t8.bin`. The browser can request both files at once.

**3. Use the dictionary entries to decide which lists to fetch.** `A/t1.bin` has an entry for each word in its range telling us about the messages within this segment containing that word. Short lists of message ids fit in the entry itself. For longer lists, the entry holds the newest 25 ids so a single-word search can often fill its first page immediately. The remaining ids are split into **chunks** in separate files. The entry gives the location and id range of each chunk.

Suppose the entry for `prototype` in `A/t8.bin` lists just three ids, 38,000, 37,500 and 37,000. These are the only messages in A that contain `prototype`. To find the matches in A, the browser needs to check which of these three messages also contain `array`.

Suppose further that the entry for `array` in `A/t1.bin` lists 25 ids above 39,999 and points to two chunks for the rest, where the chunk in `A/p0.bin` lists the ids of messages between 20,000 and 39,999 that contain `array` and the chunk in `A/p1.bin` does the same for ids 0–19,999.

All three ids from the `prototype` list fall in the first range, so the browser only needs to fetch `A/p0.bin`.

**4. Decide which messages to fetch.** Suppose the browser finds 38,000 and 37,000 on the `array` list in `A/p0.bin`, but not 37,500. We already know all three messages contain `prototype`, so 38,000 and 37,000 are the two matches in A.

Suppose the same process finds one match in B (55,000) and none in C. Scanning `recent.json` turns up one more match (70,000). The browser puts all four matches in order, newest first, and only needs the first three for this page.

Each indexed segment stores the messages themselves in files alongside its dictionary and lists of ids. For example, the browser found id 38,000 on both lists in A, so it fetches the message from A. Messages are packed into larger files; it derives the filename of the file containing a given message from the message id and the number of ids per file given in the manifest.

| Id, newest first | What the browser does |
|---|---|
| 70,000 | Use the message already in `recent.json`. |
| 55,000 | Fetch `B/dnv.bin` to get the message. |
| 38,000 | Fetch `A/dgh.bin` to get the message. |
| 37,000 | Leave it for the next page. |

The browser fetches the two files in parallel and checks the messages against the full query. (In this case no further checks are needed, but for queries such as phrases it needs needs to do more filtering.) Both pass, so it returns the first three messages with 38,000 as the cursor. Asking for the next page resumes below 38,000 and fetches `A/dg2.bin` for message 37,000.

In this example, the first page took **12 requests** and transferred **about 89 KB**, using illustrative compressed sizes. After fetching the manifest (1 KB), the browser made 11 more requests in three rounds. It fetched six dictionary files (42 KB total) in parallel with `recent.json` (14 KB), then two files containing chunks of the lists (26 KB total), then two files containing the messages themselves (6 KB total).

### Searching for phrases

Lots of messages might contain both `spec` and `the`, but very few contain the phrase `"spec the"`. The lists for the individual words don't tell us whether the words appear next to each other in that order. Downloading every message containing both words to check would be expensive.

An ordered pair of adjacent words is called a **bigram**. Each indexed segment picks up to 2,000 of its most common words and builds a list of message ids for each bigram it encounters where both words are in that set. The browser can then look up `spec the` directly. This adds about 30% to the index.

### Edits and deletions

Suppose someone edits message 38,000 to remove the word `array`. The files in A never change, so the browser will still find 38,000 on both lists.

On the next publish, the indexer marks 38,000 as obsolete in A's entry in the manifest. The browser skips that copy. The edited message goes into the recent segment with the same id, so it keeps its place in result order for queries it still matches. Deleting an indexed message works the same way, except there's no new copy.

### Publishing and merging segments

The indexer keeps each current message and its segment in a local SQLite database. Publishing a new message typically changes just `recent.json` and `manifest.json`. Keeping `recent.json` at a fixed path with one message per line lets Git compress each version against the previous one.

By default, once the recent segment reaches 1,000 documents or 128 KB, the indexer turns it into an indexed segment.

To keep the number of dictionaries small, the indexer merges each new small segment with the previous one until the combined segment reaches 250,000 documents (`activeMaxDocs`). The next small segment starts a fresh batch. A large initial import can go straight into a single large segment.

Larger segments merge in groups of four (`mergeFactor`) within each size range. By default the first range covers 250,000 to just under 1 million documents, the next covers 1 million to just under 4 million, and so on.

A merge drops obsolete copies. The indexer also rewrites an individual segment when more than a quarter of its documents are obsolete (`maxDeadFraction`). To remove obsolete copies immediately, use `publish({ purge: true })` and sync deletions.

For details of the files on disk, see [the index format](src/format.ts).

## Comparison to FTS5 + sql.js-httpvfs

matrix-archive-bot originally used one SQLite FTS5 database per room, queried from the browser with sql.js-httpvfs and range requests. We timed the first page of results for 39 queries in headless Chrome at 40 ms latency and 10 Mbit/s.

| | FTS5 + sql.js-httpvfs | updatable-static-search |
|---|---|---|
| Index size, all 35 rooms (1,266,755 messages) | 447.5 MB | 104.5 MB |
| Median time, index already open | 1.75 s | 0.12 s |
| Median rounds of requests, index already open | 38 | 2 |
| Median time, empty cache | 3.30 s | 0.22 s |
| Median download, empty cache | 1,652 KiB | 57 KiB |
| Slowest query, empty cache | over 60 s | 0.31 s |
| Median Git thin pack (85 five-minute batches, excluding commit metadata) | 16,695 bytes | 764 bytes |

## Contributing

```sh
npm ci
npm run typecheck
npm run test
npm run test:dist
```

## License

MIT
