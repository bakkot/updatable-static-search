// A static file server for benchmarks: HTTP/2 over TLS (as on GitHub Pages; with HTTP/1.1, browsers
// would only make 6 requests at a time), with range requests, gzip for text, ETags, and a simulated
// network: each response is delayed by `latency` ms and paced through a shared link of `mbps`.
// Every request is logged with its arrival time, the time its response was complete, and body bytes.

import http2 from 'node:http2';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { execFileSync } from 'node:child_process';
import { cli, num } from './args.ts';

export interface LogEntry {
  path: string;
  range: string | null;
  status: number;
  bytes: number;
  arrive: number;
  done: number;
}

export interface Server {
  port: number;
  log: LogEntry[];
  setNetwork(latency: number, mbps: number): void;
  close(): Promise<void>;
}

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.json': 'application/json',
  '.wasm': 'application/wasm', '.css': 'text/css',
};

function cert(dir: string): { key: Buffer; cert: Buffer } {
  const key = path.join(dir, 'key.pem');
  const crt = path.join(dir, 'cert.pem');
  if (!fs.existsSync(crt)) {
    fs.mkdirSync(dir, { recursive: true });
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', crt, '-days', '365', '-subj', '/CN=localhost'], { stdio: 'ignore' });
  }
  return { key: fs.readFileSync(key), cert: fs.readFileSync(crt) };
}

export function startServer(root: string, certDir: string, port = 0): Promise<Server> {
  let latency = 0;
  let rate = Infinity; // bytes per ms
  let linkFree = 0;
  const log: LogEntry[] = [];
  const server = http2.createSecureServer({ ...cert(certDir), allowHTTP1: true });
  server.on('session', s => {
    sessions.add(s);
    s.on('close', () => sessions.delete(s));
  });
  server.on('stream', (stream: http2.ServerHttp2Stream, headers) => {
    const arrive = performance.now();
    stream.on('error', e => process.env.SERVER_DEBUG && console.error('[server] stream error', e.message));
    if (process.env.SERVER_DEBUG) console.error('[server]', headers[':method'], headers[':path'], headers['range'] ?? '');
    const url = new URL(String(headers[':path']), 'https://x');
    const rel = decodeURIComponent(url.pathname);
    let file = path.join(root, path.normalize(rel).replace(/^(\.\.[/\\])+/, ''));
    if (rel.endsWith('/')) file = path.join(file, 'index.html');
    const range = (headers['range'] as string | undefined) ?? null;
    const respond = (status: number, hdrs: Record<string, string | number>, body: Buffer) => {
      const finish = Math.max(arrive + latency, linkFree) + body.length / rate;
      linkFree = finish;
      setTimeout(() => {
        if (process.env.SERVER_DEBUG) console.error('[server] respond', rel, status, body.length, stream.destroyed, stream.closed, stream.writable);
        if (stream.destroyed || stream.closed) return;
        try {
          if (headers[':method'] === 'HEAD') {
            stream.respond({ ':status': status, ...hdrs, 'content-length': body.length }, { endStream: true });
          } else {
            stream.respond({ ':status': status, ...hdrs, 'content-length': body.length });
            stream.end(body);
          }
        } catch (e) {
          if (process.env.SERVER_DEBUG) console.error('[server] respond failed', e);
          return;
        }
        log.push({ path: rel + url.search, range, status, bytes: body.length, arrive, done: performance.now() });
      }, Math.max(0, finish - performance.now()));
    };
    let stat: fs.Stats | null = null;
    try {
      stat = fs.statSync(file);
    } catch {}
    if (stat == null || !stat.isFile()) {
      respond(404, {}, Buffer.from('not found'));
      return;
    }
    const etag = `"${stat.size}-${stat.mtimeMs}"`;
    const type = TYPES[path.extname(file)] ?? 'application/octet-stream';
    // like GitHub Pages: everything may be cached for 10 minutes, then revalidated
    const common = { 'content-type': type, etag, 'cache-control': 'max-age=600', 'access-control-allow-origin': '*', 'accept-ranges': 'bytes' };
    if (headers['if-none-match'] === etag) {
      respond(304, common, Buffer.alloc(0));
      return;
    }
    let body = fs.readFileSync(file);
    if (range != null) {
      const m = /^bytes=(\d+)-(\d*)$/.exec(range);
      if (m != null) {
        const start = Number(m[1]);
        const end = m[2] === '' ? body.length - 1 : Math.min(Number(m[2]), body.length - 1);
        respond(206, { ...common, 'content-range': `bytes ${start}-${end}/${body.length}` }, body.subarray(start, end + 1));
        return;
      }
    }
    const accept = String(headers['accept-encoding'] ?? '');
    if (/^text|json|javascript|wasm/.test(type) && accept.includes('gzip')) {
      body = zlib.gzipSync(body);
      respond(200, { ...common, 'content-encoding': 'gzip' }, body);
      return;
    }
    respond(200, common, body);
  });
  return new Promise(res => {
    server.listen(port, '127.0.0.1', () => {
      const addr = server.address();
      res({
        port: typeof addr === 'object' && addr != null ? addr.port : port,
        log,
        setNetwork(l: number, mbps: number) {
          latency = l;
          rate = mbps === Infinity ? Infinity : (mbps * 1e6) / 8 / 1000;
        },
        close: () => new Promise<void>(r => {
          server.close(() => r());
          // close idle HTTP/2 sessions
          for (const s of sessions) s.destroy();
        }),
      });
    });
  });
}
const sessions = new Set<http2.ServerHttp2Session>();

if (import.meta.main) {
  const { values, positionals, fail } = cli('usage: node eval/server.ts [root dir] [--port N (default 8443)]   (env LATENCY: ms, MBPS: Mbit/s)', {
    port: { type: 'string', default: '8443' },
  }, { max: 1 });
  const root = positionals[0] ?? path.join(import.meta.dirname, '..', 'eval-out', 'site');
  const s = await startServer(root, path.join(import.meta.dirname, '..', 'eval-out', 'cert'), num(values.port, '--port', fail)!);
  s.setNetwork(Number(process.env.LATENCY ?? 0), Number(process.env.MBPS ?? Infinity));
  console.log(`serving ${root} at https://localhost:${s.port}/`);
}
