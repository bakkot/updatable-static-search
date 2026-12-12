# Evaluation

Against matrix-archive-bot's current search (an FTS5 database per room, `prefix=3`, 2 KiB pages,
split into 1 MiB chunk files, queried in the browser with sql.js-httpvfs), on the same data: the
rows the bot indexes, extracted with its own model (`eval/extract.ts`) and indexed both ways. All
numbers are from `eval/` scripts (see the README for how to run them) on 2026-12-11.

## Summary

| | FTS5 baseline | ours |
|---|---|---|
| Size, all 35 rooms | 447.5 MB (427 MiB) | 99.1 MB (22%) |
| Size, irc-whatwg (1.08M messages) | 352.6 MB | 78.6 MB |
| Typical query, manifest cached | 15–60 sequential requests, 0.7–2.7 s | 3 round trips, 0.15–0.3 s |
| Typical query, cold | 2.3–4.5 s (1.3 MB wasm, then the above) | 5 round trips (incl. 13 KB library), 0.25–0.4 s |
| Rare phrase of common words (`"spec the"`, irc-whatwg) | 214 requests, 9.8 s | 3 round trips, 0.39 s |
| Typical update push (5-minute batch, busy day) | 16.8 KB, 8 files | 0.9 KB, 2 files |
| Largest update push | 203 KB | 319 KB (flush + merge) |
| Pushed over the day (85 updates) | 1.81 MB | 0.41 MB |
| Results | | identical, both orders, all queries tested |

## Size

`node eval/all-sizes.ts`; FTS5 sizes are the bot's published `_indexes/` directories.

| room | messages | FTS5 MB | ours MB |
|---|---|---|---|
| TC39 Delegates | 49287 | 23.9 | 5.6 |
| WHATWG | 28500 | 18.5 | 4.1 |
| #tc39 | 30125 | 10.2 | 2.3 |
| #whatwg | 1077329 | 352.6 | 78.6 |
| **total** | | **447.5** | **99.1** (23583 files) |

(Other rooms are small; all are in the total.) Breakdown for irc-whatwg (`node eval/sizes.ts`):

```
manifest.json     0.01 MB      1 files, avg 13.6 KB
fields           0.11 MB      1 files, avg 108.0 KB
documents       48.75 MB  16834 files, avg 2.8 KB
postings        23.40 MB   1888 files, avg 12.1 KB
dictionary       6.32 MB    870 files, avg 7.1 KB
timestamps       0.01 MB      1 files, avg 8.9 KB
total           78.60 MB
```

Documents (text, author, payload, deflate-compressed in 64-document buckets) are most of it. The
bigram index (see the README) adds about 15 MB of postings and dictionary to irc-whatwg; without it,
the index was 60.5 MB. The published files are already compressed, so git stores them at about
their size.

## Latency

`node eval/bench.ts tc39|whatwg`: headless Chrome, against a local HTTP/2 server
(`eval/server.ts`; HTTP/2 as on GitHub Pages, gzip for text, range requests) which delays every
response by 40 ms and paces all responses through a shared 10 Mbit/s link. Each measurement runs in a
fresh browser context, so the HTTP cache starts empty.

- **warm**: the library is loaded and the index opened (ours: manifest and recent segment; FTS5:
  worker, wasm, config and database header) before the query; only the query is timed.
- **cold**: nothing loaded; timed from loading the library to the first page.
- Each cell is requests | KB transferred | longest chain of dependent requests | ms to the first page
  of 25 results, newest first.
- FTS5 is queried as the bot does (its `toFtsQuery`), restricted to the message column (see
  Correctness), `order by rowid desc limit 25`, without the bot's 512 KB read limit (with it, the
  bot shows "too many requests" for the slowest queries here). It has no author or date filters.
- Ours needs no range requests (every block is a file), so there is no separate no-range path.

### TC39 Delegates (49K messages)

