// Interactive 3D animation of the TTRG pipeline: raw cloud -> tomogram -> graph -> path.
// Data (./data/<map>/, little-endian), exported by export_web_assets.py from the planner:
//   scene.json    bbox, cloud/tomogram metadata (resolution, columns, n_layers)
//   cloud.bin     uint16[N x 3], dequantize: bbox.min + v / 65535 * (bbox.max - bbox.min); points are
//                 shuffled, so the first scene.cloud.mobile_points form an even subsample
//   tomogram.bin  float32[N x 5]: x, y, z, layer, cost (0 = free .. 1 = impassable)
//   graph.json    nodes [id, x, y, z, layer, state, depth] in growth order; edges [id_a, id_b, risk];
//                 start, goal, path_raw, path_smooth (path_smooth is at robot body height, +0.4 m)
// Coordinates are the ROS map frame (metres, z up);
// the whole viewer works in z-up (camera.up = +z).
//
// URL parameters:
//   ?map=<name>   load ./data/<name>/ instead of etz_2
//   ?capture      deterministic mode for recording poster.jpg / fallback.mp4 (see tools/record.mjs)
//   ?t=<seconds>  start at this point of the loop;  ?paused  start paused
//   ?profile=teaser  fast timeline used to record the teaser video

import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { LineSegments2 } from 'three/addons/lines/LineSegments2.js';
import { LineSegmentsGeometry } from 'three/addons/lines/LineSegmentsGeometry.js';
import { LineMaterial } from 'three/addons/lines/LineMaterial.js';
import { COST_STOPS, RISK_STOPS, clamp01, makeRamp, hasWebGL, fetchBuffer, fetchJSON, stairSegment } from './common.js';

// ---------------------------------------------------------------- config
const params = new URLSearchParams(location.search);
const MAP = (params.get('map') || 'etz_2').replace(/[^\w-]/g, '');
const CAPTURE = params.has('capture');
const DATA_URL = `./data/${MAP}/`;

const BG = '#f5f6f8';
const LAYER_COLORS = ['#4477aa', '#66ccee', '#ccbb44', '#aa3377', '#ee7733']; // Paul Tol "bright", no green/red
const CLOUD_LOW = '#4a586d';
const CLOUD_HIGH = '#a9b6c8';
const NODE_COLOR = '#2b2f36';
const EDGE_COLOR = '#5b6370';
const EDGE_WIDTH_PX = 1.8;
const PATH_COLOR = '#16a34a';
const PATH_HALO_COLOR = '#4ade80';
const START_COLOR = '#16a34a';
const GOAL_COLOR = '#23272e';
const SLICE_COLOR = '#215caf';

const ROBOT_BODY_HEIGHT = 0.4; // path_smooth is at body height; we draw it on the terrain
const PATH_LIFT = 0.07;
const GRAPH_LIFT = 0.05;
const TWIN_EDGE_LEN = 0.05; // cross-layer links shorter than this are "twins", not level changes
const FRAME_SCALE = 0.9; // camera distance relative to a bounding-sphere fit of the graph + path

