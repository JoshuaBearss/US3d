// NAD83(2011) State Plane zones in feet (data/zones.json, generated from the EPSG database),
// zone suggestion and WGS84 <-> State Plane transforms via proj4js.
// WGS84 and NAD83(2011) are treated as coincident (they differ by ~1-2 m in the conterminous US).
import { proj4 } from './libs.js';
import { ENU } from './util.js';

const US_FT = 1200 / 3937, INTL_FT = 0.3048;
let ZONES = null, BY_CODE = new Map();
const convs = new Map();

export async function loadZones(url = 'data/zones.json') {
  if (ZONES) return ZONES;
  const r = await fetch(url);
  if (!r.ok) throw new Error(`zones.json: HTTP ${r.status}`);
  ZONES = await r.json();
  for (const z of ZONES) BY_CODE.set(z.code, z);
  return ZONES;
}
export const zones = () => ZONES || [];
export function zoneInfo(code) {
  const z = BY_CODE.get(code);
  if (!z) throw new Error(`unknown State Plane zone ${code}`);
  return z;
}
export const feetPerMetre = code => 1 / (zoneInfo(code).unit === 'ft' ? INTL_FT : US_FT);

function conv(code) {
  if (!convs.has(code)) convs.set(code, proj4('EPSG:4326', zoneInfo(code).proj4));
  return convs.get(code);
}
/** [easting, northing] in zone feet. */
export const toSpcs = (code, lat, lon) => conv(code).forward([lon, lat]);
/** [lat, lon] from zone feet. */
export function toLatLon(code, easting, northing) {
  const [lon, lat] = conv(code).inverse([easting, northing]);
  return [lat, lon];
}

/** Best-guess zone: the preferred zone whose bounding box the point is deepest inside. */
export function suggest(lat, lon) {
  let best = null;
  const k = Math.cos(lat * Math.PI / 180);
  for (const z of zones()) {
    const b = z.bounds;
    if (!b || !z.preferred || !(b[0] <= lon && lon <= b[2] && b[1] <= lat && lat <= b[3])) continue;
    const depth = Math.min((lon - b[0]) * k, (b[2] - lon) * k, lat - b[1], b[3] - lat);
    if (!best || depth > best[0]) best = [depth, z];
  }
  return best ? best[1] : null;
}

/** Maps internal OBJ space (local ENU metres, Y-up: x=E, y=Up, z=-N) to State Plane:
 *  X = easting ft, Y = northing ft, Z = elevation ft (Z-up). */
export class SPCSOutput {
  constructor(code, refLat, refLon) {
    this.code = code; this.zone = zoneInfo(code); this.k = feetPerMetre(code);
    this.enu = new ENU(refLat, refLon); this.c = conv(code);
    const p0 = this.en(0, 0), pe = this.en(1, 0), pn = this.en(0, 1);
    const J = [[pe[0] - p0[0], pn[0] - p0[0]], [pe[1] - p0[1], pn[1] - p0[1]]];
    const det = Math.abs(J[0][0] * J[1][1] - J[0][1] * J[1][0]), s = Math.sqrt(det);
    this.R = [[J[0][0] / s, J[0][1] / s], [J[1][0] / s, J[1][1] / s]];
    this.convergenceDeg = Math.atan2(J[0][1], J[1][1]) * 180 / Math.PI;
    this.scaleFactor = s / this.k;
  }
  en(east, north) {
    const [lat, lon] = this.enu.toLatLon(east, north);
    return this.c.forward([lon, lat]);
  }
  /** v: flat array [x, y, z, ...] in internal space -> new Float64Array in State Plane feet. */
  xform(v) {
    const out = new Float64Array(v.length);
    for (let i = 0; i < v.length; i += 3) {
      const p = this.en(v[i], -v[i + 2]);
      out[i] = p[0]; out[i + 1] = p[1]; out[i + 2] = v[i + 1] * this.k;
    }
    return out;
  }
  nform(n) {
    const out = new Float32Array(n.length), R = this.R;
    for (let i = 0; i < n.length; i += 3) {
      const e = n[i], no = -n[i + 2];
      const x = R[0][0] * e + R[0][1] * no, y = R[1][0] * e + R[1][1] * no, z = n[i + 1];
      const l = Math.hypot(x, y, z) || 1;
      out[i] = x / l; out[i + 1] = y / l; out[i + 2] = z / l;
    }
    return out;
  }
}
