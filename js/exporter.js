// OBJ / MTL writer, georeference metadata and README, streamed into a ZIP (fflate).
import { fflate } from './libs.js';
import { llaToEcef, enuBasis, yieldUI } from './util.js';
import { toSpcs } from './stateplane.js';

export const VERSION = '1.0.0';
export const ATTRIBUTION = [
  'Terrain: U.S. Geological Survey (USGS) 3D Elevation Program, public domain',
  'Imagery: © Esri, Maxar, Earthstar Geographics, and the GIS User Community',
  'Buildings: © OpenStreetMap contributors, ODbL 1.0',
];
const enc = new TextEncoder();

export class ZipWriter {
  constructor() {
    this.chunks = [];
    this.zip = new fflate.Zip((err, data) => { if (err) throw err; this.chunks.push(data); });
  }
  text(path, s) { const f = new fflate.ZipDeflate(path, { level: 6 }); this.zip.add(f); f.push(enc.encode(s), true); }
  bytes(path, u8) { const f = new fflate.ZipPassThrough(path); this.zip.add(f); f.push(u8, true); }
  stream(path) {   // returns { write(str), end() } with ~1 MB buffering
    const f = new fflate.ZipDeflate(path, { level: 6 }); this.zip.add(f);
    let buf = [], len = 0;
    return {
      write(s) { buf.push(s); len += s.length; if (len > 1 << 20) { f.push(enc.encode(buf.join('')), false); buf = []; len = 0; } },
      end() { f.push(enc.encode(buf.join('')), true); },
    };
  }
  finish() { this.zip.end(); return new Blob(this.chunks, { type: 'application/zip' }); }
}

/** objects: [[objectName, [mesh parts]]]. output: optional SPCSOutput (xform / nform). */
export async function writeObj(out, mtlName, objects, header, progress, output) {
  out.write(header.map(l => `# ${l}\n`).join('') + `mtllib ${mtlName}\n`);
  let offset = 1, totalV = 0, totalF = 0;
  const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
  for (let k = 0; k < objects.length; k++) {
    const [oname, parts] = objects[k];
    out.write(`\no ${oname}\n`);
    for (const p of parts) {
      if (!p.v.length || !p.f.length) continue;
      const v = output ? output.xform(p.v) : p.v, n = output ? output.nform(p.n) : p.n;
      for (let i = 0; i < v.length; i++) { const a = i % 3; if (v[i] < lo[a]) lo[a] = v[i]; if (v[i] > hi[a]) hi[a] = v[i]; }
      const nv = p.v.length / 3, lines = [];
      for (let i = 0; i < nv; i++) lines.push(`v ${v[i * 3].toFixed(3)} ${v[i * 3 + 1].toFixed(3)} ${v[i * 3 + 2].toFixed(3)}\n`);
      for (let i = 0; i < nv; i++) lines.push(`vt ${p.uv[i * 2].toFixed(6)} ${(1 - p.uv[i * 2 + 1]).toFixed(6)}\n`);   // OBJ v = 0 at image bottom
      for (let i = 0; i < nv; i++) lines.push(`vn ${n[i * 3].toFixed(4)} ${n[i * 3 + 1].toFixed(4)} ${n[i * 3 + 2].toFixed(4)}\n`);
      lines.push(`g ${oname}_${p.name}\nusemtl ${p.material}\ns 1\n`);
      for (let t = 0; t < p.f.length; t += 3) {
        const a = p.f[t] + offset, b = p.f[t + 1] + offset, c = p.f[t + 2] + offset;
        lines.push(`f ${a}/${a}/${a} ${b}/${b}/${b} ${c}/${c}/${c}\n`);
      }
      out.write(lines.join(''));
      offset += nv; totalV += nv; totalF += p.f.length / 3;
    }
    if (k % 10 === 0 || k === objects.length - 1) { progress?.(k + 1, objects.length); await yieldUI(); }
  }
  out.end();
  return { vertices: totalV, faces: totalF, bounds: { min: lo.map(x => r(x, 3)), max: hi.map(x => r(x, 3)) } };
}

