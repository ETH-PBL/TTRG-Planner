#!/usr/bin/env node
// Builds the teaser video at the top of the page:
//   1. a fast 3D pipeline animation on the real map (viewer: index.html?profile=teaser), ending with the
//      camera zooming in on the stairs;
//   2. the real stair-climbing footage from the paper video, with an inset (inset.html) that shows the
//      planned path through the stairs and the robot's position on it, synced by teaser_sync.json.
// Needs Node >= 22, google-chrome and ffmpeg. The paper video is not in the repo; pass it with --source.
//
//   node docs/static/pipeline/tools/make_teaser.mjs --source ~/Downloads/TTRG_video_small.mp4
//   options: --sync tools/teaser_sync.json  --inset-az 60 --inset-el 45 --inset-zoom 1.1
//            --chase-az-offset 0 --chase-el 18 --chase-dist 6 (camera at the end of the zoom)
//            --out docs/static/videos/teaser.mp4  --poster docs/static/images/teaser_poster.jpg
//            --header "Robot Deployment" (caption over the footage)  --keep (keep the frame folders)  --crf 29

import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parseArgs, startBrowser, siteRoot, viewerDir } from './cdp.mjs';

const args = parseArgs();
if (!args.source || !existsSync(args.source)) {
  console.error('Pass the paper video with --source <path to TTRG_video_small.mp4>');
  process.exit(1);
}
const sync = JSON.parse(readFileSync(args.sync || path.join(viewerDir, 'tools', 'teaser_sync.json'), 'utf8'));
const MAP = sync.map;
const OUT = path.resolve(args.out || path.join(siteRoot, 'static', 'videos', 'teaser.mp4'));
const POSTER = path.resolve(args.poster || path.join(siteRoot, 'static', 'images', 'teaser_poster.jpg'));
const FPS_NUM = 30000, FPS_DEN = 1001; // same rate as the paper video
const FPS = FPS_NUM / FPS_DEN;
const W = 1280, H = 720;
const INSET_W = 384, INSET_H = 240, INSET_MARGIN = 18; // inset: 30 % of the width, bottom right
const XFADE = 0.35; // crossfade from the animation into the footage (s)
const ANIM_ROT = 8; // camera turn during the animation, degrees per second
const ZOOM_IN = 2.0; // final seconds of the animation: camera swings down behind the robot
const INSET_AZ = +(args['inset-az'] ?? 60), INSET_EL = +(args['inset-el'] ?? 45);
const INSET_ZOOM = +(args['inset-zoom'] ?? 1.1);
// End of the zoom: a chase view like the footage's first frame. The camera sits behind and above the
// robot's position at the start of the clip, looking along the path (heading measured over CHASE_AHEAD m).
const CHASE_AHEAD = 4; // metres along the path to look at
const CHASE_AZ_OFFSET = +(args['chase-az-offset'] ?? 0); // degrees added to the behind-the-robot azimuth
const CHASE_EL = +(args['chase-el'] ?? 18); // degrees; lower goes under the upper floor
const CHASE_DIST = +(args['chase-dist'] ?? 6); // metres from the look-at point
const HEADER = args.header ?? 'Robot Deployment'; // caption over the footage, same style as the animation's

const smooth = (x) => { const c = Math.min(1, Math.max(0, x)); return c * c * (3 - 2 * c); };
const lerp = (a, b, x) => a + (b - a) * x;
const wrap180 = (d) => ((d + 540) % 360) - 180;
// Robot arclength along the path at clip time t (piecewise linear through the keyframes)
function arclengthAt(t) {
  const k = sync.keyframes;
  if (t <= k[0][0]) return k[0][1];
  for (let i = 1; i < k.length; i++) {
    if (t <= k[i][0]) return lerp(k[i - 1][1], k[i][1], (t - k[i - 1][0]) / (k[i][0] - k[i - 1][0]));
  }
  return k[k.length - 1][1];
}
function ffmpeg(argv) {
  const r = spawnSync('ffmpeg', ['-v', 'error', '-y', ...argv], { stdio: 'inherit' });
  if (r.status !== 0) throw new Error('ffmpeg failed');
}

