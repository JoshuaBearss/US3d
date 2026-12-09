// WGS84 geodesy, Web Mercator tile math, grid helpers and small async utilities.
export const A = 6378137.0;
export const F = 1 / 298.257223563;
export const E2 = 2 * F - F * F;
export const EARTH_MEAN_RADIUS = 6371008.8;
export const TILE_SIZE = 256;
const RAD = Math.PI / 180;

export class Cancelled extends Error { constructor() { super('cancelled'); this.name = 'Cancelled'; } }

export class BBox {
  constructor(south, west, north, east) { Object.assign(this, { south, west, north, east }); }
  get center() { return [(this.south + this.north) / 2, (this.west + this.east) / 2]; }
  get widthM() { return haversine(this.south, this.west, this.south, this.east); }
  get heightM() { return haversine(this.south, this.west, this.north, this.west); }
}

export function haversine(lat1, lon1, lat2, lon2) {
  const p1 = lat1 * RAD, p2 = lat2 * RAD, dp = p2 - p1, dl = (lon2 - lon1) * RAD;
  const h = Math.sin(dp / 2) ** 2 + Math.cos(p1) * Math.cos(p2) * Math.sin(dl / 2) ** 2;
  return 2 * EARTH_MEAN_RADIUS * Math.asin(Math.sqrt(h));
}

export function llaToEcef(lat, lon, alt = 0) {
  const la = lat * RAD, lo = lon * RAD, s = Math.sin(la);
  const n = A / Math.sqrt(1 - E2 * s * s);
  return [(n + alt) * Math.cos(la) * Math.cos(lo), (n + alt) * Math.cos(la) * Math.sin(lo), (n * (1 - E2) + alt) * s];
}

/** Columns are the East, North, Up unit vectors in ECEF: returned as [east, north, up]. */
export function enuBasis(refLat, refLon) {
  const la = refLat * RAD, lo = refLon * RAD;
  const sl = Math.sin(la), cl = Math.cos(la), so = Math.sin(lo), co = Math.cos(lo);
  return [[-so, co, 0], [-sl * co, -sl * so, cl], [cl * co, cl * so, sl]];
}

function ecefToGeodetic(x, y, z) {
  // Bowring's method with two refinements (sub-millimetre for terrestrial points).
  const b = A * (1 - F), ep2 = (A * A - b * b) / (b * b), p = Math.hypot(x, y);
  const lon = Math.atan2(y, x);
  let th = Math.atan2(z * A, p * b), lat = 0;
  for (let i = 0; i < 3; i++) {
    lat = Math.atan2(z + ep2 * b * Math.sin(th) ** 3, p - E2 * A * Math.cos(th) ** 3);
    th = Math.atan2((1 - F) * Math.sin(lat), Math.cos(lat));
  }
  const n = A / Math.sqrt(1 - E2 * Math.sin(lat) ** 2);
  return [lat / RAD, lon / RAD, p / Math.cos(lat) - n];
}

/** Local ENU frame: lat/lon <-> east/north metres on the ellipsoid. */
export class ENU {
  constructor(refLat, refLon) {
    this.refLat = refLat; this.refLon = refLon;
    this.o = llaToEcef(refLat, refLon, 0);
    this.B = enuBasis(refLat, refLon);
  }
  toEN(lat, lon) {
    const [x, y, z] = llaToEcef(lat, lon, 0), d = [x - this.o[0], y - this.o[1], z - this.o[2]];
    const [e, n] = this.B;
    return [d[0] * e[0] + d[1] * e[1] + d[2] * e[2], d[0] * n[0] + d[1] * n[1] + d[2] * n[2]];
  }
  toLatLon(east, north, up = 0) {
    const [e, n, u] = this.B;
    const x = this.o[0] + east * e[0] + north * n[0] + up * u[0];
    const y = this.o[1] + east * e[1] + north * n[1] + up * u[1];
    const z = this.o[2] + east * e[2] + north * n[2] + up * u[2];
    const g = ecefToGeodetic(x, y, z);
    return [g[0], g[1]];
  }
}

// ------------------------------------------------------------ Web Mercator
export function latLonToPixel(lat, lon, zoom) {
  lat = Math.min(Math.max(lat, -85.05112878), 85.05112878);
  const n = TILE_SIZE * 2 ** zoom, lr = lat * RAD;
  return [(lon + 180) / 360 * n, (1 - Math.log(Math.tan(lr) + 1 / Math.cos(lr)) / Math.PI) / 2 * n];
}
export function latLonToTile(lat, lon, zoom) {
  const [x, y] = latLonToPixel(lat, lon, zoom), n = 2 ** zoom;
  return [Math.min(Math.max(Math.floor(x / TILE_SIZE), 0), n - 1), Math.min(Math.max(Math.floor(y / TILE_SIZE), 0), n - 1)];
}
export function tilesForBBox(b, zoom) {
  const [tx0, ty0] = latLonToTile(b.north, b.west, zoom), [tx1, ty1] = latLonToTile(b.south, b.east, zoom);
  return [tx0, ty0, tx1, ty1];
}
export const groundResolution = (lat, zoom) => 156543.03392804097 * Math.cos(lat * RAD) / 2 ** zoom;