| Query | results | ours warm | | | | ours cold | | | | FTS5 warm | | | | FTS5 cold | | | |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| `xylophone` | 0 | 1 | 7 | 1 | 48 | 3 | 14 | 3 | 143 | 9 | 28 | 9 | 413 | 16 | 1588 | 16 | 2049 |
| `temporal` | 25 | 16 | 76 | 3 | 189 | 18 | 82 | 5 | 291 | 28 | 66 | 28 | 1267 | 35 | 1626 | 35 | 2886 |
| `the` | 25 | 4 | 17 | 3 | 143 | 6 | 24 | 5 | 237 | 17 | 42 | 17 | 769 | 24 | 1602 | 24 | 2392 |
| `array prototype` | 25 | 21 | 115 | 3 | 222 | 23 | 122 | 5 | 315 | 48 | 122 | 48 | 2162 | 55 | 1682 | 55 | 3810 |
| `Array.prototype.at` | 1 | 10 | 84 | 3 | 196 | 12 | 91 | 5 | 293 | 33 | 90 | 33 | 1515 | 40 | 1650 | 40 | 3135 |
| `"array prototype"` | 25 | 24 | 143 | 3 | 246 | 26 | 150 | 5 | 341 | 51 | 128 | 51 | 2305 | 58 | 1688 | 58 | 3896 |
| `stage 3` | 25 | 21 | 118 | 3 | 224 | 23 | 125 | 5 | 319 | 38 | 114 | 38 | 1729 | 45 | 1674 | 45 | 3348 |
| `shadow dom` | 4 | 4 | 30 | 3 | 152 | 6 | 36 | 5 | 249 | 15 | 40 | 15 | 681 | 22 | 1600 | 22 | 2305 |
| `the spec` | 25 | 14 | 83 | 3 | 196 | 16 | 89 | 5 | 291 | 38 | 92 | 38 | 1729 | 45 | 1652 | 45 | 3342 |
| `"the spec"` | 25 | 22 | 129 | 3 | 237 | 24 | 136 | 5 | 332 | 42 | 100 | 42 | 1915 | 49 | 1660 | 49 | 3549 |
| `"spec the"` | 6 | 9 | 57 | 3 | 175 | 11 | 64 | 5 | 271 | 120 | 270 | 120 | 5396 | 127 | 1830 | 127 | 6994 |
| `"is the" "the is"` | 0 | 8 | 67 | 2 | 140 | 10 | 74 | 4 | 235 | 170 | 374 | 170 | 7642 | 177 | 1934 | 177 | 9284 |
| `decorat*` | 25 | 6 | 38 | 3 | 160 | 8 | 45 | 5 | 257 | 19 | 54 | 19 | 872 | 26 | 1614 | 26 | 2506 |
| `proto*` | 25 | 12 | 65 | 3 | 183 | 14 | 72 | 5 | 279 | 30 | 76 | 30 | 1369 | 37 | 1636 | 37 | 3007 |
| `don't` | 25 | 11 | 79 | 3 | 194 | 13 | 85 | 5 | 291 | 38 | 84 | 38 | 1731 | 45 | 1644 | 45 | 3388 |
| `@ljharb` | 25 | 21 | 104 | 3 | 214 | 23 | 111 | 5 | 309 | 41 | 92 | 41 | 1854 | 48 | 1652 | 48 | 3522 |
| `#tc39` | 25 | 9 | 41 | 3 | 162 | 11 | 48 | 5 | 257 | 26 | 82 | 26 | 1218 | 33 | 1642 | 33 | 2838 |
| `author:bakkot` | 25 | 5 | 27 | 4 | 194 | 7 | 33 | 6 | 288 | n/a | | |  | n/a | | |  |
| `author:bakkot temporal` | 25 | 24 | 112 | 4 | 258 | 26 | 119 | 6 | 352 | n/a | | |  | n/a | | |  |
| `author:ljh` | 25 | 10 | 48 | 4 | 212 | 12 | 55 | 6 | 311 | n/a | | |  | n/a | | |  |
| `temporal after:2024-01-01 before:2024-07-01` | 25 | 12 | 58 | 3 | 177 | 14 | 65 | 5 | 271 | n/a | | |  | n/a | | |  |
| `the during:2023-03` | 25 | 17 | 73 | 4 | 233 | 19 | 79 | 6 | 327 | n/a | | |  | n/a | | |  |
| `nonexistentword` | 0 | 1 | 7 | 1 | 49 | 3 | 13 | 3 | 145 | 8 | 24 | 8 | 370 | 15 | 1584 | 15 | 1994 |
| `the nonexistentword` | 0 | 2 | 14 | 1 | 54 | 4 | 20 | 3 | 145 | 16 | 40 | 16 | 736 | 23 | 1600 | 23 | 2342 |

### irc-whatwg (1.08M messages)

