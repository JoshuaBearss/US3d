// USGS 3DEP lidar point clouds, read straight from the public AWS bucket (Entwine EPT, LAZ tiles).
// Only the octree nodes that overlap the area are downloaded, down to a depth that fits a point budget.
import { check, fetchX, pool } from './util.js';

const BASE = 'https://s3-us-west-2.amazonaws.com/usgs-lidar-public/';
const LAZ_VER = '0.0.7';
const LAZ_JS = `https://cdn.jsdelivr.net/npm/laz-perf@${LAZ_VER}/lib/web/laz-perf.js/+esm`;
const LAZ_WASM = `https://cdn.jsdelivr.net/npm/laz-perf@${LAZ_VER}/lib/web/laz-perf.wasm`;
const R = 6378137;

const merc = (lat, lon) => [R * lon * Math.PI / 180, R * Math.log(Math.tan(Math.PI / 4 + lat * Math.PI / 360))];

let indexP = null, lazP = null;
function loadIndex() {
  indexP ||= fetch(new URL('../data/lidar_index.json', import.meta.url)).then(r => { if (!r.ok) throw new Error(`lidar index HTTP ${r.status}`); return r.json(); });
  return indexP;
}
function lazPerf() {
  lazP ||= import(LAZ_JS).then(m => (m.default || m.createLazPerf)({ locateFile: () => LAZ_WASM }));
  return lazP;
}

/** Projects whose bounding box covers the area, newest first. */
export async function candidates(bbox) {
  const idx = await loadIndex();
  const cLat = (bbox.south + bbox.north) / 2, cLon = (bbox.west + bbox.east) / 2;
  return idx.projects
    .filter(([, w, s, e, n]) => w <= cLon && cLon <= e && s <= cLat && cLat <= n)
    .map(([name, , , , , year, points]) => ({ name, year, points }))
    .sort((a, b) => b.year - a.year || b.points - a.points);
}

async function getJSON(url, signal) {
  const r = await fetchX(url, { signal, timeout: 30000 });
  if (!r.ok) throw new Error(`HTTP ${r.status} for ${url.split('/').slice(-2).join('/')}`);
  return r.json();
}

/**
 * Points of one project inside the area. Returns null when the project has no points there.
 * Each decoded tile goes to onTile({ x, y (Web Mercator m), z (project vertical units), cls, ret, nret, n })
 * and is then dropped, so memory stays small however many points are read.
 * Resolves with { n, depth, spacing, project, year }.
 */
export async function fetchProject(project, bbox, emit, signal, { budget = 10e6, minSpacing = 0.5, onTile }) {
  const root = BASE + project.name + '/';
  const ept = await getJSON(root + 'ept.json', signal);
  if (ept.dataType !== 'laszip') throw new Error(`unsupported EPT data type ${ept.dataType}`);
  const [bx0, by0, , bx1] = ept.bounds, cube = bx1 - bx0, span = ept.span || 128;
  const [ax0, ay0] = merc(bbox.south, bbox.west), [ax1, ay1] = merc(bbox.north, bbox.east);
  const areaM = (ax1 - ax0) * (ay1 - ay0);

  // Walk the hierarchy over the area (nodes with count -1 have their own hierarchy file).
  const maxDepth = Math.max(0, Math.ceil(Math.log2(cube / span / minSpacing)));
  const nodes = [];   // [key, d, count, overlapFraction]
  const visit = async (file) => {
    const h = await getJSON(`${root}ept-hierarchy/${file}.json`, signal);
    const subs = [];
    for (const [key, count] of Object.entries(h)) {
      const [d, X, Y] = key.split('-').map(Number);
      if (d > maxDepth) continue;
      const s = cube / 2 ** d, x0 = bx0 + X * s, y0 = by0 + Y * s;
      const ox = Math.min(x0 + s, ax1) - Math.max(x0, ax0), oy = Math.min(y0 + s, ay1) - Math.max(y0, ay0);
      if (ox <= 0 || oy <= 0) continue;
      if (count === -1) { if (key !== file) subs.push(key); }
      else nodes.push([key, d, count, (ox * oy) / (s * s)]);
    }
    for (const k of subs) await visit(k);
  };
  await visit('0-0-0-0');
  if (!nodes.length) return null;

  // Deepest depth whose download fits the budget (points downloaded, not just those inside the area).
  let depth = 0, total = 0;
  for (let d = 0; d <= maxDepth; d++) {
    const t = nodes.filter(n => n[1] <= d).reduce((s, n) => s + n[2], 0);
    if (d > 0 && t > budget) break;
    depth = d; total = t;
  }
  const inside = nodes.filter(n => n[1] <= depth).reduce((s, n) => s + n[2] * n[3], 0);
  if (inside < Math.max(50, areaM / 400)) return null;   // essentially no points here
  const want = nodes.filter(n => n[1] <= depth);
  emit?.(`Lidar ${project.name}: ${want.length} tile(s), ~${Math.round(total / 1e3).toLocaleString()}k points (octree depth ${depth})`);

  const LP = await lazPerf();
  let done = 0, n = 0;
  await pool(want, 6, async ([key]) => {
    check(signal);
    const r = await fetchX(`${root}ept-data/${key}.laz`, { signal, timeout: 90000 });
    if (!r.ok) throw new Error(`HTTP ${r.status} for tile ${key}`);
    const chunk = decodeLaz(LP, new Uint8Array(await r.arrayBuffer()), ax0, ay0, ax1, ay1);
    n += chunk.n;
    onTile(chunk);
    done++;
    if (done % 4 === 0 || done === want.length) emit?.(`Lidar tiles ${done}/${want.length}`);
  });
  return { n, depth, spacing: cube / span / 2 ** depth, project: project.name, year: project.year };
}

