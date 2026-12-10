// UI: map, area of interest, State Plane zone picker, progress, result and 3D preview.
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import * as sp from './stateplane.js';
import { runExtraction } from './pipeline.js';
import { Cancelled } from './util.js';

const L = window.L;
const $ = id => document.getElementById(id);
const PHASES = [
  { name: 'Fetch Elevation (USGS 3DEP)', icon: '⛰', w: 30 },
  { name: 'Build Terrain Mesh', icon: '△', w: 12 },
  { name: 'Stitch Satellite Texture', icon: '🛰', w: 20 },
  { name: 'Fetch Buildings (OSM)', icon: '🏢', w: 18 },
  { name: 'Trees (NAIP + lidar)', icon: '🌳', w: 14 },
  { name: 'Export OBJ + MTL', icon: '💾', w: 12 },
  { name: 'Package ZIP', icon: '📦', w: 8 },
];
const W_TOTAL = PHASES.reduce((a, p) => a + p.w, 0);
const FT = 3.280839895;
const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// ---------------------------------------------------------------- map
const esri = s => `https://server.arcgisonline.com/ArcGIS/rest/services/${s}/MapServer/tile/{z}/{y}/{x}`;
const ATTR = 'Tiles &copy; Esri';
const base = {
  Streets: L.tileLayer(esri('World_Street_Map'), { maxZoom: 19, attribution: ATTR + ' — Esri, HERE, Garmin, USGS' }),
  Satellite: L.tileLayer(esri('World_Imagery'), { maxZoom: 19, attribution: ATTR + ' — Esri, Maxar, Earthstar Geographics' }),
  Topo: L.tileLayer(esri('World_Topo_Map'), { maxZoom: 19, attribution: ATTR + ' — Esri, USGS, NOAA' }),
};
const map = L.map('map', { zoomControl: true, layers: [base.Streets] }).setView([39.5, -98.35], 4);
L.control.layers(base, null, { position: 'topright', collapsed: false }).addTo(map);
L.control.scale({ imperial: true, metric: false }).addTo(map);
const drawn = new L.FeatureGroup().addTo(map);
let rect = null, isShape = false;   // rect: the AOI layer (a rectangle or a drawn polygon)
const RECT_STYLE = { color: '#58a6ff', weight: 2, fillColor: '#58a6ff', fillOpacity: 0.12 };
const drawer = new L.Draw.Rectangle(map, { shapeOptions: RECT_STYLE, showArea: false, metric: false, feet: true });