| Query | results | ours warm | | | | ours cold | | | | FTS5 warm | | | | FTS5 cold | | | |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| `xylophone` | 0 | 1 | 7 | 1 | 49 | 3 | 17 | 3 | 147 | 10 | 22 | 10 | 460 | 17 | 1582 | 17 | 2097 |
| `shadow dom` | 25 | 18 | 87 | 3 | 200 | 20 | 97 | 5 | 299 | 47 | 122 | 47 | 2130 | 54 | 1682 | 54 | 3788 |
| `stage 3` | 6 | 10 | 59 | 3 | 177 | 12 | 69 | 5 | 274 | 61 | 132 | 61 | 2743 | 68 | 1692 | 68 | 4453 |
| `the spec` | 25 | 12 | 68 | 3 | 187 | 14 | 78 | 5 | 285 | 41 | 86 | 41 | 1862 | 48 | 1646 | 48 | 3508 |
| `"the spec"` | 25 | 29 | 171 | 3 | 279 | 31 | 181 | 5 | 379 | 49 | 102 | 49 | 2246 | 56 | 1662 | 56 | 3862 |
| `"spec the"` | 25 | 53 | 299 | 3 | 390 | 55 | 309 | 5 | 493 | 214 | 456 | 214 | 9809 | 221 | 2016 | 221 | 11470 |
| `"is the" "the is"` | 11 | 50 | 339 | 5 | 473 | 52 | 349 | 7 | 573 | 1311+ | 2790 | 1311 | > 60 s | 1281+ | 4270 | 1281 | > 60 s |
| `the` | 25 | 4 | 18 | 3 | 145 | 6 | 28 | 5 | 245 | 25 | 54 | 25 | 1147 | 32 | 1614 | 32 | 2757 |
| `temporal` | 25 | 24 | 87 | 3 | 198 | 26 | 97 | 5 | 296 | 55 | 114 | 55 | 2521 | 62 | 1674 | 62 | 4135 |
| `array prototype` | 25 | 19 | 86 | 3 | 200 | 21 | 96 | 5 | 300 | 51 | 148 | 51 | 2348 | 58 | 1708 | 58 | 4004 |
| `Array.prototype.at` | 0 | 14 | 117 | 3 | 227 | 16 | 127 | 5 | 325 | 208 | 490 | 208 | 9541 | 215 | 2050 | 215 | 11174 |
| `decorat*` | 25 | 16 | 64 | 3 | 180 | 18 | 75 | 5 | 283 | 43 | 90 | 43 | 1966 | 50 | 1650 | 50 | 3566 |
| `proto*` | 25 | 18 | 86 | 3 | 201 | 20 | 97 | 5 | 298 | 35 | 124 | 35 | 1631 | 42 | 1684 | 42 | 3276 |
| `don't` | 25 | 17 | 101 | 3 | 213 | 19 | 111 | 5 | 313 | 46 | 96 | 46 | 2091 | 53 | 1656 | 53 | 3732 |
| `@annevk` | 25 | 10 | 47 | 3 | 169 | 12 | 57 | 5 | 269 | 36 | 76 | 36 | 1655 | 43 | 1636 | 43 | 3258 |
| `#whatwg` | 25 | 8 | 35 | 3 | 157 | 10 | 45 | 5 | 258 | 35 | 74 | 35 | 1597 | 42 | 1634 | 42 | 3232 |
| `author:annevk` | 25 | 8 | 56 | 4 | 218 | 10 | 67 | 6 | 319 | n/a | | |  | n/a | | |  |
| `author:hixie canvas` | 25 | 29 | 152 | 4 | 297 | 31 | 162 | 6 | 399 | n/a | | |  | n/a | | |  |
| `author:zcorpan` | 25 | 9 | 59 | 4 | 221 | 11 | 69 | 6 | 323 | n/a | | |  | n/a | | |  |
| `canvas after:2010-01-01 before:2010-02-01` | 25 | 16 | 65 | 3 | 179 | 18 | 75 | 5 | 279 | n/a | | |  | n/a | | |  |
| `the during:2015-06` | 25 | 32 | 108 | 4 | 258 | 34 | 118 | 6 | 359 | n/a | | |  | n/a | | |  |
| `xylophone pandemonium` | 0 | 2 | 14 | 1 | 54 | 4 | 24 | 3 | 152 | 14 | 30 | 14 | 637 | 21 | 1590 | 21 | 2274 |
| `the xylophone` | 0 | 2 | 14 | 1 | 52 | 4 | 24 | 3 | 151 | 21 | 46 | 21 | 955 | 28 | 1606 | 28 | 2596 |

