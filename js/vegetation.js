// Vegetation analysis, all in the browser:
//  - NAIP 4-band imagery (USDA, via the USGS image service) -> NDVI -> what is green.
//  - USGS 3DEP lidar point cloud -> canopy height model (top surface minus ground).
//  - Tree tops = local maxima of canopy height inside the green mask; crowns grown around them.
//  Without lidar, trees come from the imagery alone and their heights are estimated from crown size.
import { fromArrayBuffer } from './libs.js';
import { fetchLidar } from './lidar.js';
import { pointInRing } from './geom.js';
import { check, fetchX, fillNaNs, sleep, Cancelled } from './util.js';

const NAIP = 'https://imagery.nationalmap.gov/arcgis/rest/services/USGSNAIPImagery/ImageServer/exportImage';
export const NAIP_SOURCE = 'USDA NAIP imagery (red, green, blue, near-infrared) via the USGS National Map image service';
const MAX_PX = 2048;
const MIN_TREE_H = 3.0;   // m; lower green things are shrubs or grass
const MAX_TREES = 25000;  // tallest kept beyond this, so the model stays a manageable size
class NoImagery extends Error {}
const short = e => String(e && e.message || e).slice(0, 120);

/** Raster grid over the bbox: cell (r, c) centre = grid vertex like the DEM (row 0 = north). */
export function vegGrid(bbox, resM = 1.0) {
  let W = Math.round(bbox.widthM / resM) + 1, H = Math.round(bbox.heightM / resM) + 1;
  const s = Math.max(W, H) / MAX_PX;
  if (s > 1) { W = Math.round((W - 1) / s) + 1; H = Math.round((H - 1) / s) + 1; }
  W = Math.max(W, 8); H = Math.max(H, 8);
  return { W, H, res: Math.max(bbox.widthM / (W - 1), bbox.heightM / (H - 1)), bbox,
    toRC: (lat, lon) => [(bbox.north - lat) / (bbox.north - bbox.south) * (H - 1), (lon - bbox.west) / (bbox.east - bbox.west) * (W - 1)],
    toLL: (r, c) => [bbox.north - r / (H - 1) * (bbox.north - bbox.south), bbox.west + c / (W - 1) * (bbox.east - bbox.west)] };
}

// ------------------------------------------------------------------ NAIP
export async function fetchNAIP(g, emit, signal) {
  const { bbox: b, W, H } = g, dx = (b.east - b.west) / (W - 1), dy = (b.north - b.south) / (H - 1);
  const q = new URLSearchParams({
    bbox: [b.west - dx / 2, b.south - dy / 2, b.east + dx / 2, b.north + dy / 2].join(','), bboxSR: '4326', imageSR: '4326',
    size: `${W},${H}`, format: 'tiff', pixelType: 'U8', interpolation: 'RSP_BilinearInterpolation',
    renderingRule: JSON.stringify({ rasterFunction: 'None' }), f: 'image',
  });
  let last = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    check(signal);
    if (attempt) { emit(`NAIP request failed (${short(last)}); retrying...`, 'warn'); await sleep(2500 * attempt, signal); }
    try {
      const r = await fetchX(`${NAIP}?${q}`, { signal, timeout: 90000 });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const buf = await r.arrayBuffer();
      if (buf.byteLength < 64) throw new NoImagery('no NAIP imagery here (outside the US?)');
      if (new Uint8Array(buf, 0, 1)[0] === 0x7b) throw new Error(new TextDecoder().decode(buf).slice(0, 120));   // JSON error
      let img, bands;
      try { img = await (await fromArrayBuffer(buf)).getImage(); bands = await img.readRasters(); }
      catch (e) { throw new NoImagery(`no NAIP imagery here (${short(e)})`); }   // the service answered, but with no usable raster
      if (bands.length < 4) throw new Error(`NAIP returned ${bands.length} band(s), need 4`);
      if (img.getWidth() !== W || img.getHeight() !== H) throw new Error(`unexpected raster size ${img.getWidth()}x${img.getHeight()}`);
      const [R, G, B, N] = bands, n = W * H, ndvi = new Float32Array(n);
      let valid = 0;
      for (let i = 0; i < n; i++) {
        if (!(R[i] | G[i] | B[i] | N[i])) { ndvi[i] = NaN; continue; }   // outside the mosaic
        ndvi[i] = (N[i] - R[i]) / (N[i] + R[i] + 1e-6); valid++;
      }
      if (valid < n * 0.2) throw new NoImagery('NAIP has no imagery here');
      return { ndvi, nir: N, red: R, green: G, blue: B, coverage: valid / n };
    } catch (e) { if (e instanceof Cancelled || e instanceof NoImagery || signal?.aborted) throw e; last = e; }
  }
  throw last;
}