export function mtlText(facadeMats) {
  let s = '# US 3D Terrain Extractor materials\n\nnewmtl terrain_mat\nKa 1 1 1\nKd 1 1 1\nKs 0 0 0\nd 1\nillum 2\nmap_Kd textures/texture_satellite.jpg\n';
  for (const name of Object.keys(facadeMats).sort()) {
    const ks = name.includes('office_glass') ? '0.25 0.25 0.25' : '0.05 0.05 0.05';
    s += `\nnewmtl ${name}\nKa 1 1 1\nKd 1 1 1\nKs ${ks}\nd 1\nillum 2\nmap_Kd ${facadeMats[name]}\n`;
  }
  return s;
}

const r = (x, d) => Math.round(x * 10 ** d) / 10 ** d;

export function buildMetadata({ frame, filename, elev, tex, stats, layers, boundsXYZ, spcs }) {
  const b = frame.bbox, ecef = llaToEcef(frame.refLat, frame.refLon, 0), B = enuBasis(frame.refLat, frame.refLon);
  const meta = {
    generated: new Date().toISOString().replace(/\.\d+Z$/, 'Z'),
    generator: `US 3D Terrain Extractor ${VERSION} (web)`,
    files: { obj: `${filename}.obj`, mtl: `${filename}.mtl` },
    sources: {
      elevation: `${elev.source} (public domain)`,
      texture: tex ? `Esri World Imagery, zoom ${tex.zoom}` : 'none (placeholder)',
      buildings: layers !== 'terrain' ? 'OpenStreetMap via Overpass API (ODbL)' : 'not requested',
    },
    aoi: { sw: { lat: b.south, lon: b.west }, ne: { lat: b.north, lon: b.east }, width_m: r(b.widthM, 2), height_m: r(b.heightM, 2) },
    reference_origin: {
      lat: frame.refLat, lon: frame.refLon, alt_m: 0,
      description: `${frame.describe()}. All OBJ coordinates in ENU meters from this point.`,
      ecef_m: ecef.map(x => r(x, 3)),
      enu_to_ecef_rotation_columns_ENU: [0, 1, 2].map(i => B.map(col => r(col[i], 12))),
    },
    coordinate_system: {
      name: 'Local ENU' + (frame.mode === 'enu' ? ' (AOI centre origin)' : ' (NW corner origin)'),
      x_axis: 'East (meters)', y_axis: 'Up (meters, terrain elevation)', z_axis: 'South (meters, negated North)',
      units: 'meters', datum: 'WGS84 ellipsoid',
      vertical_datum_note: "Y values are the DEM's orthometric heights (NAVD88 for USGS 3DEP), not ellipsoidal heights; earth curvature is not applied (<0.1 m per km).",
      obj_axes: 'Y-up, right-handed (Blender import: Forward -Z, Up Y)',
      to_latlon: 'north = -z; ECEF = ecef_m + R @ [x, north, y]; then ECEF -> WGS84 geodetic',
    },
    elevation: { source: elev.source, grid_spacing_m: elev.resolutionM, detail: elev.detail, min_m: stats.elevMin, max_m: stats.elevMax },
    texture: tex,
    model_bounds_m: boundsXYZ,
    statistics: { terrain_grid: stats.terrainGrid, building_count: stats.buildingCount, total_vertices: stats.totalVertices, total_faces: stats.totalFaces },
    attribution: ATTRIBUTION,
  };
  if (spcs) {
    const z = spcs.zone, u = z.unit === 'ftUS' ? 'US survey foot' : 'international foot';
    meta.coordinate_system = {
      type: 'state_plane', name: z.name, code: z.code, derived_feet_version: z.derived, horizontal_datum: z.realization,
      units: u, x_axis: `Easting (${u})`, y_axis: `Northing (${u})`,
      z_axis: `Elevation (${u}); NAVD88 orthometric heights for USGS 3DEP`,
      obj_axes: 'Z-up, right-handed (Blender import: Forward Y, Up Z)', prj_file: `${filename}.prj`,
      grid_convergence_deg: r(spcs.convergenceDeg, 6), scale_factor_at_aoi_centre: r(spcs.scaleFactor, 8),
      datum_note: `Map imagery, OSM buildings and the DEM grid are WGS84-referenced; WGS84 and ${z.realization} are treated as coincident (differences of ~1-2 m in CONUS).`,
    };
    meta.files.prj = `${filename}.prj`;
    const pts = [[b.south, b.west], [b.south, b.east], [b.north, b.west], [b.north, b.east]].map(([la, lo]) => toSpcs(spcs.code, la, lo));
    const E = pts.map(p => p[0]), N = pts.map(p => p[1]);
    meta.aoi.state_plane_extent = { min_easting: r(Math.min(...E), 3), max_easting: r(Math.max(...E), 3), min_northing: r(Math.min(...N), 3), max_northing: r(Math.max(...N), 3) };
    meta.aoi.width_ft = r(b.widthM * spcs.k, 1); meta.aoi.height_ft = r(b.heightM * spcs.k, 1);
    meta.reference_origin.description = 'Internal ENU frame used while building the model; OBJ coordinates are State Plane (see coordinate_system).';
    delete meta.model_bounds_m; meta.model_bounds_ft = boundsXYZ;
    meta.elevation.min_ft = r(stats.elevMin * spcs.k, 2); meta.elevation.max_ft = r(stats.elevMax * spcs.k, 2);
  }
  return meta;
}

