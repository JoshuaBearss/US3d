// Esri World Imagery tile stitcher. The output texture is aligned to the terrain grid:
// top = AOI north, left = AOI west, rows linear in latitude (Web Mercator rows resampled).
import { TILE_SIZE, Cancelled, check, fetchX, groundResolution, latLonToPixel, latLonToTile, pool, sleep, tilesForBBox } from './util.js';

const ESRI = (z, x, y) => `https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/${z}/${y}/${x}?blankTile=false`;
const MIN_ZOOM = 16, MAX_ZOOM = 19, MAX_TILES = 400;

async function getTile(z, x, y, signal, retries = 3) {
  for (let a = 0; a < retries; a++) {
    try {
      const r = await fetchX(ESRI(z, x, y), { signal, timeout: 30000 });
      if (r.ok) return await createImageBitmap(await r.blob());
      if (r.status === 404) return null;            // no imagery at this zoom
    } catch (e) {
      if (e instanceof Cancelled) throw e;
      // A 404 for a missing tile arrives without CORS headers and looks like a network error.
      if (a === retries - 1) return null;
    }
    await sleep(400 * (a + 1), signal);
  }
  return null;
}

function pickZoom(bbox, size) {
  const lat = (bbox.north + bbox.south) / 2, longM = Math.max(bbox.widthM, bbox.heightM);
  let z = MIN_ZOOM;
  while (z < MAX_ZOOM && longM / groundResolution(lat, z) < size) z++;
  while (z > 10) {
    const [x0, y0, x1, y1] = tilesForBBox(bbox, z);
    if ((x1 - x0 + 1) * (y1 - y0 + 1) <= MAX_TILES) break;
    z--;
  }
  return z;
}

export async function fetchTexture(bbox, size, emit, signal) {
  let z = pickZoom(bbox, size);
  const [clat, clon] = bbox.center;
  while (z > MIN_ZOOM - 3) {
    const [cx, cy] = latLonToTile(clat, clon, z);
    if (await getTile(z, cx, cy, signal, 2)) break;
    emit(3, `No Esri imagery at z${z}; trying z${z - 1}`, 'warn');
    z--;
  }
  const [tx0, ty0, tx1, ty1] = tilesForBBox(bbox, z);
  const tiles = [];
  for (let y = ty0; y <= ty1; y++) for (let x = tx0; x <= tx1; x++) tiles.push([x, y]);
  emit(5, `Downloading ${tiles.length} Esri World Imagery tile(s) at z${z}...`);
  const mosaic = new OffscreenCanvas((tx1 - tx0 + 1) * TILE_SIZE, (ty1 - ty0 + 1) * TILE_SIZE);
  const mctx = mosaic.getContext('2d');
  mctx.fillStyle = '#000'; mctx.fillRect(0, 0, mosaic.width, mosaic.height);
  let done = 0, failed = 0;
  await pool(tiles, 8, async ([x, y]) => {
    check(signal);
    const bmp = await getTile(z, x, y, signal);
    if (bmp) { mctx.drawImage(bmp, (x - tx0) * TILE_SIZE, (y - ty0) * TILE_SIZE); bmp.close(); } else failed++;
    done++;
    if (done % 4 === 0 || done === tiles.length) emit(5 + 75 * done / tiles.length, `Imagery tiles ${done}/${tiles.length}`);
  });
  check(signal);
  if (failed) emit(80, `${failed} imagery tile(s) failed; those regions are black`, 'warn');
  if (failed === tiles.length) throw new Error('all imagery tiles failed');

  emit(85, 'Cropping and re-projecting texture to the area...');
  const ox = tx0 * TILE_SIZE, oy = ty0 * TILE_SIZE;
  const xw = latLonToPixel(bbox.north, bbox.west, z)[0] - ox, xe = latLonToPixel(bbox.north, bbox.east, z)[0] - ox;
  const yn = latLonToPixel(bbox.north, bbox.west, z)[1] - oy, ys = latLonToPixel(bbox.south, bbox.west, z)[1] - oy;
  const native = [Math.max(Math.round(xe - xw), 1), Math.max(Math.round(ys - yn), 1)];
  const wM = bbox.widthM, hM = bbox.heightM;
  const [outW, outH] = wM >= hM ? [size, Math.max(Math.round(size * hM / wM), 16)] : [Math.max(Math.round(size * wM / hM), 16), size];
  const out = new OffscreenCanvas(outW, outH), octx = out.getContext('2d');
  octx.imageSmoothingEnabled = true; octx.imageSmoothingQuality = 'high';
  // Each output row: linear latitude -> Mercator source row. Bands of 4 rows keep it fast.
  const BAND = 4;
  for (let r = 0; r < outH; r += BAND) {
    const n = Math.min(BAND, outH - r);
    const latTop = bbox.north - r / outH * (bbox.north - bbox.south);
    const latBot = bbox.north - (r + n) / outH * (bbox.north - bbox.south);
    const sy0 = latLonToPixel(latTop, bbox.west, z)[1] - oy, sy1 = latLonToPixel(latBot, bbox.west, z)[1] - oy;
    octx.drawImage(mosaic, xw, sy0, xe - xw, Math.max(sy1 - sy0, 0.01), 0, r, outW, n);
  }
  emit(100, `Texture ${outW}x${outH} from z${z} (${native[0]}x${native[1]} native px)`);
  return { canvas: out, zoom: z, tiles: tiles.length, failed, nativePx: native };
}

export function grayPlaceholder(size = 1024) {
  const c = new OffscreenCanvas(size, size), ctx = c.getContext('2d');
  ctx.fillStyle = 'rgb(110,110,110)'; ctx.fillRect(0, 0, size, size);
  return c;
}