// One loop of the animation, in seconds. Everything on screen is a pure function of t.
// Profiles: 'default' is the interactive loop; 'teaser' is a fast ~9.5 s version recorded for the
// teaser video (tools/make_teaser.mjs), without the end fade.
const PROFILES = {
  default: {
    T: 27,
    HOLD_T: 25, // "finished" frame: poster, reduced motion
    TL: {
      cloudIn: [0.2, 1.8],
      slice: [6.3, 12.3],
      planeIn: [6.0, 6.4],
      planeOut: [12.3, 12.9],
      cloudDim: [6.3, 12.3],
      cloudOut: [13.0, 14.0],
      startDrop: [13.2, 13.9],
      goalDrop: [13.7, 14.4],
      wash: [15.0, 15.8],
      rings: [15.3, 21.4],
      edgeDim: [22.0, 22.8],
      path: [22.2, 24.2],
      fade: [26.0, 27.0],
    },
    STEPS: [
      { start: 0, chip: 'Cloud', label: "Raw point cloud: the robot's own LiDAR SLAM scan" },
      { start: 6, chip: 'Tomogram', label: 'Tomogram: slicing the scan into ground layers' },
      { start: 13, chip: 'Start & Goal', label: 'Start & goal: from the ground floor to an upper level' },
      { start: 15, chip: 'Graph', label: 'Traversal-risk graph: growing across layers and up the stairs' },
      { start: 22, chip: 'Path', label: 'Path: A* finds a safe route to the goal' },
    ],
  },
  teaser: {
    T: 9.5,
    HOLD_T: 8.8,
    TL: {
      cloudIn: [0.0, 0.5],
      slice: [2.3, 4.2],
      planeIn: [2.2, 2.4],
      planeOut: [4.2, 4.5],
      cloudDim: [2.3, 4.2],
      cloudOut: [4.3, 4.8],
      startDrop: [4.3, 4.7],
      goalDrop: [4.5, 4.9],
      wash: [4.8, 5.2],
      rings: [4.9, 7.2],
      edgeDim: [7.3, 7.7],
      path: [7.4, 8.5],
      fade: [100, 101], // no fade: the teaser cuts to the real footage
    },
    STEPS: [
      { start: 0, chip: 'Cloud', label: 'Point cloud from onboard SLAM' },
      { start: 2.2, chip: 'Tomogram', label: 'Tomogram: slicing into ground layers' },
      { start: 4.3, chip: 'Start & Goal', label: 'Start & goal' },
      { start: 4.9, chip: 'Graph', label: 'Tomographic traversal-risk graph' },
      { start: 7.3, chip: 'Path', label: 'Planned path' },
    ],
  },
};
const PROFILE = PROFILES[params.get('profile')] ? params.get('profile') : 'default';
const { T, HOLD_T, TL, STEPS } = PROFILES[PROFILE];

// ---------------------------------------------------------------- helpers
const lerp = (a, b, x) => a + (b - a) * x;
const prog = (t, [a, b]) => clamp01((t - a) / (b - a));
const smooth = (x) => x * x * (3 - 2 * x);
const easeOutBack = (x) => {
  const c1 = 1.70158, c3 = c1 + 1;
  return 1 + c3 * Math.pow(x - 1, 3) + c1 * Math.pow(x - 1, 2);
};
const easeOutBounce = (x) => {
  const n1 = 7.5625, d1 = 2.75;
  if (x < 1 / d1) return n1 * x * x;
  if (x < 2 / d1) return n1 * (x -= 1.5 / d1) * x + 0.75;
  if (x < 2.5 / d1) return n1 * (x -= 2.25 / d1) * x + 0.9375;
  return n1 * (x -= 2.625 / d1) * x + 0.984375;
};
const upperBound = (arr, v) => { // number of entries <= v in a sorted array
  let lo = 0, hi = arr.length;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (arr[mid] <= v) lo = mid + 1; else hi = mid; }
  return lo;
};
const costColor = makeRamp(COST_STOPS);
const riskColor = makeRamp(RISK_STOPS);

// ---------------------------------------------------------------- DOM + state
const root = document.getElementById('viewer');
const statusEl = document.getElementById('status');
const fadeEl = document.getElementById('fade');
const playBtn = document.getElementById('play');
const scrub = document.getElementById('scrub');
const stepNum = document.getElementById('step-num');
const stepLabel = document.getElementById('step-label');
const chipsEl = document.getElementById('chips');
const keepScanEl = document.getElementById('keep-scan');

const reducedMotion = !CAPTURE && matchMedia('(prefers-reduced-motion: reduce)').matches;
const lowEnd = !CAPTURE && (matchMedia('(pointer: coarse)').matches || Math.min(screen.width, screen.height) < 700);

const startT = Math.min(Math.max(parseFloat(params.get('t')) || 0, 0), T - 0.001);
const state = {
  t: reducedMotion ? HOLD_T : startT,
  playing: !reducedMotion && !CAPTURE && !params.has('paused'),
  scrubbing: false,
  interacting: false,
  visible: CAPTURE,
  colorMode: 'layer',
  keepScan: false,
};

let started = false;
let ready = false;
let rafId = null;
let lastFrame = 0;
let resumeTimer = null;
let currentStep = -1;

// Three.js objects, filled in build()
let renderer, scene, camera, controls;
let cloud, tiles, slicePlane, sliceEdge, nodesMesh, edgeLines, pathTube, pathHalo, pathHead;
let startPin, goalPin;
const S = {}; // precomputed per-map data

if (CAPTURE) root.classList.add('capture');
if (CAPTURE && PROFILE === 'teaser') root.classList.add('teaser-capture'); // shows step captions
setupUI();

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

