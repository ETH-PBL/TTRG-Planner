// Interactive 3D comparison of two tomograms of the same scan, colored by traversability cost:
// PCT-style (left of the divider) vs. TTRG (right). Both are drawn with the same camera; the
// divider splits the screen with a scissor test, like a before/after image slider.
// Optional layers, each with a toggle: the raw point cloud (greyed out, both sides) and TTRG's
// traversal-risk graph and planned path (right side only).
//
// Data per map in ./data/<key>/ (little-endian, ROS map frame, metres, z up):
//   tomogram_pct.bin, tomogram_ttrg.bin  float32[N x 5]: x, y, z, layer, cost (0 = free .. 1 = impassable)
//   compare.json or scene.json           column layout and resolution ("meta" in MAPS below)
// If meta is scene.json and it lists a cloud and a graph (as exported for the pipeline animation),
// cloud.bin and graph.json are loaded too; see viewer.js for their format.
// URL parameters: ?map=<key> (initial map), ?capture (for tools/record.mjs).

import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { LineSegments2 } from 'three/addons/lines/LineSegments2.js';
import { LineSegmentsGeometry } from 'three/addons/lines/LineSegmentsGeometry.js';
import { LineMaterial } from 'three/addons/lines/LineMaterial.js';
import {
  COST_STOPS, RISK_STOPS, clamp01, makeRamp, hasWebGL, fetchBuffer, fetchJSON, parseTomogram, decodeCloud,
} from './common.js';

// Maps offered in the switch at the top. To add one, export its tomograms into ./data/<key>/.
// To add the point cloud, graph and path for a map, also export scene.json, cloud.bin and graph.json
// there (export_web_assets.py) and set its meta to 'scene.json'.
// camera: optional initial view, { azimuth, elevation } in degrees and zoom (> 1 = closer).
const MAPS = [
  // long building: seen from its long side, a bit closer
  { key: 'etf_a_b', label: 'Building 1', meta: 'scene.json', camera: { azimuth: -90, elevation: 45, zoom: 1.4 } },
  { key: 'etz_2', label: 'Building 2', meta: 'scene.json' },
  // seen from the side so the stacked floors are visible
  { key: 'multi_story', label: 'Multi-story (sim.)', meta: 'scene.json', camera: { azimuth: -75, elevation: 22 } },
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
const S0 = { elevation: 35, azimuth: -60 }; // default initial camera in degrees; MAPS entries can override

// Overlay style, matching the pipeline animation
const CLOUD_COLOR = '#6b7685';
const CLOUD_OPACITY = 0.4;
const NODE_COLOR = '#2b2f36';
const NODE_R = 0.04;
const EDGE_WIDTH_PX = 1.8;
const PATH_COLOR = '#16a34a';
const PATH_HALO_COLOR = '#4ade80';
const ROBOT_BODY_HEIGHT = 0.4; // path_smooth is at body height; it is drawn on the terrain
const PATH_LIFT = 0.07;
const GRAPH_LIFT = 0.05;
const TWIN_EDGE_LEN = 0.05; // zero-length links between the same spot in two layers

const costColor = makeRamp(COST_STOPS);
const riskColor = makeRamp(RISK_STOPS);

const root = document.getElementById('viewer');
const statusEl = document.getElementById('status');
const divider = document.getElementById('divider');
const mapSwitch = document.getElementById('map-switch');
const layerToggles = [...document.querySelectorAll('#layers input[data-layer]')];

const reducedMotion = !CAPTURE && matchMedia('(prefers-reduced-motion: reduce)').matches;
const lowEnd = !CAPTURE && (matchMedia('(pointer: coarse)').matches || Math.min(screen.width, screen.height) < 700);
const state = {
  split: 0.5, visible: CAPTURE, interacting: false, dragging: false,
  layers: { tomogram: true, cloud: true, graph: true, path: true },
};
let started = false, rafId = null, lastFrame = 0, resumeTimer = null;
let renderer, camera, controls;
let current = null; // the shown map: { scenes, overlays, target, radius, distance }
const cache = new Map(); // map key -> Promise of built map
const initialKey = MAPS.some((m) => m.key === params.get('map')) ? params.get('map') : DEFAULT_MAP;

if (CAPTURE) root.classList.add('capture');
setupDivider();
setupMapSwitch();
setupLayerToggles();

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
      const hasExtras = !!(meta.bbox && meta.cloud?.file && meta.graph?.file);
      const [lb, rb, cloudBuf, graph] = await Promise.all([
        fetchBuffer(url + FILES.left),
        fetchBuffer(url + FILES.right),
        hasExtras ? fetchBuffer(url + meta.cloud.file) : null,
        hasExtras ? fetchJSON(url + meta.graph.file) : null,
      ]);
      const map = buildMap(parseTomogram(lb, columns), parseTomogram(rb, columns), res);
      const view = { ...S0, ...MAPS.find((m) => m.key === key)?.camera };
      map.azimuth = THREE.MathUtils.degToRad(view.azimuth);
      map.elevation = THREE.MathUtils.degToRad(view.elevation);
      map.zoom = view.zoom ?? 1;
      if (hasExtras) addOverlays(map, meta, cloudBuf, graph);
      return map;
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
    applyLayers();
    fitCamera(map.azimuth);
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
  const L = makeTileScene(left, res, zMin, zMax);
  const R = makeTileScene(right, res, zMin, zMax);
  return {
    scenes: { left: L.scene, right: R.scene },
    // objects per toggle; an empty list means the layer isn't available for this map
    overlays: { tomogram: [L.tiles, R.tiles], cloud: [], graph: [], path: [] },
    target: lo.clone().add(hi).multiplyScalar(0.5),
    radius: 0.5 * hi.distanceTo(lo),
  };
}

