// Elevation: USGS 3DEP Elevation ImageServer (best available DEM, 1 m lidar where it exists),
// resampled by the service straight onto the terrain grid; AWS Terrarium tiles as fallback.
import { fromArrayBuffer } from './libs.js';
import { TILE_SIZE, bilinear, check, fetchX, fillNaNs, gridLat, gridLon, gridShapeFor, groundResolution,
         latLonToPixel, pool, sleep, tilesForBBox, Cancelled } from './util.js';

const IMAGESERVER = 'https://elevation.nationalmap.gov/arcgis/rest/services/3DEPElevation/ImageServer/exportImage';
const TNM_URL = 'https://tnmaccess.nationalmap.gov/api/v1/products';
const TERRARIUM = (z, x, y) => `https://s3.amazonaws.com/elevation-tiles-prod/terrarium/${z}/${x}/${y}.png`;
const MAX_GRID = 1024;
const short = e => String(e && e.message || e).slice(0, 140);

export async function fetchElevation(bbox, elevZoom, emit, signal) {
  emit(2, 'Checking USGS 3DEP 1 m lidar coverage...');
  const has1m = await tnmHas1m(bbox, signal).catch(e => { if (e instanceof Cancelled) throw e; return null; });
  // 1 m grid where lidar exists; otherwise the best available DEM is ~10 m, so sample at 5 m.
  const [H, W] = gridShapeFor(bbox, has1m === false ? 5.0 : 1.0, MAX_GRID);
  let grid = null;
  emit(5, `Requesting USGS 3DEP elevation (${has1m === false ? 'no 1 m lidar listed here; best available' : '1 m lidar'})...`);
  try {
    grid = await fetch3dep(bbox, H, W, emit, signal);
  } catch (e) {
    if (e instanceof Cancelled) throw e;
    emit(30, `USGS 3DEP request failed (${short(e)}); falling back to Terrarium`, 'warn');
  }
  const label = has1m ? 'USGS 3DEP 1 m lidar DEM (3DEP Elevation service)'
                      : 'USGS 3DEP best available DEM (3DEP Elevation service)';
  if (grid) {
    let holes = 0;
    for (const v of grid) if (Number.isNaN(v)) holes++;
    const frac = holes / grid.length;
    if (frac === 0) {
      emit(100, `${has1m ? 'USGS 3DEP 1 m' : 'USGS 3DEP'}: ${W}x${H} grid`);
      return result(grid, W, H, bbox, label, has1m ? '1 m lidar available' : 'no 1 m lidar listed by TNM');
    }
    if (frac < 0.999) {
      emit(70, `3DEP coverage ${(100 * (1 - frac)).toFixed(1)}% - filling gaps from Terrarium`, 'warn');
      try {
        const fill = await fetchTerrarium(bbox, elevZoom, emit, signal, [H, W], [70, 98]);
        for (let i = 0; i < grid.length; i++) if (Number.isNaN(grid[i])) grid[i] = fill[i];
      } catch (e) {
        if (e instanceof Cancelled) throw e;
        emit(95, `Terrarium gap-fill failed (${short(e)}); interpolating`, 'warn');
        fillNaNs(grid, W, H);
      }
      emit(100, `USGS 3DEP + Terrarium fill: ${W}x${H} grid`);
      return result(grid, W, H, bbox, label + ', gaps filled from AWS Terrarium', 'partial 3DEP coverage');
    }
    emit(30, '3DEP has no data here (outside the US?); falling back to Terrarium', 'warn');
  }
  const z = Math.min(Math.max(elevZoom, 10), 15);
  const [h2, w2] = terrariumShape(bbox, z);
  const g = await fetchTerrarium(bbox, z, emit, signal, [h2, w2], [35, 98]);
  emit(100, `Terrarium z${z}: ${w2}x${h2} grid`);
  return result(g, w2, h2, bbox, `AWS Terrarium tiles z${z} (USGS 3DEP-derived)`, `zoom ${z}`);
}

function result(grid, W, H, bbox, source, detail) {
  return { grid, W, H, source, detail, resolutionM: +(bbox.widthM / Math.max(W - 1, 1)).toFixed(3) };
}

/**
 * Does TNM list 1 m lidar here? TNM occasionally answers "0 products" for areas that have them,
 * which would wrongly drop the grid to 5 m, so a "no" is asked again (up to 3 times, 1.5 s apart).
 * true as soon as any answer lists a product; false only if every answer was an empty list;
 * null (unknown, treated as 1 m) if the service failed and never said yes.
 */
async function tnmHas1m(bbox, signal) {
  let failed = false;
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt) await sleep(1500, signal);
    let ans = null;
    try { ans = await tnmQuery1m(bbox, signal); } catch (e) { if (e instanceof Cancelled) throw e; }
    if (ans === true) return true;
    if (ans === null) failed = true;
  }
  return failed ? null : false;
}

async function tnmQuery1m(bbox, signal) {
  const q = new URLSearchParams({ bbox: `${bbox.west},${bbox.south},${bbox.east},${bbox.north}`,
    datasets: 'Digital Elevation Model (DEM) 1 meter', prodFormats: 'GeoTIFF', max: '1', outputFormat: 'JSON' });
  const r = await fetchX(`${TNM_URL}?${q}`, { signal, timeout: 20000 });
  if (!r.ok) return null;
  const j = await r.json();
  return (j.total || (j.items || []).length) > 0;
}

