// Pitched roofs (hipped / gabled / pyramidal). Work in the footprint's minimum-rotated-rectangle
// frame, decompose near-rectilinear footprints into a few overlapping maximal rectangles and put a
// hip or gable roof on each; overlapping wings intersect like real L/T-shaped roofs.
import { minRotatedRect, pointInPoly, polyArea, bounds } from './geom.js';

const OVERHANG = 0.4, SNAP_TOL = 0.6, MAX_GRID = 14, MAX_RECTS = 8;
export const MAX_AREA = 3000;
const DEFAULT_SHAPE = { house: 'hipped', shed: 'gabled', church: 'gabled' };
const DEFAULT_PITCH = { hipped: 23, gabled: 25, pyramidal: 25 };
const KIND_PITCH = { shed: 18, church: 35 };
const TAG_SHAPES = { hipped: 'hipped', hip: 'hipped', 'half-hipped': 'hipped', pyramidal: 'pyramidal', gabled: 'gabled',
  gable: 'gabled', saltbox: 'gabled', side_hipped: 'hipped' };
const GABLE_UV = [[0.004, 0.74], [0.024, 0.74], [0.014, 0.83]];   // plain-wall patch of the ground facade

function cluster(vals, tol) {
  const s = vals.slice().sort((a, b) => a - b), groups = [];
  let cur = [s[0]];
  for (const x of s.slice(1)) {
    if (x - cur[cur.length - 1] <= tol) cur.push(x);
    else { groups.push(cur.reduce((a, b) => a + b) / cur.length); cur = [x]; }
  }
  groups.push(cur.reduce((a, b) => a + b) / cur.length);
  return groups;
}

function rectCover(poly) {
  const pts = poly.flat();
  const xs = cluster(pts.map(p => p[0]), SNAP_TOL), ys = cluster(pts.map(p => p[1]), SNAP_TOL);
  if (xs.length < 2 || ys.length < 2 || xs.length > MAX_GRID || ys.length > MAX_GRID) return null;
  const nx = xs.length - 1, ny = ys.length - 1;
  const inside = [], cw = [];
  let covered = 0;
  for (let i = 0; i < nx; i++) {
    inside.push([]); cw.push([]);
    for (let j = 0; j < ny; j++) {
      inside[i][j] = pointInPoly([(xs[i] + xs[i + 1]) / 2, (ys[j] + ys[j + 1]) / 2], poly);
      cw[i][j] = (xs[i + 1] - xs[i]) * (ys[j + 1] - ys[j]);
      if (inside[i][j]) covered += cw[i][j];
    }
  }
  const area = polyArea(poly);
  if (covered <= 0 || Math.abs(covered - area) / area > 0.12) return null;
  const cands = [];
  for (let i0 = 0; i0 < nx; i0++) for (let i1 = i0; i1 < nx; i1++) for (let j0 = 0; j0 < ny; j0++) for (let j1 = j0; j1 < ny; j1++) {
    let all = true, a = 0;
    for (let i = i0; i <= i1 && all; i++) for (let j = j0; j <= j1; j++) { if (!inside[i][j]) { all = false; break; } a += cw[i][j]; }
    if (all) cands.push([i0, i1, j0, j1, a]);
  }
  const unc = inside.map(r => r.slice()), rects = [];
  const anyUnc = () => unc.some(r => r.some(Boolean));
  while (anyUnc()) {
    let best = null, key = null;
    for (const c of cands) {
      let nw = 0;
      for (let i = c[0]; i <= c[1]; i++) for (let j = c[2]; j <= c[3]; j++) if (unc[i][j]) nw += cw[i][j];
      if (nw > 0 && (!key || nw + c[4] > key[0] || (nw + c[4] === key[0] && c[4] > key[1]))) { best = c; key = [nw + c[4], c[4]]; }
    }
    if (!best || rects.length >= MAX_RECTS) return null;
    const [i0, i1, j0, j1] = best;
    for (let i = i0; i <= i1; i++) for (let j = j0; j <= j1; j++) unc[i][j] = false;
    rects.push([xs[i0], xs[i1 + 1], ys[j0], ys[j1 + 1]]);
  }
  return rects;
}

/** ringsEN: [outer, ...holes] in east/north metres. Returns a roof plan or null (flat roof). */
export function planRoof(ringsEN, kind, tags, area) {
  const tagShape = String(tags['roof:shape'] || '').toLowerCase();
  let shape;
  if (tagShape) shape = TAG_SHAPES[tagShape];
  else { shape = DEFAULT_SHAPE[kind]; if (shape && area > MAX_AREA) shape = null; }
  if (!shape) return null;
  let pitch = parseFloat(String(tags['roof:angle'] || '').split(/\s+/)[0]);
  if (!Number.isFinite(pitch)) pitch = KIND_PITCH[kind] ?? DEFAULT_PITCH[shape];
  pitch = Math.min(Math.max(pitch, 8), 60);

  const mrr = minRotatedRect(ringsEN[0]);
  if (!mrr) return null;
  let k = 0, kl = -1;
  for (let i = 0; i < 4; i++) {
    const a = mrr[i], b = mrr[(i + 1) % 4], l = Math.hypot(b[0] - a[0], b[1] - a[1]);
    if (l > kl) { kl = l; k = i; }
  }
  const o = mrr[k], e = mrr[(k + 1) % 4];
  const u = [(e[0] - o[0]) / kl, (e[1] - o[1]) / kl], v = [-u[1], u[0]];
  const local = ring => ring.map(p => [(p[0] - o[0]) * u[0] + (p[1] - o[1]) * u[1], (p[0] - o[0]) * v[0] + (p[1] - o[1]) * v[1]]);
  const lp = ringsEN.map(local);
  let rects = rectCover(lp);
  if (!rects) {
    const [minx, miny, maxx, maxy] = bounds(lp[0]);
    if (polyArea(lp) / Math.max((maxx - minx) * (maxy - miny), 1e-6) < 0.8) return null;
    rects = [[minx, maxx, miny, maxy]];
  }
  rects = rects.filter(r => Math.min(r[1] - r[0], r[3] - r[2]) > 0.8);
  if (!rects.length) return null;
  const t = Math.tan(pitch * Math.PI / 180);
  const rise = Math.max(...rects.map(r => Math.min(r[1] - r[0], r[3] - r[2]) / 2 * t));
  return { shape: shape === 'pyramidal' ? 'hipped' : shape, tan: t, origin: o, u, v, rects, maxRise: rise };
}