// ---------------------------------------------------------------- loading
async function start() {
  started = true;
  setStatus('Loading 3D scan…');
  let meta, cloudBuf, tomoBuf, graph;
  try {
    meta = await fetchJSON(DATA_URL + 'scene.json');
    [cloudBuf, tomoBuf, graph] = await Promise.all([
      fetchBuffer(DATA_URL + meta.cloud.file, (p) => setStatus(`Loading 3D scan… ${Math.round(p * 100)}%`)),
      fetchBuffer(DATA_URL + meta.tomogram.file),
      fetchJSON(DATA_URL + meta.graph.file),
    ]);
  } catch (err) {
    console.error('TTRG viewer: could not load data', err);
    showFallback();
    return;
  }
  try {
    build(meta, cloudBuf, tomoBuf, graph);
  } catch (err) {
    console.error('TTRG viewer: could not start WebGL', err);
    showFallback();
    return;
  }
  ready = true;
  update(state.t);
  renderer.render(scene, camera);
  root.classList.add('ready');
  syncUI(true);
  if (CAPTURE) window.__ready = true;
  kick();
}

function setStatus(text) {
  statusEl.textContent = text;
}

function showFallback() {
  root.classList.add('no-webgl', 'ready');
  const video = document.createElement('video');
  video.className = 'fallback';
  video.src = './fallback.mp4';
  video.poster = './poster.jpg';
  video.muted = true;
  video.loop = true;
  video.playsInline = true;
  video.autoplay = !reducedMotion;
  video.controls = reducedMotion;
  root.appendChild(video);
}