/** Otsu threshold of NDVI (vegetation vs not), kept within sensible limits for NAIP. */
function ndviThreshold(ndvi) {
  const bins = new Float64Array(200);
  let tot = 0;
  for (const v of ndvi) if (v === v) { bins[Math.min(199, Math.max(0, Math.floor((v + 1) * 100)))]++; tot++; }
  let sumAll = 0; for (let i = 0; i < 200; i++) sumAll += i * bins[i];
  let wB = 0, sumB = 0, best = 0, th = 110;
  for (let i = 0; i < 200; i++) {
    wB += bins[i]; if (!wB) continue;
    const wF = tot - wB; if (!wF) break;
    sumB += i * bins[i];
    const mB = sumB / wB, mF = (sumAll - sumB) / wF, between = wB * wF * (mB - mF) ** 2;
    if (between > best) { best = between; th = i; }
  }
  return Math.min(0.3, Math.max(0.05, (th + 1) / 100 - 1));
}

// ----------------------------------------------------------- canopy height
const R_EARTH = 6378137;
const mercToLL = (x, y) => [(2 * Math.atan(Math.exp(y / R_EARTH)) - Math.PI / 2) * 180 / Math.PI, x / R_EARTH * 180 / Math.PI];

function median(a) { if (!a.length) return NaN; const s = Float64Array.from(a).sort(); return s[s.length >> 1]; }

/** Canopy height model on grid g, filled tile by tile from lidar points (see lidar.js onTile). */
class CanopyBinner {
  constructor(g) { this.g = g; this.reset(); }
  reset() {
    const n = this.g.W * this.g.H;
    this.top = new Float32Array(n).fill(NaN); this.gnd = new Float32Array(n).fill(NaN); this.bld = new Uint8Array(n);
  }
  add(t) {
    const { W, H } = this.g, { top, gnd, bld } = this;
    for (let i = 0; i < t.n; i++) {
      const cl = t.cls[i];
      if (cl === 7 || cl === 18) continue;   // noise
      const [lat, lon] = mercToLL(t.x[i], t.y[i]), [rf, cf] = this.g.toRC(lat, lon), r = Math.round(rf), c = Math.round(cf);
      if (r < 0 || c < 0 || r >= H || c >= W) continue;
      const j = r * W + c, z = t.z[i];
      if (cl === 2 && !(gnd[j] <= z)) gnd[j] = z;
      if (cl === 6) bld[j] = 1;
      if (!(top[j] >= z)) top[j] = z;
    }
  }
  /** demAt(lat, lon) -> terrain metres (also tells whether the project's heights are in feet). */
  finish(demAt, spacing) {
    const g = this.g, { W, H } = g, n = W * H, { top, gnd, bld } = this;
    const gz = [], dz = [], stepS = Math.max(1, Math.floor(n / 4000));
    for (let i = 0; i < n; i += stepS) if (gnd[i] === gnd[i]) { const r = Math.floor(i / W), [lat, lon] = g.toLL(r, i - r * W); gz.push(gnd[i]); dz.push(demAt(lat, lon)); }
    const mg = median(gz), md = median(dz);
    const k = Number.isFinite(mg) && Math.abs(mg * 0.3048 - md) < Math.abs(mg - md) ? 0.3048 : 1;
    if (gz.length < 20) for (let i = 0; i < n; i++) { const r = Math.floor(i / W), [lat, lon] = g.toLL(r, i - r * W); gnd[i] = demAt(lat, lon) / k; }
    else fillNaNs(gnd, W, H);
    // Cells without a point (grid finer than the point spacing) take the highest neighbour.
    const passes = Math.min(6, Math.max(2, Math.ceil(spacing / g.res)));
    for (let pass = 0; pass < passes; pass++) {
      const src = top.slice();
      for (let r = 0; r < H; r++) for (let c = 0; c < W; c++) {
        const i = r * W + c; if (src[i] === src[i]) continue;
        let m = NaN;
        for (let dr = -1; dr <= 1; dr++) for (let dc = -1; dc <= 1; dc++) {
          const rr = r + dr, cc = c + dc; if (rr < 0 || cc < 0 || rr >= H || cc >= W) continue;
          const v = src[rr * W + cc]; if (v === v && !(m >= v)) m = v;
        }
        top[i] = m;
      }
    }
    const chm = new Float32Array(n);
    for (let i = 0; i < n; i++) chm[i] = top[i] === top[i] ? Math.max(0, (top[i] - gnd[i]) * k) : 0;
    this.top = this.gnd = null;
    return { chm, bld, unitsFeet: k !== 1 };
  }
}

