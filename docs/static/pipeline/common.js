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
  // Content-Length is only a hint for the progress display: when the server compresses the response
  // (GitHub Pages gzips everything), it is the compressed size, smaller than the data we receive.
  const total = +res.headers.get('Content-Length') || 0;
  if (!res.body || !total || !onProgress) return res.arrayBuffer();
  const reader = res.body.getReader();
  const chunks = [];
  let got = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    got += value.length;
    onProgress(Math.min(0.99, got / total));
  }
  const out = new Uint8Array(got);
  let offset = 0;
  for (const c of chunks) { out.set(c, offset); offset += c.length; }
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

// Graph edge traversal risk, white to red as in the paper. The low end is a very pale red so it stays
// visible on the light background; the middle stop keeps typical (mid) risks readable.
export const RISK_STOPS = [[0, '#fbe3df'], [0.5, '#f08a76'], [1, '#b5001f']];

// cloud.bin (uint16[N x 3], quantized to scene.bbox) -> Float32Array of xyz for the first n points.
// The points are shuffled, so any prefix is an even subsample.
export function decodeCloud(buf, bbox, n) {
  const q = new Uint16Array(buf, 0, n * 3);
  const out = new Float32Array(n * 3);
  for (let k = 0; k < 3; k++) {
    const lo = bbox.min[k], span = bbox.max[k] - bbox.min[k];
    for (let i = 0; i < n; i++) out[3 * i + k] = lo + (q[3 * i + k] / 65535) * span;
  }
  return out;
}

// Find the stair climb in a path: points are [x, y, z] at terrain height, in order. Returns the
// arclength along the path (s) for every point, the index/arclength where the climb starts
// (bottom step) and ends (top step), and the total length. The climb is the rise from the lowest
// point of the path to its highest point after that.
export function stairSegment(points) {
  const n = points.length;
  const s = new Float64Array(n);
  for (let i = 1; i < n; i++) {
    const [a, b] = [points[i - 1], points[i]];
    s[i] = s[i - 1] + Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]);
  }
  const z = points.map((p) => p[2]);
  let iMin = 0;
  for (let i = 1; i < n; i++) if (z[i] < z[iMin]) iMin = i;
  let zHigh = -Infinity;
  for (let i = iMin; i < n; i++) zHigh = Math.max(zHigh, z[i]);
  const zLow = z[iMin];
  let iUp = iMin;
  while (iUp < n - 1 && z[iUp] <= zLow + 0.1) iUp++;
  let i0 = iUp;
  while (i0 > iMin && z[i0 - 1] > zLow + 0.03) i0--;
  i0 = Math.max(iMin, i0 - 1);
  let i1 = iUp;
  while (i1 < n - 1 && z[i1] < zHigh - 0.08) i1++;
  return { s, i0, i1, s0: s[i0], s1: s[i1], length: s[n - 1], zLow, zHigh };
}
