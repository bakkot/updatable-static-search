// Merges the "ours" columns of one benchmark table with the FTS5 columns of another.
// Usage: node eval/merge-bench.ts <ours.md> <full.md>
import fs from 'node:fs';
import { cli } from './args.ts';
const [oursFile, fullFile] = cli('usage: node eval/merge-bench.ts <ours.md> <full.md>', {}, { min: 2, max: 2 }).positionals;
const rows = (f: string) => fs.readFileSync(f, 'utf8').split('\n').filter(l => l.startsWith('| `'));
const full = new Map(rows(fullFile).map(l => [l.split(' | ')[0], l.split('|')]));
const lines = fs.readFileSync(oursFile, 'utf8').split('\n').filter(l => l !== '');
for (const l of lines) {
  if (!l.startsWith('| `')) {
    console.log(l);
    continue;
  }
  const o = l.split('|');
  const f = full.get(l.split(' | ')[0]);
  // cells: 0 '', 1 query, 2 results, 3-10 ours, 11-18 FTS5
  console.log([...o.slice(0, 11), ...(f ? f.slice(11, 19) : o.slice(11, 19)), ''].join('|'));
}
