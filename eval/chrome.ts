// A minimal Chrome DevTools Protocol driver (no dependencies): launches headless Chrome and evaluates
// scripts in pages, each in its own browser context (so with its own, empty, HTTP cache).

import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const CHROME = process.env.CHROME ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

export class Chrome {
  private ws!: WebSocket;
  private proc!: ChildProcess;
  private dataDir!: string;
  private nextId = 1;
  private pending = new Map<number, { res: (v: any) => void; rej: (e: Error) => void }>();

  static async launch(): Promise<Chrome> {
    const c = new Chrome();
    c.dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bench-chrome-'));
    c.proc = spawn(CHROME, [
      '--headless=new', '--remote-debugging-port=0', `--user-data-dir=${c.dataDir}`, '--ignore-certificate-errors',
      '--no-first-run', '--no-default-browser-check', '--disable-extensions', '--disable-background-networking', 'about:blank',
    ], { stdio: 'ignore' });
    const portFile = path.join(c.dataDir, 'DevToolsActivePort');
    for (let i = 0; !fs.existsSync(portFile) || fs.readFileSync(portFile, 'utf8').split('\n').length < 2; i++) {
      if (i > 200) throw new Error('Chrome did not start');
      await new Promise(r => setTimeout(r, 50));
    }
    const [port, wsPath] = fs.readFileSync(portFile, 'utf8').split('\n');
    c.ws = new WebSocket(`ws://127.0.0.1:${port}${wsPath}`);
    await new Promise((res, rej) => {
      c.ws.onopen = res;
      c.ws.onerror = rej;
    });
    c.ws.onmessage = ev => {
      const msg = JSON.parse(String(ev.data));
      if (process.env.CDP_DEBUG && msg.method != null && /console|exception|Log\.entry/i.test(msg.method)) {
        console.error('[cdp]', msg.method, JSON.stringify(msg.params).slice(0, 600));
      }
      const p = msg.id != null ? c.pending.get(msg.id) : undefined;
      if (p == null) return;
      c.pending.delete(msg.id);
      if (msg.error) p.rej(new Error(msg.error.message));
      else p.res(msg.result);
    };
    return c;
  }

  send(method: string, params: object = {}, sessionId?: string): Promise<any> {
    const id = this.nextId++;
    this.ws.send(JSON.stringify({ id, method, params, sessionId }));
    return new Promise((res, rej) => this.pending.set(id, { res, rej }));
  }

  async newPage(url: string): Promise<Page> {
    const { browserContextId } = await this.send('Target.createBrowserContext', { disposeOnDetach: true });
    const { targetId } = await this.send('Target.createTarget', { url: 'about:blank', browserContextId });
    const { sessionId } = await this.send('Target.attachToTarget', { targetId, flatten: true });
    const page = new Page(this, sessionId, browserContextId);
    if (process.env.CDP_DEBUG) {
      await this.send('Runtime.enable', {}, sessionId);
      await this.send('Log.enable', {}, sessionId);
      await this.send('Target.setAutoAttach', { autoAttach: true, flatten: true, waitForDebuggerOnStart: false }, sessionId);
    }
    await this.send('Page.navigate', { url }, sessionId);
    for (let i = 0; (await page.eval('document.readyState')) !== 'complete' || (await page.eval('location.href')) === 'about:blank'; i++) {
      if (i > 400) throw new Error('page did not load');
      await new Promise(r => setTimeout(r, 25));
    }
    return page;
  }

  async close(): Promise<void> {
    this.ws.close();
    this.proc.kill();
    await new Promise(r => setTimeout(r, 200));
    fs.rmSync(this.dataDir, { recursive: true, force: true });
  }
}

export class Page {
  readonly chrome: Chrome;
  readonly sessionId: string;
  readonly contextId: string;
  constructor(chrome: Chrome, sessionId: string, contextId: string) {
    this.chrome = chrome;
    this.sessionId = sessionId;
    this.contextId = contextId;
  }

  async eval<T = unknown>(expression: string): Promise<T> {
    const r = await this.chrome.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, this.sessionId);
    if (r.exceptionDetails) throw new Error(`in page: ${r.exceptionDetails.exception?.description ?? r.exceptionDetails.text}`);
    return r.result.value as T;
  }

  async close(): Promise<void> {
    await this.chrome.send('Target.disposeBrowserContext', { browserContextId: this.contextId });
  }
}
