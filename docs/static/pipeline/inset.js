// Recording-only page for the teaser video (tools/make_teaser.mjs): the stair part of a map's
// tomogram with the planned path, and a dot for the robot's position along the path.
//   ?map=<key>  data in ./data/<key>/ (scene.json, tomogram.bin, graph.json; see viewer.js)
//   ?az=<deg>&el=<deg>&zoom=<f>  camera (defaults below)
// Capture hooks: __frame(s) puts the dot at arclength s (metres along the path) and renders;
// __info() returns the path length and the stair segment (s0 = bottom step, s1 = top step).

import * as THREE from 'three';
import { fetchJSON, fetchBuffer, parseTomogram, stairSegment } from './common.js';

const params = new URLSearchParams(location.search);
const MAP = (params.get('map') || 'etf_b_c').replace(/[^\w-]/g, '');
const DATA_URL = `./data/${MAP}/`;
const AZ = THREE.MathUtils.degToRad(+(params.get('az') ?? -120));
const EL = THREE.MathUtils.degToRad(+(params.get('el') ?? 40));
const ZOOM = +(params.get('zoom') ?? 1);

const LAYER_COLORS = ['#4477aa', '#66ccee', '#ccbb44', '#aa3377', '#ee7733']; // as in viewer.js
const WASH = 0.45; // tiles lightened toward white, like the graph/path steps of the animation
const PATH_COLOR = '#16a34a';
const DOT_COLOR = '#ff7a00';
const ROBOT_BODY_HEIGHT = 0.4; // path_smooth is at body height; drawn on the terrain
const PATH_LIFT = 0.07;
const MARGIN_S = 4; // metres of path shown before the bottom and after the top of the stairs
const NEAR_XY = 2.2; // tomogram cells shown: within this horizontal distance of that part of the path
const NEAR_Z = 0.6; // ...and within this height of it (drops the floor above the stairs)

const root = document.getElementById('inset');
const S = {};

(async () => {
  const meta = await fetchJSON(DATA_URL + 'scene.json');
  const [tomoBuf, graph] = await Promise.all([
    fetchBuffer(DATA_URL + meta.tomogram.file), fetchJSON(DATA_URL + meta.graph.file),
  ]);
  build(meta, parseTomogram(tomoBuf, meta.tomogram.columns), graph);
  window.__ready = true;
})().catch((err) => console.error('TTRG inset:', err));

