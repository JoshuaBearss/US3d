// Extraction pipeline, run entirely in the browser.
// Phase 0 Fetch elevation | 1 Build terrain mesh | 2 Satellite texture
// Phase 3 Buildings       | 4 Export OBJ + MTL    | 5 Package ZIP
import * as bld from './buildings.js';
import * as fc from './facades.js';
import * as sp from './stateplane.js';
import { fetchElevation } from './elevation.js';
import { fetchTexture, grayPlaceholder } from './texture.js';
import { Frame, TerrainSampler, buildTerrainMesh, buildTerrainMeshClipped } from './mesh.js';
import { ZipWriter, buildMetadata, mtlText, readmeText, writeObj, VERSION } from './exporter.js';
import { BBox, Cancelled, check, fillNaNs, yieldUI } from './util.js';

export const MAX_SIDE_M = 10000;
const short = e => String(e && e.message || e).slice(0, 160);
const pad = n => String(n).padStart(2, '0');

/**
 * params: { bounds: {s, w, n, e}, polygon?: [[lon, lat], ...] (drawn shape; bounds is its bounding box), elevZoom, layers, crs: 'spcs'|'enu'|'enu_nw', spcsCode, textureSize }
 * onEvent({phase, pct, detail, level}); signal: AbortSignal. Resolves with the result object.
 */
