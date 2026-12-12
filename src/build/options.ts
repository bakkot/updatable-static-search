// Indexer options: defaults and validation.

import { DEFAULT_SEGMENT_OPTIONS, type SegmentOptions } from './segment.ts';

export interface IndexerOptions extends SegmentOptions {
  /** Flush the recent segment to an indexed segment once it has this many documents... */
  recentMaxDocs: number;
  /** ... or this many bytes of JSON. */
  recentMaxBytes: number;
  /** Merge this many indexed segments of similar size (at least 2). */
  mergeFactor: number;
  /** Rewrite a segment when more than this fraction of its documents are obsolete (edited or deleted). */
  maxDeadFraction: number;
}

export const DEFAULT_OPTIONS: IndexerOptions = {
  ...DEFAULT_SEGMENT_OPTIONS,
  recentMaxDocs: 1000,
  recentMaxBytes: 128 * 1024,
  mergeFactor: 4,
  maxDeadFraction: 0.25,
};

// [min, max, integer]
const RULES: Record<keyof IndexerOptions, [number, number, boolean]> = {
  bucketBits: [0, 24, true],
  tsGroupBits: [0, 30, true],
  dictBlockBytes: [1, 2 ** 24, true],
  inlineBytes: [0, 2 ** 16, true],
  chunkBytes: [1, 2 ** 24, true],
  packBytes: [1, 2 ** 26, true],
  commonWords: [0, 2 ** 20, true],
  commonMinDf: [1, Number.MAX_SAFE_INTEGER, true],
  commonMinFraction: [0, 1, false],
  recentMaxDocs: [1, Number.MAX_SAFE_INTEGER, true],
  recentMaxBytes: [1, Number.MAX_SAFE_INTEGER, true],
  mergeFactor: [2, 1024, true],
  maxDeadFraction: [0, 1, false],
};

export const OPTION_NAMES = Object.keys(RULES) as (keyof IndexerOptions)[];

/**
 * Throws a RangeError naming the first unknown or out-of-range option. An option given as undefined
 * is ignored (it means the default or saved value), unless `complete`, when every option must have
 * a value.
 */
export function validateIndexerOptions(opts: object, complete = false): asserts opts is Partial<IndexerOptions> {
  if (complete) {
    for (const k of OPTION_NAMES) if ((opts as Record<string, unknown>)[k] === undefined) throw new RangeError(`option ${k} has no value`);
  }
  for (const [k, v] of Object.entries(opts)) {
    if (!Object.hasOwn(RULES, k)) throw new RangeError(`unknown option ${k}`);
    if (v === undefined) continue;
    const [min, max, integer] = RULES[k as keyof IndexerOptions];
    if (typeof v !== 'number' || !Number.isFinite(v) || v < min || v > max || (integer && !Number.isInteger(v))) {
      throw new RangeError(`option ${k} must be ${integer ? 'an integer' : 'a number'} from ${min} to ${max}, not ${JSON.stringify(v)}`);
    }
  }
}

/** The options which have values: an option given as undefined means the default or saved value. */
export function definedOptions(opts: Partial<IndexerOptions>): Partial<IndexerOptions> {
  return Object.fromEntries(Object.entries(opts).filter(([, v]) => v !== undefined));
}

/** Parses `name=value` assignments (as given on a command line) into validated options. */
export function parseOptionAssignments(assignments: readonly string[]): Partial<IndexerOptions> {
  const out: Record<string, number> = {};
  for (const a of assignments) {
    const m = /^([A-Za-z]+)=(.+)$/.exec(a);
    if (m == null) throw new RangeError(`malformed option "${a}": use name=value`);
    if (!Object.hasOwn(RULES, m[1])) throw new RangeError(`unknown option ${m[1]}`);
    const v = Number(m[2]);
    if (m[2].trim() === '' || Number.isNaN(v)) throw new RangeError(`option ${m[1]} must be a number, not "${m[2]}"`);
    out[m[1]] = v;
  }
  validateIndexerOptions(out);
  return out;
}
