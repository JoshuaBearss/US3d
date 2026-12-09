// Building classification and procedural daylight facade textures (canvas).
// Each type gets {kind}_ground (512x128, one storey) and {kind}_upper (512x512, four storeys);
// horizontally a texture spans 4 bays of CELL_W metres and repeats along the walls.
import { rng as makeRng } from './util.js';

export const CELL_W = 4.0, FLOOR_H = 3.0, COLS = 4, ROWS = 4, PX = 128;

const S = a => new Set(a);
const HOUSE = S(['house', 'detached', 'semidetached_house', 'bungalow', 'terrace', 'villa', 'farm', 'cabin', 'static_caravan',
  'semi', 'semi-detached', 'townhouse', 'residential_house']);
const SHED = S(['garage', 'garages', 'shed', 'hut', 'kiosk', 'greenhouse', 'toilets', 'bunker', 'allotment_house', 'boathouse',
  'gatehouse', 'guardhouse', 'pavilion', 'outbuilding']);
const CANOPY = S(['roof', 'carport', 'canopy', 'gas_station_canopy']);
const APARTMENTS = S(['apartments', 'dormitory', 'residential', 'flats', 'condominium']);
const HOTEL = S(['hotel', 'motel']);
const OFFICE = S(['office', 'commercial']);
const RETAIL = S(['retail', 'supermarket', 'shop', 'mall', 'store', 'restaurant', 'fast_food']);
const INDUSTRIAL = S(['industrial', 'warehouse', 'manufacture', 'factory', 'hangar', 'storage', 'barn', 'farm_auxiliary',
  'service', 'depot', 'power', 'silo', 'data_center']);
const CHURCH = S(['church', 'chapel', 'cathedral', 'mosque', 'temple', 'synagogue', 'religious', 'shrine', 'monastery']);
const CIVIC = S(['school', 'university', 'college', 'hospital', 'public', 'civic', 'government', 'fire_station', 'train_station',
  'transportation', 'kindergarten', 'stadium', 'sports_hall', 'library', 'museum', 'courthouse', 'police', 'townhall', 'clinic']);
const CIVIC_AMENITY = S(['school', 'college', 'university', 'hospital', 'townhall', 'library', 'theatre', 'courthouse', 'police',
  'fire_station', 'arts_centre', 'community_centre', 'clinic', 'kindergarten', 'events_venue', 'public_building']);

export const DEFAULT_HEIGHT = { house: 4.2, shed: 3.0, canopy: 5.0, apartments: 12.0, hotel: 18.0, office_glass: 30.0,
  commercial: 9.0, retail: 6.0, industrial: 8.0, civic: 10.0, church: 11.0, parking: 12.0 };
export const KIND_LABEL = { house: 'House', shed: 'Garage / shed', canopy: 'Roof / canopy', apartments: 'Apartments',
  hotel: 'Hotel', office_glass: 'Office tower (glass)', commercial: 'Commercial / office', retail: 'Retail',
  industrial: 'Industrial / warehouse', civic: 'Civic / school', church: 'Place of worship', parking: 'Parking garage' };

export function classify(tags, area, h) {
  const b = String(tags.building ?? 'yes').toLowerCase(), amen = String(tags.amenity ?? '').toLowerCase();
  if (b === 'parking' || amen === 'parking' || tags.parking === 'multi-storey') return 'parking';
  if (CANOPY.has(b) || (amen === 'fuel' && (b === 'roof' || b === 'yes') && area < 800 && (h || 0) < 8)) return 'canopy';
  if (CHURCH.has(b) || amen === 'place_of_worship') return 'church';
  if (HOUSE.has(b)) return area < 45 ? 'shed' : 'house';
  if (SHED.has(b)) return 'shed';
  if (HOTEL.has(b) || tags.tourism === 'hotel' || tags.tourism === 'motel') return 'hotel';
  if (CIVIC.has(b) || CIVIC_AMENITY.has(amen)) return 'civic';
  if (INDUSTRIAL.has(b)) return 'industrial';
  if (RETAIL.has(b) || tags.shop) return 'retail';
  if (APARTMENTS.has(b)) return b === 'residential' && area < 350 && (h == null || h < 9) ? 'house' : 'apartments';
  if (OFFICE.has(b)) return (h || 0) >= 25 ? 'office_glass' : 'commercial';
  if (h != null) { if (h >= 25) return 'office_glass'; if (h >= 9) return 'commercial'; }
  if (area < 45) return 'shed';
  if (area < 400) return 'house';
  if (area < 5000) return 'commercial';
  return 'industrial';
}

