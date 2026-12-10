// Low-poly 3D trees placed at detected tree tops, sized to each tree's height and crown.
// Each tree gets a growth form (rounded broadleaf, spreading oak, pine, spruce/fir, columnar, palm,
// desert tree), picked from its lidar shape (crown width vs height) and the trees typical of the region.
// Forms are an informed guess: lidar and NAIP cannot tell species apart.
// Internal space: x = East, y = Up, z = -North (metres). Textures are painted in code (no image files).
import { rng as makeRng } from './util.js';

/** Tree style setting -> label. 'auto' picks the region from each tree's location. */
export const TREE_STYLES = {
  auto: 'Auto (trees typical of the area)',
  southeast: 'Southeast: live oak, pine, palm',
  eastern: 'Eastern / Midwest: maple, oak, spruce',
  western: 'West / mountains: fir, pine, broadleaf',
  southwest: 'Southwest / S. California: palm, desert trees, cypress',
  tropical: 'Tropical: palms, spreading broadleaf',
  simple: 'Simple shapes (ball + cone)',
};
export const TREE_FORMS = {
  round: 'rounded broadleaf (maple, elm, ash)', oak: 'spreading broadleaf (oak)', pine: 'pine (tall trunk, open crown)',
  spruce: 'spruce / fir (layered cone)', columnar: 'columnar (cypress, poplar)', palm: 'palm', desert: 'low spreading desert tree (mesquite, palo verde)',
  ball: 'simple ball', cone: 'simple cone',
};
const CATEGORY = { round: 'broadleaf', oak: 'broadleaf', desert: 'broadleaf', ball: 'broadleaf', pine: 'conifer', spruce: 'conifer', columnar: 'conifer', cone: 'conifer', palm: 'palm' };

/** Rough US tree region for a location. */
export function regionOf(lat, lon) {
  if (lat > 50) return 'western';                       // Alaska
  if (lon < -150 || lat < 24.4) return 'tropical';      // Hawaii, Florida Keys, Puerto Rico
  if (lat < 31.5 && lon > -98) return 'southeast';      // Florida, Gulf coast
  if (lat < 35 && lon > -82) return 'southeast';        // coastal Georgia / Carolinas
  if (lon > -100) return 'eastern';
  if (lat < 37.5 && lon > -118.5) return 'southwest';   // AZ, NM, W Texas, S Nevada, S California
  if (lat < 35) return 'southwest';
  return 'western';
}

function pick(rnd, opts) {
  const total = opts.reduce((s, o) => s + o[1], 0);
  let r = rnd() * total;
  for (const [f, w] of opts) if ((r -= w) <= 0) return f;
  return opts[opts.length - 1][0];
}