Notes:

- Ours takes 3 round trips with the manifest cached (dictionary, postings, documents), or 1–2 when
  postings are inline or nothing matches; author queries add one (the author list, which for
  irc-whatwg is 26 KB gzipped, cached afterwards), as do some date queries. FTS5's requests are all
  sequential, so its time is about 45 ms per request.
- Most of our bytes are document buckets: a page of 25 results spread over years touches up to 25
  buckets (~3–4 KB each).
- The bulk-built indexes measured here have an empty recent segment. With a full one (the replay's
  end state below, 34 KB, 11 KB gzipped), cold queries fetch it alongside the dictionary: about
  +1 round trip and +11 KB (`node eval/cost.ts tc39 eval-out/replay/ours`).
- `"is the" "the is"` on irc-whatwg (11 results among 100K+ messages containing both words) is our
  slowest query: 5 round trips, 340 KB. FTS5 had not finished after 60 s and 1300 requests.

### The rare phrase of common words, before bigrams

Phrases were first checked only against document text, as the brief proposed, and measured before
committing (`node eval/cost.ts`, Node, same simulated network):

| irc-whatwg | requests | KB | chain | ms |
|---|---|---|---|---|
| `"spec the"`, text checks only | 599 | 3666 | 28 | 3553 |
| `"spec the"`, with bigrams | 53 | 299 | 3 | 390 |

Hence the bigram index. Phrases containing a word outside the 1000 most common in a segment still
rely on text checks, but then the candidates are bounded by that word's frequency.

## Updates

`node eval/replay.ts`: replays TC39 Delegates' 2025-11-19 (a plenary day: 591 messages, 61 edits) as
5-minute batches. Each batch re-derives the day's rows from the events so far, as the bot does, so
edits within the day are replayed as they happened. Before it, all earlier messages are indexed: in
bulk up to 210 days before, then one publish per day (so the recent segment and the small segments
are in a realistic state). At 17:30 an edit of a 2022 message (removing its only occurrence of
"bugfixes") and a deletion of a 2023 message (the only "preloaded") are injected. After each batch,
both indexes are published and committed to their own git repositories; the push size is the size
of a thin pack of the commit against its parent, which is what `git push` sends. The FTS5 side does
what the bot does: upserts every row of the changed day, then rewrites the chunk files.

| per update (85 updates) | median | 90th percentile | max | total |
|---|---|---|---|---|
| ours: bytes pushed | 917 | 1,706 | 318,725 | 405,270 |
| ours: files changed | 2 | | 95 | |
| FTS5: bytes pushed | 16,841 | 35,986 | 202,513 | 1,814,820 |
| FTS5: files changed | 8 | | 10 | |

- A typical update changes `recent.json` and `manifest.json`, which git delta-compresses against
  their previous versions. (Git's thin packs look for delta bases only at the same path, so these
  files keep stable paths; content-addressed names made every update push the whole recent segment,
  ~18 KB.)
- The largest, at 06:30, is a flush of the recent segment that triggered a merge of four segments
  into one of ~4000 messages: 95 new files. Merges are rare and grow geometrically: with the defaults
  (1000-message flushes, 4-way merges), this room merges a few times a month.
