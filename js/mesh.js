// Terrain mesh and the local ENU frame used by all geometry.
// Internal space (OBJ Y-up, right-handed): x = East (m), y = Up (m), z = -North (m).
// A mesh part: { name, material, v: Float64Array xyz, n: Float32Array xyz, uv: Float64Array (u, v_image), f: Uint32Array }
import { earcut, polygonClipping } from './libs.js';
import { cleanRing } from './geom.js';
import { ENU, bilinear, gridLat, gridLon } from './util.js';

export class Frame {
  constructor(bbox, mode) {
    this.bbox = bbox; this.mode = mode === 'enu_nw' ? 'enu_nw' : 'enu';
    [this.refLat, this.refLon] = this.mode === 'enu_nw' ? [bbox.north, bbox.west] : bbox.center;
    this.enu = new ENU(this.refLat, this.refLon);
  }
  toEN(lat, lon) { return this.enu.toEN(lat, lon); }
  describe() { return this.mode === 'enu' ? 'AOI centre' : 'AOI north-west corner'; }
}

export class TerrainSampler {
  constructor(grid, W, H, bbox) { Object.assign(this, { grid, W, H, bbox }); }
  rc(lat, lon) {
    const b = this.bbox;
    return [(b.north - lat) / (b.north - b.south) * (this.H - 1), (lon - b.west) / (b.east - b.west) * (this.W - 1)];
  }
  elevation(lat, lon) { const [r, c] = this.rc(lat, lon); return bilinear(this.grid, this.W, this.H, c, r); }
  uv(lat, lon) {
    const [r, c] = this.rc(lat, lon);
    return [Math.min(Math.max(c / (this.W - 1), 0), 1), Math.min(Math.max(r / (this.H - 1), 0), 1)];
  }
}

export function buildTerrainMesh(grid, W, H, frame) {
  const v = new Float64Array(W * H * 3), uv = new Float64Array(W * H * 2);
  for (let r = 0; r < H; r++) {
    const lat = gridLat(frame.bbox, H, r);
    for (let c = 0; c < W; c++) {
      const i = r * W + c, [e, n] = frame.toEN(lat, gridLon(frame.bbox, W, c));
      v[i * 3] = e; v[i * 3 + 1] = grid[i]; v[i * 3 + 2] = -n;
      uv[i * 2] = c / (W - 1); uv[i * 2 + 1] = r / (H - 1);
    }
  }
  const f = new Uint32Array((W - 1) * (H - 1) * 6);
  let k = 0;
  for (let r = 0; r < H - 1; r++) for (let c = 0; c < W - 1; c++) {
    const i00 = r * W + c, i01 = i00 + 1, i10 = i00 + W, i11 = i10 + 1;
    f[k++] = i00; f[k++] = i10; f[k++] = i01;
    f[k++] = i01; f[k++] = i10; f[k++] = i11;
  }
  return { name: 'terrain', material: 'terrain_mat', v, n: vertexNormals(v, f), uv, f };
}

/**
 * Terrain mesh cut exactly to a polygon (ringLL: [[lon, lat], ...], simple, no holes).
 * Cells fully inside keep the regular two triangles; cells the outline passes through are
 * intersected with the polygon and re-triangulated, so the edge follows the drawn shape and
 * shares vertices with its neighbours (no cracks). Returns null when nothing is inside.
 */