/** Growth form for one tree. Crown width / height comes from lidar; imagery-only heights are estimates, so only the region mix is used. */
export function chooseForm(t, region, rnd) {
  if (region === 'simple') return t.type === 'conifer' ? 'cone' : 'ball';
  const known = t.hSource === 'lidar', q = t.crown / t.h, h = t.h;
  const palmOK = h >= 3 && h <= 26;
  switch (region) {
    case 'southeast': {
      const palms = palmOK && t.lat < 30.6 ? 1 : 0;   // palms common from north Florida / Gulf coast south
      if (!known) return pick(rnd, [['oak', 0.35], ['round', 0.3], ['pine', 0.2], ['palm', 0.15 * palms]]);
      if (q < 0.2) return pick(rnd, [['pine', 0.55], ['palm', 0.45 * palms], ['spruce', 0.1]]);
      if (q < 0.3) return pick(rnd, [['pine', 0.4], ['palm', 0.35 * palms], ['round', 0.3]]);
      if (q > 0.42) return pick(rnd, [['oak', 0.8], ['round', 0.2]]);
      return pick(rnd, [['round', 0.45], ['oak', 0.35], ['pine', 0.15], ['palm', 0.15 * palms]]);
    }
    case 'western':
      if (!known) return pick(rnd, [['round', 0.4], ['pine', 0.3], ['spruce', 0.3]]);
      if (q < 0.25) return pick(rnd, [['spruce', 0.6], ['pine', 0.4]]);
      if (q > 0.45) return pick(rnd, [['oak', 0.5], ['round', 0.5]]);
      return pick(rnd, [['round', 0.55], ['pine', 0.3], ['spruce', 0.15]]);
    case 'southwest':
      if (!known) return pick(rnd, [['round', 0.35], ['desert', 0.35], ['palm', 0.2], ['columnar', 0.1]]);
      if (h < 7 && q > 0.3) return pick(rnd, [['desert', 0.7], ['round', 0.3]]);
      if (q < 0.22) return pick(rnd, [['palm', palmOK ? 0.6 : 0], ['columnar', 0.4]]);
      return pick(rnd, [['round', 0.45], ['desert', 0.3], ['palm', palmOK ? 0.25 : 0]]);
    case 'tropical':
      if (!known) return pick(rnd, [['palm', 0.4], ['round', 0.4], ['oak', 0.2]]);
      if (q < 0.3) return pick(rnd, [['palm', palmOK ? 0.7 : 0], ['round', 0.3]]);
      return pick(rnd, [['round', 0.5], ['oak', 0.3], ['palm', palmOK ? 0.2 : 0]]);
    default:   // eastern
      if (!known) return pick(rnd, [['round', 0.6], ['oak', 0.25], ['spruce', 0.15]]);
      if (q < 0.2) return pick(rnd, [['spruce', 0.6], ['pine', 0.4]]);
      if (q < 0.28) return pick(rnd, [['round', 0.5], ['pine', 0.3], ['spruce', 0.2]]);
      if (q > 0.45) return pick(rnd, [['oak', 0.6], ['round', 0.4]]);
      return pick(rnd, [['round', 0.7], ['oak', 0.2], ['columnar', 0.1]]);
  }
}

// ---------------------------------------------------------------- shapes
const ICO = (() => {
  const t = (1 + Math.sqrt(5)) / 2;
  const v = [[-1, t, 0], [1, t, 0], [-1, -t, 0], [1, -t, 0], [0, -1, t], [0, 1, t], [0, -1, -t], [0, 1, -t], [t, 0, -1], [t, 0, 1], [-t, 0, -1], [-t, 0, 1]]
    .map(p => { const l = Math.hypot(...p); return p.map(x => x / l); });
  const f = [[0, 11, 5], [0, 5, 1], [0, 1, 7], [0, 7, 10], [0, 10, 11], [1, 5, 9], [5, 11, 4], [11, 10, 2], [10, 7, 6], [7, 1, 8],
    [3, 9, 4], [3, 4, 2], [3, 2, 6], [3, 6, 8], [3, 8, 9], [4, 9, 5], [2, 4, 11], [6, 2, 10], [8, 6, 7], [9, 8, 1]];
  return { v, f };
})();
function icosphere(sub) {
  let { v, f } = { v: ICO.v.map(p => p.slice()), f: ICO.f.map(x => x.slice()) };
  for (let s = 0; s < sub; s++) {
    const mid = new Map(), nf = [];
    const m = (a, b) => {
      const k = a < b ? `${a},${b}` : `${b},${a}`;
      if (!mid.has(k)) { const p = v[a].map((x, i) => (x + v[b][i]) / 2), l = Math.hypot(...p); v.push(p.map(x => x / l)); mid.set(k, v.length - 1); }
      return mid.get(k);
    };
    for (const [a, b, c] of f) { const ab = m(a, b), bc = m(b, c), ca = m(c, a); nf.push([a, ab, ca], [b, bc, ab], [c, ca, bc], [ab, bc, ca]); }
    f = nf;
  }
  return { v, f };
}
const SPHERES = [icosphere(0), icosphere(1)];

