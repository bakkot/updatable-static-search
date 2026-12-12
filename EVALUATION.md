# Evaluation

Against matrix-archive-bot's current search (an FTS5 database per room, `prefix=3`, 2 KiB pages,
split into 1 MiB chunk files, queried in the browser with sql.js-httpvfs), on the same data: the
rows the bot indexes, extracted with its own model (`eval/extract.ts`) and indexed both ways. All
numbers are from `eval/` scripts (see the README for how to run them) on 2026-12-11, updated after an outside review (see "Changes after review").

## Summary

| | FTS5 baseline | ours |
|---|---|---|
| Size, all 35 rooms | 447.5 MB (427 MiB) | 105.1 MB (23%) |
| Size, irc-whatwg (1.08M messages) | 352.6 MB | 83.4 MB |
| Typical query, manifest cached | 15–60 sequential requests, 0.7–2.7 s | 3 round trips, 0.15–0.3 s |
| Typical query, cold | 2.3–4.5 s (1.3 MB wasm, then the above) | 5 round trips (incl. 16 KB library), 0.25–0.4 s |
| Rare phrase of common words (`"spec the"`, irc-whatwg) | 214 requests, 9.8 s | 3 round trips, 0.39 s |
| Rare phrase, less common word (`"prototype the"`, irc-whatwg) | 773 requests, 35 s | 4 round trips, 0.24 s |
| Typical update push (5-minute batch, busy day) | 16.8 KB, 8 files | 0.9 KB, 2 files |
| Largest update push | 203 KB | 391 KB (flush + merge) |
| Pushed over the day (85 updates) | 1.81 MB | 0.48 MB |
| Results | | identical for every query tested, both orders (see Correctness for the restrictions) |

## Size

`node eval/all-sizes.ts`; FTS5 sizes are the bot's published `_indexes/` directories.

| room | messages | FTS5 MB | ours MB |
|---|---|---|---|
| TC39 Delegates | 49287 | 23.9 | 5.6 |
| WHATWG | 28500 | 18.5 | 4.1 |
| #tc39 | 30125 | 10.2 | 2.3 |
| #whatwg | 1077329 | 352.6 | 83.4 |
| **total** | | **447.5** | **105.1** (24355 files) |

(Other rooms are small; all are in the total.) Breakdown for irc-whatwg (`node eval/sizes.ts`):

```
manifest.json     0.02 MB      1 files, avg 22.4 KB
facets           0.11 MB      1 files, avg 108.0 KB
documents       48.75 MB  16834 files, avg 2.8 KB
postings        24.74 MB   1978 files, avg 12.2 KB
dictionary       9.76 MB   1351 files, avg 7.1 KB
timestamps       0.01 MB      1 files, avg 8.9 KB
total           83.40 MB
```

