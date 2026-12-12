// The FTS5 baseline in the browser, as matrix-archive-bot's search page uses it (but without its 512 KB read limit).
// @ts-expect-error resolved from matrix-archive-bot's node_modules when bundling
import { createDbWorker } from 'sql.js-httpvfs';

export async function open(configUrl: string) {
  const worker = await createDbWorker(
    [{ from: 'jsonconfig', configUrl: new URL(configUrl, location.href).href }],
    new URL('sqlite.worker.js', import.meta.url).href,
    new URL('sql-wasm.wasm', import.meta.url).href,
    1e10,
  );
  await worker.db.query('select 1');
  return worker;
}

export async function query(worker: { db: { query(sql: string): Promise<unknown[]> } }, sql: string) {
  return worker.db.query(sql);
}