/** Collects geometry for one material. */
class Part {
  constructor(name, material) { this.name = name; this.material = material; this.v = []; this.n = []; this.uv = []; this.f = []; }
  get count() { return this.v.length / 3; }
  add(x, y, z, nx, ny, nz, u, v) { this.v.push(x, y, z); this.n.push(nx, ny, nz); this.uv.push(u, v); return this.count - 1; }
  /** Triangle whose face points along (nx, ny, nz). */
  triN(a, b, c, nx, ny, nz) {
    const V = this.v, ax = V[a * 3], ay = V[a * 3 + 1], az = V[a * 3 + 2];
    const ux = V[b * 3] - ax, uy = V[b * 3 + 1] - ay, uz = V[b * 3 + 2] - az, wx = V[c * 3] - ax, wy = V[c * 3 + 1] - ay, wz = V[c * 3 + 2] - az;
    const fx = uy * wz - uz * wy, fy = uz * wx - ux * wz, fz = ux * wy - uy * wx;
    if (fx * nx + fy * ny + fz * nz < 0) this.f.push(a, c, b); else this.f.push(a, b, c);
  }
  /** Triangle facing away from (cx, cy, cz). */
  tri(a, b, c, cx, cy, cz) {
    const V = this.v;
    this.triN(a, b, c, (V[a * 3] + V[b * 3] + V[c * 3]) / 3 - cx, (V[a * 3 + 1] + V[b * 3 + 1] + V[c * 3 + 1]) / 3 - cy, (V[a * 3 + 2] + V[b * 3 + 2] + V[c * 3 + 2]) / 3 - cz);
  }
  done() { return { name: this.name, material: this.material, v: Float64Array.from(this.v), n: Float32Array.from(this.n), uv: Float64Array.from(this.uv), f: Uint32Array.from(this.f) }; }
}

/** Tapered cylinder from A to B (trunk, limb, palm stem). */
function limb(P, ax, ay, az, bx, by, bz, r0, r1, sides) {
  let dx = bx - ax, dy = by - ay, dz = bz - az;
  const len = Math.hypot(dx, dy, dz) || 1; dx /= len; dy /= len; dz /= len;
  const [qx, qy, qz] = Math.abs(dy) > 0.9 ? [1, 0, 0] : [0, 1, 0];
  let ux = dy * qz - dz * qy, uy = dz * qx - dx * qz, uz = dx * qy - dy * qx;
  const ul = Math.hypot(ux, uy, uz); ux /= ul; uy /= ul; uz /= ul;
  const wx = dy * uz - dz * uy, wy = dz * ux - dx * uz, wz = dx * uy - dy * ux;
  const ring = [];
  for (let k = 0; k <= sides; k++) {
    const a = k / sides * Math.PI * 2, c = Math.cos(a), s = Math.sin(a);
    const nx = c * ux + s * wx, ny = c * uy + s * wy, nz = c * uz + s * wz;
    ring.push([P.add(ax + r0 * nx, ay + r0 * ny, az + r0 * nz, nx, ny, nz, k / sides, 0), P.add(bx + r1 * nx, by + r1 * ny, bz + r1 * nz, nx, ny, nz, k / sides, len / 2), nx, ny, nz]);
  }
  for (let k = 0; k < sides; k++) {
    const [a, b, nx, ny, nz] = ring[k], [c, d, mx, my, mz] = ring[k + 1];
    P.triN(a, c, d, nx + mx, ny + my, nz + mz); P.triN(a, d, b, nx + mx, ny + my, nz + mz);
  }
}

/** Lumpy, flat-bottomed leaf mass. Its top is at most cy + 1.1 ry. */
function blob(P, x, cy, z, rx, ry, rnd, sub, rz = rx) {
  const S = SPHERES[sub], ids = S.v.map(([px, py, pz]) => {
    const j = 0.85 + 0.25 * rnd(), yb = py < 0 ? 0.6 : 1, l = Math.hypot(px, py * 0.8, pz) || 1;
    return P.add(x + px * rx * j, cy + py * ry * j * yb, z + pz * rz * j, px / l, py * 0.8 / l, pz / l,
      0.5 + Math.atan2(pz, px) / (2 * Math.PI), Math.acos(Math.max(-1, Math.min(1, py))) / Math.PI);
  });
  for (const [a, b, c] of S.f) P.tri(ids[a], ids[b], ids[c], x, cy, z);
}

