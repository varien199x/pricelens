import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export function findChromiumBinary(explicitPath = null) {
  if (explicitPath && fs.existsSync(explicitPath)) return explicitPath;
  if (process.env.PRICELENS_BROWSER && fs.existsSync(process.env.PRICELENS_BROWSER)) {
    return process.env.PRICELENS_BROWSER;
  }
  const candidates =
    process.platform === 'win32'
      ? [
          'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
          'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
          path.join(process.env.LocalAppData || '', 'Google\\Chrome\\Application\\chrome.exe'),
          'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
          'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'
        ]
      : process.platform === 'darwin'
        ? [
            '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
            '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
            '/Applications/Chromium.app/Contents/MacOS/Chromium'
          ]
        : ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/microsoft-edge'];

  for (const c of candidates) {
    if (c && fs.existsSync(c)) return c;
  }
  throw new Error('No Chrome/Chromium/Edge binary found. Set PRICELENS_BROWSER=/path/to/chrome.');
}

export class CdpClient {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.ws = null;
    this.nextId = 1;
    this.pending = new Map();
    this.eventListeners = new Map();
  }

  async connect() {
    await new Promise((resolve, reject) => {
      const ws = new WebSocket(this.wsUrl);
      this.ws = ws;
      ws.addEventListener('open', () => resolve());
      ws.addEventListener('error', (err) => reject(err));
      ws.addEventListener('message', (event) => {
        const msg = JSON.parse(event.data);
        if (msg.id !== undefined) {
          const waiter = this.pending.get(msg.id);
          if (waiter) {
            this.pending.delete(msg.id);
            if (msg.error) {
              waiter.reject(new Error(`CDP ${waiter.method}: ${msg.error.message}`));
            } else {
              waiter.resolve(msg.result);
            }
          }
        } else if (msg.method) {
          const key = `${msg.sessionId || ''}:${msg.method}`;
          const handlers = this.eventListeners.get(key);
          if (handlers) {
            for (const fn of [...handlers]) fn(msg.params);
          }
          const wildcard = this.eventListeners.get(`*:${msg.method}`);
          if (wildcard) {
            for (const fn of [...wildcard]) fn(msg.params, msg.sessionId);
          }
        }
      });
    });
  }

  send(method, params = {}, sessionId = undefined) {
    return new Promise((resolve, reject) => {
      const id = this.nextId++;
      this.pending.set(id, { resolve, reject, method });
      const payload = sessionId ? { id, method, params, sessionId } : { id, method, params };
      this.ws.send(JSON.stringify(payload));
    });
  }

  on(method, handler, sessionId = '') {
    const key = `${sessionId}:${method}`;
    if (!this.eventListeners.has(key)) this.eventListeners.set(key, new Set());
    this.eventListeners.get(key).add(handler);
    return () => this.eventListeners.get(key)?.delete(handler);
  }

  waitForEvent(method, sessionId = '', timeoutMs = 15_000, predicate = null) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        off();
        reject(new Error(`Timed out waiting for CDP event ${method}`));
      }, timeoutMs);
      const off = this.on(
        method,
        (params) => {
          if (!predicate || predicate(params)) {
            clearTimeout(timer);
            off();
            resolve(params);
          }
        },
        sessionId
      );
    });
  }

  close() {
    try {
      this.ws?.close();
    } catch {}
  }
}

export async function launchChromiumCdp(options = {}) {
  const binary = findChromiumBinary(options.browserPath);
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pricelens-cdp-'));
  const args = [
    options.headless === false ? '' : '--headless=new',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-crash-reporter',
    '--disable-breakpad',
    '--no-sandbox',
    '--disable-gpu',
    '--remote-debugging-port=0',
    options.enableExtensions ? '--enable-unsafe-extension-debugging' : '',
    `--user-data-dir=${userDataDir}`,
    'about:blank'
  ].filter(Boolean);

  const proc = spawn(binary, args, { stdio: ['ignore', 'pipe', 'pipe'] });

  const wsUrl = await new Promise((resolve, reject) => {
    let stderr = '';
    const timer = setTimeout(() => {
      proc.kill();
      reject(new Error(`Chrome did not start CDP within timeout. stderr:\n${stderr.slice(0, 800)}`));
    }, 15_000);

    proc.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
      const match = stderr.match(/DevTools listening on (ws:\/\/[^\r\n]+)/);
      if (match) {
        clearTimeout(timer);
        resolve(match[1]);
      }
    });

    proc.on('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`Chrome exited early (${code}). stderr:\n${stderr.slice(0, 800)}`));
    });
  });

  const cdp = new CdpClient(wsUrl);
  await cdp.connect();

  const cleanup = async () => {
    try {
      await cdp.send('Browser.close').catch(() => {});
    } catch {}
    cdp.close();
    await new Promise((resolve) => {
      const t = setTimeout(() => {
        try {
          proc.kill('SIGKILL');
        } catch {}
        resolve();
      }, 2500);
      proc.once('exit', () => {
        clearTimeout(t);
        resolve();
      });
    });
    // Retry profile cleanup briefly for Windows file-handle release
    for (let i = 0; i < 6; i++) {
      try {
        fs.rmSync(userDataDir, { recursive: true, force: true });
        break;
      } catch {
        await new Promise((r) => setTimeout(r, 150));
      }
    }
  };

  return { cdp, proc, userDataDir, cleanup };
}
