// Small 2-D polygon toolkit. A ring is an array of [x, y] points without the closing duplicate;
// a polygon is [outerRing, ...holeRings].

export function signedArea(ring) {
  // Relative to the first vertex: raw lon x lat products would cancel catastrophically for small rings.
  let s = 0;
  const [ox, oy] = ring[0] || [0, 0];
  for (let i = 0, n = ring.length; i < n; i++) {
    const a = ring[i], b = ring[(i + 1) % n];
    s += (a[0] - ox) * (b[1] - oy) - (b[0] - ox) * (a[1] - oy);
  }
  return s / 2;
}
export const polyArea = poly => Math.abs(signedArea(poly[0])) - poly.slice(1).reduce((s, r) => s + Math.abs(signedArea(r)), 0);

/** Exterior counter-clockwise, holes clockwise. */
export function orient(poly) {
  return poly.map((r, i) => ((signedArea(r) > 0) === (i === 0) ? r : r.slice().reverse()));
}

export function centroid(poly) {
  let cx = 0, cy = 0, a = 0;
  const [ox, oy] = poly[0][0];   // local origin for numerical stability
  for (const ring of orient(poly)) {
    for (let i = 0, n = ring.length; i < n; i++) {
      const px = ring[i][0] - ox, py = ring[i][1] - oy, qx = ring[(i + 1) % n][0] - ox, qy = ring[(i + 1) % n][1] - oy;
      const c = px * qy - qx * py;
      a += c; cx += (px + qx) * c; cy += (py + qy) * c;
    }
  }
  if (Math.abs(a) < 1e-30) { const r = poly[0]; return [r.reduce((s, p) => s + p[0], 0) / r.length, r.reduce((s, p) => s + p[1], 0) / r.length]; }
  return [ox + cx / (3 * a), oy + cy / (3 * a)];
}

export function pointInRing(pt, ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i], [xj, yj] = ring[j];
    if ((yi > pt[1]) !== (yj > pt[1]) && pt[0] < (xj - xi) * (pt[1] - yi) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}
export const pointInPoly = (pt, poly) => pointInRing(pt, poly[0]) && !poly.slice(1).some(h => pointInRing(pt, h));

export function bounds(ring) {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const [x, y] of ring) { if (x < x0) x0 = x; if (y < y0) y0 = y; if (x > x1) x1 = x; if (y > y1) y1 = y; }
  return [x0, y0, x1, y1];
}

/** Clip one ring to an axis-aligned rectangle (Sutherland-Hodgman). */
export function clipRingToRect(ring, [x0, y0, x1, y1]) {
  const edges = [
    [p => p[0] >= x0, (a, b) => [x0, a[1] + (b[1] - a[1]) * (x0 - a[0]) / (b[0] - a[0])]],
    [p => p[0] <= x1, (a, b) => [x1, a[1] + (b[1] - a[1]) * (x1 - a[0]) / (b[0] - a[0])]],
    [p => p[1] >= y0, (a, b) => [a[0] + (b[0] - a[0]) * (y0 - a[1]) / (b[1] - a[1]), y0]],
    [p => p[1] <= y1, (a, b) => [a[0] + (b[0] - a[0]) * (y1 - a[1]) / (b[1] - a[1]), y1]],
  ];
  let out = ring;
  for (const [inside, cut] of edges) {
    const inp = out; out = [];
    for (let i = 0; i < inp.length; i++) {
      const cur = inp[i], prev = inp[(i + inp.length - 1) % inp.length];
      if (inside(cur)) { if (!inside(prev)) out.push(cut(prev, cur)); out.push(cur); }
      else if (inside(prev)) out.push(cut(prev, cur));
    }
    if (!out.length) break;
  }
  return cleanRing(out);
}

/** Drop the closing duplicate and consecutive duplicates. */
export function cleanRing(ring, eps = 1e-12) {
  const out = [];
  for (const p of ring) {
    const q = out[out.length - 1];
    if (!q || Math.abs(p[0] - q[0]) > eps || Math.abs(p[1] - q[1]) > eps) out.push([p[0], p[1]]);
  }
  while (out.length > 1 && Math.abs(out[0][0] - out[out.length - 1][0]) <= eps && Math.abs(out[0][1] - out[out.length - 1][1]) <= eps) out.pop();
  return out;
}

/** Join open way geometries (arrays of points) into closed rings by matching end points. */
export function assembleRings(lines) {
  const key = p => `${p[0].toFixed(9)},${p[1].toFixed(9)}`;
  const pending = lines.filter(l => l.length >= 2).map(l => l.slice());
  const rings = [];
  while (pending.length) {
    let cur = pending.shift();
    let guard = 0;
    while (key(cur[0]) !== key(cur[cur.length - 1]) && guard++ < 10000) {
      const end = key(cur[cur.length - 1]);
      const i = pending.findIndex(l => key(l[0]) === end || key(l[l.length - 1]) === end);
      if (i < 0) break;
      const l = pending.splice(i, 1)[0];
      cur = cur.concat((key(l[0]) === end ? l : l.slice().reverse()).slice(1));
    }
    if (key(cur[0]) === key(cur[cur.length - 1])) {
      const r = cleanRing(cur);
      if (r.length >= 3) rings.push(r);
    }
  }
  return rings;
}

function convexHull(pts) {
  const p = pts.slice().sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  if (p.length < 3) return p;
  const cross = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const lo = [], up = [];
  for (const q of p) { while (lo.length >= 2 && cross(lo[lo.length - 2], lo[lo.length - 1], q) <= 0) lo.pop(); lo.push(q); }
  for (const q of p.slice().reverse()) { while (up.length >= 2 && cross(up[up.length - 2], up[up.length - 1], q) <= 0) up.pop(); up.push(q); }
  return lo.slice(0, -1).concat(up.slice(0, -1));
}

/** Minimum-area rotated rectangle of a point set: 4 corners. */
export function minRotatedRect(pts) {
  const h = convexHull(pts);
  let best = null;
  for (let i = 0; i < h.length; i++) {
    const a = h[i], b = h[(i + 1) % h.length], len = Math.hypot(b[0] - a[0], b[1] - a[1]);
    if (len < 1e-12) continue;
    const u = [(b[0] - a[0]) / len, (b[1] - a[1]) / len], v = [-u[1], u[0]];
    let u0 = Infinity, u1 = -Infinity, v0 = Infinity, v1 = -Infinity;
    for (const q of h) {
      const pu = q[0] * u[0] + q[1] * u[1], pv = q[0] * v[0] + q[1] * v[1];
      u0 = Math.min(u0, pu); u1 = Math.max(u1, pu); v0 = Math.min(v0, pv); v1 = Math.max(v1, pv);
    }
    const area = (u1 - u0) * (v1 - v0);
    if (!best || area < best[0]) best = [area, u, v, u0, u1, v0, v1];
  }
  if (!best) return null;
  const [, u, v, u0, u1, v0, v1] = best;
  const P = (s, t) => [s * u[0] + t * v[0], s * u[1] + t * v[1]];
  return [P(u0, v0), P(u1, v0), P(u1, v1), P(u0, v1)];
}
