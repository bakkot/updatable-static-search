#!/usr/bin/env node
// Command-line indexer: applies updates from JSON lines on stdin (or files), then publishes.
//
//   static-search --state build/state.db --out site/search [--purge] [--option name=value ...] [file.jsonl ...]
//
// Each line is either a document to add or replace:
//   {"key": "...", "ts": 1700000000000, "text": "...", "fields": {"author": {"value": "...", "aliases": ["..."]}}, "payload": {...}}
// or a deletion:
//   {"delete": "key"}
// Prints a summary of what was published, as JSON.

import fs from 'node:fs';
import readline from 'node:readline';
import { parseArgs } from 'node:util';

import { Indexer, DEFAULT_OPTIONS, type IndexerOptions, type InputDoc } from './build/indexer.ts';

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    state: { type: 'string' },
    out: { type: 'string' },
    option: { type: 'string', multiple: true, default: [] },
    purge: { type: 'boolean' },
    help: { type: 'boolean', short: 'h' },
  },
});

if (values.help || values.state == null || values.out == null) {
  console.error(`usage: static-search --state <state.db> --out <dir> [--purge] [--option name=value ...] [file.jsonl ...]
  --purge: rewrite every segment holding deleted documents or old versions of edited ones
options (and defaults): ${Object.entries(DEFAULT_OPTIONS).map(([k, v]) => `${k}=${v}`).join(' ')}`);
  process.exit(values.help ? 0 : 1);
}

const opts: Partial<IndexerOptions> = {};
for (const o of values.option) {
  const [k, v] = o.split('=');
  if (!(k in DEFAULT_OPTIONS)) throw new Error(`unknown option ${k}`);
  (opts as Record<string, number>)[k] = Number(v);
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
