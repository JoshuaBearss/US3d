// OpenStreetMap buildings via Overpass, extruded to 3D meshes in local ENU.
import { earcut, polygonClipping } from './libs.js';
import * as fc from './facades.js';
import { planRoof, buildRoof } from './roofs.js';
import { assembleRings, bounds, centroid, cleanRing, clipRingToRect, orient, pointInRing, polyArea, signedArea } from './geom.js';
import { Cancelled, check, fetchX, sleep } from './util.js';

const DEFAULT_EAVE = { house: 3.0, shed: 2.6, church: 7.0 };
const KEEP_WHOLE_M2 = 1500;
const MIRRORS = [
  'https://overpass-api.de/api/interpreter',
  'https://z.overpass-api.de/api/interpreter',
  'https://lz4.overpass-api.de/api/interpreter',
  'https://overpass.private.coffee/api/interpreter',
];
const ROUNDS = 3;

// --------------------------------------------------------------- fetch
/** aoiRing (optional): [[lon, lat], ...] drawn shape; buildings are then kept or cut against it instead of the bbox. */
export async function fetchBuildings(bbox, emit, signal, aoiRing = null) {
  const { south: s, west: w, north: n, east: e } = bbox;
  const query = `[out:json][timeout:60];
(
  way["building"](${s},${w},${n},${e});
  relation["building"]["type"="multipolygon"](${s},${w},${n},${e});
);
out body;>;out skel qt;`;
  let data = null;
  const attempts = [];
  for (let r = 0; r < ROUNDS; r++) for (const url of MIRRORS) attempts.push([r, url]);
  for (let i = 0; i < attempts.length && !data; i++) {
    check(signal);
    const [rnd, url] = attempts[i], host = url.split('/')[2];
    if (rnd > 0 && url === MIRRORS[0]) { emit(5 + 40 * i / attempts.length, `All mirrors busy; retrying in ${8 * rnd}s...`, 'warn'); await sleep(8000 * rnd, signal); }
    emit(5 + 40 * i / attempts.length, `Querying Overpass (${host})...`);
    try {
      const r = await fetchX(url, { signal, timeout: 100000, method: 'POST', body: new URLSearchParams({ data: query }) });
      const text = await r.text();
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      if (!text.trimStart().startsWith('{')) {
        const m = text.match(/<strong[^>]*>Error<\/strong>:\s*([\s\S]*?)<\/p>/i);
        throw new Error(m ? m[1].replace(/<[^>]+>/g, '').trim().slice(0, 100) : 'non-JSON response');
      }
      const js = JSON.parse(text);
      if (/error/i.test(js.remark || '') && !(js.elements || []).length) throw new Error(js.remark.slice(0, 120));
      data = js;
    } catch (ex) {
      if (ex instanceof Cancelled) throw ex;
      emit(5 + 40 * (i + 1) / attempts.length, `Overpass mirror ${host} failed (${String(ex.message).slice(0, 90)})`, 'warn');
    }
  }
  if (!data) throw new Error('all Overpass mirrors failed');
  emit(50, `Overpass returned ${data.elements.length} elements; parsing...`);
  return parseOSM(data, bbox, aoiRing);
}

