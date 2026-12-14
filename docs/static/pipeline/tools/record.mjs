#!/usr/bin/env node
// Records poster.jpg and fallback.mp4 for the pipeline viewer by driving headless Chrome
// over the DevTools protocol. Needs: Node >= 22 (built-in WebSocket), google-chrome, ffmpeg.
//
//   node docs/static/pipeline/tools/record.mjs                    # poster.jpg + fallback.mp4
//   node docs/static/pipeline/tools/record.mjs --frames 3,10,20 --out /tmp/frames   # stills only
//   node docs/static/pipeline/tools/record.mjs --page compare     # compare_poster.jpg (tomogram comparison)
//   options: --map etz_2  --fps 24  --size 960x600  --az <deg>  --query "profile=teaser"
//            --chrome /usr/bin/google-chrome

import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parseArgs, startBrowser, viewerDir } from './cdp.mjs';

const args = parseArgs();
const MAP = args.map || 'etz_2';
const PAGE = (args.page || 'index').replace(/[^\w-]/g, '');
const QUERY = `map=${encodeURIComponent(MAP)}${args.query ? `&${args.query}` : ''}`;
const FPS = +(args.fps || 24);
const [W, H] = (args.size || '960x600').split('x').map(Number);

const b = await startBrowser({ chrome: args.chrome, width: W, height: H });
try {
  if (args.frames) {
    const out = path.resolve(args.out || '.');
    mkdirSync(out, { recursive: true });
    await b.open(PAGE, QUERY, W, H);
    const info = await b.evaluate('window.__info()');
    const az = args.az !== undefined ? +args.az : info.azimuth0;
    for (const t of String(args.frames).split(',').map(Number)) {
      await b.evaluate(`window.__frame(${t}, ${az})`);
      await b.shot(path.join(out, `frame_t${t.toFixed(1)}.png`), 'png');
      console.log(`frame t=${t}`);
    }
  } else {
    // poster: the finished frame at a larger size
    await b.open(PAGE, QUERY, 1600, 1000);
    let info = await b.evaluate('window.__info()');
    const posterName = PAGE === 'index' ? 'poster.jpg' : `${PAGE}_poster.jpg`;
    await b.evaluate(`window.__frame(${info.HOLD_T}, ${info.azimuth0 + info.HOLD_T * 6})`);
    await b.shot(path.join(viewerDir, posterName), 'jpeg', 85);
    console.log(`wrote ${posterName}`);

    if (!info.posterOnly) {
      // fallback video: one loop, camera turning at the same rate as the live viewer (6 deg/s)
      await b.open(PAGE, QUERY, W, H);
      info = await b.evaluate('window.__info()');
      const frames = mkdtempSync(path.join(tmpdir(), 'ttrg-frames-'));
      const n = Math.round(info.T * FPS);
      for (let i = 0; i < n; i++) {
        const t = i / FPS;
        await b.evaluate(`window.__frame(${t}, ${info.azimuth0 + t * 6})`);
        await b.shot(path.join(frames, `${String(i).padStart(5, '0')}.jpg`), 'jpeg', 92);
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
  if (!b.reportErrors()) process.exitCode = 2;
} finally {
  b.close();
}