export function houseVariant(id) {
  let h = 2166136261;
  for (const c of String(id)) h = Math.imul(h ^ c.charCodeAt(0), 16777619) >>> 0;
  return 'house_' + 'abc'[h % 3];
}

// ------------------------------------------------------------- drawing
const px = (x, y) => [Math.round(x / CELL_W * PX), Math.round(y / FLOOR_H * PX)];
const rgb = c => `rgb(${c.map(v => Math.max(0, Math.min(255, Math.round(v)))).join(',')})`;

class Painter {
  constructor(w, h, rnd) { this.c = new OffscreenCanvas(w, h); this.x = this.c.getContext('2d', { willReadFrequently: true }); this.w = w; this.h = h; this.r = rnd; }
  box(X0, Y0, X1, Y1, color) { this.x.fillStyle = rgb(color); this.x.fillRect(X0, Y0, X1 - X0 + 1, Y1 - Y0 + 1); }   // inclusive
  rect(x0, y0, x1, y1, oy, color) { const a = px(x0, y0), b = px(x1, y1); this.x.fillStyle = rgb(color); this.x.fillRect(a[0], a[1] + oy, b[0] - a[0], b[1] - a[1]); }
  line(x0, y0, x1, y1, color, width = 1) {
    const g = this.x; g.strokeStyle = rgb(color); g.lineWidth = width;
    g.beginPath(); g.moveTo(x0 + 0.5, y0 + 0.5); g.lineTo(x1 + 0.5, y1 + 0.5); g.stroke();
  }
  wall(color, noise = 7, grain = null) {
    const { w, h, r } = this, img = this.x.createImageData(w, h), d = img.data;
    const brickN = grain === 'brick' ? Array.from({ length: (Math.floor(h / 6) + 1) * (Math.floor(w / 14) + 2) }, () => r.normal(9)) : null;
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      let c = color.slice(), nz = noise ? r.normal(noise) : 0;
      if (grain === 'siding' && y % 8 === 0) c = c.map(v => v * 0.84);
      if (grain === 'brick') {
        const row = Math.floor(y / 6), off = row % 2 ? 0 : 7;
        if (y % 6 === 0 || (x - off) % 14 === 0 && x >= off) c = [200, 196, 186];
        nz += brickN[row * (Math.floor(w / 14) + 2) + Math.floor(x / 14)];
      }
      if (grain === 'ribs') { const m = x % 10; if (m < 2) c = c.map(v => v * 0.82); else if (m === 2) c = c.map(v => v * 1.08); }
      if (grain === 'concrete') nz += r.normal(4);
      const i = (y * w + x) * 4;
      d[i] = c[0] + nz; d[i + 1] = c[1] + nz; d[i + 2] = c[2] + nz; d[i + 3] = 255;
    }
    this.x.putImageData(img, 0, 0);
  }
  glass(x0, y0, x1, y1, oy, { tint = [52, 70, 92], frame = [235, 235, 230], fw = 3, mull = null } = {}) {
    const a = px(x0, y0), b = px(x1, y1), X0 = a[0], Y0 = a[1] + oy, X1 = b[0] - 1, Y1 = b[1] + oy - 1;
    if (frame) this.box(X0 - fw, Y0 - fw, X1 + fw, Y1 + fw, frame);
    const hg = Math.max(Y1 - Y0, 1), jit = this.r.int(-8, 8);
    for (let y = Y0, i = 0; y <= Y1; y++, i++) {
      const t = i / hg;
      this.box(X0, y, X1, y, tint.map(v => v + (95 - 60 * t) + jit));
    }
    this.line(X0 + (X1 - X0) * 0.25, Y0, X0 + (X1 - X0) * 0.05, Y1, tint.map(v => Math.min(255, v + 45)), 2);
    if (mull) { const mx = Math.floor((X0 + X1) / 2); this.line(mx, Y0, mx, Y1, mull, 2); }
  }
  door(x0, x1, oy, color, { glass = false, h = 2.3 } = {}) {
    const a = px(x0, FLOOR_H - h), b = px(x1, FLOOR_H);
    this.box(a[0] - 3, a[1] + oy - 3, b[0] + 2, b[1] + oy - 1, [225, 225, 220]);
    if (glass) this.glass(x0, FLOOR_H - h, x1, FLOOR_H, oy, { frame: [60, 62, 66], fw: 2, mull: [60, 62, 66] });
    else {
      this.box(a[0], a[1] + oy, b[0] - 1, b[1] + oy - 1, color);
      this.box(a[0] + 4, a[1] + oy + 8, b[0] - 5, a[1] + oy + 8, color.map(v => v - 25));
    }
  }
  shadowBand(y, h = 6, s = 0.35) {
    const img = this.x.getImageData(0, y, this.w, Math.min(h, this.h - y)), d = img.data;
    for (let i = 0; i < img.height; i++) {
      const k = 1 - s * (1 - i / h);
      for (let x = 0; x < this.w; x++) { const j = (i * this.w + x) * 4; d[j] *= k; d[j + 1] *= k; d[j + 2] *= k; }
    }
    this.x.putImageData(img, 0, y);
  }
  smooth() {   // Pillow ImageFilter.SMOOTH: 3x3 kernel, centre 5, others 1, /13
    const { w, h } = this, src = this.x.getImageData(0, 0, w, h), out = this.x.createImageData(w, h), s = src.data, o = out.data;
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) for (let ch = 0; ch < 3; ch++) {
      let acc = 0;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const xx = Math.min(Math.max(x + dx, 0), w - 1), yy = Math.min(Math.max(y + dy, 0), h - 1);
        acc += s[(yy * w + xx) * 4 + ch] * (dx || dy ? 1 : 5);
      }
      o[(y * w + x) * 4 + ch] = acc / 13; o[(y * w + x) * 4 + 3] = 255;
    }
    this.x.putImageData(out, 0, 0);
  }
}