export function parseOSM(data, bbox, aoiRing = null) {
  const nodes = new Map(), ways = new Map(), rels = [];
  for (const el of data.elements || []) {
    if (el.type === 'node') nodes.set(el.id, [el.lon, el.lat]);
    else if (el.type === 'way') ways.set(el.id, el);
    else if (el.type === 'relation') rels.push(el);
  }
  const aoi = [bbox.west, bbox.south, bbox.east, bbox.north];
  const shape = aoiRing ? cleanRing(aoiRing) : null;
  const inAoi = shape ? p => pointInRing(p, shape)
    : p => p[0] >= aoi[0] && p[0] <= aoi[2] && p[1] >= aoi[1] && p[1] <= aoi[3];
  const close = r => [...r, r[0]];
  // Cut a footprint at the AOI edge; a drawn shape can split it into several pieces.
  const cut = poly => shape
    ? polygonClipping.intersection(poly.map(close), [close(shape)]).map(pp => pp.map(r => cleanRing(r)).filter((r, i) => i === 0 || r.length >= 3))
    : [poly.map(r => clipRingToRect(r, aoi)).filter((r, i) => i === 0 || r.length >= 3)];
  const latC = (bbox.south + bbox.north) / 2, m2PerDeg2 = 111320 ** 2 * Math.cos(latC * Math.PI / 180);
  const out = [];
  const add = (id, tags, polys) => {
    const kept = [];
    for (const poly of polys) {
      if (poly[0].length < 3) continue;
      let pieces = [poly];
      if (!poly[0].every(inAoi)) {
        if (polyArea(poly) * m2PerDeg2 < KEEP_WHOLE_M2) {
          // Small building on the edge (e.g. a house): keep it whole if its centre is inside, else drop it.
          if (!inAoi(centroid(poly))) continue;
        } else pieces = cut(poly);   // large: cut at the edge
      }
      for (const p of pieces) if (p.length && p[0].length >= 3 && polyArea(p) >= 1e-11) kept.push(orient(p));
    }
    kept.forEach((p, k) => out.push({ id: kept.length === 1 ? id : `${id}_${k}`, tags, polygon: p }));
  };
  const wayCoords = w => (w.nodes || []).filter(n => nodes.has(n)).map(n => nodes.get(n));

  for (const rel of rels) {
    const tags = rel.tags || {};
    if ((tags.building ?? 'no') === 'no') continue;
    const outers = [], inners = [];
    for (const m of rel.members || []) {
      if (m.type !== 'way' || !ways.has(m.ref)) continue;
      const c = wayCoords(ways.get(m.ref));
      if (c.length >= 2) (m.role === 'inner' ? inners : outers).push(c);
    }
    const oRings = assembleRings(outers), iRings = assembleRings(inners);
    const polys = oRings.map(o => [o, ...iRings.filter(h => pointInRing(h[0], o))]);
    if (polys.length) add(`r${rel.id}`, tags, polys);
  }
  for (const [wid, way] of ways) {
    const tags = way.tags || {};
    if (!('building' in tags) || tags.building === 'no') continue;
    const ids = way.nodes || [];
    if (ids.length < 4 || ids[0] !== ids[ids.length - 1]) continue;
    const ring = cleanRing(wayCoords(way));
    if (ring.length < 3) continue;
    add(`w${wid}`, tags, [[ring]]);
  }
  return out;
}