function build(meta, cells, graph) {
  const renderer = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true });
  renderer.setPixelRatio(1);
  renderer.setClearColor('#ffffff', 1);
  root.prepend(renderer.domElement);
  const w = root.clientWidth, h = root.clientHeight;
  renderer.setSize(w, h, false);
  const scene = new THREE.Scene();
  scene.add(new THREE.HemisphereLight(0xffffff, 0x9aa3b0, 2.2).translateZ(1));
  const sun = new THREE.DirectionalLight(0xffffff, 1.4);
  sun.position.set(0.6, -0.8, 1.5);
  scene.add(sun);

  // Path on the terrain and its stair segment
  const pts = graph.path_smooth.map((p) => new THREE.Vector3(p[0], p[1], p[2] - ROBOT_BODY_HEIGHT + PATH_LIFT));
  const stair = stairSegment(pts.map((p) => [p.x, p.y, p.z]));
  const curve = new THREE.CatmullRomCurve3(pts, false, 'centripetal');
  // Shown window of the path: the stairs plus a margin on either side
  const sa = Math.max(0, stair.s0 - MARGIN_S), sb = Math.min(stair.length, stair.s1 + MARGIN_S);
  const nSamples = Math.ceil((sb - sa) / 0.25);
  const windowPts = [];
  for (let k = 0; k <= nSamples; k++) windowPts.push(curve.getPointAt((sa + (k / nSamples) * (sb - sa)) / stair.length));

  // Tomogram cells near that part of the path, colored by layer and washed out
  const res = meta.tomogram.resolution || 0.1;
  const near = (cell) => windowPts.some((p) =>
    Math.abs(cell[2] - (p.z - PATH_LIFT)) < NEAR_Z && Math.hypot(cell[0] - p.x, cell[1] - p.y) < NEAR_XY);
  const kept = cells.filter(near);
  const box = new THREE.Box3().setFromPoints(windowPts);
  box.expandByVector(new THREE.Vector3(NEAR_XY * 0.6, NEAR_XY * 0.6, 0.4));
  const tiles = new THREE.InstancedMesh(
    new THREE.PlaneGeometry(res * 0.92, res * 0.92), new THREE.MeshBasicMaterial({ side: THREE.DoubleSide }), kept.length,
  );
  const m = new THREE.Matrix4(), c = new THREE.Color(), white = new THREE.Color('#ffffff');
  const layerCols = LAYER_COLORS.map((x) => new THREE.Color(x));
  kept.forEach((cell, i) => {
    tiles.setMatrixAt(i, m.makeTranslation(cell[0], cell[1], cell[2]));
    tiles.setColorAt(i, c.copy(layerCols[Math.round(cell[3]) % layerCols.length]).lerp(white, WASH));
  });
  tiles.computeBoundingSphere();
  scene.add(tiles);

  // Planned path: pale for the whole route, solid for the part already driven
  const segs = Math.max(400, pts.length * 10), radial = 10;
  // (drawn over the tiles: the stair steps would otherwise cut the tube into dashes)
  const ahead = new THREE.Mesh(
    new THREE.TubeGeometry(curve, segs, 0.07, radial, false),
    new THREE.MeshBasicMaterial({ color: PATH_COLOR, transparent: true, opacity: 0.35, depthTest: false }),
  );
  const driven = new THREE.Mesh(
    new THREE.TubeGeometry(curve, segs, 0.1, radial, false),
    new THREE.MeshBasicMaterial({ color: PATH_COLOR, depthTest: false }),
  );
  ahead.renderOrder = 5; driven.renderOrder = 6;
  scene.add(ahead, driven);

  // Robot dot: solid core with a white ring, drawn on top so stairs never hide it
  const dot = new THREE.Group();
  const core = new THREE.Mesh(new THREE.SphereGeometry(0.2, 24, 16),
    new THREE.MeshBasicMaterial({ color: DOT_COLOR, depthTest: false }));
  const ring = new THREE.Mesh(new THREE.SphereGeometry(0.3, 24, 16),
    new THREE.MeshBasicMaterial({ color: '#ffffff', depthTest: false }));
  const halo = new THREE.Mesh(new THREE.SphereGeometry(0.48, 24, 16),
    new THREE.MeshBasicMaterial({ color: DOT_COLOR, transparent: true, opacity: 0.3, depthTest: false }));
  ring.renderOrder = 10; core.renderOrder = 11; halo.renderOrder = 9;
  dot.add(halo, ring, core);
  scene.add(dot);

  // Camera: oblique view of the window
  const camera = new THREE.PerspectiveCamera(32, w / h, 0.1, 200);
  camera.up.set(0, 0, 1);
  const target = box.getCenter(new THREE.Vector3());
  const radius = 0.5 * box.max.distanceTo(box.min);
  const dist = (0.62 * radius / Math.sin(THREE.MathUtils.degToRad(camera.fov) / 2)) / ZOOM;
  camera.position.set(
    target.x + dist * Math.cos(EL) * Math.cos(AZ),
    target.y + dist * Math.cos(EL) * Math.sin(AZ),
    target.z + dist * Math.sin(EL),
  );
  camera.lookAt(target);

  window.__frame = (s, pulse = 0) => {
    const u = Math.min(1, Math.max(0, s / stair.length)); // s measured like stairSegment (polyline)
    curve.getPointAt(u, dot.position);
    dot.position.z += 0.15;
    halo.scale.setScalar(1 + 0.35 * Math.sin(pulse * Math.PI * 2));
    driven.geometry.setDrawRange(0, Math.round(u * segs) * radial * 6);
    renderer.render(scene, camera);
    return new Promise((r) => requestAnimationFrame(() => r(true)));
  };
  window.__info = () => ({ length: stair.length, s0: stair.s0, s1: stair.s1, windowStart: sa, windowEnd: sb });
}