const num = (x, d) => x.toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });

function spcsSections(filename, meta) {
  const cs = meta.coordinate_system, ext = meta.aoi.state_plane_extent;
  return `## Coordinate system

**${cs.name}** (${cs.code}), units: **${cs.units}**, Z-up, right-handed:

* **X** = Easting, **Y** = Northing (State Plane grid coordinates)
* **Z** = Elevation in the same feet (NAVD88 orthometric for USGS 3DEP)

AOI extent: E ${num(ext.min_easting, 2)} - ${num(ext.max_easting, 2)}, N ${num(ext.min_northing, 2)} - ${num(ext.max_northing, 2)}.
\`${filename}.prj\` holds the CRS definition (ESRI WKT). Grid convergence at the AOI centre is
${cs.grid_convergence_deg.toFixed(4)} deg; combined scale factor ${cs.scale_factor_at_aoi_centre.toFixed(8)}.
${cs.datum_note}

## AutoCAD / Civil 3D

Coordinates are absolute State Plane feet and line up with survey/CAD data in the same zone.
Import the OBJ (e.g. Civil 3D *Import 3D model*, or convert with a mesh tool) with no
offset or scaling; set the drawing coordinate system to \`${cs.code}\`.

## ArcGIS Pro (3.x)

1. Run **Import 3D Files** (3D Analyst) on \`${filename}.obj\`.
2. Set *Spatial Reference* to \`${cs.name}\` (or use the .prj), leave **Y Is Up unchecked**
   (the model is Z-up), and no placement point - the model lands in place.

## QGIS (3.28+)

Set the project CRS to \`${cs.name}\`. In a 3D map view add a point at (0, 0) in that CRS and
give it a *3D Model* symbol pointing at \`${filename}.obj\` (altitude clamping: absolute). If the
model appears lying on its side, set the symbol rotation X to -90.

## Blender (3.x / 4.x)

1. **File -> Import -> Wavefront (.obj)**, set **Forward: Y, Up: Z**.
2. State Plane coordinates are large (hundreds of thousands of feet); Blender stores
   positions in 32-bit floats (~0.1 ft precision here) and the model sits far from the
   world origin. Select all and use *Object -> Set Origin -> Origin to Geometry*, then move
   it to the origin for comfortable editing (note the offset if you need to re-export).
3. One unit = one foot.
`;
}

function enuSections(filename, meta) {
  const o = meta.reference_origin;
  return `## Coordinate system

Local East-North-Up in **meters**, Y-up, right-handed:

* **X** = East of the origin
* **Y** = Up (terrain elevation in meters; NAVD88 orthometric for USGS 3DEP)
* **Z** = South of the origin (negated North)

The origin is lat ${o.lat.toFixed(7)}, lon ${o.lon.toFixed(7)}, altitude 0. To get back to
geographic coordinates: north = -Z, east = X, then use the ECEF origin and the
rotation matrix in \`georef_metadata.json\`.

## Blender (3.x / 4.x)

1. **File -> Import -> Wavefront (.obj)** and pick \`${filename}.obj\`.
2. Keep the defaults **Forward: -Z, Up: Y** (Blender converts to its Z-up world).
3. Textures load automatically from the \`textures/\` folder. Switch the viewport
   to *Material Preview* to see them. One unit = one meter.

## QGIS (3.28+)

Add a point at the origin \`${o.lon.toFixed(7)}, ${o.lat.toFixed(7)}\` (EPSG:4326), give it a *3D Model*
symbol pointing at \`${filename}.obj\` with *Altitude clamping: Absolute* and **Rotation X = 90**
(QGIS models are Y-up). Use a projected project CRS (e.g. the local UTM zone).

## ArcGIS Pro (3.x)

Run **Import 3D Files** (3D Analyst) on \`${filename}.obj\`, check **Y Is Up**, and use a placement
point at \`${o.lon.toFixed(7)}, ${o.lat.toFixed(7)}\` (WGS84), Z = 0, in a local projected CRS.
`;
}

