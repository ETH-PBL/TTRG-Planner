// Interactive 3D comparison of two tomograms of the same scan, colored by traversability cost:
// PCT-style (left of the divider) vs. TTRG (right). Both are drawn with the same camera; the
// divider splits the screen with a scissor test, like a before/after image slider.
//
// Data per map: ./data/<map>/tomogram_pct.bin and tomogram_ttrg.bin, each float32[N x 5] little-endian
// with columns x, y, z, layer, cost (ROS map frame, metres, z up; cost 0 = free .. 1 = impassable),
// plus compare.json or scene.json for the column layout and resolution.
// URL parameters: ?map=<key> (initial map), ?capture (for tools/record.mjs).

import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { COST_STOPS, makeRamp, hasWebGL, fetchBuffer, fetchJSON, parseTomogram } from './common.js';

// Maps offered in the switch at the top. To add one, export its tomograms into ./data/<key>/.
// meta: the JSON file that gives the tomogram columns and resolution (compare.json or scene.json).
const MAPS = [
  { key: 'etf_A_B_crop', label: 'Building 1', meta: 'compare.json' },
  { key: 'etz_2', label: 'Building 2', meta: 'scene.json' },
];
const DEFAULT_MAP = 'etz_2';

const params = new URLSearchParams(location.search);
const CAPTURE = params.has('capture');
const BG = '#f5f6f8';
const FILES = { left: 'tomogram_pct.bin', right: 'tomogram_ttrg.bin' };
// PCT also turns the ceiling (and noise far below the floor) into ground cells. Both tomograms are
// cut to TTRG's height range plus this margin, so the floors stay visible from above.
const Z_CUT_MARGIN = 0.5;
const FRAME_SCALE = 1.0;
const costColor = makeRamp(COST_STOPS);
const S0 = { elevation: THREE.MathUtils.degToRad(35), azimuth: THREE.MathUtils.degToRad(-60) }; // initial camera

const root = document.getElementById('viewer');
const statusEl = document.getElementById('status');
const divider = document.getElementById('divider');
const mapSwitch = document.getElementById('map-switch');

const reducedMotion = !CAPTURE && matchMedia('(prefers-reduced-motion: reduce)').matches;
const state = { split: 0.5, visible: CAPTURE, interacting: false, dragging: false };
let started = false, ready = false, rafId = null, lastFrame = 0, resumeTimer = null;
let renderer, camera, controls;
let current = null; // the shown map: { scenes, target, radius, distance, ... }
const cache = new Map(); // map key -> Promise of built map
const initialKey = MAPS.some((m) => m.key === params.get('map')) ? params.get('map') : DEFAULT_MAP;

if (CAPTURE) root.classList.add('capture');
setupDivider();
setupMapSwitch();

if (!hasWebGL()) {
  showFallback();
} else if (CAPTURE) {
  start();
} else {
  const io = new IntersectionObserver((entries) => {
    state.visible = entries.some((e) => e.isIntersecting);
    if (state.visible && !started) start();
    kick();
  }, { threshold: 0.05 });
  io.observe(root);
  document.addEventListener('visibilitychange', kick);
}

async function start() {
  started = true;
  try {
    initRenderer();
  } catch (err) {
    console.error('TTRG compare: could not start WebGL', err);
    showFallback();
    return;
  }
  const ok = await showMap(initialKey);
  if (!ok) { showFallback(); return; }
  root.classList.add('ready');
  if (CAPTURE) window.__ready = true;
  kick();
}

function showFallback() {
  root.classList.add('no-webgl', 'ready');
}

