#!/usr/bin/env node
// Command-line indexer: applies updates from JSON lines on stdin (or files), then publishes.
//
//   static-search --state build/state.db --out site/search [--purge] [--option name=value ...] [file.jsonl ...]
//
// Each line is either a document to add or replace:
//   {"key": "...", "ts": 1700000000000, "text": "...", "facets": {"author": {"value": "...", "aliases": ["..."]}}, "payload": {...}}
// or a deletion:
//   {"delete": "key"}
// Prints a summary of what was published, as JSON.

import fs from 'node:fs';
import readline from 'node:readline';
import { parseArgs } from 'node:util';

import { Indexer, DEFAULT_OPTIONS, parseOptionAssignments, type IndexerOptions, type InputDoc } from './build/indexer.ts';

const USAGE = `usage: static-search --state <state.db> --out <dir> [--purge] [--option name=value ...] [file.jsonl ...]
  --state   the state database (keep it between runs; the output directory is made from it)
  --out     the published index's directory
  --purge   rewrite every segment holding deleted documents or old versions of edited ones
  --option  an indexer option; options (and defaults): ${Object.entries(DEFAULT_OPTIONS).map(([k, v]) => `${k}=${v}`).join(' ')}
Reads JSON lines from the files, or stdin if none.`;

function fail(message: string): never {
  console.error(`${message}\n${USAGE}`);
  process.exit(1);
}

let parsed;
try {
  parsed = parseArgs({
    allowPositionals: true,
    options: {
      state: { type: 'string' },
      out: { type: 'string' },
      option: { type: 'string', multiple: true, default: [] },
      purge: { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });
} catch (e) {
  fail((e as Error).message);
}
const { values, positionals } = parsed;
if (values.help) {
  console.log(USAGE);
  process.exit(0);
}
if (values.state == null || values.out == null) fail('--state and --out are required');

let opts: Partial<IndexerOptions>;
try {
  opts = parseOptionAssignments(values.option);
} catch (e) {
  fail((e as Error).message);
}

const indexer = new Indexer(values.state, values.out, opts);
let upserts: InputDoc[] = [];
let deletes: string[] = [];
const counts = { added: 0, updated: 0, unchanged: 0, deleted: 0 };
const flush = () => {
  const c = indexer.upsert(upserts);
  counts.added += c.added;
  counts.updated += c.updated;
  counts.unchanged += c.unchanged;
  counts.deleted += indexer.delete(deletes);
  upserts = [];
  deletes = [];
};
const inputs = positionals.length > 0 ? positionals.map(f => fs.createReadStream(f)) : [process.stdin];
for (const input of inputs) {
  for await (const line of readline.createInterface({ input, crlfDelay: Infinity })) {
    if (line.trim() === '') continue;
    const obj = JSON.parse(line);
    if (typeof obj.delete === 'string') {
      // keep the order of operations: apply pending upserts first
      if (upserts.length > 0) flush();
      deletes.push(obj.delete);
    } else {
      if (deletes.length > 0) flush();
      upserts.push(obj as InputDoc);
      if (upserts.length >= 50_000) flush();
    }
  }
}
flush();
const result = indexer.publish({ purge: values.purge });
indexer.close();
console.log(JSON.stringify({
  ...counts,
  flushed: result.flushed,
  merged: result.merged,
  rewritten: result.rewritten,
  segments: result.manifest.segments.length,
  recentDocs: result.manifest.recent != null,
  removedFiles: result.removedFiles.length,
}));