async function fetch3dep(bbox, H, W, emit, signal) {
  const dx = (bbox.east - bbox.west) / (W - 1), dy = (bbox.north - bbox.south) / (H - 1);
  // Grid vertices are pixel centres: extend the requested extent by half a pixel on each side.
  const q = new URLSearchParams({
    bbox: [bbox.west - dx / 2, bbox.south - dy / 2, bbox.east + dx / 2, bbox.north + dy / 2].join(','),
    bboxSR: '4326', imageSR: '4326', size: `${W},${H}`, format: 'tiff', pixelType: 'F32',
    noData: '-99999', noDataInterpretation: 'esriNoDataMatchAny',
    interpolation: 'RSP_BilinearInterpolation', f: 'image',
  });
  let buf = null, last = null;
  for (let attempt = 0; attempt < 4 && !buf; attempt++) {
    check(signal);
    try {
      const r = await fetchX(`${IMAGESERVER}?${q}`, { signal, timeout: 90000 });
      const ct = r.headers.get('content-type') || '';
      if (!r.ok || !ct.includes('tiff')) throw new Error(`HTTP ${r.status} ${ct.includes('json') ? (await r.text()).slice(0, 100) : ''}`);
      buf = await r.arrayBuffer();
    } catch (e) {
      if (e instanceof Cancelled) throw e;
      last = e;
      emit(5 + 5 * attempt, `3DEP attempt ${attempt + 1} failed (${short(e)})`, 'warn');
      if (attempt < 3) await sleep(2500 * (attempt + 1), signal);
    }
  }
  if (!buf) throw last || new Error('no response');
  emit(55, `Received ${(buf.byteLength / 1e6).toFixed(1)} MB elevation raster; decoding...`);
  const tiff = await fromArrayBuffer(buf);
  const img = await tiff.getImage();
  if (img.getWidth() !== W || img.getHeight() !== H) throw new Error(`unexpected raster size ${img.getWidth()}x${img.getHeight()}`);
  const [band] = await img.readRasters();
  const grid = new Float32Array(W * H);
  for (let i = 0; i < grid.length; i++) {
    const v = band[i];
    grid[i] = Number.isFinite(v) && v > -500 && v < 9000 ? v : NaN;
  }
  return grid;
}

function terrariumShape(bbox, z) {
  const lat = (bbox.north + bbox.south) / 2;
  const res = Math.min(groundResolution(lat, z), Math.max(bbox.widthM, bbox.heightM) / 64);
  return gridShapeFor(bbox, res, MAX_GRID);
}

async function decodePng(blob) {
  const bmp = await createImageBitmap(blob, { colorSpaceConversion: 'none', premultiplyAlpha: 'none' });
  const c = new OffscreenCanvas(bmp.width, bmp.height), ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(bmp, 0, 0);
  return ctx.getImageData(0, 0, bmp.width, bmp.height).data;
}

export async function fetchTerrarium(bbox, zoom, emit, signal, shape, [p0, p1] = [35, 98]) {
  const z = Math.min(Math.max(zoom, 10), 15);
  const [tx0, ty0, tx1, ty1] = tilesForBBox(bbox, z);
  const tiles = [];
  for (let y = ty0; y <= ty1; y++) for (let x = tx0; x <= tx1; x++) tiles.push([x, y]);
  if (tiles.length > 400) throw new Error(`${tiles.length} Terrarium tiles needed at z${z}; choose a lower zoom`);
  emit(p0, `Downloading ${tiles.length} AWS Terrarium tile(s) at z${z}...`);
  const mw = (tx1 - tx0 + 1) * TILE_SIZE, mh = (ty1 - ty0 + 1) * TILE_SIZE;
  const mosaic = new Float32Array(mw * mh).fill(NaN);
  let done = 0, ok = 0;
  await pool(tiles, 8, async ([x, y]) => {
    check(signal);
    let px = null;
    for (let a = 0; a < 3 && !px; a++) {
      try {
        const r = await fetchX(TERRARIUM(z, x, y), { signal, timeout: 30000 });
        if (r.ok) px = await decodePng(await r.blob());
      } catch (e) { if (e instanceof Cancelled) throw e; await sleep(500 * (a + 1), signal); }
    }
    if (px) {
      ok++;
      const ox = (x - tx0) * TILE_SIZE, oy = (y - ty0) * TILE_SIZE;
      for (let r = 0; r < TILE_SIZE; r++) for (let c = 0; c < TILE_SIZE; c++) {
        const i = (r * TILE_SIZE + c) * 4;
        mosaic[(oy + r) * mw + ox + c] = px[i] * 256 + px[i + 1] + px[i + 2] / 256 - 32768;
      }
    } else emit(p0, `Terrarium tile ${z}/${x}/${y} failed`, 'warn');
    done++;
    emit(p0 + (p1 - p0) * 0.8 * done / tiles.length, `Terrarium tiles ${done}/${tiles.length}`);
  });
  check(signal);
  if (!ok) throw new Error('all Terrarium tile downloads failed');
  fillNaNs(mosaic, mw, mh);
  const [H, W] = shape, grid = new Float32Array(W * H);
  for (let r = 0; r < H; r++) {
    const lat = gridLat(bbox, H, r);
    for (let c = 0; c < W; c++) {
      const [px, py] = latLonToPixel(lat, gridLon(bbox, W, c), z);
      grid[r * W + c] = bilinear(mosaic, mw, mh, px - tx0 * TILE_SIZE - 0.5, py - ty0 * TILE_SIZE - 0.5);
    }
  }
  emit(p1, `Terrarium mosaic resampled to ${W}x${H}`);
  return grid;
}
