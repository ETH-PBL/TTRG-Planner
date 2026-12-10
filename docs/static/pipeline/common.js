// Helpers shared by the pipeline viewer (viewer.js) and the tomogram comparison (compare.js).
import * as THREE from 'three';

// Traversability cost colors: 0 = free (green) ... 1 = impassable (red). Used by both viewers.
export const COST_STOPS = [[0, '#1a9850'], [0.5, '#fee08b'], [1, '#d73027']];

export const clamp01 = (x) => Math.min(1, Math.max(0, x));

// Piecewise-linear color ramp: makeRamp(stops)(x, outColor) -> outColor
export const makeRamp = (stops) => {
  const cols = stops.map(([v, c]) => [v, new THREE.Color(c)]);
  return (x, out) => {
    for (let i = 1; i < cols.length; i++) {
      const [b, cb] = cols[i];
      if (x <= b || i === cols.length - 1) {
        const [a, ca] = cols[i - 1];
        return out.copy(ca).lerp(cb, clamp01((x - a) / (b - a)));
      }
    }
    return out;
  };
};

export function hasWebGL() {
  try {
    const c = document.createElement('canvas');
    return !!(window.WebGLRenderingContext && (c.getContext('webgl2') || c.getContext('webgl')));
  } catch (e) {
    return false;
  }
}

export async function fetchBuffer(url, onProgress) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  const total = +res.headers.get('Content-Length') || 0;
  if (!res.body || !total || !onProgress) return res.arrayBuffer();
  const reader = res.body.getReader();
  const out = new Uint8Array(total);
  let got = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    out.set(value, got);
    got += value.length;
    onProgress(got / total);
  }
  return out.buffer;
}

export async function fetchJSON(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  return res.json();
}

// Tomogram file (float32[N x 5], columns from scene.json) -> array of [x, y, z, layer, cost].
export function parseTomogram(buf, columns = ['x', 'y', 'z', 'layer', 'cost']) {
  const ncol = columns.length;
  const f = new Float32Array(buf, 0, Math.floor(buf.byteLength / 4 / ncol) * ncol);
  const idx = ['x', 'y', 'z', 'layer', 'cost'].map((c) => columns.indexOf(c));
  const cells = [];
  for (let o = 0; o < f.length; o += ncol) cells.push(idx.map((i) => f[o + i]));
  return cells;
}