// ------------------------------------------------------------ helpers
function boxBlur(a, W, H) {
  const out = new Float32Array(a.length);
  for (let r = 0; r < H; r++) for (let c = 0; c < W; c++) {
    let s = 0, n = 0;
    for (let dr = -1; dr <= 1; dr++) for (let dc = -1; dc <= 1; dc++) {
      const rr = r + dr, cc = c + dc; if (rr < 0 || cc < 0 || rr >= H || cc >= W) continue;
      s += a[rr * W + cc]; n++;
    }
    out[r * W + c] = s / n;
  }
  return out;
}

/** Chamfer distance (in cells) from each mask cell to the nearest non-mask cell. */
function distanceInside(mask, W, H) {
  const d = new Float32Array(W * H), INF = 1e9;
  for (let i = 0; i < d.length; i++) d[i] = mask[i] ? INF : 0;
  const a = 1, b = Math.SQRT2;
  for (let r = 0; r < H; r++) for (let c = 0; c < W; c++) {
    const i = r * W + c; if (!d[i]) continue;
    let v = d[i];
    if (c > 0) v = Math.min(v, d[i - 1] + a); else v = Math.min(v, a);
    if (r > 0) { v = Math.min(v, d[i - W] + a); if (c > 0) v = Math.min(v, d[i - W - 1] + b); if (c < W - 1) v = Math.min(v, d[i - W + 1] + b); } else v = Math.min(v, a);
    d[i] = v;
  }
  for (let r = H - 1; r >= 0; r--) for (let c = W - 1; c >= 0; c--) {
    const i = r * W + c; if (!d[i]) continue;
    let v = d[i];
    if (c < W - 1) v = Math.min(v, d[i + 1] + a); else v = Math.min(v, a);
    if (r < H - 1) { v = Math.min(v, d[i + W] + a); if (c < W - 1) v = Math.min(v, d[i + W + 1] + b); if (c > 0) v = Math.min(v, d[i + W - 1] + b); } else v = Math.min(v, a);
    d[i] = v;
  }
  return d;
}

/** Footprint test for tree tops: lon/lat polygons with bounding boxes. */
function footprintTester(footprints) {
  const items = footprints.map(f => {
    const ring = f.polygon[0]; let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const [x, y] of ring) { x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y); }
    return { ring, x0, y0, x1, y1 };
  });
  return (lat, lon) => items.some(it => lon >= it.x0 && lon <= it.x1 && lat >= it.y0 && lat <= it.y1 && pointInRing([lon, lat], it.ring));
}