Documents (text, author, payload, deflate-compressed in 64-document buckets) are most of it. The
bigram index (see the README) adds about 23 MB of postings and dictionary to irc-whatwg; without it,
the index was 60.5 MB. (Indexing pairs of the 2000 most common words rather than 1000 accounts for
4.8 MB of that; see "Changes after review".) The published files are already compressed, so git stores them at about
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
| `xylophone` | 0 | 1 | 7 | 1 | 48 | 3 | 14 | 3 | 142 | 9 | 28 | 9 | 407 | 16 | 1588 | 16 | 2036 |
| `temporal` | 25 | 16 | 76 | 3 | 189 | 18 | 83 | 5 | 284 | 28 | 66 | 28 | 1264 | 35 | 1626 | 35 | 2906 |
| `the` | 25 | 4 | 17 | 3 | 142 | 6 | 24 | 5 | 240 | 17 | 42 | 17 | 774 | 24 | 1602 | 24 | 2394 |
| `array prototype` | 25 | 21 | 115 | 3 | 221 | 23 | 122 | 5 | 312 | 48 | 122 | 48 | 2188 | 55 | 1682 | 55 | 3818 |
| `Array.prototype.at` | 1 | 10 | 84 | 3 | 192 | 12 | 91 | 5 | 289 | 33 | 90 | 33 | 1513 | 40 | 1650 | 40 | 3072 |
| `"array prototype"` | 25 | 24 | 143 | 3 | 244 | 26 | 150 | 5 | 338 | 51 | 128 | 51 | 2293 | 58 | 1688 | 58 | 3950 |
| `stage 3` | 25 | 21 | 118 | 3 | 224 | 23 | 125 | 5 | 319 | 38 | 114 | 38 | 1750 | 45 | 1674 | 45 | 3299 |
| `shadow dom` | 4 | 4 | 30 | 3 | 151 | 6 | 37 | 5 | 244 | 15 | 40 | 15 | 661 | 22 | 1600 | 22 | 2306 |
| `the spec` | 25 | 14 | 83 | 3 | 195 | 16 | 90 | 5 | 288 | 38 | 92 | 38 | 1730 | 45 | 1652 | 45 | 3246 |
| `"the spec"` | 25 | 22 | 129 | 3 | 232 | 24 | 136 | 5 | 326 | 42 | 100 | 42 | 1876 | 49 | 1660 | 49 | 3530 |
| `"spec the"` | 6 | 9 | 57 | 3 | 176 | 11 | 64 | 5 | 268 | 120 | 270 | 120 | 5467 | 127 | 1830 | 127 | 6988 |
| `"prototype the"` | 3 | 9 | 60 | 4 | 216 | 11 | 67 | 6 | 313 | 120 | 270 | 120 | 5515 | 127 | 1830 | 127 | 7117 |
| `"is the" "the is"` | 0 | 8 | 67 | 2 | 141 | 10 | 75 | 4 | 233 | 170 | 374 | 170 | 7523 | 177 | 1934 | 177 | 9117 |
| `decorat*` | 25 | 6 | 38 | 3 | 158 | 8 | 45 | 5 | 252 | 19 | 54 | 19 | 835 | 26 | 1614 | 26 | 2440 |
| `proto*` | 25 | 12 | 65 | 3 | 181 | 14 | 72 | 5 | 276 | 30 | 76 | 30 | 1312 | 37 | 1636 | 37 | 2919 |
| `don't` | 25 | 11 | 79 | 3 | 190 | 13 | 86 | 5 | 284 | 38 | 84 | 38 | 1654 | 45 | 1644 | 45 | 3254 |
| `@ljharb` | 25 | 21 | 104 | 3 | 212 | 23 | 112 | 5 | 307 | 41 | 92 | 41 | 1783 | 48 | 1652 | 48 | 3383 |
| `#tc39` | 25 | 9 | 41 | 3 | 160 | 11 | 48 | 5 | 254 | 26 | 82 | 26 | 1155 | 33 | 1642 | 33 | 2752 |
| `author:bakkot` | 25 | 5 | 27 | 4 | 190 | 7 | 34 | 6 | 285 | n/a | | |  | n/a | | |  |
| `author:bakkot temporal` | 25 | 24 | 112 | 4 | 254 | 26 | 119 | 6 | 347 | n/a | | |  | n/a | | |  |
| `author:ljh` | 25 | 10 | 48 | 4 | 209 | 12 | 55 | 6 | 303 | n/a | | |  | n/a | | |  |
| `temporal after:2024-01-01 before:2024-07-01` | 25 | 12 | 58 | 3 | 174 | 14 | 66 | 5 | 268 | n/a | | |  | n/a | | |  |
| `the during:2023-03` | 25 | 17 | 73 | 4 | 228 | 19 | 80 | 6 | 323 | n/a | | |  | n/a | | |  |
| `nonexistentword` | 0 | 1 | 7 | 1 | 48 | 3 | 14 | 3 | 142 | 8 | 24 | 8 | 358 | 15 | 1584 | 15 | 1959 |
| `the nonexistentword` | 0 | 2 | 14 | 1 | 51 | 4 | 21 | 3 | 147 | 16 | 40 | 16 | 701 | 23 | 1600 | 23 | 2305 |

### irc-whatwg (1.08M messages)