export function readmeText(filename, meta) {
  const o = meta.reference_origin, a = meta.aoi, s = meta.statistics, sp = meta.coordinate_system.type === 'state_plane';
  const size = sp ? `${num(a.width_ft, 1)} ft x ${num(a.height_ft, 1)} ft` : `${a.width_m.toFixed(1)} m x ${a.height_m.toFixed(1)} m`;
  const origin = sp ? `State Plane grid origin of ${meta.coordinate_system.name}` : `${o.lat.toFixed(7)}, ${o.lon.toFixed(7)}, alt 0 m (${o.description.split('.')[0]})`;
  return `# ${filename}

Generated by **US 3D Terrain Extractor** (web) on ${meta.generated}.

| | |
|---|---|
| AOI SW | ${a.sw.lat.toFixed(6)}, ${a.sw.lon.toFixed(6)} |
| AOI NE | ${a.ne.lat.toFixed(6)}, ${a.ne.lon.toFixed(6)} |
| Size | ${size}${a.shape && a.shape.type === 'polygon' ? ` (bounding box; model cut to a ${a.shape.vertices_lon_lat.length}-corner drawn shape, listed in georef_metadata.json under aoi.shape)` : ''} |
| Origin (0,0,0) | ${origin} |
| Elevation | ${meta.sources.elevation} |
| Terrain grid | ${s.terrain_grid} |
| Buildings | ${s.building_count} |
| Vertices / faces | ${s.total_vertices.toLocaleString('en-US')} / ${s.total_faces.toLocaleString('en-US')} |

## Contents

\`\`\`
${filename}/
  ${filename}.obj          terrain + buildings (one object per building)
  ${filename}.mtl          materials${sp ? `\n  ${filename}.prj          coordinate system (ESRI WKT)` : ''}
  textures/texture_satellite.jpg   Esri World Imagery, aligned to the terrain
  textures/facade_<type>_ground.png / _upper.png
                          procedural facade per building type (repeat horizontally;
                          ground = first storey, upper = 4 storeys, repeats vertically).
                          Names like facade_commercial-brick-a0583c_* follow the
                          building's OSM building:material / building:colour tags.${meta.vegetation ? `
  textures/tree_*.png     bark and leaf textures for the tree models
  vegetation/trees.csv    one row per tree: position, ground elevation, height, crown
                          diameter (${meta.vegetation.trees_units}), type, shape (form), height source
  vegetation/ndvi.png     NAIP vegetation index (+ ndvi.pgw world file, ndvi.txt)` : ''}
  georef_metadata.json    coordinate system, sources, per-building types, statistics
  README.md
\`\`\`
${meta.vegetation ? `
## Vegetation

${meta.vegetation.statistics.trees.toLocaleString('en-US')} trees, modelled as low-poly trees in the \`vegetation_trees\` object
(${meta.vegetation.statistics.heights}). ${meta.vegetation.statistics.vegetated_pct != null ? `${meta.vegetation.statistics.vegetated_pct}% of the area is green (NDVI), ` : ''}${meta.vegetation.statistics.tree_canopy_pct}% is tree canopy.
${meta.vegetation.method}${meta.vegetation.tree_shapes ? ` Tree shapes (${meta.vegetation.tree_shapes.style}): ${Object.entries(meta.vegetation.tree_shapes.counts).map(([f, c]) => `${c} ${f}`).join(', ')}; chosen from crown width / height and the region, not identified species.` : ''} Detection is automatic: check it against the imagery before relying on
individual trees.
` : ''}
${sp ? spcsSections(filename, meta) : enuSections(filename, meta)}
## Attribution

${[...ATTRIBUTION, ...(meta.vegetation ? ['Trees: USDA NAIP imagery (via USGS) and USGS 3DEP lidar, public domain'] : [])].map(l => `* ${l}`).join('\n')}
`;
}