function initRenderer() {
  renderer = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: CAPTURE });
  renderer.setPixelRatio(CAPTURE ? 1 : Math.min(window.devicePixelRatio || 1, 2));
  renderer.setClearColor(BG, 1);
  renderer.setScissorTest(true);
  root.prepend(renderer.domElement);

  camera = new THREE.PerspectiveCamera(35, 1, 0.1, 500);
  camera.up.set(0, 0, 1);

  controls = new OrbitControls(camera, renderer.domElement);
  controls.enableDamping = true;
  controls.dampingFactor = 0.08;
  controls.enablePan = false;
  controls.rotateSpeed = 0.7;
  controls.autoRotateSpeed = 1.0;
  controls.minPolarAngle = THREE.MathUtils.degToRad(5);
  controls.maxPolarAngle = THREE.MathUtils.degToRad(88);
  controls.addEventListener('start', () => { state.interacting = true; clearTimeout(resumeTimer); });
  controls.addEventListener('end', () => {
    clearTimeout(resumeTimer);
    resumeTimer = setTimeout(() => { state.interacting = false; }, 3000);
  });

  resize();
  new ResizeObserver(resize).observe(root);
}

// ---------------------------------------------------------------- maps
function loadMap(key) {
  if (!cache.has(key)) {
    const url = `./data/${key}/`;
    const p = (async () => {
      const meta = await fetchJSON(url + (MAPS.find((m) => m.key === key)?.meta || 'compare.json'));
      const columns = meta.columns || meta.tomogram?.columns;
      const res = meta.resolution || meta.tomogram?.resolution || 0.1;
      const [lb, rb] = await Promise.all([fetchBuffer(url + FILES.left), fetchBuffer(url + FILES.right)]);
      return buildMap(parseTomogram(lb, columns), parseTomogram(rb, columns), res);
    })();
    p.catch(() => cache.delete(key)); // allow a retry after a failed load
    cache.set(key, p);
  }
  return cache.get(key);
}

async function showMap(key) {
  setActiveButton(key);
  statusEl.textContent = 'Loading tomograms…';
  root.classList.add('loading');
  try {
    const map = await loadMap(key);
    if (mapSwitch.dataset.active !== key) return true; // the user switched again meanwhile
    current = map;
    fitCamera(S0.azimuth);
    render();
    return true;
  } catch (err) {
    console.error(`TTRG compare: could not load map ${key}`, err);
    statusEl.textContent = 'Could not load this map.';
    return false;
  } finally {
    if (mapSwitch.dataset.active === key) root.classList.remove('loading');
  }
}

function buildMap(left, right, res) {
  // Frame on the TTRG tomogram (robust bounds: 2nd-98th percentile, ignoring stray cells).
  const q = (arr, f) => arr[Math.min(arr.length - 1, Math.floor(f * (arr.length - 1)))];
  const axis = (k) => right.map((c) => c[k]).sort((a, b) => a - b);
  const [xs, ys, zs] = [axis(0), axis(1), axis(2)];
  const lo = new THREE.Vector3(q(xs, 0.02), q(ys, 0.02), q(zs, 0.02));
  const hi = new THREE.Vector3(q(xs, 0.98), q(ys, 0.98), q(zs, 0.98));
  const zMin = zs[0] - Z_CUT_MARGIN, zMax = zs[zs.length - 1] + Z_CUT_MARGIN;
  return {
    scenes: {
      left: makeTileScene(left, res, zMin, zMax),
      right: makeTileScene(right, res, zMin, zMax),
    },
    target: lo.clone().add(hi).multiplyScalar(0.5),
    radius: 0.5 * hi.distanceTo(lo),
  };
}

function makeTileScene(cells, res, zMin, zMax) {
  const scene = new THREE.Scene();
  const kept = cells.filter((c) => c[2] >= zMin && c[2] <= zMax);
  const tiles = new THREE.InstancedMesh(
    new THREE.PlaneGeometry(res * 0.9, res * 0.9),
    new THREE.MeshBasicMaterial({ side: THREE.DoubleSide }),
    kept.length,
  );
  const m = new THREE.Matrix4();
  const c = new THREE.Color();
  kept.forEach((cell, i) => {
    m.makeTranslation(cell[0], cell[1], cell[2]);
    tiles.setMatrixAt(i, m);
    tiles.setColorAt(i, costColor(cell[4], c));
  });
  tiles.computeBoundingSphere();
  scene.add(tiles);
  return scene;
}