// Shape drawing. Leaflet.draw 1.0.4's polygon tool misses clicks under Leaflet 1.9, so this small tool
// uses Leaflet's own click event: click to add a corner, click the first corner / double-click /
// "Finish" to close, Backspace undoes the last corner, Esc cancels.
const shapeDrawer = (() => {
  let on = false, pts = [], line = null, guide = null, dots = null;
  const segX = (a, b, c, d) => {   // proper crossing of segments ab and cd (screen points)
    const cr = (o, p, q) => (p.x - o.x) * (q.y - o.y) - (p.y - o.y) * (q.x - o.x);
    return cr(a, b, c) * cr(a, b, d) < 0 && cr(c, d, a) * cr(c, d, b) < 0;
  };
  const px = ll => map.latLngToContainerPoint(ll);
  const crosses = (ll, closing) => {   // would the new edge (last -> ll) cross an existing edge?
    if (pts.length < 2) return false;
    const a = px(pts[pts.length - 1]), b = px(ll);
    for (let i = closing ? 1 : 0; i < pts.length - 2; i++) if (segX(a, b, px(pts[i]), px(pts[i + 1]))) return true;
    return false;
  };
  const redraw = () => {
    line.setLatLngs(pts); dots.clearLayers();
    pts.forEach((p, i) => L.circleMarker(p, { radius: i ? 4 : 6, color: '#fff', weight: 2, fillColor: '#58a6ff', fillOpacity: 1, interactive: false }).addTo(dots));
    $('bDrawShape').textContent = pts.length >= 3 ? '✓ Finish Shape' : '⬠ Drawing…';
  };
  const finish = () => {
    if (pts.length < 3) { log('A shape needs at least 3 corners', 'w'); return; }
    if (crosses(pts[0], true)) { log('Closing here would make edges cross — add another corner first', 'w'); return; }
    const ll = pts.slice(); stop(); setShape(ll);
    log(`Shape drawn with ${ll.length} corners — drag the corner handles to adjust`, 'ok');
  };
  const onClick = e => {
    if (pts.length >= 3 && px(pts[0]).distanceTo(e.containerPoint) < 12) { finish(); return; }
    if (pts.length && px(pts[pts.length - 1]).distanceTo(e.containerPoint) < 3) return;   // second click of a double-click
    if (crosses(e.latlng, false)) { log('Edges cannot cross — pick another point', 'w'); return; }
    pts.push(e.latlng); redraw();
  };
  const onMove = e => { guide.setLatLngs(pts.length ? [pts[pts.length - 1], e.latlng, ...(pts.length >= 2 ? [pts[0]] : [])] : []); };
  const onKey = e => {
    if (e.key === 'Escape') { stop(); log('Shape drawing cancelled', 'w'); }
    else if (e.key === 'Backspace' || e.key === 'Delete') { e.preventDefault(); pts.pop(); redraw(); guide.setLatLngs([]); }
    else if (e.key === 'Enter') finish();
  };
  function start() {
    if (on) { finish(); return; }   // the button doubles as "Finish"
    on = true; pts = [];
    line = L.polyline([], { ...RECT_STYLE, interactive: false }).addTo(map);
    guide = L.polyline([], { color: '#58a6ff', weight: 1.5, dashArray: '5 5', interactive: false }).addTo(map);
    dots = L.layerGroup().addTo(map);
    map.doubleClickZoom.disable(); map.getContainer().style.cursor = 'crosshair';
    map.on('click', onClick).on('mousemove', onMove).on('dblclick', finish);
    document.addEventListener('keydown', onKey);
    redraw();
  }
  function stop() {
    if (!on) return;
    on = false;
    [line, guide, dots].forEach(l => map.removeLayer(l));
    map.doubleClickZoom.enable(); map.getContainer().style.cursor = '';
    map.off('click', onClick).off('mousemove', onMove).off('dblclick', finish);
    document.removeEventListener('keydown', onKey);
    $('bDrawShape').textContent = '⬠ Draw Shape';
  }
  return { enable: start, disable: stop, get active() { return on; } };
})();
map.on('mousemove', e => { $('hud').textContent = `${e.latlng.lat.toFixed(6)}, ${e.latlng.lng.toFixed(6)}  z${map.getZoom()}`; });
map.on(L.Draw.Event.CREATED, e => setRect(e.layer.getBounds(), false));
$('bDraw').onclick = () => { shapeDrawer.disable(); drawer.enable(); log('Click and drag on the map to draw the area of interest', 't'); };
$('bDrawShape').onclick = () => {
  const starting = !shapeDrawer.active;
  drawer.disable(); shapeDrawer.enable();
  if (starting) log('Click each corner of the shape. Close it by clicking the first corner, double-clicking, or pressing Finish Shape. Backspace undoes a corner; Esc cancels.', 't');
};
$('bClear').onclick = () => { shapeDrawer.disable(); drawn.clearLayers(); rect = null; isShape = false; updateAoi(); };

// -------------------------------------------------------- State Plane
let ZONES = {}, zoneManual = false, spExt = null, keepInputs = false;
const zoneCode = () => $('selZone').value;
const zoneName = c => (ZONES[c] ? ZONES[c].name : c);
const fmtFt = v => v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

async function loadZones() {
  try {
    const zones = await sp.loadZones();
    const groups = {};
    for (const z of zones) { ZONES[z.code] = z; (groups[z.state] ||= []).push(z); }
    $('selZone').innerHTML = '<option value="" disabled>— draw an area to auto-pick —</option>' +
      Object.keys(groups).sort().map(st => `<optgroup label="${esc(st)}">` + groups[st]
        .sort((a, b) => a.zone.localeCompare(b.zone, 'en', { numeric: true }) || a.unit.localeCompare(b.unit)).map(z => {
        const zn = z.zone.startsWith(st) ? z.zone.slice(st.length).trim() || 'Single zone' : z.zone;
        const u = z.unit === 'ft' ? 'intl ft' : 'US survey ft';
        return `<option value="${esc(z.code)}" title="${esc(z.name)}">${esc(st)} ${esc(zn)} · ${u}${z.derived ? ' (derived)' : ''} · ${esc(z.code.replace('#ftUS', ''))}</option>`;
      }).join('') + '</optgroup>').join('');
    $('selZone').value = '';
    updateAoi();
  } catch (e) {
    $('selZone').innerHTML = '<option value="">State Plane zones unavailable</option>';
    log('Could not load State Plane zones: ' + e.message, 'e');
  }
}
$('selZone').onchange = () => { zoneManual = true; zoneHint(); updateAoi(); };
function zoneHint() {
  const z = ZONES[zoneCode()];
  $('zoneHint').innerHTML = !z ? 'Picked automatically from the AOI centre.'
    : (zoneManual ? 'Chosen manually. <a href="#" id="zAuto" style="color:var(--blue)">↺ Auto-pick</a>'
      : 'Auto-picked from the AOI centre — verify it is the zone for your county.') +
      (z.derived ? '<br>EPSG defines this zone only in metres; the feet version is derived (US survey ft).' : '');
  const a = $('zAuto');
  if (a) a.onclick = ev => { ev.preventDefault(); zoneManual = false; zoneHint(); updateAoi(); };
}