// ------------------------------------------------------------ detection
/** Trees from a canopy height model: local maxima within the green mask, crowns grown around them. */
function treesFromCHM(g, chm, bldCells, green) {
  const { W, H, res } = g, s = boxBlur(chm, W, H), n = W * H;
  const tops = [];
  for (let r = 0; r < H; r++) for (let c = 0; c < W; c++) {
    const i = r * W + c, h = s[i];
    if (h < MIN_TREE_H || !green[i] || bldCells[i]) continue;
    const rad = Math.max(1, Math.round(Math.min(5, Math.max(1.2, 0.5 + 0.1 * h)) / res));
    let isMax = true;
    for (let dr = -rad; dr <= rad && isMax; dr++) for (let dc = -rad; dc <= rad; dc++) {
      if (!dr && !dc || dr * dr + dc * dc > rad * rad) continue;
      const rr = r + dr, cc = c + dc; if (rr < 0 || cc < 0 || rr >= H || cc >= W) continue;
      const v = s[rr * W + cc];
      if (v > h || (v === h && (dr < 0 || (dr === 0 && dc < 0)))) { isMax = false; break; }
    }
    if (isMax) tops.push({ r, c, h: chm[i] > h ? chm[i] : h });
  }
  // Crowns: every green, tall-enough cell goes to the nearest top it could belong to.
  const B = Math.max(1, Math.round(12 / res)), bw = Math.ceil(W / B), bh = Math.ceil(H / B), buckets = Array.from({ length: bw * bh }, () => []);
  tops.forEach((t, k) => { t.area = 0; buckets[Math.floor(t.r / B) * bw + Math.floor(t.c / B)].push(k); });
  for (let i = 0; i < n; i++) {
    if (!green[i] || chm[i] < 2 || bldCells[i]) continue;
    const r = Math.floor(i / W), c = i - r * W, br = Math.floor(r / B), bc = Math.floor(c / B);
    let best = -1, bd = Infinity;
    for (let y = br - 1; y <= br + 1; y++) for (let x = bc - 1; x <= bc + 1; x++) {
      if (y < 0 || x < 0 || y >= bh || x >= bw) continue;
      for (const k of buckets[y * bw + x]) {
        const t = tops[k], d = ((t.r - r) ** 2 + (t.c - c) ** 2) * res * res, maxR = Math.min(12, Math.max(2, 0.3 * t.h + 1.5));
        if (d <= maxR * maxR && chm[i] >= 0.35 * t.h && d < bd) { bd = d; best = k; }
      }
    }
    if (best >= 0) tops[best].area += res * res;
  }
  return tops.map(t => ({ r: t.r, c: t.c, h: t.h, crown: Math.max(1.0, Math.sqrt(t.area / Math.PI)), hSource: 'lidar' }))
    .filter(t => t.crown >= 0.1 * t.h - 0.5);   // tall and very narrow: a pole, tower or building edge, not a tree
}

/** Trees from imagery alone: textured green areas, split into crowns with a distance transform. */
function treesFromImagery(g, green, nir) {
  const { W, H, res } = g, n = W * H;
  // Tree canopy is rough (sunlit and shaded leaves); lawns and fields are smooth. Use local NIR variation.
  const rough = new Uint8Array(n), rad = Math.max(1, Math.round(1.5 / res));
  const vals = [];
  const std = new Float32Array(n);
  for (let r = 0; r < H; r++) for (let c = 0; c < W; c++) {
    const i = r * W + c; if (!green[i]) continue;
    let s = 0, s2 = 0, k = 0;
    for (let dr = -rad; dr <= rad; dr++) for (let dc = -rad; dc <= rad; dc++) {
      const rr = r + dr, cc = c + dc; if (rr < 0 || cc < 0 || rr >= H || cc >= W) continue;
      const v = nir[rr * W + cc]; s += v; s2 += v * v; k++;
    }
    std[i] = Math.sqrt(Math.max(0, s2 / k - (s / k) ** 2)); vals.push(std[i]);
  }
  const cut = Math.max(6, median(vals));
  for (let i = 0; i < n; i++) rough[i] = green[i] && std[i] >= cut ? 1 : 0;
  const d = distanceInside(rough, W, H), cand = [];
  for (let r = 1; r < H - 1; r++) for (let c = 1; c < W - 1; c++) {
    const i = r * W + c, v = d[i];
    if (v * res < 1.5) continue;
    // The texture window erodes the canopy edge by about its radius, so add that back to the crown.
    if (v >= d[i - 1] && v >= d[i + 1] && v >= d[i - W] && v >= d[i + W] && v >= d[i - W - 1] && v >= d[i - W + 1] && v >= d[i + W - 1] && v >= d[i + W + 1]) cand.push({ r, c, crown: Math.min(9, v * res + rad * res) });
  }
  cand.sort((a, b) => b.crown - a.crown);
  const kept = [];   // a new crown may overlap its neighbours by at most a quarter of their combined radii
  for (const t of cand) if (!kept.some(k => ((k.r - t.r) ** 2 + (k.c - t.c) ** 2) * res * res < (0.75 * (k.crown + t.crown)) ** 2)) kept.push(t);
  // Height from crown width (typical open-grown urban trees): ~1.2 x crown diameter + 1 m.
  return kept.map(t => ({ ...t, h: Math.min(25, Math.max(MIN_TREE_H, 1.2 * 2 * t.crown + 1)), hSource: 'estimated from crown size' }));
}