// ---------------------------------------------------------------- camera + rendering
function fitCamera(az) {
  if (!current) return;
  const vfov = THREE.MathUtils.degToRad(camera.fov);
  const hfov = 2 * Math.atan(Math.tan(vfov / 2) * camera.aspect);
  current.distance = (FRAME_SCALE * current.radius) / Math.sin(Math.min(vfov, hfov) / 2);
  controls.minDistance = current.distance * 0.3;
  controls.maxDistance = current.distance * 1.8;
  setCamera(az);
}

function setCamera(az) {
  const { target: t, distance: d } = current;
  const el = S0.elevation;
  camera.position.set(t.x + d * Math.cos(el) * Math.cos(az), t.y + d * Math.cos(el) * Math.sin(az), t.z + d * Math.sin(el));
  controls.target.copy(t);
  controls.update();
}

function resize() {
  if (!renderer) return;
  const w = root.clientWidth || 1, h = root.clientHeight || 1;
  renderer.setSize(w, h, false);
  camera.aspect = w / h;
  camera.updateProjectionMatrix();
  render();
}

function render() {
  if (!current) return;
  const w = root.clientWidth || 1, h = root.clientHeight || 1;
  const sx = Math.round(state.split * w);
  renderer.setScissor(0, 0, sx, h);
  renderer.render(current.scenes.left, camera);
  renderer.setScissor(sx, 0, w - sx, h);
  renderer.render(current.scenes.right, camera);
}

function kick() {
  if (!current || rafId || CAPTURE) return;
  if (!state.visible || document.hidden) return;
  lastFrame = performance.now();
  rafId = requestAnimationFrame(loop);
}

function loop(now) {
  rafId = null;
  if (!state.visible || document.hidden) return;
  const dt = Math.min(0.1, (now - lastFrame) / 1000);
  lastFrame = now;
  controls.autoRotate = !reducedMotion && !state.interacting && !state.dragging;
  controls.update(dt);
  render();
  rafId = requestAnimationFrame(loop);
}

// ---------------------------------------------------------------- UI
function setupMapSwitch() {
  for (const m of MAPS) {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = m.label;
    b.dataset.map = m.key;
    b.addEventListener('click', () => {
      if (mapSwitch.dataset.active === m.key || !renderer) return;
      showMap(m.key).then(kick);
    });
    mapSwitch.appendChild(b);
  }
  setActiveButton(initialKey);
}

function setActiveButton(key) {
  mapSwitch.dataset.active = key;
  for (const b of mapSwitch.children) b.classList.toggle('active', b.dataset.map === key);
}

function setSplit(x) {
  state.split = Math.min(1, Math.max(0, x));
  divider.style.setProperty('--split', `${(state.split * 100).toFixed(2)}%`);
  divider.setAttribute('aria-valuenow', Math.round(state.split * 100));
  render();
}

function setupDivider() {
  const fromEvent = (e) => {
    const r = root.getBoundingClientRect();
    return (e.clientX - r.left) / r.width;
  };
  divider.addEventListener('pointerdown', (e) => {
    state.dragging = true;
    divider.setPointerCapture(e.pointerId);
    e.preventDefault();
  });
  divider.addEventListener('pointermove', (e) => { if (state.dragging) setSplit(fromEvent(e)); });
  const stop = () => { state.dragging = false; };
  divider.addEventListener('pointerup', stop);
  divider.addEventListener('pointercancel', stop);
  divider.addEventListener('keydown', (e) => {
    const step = e.shiftKey ? 0.1 : 0.02;
    if (e.key === 'ArrowLeft') { setSplit(state.split - step); e.preventDefault(); }
    if (e.key === 'ArrowRight') { setSplit(state.split + step); e.preventDefault(); }
  });
  setSplit(state.split);
}

// ---------------------------------------------------------------- capture hook (tools/record.mjs)
if (CAPTURE) {
  window.__frame = (t, azDeg) => {
    setCamera(THREE.MathUtils.degToRad(azDeg));
    render();
    return new Promise((r) => requestAnimationFrame(() => r(true)));
  };
  window.__info = () => ({ T: 0, HOLD_T: 0, azimuth0: THREE.MathUtils.radToDeg(S0.azimuth), posterOnly: true });
}
