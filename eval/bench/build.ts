// Bundles the benchmark pages' scripts into eval-out/site/bench/.
import fs from 'node:fs';
import path from 'node:path';
import * as esbuild from 'esbuild';
import { SITE } from '../common.ts';
import { cli } from '../args.ts';

export function buildBench(): void {
  const out = path.join(SITE, 'bench');
  fs.mkdirSync(out, { recursive: true });
  const httpvfs = path.join(import.meta.dirname, '..', '..', 'matrix-archive-bot', 'node_modules');
  esbuild.buildSync({
    entryPoints: { ours: path.join(import.meta.dirname, 'ours-entry.ts'), fts5: path.join(import.meta.dirname, 'fts5-entry.ts') },
    outdir: out, bundle: true, minify: true, format: 'esm', nodePaths: [httpvfs], logLevel: 'warning',
  });
  for (const f of ['sqlite.worker.js', 'sql-wasm.wasm']) {
    fs.copyFileSync(path.join(httpvfs, 'sql.js-httpvfs', 'dist', f), path.join(out, f));
  }
  fs.writeFileSync(path.join(out, 'index.html'), '<!doctype html><meta charset="utf-8"><title>bench</title>\n');

  // the demo page
  const demo = path.join(SITE, 'demo');
  fs.mkdirSync(demo, { recursive: true });
  esbuild.buildSync({
    entryPoints: [path.join(import.meta.dirname, '..', '..', 'src', 'client', 'browser.ts')],
    outfile: path.join(demo, 'search-client.js'), bundle: true, minify: true, format: 'esm', logLevel: 'warning',
  });
  fs.copyFileSync(path.join(import.meta.dirname, '..', 'demo', 'index.html'), path.join(demo, 'index.html'));
}

if (import.meta.main) {
  cli('usage: node eval/bench/build.ts   (bundles the benchmark and demo pages into eval-out/site)', {}, { max: 0 });
  buildBench();
}