/**
 * Full analysis. mode: 'lidar' (lidar + NAIP, imagery-only where no lidar) | 'naip' (imagery only).
 * demAt(lat, lon) -> terrain metres. footprints: OSM buildings. shape: [[lon, lat], ...] or null.
 */
export async function analyseVegetation(bbox, { mode = 'lidar', demAt, footprints = [], shape = null }, emit, signal) {
  const g = vegGrid(bbox, 1.0), n = g.W * g.H;
  emit(5, `Fetching NAIP 4-band imagery (${g.W}x${g.H} px, ${g.res.toFixed(1)} m)...`);
  let naip = null;
  try { naip = await fetchNAIP(g, (m, l) => emit(10, m, l), signal); }
  catch (e) { if (e instanceof Cancelled || signal?.aborted) throw e; emit(20, `NAIP imagery unavailable (${short(e)})`, 'warn'); }
  check(signal);

  let thr = null, green = new Uint8Array(n);
  if (naip) {
    thr = ndviThreshold(naip.ndvi);
    for (let i = 0; i < n; i++) green[i] = naip.ndvi[i] >= thr ? 1 : 0;
  }

  let pts = null, chm = null, bldCells = new Uint8Array(n), lidarInfo = null;
  if (mode === 'lidar') {
    emit(25, 'Looking for USGS 3DEP lidar point clouds...');
    const binner = new CanopyBinner(g);
    try { pts = await fetchLidar(bbox, (m, l) => emit(40, m, l), signal, { onTile: t => binner.add(t), reset: () => binner.reset(), minSpacing: Math.max(0.5, g.res * 0.7) }); }
    catch (e) { if (e instanceof Cancelled || signal?.aborted) throw e; emit(40, `Lidar unavailable (${short(e)})`, 'warn'); }
    check(signal);
    if (pts) {
      emit(70, `Building canopy height model from ${pts.n.toLocaleString()} lidar points (${pts.spacing.toFixed(1)} m spacing)...`);
      await sleep(0);
      const res = binner.finish(demAt, pts.spacing);
      chm = res.chm; bldCells = res.bld;
      lidarInfo = { project: pts.project, year: pts.year, points: pts.n, spacing_m: Math.round(pts.spacing * 100) / 100, z_units: res.unitsFeet ? 'US survey feet (converted)' : 'metres' };
      if (!naip) {   // no imagery: anything tall that is not a building counts as vegetation
        for (let i = 0; i < n; i++) green[i] = 1;
      }
    } else if (naip) emit(70, 'No lidar here; estimating trees from imagery alone', 'warn');
  }
  if (!naip && !chm) throw new Error('neither NAIP imagery nor lidar is available here');
  check(signal);

  emit(80, 'Detecting trees...');
  await sleep(0);
  let trees = chm ? treesFromCHM(g, chm, bldCells, green) : treesFromImagery(g, green, naip.nir);
  const inFootprint = footprintTester(footprints);
  trees = trees.map(t => { const [lat, lon] = g.toLL(t.r, t.c); return { ...t, lat, lon }; })
    .filter(t => !inFootprint(t.lat, t.lon) && (!shape || pointInRing([t.lon, t.lat], shape)));
  trees.forEach(t => { t.type = t.hSource === 'lidar' && t.crown / t.h < 0.18 ? 'conifer' : 'broadleaf'; });
  let dropped = 0;
  if (trees.length > MAX_TREES) { dropped = trees.length - MAX_TREES; trees = trees.sort((a, b) => b.h - a.h).slice(0, MAX_TREES); }

  // Statistics over the area (or the drawn shape).
  let cells = 0, greenN = 0, canopyN = 0;
  const inShape = shape ? (r, c) => { const [lat, lon] = g.toLL(r, c); return pointInRing([lon, lat], shape); } : () => true;
  const step = Math.max(1, Math.floor(Math.sqrt(n / 250000)));
  for (let r = 0; r < g.H; r += step) for (let c = 0; c < g.W; c += step) {
    if (!inShape(r, c)) continue;
    const i = r * g.W + c; cells++;
    if (green[i]) greenN++;
    if (green[i] && (chm ? chm[i] >= MIN_TREE_H && !bldCells[i] : false)) canopyN++;
  }
  if (!chm) { const crownArea = trees.reduce((s, t) => s + Math.PI * t.crown ** 2, 0); canopyN = Math.min(cells, crownArea / (g.res * step) ** 2); }
  const hs = trees.map(t => t.h);
  const stats = {
    trees: trees.length,
    vegetated_pct: naip ? Math.round(1000 * greenN / Math.max(cells, 1)) / 10 : null,
    tree_canopy_pct: Math.round(1000 * canopyN / Math.max(cells, 1)) / 10,
    mean_tree_height_m: hs.length ? Math.round(10 * hs.reduce((a, b) => a + b, 0) / hs.length) / 10 : null,
    max_tree_height_m: hs.length ? Math.round(10 * Math.max(...hs)) / 10 : null,
    ndvi_threshold: thr != null ? Math.round(thr * 1000) / 1000 : null,
    heights: chm ? 'lidar canopy height model' : 'estimated from crown size (no lidar)',
    grid: `${g.W}x${g.H} @ ${g.res.toFixed(2)} m`,
    ...(dropped ? { smaller_trees_left_out: dropped } : {}),
  };
  if (dropped) emit(99, `${(trees.length + dropped).toLocaleString()} trees found; modelling the ${MAX_TREES.toLocaleString()} tallest`, 'warn');
  emit(100, `${trees.length.toLocaleString()} tree(s); ${stats.vegetated_pct ?? '?'}% green, ${stats.tree_canopy_pct}% tree canopy` +
    (hs.length ? `; heights ${(Math.min(...hs) * 3.28084).toFixed(0)}-${(Math.max(...hs) * 3.28084).toFixed(0)} ft (${chm ? 'lidar' : 'estimated'})` : ''));
  return { trees, stats, lidar: lidarInfo, grid: g, ndvi: naip ? naip.ndvi : null, ndviThreshold: thr, naipCoverage: naip ? naip.coverage : 0 };
}

