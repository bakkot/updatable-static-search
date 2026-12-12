// Command-line parsing for the eval scripts: util.parseArgs (strict, so unknown options are errors),
// a bound on the number of positional arguments, and --help. Prints the usage and exits on errors.

import { parseArgs, type ParseArgsConfig } from 'node:util';

type Options = NonNullable<ParseArgsConfig['options']>;

export function cli<const O extends Options>(
  usage: string,
  options: O,
  positionals: { min?: number; max: number },
) {
  const fail = (message: string): never => {
    console.error(`${message}\n${usage}`);
    process.exit(1);
  };
  let parsed;
  try {
    parsed = parseArgs({ options: { ...options, help: { type: 'boolean', short: 'h' } } as O & { help: { type: 'boolean'; short: 'h' } }, allowPositionals: true, strict: true });
  } catch (e) {
    return fail((e as Error).message);
  }
  if ((parsed.values as { help?: boolean }).help) {
    console.log(usage);
    process.exit(0);
  }
  const n = parsed.positionals.length;
  if (n < (positionals.min ?? 0) || n > positionals.max) {
    const min = positionals.min ?? 0;
    const want = min === positionals.max ? `${min}` : positionals.max === Infinity ? `at least ${min}` : `${min} to ${positionals.max}`;
    fail(`expected ${want} positional argument${want === '1' ? '' : 's'}, got ${n}`);
  }
  return { values: parsed.values, positionals: parsed.positionals, fail };
}

// a number, or exits with the usage
export function num(s: string | undefined, name: string, fail: (m: string) => never): number | undefined {
  if (s === undefined) return undefined;
  const v = Number(s);
  if (s.trim() === '' || !Number.isFinite(v)) fail(`${name} must be a number, not "${s}"`);
  return v;
}
