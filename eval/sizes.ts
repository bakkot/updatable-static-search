// Breaks down a published index's size by kind of file.
// Usage: node eval/sizes.ts <index dir>
import fs from 'node:fs';
import path from 'node:path';
import { cli } from './args.ts';

export function sizes(dir: string): Record<string, { bytes: number; files: number }> {
  const out: Record<string, { bytes: number; files: number }> = {};
  for (const e of fs.readdirSync(dir, { withFileTypes: true, recursive: true })) {
    if (!e.isFile()) continue;
    const rel = path.relative(dir, path.join(e.parentPath, e.name));
    const kind = e.name === 'ts.bin' ? 'timestamps' : rel.startsWith('seg/')
      ? { t: 'dictionary', p: 'postings', d: 'documents' }[e.name[0]] ?? (e.name === 'ts.bin' ? 'timestamps' : 'other')
      : rel.split('/')[0];
    out[kind] ??= { bytes: 0, files: 0 };
    out[kind].bytes += fs.statSync(path.join(dir, rel)).size;
    out[kind].files++;
  }
  return out;
}

if (import.meta.main) {
  const s = sizes(cli('usage: node eval/sizes.ts <index dir>', {}, { min: 1, max: 1 }).positionals[0]);
  let total = 0;
  for (const [k, v] of Object.entries(s)) {
    total += v.bytes;
    console.log(`${k.padEnd(12)} ${(v.bytes / 1e6).toFixed(2).padStart(8)} MB ${String(v.files).padStart(6)} files, avg ${(v.bytes / v.files / 1024).toFixed(1)} KB`);
  }
  console.log(`${'total'.padEnd(12)} ${(total / 1e6).toFixed(2).padStart(8)} MB`);
}