- The injected edit and deletion of old messages pushed 779 bytes (the new text goes into the recent
  segment, and the old segment's `dead` list in the manifest).
- The brief quotes 2–5 KB per FTS5 update. Here it was more because on a busy day the bot rewrites
  all of the day's rows (up to 591) in every batch.

## Correctness

`node eval/compare.ts tc39|whatwg`: the fixed query set against FTS5, comparing ordered results
(by message) for the first two pages of 25 in both orders, and every result in both orders for
queries with up to 5000 matches. FTS5 is restricted to the message column (bare words in the bot's
setup also match sender names; here that's `author:`), and author/date filters are applied to its
results. Every query gives identical results on both rooms:

### TC39 Delegates

| Query | FTS5 matches | ours | pages 1–2 newest | pages 1–2 oldest | all results |
|---|---|---|---|---|---|
| `xylophone` | 0 |  | same | same | same |
| `temporal` | 331 | 331 | same | same | same |
| `the` | 20760 |  | same | same | (not compared) |
| `array prototype` | 102 | 102 | same | same | same |
| `Array.prototype.at` | 1 | 1 | same | same | same |
| `"array prototype"` | 90 | 90 | same | same | same |
| `stage 3` | 425 | 425 | same | same | same |
| `shadow dom` | 4 | 4 | same | same | same |
| `the spec` | 672 | 672 | same | same | same |
| `"the spec"` | 379 | 379 | same | same | same |
| `"spec the"` | 6 | 6 | same | same | same |
| `"is the" "the is"` | 0 |  | same | same | same |
| `decorat*` | 687 | 687 | same | same | same |
| `proto*` | 1020 | 1020 | same | same | same |
| `don't` | 3382 | 3382 | same | same | same |
| `@ljharb` | 875 | 875 | same | same | same |
| `#tc39` | 1945 | 1945 | same | same | same |
| `author:bakkot` | 7662 |  | same | same | (not compared) |
| `author:bakkot temporal` | 31 | 31 | same | same | same |
| `author:ljh` | 4614 | 4614 | same | same | same |
| `temporal after:2024-01-01 before:2024-07-01` | 36 | 36 | same | same | same |
| `the during:2023-03` | 606 | 606 | same | same | same |
| `nonexistentword` | 0 |  | same | same | same |
| `the nonexistentword` | 0 |  | same | same | same |

### irc-whatwg

| Query | FTS5 matches | ours | pages 1–2 newest | pages 1–2 oldest | all results |
|---|---|---|---|---|---|
| `xylophone` | 0 |  | same | same | same |
| `shadow dom` | 652 | 652 | same | same | same |
| `stage 3` | 6 | 6 | same | same | same |
| `the spec` | 24832 |  | same | same | (not compared) |
| `"the spec"` | 14373 |  | same | same | (not compared) |
| `"spec the"` | 245 | 245 | same | same | same |
| `"is the" "the is"` | 11 | 11 | same | same | same |
| `the` | 334065 |  | same | same | (not compared) |
| `temporal` | 30 | 30 | same | same | same |
| `array prototype` | 131 | 131 | same | same | same |
| `Array.prototype.at` | 0 |  | same | same | same |
| `decorat*` | 315 | 315 | same | same | same |
| `proto*` | 3263 | 3263 | same | same | same |
| `don't` | 42099 |  | same | same | (not compared) |
| `@annevk` | 36841 |  | same | same | (not compared) |
| `#whatwg` | 18334 |  | same | same | (not compared) |
| `author:annevk` | 120212 |  | same | same | (not compared) |
| `author:hixie canvas` | 487 | 487 | same | same | same |
| `author:zcorpan` | 31504 |  | same | same | (not compared) |
| `canvas after:2010-01-01 before:2010-02-01` | 77 | 77 | same | same | same |
| `the during:2015-06` | 892 | 892 | same | same | same |
| `xylophone pandemonium` | 0 |  | same | same | same |
| `the xylophone` | 0 |  | same | same | same |

- Timestamp ties: irc-whatwg has 10,322 messages sharing a timestamp (IRC logs have one-second
  resolution); ids order them by arrival, as FTS5's rowids do.
- The replay compares the same query set, plus the injected edit's and deletion's words and the
  edit's new word, against the replayed FTS5 database after the injection, after the flush and
  merge, every 20 updates, and at the end: all identical. The removed words find nothing, and the
  edited message is found by its new text.
- The tokenizer is not FTS5's (letters and numbers, NFKD, diacritics stripped, lowercased); none of
  these queries differ because of it.
- `test/search.test.ts` checks every query of a set (words, phrases, prefixes, punctuation, fields,
  dates), both orders, every page, against brute force, through 25 rounds of additions, edits,
  deletions, flushes and merges, with several block sizes; and that clients with stale manifests
  reload and resume.

## Punctuation

As the brief asks: `Array.prototype.at` and `"Array prototype at"` are the same query (the words in
sequence); `@user` and `#tc39` find `user` and `tc39`; `don't` finds "don't" but not "don" alone. An
unquoted `Array prototype at` is the three words in any order, as in the bot's current setup.

## Not done / possible next steps

- The author list is one file (irc-whatwg: 108 KB, 26 KB gzipped), fetched on the first `author:`
  query. It could be split by prefix.
- Document buckets dominate query bytes; a smaller payload encoding (or a shared compression
  dictionary, which `DecompressionStream` doesn't support) would help.
- Merges rebuild segments from the build state rather than merging files; fine at this scale
  (irc-whatwg builds from scratch in 25 s).
- A segment whose dead list grows large is only cleaned up by its next merge; the 1M-message
  historical segment never merges, but it also never changes.