const HOUSE_COLORS = { house_a: [226, 214, 188], house_b: [236, 234, 226], house_c: [205, 190, 166] };

/** Texture canvas for kind ('house_a', 'office_glass', ...) and part ('ground' | 'upper'). */
export function draw(kind, part, seed = 11) {
  const W = PX * COLS, H = part === 'ground' ? PX : PX * ROWS, floors = [...Array(H / PX).keys()];
  const p = new Painter(W, H, makeRng(`${kind}-${part}-${seed}`)), g = part === 'ground';
  const base = kind.startsWith('house') ? 'house' : kind;

  if (base === 'house') {
    p.wall(HOUSE_COLORS[kind], 6);
    for (const f of floors) {
      const oy = f * PX;
      for (let c = 0; c < COLS; c++) {
        const x = c * CELL_W;
        if (g && c === 1) p.door(x + 1.4, x + 2.4, oy, [120, 84, 58]);
        else if (g && c === 3) {    // garage door
          const a = px(x + 0.6, FLOOR_H - 2.2), b = px(x + 3.4, FLOOR_H);
          p.box(a[0], a[1] + oy, b[0], b[1] + oy - 1, [238, 238, 232]);
          for (let k = 0; k < 4; k++) { const yy = a[1] + oy + Math.floor((b[1] - a[1]) * (k + 1) / 5); p.line(a[0], yy, b[0], yy, [200, 200, 194], 2); }
        } else {
          p.glass(x + 1.25, 0.9, x + 2.75, 2.3, oy, { mull: [240, 240, 236] });
          for (const sx of [x + 0.85, x + 2.8]) p.rect(sx, 0.9, sx + 0.35, 2.3, oy, [70, 88, 84]);   // shutters
        }
      }
      p.rect(0, 0, CELL_W * COLS, 0.22, oy, [245, 245, 240]);   // fascia
      p.shadowBand(oy + px(0, 0.22)[1], 8);
      p.rect(0, FLOOR_H - 0.18, CELL_W * COLS, FLOOR_H, oy, [150, 145, 135]);   // foundation
    }
    p.smooth(); return p.c;
  }
  if (kind === 'shed') {
    p.wall([196, 192, 180], 5, 'siding');
    for (const f of floors) { if (g) p.door(1.3, 2.3, f * PX, [140, 136, 126]); p.rect(0, 0, 16, 0.18, f * PX, [232, 232, 228]); }
    return p.c;
  }
  if (kind === 'canopy') {
    p.wall([205, 205, 200], 4, 'concrete');
    for (const f of floors) p.rect(0, 0, 16, 0.6, f * PX, f === 0 ? [232, 72, 60] : [190, 190, 186]);
    return p.c;
  }
  if (kind === 'apartments' || kind === 'hotel') {
    const col = kind === 'apartments' ? [232, 222, 200] : [240, 240, 238];
    p.wall(col, 5);
    for (const f of floors) {
      const oy = f * PX;
      for (let c = 0; c < COLS; c++) {
        const x = c * CELL_W;
        if (g && c === 0) {
          p.door(x + 0.6, x + 3.4, oy, [0, 0, 0], { glass: true, h: 2.6 });
          p.rect(x + 0.3, FLOOR_H - 2.85, x + 3.7, FLOOR_H - 2.6, oy, [90, 96, 104]);
        } else if (kind === 'hotel') {
          p.glass(x + 0.5, 0.5, x + 3.5, 2.5, oy, { tint: [60, 90, 120], frame: [205, 208, 212], mull: [205, 208, 212] });
        } else {
          p.glass(x + 0.5, 0.8, x + 1.6, 2.3, oy);
          p.glass(x + 2.2, 0.6, x + 3.5, 2.7, oy, { mull: [235, 235, 230] });
          if (!g && c % 2 === 1) {   // balcony
            p.rect(x + 2.0, 1.85, x + 3.7, 2.75, oy, [200, 196, 186]);
            for (let k = 0; k < 8; k++) { const xx = x + 2.05 + k * 0.21; p.rect(xx, 1.9, xx + 0.04, 2.7, oy, [150, 150, 150]); }
          }
        }
      }
      p.rect(0, FLOOR_H - 0.12, 16, FLOOR_H, oy, col.map(v => Math.floor(v * 0.85)));
    }
    return p.c;
  }
  if (kind === 'office_glass') {
    p.box(0, 0, W - 1, H - 1, [40, 60, 78]);
    for (const f of floors) {
      const oy = f * PX;
      if (g) {
        for (let c = 0; c < COLS * 2; c++) { const x = c * CELL_W / 2; p.glass(x + 0.06, 0.4, x + 1.94, FLOOR_H, oy, { tint: [38, 46, 52], frame: [150, 156, 160], fw: 2 }); }
        p.rect(0, 0, 16, 0.4, oy, [150, 156, 160]);
        continue;
      }
      for (let c = 0; c < COLS * 3; c++) {
        const x = c * CELL_W / 3, tint = [46 + p.r.int(-6, 6), 78 + p.r.int(-8, 8), 100 + p.r.int(-8, 10)];
        p.glass(x + 0.04, 0.05, x + CELL_W / 3 - 0.04, FLOOR_H - 0.7, oy, { tint, frame: [170, 178, 186], fw: 1 });
      }
      p.rect(0, FLOOR_H - 0.7, 16, FLOOR_H, oy, [84, 100, 116]);   // spandrel
      p.rect(0, FLOOR_H - 0.06, 16, FLOOR_H, oy, [170, 178, 186]);
    }
    p.smooth(); return p.c;
  }
  if (kind === 'commercial') {
    p.wall([214, 200, 176], 6);
    for (const f of floors) {
      const oy = f * PX;
      if (g) {
        for (let c = 0; c < COLS; c++) { const x = c * CELL_W; p.glass(x + 0.25, 0.75, x + 3.75, FLOOR_H - 0.05, oy, { tint: [40, 50, 58], frame: [70, 72, 76], fw: 3, mull: [70, 72, 76] }); }
        p.rect(0, 0.3, 16, 0.65, oy, [64, 82, 92]);   // awning / sign band
        continue;
      }
      p.glass(0.3, 0.8, 15.7, 2.2, oy, { tint: [50, 72, 90], frame: [180, 175, 165], fw: 2 });   // ribbon window
      for (let c = 0; c < COLS * 2 + 1; c++) p.rect(c * 2.0 - 0.06, 0.8, c * 2.0 + 0.06, 2.2, oy, [180, 175, 165]);
    }
    return p.c;
  }
  if (kind === 'retail') {
    p.wall([228, 220, 204], 5);
    for (const f of floors) {
      const oy = f * PX;
      if (g) {
        p.rect(0, 0, 16, 0.75, oy, [150, 48, 42]);   // sign band
        for (let c = 0; c < COLS; c++) {
          const x = c * CELL_W;
          if (c === 2) p.door(x + 1.0, x + 3.0, oy, [0, 0, 0], { glass: true, h: 2.2 });
          else p.glass(x + 0.2, 0.95, x + 3.8, FLOOR_H - 0.35, oy, { tint: [46, 56, 64], frame: [90, 90, 92], fw: 2 });
        }
        continue;
      }
      p.rect(0, 0, 16, 0.3, oy, [200, 192, 176]);   // cornice
    }
    return p.c;
  }
  if (kind === 'industrial') {
    p.wall([190, 194, 196], 3, 'ribs');
    for (const f of floors) {
      const oy = f * PX;
      if (g) {
        const a = px(0.5, FLOOR_H - 2.8), b = px(3.5, FLOOR_H);
        p.box(a[0], a[1] + oy, b[0], b[1] + oy - 1, [150, 154, 158]);
        for (let k = 0; k < b[1] - a[1]; k += 5) p.box(a[0], a[1] + oy + k, b[0], a[1] + oy + k, [128, 132, 136]);
        p.door(9.2, 10.1, oy, [96, 110, 128]);
      } else if (f === 0) p.glass(0.4, 1.3, 15.6, 1.9, oy, { frame: [150, 154, 158], fw: 1 });
    }
    return p.c;
  }
  if (kind === 'civic') {
    p.wall([166, 86, 64], 0, 'brick');
    for (const f of floors) {
      const oy = f * PX;
      for (let c = 0; c < COLS; c++) {
        const x = c * CELL_W;
        if (g && c === 1) {
          p.door(x + 0.9, x + 3.1, oy, [0, 0, 0], { glass: true, h: 2.5 });
          p.rect(x + 0.6, FLOOR_H - 2.8, x + 3.4, FLOOR_H - 2.5, oy, [225, 220, 205]);
        } else {
          p.glass(x + 0.9, 0.5, x + 3.1, 2.4, oy, { frame: [240, 238, 230], mull: [240, 238, 230] });
          p.rect(x + 0.7, 2.4, x + 3.3, 2.55, oy, [225, 220, 205]);
        }
      }
      p.rect(0, 0, 16, 0.15, oy, [225, 220, 205]);
    }
    return p.c;
  }
  if (kind === 'church') {
    p.wall([232, 226, 210], 5);
    const ell = (x0, y0, x1, y1, color) => { p.x.fillStyle = rgb(color); p.x.beginPath(); p.x.ellipse((x0 + x1) / 2, (y0 + y1) / 2, (x1 - x0) / 2, (y1 - y0) / 2, 0, 0, Math.PI * 2); p.x.fill(); };
    for (const f of floors) {
      const oy = f * PX;
      for (let c = 0; c < COLS; c++) {
        const x = c * CELL_W;
        if (g && c === 1) {
          const a = px(x + 1.0, 0.4), b = px(x + 3.0, FLOOR_H);
          p.box(a[0], a[1] + oy + 30, b[0], b[1] + oy - 1, [110, 70, 46]);
          ell(a[0], a[1] + oy, b[0], a[1] + oy + 60, [110, 70, 46]);
          continue;
        }
        const a = px(x + 1.4, 0.35), b = px(x + 2.6, 2.75), wd = b[0] - a[0];
        ell(a[0], a[1] + oy, b[0], a[1] + oy + wd, [238, 236, 228]);
        p.box(a[0], a[1] + oy + Math.floor(wd / 2), b[0], b[1] + oy, [238, 236, 228]);
        p.glass(x + 1.5, 0.55, x + 2.5, 2.65, oy, { tint: [70, 60, 96], frame: null });
      }
    }
    p.smooth(); return p.c;
  }
  if (kind === 'parking') {
    p.wall([178, 178, 174], 4, 'concrete');
    for (const f of floors) {
      const oy = f * PX;
      p.rect(0, 0.35, 16, 1.85, oy, [34, 36, 38]);   // open deck
      for (let c = 0; c <= COLS; c++) p.rect(c * CELL_W - 0.2, 0.35, c * CELL_W + 0.2, 1.85, oy, [165, 165, 160]);
      p.rect(0, 1.85, 16, 1.95, oy, [140, 140, 136]);
      if (g) p.rect(5.0, 0.35, 11.0, FLOOR_H, oy, [30, 32, 34]);
    }
    return p.c;
  }
  throw new Error(`unknown facade kind ${kind}`);
}