const animDir = mkdtempSync(path.join(tmpdir(), 'ttrg-teaser-anim-'));
const insetDir = mkdtempSync(path.join(tmpdir(), 'ttrg-teaser-inset-'));
const b = await startBrowser({ chrome: args.chrome, width: W, height: H });
let animT;
try {
  // ---- 1. animation frames
  await b.open('index', `map=${MAP}&profile=teaser`, W, H);
  const info = await b.evaluate('window.__info()');
  animT = info.T;
  const nAnim = Math.round(animT * FPS);
  // Build-up: a slow turn ending (if it went on) at the inset's angle, which shows the tomogram and
  // graph growing well. Then the zoom swings to the chase view, the shortest way round.
  const az0 = INSET_AZ - animT * ANIM_ROT;
  const zoomStart = animT - ZOOM_IN;
  const sClip = sync.keyframes[0][1];
  const p0 = await b.evaluate(`window.__pathPoint(${sClip})`);
  const p1 = await b.evaluate(`window.__pathPoint(${sClip + CHASE_AHEAD})`);
  const heading = Math.atan2(p1[1] - p0[1], p1[0] - p0[0]) * 180 / Math.PI;
  const chase = { az: heading - 180 + CHASE_AZ_OFFSET, target: [p1[0], p1[1], p1[2] + 0.4] };
  const azZoom = az0 + zoomStart * ANIM_ROT;
  const azSwing = wrap180(chase.az - azZoom);
  console.log(`chase view: azimuth ${chase.az.toFixed(1)} deg, elevation ${CHASE_EL} deg`);
  for (let i = 0; i < nAnim; i++) {
    const t = i / FPS;
    const z = smooth((t - zoomStart) / ZOOM_IN);
    const cam = {
      target: info.target.map((v, k) => lerp(v, chase.target[k], z)),
      distance: lerp(info.distance * 0.78, CHASE_DIST, z),
      elevation: lerp(info.elevation, CHASE_EL, z),
    };
    const az = t < zoomStart ? az0 + t * ANIM_ROT : azZoom + azSwing * z;
    await b.evaluate(`window.__frame(${t}, ${az}, ${JSON.stringify(cam)})`);
    await b.shot(path.join(animDir, `${String(i).padStart(5, '0')}.jpg`), 'jpeg', 94);
    if (i % 30 === 0) process.stdout.write(`\ranimation ${i}/${nAnim}`);
    if (Math.abs(t - info.HOLD_T) < 0.5 / FPS) await b.shot(POSTER, 'jpeg', 88);
  }
  process.stdout.write('\n');

  // ---- 2. inset frames (transparent PNGs), one per frame of the clip
  await b.open('inset', `map=${MAP}&az=${INSET_AZ}&el=${INSET_EL}&zoom=${INSET_ZOOM}`, INSET_W * 2, INSET_H * 2,
    { transparent: true });
  const nClip = Math.round(sync.duration * FPS);
  for (let i = 0; i < nClip; i++) {
    const t = i / FPS;
    await b.evaluate(`window.__frame(${arclengthAt(t)}, ${t * 1.25})`);
    await b.shot(path.join(insetDir, `${String(i).padStart(5, '0')}.png`), 'png');
    if (i % 30 === 0) process.stdout.write(`\rinset ${i}/${nClip}`);
  }
  process.stdout.write('\n');
  // ---- 3. header over the footage (transparent PNG, rendered with the animation's caption style)
  await b.open('caption', `text=${encodeURIComponent(HEADER)}`, W, H, { transparent: true });
  await b.shot(path.join(insetDir, 'header.png'), 'png');
  if (!b.reportErrors()) process.exitCode = 2;
} finally {
  b.close();
}

// ---- 4. compose: animation + crossfade + footage with the header and the inset, bottom right
const rate = `${FPS_NUM}/${FPS_DEN}`;
ffmpeg([
  '-framerate', rate, '-i', path.join(animDir, '%05d.jpg'),
  '-ss', String(sync.source_start), '-t', String(sync.duration), '-i', path.resolve(args.source),
  '-framerate', rate, '-i', path.join(insetDir, '%05d.png'),
  '-loop', '1', '-framerate', rate, '-t', String(sync.duration), '-i', path.join(insetDir, 'header.png'),
  '-filter_complex', [
    `[0:v]scale=${W}:${H},setsar=1,format=yuv420p[a]`,
    `[1:v]scale=${W}:${H},fps=${rate},setsar=1[c]`,
    `[2:v]scale=${INSET_W}:${INSET_H}:flags=lanczos,format=rgba,fade=in:st=0.3:d=0.5:alpha=1[i]`,
    `[3:v]format=rgba,fade=in:st=0.15:d=0.4:alpha=1[h]`,
    `[c][h]overlay=0:0:format=auto[ch]`,
    `[ch][i]overlay=W-w-${INSET_MARGIN}:H-h-${INSET_MARGIN}:format=auto,format=yuv420p[ci]`,
    `[a][ci]xfade=transition=fade:duration=${XFADE}:offset=${(animT - XFADE).toFixed(3)},format=yuv420p[out]`,
  ].join(';'),
  '-map', '[out]', '-an',
  '-c:v', 'libx264', '-preset', 'slow', '-crf', String(args.crf || 29), '-pix_fmt', 'yuv420p', '-movflags', '+faststart',
  OUT,
]);
if (!args.keep) {
  rmSync(animDir, { recursive: true, force: true });
  rmSync(insetDir, { recursive: true, force: true });
} else {
  console.log(`frames kept in ${animDir} and ${insetDir}`);
}
console.log(`wrote ${OUT} and ${POSTER}`);