| Query | results | ours warm | | | | ours cold | | | | FTS5 warm | | | | FTS5 cold | | | |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| `xylophone` | 0 | 1 | 7 | 1 | 48 | 3 | 20 | 3 | 148 | 10 | 22 | 10 | 440 | 17 | 1582 | 17 | 2041 |
| `shadow dom` | 25 | 18 | 86 | 3 | 197 | 20 | 100 | 5 | 297 | 47 | 122 | 47 | 2058 | 54 | 1682 | 54 | 3665 |
| `stage 3` | 6 | 10 | 60 | 3 | 174 | 12 | 73 | 5 | 273 | 61 | 132 | 61 | 2648 | 68 | 1692 | 68 | 4241 |
| `the spec` | 25 | 12 | 68 | 3 | 184 | 14 | 81 | 5 | 282 | 41 | 86 | 41 | 1780 | 48 | 1646 | 48 | 3387 |
| `"the spec"` | 25 | 29 | 167 | 3 | 280 | 31 | 180 | 5 | 376 | 49 | 102 | 49 | 2221 | 56 | 1662 | 56 | 3846 |
| `"spec the"` | 25 | 53 | 296 | 3 | 391 | 55 | 309 | 5 | 506 | 214 | 456 | 214 | 9756 | 221 | 2016 | 221 | 11360 |
| `"prototype the"` | 5 | 14 | 83 | 4 | 239 | 16 | 96 | 6 | 341 | 773 | 1660 | 773 | 34972 | 780 | 3220 | 780 | 37379 |
| `"is the" "the is"` | 11 | 49 | 330 | 5 | 477 | 51 | 343 | 7 | 580 | 1310+ | 2788 | 1310 | > 60 s | 1286+ | 4280 | 1286 | > 60 s |
| `the` | 25 | 4 | 18 | 3 | 145 | 6 | 31 | 5 | 245 | 25 | 54 | 25 | 1130 | 32 | 1614 | 32 | 2745 |
| `temporal` | 25 | 24 | 87 | 3 | 196 | 26 | 100 | 5 | 296 | 55 | 114 | 55 | 2477 | 62 | 1674 | 62 | 4097 |
| `array prototype` | 25 | 19 | 86 | 3 | 197 | 21 | 99 | 5 | 297 | 51 | 148 | 51 | 2365 | 58 | 1708 | 58 | 4023 |
| `Array.prototype.at` | 0 | 9 | 86 | 2 | 154 | 11 | 99 | 4 | 256 | 208 | 490 | 208 | 9641 | 215 | 2050 | 215 | 11081 |
| `decorat*` | 25 | 17 | 71 | 3 | 183 | 19 | 84 | 5 | 286 | 43 | 90 | 43 | 1988 | 50 | 1650 | 50 | 3594 |
| `proto*` | 25 | 18 | 86 | 3 | 199 | 20 | 100 | 5 | 302 | 35 | 124 | 35 | 1648 | 42 | 1684 | 42 | 3300 |
| `don't` | 25 | 17 | 102 | 3 | 216 | 19 | 115 | 5 | 315 | 46 | 96 | 46 | 2082 | 53 | 1656 | 53 | 3732 |
| `@annevk` | 25 | 10 | 47 | 3 | 169 | 12 | 60 | 5 | 270 | 36 | 76 | 36 | 1641 | 43 | 1636 | 43 | 3246 |
| `#whatwg` | 25 | 8 | 35 | 3 | 157 | 10 | 48 | 5 | 260 | 35 | 74 | 35 | 1605 | 42 | 1634 | 42 | 3259 |
| `author:annevk` | 25 | 8 | 56 | 4 | 222 | 10 | 70 | 6 | 326 | n/a | | |  | n/a | | |  |
| `author:hixie canvas` | 25 | 29 | 152 | 4 | 301 | 31 | 165 | 6 | 400 | n/a | | |  | n/a | | |  |
| `author:zcorpan` | 25 | 9 | 59 | 4 | 223 | 11 | 72 | 6 | 326 | n/a | | |  | n/a | | |  |
| `canvas after:2010-01-01 before:2010-02-01` | 25 | 16 | 65 | 3 | 180 | 18 | 78 | 5 | 277 | n/a | | |  | n/a | | |  |
| `the during:2015-06` | 25 | 32 | 108 | 4 | 258 | 34 | 121 | 6 | 361 | n/a | | |  | n/a | | |  |
| `xylophone pandemonium` | 0 | 2 | 14 | 1 | 53 | 4 | 27 | 3 | 154 | 14 | 30 | 14 | 620 | 21 | 1590 | 21 | 2243 |
| `the xylophone` | 0 | 2 | 14 | 1 | 53 | 4 | 27 | 3 | 152 | 21 | 46 | 21 | 948 | 28 | 1606 | 28 | 2571 |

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
  slowest query: 5 round trips, 330 KB. FTS5 had not finished after 60 s and 1300 requests.