// -------------------------------------------------------------- height
export function parseLength(value) {
  if (value == null) return null;
  const v = String(value).split(';')[0].trim().toLowerCase().replace(',', '.');
  const m = v.match(/^\s*(\d+(?:\.\d+)?)\s*'\s*(?:(\d+(?:\.\d+)?)\s*")?/);
  if (m) return parseFloat(m[1]) * 0.3048 + parseFloat(m[2] || 0) * 0.0254;   // 40'  or  10'6"
  const n = v.match(/[-+]?\d*\.?\d+/);
  if (!n) return null;
  let x = parseFloat(n[0]);
  if (v.includes('ft') || v.includes('feet')) x *= 0.3048;
  return x > 0 ? x : null;
}

export function tagHeight(tags) {
  const h = parseLength(tags.height) || parseLength(tags['building:height']);
  if (h != null) return [h, 'OSM height tag'];
  const lv = parseLength(tags['building:levels']);
  if (lv) return [(lv + (parseLength(tags['roof:levels']) || 0)) * fc.FLOOR_H + 0.6, 'OSM building:levels'];
  return [null, 'default for type'];
}

// ----------------------------------------------------------- extrusion
function fixWinding(v, f, want) {   // want: [x,y,z] or function(faceIndex) -> [x,y,z]
  for (let t = 0; t < f.length; t += 3) {
    const a = f[t] * 3, b = f[t + 1] * 3, c = f[t + 2] * 3;
    const ux = v[b] - v[a], uy = v[b + 1] - v[a + 1], uz = v[b + 2] - v[a + 2];
    const wx = v[c] - v[a], wy = v[c + 1] - v[a + 1], wz = v[c + 2] - v[a + 2];
    const n = [uy * wz - uz * wy, uz * wx - ux * wz, ux * wy - uy * wx];
    const w = typeof want === 'function' ? want(t / 3) : want;
    if (n[0] * w[0] + n[1] * w[1] + n[2] * w[2] < 0) { const tmp = f[t + 1]; f[t + 1] = f[t + 2]; f[t + 2] = tmp; }
  }
  return f;
}

/** Vertical wall quads between y0 and y1 for every ring edge. u runs along each ring (one texture
 *  repeat = COLS bays); OBJ v goes v0 -> v1 (0 = texture bottom). */
function wallBand(ringsEN, y0, y1, v0, v1) {
  if (y1 - y0 < 0.05) return null;
  const V = [], N = [], UV = [], F = [];
  const span = fc.CELL_W * fc.COLS;
  for (const ring of ringsEN) {
    let cum = 0;
    for (let i = 0; i < ring.length; i++) {
      const p0 = ring[i], p1 = ring[(i + 1) % ring.length], dx = p1[0] - p0[0], dy = p1[1] - p0[1], seg = Math.hypot(dx, dy);
      if (seg <= 1e-3) continue;
      const out = [dy / seg, -dx / seg], nrm = [out[0], 0, -out[1]];   // outward = right of edge (CCW outer, CW holes)
      const base = V.length / 3, u0 = cum / span, u1 = (cum + seg) / span;
      V.push(p0[0], y0, -p0[1], p1[0], y0, -p1[1], p1[0], y1, -p1[1], p0[0], y1, -p0[1]);
      for (let k = 0; k < 4; k++) N.push(...nrm);
      // image-space v (exporter writes 1 - v): pre-flip so the OBJ v equals v0 / v1.
      UV.push(u0, 1 - v0, u1, 1 - v0, u1, 1 - v1, u0, 1 - v1);
      F.push(base, base + 1, base + 2, base, base + 2, base + 3);
      cum += seg;
    }
  }
  if (!V.length) return null;
  const v = Float64Array.from(V), n = Float32Array.from(N), f = Uint32Array.from(F);
  fixWinding(v, f, t => [n[f[t * 3] * 3], n[f[t * 3] * 3 + 1], n[f[t * 3] * 3 + 2]]);
  return { v, n, uv: Float64Array.from(UV), f };
}

function merge(parts) {
  const nv = parts.reduce((s, p) => s + p.v.length / 3, 0), nf = parts.reduce((s, p) => s + p.f.length, 0);
  const v = new Float64Array(nv * 3), n = new Float32Array(nv * 3), uv = new Float64Array(nv * 2), f = new Uint32Array(nf);
  let ov = 0, of = 0;
  for (const p of parts) {
    v.set(p.v, ov * 3); n.set(p.n, ov * 3); uv.set(p.uv, ov * 2);
    for (let i = 0; i < p.f.length; i++) f[of + i] = p.f[i] + ov;
    ov += p.v.length / 3; of += p.f.length;
  }
  return { v, n, uv, f };
}

/** Affine EN -> (lat, lon) least-squares fit over the footprint (exact enough within one building). */
function fitAffine(en, ll) {
  const M = [[0, 0, 0], [0, 0, 0], [0, 0, 0]], b1 = [0, 0, 0], b2 = [0, 0, 0];
  const cx = en.reduce((s, p) => s + p[0], 0) / en.length, cy = en.reduce((s, p) => s + p[1], 0) / en.length;
  en.forEach((p, i) => {
    const r = [p[0] - cx, p[1] - cy, 1];
    for (let a = 0; a < 3; a++) { for (let b = 0; b < 3; b++) M[a][b] += r[a] * r[b]; b1[a] += r[a] * ll[i][1]; b2[a] += r[a] * ll[i][0]; }
  });
  const solve = (A, y) => {   // 3x3 Cramer's rule
    const det = m => m[0][0] * (m[1][1] * m[2][2] - m[1][2] * m[2][1]) - m[0][1] * (m[1][0] * m[2][2] - m[1][2] * m[2][0]) + m[0][2] * (m[1][0] * m[2][1] - m[1][1] * m[2][0]);
    const d = det(A) || 1e-30;
    return [0, 1, 2].map(k => det(A.map((row, i) => row.map((x, j) => (j === k ? y[i] : x)))) / d);
  };
  const cl = solve(M, b1), co = solve(M, b2);
  return (e, n) => [cl[0] * (e - cx) + cl[1] * (n - cy) + cl[2], co[0] * (e - cx) + co[1] * (n - cy) + co[2]];
}

/** Classify one building and build its geometry. toEN(lat, lon) -> [e, n]; sampleElev(lat, lon); texUV(lat, lon) -> [u, v_image]. */
export function extrudeBuilding(b, toEN, sampleElev, texUV) {
  const tags = b.tags;
  const ringsLL = b.polygon.filter(r => r.length >= 3);   // [lon, lat]
  if (!ringsLL.length) return null;
  const ringsEN = ringsLL.map(r => r.map(([lon, lat]) => toEN(lat, lon)));
  const area = Math.abs(signedArea(ringsEN[0])) - ringsEN.slice(1).reduce((s, r) => s + Math.abs(signedArea(r)), 0);
  if (area < 4) return null;

  const [tagH, hSource] = tagHeight(tags);
  const kind = fc.classify(tags, area, tagH);
  let height = Math.min(Math.max(tagH ?? fc.DEFAULT_HEIGHT[kind], 2), 900);
  let minH = parseLength(tags.min_height);
  if (minH == null) { const ml = parseLength(tags['building:min_level']); minH = ml ? ml * fc.FLOOR_H : 0; }
  if (kind === 'canopy' && minH === 0) minH = Math.max(height - 0.8, 0);
  minH = Math.min(Math.max(minH, 0), height - 0.5);
  const baseMaterialKind = kind === 'house' ? fc.houseVariant(b.id) : kind;
  const look = fc.lookFromTags(tags, kind, baseMaterialKind);   // OSM building:material / building:colour
  const materialKind = look ? look.name : baseMaterialKind;

  const plan = minH === 0 ? planRoof(ringsEN, kind, tags, area) : null;
  let wallTopH = height;
  if (plan) {
    let eave;
    if (hSource === 'OSM height tag') eave = Math.max(2.4, tagH - plan.maxRise);
    else if (tagH != null) eave = Math.max(2.4, tagH - 0.3);
    else eave = Math.max(2.4, DEFAULT_EAVE[kind] ?? height - plan.maxRise);
    height = eave + plan.maxRise; wallTopH = eave;
  }

  const c = centroid(ringsLL);
  let ground = sampleElev(c[1], c[0]);
  for (const [lon, lat] of ringsLL[0]) ground = Math.min(ground, sampleElev(lat, lon));
  const baseY = ground + minH - (minH === 0 ? 0.5 : 0);   // sink 0.5 m so there are no gaps on slopes
  const topY = ground + wallTopH;

  const wallH = wallTopH - minH, nFloors = Math.max(1, Math.floor(wallH / fc.FLOOR_H + 0.25)), floorH = wallH / nFloors;
  let wallsGround = null, wallsUpper;
  if (minH === 0) {
    const gTop = ground + floorH;
    wallsGround = wallBand(ringsEN, baseY, gTop, 0, 1);
    wallsUpper = wallBand(ringsEN, gTop, topY, 0, (nFloors - 1) / fc.ROWS);
  } else wallsUpper = wallBand(ringsEN, baseY, topY, 0, nFloors / fc.ROWS);
  if (!wallsGround && !wallsUpper) return null;

  // Roof + floor, textured from the satellite image.
  const allEN = ringsEN.flat(), allLL = ringsLL.flat(), nv = allEN.length;
  const holes = [];
  let acc = 0;
  for (const r of ringsEN.slice(0, -1)) { acc += r.length; holes.push(acc); }
  const tris = Uint32Array.from(earcut(allEN.flat(), holes, 2));
  const ruv = new Float64Array(nv * 2);
  allLL.forEach(([lon, lat], i) => { const [u, v] = texUV(lat, lon); ruv[i * 2] = u; ruv[i * 2 + 1] = v; });
  const flat = (y, ny) => {
    const v = new Float64Array(nv * 3), n = new Float32Array(nv * 3);
    allEN.forEach(([e, no], i) => { v.set([e, y, -no], i * 3); n[i * 3 + 1] = ny; });
    return { v, n, uv: ruv, f: fixWinding(v, tris.slice(), [0, ny, 0]) };
  };
  const floor = flat(baseY, -1);
  let top, gable = null, roofShape = 'flat';
  if (plan) {
    const enToLL = fitAffine(allEN, allLL);
    ({ roof: top, gable } = buildRoof(plan, topY, enToLL, texUV));
    roofShape = plan.shape;
  } else top = flat(topY, 1);

  return {
    kind, materialKind, baseMaterialKind, look, wallsGround, wallsUpper, gable, roofShape, roof: merge([top, floor]),
    ground, height, heightSource: tagH != null ? hSource : 'default for type', minHeight: minH,
    floors: nFloors, areaM2: Math.round(area * 10) / 10, centroid: c,
  };
}