/** One cone of branches; jag > 0 gives a star-shaped, drooping skirt like a spruce tier. */
function tier(P, x, y0, z, y1, r, sides, rot, droop = 0, jag = 0) {
  const tip = P.add(x, y1, z, 0, 1, 0, 0.5, 0), ring = [], slope = r / (y1 - y0), l = Math.hypot(1, slope);
  for (let k = 0; k <= sides; k++) {
    const a = rot + k / sides * Math.PI * 2, cx = Math.cos(a), sz = Math.sin(a), out = k % 2 === 0;
    const rr = out ? r : r * (1 - jag), yy = out ? y0 - droop : y0;
    ring.push(P.add(x + rr * cx, yy, z + rr * sz, cx / l, slope / l, sz / l, k / sides, 1));
  }
  const cy = y0 + (y1 - y0) * 0.3;
  for (let k = 0; k < sides; k++) P.tri(ring[k], ring[k + 1], tip, x, cy, z);
  const ctr = P.add(x, y0 + droop * 0.3, z, 0, -1, 0, 0.5, 0.5);   // underside, so the cone is closed
  for (let k = 0; k < sides; k++) P.triN(ctr, ring[k + 1], ring[k], 0, -1, 0);
}

/** Palm frond: a curved, V-folded leaf strip, built twice so both faces show. */
function frond(P, x, y, z, a, len, rise, n, rnd) {
  const dx = Math.cos(a), dz = Math.sin(a), sx = -dz, sz = dx, droop = 0.75 + 0.5 * rnd(), wmax = 0.32 + 0.14 * rnd();
  const rows = [];
  for (let i = 0; i <= n; i++) {
    const s = i / n, hd = len * s * 0.92, yo = len * (s * rise - droop * s * s);
    const w = wmax * Math.max(0.05, Math.sin(Math.PI * (0.12 + 0.88 * s))), fold = w * 0.35;
    const tx = dx * 0.92, ty = rise - 2 * droop * s, tz = dz * 0.92;          // tangent along the frond
    let nx = ty * sz, ny = tz * sx - tx * sz, nz = -ty * sx;                   // tangent x side
    if (ny < 0) { nx = -nx; ny = -ny; nz = -nz; }
    const nl = Math.hypot(nx, ny, nz) || 1;
    rows.push({ s, c: [x + dx * hd, y + yo, z + dz * hd], w, fold, n: [nx / nl, ny / nl, nz / nl] });
  }
  for (const side of [1, -1]) {
    const ids = rows.map(({ s, c, w, fold, n }) => {
      const [nx, ny, nz] = n.map(v => v * side);
      return [P.add(c[0] + sx * w, c[1] - fold, c[2] + sz * w, nx, ny, nz, 0, s), P.add(c[0], c[1], c[2], nx, ny, nz, 0.5, s),
        P.add(c[0] - sx * w, c[1] - fold, c[2] - sz * w, nx, ny, nz, 1, s)];
    });
    for (let i = 0; i < n; i++) {
      const [l0, c0, r0] = ids[i], [l1, c1, r1] = ids[i + 1], [nx, ny, nz] = rows[i].n.map(v => v * side);
      P.triN(l0, c0, c1, nx, ny, nz); P.triN(l0, c1, l1, nx, ny, nz); P.triN(c0, r0, r1, nx, ny, nz); P.triN(c0, r1, c1, nx, ny, nz);
    }
  }
}