- `"prototype the"` (5 results on irc-whatwg) was added after the review: "prototype" is outside
  the 1000 most common words there, so before the change below it cost us 462 requests and 1.5 MB.
  FTS5 takes 773 requests and 35 s for it.

### The rare phrase of common words, before bigrams

Phrases were first checked only against document text, as the brief proposed, and measured before
committing (`node eval/cost.ts`, Node, same simulated network):

| irc-whatwg | requests | KB | chain | ms |
|---|---|---|---|---|
| `"spec the"`, text checks only | 599 | 3666 | 28 | 3553 |
| `"spec the"`, with bigrams | 53 | 299 | 3 | 390 |

Hence the bigram index. Phrases containing a word outside the 2000 most common in a segment still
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
| ours: bytes pushed | 919 | 1,711 | 390,588 | 477,130 |
| ours: files changed | 2 | | 125 | |
| FTS5: bytes pushed | 16,841 | 35,986 | 202,513 | 1,814,820 |
| FTS5: files changed | 8 | | 10 | |

- A typical update changes `recent.json` and `manifest.json`, which git delta-compresses against
  their previous versions. (Git's thin packs look for delta bases only at the same path, so these
  files keep stable paths; content-addressed names made every update push the whole recent segment,
  ~18 KB.)
- The largest, at 06:30, is a flush of the recent segment that triggered a merge of four segments
  into one of ~4000 messages: 125 new files. Merges are rare and grow geometrically: with the defaults
  (1000-message flushes, 4-way merges), this room merges a few times a month.
