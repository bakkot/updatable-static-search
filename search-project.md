# Static full-text search for large, growing collections

## Problem

Full-text search over a large collection of short documents (chat messages, log lines, posts), served as plain static files: no server-side code, just a static host like GitHub Pages. The collection keeps growing in small increments, and the site is deployed through git, so every update should change few files and push little data.

Existing options don't fit:

- Libraries that load the whole index into the browser (lunr, MiniSearch, FlexSearch) don't scale to hundreds of MB of text.
- Pagefind fetches only the index chunks it needs, but it indexes whole pages and rebuilds its index from scratch, which is too slow and too churny for frequent updates over millions of documents.
- SQLite FTS5 over HTTP range requests ([sql.js-httpvfs](https://github.com/phiresky/sql.js-httpvfs)) works and updates incrementally, but it's slow: SQLite reads one page at a time and only learns which page it needs next after reading the current one, so a query costs many sequential round trips. It also needs a ~1.3 MB wasm download.

The goal is a library (a build/update tool plus a browser client) that answers typical queries in a few round trips, while keeping updates incremental and small.

## Requirements

- **Hosting:** static files only, with HTTP range requests optional. The total published index (postings, dictionaries, document text, payloads, metadata) should be no larger than an FTS5 index of the same data, and smaller is a real win, since static hosts have size limits.
- **Documents:** each has a text body, a few filterable fields (e.g. author), a timestamp, and an opaque payload for the client to display or link to (e.g. a URL and anchor). Source identities may be opaque or missing (e.g. IRC lines) and timestamps can tie, so the indexer assigns each document a numeric ID in (timestamp, arrival) order, never reused, and keeps the mapping from source identity in its build state. Results are ordered by this ID.
- **Updates:** frequent small batches (e.g. a few documents every 5 minutes). Each update should touch few files, so that a git push is KB rather than MB. Documents can also be edited or deleted after the fact, so updates must support removing and replacing entries, not just appending.
- **Queries:**
  - AND of words, quoted phrases, and prefixes (`decorat*`) of at least 3 characters, with exhaustive results;
  - field filters (`author:name`) and date ranges;
  - results sorted by time, newest or oldest first, with pagination;
  - no relevance ranking needed.
- **Punctuation:** queries containing punctuation should find the documents containing that text, rather than erroring or matching nothing. Concretely, matching the current FTS5 setup: `Array.prototype.at` and `Array prototype at` match the same documents (the words in sequence); `@user` and `#tc39` match `user` and `tc39`; `don't` matches `don't` but not `don` alone.

## Proposed design

A file layout where one small lookup tells the client every block it needs, so it can fetch them in parallel:

- **Manifest:** a small top-level file listing the current segments and the dictionary's term ranges. Segment files are content-addressed, so a published file never changes.
- **Term dictionary:** blocks of sorted terms, giving each term's posting blocks and the ID range each covers. Sorting handles prefix queries; a broad prefix expands to many lists, so cap the number of expanded terms and fall back to reading them sequentially.
- **Postings:** per term, sorted document IDs as varint deltas (~1–2 bytes each), newest first, in blocks. Field values (`author:…`) are just more terms. Partial or alternate author names resolve client-side against a small per-collection author list, which maps each to one or more author terms.
- **AND:** intersect posting lists client-side, using block ranges to fetch only blocks that can overlap. A newest-first dense intersection needs only the first block of each list; for sparse ones, IDs from the shorter list rule out whole blocks of the longer one. Date ranges are ID ranges.
- **Completing a page:** newest-first, stop once the page is full and every unread block, in every segment, is older than the last result; oldest-first is the mirror image. Later pages resume from a cursor (the last ID shown), not an offset, so documents added in between don't shift them.
- **Phrases:** no stored positions; check AND matches against the document text, which is fetched anyway to display results. Measure the cost of rejected candidates before committing to this (see Evaluating it).
- **Document store:** blocks of document text, fields, and payload, by ID range. The store is authoritative: every candidate is checked against it before being shown, so postings for the old text of an edited or deleted document are filtered out there, and removed for good at the next compaction. An edit or deletion therefore rewrites one document block plus the recent segment.
- **Tokenizer:** the same JS at build and query time, so they always agree.
- **Updates:** an LSM-style scheme (a small recent segment rewritten every update, merged into larger segments occasionally), so most files rarely change. The build side can keep its working state in a local database; only the published output needs to be bespoke.
- **Publishing between page loads:** a client that gets a 404 for a segment, because it was compacted away, reloads the manifest and resumes from its cursor.

Expected cost, with the manifest cached: ~3–4 dependent fetches for the first page (dictionary, postings, text, occasionally more postings), with no wasm; a cold query adds the manifest. The hard case is two common terms that rarely co-occur, which may need most of both posting lists; FTS5 has the same problem, but here the blocks can be fetched in parallel.

## First user: matrix-archive-bot

The first data set and baseline come from [matrix-archive-bot](https://github.com/bakkot/matrix-archive-bot), which archives TC39 and WHATWG chat rooms to a static site.

**Data:** `logs/json/<room>/YYYY-MM-DD.json` (Matrix, ~99 MB) and `logs/historical-json/<channel>/YYYY-MM-DD.json` (IRC, ~203 MB). Each file is an array of events, one per line:

```json
{"content":{"body":"…","formatted_body":"…","msgtype":"m.text"},"ts":1796740455565,"senderName":"nicolo-ribaudo","senderId":"@nicolo-ribaudo:matrix.org","id":"$IBii…"}
```

- **IRC events** have no `id`, and their `senderId` is `nick@irc`.
- **Edits, threads, and deleted messages** are worked out by `model.js` and `utils.js`.
- **Index rows:** `rowFor` in `render-sql.js` shows what's indexed for each message, including the position its result links to.

**Scale:** irc-whatwg has 1.08M messages and is the stress test; TC39 Delegates has 49K and gets most of the new traffic. Some term statistics:

| Room | Query | Word 1 | Word 2 | Both words | Exact phrase |
|---|---|---|---|---|---|
| irc-whatwg | `stage 3` | 325 | 6,258 | 6 | 4 |
| irc-whatwg | `shadow dom` | 1,445 | 11,724 | 652 | 630 |
| irc-whatwg | `the spec` | 334,438 | 33,502 | 24,832 | 14,373 |
| TC39 Delegates | `array prototype` | 654 | 647 | 102 | 90 |

**Baseline:** an FTS5 database per room (`prefix=3`, page size 2 KiB), split into 1 MiB chunk files under `logs/docs/_indexes/` and queried with sql.js-httpvfs. The build is in `render-sql.js`, and the query side in `scripts/search.js`. Measured with a local server logging requests:

| Room | Query | Requests | KB read |
|---|---|---|---|
| irc-whatwg | `xylophone` (no hits) | 12 | 26 |
| TC39 Delegates | `temporal` | 19 | 266 |
| TC39 Delegates | `array prototype` | 50 | 122 |
| irc-whatwg | `shadow dom` | 67 | 166 |

- **Latency:** all of these requests are sequential, so at ~40 ms per round trip a two-word query takes 2–3 s.
- **Page size:** larger pages don't help much. 8 KiB cuts requests by ~30% at 2–4× the bytes; 32 KiB roughly halves them but reads up to 1.5 MB.
- **Updates:** an update changes 2–4 chunk files, but git pushes deltas, so a real update is a 2–5 KB push. That's the bar for update size.
- **Size budget:** the site's `docs/` is already over GitHub Pages' documented 1 GB limit, and the FTS5 indexes are 427 MB of it.

## Evaluating it

Serve the generated site locally with a server that logs every request (method, path, range, bytes) and supports range requests, and drive the search page with headless Chrome. Run the same fixed query set against the FTS5 baseline on the same data, on both irc-whatwg and TC39 Delegates: rare words, common words, AND, phrases, prefixes, `author:`, and no-hit queries.

| Area | Measure |
|---|---|
| Latency | Requests, bytes, and the longest chain of dependent requests per query; time to the first complete page (25 results) at a simulated 40 ms latency and 10 Mbit/s, with cold and warm caches; also the no-range path if the design uses ranges. |
| Size | Total published bytes, against the 427 MB of the FTS5 indexes. |
| Updates | Replay a day of messages as 5-minute batches, through at least one compaction, including an edit and a deletion of old messages. Report typical and largest push size, total bytes pushed, and files changed per update, against the 2–5 KB baseline. |
| Correctness | Compare ordered results (by message) against the FTS5 baseline for both sort directions and the second page, including timestamp ties, and searches for a term removed by an edit or deletion. |

Prioritize three cases, where problems are most likely to hide: a query for a term removed by an edit, a phrase whose words are common but which itself is rare (many rejected candidates), and an update replay that crosses a compaction.