function makeTileScene(cells, res, zMin, zMax) {
  const scene = new THREE.Scene();
  scene.add(new THREE.HemisphereLight(0xffffff, 0x9aa3b0, 2.2).translateZ(1));
  const sun = new THREE.DirectionalLight(0xffffff, 1.4);
  sun.position.set(0.6, -0.8, 1.5);
  scene.add(sun);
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
  return { scene, tiles };
}

// ---------------------------------------------------------------- overlays: cloud, graph, path
function addOverlays(map, meta, cloudBuf, graph) {
  // Point cloud, greyed out, on both sides (one geometry, two Points objects)
  const n = Math.min(meta.cloud.points, lowEnd ? meta.cloud.mobile_points : meta.cloud.points);
  const cGeo = new THREE.BufferGeometry();
  cGeo.setAttribute('position', new THREE.BufferAttribute(decodeCloud(cloudBuf, meta.bbox, n), 3));
  const cMat = new THREE.PointsMaterial({
    color: CLOUD_COLOR, size: lowEnd ? 0.06 : 0.04, sizeAttenuation: true,
    transparent: true, opacity: CLOUD_OPACITY, depthWrite: false,
  });
  for (const side of ['left', 'right']) {
    const pts = new THREE.Points(cGeo, cMat);
    map.scenes[side].add(pts);
    map.overlays.cloud.push(pts);
  }

  // Traversal-risk graph (TTRG side). "Twin" nodes share a position; only the first is drawn.
  const nodes = graph.nodes;
  const idIndex = new Map(nodes.map((nd, i) => [nd[0], i]));
  const seen = new Set();
  const shown = nodes.filter((nd) => {
    const key = `${Math.round(nd[1] * 100)},${Math.round(nd[2] * 100)},${Math.round(nd[3] * 100)}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  const nodeMesh = new THREE.InstancedMesh(
    new THREE.SphereGeometry(NODE_R, 10, 6),
    new THREE.MeshLambertMaterial({ color: NODE_COLOR }),
    shown.length,
  );
  const m = new THREE.Matrix4();
  shown.forEach((nd, i) => nodeMesh.setMatrixAt(i, m.makeTranslation(nd[1], nd[2], nd[3] + GRAPH_LIFT + NODE_R * 0.6)));
  nodeMesh.computeBoundingSphere();

  const edges = [];
  for (const e of graph.edges) {
    const a = nodes[idIndex.get(e[0])], b = nodes[idIndex.get(e[1])];
    if (!a || !b) continue;
    if (Math.hypot(a[1] - b[1], a[2] - b[2], a[3] - b[3]) < TWIN_EDGE_LEN) continue;
    edges.push([a, b, e.length > 2 ? clamp01(+e[2]) : null]);
  }
  const hasRisk = edges.length > 0 && edges.every((e) => e[2] !== null && Number.isFinite(e[2]));
  const ePos = new Float32Array(edges.length * 6);
  const eCol = new Float32Array(edges.length * 6);
  const ec = new THREE.Color(), plain = new THREE.Color('#5b6370');
  edges.forEach(([a, b, r], i) => {
    ePos.set([a[1], a[2], a[3] + GRAPH_LIFT, b[1], b[2], b[3] + GRAPH_LIFT], i * 6);
    const c = hasRisk ? riskColor(r, ec) : plain;
    eCol.set([c.r, c.g, c.b, c.r, c.g, c.b], i * 6);
  });
  const eGeo = new LineSegmentsGeometry();
  eGeo.setPositions(ePos);
  eGeo.setColors(eCol);
  const edgeLines = new LineSegments2(eGeo, new LineMaterial({
    vertexColors: true, linewidth: EDGE_WIDTH_PX, worldUnits: false, transparent: true, opacity: hasRisk ? 0.95 : 0.5,
  }));
  map.scenes.right.add(nodeMesh, edgeLines);
  map.overlays.graph.push(nodeMesh, edgeLines);

  // Planned path (TTRG side), drawn on the terrain
  if (graph.path_smooth?.length > 1) {
    const pts = graph.path_smooth.map((p) => new THREE.Vector3(p[0], p[1], p[2] - ROBOT_BODY_HEIGHT + PATH_LIFT));
    const curve = new THREE.CatmullRomCurve3(pts, false, 'centripetal');
    const segs = Math.max(200, pts.length * 8);
    const tube = new THREE.Mesh(
      new THREE.TubeGeometry(curve, segs, 0.075, 10, false),
      new THREE.MeshLambertMaterial({ color: PATH_COLOR, emissive: PATH_COLOR, emissiveIntensity: 0.35 }),
    );
    const halo = new THREE.Mesh(
      new THREE.TubeGeometry(curve, segs, 0.18, 10, false),
      new THREE.MeshBasicMaterial({ color: PATH_HALO_COLOR, transparent: true, opacity: 0.3, depthWrite: false }),
    );
    map.scenes.right.add(tube, halo);
    map.overlays.path.push(tube, halo);
  }
}

function applyLayers() {
  for (const input of layerToggles) {
    const layer = input.dataset.layer;
    const available = !!current && current.overlays[layer].length > 0;
    input.disabled = !available;
    input.closest('label').classList.toggle('unavailable', !available);
    input.closest('label').title = available ? '' : 'Not available for this map yet';
    if (current) for (const obj of current.overlays[layer]) obj.visible = state.layers[layer];
  }
  document.getElementById('legend-cost').hidden = !state.layers.tomogram;
  const hasGraph = !!current && current.overlays.graph.length > 0 && state.layers.graph;
  const hasPath = !!current && current.overlays.path.length > 0 && state.layers.path;
  document.getElementById('legend-risk').hidden = !hasGraph;
  document.getElementById('legend-path').hidden = !hasPath;
  const legend = document.querySelector('.cost-legend');
  legend.hidden = [...legend.children].every((el) => el.hidden);
}

// ---------------------------------------------------------------- camera + rendering
function fitCamera(az) {
  if (!current) return;
  const vfov = THREE.MathUtils.degToRad(camera.fov);
  const hfov = 2 * Math.atan(Math.tan(vfov / 2) * camera.aspect);
  current.distance = (FRAME_SCALE * current.radius) / Math.sin(Math.min(vfov, hfov) / 2) / current.zoom;
  controls.minDistance = current.distance * 0.3;
  controls.maxDistance = current.distance * 1.8;
  setCamera(az);
}

function setCamera(az) {
  const { target: t, distance: d } = current;
  const el = current.elevation;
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

function setupLayerToggles() {
  for (const input of layerToggles) {
    input.checked = state.layers[input.dataset.layer];
    input.addEventListener('change', () => {
      state.layers[input.dataset.layer] = input.checked;
      applyLayers();
      render();
    });
  }
  applyLayers();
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
  window.__info = () => ({ T: 0, HOLD_T: 0, azimuth0: THREE.MathUtils.radToDeg(current.azimuth), posterOnly: true });
}