export async function runExtraction(params, onEvent, signal) {
  const t0 = performance.now();
  const progress = phase => (pct, detail, level = 'info') => onEvent({ phase, pct: Math.round(pct * 10) / 10, detail, level });
  const shape = params.polygon && params.polygon.length >= 3 ? params.polygon : null;
  const b = shape ? { s: Math.min(...shape.map(q => q[1])), n: Math.max(...shape.map(q => q[1])), w: Math.min(...shape.map(q => q[0])), e: Math.max(...shape.map(q => q[0])) } : params.bounds;
  const bbox = new BBox(Math.min(b.s, b.n), Math.min(b.w, b.e), Math.max(b.s, b.n), Math.max(b.w, b.e));
  if (bbox.widthM < 10 || bbox.heightM < 10) throw new Error('Area is too small (minimum 33 ft per side)');
  if (bbox.widthM > MAX_SIDE_M || bbox.heightM > MAX_SIDE_M) throw new Error('Area is too large (maximum 32,808 ft per side)');
  const layers = params.layers || 'both', crs = params.crs || 'spcs';
  const texSize = (params.textureSize || 4096) >= 4096 ? 4096 : 2048;
  const [clat, clon] = bbox.center, d = new Date();
  const filename = `usgs3d_${clat.toFixed(5)}_${clon.toFixed(5)}_${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;

  let frame, spcs = null;
  if (crs === 'spcs') {
    await sp.loadZones();
    let code = params.spcsCode;
    if (!code) {
      const z = sp.suggest(clat, clon);
      if (!z) throw new Error('This area is outside every NAD83 State Plane zone; choose Local ENU output');
      code = z.code;
    }
    frame = new Frame(bbox, 'enu');            // build in local metres, convert on export
    spcs = new sp.SPCSOutput(code, frame.refLat, frame.refLon);
  } else frame = new Frame(bbox, crs);

  // ---------------- Phase 0: elevation ----------------
  let p = progress(0);
  p(1, `Area ${Math.round(bbox.widthM * 3.28084).toLocaleString()} x ${Math.round(bbox.heightM * 3.28084).toLocaleString()} ft - fetching elevation...`);
  const elev = await fetchElevation(bbox, params.elevZoom || 14, p, signal);
  const { W, H } = elev, grid = fillNaNs(elev.grid, W, H);
  let eMin = Infinity, eMax = -Infinity;
  for (const v of grid) { if (v < eMin) eMin = v; if (v > eMax) eMax = v; }
  check(signal);

  // ---------------- Phase 1: terrain mesh ----------------
  p = progress(1);
  p(10, `Building ${W}x${H} terrain grid...`);
  await yieldUI();
  const terrain = shape ? buildTerrainMeshClipped(grid, W, H, frame, shape) : buildTerrainMesh(grid, W, H, frame);
  if (!terrain) throw new Error('The drawn shape is too small or narrow to contain any terrain');
  if (shape) {   // elevation range of the shape itself, not its bounding box
    eMin = Infinity; eMax = -Infinity;
    for (let i = 1; i < terrain.v.length; i += 3) { const z = terrain.v[i]; if (z < eMin) eMin = z; if (z > eMax) eMax = z; }
  }
  const sampler = new TerrainSampler(grid, W, H, bbox);
  p(100, `Terrain mesh built${shape ? ` (cut to the ${shape.length}-point shape)` : ''}: ${W}x${H} vertices, ${(terrain.f.length / 3).toLocaleString()} triangles, elev ${(eMin * 3.28084).toFixed(1)}..${(eMax * 3.28084).toFixed(1)} ft`);
  check(signal);

  // ---------------- Phase 2: texture ----------------
  p = progress(2);
  let texMeta = null, satCanvas;
  try {
    const tex = await fetchTexture(bbox, texSize, p, signal);
    satCanvas = tex.canvas;
    texMeta = { zoom: tex.zoom, tiles: tex.tiles, failed_tiles: tex.failed, size_px: [tex.canvas.width, tex.canvas.height], native_px: tex.nativePx };
  } catch (e) {
    if (e instanceof Cancelled) throw e;
    p(100, `Satellite texture failed (${short(e)}); using grey placeholder`, 'error');
    satCanvas = grayPlaceholder(1024);
  }
  check(signal);

  // ---------------- Phase 3: buildings ----------------
  p = progress(3);
  const buildingObjs = [], buildingInfo = [], typeCounts = {}, kinds = new Set(), facadeCanvases = {};
  if (layers === 'both' || layers === 'buildings') {
    let footprints = [];
    try { footprints = await bld.fetchBuildings(bbox, p, signal, shape); }
    catch (e) { if (e instanceof Cancelled) throw e; p(100, `Overpass unavailable (${short(e)}); continuing without buildings`, 'warn'); }
    if (footprints.length) {
      p(60, `Classifying and extruding ${footprints.length} building footprint(s)...`);
      const toEN = (lat, lon) => frame.toEN(lat, lon), elevAt = (lat, lon) => sampler.elevation(lat, lon), uvAt = (lat, lon) => sampler.uv(lat, lon);
      for (let i = 0; i < footprints.length; i++) {
        const fp = footprints[i];
        let res = null;
        try { res = bld.extrudeBuilding(fp, toEN, elevAt, uvAt); } catch (e) { console.warn('building', fp.id, e); }
        if (res) {
          const mk = res.materialKind, parts = [];
          kinds.add(mk);
          if (res.wallsGround) parts.push({ name: 'walls_ground', material: `facade_${mk}_ground`, ...res.wallsGround });
          if (res.wallsUpper) parts.push({ name: 'walls_upper', material: `facade_${mk}_upper`, ...res.wallsUpper });
          if (res.gable) parts.push({ name: 'gables', material: `facade_${mk}_ground`, ...res.gable });
          parts.push({ name: 'roof', material: 'terrain_mat', ...res.roof });
          const name = `building_${res.kind}_${fp.id}`;
          buildingObjs.push([name, parts]);
          typeCounts[res.kind] = (typeCounts[res.kind] || 0) + 1;
          buildingInfo.push({ object: name, osm_id: fp.id, name: fp.tags.name ?? null, osm_building: fp.tags.building ?? null,
            type: res.kind, facade: mk, height_m: Math.round(res.height * 100) / 100, height_source: res.heightSource,
            floors: res.floors, roof: res.roofShape, footprint_m2: res.areaM2,
            lat: Math.round(res.centroid[1] * 1e7) / 1e7, lon: Math.round(res.centroid[0] * 1e7) / 1e7 });
        }
        if (i % 25 === 0 || i === footprints.length - 1) { p(60 + 30 * (i + 1) / footprints.length, `Extruded ${i + 1}/${footprints.length} buildings`); await yieldUI(); check(signal); }
      }
      const tc = Object.entries(typeCounts).sort((a, b) => b[1] - a[1]);
      if (tc.length) p(92, 'Building types: ' + tc.map(([k, v]) => `${fc.KIND_LABEL[k]} ${v}`).join(', '));
      for (const k of [...kinds].sort()) for (const part of ['ground', 'upper']) { facadeCanvases[`facade_${k}_${part}`] = fc.draw(k, part); await yieldUI(); }
    }
    p(100, `${buildingObjs.length} building(s) extruded with ${kinds.size} facade style(s)`);
  } else p(100, 'Buildings not requested (terrain only)');
  check(signal);

  // ---------------- Phase 4: export ----------------
  p = progress(4);
  const objects = [];
  if (layers === 'both' || layers === 'terrain') objects.push(['terrain', [terrain]]);
  objects.push(...buildingObjs);
  if (!objects.length) throw new Error('nothing to export (no terrain requested and no buildings found)');
  const root = `${filename}/`, zip = new ZipWriter();
  const header = [
    `US 3D Terrain Extractor ${VERSION} (web) - generated ${new Date().toISOString().slice(0, 19)}`,
    `AOI SW ${bbox.south.toFixed(7)},${bbox.west.toFixed(7)}  NE ${bbox.north.toFixed(7)},${bbox.east.toFixed(7)}${shape ? ` (bounding box of a ${shape.length}-point drawn shape)` : ''}`,
    ...(spcs ? [
      `CRS: ${spcs.zone.name} [${spcs.code}]`,
      `Units: ${spcs.zone.unit_label}. Axes: X=Easting, Y=Northing, Z=Elevation (Z-up).`,
      'Z values are source DEM heights (NAVD88 for USGS 3DEP) converted to the same feet.',
    ] : [
      `CRS: Local ENU meters, origin ${frame.refLat.toFixed(7)},${frame.refLon.toFixed(7)} alt 0 (${frame.describe()})`,
      'Axes: X=East, Y=Up (elevation), Z=South (-North). WGS84 ellipsoid.',
    ]),
    `Elevation: ${elev.source}`,
    'Imagery: (c) Esri, Maxar, Earthstar Geographics, and the GIS User Community',
    'Buildings: (c) OpenStreetMap contributors, ODbL 1.0',
  ];
  p(5, `Writing ${filename}.obj (${objects.length} object(s))...`);
  const counts = await writeObj(zip.stream(`${root}${filename}.obj`), `${filename}.mtl`, objects, header,
    (k, n) => p(5 + 85 * k / n, `Writing OBJ objects ${k}/${n}`), spcs);
  check(signal);
  const facadeMats = Object.fromEntries(Object.keys(facadeCanvases).map(k => [k, `textures/${k}.png`]));
  zip.text(`${root}${filename}.mtl`, mtlText(facadeMats));
  if (spcs) zip.text(`${root}${filename}.prj`, spcs.zone.wkt);
  const stats = { terrainGrid: `${W}x${H}`, buildingCount: buildingObjs.length, totalVertices: counts.vertices, totalFaces: counts.faces, elevMin: Math.round(eMin * 100) / 100, elevMax: Math.round(eMax * 100) / 100 };
  const meta = buildMetadata({ frame, filename, elev, tex: texMeta, stats, layers, boundsXYZ: counts.bounds, spcs });
  meta.aoi.shape = shape ? {
    type: 'polygon', note: 'Terrain is cut to this outline; buildings are kept whole or cut at it.',
    vertices_lon_lat: shape.map(([lon, lat]) => [Math.round(lon * 1e7) / 1e7, Math.round(lat * 1e7) / 1e7]),
    ...(spcs ? { vertices_state_plane_ft: shape.map(([lon, lat]) => { const [x, y] = sp.toSpcs(spcs.code, lat, lon); return [Math.round(x * 100) / 100, Math.round(y * 100) / 100]; }) } : {}),
  } : { type: 'rectangle' };
  meta.building_types = Object.fromEntries(Object.entries(typeCounts).sort().map(([k, v]) => [fc.KIND_LABEL[k], v]));
  meta.buildings = buildingInfo;
  zip.text(`${root}georef_metadata.json`, JSON.stringify(meta, null, 2));
  zip.text(`${root}README.md`, readmeText(filename, meta));
  p(100, `OBJ written: ${counts.vertices.toLocaleString()} vertices, ${counts.faces.toLocaleString()} faces`);

  // ---------------- Phase 5: package ----------------
  p = progress(5);
  p(10, 'Encoding textures and compressing ZIP...');
  const jpg = await satCanvas.convertToBlob({ type: 'image/jpeg', quality: 0.9 });
  zip.bytes(`${root}textures/texture_satellite.jpg`, new Uint8Array(await jpg.arrayBuffer()));
  for (const [k, c] of Object.entries(facadeCanvases)) {
    const png = await c.convertToBlob({ type: 'image/png' });
    zip.bytes(`${root}textures/${k}.png`, new Uint8Array(await png.arrayBuffer()));
  }
  const blob = zip.finish();
  p(100, `ZIP ready: ${(blob.size / 1e6).toFixed(1)} MB`);

  return {
    blob, filename: `${filename}.zip`, sizeMB: blob.size / 1e6, meshes: objects.length, verts: counts.vertices, faces: counts.faces,
    buildings: buildingObjs.length, buildingTypes: Object.fromEntries(Object.entries(typeCounts).map(([k, v]) => [fc.KIND_LABEL[k], v])),
    terrainGrid: `${W}x${H}`, elevationSource: elev.source, elapsedS: Math.round((performance.now() - t0) / 100) / 10,
    boundsXYZ: counts.bounds,
    crs: spcs ? { type: 'state_plane', code: spcs.code, name: spcs.zone.name, zone: spcs.zone.zone, units: 'ft' }
              : { type: crs, name: `Local ENU metres (${frame.describe()})`, units: 'm' },
    preview: { objects, satCanvas, facadeCanvases },
  };
}