function setInputMode() {
  const isSp = $('selIn').value === 'sp';
  const labels = isSp ? ['Min easting (W), ft', 'Min northing (S), ft', 'Max easting (E), ft', 'Max northing (N), ft']
    : ['West longitude', 'South latitude', 'East longitude', 'North latitude'];
  ['lX0', 'lY0', 'lX1', 'lY1'].forEach((id, i) => { $(id).textContent = labels[i]; });
  fillInputs();
}
$('selIn').onchange = setInputMode;
function fillInputs() {
  const b = getBounds(), ids = ['inX0', 'inY0', 'inX1', 'inY1'];
  if (!b) return;
  if ($('selIn').value === 'll') [b.w, b.s, b.e, b.n].forEach((v, i) => { $(ids[i]).value = v.toFixed(6); });
  else if (spExt) [spExt.x0, spExt.y0, spExt.x1, spExt.y1].forEach((v, i) => { $(ids[i]).value = v.toFixed(2); });
}
const edgePoints = (x0, y0, x1, y1) => {
  const pts = [];
  for (let i = 0; i <= 8; i++) { const t = i / 8; pts.push([x0 + (x1 - x0) * t, y0], [x0 + (x1 - x0) * t, y1], [x0, y0 + (y1 - y0) * t], [x1, y0 + (y1 - y0) * t]); }
  return pts;
};
$('bApply').onclick = () => {
  const v = ['inX0', 'inY0', 'inX1', 'inY1'].map(id => ($(id).value === '' ? NaN : +$(id).value));
  if (v.some(x => !Number.isFinite(x))) { log('Enter all four coordinates', 'w'); return; }
  const x0 = Math.min(v[0], v[2]), x1 = Math.max(v[0], v[2]), y0 = Math.min(v[1], v[3]), y1 = Math.max(v[1], v[3]);
  if ($('selIn').value === 'll') { setRect(L.latLngBounds([y0, x0], [y1, x1]), true); return; }
  if (!zoneCode()) { log('Choose a State Plane zone first (the list is under Area of Interest)', 'w'); return; }
  try {
    // Densify the edges so the lat/lon rectangle fully encloses the State Plane rectangle.
    const ll = edgePoints(x0, y0, x1, y1).map(([e, n]) => sp.toLatLon(zoneCode(), e, n));
    if (ll.some(p => !p.every(Number.isFinite))) throw new Error('coordinates are outside the valid range of this zone');
    const la = ll.map(p => p[0]), lo = ll.map(p => p[1]);
    zoneManual = true; keepInputs = true; zoneHint();
    setRect(L.latLngBounds([Math.min(...la), Math.min(...lo)], [Math.max(...la), Math.max(...lo)]), true);
    log(`State Plane extent applied in ${zoneName(zoneCode())} (map rectangle encloses it)`, 't');
  } catch (e) { log('Coordinate conversion failed: ' + e.message, 'e'); }
};
$('bSample').onclick = () => { zoneManual = false; zoneHint(); setRect(L.latLngBounds([28.538, -81.380], [28.541, -81.377]), true); };