/** Returns { roof, gable } parts ({v, n, uv, f}), gable may be null. */
export function buildRoof(plan, eaveY, enToLL, texUV) {
  const o = OVERHANG, t = plan.tan, ye = eaveY - o * t;
  const roofTris = [], roofWant = [], gableTris = [];
  for (let [x0, x1, y0, y1] of plan.rects) {
    const swap = (x1 - x0) < (y1 - y0);
    if (swap) [x0, x1, y0, y1] = [y0, y1, x0, x1];
    const X0 = x0 - o, X1 = x1 + o, Y0 = y0 - o, Y1 = y1 + o, b = (Y1 - Y0) / 2, yc = (Y0 + Y1) / 2, yr = ye + b * t;
    const P = (x, y, h) => (swap ? [y, x, h] : [x, y, h]);
    let faces;
    if (plan.shape === 'hipped') {
      const ra = X0 + b, rb = X1 - b;
      faces = [
        [P(X0, Y0, ye), P(X1, Y0, ye), P(rb, yc, yr), P(ra, yc, yr)],
        [P(X1, Y1, ye), P(X0, Y1, ye), P(ra, yc, yr), P(rb, yc, yr)],
        [P(X0, Y1, ye), P(X0, Y0, ye), P(ra, yc, yr)],
        [P(X1, Y0, ye), P(X1, Y1, ye), P(rb, yc, yr)],
      ];
    } else {
      faces = [
        [P(X0, Y0, ye), P(X1, Y0, ye), P(X1, yc, yr), P(X0, yc, yr)],
        [P(X1, Y1, ye), P(X0, Y1, ye), P(X0, yc, yr), P(X1, yc, yr)],
      ];
      const yrWall = eaveY + (y1 - y0) / 2 * t;
      for (const [xg, sgn] of [[x0, -1], [x1, 1]]) {
        const out = P(sgn, 0, 0);
        gableTris.push([[P(xg, y0, eaveY), P(xg, y1, eaveY), P(xg, (y0 + y1) / 2, yrWall)], [out[0], out[1]]]);
      }
    }
    for (const f of faces) {
      const tris = f.length === 3 ? [f] : [[f[0], f[1], f[2]], [f[0], f[2], f[3]]];
      for (const tri of tris) { roofTris.push(tri); roofWant.push([0, 1, 0]); }
    }
    const s = [P(X0, Y0, ye), P(X1, Y0, ye), P(X1, Y1, ye), P(X0, Y1, ye)];
    for (const tri of [[s[0], s[1], s[2]], [s[0], s[2], s[3]]]) { roofTris.push(tri); roofWant.push([0, -1, 0]); }
  }

  const toObj = p => {   // local [x, y, h] -> [obj xyz], [east, north]
    const en = [plan.origin[0] + p[0] * plan.u[0] + p[1] * plan.v[0], plan.origin[1] + p[0] * plan.u[1] + p[1] * plan.v[1]];
    return [[en[0], p[2], -en[1]], en];
  };
  const build = (tris, wants, uvFn) => {
    const V = [], N = [], UV = [];
    tris.forEach((tri, i) => {
      let pts = tri.map(toObj);
      const [a, b, c] = pts.map(q => q[0]);
      const ux = b[0] - a[0], uy = b[1] - a[1], uz = b[2] - a[2], wx = c[0] - a[0], wy = c[1] - a[1], wz = c[2] - a[2];
      let n = [uy * wz - uz * wy, uz * wx - ux * wz, ux * wy - uy * wx];
      const len = Math.hypot(...n);
      if (len <= 1e-6) return;                       // pyramids: zero-length ridge
      const w = wants[i];
      if (n[0] * w[0] + n[1] * w[1] + n[2] * w[2] < 0) { pts = [pts[0], pts[2], pts[1]]; n = n.map(x => -x); }
      n = n.map(x => x / len);
      pts.forEach((q, j) => { V.push(...q[0]); N.push(...n); UV.push(...uvFn(q[1], j)); });
    });
    const nv = V.length / 3;
    return { v: Float64Array.from(V), n: Float32Array.from(N), uv: Float64Array.from(UV), f: Uint32Array.from({ length: nv }, (_, i) => i) };
  };
  const roof = build(roofTris, roofWant, en => texUV(...enToLL(en[0], en[1])));
  let gable = null;
  if (gableTris.length) {
    const wants = gableTris.map(([, [ou, ov]]) => {
      const d = [ou * plan.u[0] + ov * plan.v[0], ou * plan.u[1] + ov * plan.v[1]];
      return [d[0], 0, -d[1]];
    });
    gable = build(gableTris.map(g => g[0]), wants, (en, j) => [GABLE_UV[j][0], 1 - GABLE_UV[j][1]]);
  }
  return { roof, gable };
}