export function buildTerrainMeshClipped(grid, W, H, frame, ringLL) {
  const b = frame.bbox, sx = (W - 1) / (b.east - b.west), sy = (H - 1) / (b.north - b.south);
  const ring = cleanRing(ringLL.map(([lon, lat]) => [(lon - b.west) * sx, (b.north - lat) * sy]));
  if (ring.length < 3) return null;
  const n = ring.length, CW = W - 1, CH = H - 1;

  // 1. Which grid vertices are inside (scanline, same crossing rule as pointInRing).
  const inside = new Uint8Array(W * H);
  for (let r = 0; r < H; r++) {
    const xs = [];
    for (let i = 0; i < n; i++) {
      const [x1, y1] = ring[i], [x2, y2] = ring[(i + 1) % n];
      if ((y1 > r) !== (y2 > r)) xs.push(x1 + (r - y1) * (x2 - x1) / (y2 - y1));
    }
    xs.sort((a, c) => a - c);
    for (let k = 0; k + 1 < xs.length; k += 2) {
      const c0 = Math.max(0, Math.ceil(xs[k])), c1 = Math.min(W - 1, Math.floor(xs[k + 1]));
      for (let c = c0; c <= c1; c++) inside[r * W + c] = 1;
    }
  }

  // 2. Cells crossed by the outline (grid traversal of every edge) or with mixed corners.
  const edge = new Uint8Array(CW * CH);
  const mark = (cx, cy) => { if (cx >= 0 && cy >= 0 && cx < CW && cy < CH) edge[cy * CW + cx] = 1; };
  for (let i = 0; i < n; i++) {
    const [x0, y0] = ring[i], [x1, y1] = ring[(i + 1) % n], dx = x1 - x0, dy = y1 - y0;
    let cx = Math.floor(x0), cy = Math.floor(y0);
    const stx = Math.sign(dx), sty = Math.sign(dy);
    const tdx = dx ? Math.abs(1 / dx) : Infinity, tdy = dy ? Math.abs(1 / dy) : Infinity;
    let tmx = dx > 0 ? (cx + 1 - x0) / dx : dx < 0 ? (x0 - cx) / -dx : Infinity;
    let tmy = dy > 0 ? (cy + 1 - y0) / dy : dy < 0 ? (y0 - cy) / -dy : Infinity;
    mark(cx, cy);
    for (let guard = 0; Math.min(tmx, tmy) <= 1 && guard < 1e6; guard++) {
      if (Math.abs(tmx - tmy) < 1e-12) { mark(cx + stx, cy); mark(cx, cy + sty); cx += stx; cy += sty; tmx += tdx; tmy += tdy; }
      else if (tmx < tmy) { cx += stx; tmx += tdx; } else { cy += sty; tmy += tdy; }
      mark(cx, cy);
    }
  }
  for (let cy = 0; cy < CH; cy++) for (let cx = 0; cx < CW; cx++) {
    const i = cy * W + cx, s = inside[i] + inside[i + 1] + inside[i + W] + inside[i + W + 1];
    if (s > 0 && s < 4) edge[cy * CW + cx] = 1;
  }

  // 3. Triangles. Vertex ids: grid vertex r*W+c, or W*H+k for a new point on the outline.
  const tris = [], extra = [], extraIds = new Map();
  const vid = (x, y) => {
    const rx = Math.round(x), ry = Math.round(y);
    if (Math.abs(x - rx) < 1e-7 && Math.abs(y - ry) < 1e-7 && rx >= 0 && ry >= 0 && rx < W && ry < H) return ry * W + rx;
    const k = `${x.toFixed(7)},${y.toFixed(7)}`;
    let id = extraIds.get(k);
    if (id === undefined) { id = W * H + extra.length / 2; extra.push(x, y); extraIds.set(k, id); }
    return id;
  };
  // The outline is first cut to 32x32-cell blocks so each per-cell intersection stays small.
  const BLK = 32, blocks = new Map(), closed = [[...ring, ring[0]]];
  const square = (x0, y0, x1, y1) => [[[x0, y0], [x1, y0], [x1, y1], [x0, y1], [x0, y0]]];
  const blockPiece = (bx, by) => {
    const k = by * 100000 + bx;
    if (!blocks.has(k)) blocks.set(k, polygonClipping.intersection(closed, square(bx * BLK, by * BLK, Math.min((bx + 1) * BLK, CW), Math.min((by + 1) * BLK, CH))));
    return blocks.get(k);
  };
  for (let cy = 0; cy < CH; cy++) for (let cx = 0; cx < CW; cx++) {
    const i00 = cy * W + cx, i01 = i00 + 1, i10 = i00 + W, i11 = i10 + 1;
    if (!edge[cy * CW + cx]) {
      if (inside[i00]) tris.push(i00, i10, i01, i01, i10, i11);
      continue;
    }
    const piece = blockPiece(Math.floor(cx / BLK), Math.floor(cy / BLK));
    if (!piece.length) continue;
    for (const poly of polygonClipping.intersection(piece, square(cx, cy, cx + 1, cy + 1))) {
      const rings = poly.map(r => r.slice(0, -1)).filter(r => r.length >= 3);
      if (!rings.length) continue;
      const flat = [], holes = [], ids = [];
      rings.forEach((r, k) => { if (k) holes.push(flat.length / 2); for (const [x, y] of r) { flat.push(x, y); ids.push(vid(x, y)); } });
      const t = earcut(flat, holes.length ? holes : null);
      for (let j = 0; j < t.length; j++) tris.push(ids[t[j]]);
    }
  }
  if (!tris.length) return null;

  // 4. Compact the used vertices and build positions, UVs and faces (all facing up).
  const nAll = W * H + extra.length / 2, remap = new Int32Array(nAll).fill(-1), order = [];
  for (const id of tris) if (remap[id] < 0) { remap[id] = order.length; order.push(id); }
  const v = new Float64Array(order.length * 3), uv = new Float64Array(order.length * 2);
  order.forEach((id, k) => {
    let x, y, z;
    if (id < W * H) { x = id % W; y = (id - x) / W; z = grid[id]; }
    else { x = extra[(id - W * H) * 2]; y = extra[(id - W * H) * 2 + 1]; z = bilinear(grid, W, H, x, y); }
    const [e, nn] = frame.toEN(b.north - y / sy, b.west + x / sx);
    v[k * 3] = e; v[k * 3 + 1] = z; v[k * 3 + 2] = -nn;
    uv[k * 2] = x / (W - 1); uv[k * 2 + 1] = y / (H - 1);
  });
  const f = [];
  for (let t = 0; t < tris.length; t += 3) {
    let a = remap[tris[t]], c1 = remap[tris[t + 1]], c2 = remap[tris[t + 2]];
    const ux = v[c1 * 3] - v[a * 3], uz = v[c1 * 3 + 2] - v[a * 3 + 2], wx = v[c2 * 3] - v[a * 3], wz = v[c2 * 3 + 2] - v[a * 3 + 2];
    const ny = uz * wx - ux * wz;
    if (Math.abs(ny) < 1e-12) continue;                    // zero-area sliver
    if (ny < 0) [c1, c2] = [c2, c1];
    f.push(a, c1, c2);
  }
  const fa = Uint32Array.from(f);
  return { name: 'terrain', material: 'terrain_mat', v, n: vertexNormals(v, fa), uv, f: fa };
}

export function vertexNormals(v, f) {
  const vn = new Float64Array(v.length);
  for (let t = 0; t < f.length; t += 3) {
    const a = f[t] * 3, b = f[t + 1] * 3, c = f[t + 2] * 3;
    const ux = v[b] - v[a], uy = v[b + 1] - v[a + 1], uz = v[b + 2] - v[a + 2];
    const wx = v[c] - v[a], wy = v[c + 1] - v[a + 1], wz = v[c + 2] - v[a + 2];
    const nx = uy * wz - uz * wy, ny = uz * wx - ux * wz, nz = ux * wy - uy * wx;
    for (const i of [a, b, c]) { vn[i] += nx; vn[i + 1] += ny; vn[i + 2] += nz; }
  }
  const out = new Float32Array(v.length);
  for (let i = 0; i < v.length; i += 3) {
    const l = Math.hypot(vn[i], vn[i + 1], vn[i + 2]) || 1;
    out[i] = vn[i] / l; out[i + 1] = vn[i + 1] / l; out[i + 2] = vn[i + 2] / l;
  }
  return out;
}
