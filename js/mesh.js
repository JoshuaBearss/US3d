// Terrain mesh and the local ENU frame used by all geometry.
// Internal space (OBJ Y-up, right-handed): x = East (m), y = Up (m), z = -North (m).
// A mesh part: { name, material, v: Float64Array xyz, n: Float32Array xyz, uv: Float64Array (u, v_image), f: Uint32Array }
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