// ---------------------------------------------------------------- scene
function build(meta, cloudBuf, tomoBuf, graph) {
  renderer = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: CAPTURE });
  renderer.setPixelRatio(CAPTURE ? 1 : Math.min(window.devicePixelRatio || 1, 2));
  renderer.setClearColor(BG, 1);
  root.prepend(renderer.domElement);

  scene = new THREE.Scene();
  camera = new THREE.PerspectiveCamera(35, 1, 0.1, 500);
  camera.up.set(0, 0, 1);

  const hemi = new THREE.HemisphereLight(0xffffff, 0x9aa3b0, 2.2);
  hemi.position.set(0, 0, 1);
  scene.add(hemi);
  const sun = new THREE.DirectionalLight(0xffffff, 1.4);
  sun.position.set(0.6, -0.8, 1.5);
  scene.add(sun);

  const bmin = new THREE.Vector3(...meta.bbox.min);
  const bmax = new THREE.Vector3(...meta.bbox.max);
  const bsize = bmax.clone().sub(bmin);
  const white = new THREE.Color('#ffffff');
  const tmp = new THREE.Color();

  // ---- raw point cloud (shuffled, so a prefix is an even subsample)
  const nPts = Math.min(meta.cloud.points, lowEnd ? meta.cloud.mobile_points : meta.cloud.points);
  const q = new Uint16Array(cloudBuf, 0, nPts * 3);
  const cPos = new Float32Array(nPts * 3);
  const cCol = new Float32Array(nPts * 3);
  const cLo = new THREE.Color(CLOUD_LOW), cHi = new THREE.Color(CLOUD_HIGH);
  for (let i = 0; i < nPts; i++) {
    const x = bmin.x + (q[3 * i] / 65535) * bsize.x;
    const y = bmin.y + (q[3 * i + 1] / 65535) * bsize.y;
    const z = bmin.z + (q[3 * i + 2] / 65535) * bsize.z;
    cPos[3 * i] = x; cPos[3 * i + 1] = y; cPos[3 * i + 2] = z;
    tmp.lerpColors(cLo, cHi, (z - bmin.z) / bsize.z);
    cCol[3 * i] = tmp.r; cCol[3 * i + 1] = tmp.g; cCol[3 * i + 2] = tmp.b;
  }
  const cGeo = new THREE.BufferGeometry();
  cGeo.setAttribute('position', new THREE.BufferAttribute(cPos, 3));
  cGeo.setAttribute('color', new THREE.BufferAttribute(cCol, 3));
  cloud = new THREE.Points(cGeo, new THREE.PointsMaterial({
    size: lowEnd ? 0.07 : 0.045, sizeAttenuation: true, vertexColors: true,
    transparent: true, opacity: 0, depthWrite: false,
  }));
  scene.add(cloud);

  // ---- tomogram cells, sorted by z so the slicing plane reveals them bottom-up
  const tShape = meta.tomogram.shape;
  const cols = meta.tomogram.columns;
  const tf = new Float32Array(tomoBuf, 0, tShape[0] * tShape[1]);
  const ci = (name) => cols.indexOf(name);
  const [ix, iy, iz, il, ic] = ['x', 'y', 'z', 'layer', 'cost'].map(ci);
  const cells = [];
  for (let r = 0; r < tShape[0]; r++) {
    const o = r * tShape[1];
    cells.push([tf[o + ix], tf[o + iy], tf[o + iz], tf[o + il], tf[o + ic]]);
  }
  cells.sort((a, b) => a[2] - b[2]);
  const nCells = cells.length;
  S.cells = cells;
  S.tomoMin = new THREE.Vector3(Infinity, Infinity, Infinity);
  S.tomoMax = new THREE.Vector3(-Infinity, -Infinity, -Infinity);
  for (const c of cells) {
    S.tomoMin.min(new THREE.Vector3(c[0], c[1], c[2]));
    S.tomoMax.max(new THREE.Vector3(c[0], c[1], c[2]));
  }
  const res = meta.tomogram.resolution || 0.1;
  tiles = new THREE.InstancedMesh(
    new THREE.PlaneGeometry(res * 0.9, res * 0.9),
    new THREE.MeshBasicMaterial({ side: THREE.DoubleSide }),
    nCells,
  );
  tiles.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
  tiles.frustumCulled = false;
  scene.add(tiles);
  S.layerColors = LAYER_COLORS.map((c) => new THREE.Color(c));
  S.white = white;
  S.lastPlaneZ = NaN;
  S.lastColorKey = '';

  // ---- slicing plane
  const planeGeo = new THREE.PlaneGeometry(S.tomoMax.x - S.tomoMin.x + 3, S.tomoMax.y - S.tomoMin.y + 3);
  slicePlane = new THREE.Mesh(planeGeo, new THREE.MeshBasicMaterial({
    color: SLICE_COLOR, transparent: true, opacity: 0, depthWrite: false, side: THREE.DoubleSide,
  }));
  slicePlane.position.set((S.tomoMin.x + S.tomoMax.x) / 2, (S.tomoMin.y + S.tomoMax.y) / 2, bmin.z);
  sliceEdge = new THREE.LineSegments(
    new THREE.EdgesGeometry(planeGeo),
    new THREE.LineBasicMaterial({ color: SLICE_COLOR, transparent: true, opacity: 0 }),
  );
  slicePlane.add(sliceEdge);
  slicePlane.renderOrder = 3;
  scene.add(slicePlane);
  S.planeZ0 = bmin.z;
  S.planeZ1 = S.tomoMax.z + 0.4;

  // ---- graph nodes (already in growth order; "twins" share a position, show the first only)
  const nodes = graph.nodes;
  const idIndex = new Map(nodes.map((n, i) => [n[0], i]));
  const maxDepth = nodes.reduce((m, n) => Math.max(m, n[6]), 0);
  const ringTime = (d) => lerp(TL.rings[0], TL.rings[1], maxDepth ? d / maxDepth : 0);
  const seen = new Set();
  const shown = [];
  for (const n of nodes) {
    const key = `${Math.round(n[1] * 100)},${Math.round(n[2] * 100)},${Math.round(n[3] * 100)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    shown.push(n);
  }
  const NODE_R = 0.04;
  nodesMesh = new THREE.InstancedMesh(
    new THREE.SphereGeometry(NODE_R, 12, 8),
    new THREE.MeshLambertMaterial(),
    shown.length,
  );
  nodesMesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
  nodesMesh.frustumCulled = false;
  const nodeCol = new THREE.Color(NODE_COLOR);
  shown.forEach((n, i) => nodesMesh.setColorAt(i, nodeCol));
  scene.add(nodesMesh);
  S.nodePos = shown.map((n) => new THREE.Vector3(n[1], n[2], n[3] + GRAPH_LIFT + NODE_R * 0.6));
  S.nodeTime = shown.map((n) => ringTime(n[6]));

  // ---- graph edges, sorted by reveal ring so one drawRange reveals them.
  // An optional third value per edge ([id_a, id_b, risk]) is the traversal risk: edges are then
  // shaded from white to red like in the paper. Without it they are drawn in neutral grey.
  const list = [];
  let missing = 0;
  for (const edge of graph.edges) {
    const ia = idIndex.get(edge[0]), ib = idIndex.get(edge[1]);
    if (ia === undefined || ib === undefined) { missing++; continue; }
    const na = nodes[ia], nb = nodes[ib];
    const len = Math.hypot(na[1] - nb[1], na[2] - nb[2], na[3] - nb[3]);
    if (len < TWIN_EDGE_LEN) continue; // zero-length twin links: invisible anyway
    const risk = edge.length > 2 && Number.isFinite(+edge[2]) ? +edge[2] : null;
    list.push({ na, nb, risk, time: ringTime(Math.max(na[6], nb[6])) + 0.12 });
  }
  if (missing) console.warn(`TTRG viewer: ${missing} edges reference unknown node ids`);
  S.hasRisk = list.length > 0 && list.every((e) => e.risk !== null);
  if (S.hasRisk) {
    // Risk in [0, 1] is used as is; anything else is scaled by its 95th percentile.
    const sorted = list.map((e) => e.risk).sort((a, b) => a - b);
    const scale = sorted[sorted.length - 1] > 1 ? sorted[Math.floor(0.95 * (sorted.length - 1))] || 1 : 1;
    for (const e of list) e.risk = clamp01(e.risk / scale);
  }
  list.sort((p, q2) => p.time - q2.time);
  const ePos = new Float32Array(list.length * 6);
  const eCol = new Float32Array(list.length * 6);
  const plain = new THREE.Color(EDGE_COLOR);
  const ec = new THREE.Color();
  list.forEach((e, i) => {
    ePos.set([e.na[1], e.na[2], e.na[3] + GRAPH_LIFT, e.nb[1], e.nb[2], e.nb[3] + GRAPH_LIFT], i * 6);
    const c = S.hasRisk ? riskColor(e.risk, ec) : plain;
    eCol.set([c.r, c.g, c.b, c.r, c.g, c.b], i * 6);
  });
  // Screen-space thick lines (plain WebGL lines are always 1 px). Revealed via instanceCount.
  const eGeo = new LineSegmentsGeometry();
  eGeo.setPositions(ePos);
  eGeo.setColors(eCol);
  edgeLines = new LineSegments2(eGeo, new LineMaterial({
    vertexColors: true, linewidth: EDGE_WIDTH_PX, worldUnits: false,
    transparent: true, opacity: S.hasRisk ? 0.95 : 0.5,
  }));
  edgeLines.userData.times = Float32Array.from(list.map((e) => e.time));
  edgeLines.userData.baseOpacity = edgeLines.material.opacity;
  edgeLines.frustumCulled = false;
  scene.add(edgeLines);
  document.getElementById('legend-edge-risk').hidden = !S.hasRisk;
  document.getElementById('legend-edge-plain').hidden = S.hasRisk;

  // ---- path: drawn on the terrain (path_smooth is at robot body height)
  const pts = graph.path_smooth.map((p) => new THREE.Vector3(p[0], p[1], p[2] - ROBOT_BODY_HEIGHT + PATH_LIFT));
  const curve = new THREE.CatmullRomCurve3(pts, false, 'centripetal');
  S.curve = curve;
  // Stair climb along the path (used by the teaser recorder to zoom in at the end)
  S.stair = stairSegment(pts.map((p) => [p.x, p.y, p.z]));
  const stairPts = pts.slice(S.stair.i0, S.stair.i1 + 1);
  const stairBox = new THREE.Box3().setFromPoints(stairPts);
  S.stairCenter = stairBox.getCenter(new THREE.Vector3());
  S.stairRadius = Math.max(1, 0.5 * stairBox.max.distanceTo(stairBox.min));
  S.tubeSegs = Math.max(200, pts.length * 8);
  S.tubeRadial = 10;
  pathTube = new THREE.Mesh(
    new THREE.TubeGeometry(curve, S.tubeSegs, 0.075, S.tubeRadial, false),
    new THREE.MeshLambertMaterial({ color: PATH_COLOR, emissive: PATH_COLOR, emissiveIntensity: 0.35 }),
  );
  pathHalo = new THREE.Mesh(
    new THREE.TubeGeometry(curve, S.tubeSegs, 0.18, S.tubeRadial, false),
    new THREE.MeshBasicMaterial({ color: PATH_HALO_COLOR, transparent: true, opacity: 0.3, depthWrite: false }),
  );
  pathHead = new THREE.Mesh(
    new THREE.SphereGeometry(0.16, 16, 12),
    new THREE.MeshLambertMaterial({ color: PATH_COLOR, emissive: PATH_COLOR, emissiveIntensity: 0.4 }),
  );
  scene.add(pathTube, pathHalo, pathHead);

  // ---- start / goal pins. Start snaps to the graph root, goal to the nearest tomogram cell.
  const root0 = nodes[0];
  S.startPos = new THREE.Vector3(root0[1], root0[2], root0[3]);
  const g = new THREE.Vector3(...graph.goal);
  let best = null, bestD = Infinity;
  for (const c of cells) {
    const d = (c[0] - g.x) ** 2 + (c[1] - g.y) ** 2 + 4 * (c[2] - g.z) ** 2;
    if (d < bestD) { bestD = d; best = c; }
  }
  S.goalPos = best ? new THREE.Vector3(g.x, g.y, best[2]) : g;
  startPin = makePin(START_COLOR);
  goalPin = makePin(GOAL_COLOR);
  scene.add(startPin, goalPin);

  // ---- camera: orbit slightly from above around the graph centre
  // Frame the graph and path (the subject); stray tomogram cells would pull the centre off.
  const box = new THREE.Box3();
  for (const n of nodes) box.expandByPoint(new THREE.Vector3(n[1], n[2], n[3]));
  for (const p of pts) box.expandByPoint(p);
  S.target = box.getCenter(new THREE.Vector3());
  S.radius = 0.5 * box.max.distanceTo(box.min);
  S.elevation = THREE.MathUtils.degToRad(32);
  S.azimuth0 = THREE.MathUtils.degToRad(-60);

  controls = new OrbitControls(camera, renderer.domElement);
  controls.target.copy(S.target);
  controls.enableDamping = true;
  controls.dampingFactor = 0.08;
  controls.enablePan = false;
  controls.rotateSpeed = 0.7;
  controls.autoRotateSpeed = 1.0; // one turn per minute
  controls.minPolarAngle = THREE.MathUtils.degToRad(8);
  controls.maxPolarAngle = THREE.MathUtils.degToRad(88);
  controls.addEventListener('start', () => {
    state.interacting = true;
    clearTimeout(resumeTimer);
  });
  controls.addEventListener('end', () => {
    clearTimeout(resumeTimer);
    resumeTimer = setTimeout(() => { state.interacting = false; }, 3000);
  });

  resize();
  new ResizeObserver(resize).observe(root);
}

function makePin(color) {
  const group = new THREE.Group();
  const mat = new THREE.MeshLambertMaterial({ color, emissive: color, emissiveIntensity: 0.15 });
  const h = 0.75;
  const cone = new THREE.Mesh(new THREE.ConeGeometry(0.2, h, 20), mat);
  cone.rotation.x = -Math.PI / 2; // tip points down (-z)
  cone.position.z = h / 2;
  const head = new THREE.Mesh(new THREE.SphereGeometry(0.28, 20, 14), mat);
  head.position.z = h + 0.12;
  const ring = new THREE.Mesh(
    new THREE.RingGeometry(0.22, 0.36, 32),
    new THREE.MeshBasicMaterial({ color, transparent: true, opacity: 0.55, side: THREE.DoubleSide, depthWrite: false }),
  );
  ring.position.z = 0.03;
  group.add(cone, head, ring);
  group.scale.setScalar(1.3);
  group.visible = false;
  return group;
}

let fitted = false;
function resize() {
  if (!renderer) return;
  const w = root.clientWidth || 1, h = root.clientHeight || 1;
  renderer.setSize(w, h, false);
  camera.aspect = w / h;
  camera.updateProjectionMatrix();
  if (!fitted) {
    fitted = true;
    const vfov = THREE.MathUtils.degToRad(camera.fov);
    const hfov = 2 * Math.atan(Math.tan(vfov / 2) * camera.aspect);
    S.distance = (FRAME_SCALE * S.radius) / Math.sin(Math.min(vfov, hfov) / 2);
    controls.minDistance = S.distance * 0.3;
    controls.maxDistance = S.distance * 1.8;
    setCamera(S.azimuth0, S.elevation, S.distance);
  }
  if (!state.playing || !rafId) renderOnce();
}

function setCamera(az, el, dist, target = S.target) {
  camera.position.set(
    target.x + dist * Math.cos(el) * Math.cos(az),
    target.y + dist * Math.cos(el) * Math.sin(az),
    target.z + dist * Math.sin(el),
  );
  controls.target.copy(target);
  controls.update();
}

function renderOnce() {
  if (!ready) return;
  update(state.t);
  renderer.render(scene, camera);
}

// ---------------------------------------------------------------- animation
const _m = new THREE.Matrix4();
const _c = new THREE.Color();

function update(t) {
  // raw cloud: fade in, dim while slicing, then out (or keep a hint of it)
  let level = 1;
  if (t >= TL.cloudDim[0]) level = lerp(1, 0.12, smooth(prog(t, TL.cloudDim)));
  if (t >= TL.cloudOut[0]) level = lerp(0.12, state.keepScan ? 0.15 : 0, smooth(prog(t, TL.cloudOut)));
  const cloudOpacity = smooth(prog(t, TL.cloudIn)) * level;
  cloud.material.opacity = cloudOpacity;
  cloud.visible = cloudOpacity > 0.003;

  // slicing plane + tomogram reveal
  const planeZ = lerp(S.planeZ0, S.planeZ1, prog(t, TL.slice));
  const planeVis = prog(t, TL.planeIn) * (1 - prog(t, TL.planeOut));
  slicePlane.position.z = planeZ;
  slicePlane.material.opacity = 0.13 * planeVis;
  sliceEdge.material.opacity = 0.7 * planeVis;
  slicePlane.visible = planeVis > 0.001;
  updateTiles(t < TL.slice[0] ? -Infinity : planeZ);
  updateTileColors(0.55 * smooth(prog(t, TL.wash)));

  // start / goal pins drop in
  dropPin(startPin, S.startPos, prog(t, TL.startDrop));
  dropPin(goalPin, S.goalPos, prog(t, TL.goalDrop));

  // graph grows ring by ring
  const pos = S.nodePos;
  for (let i = 0; i < pos.length; i++) {
    const p = prog(t, [S.nodeTime[i], S.nodeTime[i] + 0.35]);
    const s = p <= 0 ? 0 : easeOutBack(p);
    _m.makeScale(s, s, s).setPosition(pos[i]);
    nodesMesh.setMatrixAt(i, _m);
  }
  nodesMesh.instanceMatrix.needsUpdate = true;
  const edgeDim = 1 - 0.45 * smooth(prog(t, TL.edgeDim));
  const nEdges = upperBound(edgeLines.userData.times, t);
  edgeLines.geometry.instanceCount = nEdges;
  edgeLines.visible = nEdges > 0;
  edgeLines.material.opacity = edgeLines.userData.baseOpacity * edgeDim;

  // path grows from start to goal
  const f = smooth(prog(t, TL.path));
  const segs = Math.round(f * S.tubeSegs);
  const count = segs * S.tubeRadial * 6;
  pathTube.geometry.setDrawRange(0, count);
  pathHalo.geometry.setDrawRange(0, count);
  pathTube.visible = pathHalo.visible = segs > 0;
  pathHead.visible = f > 0 && f < 1;
  if (pathHead.visible) S.curve.getPointAt(f, pathHead.position);

  fadeEl.style.opacity = smooth(prog(t, TL.fade)).toFixed(3);
}

function updateTiles(planeZ) {
  if (planeZ === S.lastPlaneZ) return;
  S.lastPlaneZ = planeZ;
  const cells = S.cells;
  for (let i = 0; i < cells.length; i++) {
    const c = cells[i];
    const s = smooth(clamp01((planeZ - c[2]) / 0.35));
    _m.makeScale(s, s, 1);
    _m.elements[12] = c[0]; _m.elements[13] = c[1]; _m.elements[14] = c[2];
    tiles.setMatrixAt(i, _m);
  }
  tiles.instanceMatrix.needsUpdate = true;
}

function updateTileColors(wash) {
  const key = `${state.colorMode}:${Math.round(wash * 100)}`;
  if (key === S.lastColorKey) return;
  S.lastColorKey = key;
  const cells = S.cells;
  for (let i = 0; i < cells.length; i++) {
    const c = cells[i];
    if (state.colorMode === 'cost') costColor(c[4], _c);
    else _c.copy(S.layerColors[Math.round(c[3]) % S.layerColors.length]);
    _c.lerp(S.white, wash);
    tiles.setColorAt(i, _c);
  }
  tiles.instanceColor.needsUpdate = true;
}

function dropPin(pin, ground, p) {
  pin.visible = p > 0;
  if (!pin.visible) return;
  pin.position.copy(ground);
  pin.position.z += (1 - easeOutBounce(p)) * 2.5;
}

function kick() {
  if (!ready || rafId || CAPTURE) return;
  if (!state.visible || document.hidden) return;
  lastFrame = performance.now();
  rafId = requestAnimationFrame(loop);
}

function loop(now) {
  rafId = null;
  if (!state.visible || document.hidden) return; // paused while offscreen
  const dt = Math.min(0.1, (now - lastFrame) / 1000);
  lastFrame = now;
  if (state.playing && !state.scrubbing) state.t = (state.t + dt) % T;
  update(state.t);
  controls.autoRotate = state.playing && !state.interacting && !state.scrubbing && !reducedMotion;
  controls.update(dt);
  renderer.render(scene, camera);
  syncUI();
  rafId = requestAnimationFrame(loop);
}

// ---------------------------------------------------------------- UI
function setupUI() {
  const sw = document.getElementById('layer-swatches');
  LAYER_COLORS.forEach((c, i) => {
    const el = document.createElement('i');
    el.style.background = c;
    el.title = `Layer ${i}`;
    sw.appendChild(el);
  });

  STEPS.forEach((s, i) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.innerHTML = `<span class="n">${i + 1}</span><span class="lbl">${s.chip}</span>`;
    b.title = s.label;
    b.addEventListener('click', () => {
      state.t = s.start + 0.001;
      renderOnce();
      syncUI();
    });
    chipsEl.appendChild(b);
  });

  scrub.max = T;
  scrub.addEventListener('input', () => {
    state.scrubbing = true;
    state.t = Math.min(T - 0.001, +scrub.value);
    renderOnce();
    syncUI();
  });
  const endScrub = () => { state.scrubbing = false; };
  scrub.addEventListener('change', endScrub);
  scrub.addEventListener('pointerup', endScrub);

  playBtn.addEventListener('click', togglePlay);
  root.addEventListener('keydown', (e) => {
    if (e.code === 'Space' && e.target === root) { e.preventDefault(); togglePlay(); }
  });

  document.querySelectorAll('.segmented button').forEach((b) => {
    b.addEventListener('click', () => {
      state.colorMode = b.dataset.color;
      document.querySelectorAll('.segmented button').forEach((x) => x.classList.toggle('active', x === b));
      document.getElementById('legend-layers').hidden = state.colorMode !== 'layer';
      document.getElementById('legend-cost').hidden = state.colorMode !== 'cost';
      renderOnce();
    });
  });

  keepScanEl.addEventListener('change', () => {
    state.keepScan = keepScanEl.checked;
    renderOnce();
  });

  syncUI(true);
}

function togglePlay() {
  state.playing = !state.playing;
  if (state.playing) state.interacting = false;
  syncUI(true);
}

function syncUI(force = false) {
  root.classList.toggle('paused', !state.playing);
  playBtn.setAttribute('aria-label', state.playing ? 'Pause' : 'Play');
  if (!state.scrubbing) scrub.value = state.t.toFixed(2);
  let idx = 0;
  for (let i = 0; i < STEPS.length; i++) if (state.t >= STEPS[i].start) idx = i;
  if (idx === currentStep && !force) return;
  currentStep = idx;
  stepNum.textContent = `${idx + 1} / ${STEPS.length}`;
  stepLabel.textContent = STEPS[idx].label;
  [...chipsEl.children].forEach((b, i) => {
    b.classList.toggle('active', i === idx);
    b.classList.toggle('done', i < idx);
  });
}

// ---------------------------------------------------------------- capture hook
// Used by tools/record.mjs: render frame t (seconds) with the camera at azimuth az (degrees).
if (CAPTURE) {
  // cam (optional): { target: [x, y, z], distance, elevation (degrees) } overrides the default framing
  window.__frame = (t, azDeg, cam = {}) => {
    state.t = t;
    update(t);
    syncUI(true);
    const target = cam.target ? new THREE.Vector3(...cam.target) : S.target;
    const el = cam.elevation !== undefined ? THREE.MathUtils.degToRad(cam.elevation) : S.elevation;
    setCamera(THREE.MathUtils.degToRad(azDeg), el, cam.distance ?? S.distance, target);
    renderer.render(scene, camera);
    return new Promise((r) => requestAnimationFrame(() => r(true)));
  };
  // Point on the planned path (terrain height) at arclength s, in metres along the path
  window.__pathPoint = (s) => S.curve.getPointAt(Math.min(1, Math.max(0, s / S.stair.length))).toArray();
  window.__info = () => ({
    T, HOLD_T, profile: PROFILE,
    azimuth0: THREE.MathUtils.radToDeg(S.azimuth0),
    elevation: THREE.MathUtils.radToDeg(S.elevation),
    target: S.target.toArray(), distance: S.distance,
    stairCenter: S.stairCenter.toArray(), stairRadius: S.stairRadius,
  });
}