// ----------------------------------------------------------------- forms
// Each gets { x, z, g (ground), h, cr (crown radius), tr (trunk radius), rnd, L (detail 0-2), part(material) }.
const FORMS = {
  round({ x, z, g, h, cr, tr, rnd, L, part }) {
    const bark = part('tree_bark'), leaf = part(rnd() < 0.5 ? 'tree_leaves_a' : 'tree_leaves_b');
    const ry = Math.max(1, Math.min(cr * 0.85, h * 0.4)), cy = g + h - ry * 1.1;
    limb(bark, x, g - 0.3, z, x, cy - ry * 0.2, z, tr, tr * 0.6, [4, 5, 6][L]);
    blob(leaf, x, cy - ry * 0.15, z, cr * 0.72, ry * 0.85, rnd, L === 2 ? 1 : 0);
    const nb = [2, 3, 5][L], a0 = rnd() * 6.3;
    for (let k = 0; k < nb; k++) {
      const a = a0 + k / nb * Math.PI * 2 + rnd() * 0.7, d = cr * (0.35 + 0.15 * rnd()), s = 0.45 + 0.15 * rnd();
      const bx = x + Math.cos(a) * d, bz = z + Math.sin(a) * d, rk = cr * s, ryk = ry * s * 1.1;
      const yk = Math.min(cy - ry * 0.3 + rnd() * ry * 0.5, g + h - ryk * 1.1);
      blob(leaf, bx, yk, bz, rk, ryk, rnd, 0);
      if (L) limb(bark, x, cy - ry * 0.7, z, x + (bx - x) * 0.6, yk - ryk * 0.3, z + (bz - z) * 0.6, tr * 0.45, tr * 0.2, 4);
    }
    if (L === 2) blob(leaf, x + (rnd() - 0.5) * cr * 0.3, g + h - ry * 0.55, z + (rnd() - 0.5) * cr * 0.3, cr * 0.42, ry * 0.5, rnd, 0);
  },

  oak({ x, z, g, h, cr, tr, rnd, L, part }) {   // live-oak style: short thick trunk, big limbs, wide lobed dome
    const bark = part('tree_bark'), leaf = part('tree_leaves_oak'), sides = [4, 5, 6][L];
    const ht = Math.max(1.2, h * 0.25);
    limb(bark, x, g - 0.3, z, x, g + ht, z, tr * 1.4, tr * 1.2, sides);
    const ry = Math.max(0.8, Math.min(h * 0.2, cr * 0.35)), yC = g + h * 0.66, m = L ? 4 + (rnd() < 0.5 ? 1 : 0) : 3, a0 = rnd() * 6.3;
    for (let k = 0; k < m; k++) {
      const a = a0 + k / m * Math.PI * 2 + rnd() * 0.6, d = cr * (0.4 + 0.15 * rnd()), bx = x + Math.cos(a) * d, bz = z + Math.sin(a) * d;
      const by = Math.min(yC + (rnd() - 0.5) * h * 0.1, g + h - ry * 1.1);
      limb(bark, x, g + ht - 0.2, z, x + (bx - x) * 0.8, by - ry * 0.5, z + (bz - z) * 0.8, tr * 0.9, tr * 0.35, Math.max(4, sides - 1));
      blob(leaf, bx, by, bz, cr * (0.42 + 0.1 * rnd()), ry, rnd, L === 2 ? 1 : 0, cr * (0.38 + 0.1 * rnd()));
    }
    for (let k = 0; k < [1, 2, 3][L]; k++) {
      const a = rnd() * 6.3, d = cr * 0.25 * rnd(), ryt = ry * 1.15;
      blob(leaf, x + Math.cos(a) * d, g + h - ryt * 1.1, z + Math.sin(a) * d, cr * 0.45, ryt, rnd, 0);
    }
  },

  pine({ x, z, g, h, cr, tr, rnd, L, part }) {   // southern / ponderosa pine: long bare trunk, clumped flat pads at the top
    const bark = part('tree_bark_pine'), leaf = part('tree_pine');
    const lean = rnd() * 6.3, la = h * 0.03 * rnd(), tx = x + Math.cos(lean) * la, tz = z + Math.sin(lean) * la, th = h * 0.9;
    limb(bark, x, g - 0.3, z, tx, g + th, tz, tr, tr * 0.35, [4, 5, 6][L]);
    const cb = g + h * (0.62 + 0.1 * rnd()), n = [2, 4, 5][L], pr = Math.max(1.3, cr * 0.62);
    for (let k = 0; k < n; k++) {
      const f = n === 1 ? 1 : k / (n - 1), rx = pr * (1 - 0.3 * f) * (0.8 + 0.4 * rnd()), ry = Math.max(0.7, rx * 0.6);
      const y = Math.max(cb + ry, Math.min(cb + (g + h - cb) * f, g + h - ry * 1.1));
      const a = rnd() * 6.3, d = k === n - 1 ? 0 : cr * (0.15 + 0.25 * rnd()) * (1 - f * 0.5), u = Math.min(1, (y - g) / th);
      const sx = x + (tx - x) * u, sz = z + (tz - z) * u, px = sx + Math.cos(a) * d, pz = sz + Math.sin(a) * d;
      blob(leaf, px, y, pz, rx, ry, rnd, 0);
      if (L && d > 0.3) limb(bark, sx, y - ry * 0.6, sz, px, y - ry * 0.2, pz, tr * 0.3, tr * 0.15, 4);
    }
  },

  spruce({ x, z, g, h, cr, tr, rnd, L, part }) {   // spruce / fir: dense layered cone with drooping, ragged tiers
    const bark = part('tree_bark_pine'), leaf = part('tree_conifer');
    limb(bark, x, g - 0.3, z, x, g + h * 0.4, z, tr, tr * 0.6, [4, 5, 6][L]);
    const T = [3, 5, 7][L], base = g + h * (0.08 + 0.06 * rnd()), step = (g + h - base) / (T + 1.2);
    for (let k = 0; k < T; k++) {
      const f = k / T, y0 = base + k * step, y1 = k === T - 1 ? g + h : y0 + step * 2.4;
      tier(leaf, x, y0, z, y1, Math.max(0.4, cr * (1 - 0.75 * f)), L ? 10 : 8, rnd() * Math.PI, step * 0.35, 0.3);
    }
  },

  columnar({ x, z, g, h, cr, tr, rnd, L, part }) {   // Italian cypress, Lombardy poplar, arborvitae
    const bark = part('tree_bark'), leaf = part('tree_conifer');
    limb(bark, x, g - 0.3, z, x, g + h * 0.3, z, tr * 0.8, tr * 0.5, 4);
    const rx = Math.max(0.6, Math.min(cr, h * 0.13)), n = [2, 3, 4][L], base = g + h * 0.06, ry = (g + h - base) / n * 0.8;
    for (let k = 0; k < n; k++) {
      const f = n === 1 ? 0 : k / (n - 1), y = base + ry + f * (g + h - ry * 1.1 - base - ry);
      blob(leaf, x + (rnd() - 0.5) * rx * 0.15, y, z + (rnd() - 0.5) * rx * 0.15, rx * (1 - 0.35 * f * f), ry, rnd, L === 2 ? 1 : 0);
    }
  },

  palm({ x, z, g, h, cr, rnd, L, part }) {
    const bark = part('tree_bark_palm'), fr = part('tree_palm');
    const lean = rnd() * 6.3, amt = h * (0.02 + 0.08 * rnd()), top = g + h - 1.2, tr = 0.16 + 0.005 * h, segs = L ? 4 : 2;
    let px = x, py = g - 0.3, pz = z;
    for (let s = 1; s <= segs; s++) {
      const f = s / segs, nx = x + Math.cos(lean) * amt * f * f, ny = g - 0.3 + (top - g + 0.3) * f, nz = z + Math.sin(lean) * amt * f * f;
      limb(bark, px, py, pz, nx, ny, nz, s === 1 ? tr * 1.25 : tr, tr, L ? 6 : 4);
      px = nx; py = ny; pz = nz;
    }
    blob(fr, px, top + 0.1, pz, 0.45, 0.55, rnd, 0);
    const F = [6, 9, 12][L], len = Math.max(2.2, Math.min(4.5, cr * 0.95)), a0 = rnd() * 6.3;
    for (let k = 0; k < F; k++)
      frond(fr, px, top + 0.3, pz, a0 + k / F * Math.PI * 2 + rnd() * 0.4, len * (0.85 + 0.3 * rnd()), 0.25 + 0.6 * rnd(), L ? 5 : 3, rnd);
  },

  desert({ x, z, g, h, cr, tr, rnd, L, part }) {   // mesquite / palo verde: several leaning stems, thin flat canopy
    const bark = part('tree_bark'), leaf = part('tree_leaves_dry');
    const ry = Math.max(0.4, Math.min(h * 0.16, cr * 0.3)), cy = g + h * 0.72, nt = L ? 3 : 2, a0 = rnd() * 6.3;
    for (let k = 0; k < nt; k++) {
      const a = a0 + k / nt * Math.PI * 2 + rnd() * 0.5, d = cr * 0.35;
      limb(bark, x + Math.cos(a) * 0.15, g - 0.3, z + Math.sin(a) * 0.15, x + Math.cos(a) * d, cy - ry * 0.5, z + Math.sin(a) * d, tr * 0.7, tr * 0.3, 4);
    }
    const m = [3, 4, 6][L];
    for (let k = 0; k < m; k++) {
      const a = rnd() * 6.3, d = k === 0 ? 0 : cr * (0.3 + 0.2 * rnd());
      blob(leaf, x + Math.cos(a) * d, Math.min(cy + (rnd() - 0.5) * ry, g + h - ry * 1.1), z + Math.sin(a) * d, cr * (0.4 + 0.1 * rnd()), ry, rnd, 0);
    }
  },

  ball({ x, z, g, h, cr, tr, rnd, L, part }) {   // the original simple shape
    const ry = Math.max(1, Math.min(cr * 0.9, h * 0.42)), cy = g + h - ry;
    limb(part('tree_bark'), x, g - 0.3, z, x, cy, z, tr, tr * 0.7, L ? 6 : 4);
    blob(part(rnd() < 0.5 ? 'tree_leaves_a' : 'tree_leaves_b'), x, cy, z, cr, ry, rnd, L ? 1 : 0);
  },

  cone({ x, z, g, h, cr, tr, rnd, L, part }) {
    limb(part('tree_bark'), x, g - 0.3, z, x, g + h * 0.35, z, tr, tr * 0.7, 4);
    const tiers = h > 8 ? 3 : 2, base = g + h * 0.18, step = (h - (base - g)) / (tiers + 0.6);
    for (let k = 0; k < tiers; k++) {
      const y0 = base + k * step, y1 = k === tiers - 1 ? g + h : y0 + step * 1.7;
      tier(part('tree_conifer'), x, y0, z, y1, cr * (1 - 0.28 * k), L ? 8 : 6, rnd() * Math.PI);
    }
  },
};