function refreshStatePlane(b) {
  if (!Object.keys(ZONES).length) return;
  if (!zoneManual) {
    const s = sp.suggest((b.s + b.n) / 2, (b.w + b.e) / 2);
    if (s && s.code !== zoneCode()) $('selZone').value = s.code;
    if (!s) $('zoneHint').textContent = 'No State Plane zone covers this area — choose one manually or use Local ENU output.';
    else zoneHint();
  }
  spExt = null;
  if (zoneCode()) {
    const pts = edgePoints(b.w, b.s, b.e, b.n).map(([lon, lat]) => sp.toSpcs(zoneCode(), lat, lon));
    const xs = pts.map(p => p[0]), ys = pts.map(p => p[1]);
    if ([...xs, ...ys].every(Number.isFinite)) spExt = { x0: Math.min(...xs), y0: Math.min(...ys), x1: Math.max(...xs), y1: Math.max(...ys), code: zoneCode() };
  }
  renderBInfo(b);
  if (!keepInputs) fillInputs();
  keepInputs = false;
}
function renderBInfo(b) {
  const ll = `<span>Lat</span><span>${b.s.toFixed(6)}° → ${b.n.toFixed(6)}°</span><span>Lon</span><span>${b.w.toFixed(6)}° → ${b.e.toFixed(6)}°</span>`;
  $('bInfo').innerHTML = (spExt ? `<span>Zone</span><span>${esc(zoneName(spExt.code))}</span>` +
    `<span>N max</span><span>${fmtFt(spExt.y1)} ft</span><span>N min</span><span>${fmtFt(spExt.y0)} ft</span>` +
    `<span>E max</span><span>${fmtFt(spExt.x1)} ft</span><span>E min</span><span>${fmtFt(spExt.x0)} ft</span>` : '') + ll;
}