/** Colour NDVI image (brown -> yellow -> green) for the ZIP. */
export function ndviCanvas(g, ndvi) {
  const cv = new OffscreenCanvas(g.W, g.H), ctx = cv.getContext('2d'), img = ctx.createImageData(g.W, g.H), d = img.data;
  const stops = [[-0.2, [120, 90, 60]], [0.05, [200, 190, 150]], [0.2, [215, 220, 120]], [0.4, [110, 175, 70]], [0.7, [20, 100, 30]]];
  for (let i = 0; i < ndvi.length; i++) {
    const v = ndvi[i]; let col = [0, 0, 0], a = 255;
    if (v !== v) a = 0;
    else if (v <= stops[0][0]) col = stops[0][1];
    else if (v >= stops[stops.length - 1][0]) col = stops[stops.length - 1][1];
    else for (let k = 1; k < stops.length; k++) if (v <= stops[k][0]) {
      const [v0, c0] = stops[k - 1], [v1, c1] = stops[k], t = (v - v0) / (v1 - v0);
      col = c0.map((x, j) => x + (c1[j] - x) * t); break;
    }
    d[i * 4] = col[0]; d[i * 4 + 1] = col[1]; d[i * 4 + 2] = col[2]; d[i * 4 + 3] = a;
  }
  ctx.putImageData(img, 0, 0);
  return cv;
}