/**
 * trees: [{lat, lon, h, crown, type, hSource}], toEN(lat, lon) -> [e, n], elevAt(lat, lon) -> ground (m),
 * style: a TREE_STYLES key. Sets t.form and t.type on each tree. Returns mesh parts for one OBJ object.
 */
export function buildTrees(trees, toEN, elevAt, style = 'auto') {
  const L = trees.length <= 1500 ? 2 : trees.length <= 6000 ? 1 : 0;
  const parts = {}, part = m => (parts[m] ??= new Part(m.replace(/^tree_/, ''), m));
  trees.forEach((t, i) => {
    const rnd = makeRng(`tree-${i}-${t.lat.toFixed(6)}`), [e, n] = toEN(t.lat, t.lon), g = elevAt(t.lat, t.lon);
    t.form = chooseForm(t, style === 'auto' || !TREE_STYLES[style] ? regionOf(t.lat, t.lon) : style, rnd);
    t.type = CATEGORY[t.form];
    const h = t.h, wide = t.form === 'oak' || t.form === 'desert';
    const cr = Math.max(0.6, Math.min(t.crown, h * (wide ? 0.9 : 0.75))), tr = Math.min(0.6, Math.max(0.12, 0.08 + 0.022 * h));
    FORMS[t.form]({ x: e, z: -n, g, h, cr, tr, rnd, L, part });
  });
  return Object.values(parts).filter(p => p.f.length).map(p => p.done());
}