- The injected edit and deletion of old messages pushed 779 bytes (the new text goes into the recent
  segment, and the old segment's `dead` list in the manifest).
- The brief quotes 2–5 KB per FTS5 update. Here it was more because on a busy day the bot rewrites
  all of the day's rows (up to 591) in every batch.

### Years of daily updates

`node eval/longrun.ts tc39`: TC39 Delegates' whole history (49,287 messages, 1066 days with messages)
published one day at a time from an empty index, each publish committed to git, with 5 edits and 2
deletions of random earlier messages every day (far more than the archive sees), through several
merge tiers.

| per daily publish (1066) | median | 90th percentile | 99th | max | total |
|---|---|---|---|---|---|
| bytes pushed | 1.5 KB | 12.0 KB | 477 KB | 2.84 MB | 21.3 MB |

- 1008 days push only the recent segment and manifest (median 1.4 KB); 42 flush (median 129 KB); 16
  merge (median 624 KB). The largest, 2.84 MB and 2797 files, is a flush that cascaded into two
  merges, rewriting a 16K-message segment.
- In total, 21.3 MB, about 4× the final index (5.6 MB): every message is rewritten once per merge
  tier, as expected of 4-way tiered merging. The bot's FTS5 site pushes 2–17 KB a day, which would
  be about 2–18 MB over the same period, so it's comparable overall, with our pushes far smaller on
  most days and larger on a few.
- Publish takes 10 ms (median), 1 s at most (the largest merge). On irc-whatwg's 1.08M messages, a
  publish without a flush takes 190 ms, mostly counting each segment's live documents, so there's no
  need yet to maintain those counts incrementally.
- At the end: 4 segments, a 16.7 KB manifest, and no segment more than a quarter obsolete (so none
  was rewritten for that reason). The query set costs about what it does on the bulk-built index (5–36
  requests per query with the manifest and recent segment loaded); no query rejected a candidate
  except `the during:2023-03` (27, from the coarse timestamp index).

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
| `"prototype the"` | 3 | 3 | same | same | same |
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
| `"prototype the"` | 5 | 5 | same | same | same |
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
- The tokenizer is not FTS5's (letters and numbers, NFKD, accents stripped from Latin, Greek and Cyrillic, full case folding); none of
  these queries differ because of it.
- `test/search.test.ts` checks every query of a set (words, phrases, prefixes, punctuation, facets,
  dates), both orders, every page, against brute force, through 25 rounds of additions, edits,
  deletions, flushes and merges, with several block sizes; and that clients with stale manifests
  reload and resume.

## Punctuation

As the brief asks: `Array.prototype.at` and `"Array prototype at"` are the same query (the words in
sequence); `@user` and `#tc39` find `user` and `tc39`; `don't` finds "don't" but not "don" alone. An
unquoted `Array prototype at` is the three words in any order, as in the bot's current setup.

## Changes after review

An outside review (`review.md`) raised these; all were addressed except the first, by decision. (What
are now called facets were called fields at the time.)

- **Ordering.** Results are in id order, and ids follow arrival across batches, so a late arrival or
  an edit that changes a timestamp puts a message out of timestamp order. This is accepted: chat
  archives arrive in order, and edits keep their timestamp. The client sorts each page by timestamp,
  so such a message is out of order only across a page boundary. It's documented, and a test checks
  each page's order and that pagination returns every match exactly once in both orders.
- **Facet names.** The query parser accepted only letters in facet names while the indexer allowed
  digits and `_`, so `user_id:bob` was searched as text. Both now use one grammar, and
  `after`/`before`/`during` are reserved.
- **Stale aliases.** Facet values and aliases were never removed, so after deleting the only message
  by `bob`, `author:bob` matched nothing, where it should have fallen back to the prefix match
  `bobby`. Aliases are now counted per live document and published only while some document gives
  them; an alias-only change counts as an edit. A facet stays in the manifest (with an empty value
  list) after its last value goes, so that `author:bob` stays a filter and doesn't become a text
  search for "author bob".
- **Phrases on incrementally built indexes.** Common words were the 1000 most frequent with at least
  100 documents per segment, so 1000-message segments had few, and phrases cheap on a bulk-built index
  were expensive after incremental updates (`"spec the"` on the replay's layout: 86 requests and 427 KB,
  against 9 and 58 KB when bulk-built). The threshold now scales with segment size (0.5% of documents,
  up to 100), and the list is the 2000 most frequent words, which also covers `"prototype the"` on
  irc-whatwg. Measured with `node eval/layout.ts`, which rebuilds an index's segments with other
  options:

  | first page, fresh client | before: requests, KB, rejected candidates | after |
  |---|---|---|
  | replay layout (TC39), `"spec the"` | 86, 427, 113 | 17, 119, 0 |
  | replay layout (TC39), `"prototype the"` | 46, 255, 48 | 14, 89, 0 |
  | irc-whatwg, `"prototype the"` | 462, 1481, 650 | 14, 85, 0 |
  | irc-whatwg, `"the prototype"` | 105, 445, 34 | 46, 267, 0 |

  The cost: irc-whatwg grew 6% (78.6 to 83.4 MB) and all rooms 6% (99.1 to 105.1 MB). In the replay,
  the flush-and-merge push grew from 319 to 391 KB, and typical pushes are unchanged.
- **Client memory.** The client cached every file it fetched, and kept its whole request log. Now
  dictionary blocks, posting packs, document buckets and timestamp indexes share an LRU cache with a
  byte budget (`cacheBytes`, default 64 MB). Files of segments that were merged away are dropped on
  reload, and the request log keeps the last 1000 entries. A search holds on to the document buckets
  it's checking, so eviction can't drop one mid-search. Searches take an `AbortSignal`, checked on
  entry, after every network stage and before returning, so an aborted search always rejects. The randomized
  test runs a second client with a 500-byte cache.
- **Obsolete text.** A deleted message's text stayed in its segment's files until a merge, and the
  big historical segment may never merge. Now a segment more than a quarter obsolete is rewritten
  alone, and `publish({ purge: true })` (`--purge`) rewrites every segment holding obsolete text,
  for when deleted content must leave the published site. Copies in git history and caches stay.
- **Long-running updates.** Measured above ("Years of daily updates").

## Not done / possible next steps

- The author list is one file (irc-whatwg: 108 KB, 26 KB gzipped), fetched on the first `author:`
  query. It could be split by prefix.
- Document buckets dominate query bytes; a smaller payload encoding (or a shared compression
  dictionary, which `DecompressionStream` doesn't support) would help.
- Merges rebuild segments from the build state rather than merging files; fine at this scale
  (irc-whatwg builds from scratch in 25 s).
- Merges are the bulk of what's pushed over years (see the long run): about 4× the final index size.
  A larger merge factor would trade fewer rewrites for more segments per query.