// ----------------------------------------------------------------- AOI
function setRect(bounds, fly) { setAoiLayer(L.rectangle(bounds, RECT_STYLE), false, fly); }
function setShape(latlngs, fly = false) { setAoiLayer(L.polygon(latlngs, RECT_STYLE), true, fly); }
function setAoiLayer(layer, shape, fly) {
  drawn.clearLayers();
  rect = layer.addTo(drawn); isShape = shape;
  try { rect.editing.enable(); rect.on('edit', () => updateAoi()); } catch (_) { /* editing optional */ }
  updateAoi();
  if (fly) map.fitBounds(rect.getBounds(), { padding: [60, 60] });
}
/** Drawn shape as [[lon, lat], ...], or null for a rectangle. */
const getShape = () => (rect && isShape ? rect.getLatLngs()[0].map(p => [p.lng, p.lat]) : null);
function shapeArea(pts) {   // m², local equirectangular projection
  const lat0 = pts.reduce((a, p) => a + p[1], 0) / pts.length, kx = 111320 * Math.cos(lat0 * Math.PI / 180), ky = 110540;
  let s = 0;
  for (let i = 0; i < pts.length; i++) { const a = pts[i], b = pts[(i + 1) % pts.length]; s += (a[0] - pts[0][0]) * kx * (b[1] - pts[0][1]) * ky - (b[0] - pts[0][0]) * kx * (a[1] - pts[0][1]) * ky; }
  return Math.abs(s / 2);
}
function selfIntersects(pts) {
  const n = pts.length, cr = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  for (let i = 0; i < n; i++) for (let j = i + 2; j < n; j++) {
    if (i === 0 && j === n - 1) continue;   // neighbouring edges share a point
    const a = pts[i], b = pts[(i + 1) % n], c = pts[j], d = pts[(j + 1) % n];
    if (cr(a, b, c) * cr(a, b, d) < 0 && cr(c, d, a) * cr(c, d, b) < 0) return true;
  }
  return false;
}
function hav(a1, o1, a2, o2) {
  const R = 6371008.8, r = Math.PI / 180, dp = (a2 - a1) * r, dl = (o2 - o1) * r;
  const h = Math.sin(dp / 2) ** 2 + Math.cos(a1 * r) * Math.cos(a2 * r) * Math.sin(dl / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}
const fmtLen = m => { const ft = m * FT; return ft >= 5280 ? (ft / 5280).toFixed(2) + ' mi' : Math.round(ft).toLocaleString() + ' ft'; };
const fmtArea = m2 => { const f2 = m2 * FT * FT; return f2 >= 27878400 ? (f2 / 27878400).toFixed(3) + ' mi²' : f2 >= 43560 ? (f2 / 43560).toFixed(2) + ' acres' : Math.round(f2).toLocaleString() + ' ft²'; };
function getBounds() {
  if (!rect) return null;
  const b = rect.getBounds();
  return { s: b.getSouth(), w: b.getWest(), n: b.getNorth(), e: b.getEast() };
}
const sameBounds = (a, b) => !!a && !!b && ['s', 'w', 'n', 'e'].every(k => Math.abs(a[k] - b[k]) < 1e-7);
const shapeKey = pts => (pts ? pts.map(p => p.map(x => x.toFixed(7)).join(',')).join(';') : '');
const sameAoi = r => sameBounds(getBounds(), r.bounds) && shapeKey(getShape()) === shapeKey(r.shape);
let resultOutline = null;
function markStale() {
  if (!lastResult) return;
  const stale = !sameAoi(lastResult);
  $('result').classList.toggle('stale', stale);
  $('staleMsg').style.display = stale ? 'block' : 'none';
  $('bPreview').textContent = stale ? '◈ 3D Preview (previous area)' : '◈ 3D Preview';
  $('bDownload').textContent = stale ? '⬇ Download ZIP (previous area)' : '⬇ Download ZIP';
}
function updateAoi() {
  const b = getBounds();
  markStale();
  $('bClear').disabled = !b || running;
  if (!b) {
    ['sW', 'sH', 'sA', 'sG'].forEach(i => { $(i).textContent = '—'; }); spExt = null;
    $('bInfo').style.display = 'none'; $('aoiWarn').textContent = ''; $('bExtract').disabled = true; return;
  }
  const w = hav(b.s, b.w, b.s, b.e), h = hav(b.s, b.w, b.n, b.w);
  $('bInfo').style.display = 'grid';
  renderBInfo(b);
  if (!keepInputs && $('selIn').value === 'll') fillInputs();
  refreshStatePlane(b);
  const shape = getShape();
  $('sW').textContent = fmtLen(w); $('sH').textContent = fmtLen(h); $('sA').textContent = fmtArea(shape ? shapeArea(shape) : w * h);
  let gw = Math.round(w) + 1, gh = Math.round(h) + 1; const sc = Math.max(gw, gh) / 1024;
  if (sc > 1) { gw = Math.round((gw - 1) / sc) + 1; gh = Math.round((gh - 1) / sc) + 1; }
  $('sG').textContent = `${gw}×${gh}`;
  let warn = '', bad = false;
  if (w > 10000 || h > 10000) { warn = 'Too large: max 32,808 ft (6.2 mi) per side.'; bad = true; }
  else if (w < 10 || h < 10) { warn = 'Too small: min 33 ft per side.'; bad = true; }
  else if (Math.max(w, h) > 1024) warn = `Grid capped at 1024 — spacing ≈ ${(Math.max(w, h) / 1023 * FT).toFixed(1)} ft.`;
  if (shape && !bad) {
    if (selfIntersects(shape)) { warn = 'The shape\'s edges cross each other — drag its corners so the outline does not overlap itself.'; bad = true; }
    else warn += (warn ? ' ' : '') + `Shape with ${shape.length} corners: width/height are its bounding box; the model is cut to the outline.`;
  }
  if (b.s < 18 || b.n > 72 || b.w < -180 || b.e > -64) warn += (warn ? ' ' : '') + 'Outside the US: USGS 3DEP unavailable, Terrarium fallback will be used.';
  $('aoiWarn').textContent = warn;
  $('bExtract').disabled = bad || running;
}

// ----------------------------------------------------------------- log
function log(msg, cls) {
  const line = document.createElement('div');
  if (cls) line.className = cls;
  line.textContent = `[${new Date().toTimeString().slice(0, 8)}] ${msg}`;
  $('log').appendChild(line); $('log').scrollTop = $('log').scrollHeight;
}

// ------------------------------------------------------------ progress
const st = PHASES.map(() => ({ pct: 0, state: 'pending', warn: false }));
function buildPhases() {
  $('phases').innerHTML = PHASES.map((p, i) => `
    <div class="ph" id="ph${i}"><span class="ic">○</span>
      <span class="nm">${p.icon} ${p.name}</span><span class="pc">0%</span>
      <span class="dt">Waiting…</span><div class="bar"><div></div></div></div>`).join('');
}
function renderPhase(i, detail) {
  const el = $('ph' + i), s = st[i];
  el.className = 'ph ' + ({ running: 'run', done: s.warn ? 'warn' : 'ok', error: 'err', pending: '' }[s.state]);
  el.querySelector('.ic').innerHTML = { pending: '○', running: '<span class="spin"></span>', done: s.warn ? '⚠' : '✓', error: '✕' }[s.state];
  el.querySelector('.pc').textContent = Math.round(s.pct) + '%';
  el.querySelector('.bar').className = 'bar' + (s.state === 'done' ? ' done' : s.state === 'error' ? ' err' : '');
  el.querySelector('.bar>div').style.width = s.pct + '%';
  if (detail !== undefined) { const dt = el.querySelector('.dt'); dt.textContent = detail; dt.title = detail; }
}
const overall = () => st.reduce((a, s, i) => a + PHASES[i].w * (s.state === 'done' || s.state === 'error' ? 100 : s.pct) / 100, 0) / W_TOTAL * 100;
const fmtT = s => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
function renderOverall(final) {
  const p = overall();
  for (const id of ['ovBar', 'sbBar']) {
    $(id).querySelector('div').style.width = p + '%';
    $(id).className = 'bar' + (final === 'done' ? ' done' : final === 'error' ? ' err' : '');
  }
  $('ovPct').textContent = $('sbPct').textContent = p.toFixed(0) + '%';
  const el = (Date.now() - t0) / 1000;
  $('ovEta').textContent = final ? '—' : (p > 3 ? fmtT(el * (100 - p) / p) : '…');
}
function updateProgress(phase, pct, detail, level) {
  for (let i = 0; i < phase; i++) if (st[i].state === 'running' || st[i].state === 'pending') { st[i].state = 'done'; st[i].pct = 100; renderPhase(i); }
  const s = st[phase];
  if (s.state !== 'error') s.state = level === 'error' ? 'error' : pct >= 100 ? 'done' : 'running';
  if (level === 'warn') s.warn = true;
  s.pct = Math.max(s.pct, Math.min(pct, 100));
  renderPhase(phase, detail);
  $('sbPhase').textContent = PHASES[phase].name;
  renderOverall();
}

// ------------------------------------------------------------- extract
let running = false, ctl = null, t0 = 0, timer = null, lastResult = null, downloadUrl = null;
const lastDetail = {};
$('bExtract').onclick = startExtract;
$('bCancel').onclick = () => { if (running && ctl) { log('Cancelling…', 'w'); ctl.abort(); } };

function setRunning(r) {
  running = r;
  $('bCancel').disabled = !r; $('bDraw').disabled = r; $('bDrawShape').disabled = r;
  ['selZoom', 'selLayers', 'selVeg', 'selTreeStyle', 'selCrs', 'selTex', 'selZone', 'selIn', 'bApply', 'bSample'].forEach(i => { $(i).disabled = r; });
  updateAoi();
}

async function startExtract() {
  const b = getBounds();
  if (!b || running) return;
  st.forEach(s => { s.pct = 0; s.state = 'pending'; s.warn = false; });
  buildPhases(); $('progress').style.display = 'block'; $('result').style.display = 'none';
  setTimeout(() => map.invalidateSize(), 50);
  t0 = Date.now(); lastResult = null;
  clearInterval(timer);
  timer = setInterval(() => { $('ovEl').textContent = $('sbTime').textContent = fmtT((Date.now() - t0) / 1000); renderOverall(); }, 500);
  setRunning(true); renderOverall();
  const crs = $('selCrs').value;
  log(`Extract started: ${b.s.toFixed(5)},${b.w.toFixed(5)} → ${b.n.toFixed(5)},${b.e.toFixed(5)}` + (isShape ? ` · ${rect.getLatLngs()[0].length}-corner shape` : '') +
    (crs === 'spcs' ? ` · ${zoneCode() ? zoneName(zoneCode()) : 'State Plane zone auto-picked'}` : ' · local ENU metres'), 'ok');
  ctl = new AbortController();
  const bounds = { ...b }, shape = getShape();
  try {
    const res = await runExtraction({
      bounds, polygon: shape, elevZoom: +$('selZoom').value, layers: $('selLayers').value, vegetation: $('selVeg').value, treeStyle: $('selTreeStyle').value, crs,
      spcsCode: crs === 'spcs' ? zoneCode() || null : null, textureSize: +$('selTex').value,
    }, ev => {
      updateProgress(ev.phase, ev.pct || 0, ev.detail, ev.level);
      const k = ev.phase + ev.detail.replace(/\d+\/\d+/, '#'), cls = ev.level === 'warn' ? 'w' : ev.level === 'error' ? 'e' : '';
      if (cls || lastDetail[ev.phase] !== k) { lastDetail[ev.phase] = k; if (cls || !/\d+\/\d+$/.test(ev.detail) || ev.pct >= 100) log(`P${ev.phase} ${ev.detail}`, cls); }
    }, ctl.signal);
    res.bounds = bounds; res.shape = shape;
    finish('done'); showResult(res);
  } catch (e) {
    if (e instanceof Cancelled || ctl.signal.aborted) { finish('cancel'); log('Extraction cancelled', 'w'); }
    else { console.error(e); finish('error'); log('ERROR: ' + (e.message || e), 'e'); }
  }
}

function finish(kind) {
  clearInterval(timer); setRunning(false);
  if (kind === 'done') st.forEach((s, i) => { if (s.state !== 'error') { s.state = 'done'; s.pct = 100; } renderPhase(i); });
  else st.forEach((s, i) => { if (s.state === 'running') { s.state = 'error'; renderPhase(i); } });
  renderOverall(kind === 'done' ? 'done' : 'error');
  $('sbPhase').textContent = kind === 'done' ? 'complete' : kind === 'cancel' ? 'cancelled' : 'failed';
}

function showResult(d) {
  lastResult = d;
  if (resultOutline) map.removeLayer(resultOutline);
  const eb = d.bounds;
  const outStyle = { color: '#3fb950', weight: 2, dashArray: '6 5', fill: false, interactive: false };
  resultOutline = (d.shape ? L.polygon(d.shape.map(([lon, lat]) => [lat, lon]), outStyle) : L.rectangle([[eb.s, eb.w], [eb.n, eb.e]], outStyle))
    .addTo(map).bindTooltip('Extracted model area', { sticky: true });
  markStale();
  $('resSum').innerHTML = `<b>${esc(d.filename)}</b><br>${d.sizeMB.toFixed(1)} MB · ${d.meshes} meshes · ${d.verts.toLocaleString()} verts<br>` +
    `Terrain ${d.terrainGrid} · ${d.buildings} buildings${d.trees != null ? ` · ${d.trees.toLocaleString()} trees` : ''} · ${d.elapsedS}s<br>${esc(d.elevationSource)}` +
    (d.vegetation ? `<br>Vegetation: ${d.vegetation.stats.vegetated_pct != null ? d.vegetation.stats.vegetated_pct + '% green, ' : ''}${d.vegetation.stats.tree_canopy_pct}% tree canopy · heights ${d.vegetation.lidar ? 'from lidar (' + esc(d.vegetation.lidar.project) + ')' : 'estimated (no lidar)'}` : '') +
    `<br>CRS: <b>${esc(d.crs.name)}</b>${d.crs.type === 'state_plane' ? ' — X easting, Y northing, Z elevation (ft)' : ''}` +
    (Object.keys(d.buildingTypes).length ? '<br>' + Object.entries(d.buildingTypes).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${esc(k)} ${v}`).join(' · ') : '');
  if (downloadUrl) URL.revokeObjectURL(downloadUrl);
  downloadUrl = URL.createObjectURL(d.blob);
  $('bDownload').href = downloadUrl; $('bDownload').download = d.filename;
  $('result').style.display = 'block';
  log(`Done: ${d.sizeMB.toFixed(1)} MB ZIP, ${d.meshes} meshes, ${d.verts.toLocaleString()} vertices`, 'ok');
  $('result').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}
$('bPreview').onclick = () => lastResult && openPreview(lastResult, !sameAoi(lastResult));

// -------------------------------------------------------- 3D preview
let renderer, scene, camera, controls, model = null, frameBox = null, raf = 0;
function initPreview() {
  if (renderer) return;
  const host = $('pvc');
  renderer = new THREE.WebGLRenderer({ antialias: true, logarithmicDepthBuffer: true });
  renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  host.appendChild(renderer.domElement);
  scene = new THREE.Scene(); scene.background = new THREE.Color(0x0d1117);
  camera = new THREE.PerspectiveCamera(50, 1, 0.5, 100000);
  controls = new OrbitControls(camera, renderer.domElement);
  controls.enableDamping = true; controls.maxPolarAngle = Math.PI * 0.495;
  scene.add(new THREE.HemisphereLight(0xdfe8ff, 0x3a3228, 1.6));
  const sun = new THREE.DirectionalLight(0xffffff, 1.6); sun.position.set(-1, 2, 1.2); scene.add(sun);
  new ResizeObserver(resize).observe(host);
  resize();
}
function resize() {
  const host = $('pvc'), w = host.clientWidth, h = host.clientHeight;
  if (!w || !h || !renderer) return;
  renderer.setSize(w, h); camera.aspect = w / h; camera.updateProjectionMatrix();
}
function loop() { raf = requestAnimationFrame(loop); controls.update(); renderer.render(scene, camera); }
function frameView() {
  if (!frameBox) return;
  const size = frameBox.getSize(new THREE.Vector3()), c = frameBox.getCenter(new THREE.Vector3()), r = Math.max(size.x, size.z);
  controls.target.copy(c);
  camera.position.set(c.x - r * 0.55, c.y + r * 0.75, c.z + r * 0.95);
  camera.near = r / 2000; camera.far = r * 50; camera.updateProjectionMatrix();
}
function applyOptions() {
  if (!model) return;
  const ex = +$('pvEx').value; $('pvExV').textContent = ex + '×';
  model.scale.y = ex; model.position.y = -model.userData.minY * ex;
  const showB = $('pvB').checked, showT = $('pvT').checked, wire = $('pvWire').checked;
  model.traverse(o => {
    if (!o.isMesh) return;
    if (o.name.startsWith('building')) o.visible = showB;
    if (o.name.startsWith('vegetation')) o.visible = showT;
    o.material.wireframe = wire;
  });
}
['pvEx', 'pvB', 'pvT', 'pvWire'].forEach(id => $(id).addEventListener('input', applyOptions));
$('pvReset').onclick = frameView;
$('pvClose').onclick = () => { $('pv').style.display = 'none'; cancelAnimationFrame(raf); };
document.addEventListener('keydown', e => { if (e.key === 'Escape' && $('pv').style.display === 'flex') $('pvClose').click(); });

function buildModel(res) {
  const texCache = {};
  const tex = (name, canvas, repeat) => {
    if (!texCache[name]) {
      const t = new THREE.CanvasTexture(canvas);
      t.colorSpace = THREE.SRGBColorSpace; t.anisotropy = 4; t.flipY = false;
      if (repeat) { t.wrapS = t.wrapT = THREE.RepeatWrapping; }
      texCache[name] = t;
    }
    return texCache[name];
  };
  const mats = {};
  const material = name => {
    if (!mats[name]) {
      const map = name === 'terrain_mat' ? tex(name, res.preview.satCanvas, false) : tex(name, res.preview.facadeCanvases[name], true);
      mats[name] = new THREE.MeshLambertMaterial({ map, side: THREE.FrontSide });
    }
    return mats[name];
  };
  const group = new THREE.Group();
  let minY = Infinity;
  for (const [oname, parts] of res.preview.objects) {
    for (const p of parts) {
      if (!p.f.length) continue;
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.BufferAttribute(Float32Array.from(p.v), 3));
      g.setAttribute('normal', new THREE.BufferAttribute(p.n, 3));
      g.setAttribute('uv', new THREE.BufferAttribute(Float32Array.from(p.uv), 2));   // image-space v, texture flipY = false
      g.setIndex(new THREE.BufferAttribute(p.f, 1));
      const m = new THREE.Mesh(g, material(p.material));
      m.name = oname;
      group.add(m);
      for (let i = 1; i < p.v.length; i += 3) if (p.v[i] < minY) minY = p.v[i];
    }
  }
  group.userData = { minY };
  return group;
}

function openPreview(res, stale) {
  $('pv').style.display = 'flex';
  const bx = res.boundsXYZ, isSp = res.crs.type === 'state_plane', f0 = v => v.toLocaleString('en-US', { maximumFractionDigits: 0 });
  $('pvTitle').innerHTML = '3D Preview — ' + (isSp ? `E ${f0(bx.min[0])}–${f0(bx.max[0])} ft, N ${f0(bx.min[1])}–${f0(bx.max[1])} ft · ${esc(res.crs.zone)}`
    : `${res.bounds.s.toFixed(5)}, ${res.bounds.w.toFixed(5)} → ${res.bounds.n.toFixed(5)}, ${res.bounds.e.toFixed(5)}`) +
    (stale ? ' <span style="color:var(--yellow);font-weight:400">· previous area — re-run Extract for the current rectangle</span>' : '');
  initPreview(); resize(); cancelAnimationFrame(raf); loop();
  if (model && model.userData.res === res) return;
  if (model) { scene.remove(model); model.traverse(o => { if (o.isMesh) o.geometry.dispose(); }); model = null; }
  $('pvmsg').style.display = 'none';
  model = buildModel(res); model.userData.res = res;
  scene.add(model); applyOptions();
  frameBox = new THREE.Box3().setFromObject(model);
  frameView();
}

// --------------------------------------------------------------- start
$('srv').className = 'ok';
$('srv').lastElementChild.textContent = 'ready · runs in your browser';
buildPhases();
loadZones();
log('Ready. Draw a rectangle or enter coordinates to begin.', 't');