/** Count of trees per form, e.g. { oak: 12, pine: 30 }. */
export function formCounts(trees) {
  const c = {};
  for (const t of trees) if (t.form) c[t.form] = (c[t.form] || 0) + 1;
  return c;
}

// -------------------------------------------------------------- textures
function paint(size, seed, fn) {
  const cv = new OffscreenCanvas(size, size), ctx = cv.getContext('2d'), r = makeRng(seed);
  fn(ctx, r, size);
  return cv;
}
function leaves(base, light, dark, seed, { count = 900, elong = 0.6 } = {}) {
  return paint(256, seed, (ctx, r, S) => {
    ctx.fillStyle = `rgb(${base})`; ctx.fillRect(0, 0, S, S);
    for (let k = 0; k < count; k++) {   // leaf clusters: dark gaps, sunlit tufts
      const x = r() * S, y = r() * S, rad = 2 + r() * 7, c = r() < 0.45 ? dark : light, j = r.int(-14, 14);
      ctx.fillStyle = `rgba(${c.map(v => Math.max(0, Math.min(255, v + j))).join(',')},${0.35 + r() * 0.5})`;
      ctx.beginPath(); ctx.ellipse(x, y, rad, rad * (elong + r() * 0.6), r() * 3, 0, Math.PI * 2); ctx.fill();
    }
  });
}
function bark(base, seed, fn) {
  return paint(128, seed, (ctx, r, S) => { ctx.fillStyle = `rgb(${base})`; ctx.fillRect(0, 0, S, S); fn(ctx, r, S); });
}
/** Material name -> canvas. */
export function treeTextures() {
  return {
    tree_leaves_a: leaves([78, 112, 52], [126, 160, 74], [38, 62, 30], 'leaves-a'),
    tree_leaves_b: leaves([92, 118, 58], [146, 168, 88], [48, 70, 36], 'leaves-b'),
    tree_leaves_oak: leaves([62, 84, 44], [104, 128, 70], [30, 46, 26], 'leaves-oak', { count: 1300, elong: 0.5 }),
    tree_leaves_dry: leaves([112, 120, 78], [158, 162, 112], [70, 76, 50], 'leaves-dry', { count: 1100 }),
    tree_conifer: leaves([44, 76, 52], [78, 112, 78], [22, 44, 30], 'conifer'),
    tree_pine: leaves([62, 92, 60], [104, 134, 88], [30, 52, 34], 'pine', { count: 1400, elong: 0.15 }),
    tree_palm: paint(256, 'palm', (ctx, r, S) => {   // u across the frond, v along it: midrib + slanted leaflets
      ctx.fillStyle = 'rgb(92,124,58)'; ctx.fillRect(0, 0, S, S);
      for (let y = -S; y < S * 2; y += 5) {
        const j = r.int(-18, 18);
        ctx.strokeStyle = `rgb(${120 + j},${150 + j},${72 + j})`; ctx.lineWidth = 1.5 + r() * 1.5;
        ctx.beginPath(); ctx.moveTo(S / 2, y); ctx.lineTo(0, y + S * 0.35); ctx.moveTo(S / 2, y); ctx.lineTo(S, y + S * 0.35); ctx.stroke();
      }
      ctx.fillStyle = 'rgb(150,140,90)'; ctx.fillRect(S / 2 - 3, 0, 6, S);
    }),
    tree_bark: bark([96, 78, 62], 'bark', (ctx, r, S) => {
      for (let k = 0; k < 160; k++) { const j = r.int(-26, 18); ctx.fillStyle = `rgb(${96 + j},${78 + j},${62 + j})`; ctx.fillRect(r() * S, 0, 1 + r() * 3, S); }
    }),
    tree_bark_pine: bark([112, 72, 52], 'bark-pine', (ctx, r, S) => {   // reddish plates with dark furrows
      for (let k = 0; k < 70; k++) {
        const j = r.int(-20, 20);
        ctx.fillStyle = `rgb(${128 + j},${84 + j},${60 + j})`; ctx.fillRect(r() * S, r() * S, 8 + r() * 14, 14 + r() * 24);
      }
      ctx.fillStyle = 'rgba(40,28,22,0.7)';
      for (let k = 0; k < 40; k++) ctx.fillRect(r() * S, 0, 1 + r() * 2, S);
    }),
    tree_bark_palm: bark([132, 124, 110], 'bark-palm', (ctx, r, S) => {   // grey with leaf-scar rings
      for (let y = 0; y < S; y += 6 + r.int(0, 4)) { ctx.fillStyle = `rgba(80,72,62,${0.4 + r() * 0.4})`; ctx.fillRect(0, y, S, 2); }
      for (let k = 0; k < 120; k++) { const j = r.int(-16, 16); ctx.fillStyle = `rgba(${140 + j},${132 + j},${118 + j},0.5)`; ctx.fillRect(r() * S, r() * S, 3, 1); }
    }),
  };
}
