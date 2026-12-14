// Shared helper for the recording tools: serves docs/ on localhost and drives headless Chrome over
// the DevTools protocol. Needs Node >= 22 (built-in WebSocket) and google-chrome.

import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
export const viewerDir = path.resolve(here, '..'); // docs/static/pipeline
export const siteRoot = path.resolve(viewerDir, '..', '..'); // docs/

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Parse "--key value" / "--flag" arguments into an object.
export function parseArgs(argv = process.argv.slice(2)) {
  return Object.fromEntries(
    argv.reduce((acc, a, i, all) => {
      if (a.startsWith('--')) acc.push([a.slice(2), all[i + 1] && !all[i + 1].startsWith('--') ? all[i + 1] : true]);
      return acc;
    }, []),
  );
}

export async function startBrowser({ chrome = 'google-chrome', width = 960, height = 600 } = {}) {
  const httpPort = 8790 + Math.floor(Math.random() * 100);
  const cdpPort = 9330 + Math.floor(Math.random() * 100);
  const server = spawn('python3', ['-m', 'http.server', String(httpPort), '--bind', '127.0.0.1'], {
    cwd: siteRoot, stdio: 'ignore',
  });
  const profile = mkdtempSync(path.join(tmpdir(), 'ttrg-rec-'));
  const browser = spawn(chrome, [
    '--headless=new', `--remote-debugging-port=${cdpPort}`, `--user-data-dir=${profile}`,
    '--no-first-run', '--hide-scrollbars', '--enable-unsafe-swiftshader', '--use-angle=swiftshader',
    `--window-size=${width},${height}`, 'about:blank',
  ], { stdio: 'ignore' });

  let ws = null;
  const cleanup = () => {
    try { ws?.close(); } catch {}
    browser.kill();
    server.kill();
    try { rmSync(profile, { recursive: true, force: true }); } catch {}
  };
  process.on('exit', cleanup);

  for (let i = 0; i < 100 && !ws; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json();
      const page = list.find((p) => p.type === 'page');
      if (page) {
        const sock = new WebSocket(page.webSocketDebuggerUrl);
        await new Promise((res, rej) => { sock.onopen = res; sock.onerror = rej; });
        ws = sock;
        break;
      }
    } catch {}
    await sleep(200);
  }
  if (!ws) { cleanup(); throw new Error('could not connect to Chrome'); }

  let msgId = 0;
  const pending = new Map();
  const errors = [];
  ws.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.id && pending.has(msg.id)) {
      const { res, rej } = pending.get(msg.id);
      pending.delete(msg.id);
      msg.error ? rej(new Error(JSON.stringify(msg.error))) : res(msg.result);
    } else if (msg.method === 'Runtime.exceptionThrown') {
      errors.push(msg.params.exceptionDetails.exception?.description || msg.params.exceptionDetails.text);
    } else if (msg.method === 'Runtime.consoleAPICalled' && ['error', 'warning'].includes(msg.params.type)) {
      errors.push(`console.${msg.params.type}: ${msg.params.args.map((a) => a.value ?? a.description).join(' ')}`);
    } else if (msg.method === 'Log.entryAdded' && msg.params.entry.level === 'error') {
      errors.push(`log: ${msg.params.entry.text} ${msg.params.entry.url || ''}`);
    }
  };
  const send = (method, params = {}) => new Promise((res, rej) => {
    const id = ++msgId;
    pending.set(id, { res, rej });
    ws.send(JSON.stringify({ id, method, params }));
  });
  const evaluate = async (expr) => {
    const r = await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || 'evaluate failed');
    return r.result.value;
  };
  await send('Runtime.enable');
  await send('Log.enable');
  await send('Page.enable');

  return {
    errors,
    evaluate,
    // Open static/pipeline/<page>.html?capture&<query> at the given size and wait for window.__ready.
    async open(page, query, w, h, { transparent = false } = {}) {
      await send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1, mobile: false });
      if (transparent) await send('Emulation.setDefaultBackgroundColorOverride', { color: { r: 0, g: 0, b: 0, a: 0 } });
      await send('Page.navigate', { url: `http://127.0.0.1:${httpPort}/static/pipeline/${page}.html?capture&${query}` });
      for (let i = 0; i < 300; i++) {
        if (await evaluate('window.__ready === true').catch(() => false)) return;
        await sleep(100);
      }
      throw new Error(`${page} did not become ready. Errors: ${errors.join('\n')}`);
    },
    async shot(file, format = 'jpeg', quality = 90) {
      const { data } = await send('Page.captureScreenshot', { format, quality: format === 'jpeg' ? quality : undefined });
      writeFileSync(file, Buffer.from(data, 'base64'));
    },
    reportErrors() {
      if (errors.length) {
        console.log(`\n${errors.length} console error(s)/warning(s):\n${errors.join('\n')}`);
        return false;
      }
      console.log('no console errors');
      return true;
    },
    close: cleanup,
  };
}