/** Decode one LAZ file with laz-perf, keeping points inside the Web Mercator box. */
function decodeLaz(LP, bytes, ax0, ay0, ax1, ay1) {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const sx = dv.getFloat64(131, true), sy = dv.getFloat64(139, true), sz = dv.getFloat64(147, true);
  const ox = dv.getFloat64(155, true), oy = dv.getFloat64(163, true), oz = dv.getFloat64(171, true);
  const filePtr = LP._malloc(bytes.length);
  LP.HEAPU8.set(bytes, filePtr);
  const laz = new LP.LASZip();
  try {
    laz.open(filePtr, bytes.length);
    const count = laz.getCount(), len = laz.getPointLength(), fmt = laz.getPointFormat() & 0x3f, ext = fmt >= 6;
    const ptPtr = LP._malloc(len);
    const res = { x: new Float64Array(count), y: new Float64Array(count), z: new Float64Array(count), cls: new Uint8Array(count), ret: new Uint8Array(count), nret: new Uint8Array(count), n: 0 };
    try {
      let p = new DataView(LP.HEAPU8.buffer, ptPtr, len);
      for (let i = 0; i < count; i++) {
        laz.getPoint(ptPtr);
        if (p.buffer !== LP.HEAPU8.buffer) p = new DataView(LP.HEAPU8.buffer, ptPtr, len);   // the decoder grew the heap
        const x = p.getInt32(0, true) * sx + ox, y = p.getInt32(4, true) * sy + oy;
        if (x < ax0 || x > ax1 || y < ay0 || y > ay1) continue;
        const k = res.n++, b14 = p.getUint8(14);
        res.x[k] = x; res.y[k] = y; res.z[k] = p.getInt32(8, true) * sz + oz;
        if (ext) { res.ret[k] = b14 & 15; res.nret[k] = b14 >> 4; res.cls[k] = p.getUint8(16); }
        else { res.ret[k] = b14 & 7; res.nret[k] = (b14 >> 3) & 7; res.cls[k] = p.getUint8(15) & 31; }
      }
    } finally { LP._free(ptPtr); }
    return res;
  } finally { laz.delete(); LP._free(filePtr); }
}

/** First project (newest first) with points in the area, or null. */
export async function fetchLidar(bbox, emit, signal, opts) {
  const list = await candidates(bbox);
  if (!list.length) { emit?.('No USGS lidar point cloud covers this area'); return null; }
  for (const p of list.slice(0, 4)) {
    check(signal);
    try {
      opts.reset?.();
      const pts = await fetchProject(p, bbox, emit, signal, opts);
      if (pts && pts.n) return pts;
      emit?.(`Lidar ${p.name}: no points in this area, trying the next project`);
    } catch (e) {
      if (signal?.aborted) throw e;
      emit?.(`Lidar ${p.name} failed (${String(e.message || e).slice(0, 100)})`, 'warn');
    }
  }
  return null;
}
