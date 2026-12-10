#!/usr/bin/env node
// Records poster.jpg and fallback.mp4 for the pipeline viewer by driving headless Chrome
// over the DevTools protocol. Needs: Node >= 22 (built-in WebSocket), google-chrome, ffmpeg.
//
//   node docs/static/pipeline/tools/record.mjs                    # poster.jpg + fallback.mp4
//   node docs/static/pipeline/tools/record.mjs --frames 3,10,20 --out /tmp/frames   # stills only
//   node docs/static/pipeline/tools/record.mjs --page compare     # compare_poster.jpg (tomogram comparison)
//   options: --map etz_2  --fps 24  --size 960x600  --chrome /usr/bin/google-chrome

import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const viewerDir = path.resolve(here, '..');
const siteRoot = path.resolve(viewerDir, '..', '..'); // docs/

const args = Object.fromEntries(
  process.argv.slice(2).reduce((acc, a, i, all) => {
    if (a.startsWith('--')) acc.push([a.slice(2), all[i + 1] && !all[i + 1].startsWith('--') ? all[i + 1] : true]);
    return acc;
  }, []),
);
const MAP = args.map || 'etz_2';
const PAGE = (args.page || 'index').replace(/[^\w-]/g, '');
const FPS = +(args.fps || 24);
const [W, H] = (args.size || '960x600').split('x').map(Number);
const CHROME = args.chrome || 'google-chrome';
const HTTP_PORT = 8790 + Math.floor(Math.random() * 100);
const CDP_PORT = 9330 + Math.floor(Math.random() * 100);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const server = spawn('python3', ['-m', 'http.server', String(HTTP_PORT), '--bind', '127.0.0.1'], {
  cwd: siteRoot, stdio: 'ignore',
});
const profile = mkdtempSync(path.join(tmpdir(), 'ttrg-rec-'));
const chrome = spawn(CHROME, [
  '--headless=new', `--remote-debugging-port=${CDP_PORT}`, `--user-data-dir=${profile}`,
  '--no-first-run', '--hide-scrollbars', '--enable-unsafe-swiftshader', '--use-angle=swiftshader',
  `--window-size=${W},${H}`, 'about:blank',
], { stdio: 'ignore' });

function cleanup() {
  chrome.kill();
  server.kill();
  try { rmSync(profile, { recursive: true, force: true }); } catch {}
}
process.on('exit', cleanup);

async function cdpConnect() {
  for (let i = 0; i < 100; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)).json();
      const page = list.find((p) => p.type === 'page');
      if (page) {
        const ws = new WebSocket(page.webSocketDebuggerUrl);
        await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
        return ws;
      }
    } catch {}
    await sleep(200);
  }
  throw new Error('could not connect to Chrome');
}

const ws = await cdpConnect();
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

async function open(width, height) {
  await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
  await send('Page.navigate', { url: `http://127.0.0.1:${HTTP_PORT}/static/pipeline/${PAGE}.html?capture&map=${MAP}` });
  for (let i = 0; i < 300; i++) {
    if (await evaluate('window.__ready === true').catch(() => false)) return;
    await sleep(100);
  }
  throw new Error(`viewer did not become ready. Errors: ${errors.join('\n')}`);
}

async function shot(file, format = 'jpeg', quality = 90) {
  const { data } = await send('Page.captureScreenshot', { format, quality: format === 'jpeg' ? quality : undefined });
  writeFileSync(file, Buffer.from(data, 'base64'));
}

try {
  if (args.frames) {
    const out = path.resolve(args.out || '.');
    mkdirSync(out, { recursive: true });
    await open(W, H);
    const info = await evaluate('window.__info()');
    const az = args.az !== undefined ? +args.az : info.azimuth0;
    for (const t of String(args.frames).split(',').map(Number)) {
      await evaluate(`window.__frame(${t}, ${az})`);
      await shot(path.join(out, `frame_t${t.toFixed(1)}.png`), 'png');
      console.log(`frame t=${t}`);
    }
  } else {
    // poster: the finished frame at a larger size
    await open(1600, 1000);
    let info = await evaluate('window.__info()');
    const posterName = PAGE === 'index' ? 'poster.jpg' : `${PAGE}_poster.jpg`;
    await evaluate(`window.__frame(${info.HOLD_T}, ${info.azimuth0 + info.HOLD_T * 6})`);
    await shot(path.join(viewerDir, posterName), 'jpeg', 85);
    console.log(`wrote ${posterName}`);
    if (!info.posterOnly) {

    // fallback video: one loop, camera turning at the same rate as the live viewer (6 deg/s)
    await open(W, H);
    info = await evaluate('window.__info()');
    const frames = mkdtempSync(path.join(tmpdir(), 'ttrg-frames-'));
    const n = Math.round(info.T * FPS);
    for (let i = 0; i < n; i++) {
      const t = i / FPS;
      await evaluate(`window.__frame(${t}, ${info.azimuth0 + t * 6})`);
      await shot(path.join(frames, `${String(i).padStart(5, '0')}.jpg`), 'jpeg', 92);
      if (i % FPS === 0) process.stdout.write(`\rrecording ${i}/${n}`);
    }
    process.stdout.write('\n');
    const ff = spawnSync('ffmpeg', [
      '-v', 'error', '-y', '-framerate', String(FPS), '-i', path.join(frames, '%05d.jpg'),
      '-c:v', 'libx264', '-preset', 'slow', '-crf', '33', '-pix_fmt', 'yuv420p', '-movflags', '+faststart',
      path.join(viewerDir, 'fallback.mp4'),
    ], { stdio: 'inherit' });
    rmSync(frames, { recursive: true, force: true });
    if (ff.status !== 0) throw new Error('ffmpeg failed');
    console.log('wrote fallback.mp4');
    }
  }
  if (errors.length) {
    console.log(`\n${errors.length} console error(s)/warning(s):\n${errors.join('\n')}`);
    process.exitCode = 2;
  } else {
    console.log('no console errors');
  }
} finally {
  ws.close();
  cleanup();
}
