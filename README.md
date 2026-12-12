# static-search

Full-text search over large, growing collections of short documents (chat messages, log lines, posts),
served as plain static files. A build tool keeps the index in a local SQLite database and publishes
it incrementally; a small browser client (14 KB minified, no wasm) answers queries by fetching only
the blocks it needs, mostly in parallel.

Built for [matrix-archive-bot](https://github.com/bakkot/matrix-archive-bot)'s chat archives, and
evaluated against its current FTS5 + sql.js-httpvfs setup on the same data. In brief: typical queries
take 3 round trips with the manifest cached (0.15–0.3 s at 40 ms latency, vs 15–60 sequential
requests and 0.7–2.7 s), the index is 23% of the size, a typical update pushes under 1 KB (vs
~17 KB), and results are identical. See
[EVALUATION.md](EVALUATION.md) for the numbers.

No runtime dependencies. Requires Node 23.6+ to build (it uses `node:sqlite` and runs TypeScript
directly); the client runs in any modern browser (it uses `fetch` and `DecompressionStream`).

## Usage

### Building and updating an index

```ts
import { Indexer } from 'static-search/build';

const indexer = new Indexer('state/search.db', 'site/search');
indexer.upsert([
  {
    key: '$event-id',            // identity in the source, to edit or delete it later; optional
    ts: 1796740455565,           // ms since the epoch
    text: 'Array.prototype.at is stage 4',
    fields: { author: { value: '@bakkot:matrix.org', aliases: ['bakkot'] } },
    payload: { url: '2026-12-01#L42' },   // anything JSON; returned with results
  },
]);
indexer.delete(['$other-event-id']);
indexer.publish();   // writes a new version of site/search/
```

Call `upsert`/`delete`/`publish` as often as you like: re-upserting an unchanged document is a no-op,
and a publish that changes nothing rewrites nothing but the manifest's timestamp. There is also a CLI
which reads JSON lines (`{"key":…, "ts":…, "text":…}` or `{"delete": key}`):

```sh
static-search --state state/search.db --out site/search updates.jsonl
```

Edited and deleted documents stop matching at once, but their old text stays in published segment
files until the segment is rewritten: when over a quarter of it is obsolete (`maxDeadFraction`), when
it is merged, or on `publish({ purge: true })` (`--purge`), which rewrites every segment holding
obsolete text. (Git history and caches keep old copies regardless.)

Documents are numbered in (timestamp, arrival) order: within a batch, by timestamp; each new
document gets the next id, and ids are never reused. Results are ordered by id. So a document which
arrives later than newer ones is placed after them, and an edit which changes a timestamp keeps the
document's place; date filters still use the real timestamps. The client sorts each page by
timestamp, so this only shows across page boundaries. This suits sources which arrive in roughly
chronological order, like a chat log; pagination returns every match exactly once either way.

Field names are lowercase letters, digits and `_`, starting with a letter (`after`, `before` and
`during` are reserved). A field's published values and aliases are those of live documents: an alias
goes away when the last document giving it is edited or deleted. A field stays known once published,
even with no values left, so `author:bob` never turns into a text search.

### Searching

```ts
import { SearchIndex } from 'static-search/client';

const index = await SearchIndex.open('https://example.com/search/');
const page = await index.search('author:bakkot "array prototype" after:2024', { order: 'newest', limit: 25 });
for (const r of page.results) console.log(r.ts, r.text, r.payload);
const next = await index.search('...', { cursor: page.cursor });   // the next page
```

`SearchIndex.open` takes `cacheBytes` (roughly how much memory to spend caching index files;
default 64 MB) and `logLimit` (how many requests to keep in `requestLog()`; default 1000). `search`
takes a `signal`, to abandon a search that's been superseded (e.g. as the user types): an aborted
search rejects with the signal's reason, whatever stage it was at.

Query syntax:

| | |
|---|---|
| `word` | documents containing the word |
| `Array.prototype.at`, `don't` | a word that splits into several tokens is a phrase of them |
| `"a phrase"` | the words in sequence |
| `decorat*` | prefix (at least 3 characters); also `"a phr"*` |
| `author:bakkot` | field filter; resolves partial and alternate names (aliases) to values |
| `after:2024-01`, `before:2024`, `during:2024-03-05` | date filters (UTC) |

All parts must match. Tokens are runs of Unicode letters and numbers, lowercased, with diacritics
removed, so `@user` and `#tc39` find `user` and `tc39`, and `don't` finds "don't" but not "don".

Pagination is by cursor (the last result's id), so documents added between pages don't shift them.
If the index is republished while a client is using it and a file it needs has gone, the client
reloads the manifest and resumes from its cursor.

### In matrix-archive-bot

`eval/` shows the mapping (`eval/common.ts`'s `toDoc`, `eval/replay.ts` for incremental updates). To
replace `render-sql.js`:

- For each day whose search signature changed (as now), compute each event's row with `rowFor`, and
  upsert `{ key: event.id ?? `${day}/${dayIdx}`, ts, text: content.body, fields: { author: { value:
  senderId, aliases: [shortName, senderName] } }, payload: { n: senderName, i: idx, t: thread,
  r: thread_role } }`; delete the keys of events whose row is now null (hidden, deleted). Unchanged
  documents are skipped, so re-upserting a whole day is cheap. Then `publish()` once per room.
- Keep the state database (`state/`) alongside the existing state; deleting it rebuilds everything.
- On the search page, `SearchIndex.open('../_indexes/ROOM/')` replaces the sql.js-httpvfs worker; the
  results carry the payload for building links as `renderEvent` does now.
- Bare words no longer match sender names (FTS5 searched both columns); use `author:`.

## Design

### Published layout

```
manifest.json          lists the segments, the recent segment's and field files' versions
recent.json            the recent segment: the newest documents, unindexed
fields/author.json     field values and their aliases
seg/<hash>/            an immutable indexed segment:
  t<n>.bin               dictionary blocks
  p<n>.bin               posting packs
  d<bucket>.bin          document store, 64 documents per bucket
  ts.bin                 timestamp range of each document bucket
```

All `.bin` files are deflate-compressed (`DecompressionStream` decompresses them in the browser).
No range requests: every block is its own file, so any static host works and every file is cacheable.

**Dictionary.** Each segment's terms, sorted, front-coded, in ~8 KB blocks; the manifest has a
separator for each block, so a lookup is one fetch per term per segment, all in parallel. An entry
holds the term's document frequency and either its postings inline (if they fit in 48 bytes, which
covers most terms) or a list of posting chunks with their id ranges and counts.

**Postings.** Document ids, newest first, as varint gaps, in ~8 KB chunks. Chunks of several terms
are packed into ~16 KB files. Field values (`author:…`) are terms too.

**Bigrams of common words.** Each segment flags its 2000 most frequent words in the dictionary and
indexes every adjacent pair of them as a term. Without this, a phrase of common words which is itself
rare (`"spec the"`: both words in tens of thousands of messages, together in sequence in 245) could
only be found by checking every message containing both words against the document store, which
measured at 600 requests and 3.6 MB for one page. With it, the client adds a clause per adjacent pair
of a phrase: the bigram's postings in segments where both words are flagged common, and the rarer
word's elsewhere (where the pair is rare enough to check against the text). Bigrams add about 30%
to the index. A word is common in a segment if it's among its 2000 most frequent and in at least 100
documents, or 0.5% of them if that's fewer, so that a small segment covers roughly the same words as
a big one (otherwise a phrase can be cheap on a bulk-built index but expensive after a year of
incremental updates).

**Document store.** Per segment, documents (text, fields, payload, timestamp) bucketed by
`id >> 6`, so the client finds a document's block from its id alone.

### Evaluating a query

1. With the manifest, look up every term in every segment's dictionary, in parallel, along with the
   recent segment (which the client indexes in memory) and anything else independent (field values
   for `author:`, timestamp indexes for date filters).
2. Walk the ids in result order in windows. Each window is bounded by chunks of the "lead" clause
   (the one with fewest remaining postings), whose candidates are then exactly known. Chunks of other
   clauses are fetched only if their id range contains a candidate; those that very likely will are
   fetched together with the lead's chunks, to save a round trip. Windows grow geometrically.
3. Check candidates against the document store, in order, until the page is full. The store is
   authoritative: the full query (including phrases and date ranges) is checked against each
   document's text.

A page is complete once it's full and every unread chunk in every segment is older than the last
result. Oldest-first is the mirror image (the client works on "keys", `id` or `-id`). Date ranges
become id ranges via the segments' timestamp indexes.

Typical cost, with the manifest cached: one round trip for the dictionary, one for postings (none if
all postings are inline), one for documents. A cold query adds the manifest.

### Updates

LSM-style:

- New documents and new versions of edited ones go into the **recent segment**, `recent.json`,
  one document per line, rewritten on every publish. Since it keeps its path, git delta-compresses
  each version against the last, so a typical update pushes well under a kilobyte. (Git's thin packs
  only find delta bases at the same path, which is why the mutable files don't have
  content-addressed names; the manifest gives their versions, which the client puts in their URLs
  for caching, and checks against the version inside them.)
- When the recent segment reaches 1000 documents or 128 KB, it becomes an immutable indexed
  segment, and when 4 segments of similar size accumulate they are merged (rebuilt from the build
  state). The big historical segment is never rewritten by everyday updates.
- An edit or deletion of a document in an indexed segment adds its id to that segment's `dead` list
  in the manifest; the client drops dead postings, and finds the new version (if any) in the recent
  segment. The stale postings disappear at the next merge involving the segment, or when over a
  quarter of a segment is obsolete, which rewrites it alone.

The build state (`node:sqlite`) holds every document, which segment holds its live version, each
segment's members, and field aliases with a count of the live documents giving each.

## Code

- `src/tokenizer.ts`, `src/query.ts`: shared by the indexer and client.
- `src/format.ts`, `src/bytes.ts`: the published format.
- `src/build/`: the indexer and segment writer. `src/cli.ts`: the CLI.
- `src/client/`: the client.
- `test/`: unit tests, and randomized end-to-end tests against brute force through updates, edits,
  deletions, flushes and merges.
- `eval/`: the evaluation against matrix-archive-bot's data and FTS5 setup (see EVALUATION.md).

```sh
npm test            # tests
npm run typecheck
npm run build       # dist/: JS and type declarations, and dist/search-client.min.js for browsers
```

### Running the evaluation

Needs a checkout of matrix-archive-bot with its logs in `matrix-archive-bot/` (ignored by git), and
Chrome. Outputs go to `eval-out/` (ignored).

```sh
node eval/extract.ts "TC39 Delegates" "#whatwg"   # rows, as the bot indexes them
node eval/build.ts tc39 fts5 ours                 # both indexes; also: whatwg
node eval/compare.ts tc39                         # results vs FTS5
node eval/cost.ts tc39                            # costs in Node over a simulated network
node eval/bench.ts tc39                           # costs in headless Chrome, both engines
node eval/replay.ts                               # update replay with git push sizes
node eval/longrun.ts tc39                         # years of daily publishes, with edits and deletions
node eval/layout.ts STATE SITE --opts '{...}'      # query costs with segments rebuilt with other options
node eval/bench/build.ts && node eval/server.ts  # then https://localhost:8443/demo/
```