// ----------------------------------------------------------------- grids
/** Bilinear sample of a row-major Float32Array grid (h x w) at fractional pixel (px=col, py=row). */
export function bilinear(arr, w, h, px, py) {
  px = Math.min(Math.max(px, 0), w - 1); py = Math.min(Math.max(py, 0), h - 1);
  const x0 = Math.min(Math.floor(px), Math.max(w - 2, 0)), y0 = Math.min(Math.floor(py), Math.max(h - 2, 0));
  const x1 = Math.min(x0 + 1, w - 1), y1 = Math.min(y0 + 1, h - 1), tx = px - x0, ty = py - y0;
  const a = arr[y0 * w + x0] * (1 - tx) + arr[y0 * w + x1] * tx;
  const b = arr[y1 * w + x0] * (1 - tx) + arr[y1 * w + x1] * tx;
  return a * (1 - ty) + b * ty;
}

export function gridShapeFor(b, resM, maxDim = 1024, minDim = 2) {
  let W = Math.round(b.widthM / resM) + 1, H = Math.round(b.heightM / resM) + 1;
  const s = Math.max(W, H) / maxDim;
  if (s > 1) { W = Math.round((W - 1) / s) + 1; H = Math.round((H - 1) / s) + 1; }
  return [Math.max(H, minDim), Math.max(W, minDim)];
}

/** Lat/lon of grid vertex (row r, col c); row 0 = north, col 0 = west. */
export const gridLat = (b, H, r) => b.north + (b.south - b.north) * (H > 1 ? r / (H - 1) : 0);
export const gridLon = (b, W, c) => b.west + (b.east - b.west) * (W > 1 ? c / (W - 1) : 0);

/** Fill NaN holes by iterative neighbour averaging. Mutates and returns the grid. */
export function fillNaNs(g, w, h) {
  let holes = 0;
  for (let i = 0; i < g.length; i++) if (Number.isNaN(g[i])) holes++;
  if (!holes) return g;
  if (holes === g.length) { g.fill(0); return g; }
  for (let it = 0; it < 512 && holes; it++) {
    const src = g.slice();
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const i = y * w + x;
      if (!Number.isNaN(src[i])) continue;
      let s = 0, n = 0;
      for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        const xx = Math.min(Math.max(x + dx, 0), w - 1), yy = Math.min(Math.max(y + dy, 0), h - 1), v = src[yy * w + xx];
        if (!Number.isNaN(v)) { s += v; n++; }
      }
      if (n) { g[i] = s / n; holes--; }
    }
  }
  if (holes) { let s = 0, n = 0; for (const v of g) if (!Number.isNaN(v)) { s += v; n++; } for (let i = 0; i < g.length; i++) if (Number.isNaN(g[i])) g[i] = n ? s / n : 0; }
  return g;
}

// ----------------------------------------------------------------- async
export const sleep = (ms, signal) => new Promise((res, rej) => {
  if (signal?.aborted) return rej(new Cancelled());
  const t = setTimeout(res, ms);
  signal?.addEventListener('abort', () => { clearTimeout(t); rej(new Cancelled()); }, { once: true });
});
export const yieldUI = () => new Promise(r => setTimeout(r, 0));
export function check(signal) { if (signal?.aborted) throw new Cancelled(); }

/** fetch with timeout, cancellation and readable errors. */
export async function fetchX(url, { signal, timeout = 60000, ...opt } = {}) {
  const ctl = new AbortController();
  const onAbort = () => ctl.abort();
  signal?.addEventListener('abort', onAbort, { once: true });
  const t = setTimeout(() => ctl.abort(), timeout);
  try {
    return await fetch(url, { ...opt, signal: ctl.signal });
  } catch (e) {
    if (signal?.aborted) throw new Cancelled();
    throw new Error(ctl.signal.aborted ? 'timed out' : 'network error or blocked');
  } finally { clearTimeout(t); signal?.removeEventListener('abort', onAbort); }
}

/** Run async jobs over items with limited concurrency. */
export async function pool(items, limit, fn) {
  let i = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (i < items.length) { const k = i++; await fn(items[k], k); }
  });
  await Promise.all(workers);
}

/** Seeded PRNG (mulberry32) with gaussian helper. */
export function rng(seed) {
  let s = typeof seed === 'string' ? [...seed].reduce((h, c) => Math.imul(h ^ c.charCodeAt(0), 2654435761) >>> 0, 1779033703) : seed >>> 0;
  const next = () => { s = (s + 0x6D2B79F5) >>> 0; let t = s; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  next.int = (a, b) => a + Math.floor(next() * (b - a + 1));
  next.normal = (sd = 1) => { const u = 1 - next(), v = next(); return sd * Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v); };
  return next;
}
