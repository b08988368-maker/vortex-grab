#!/usr/bin/env node
/**
 * Zero-dependency PNG/ICO icon generator for VortexGrab.
 * Produces valid RGBA PNGs (16, 48, 128, 512) plus a multi-size Windows .ico
 * using only node:zlib + node:fs (no external image dependencies).
 *
 * Design: Matte Mercedes-AMG "Magno" Black - a rounded squircle in obsidian
 * carbon with a gunmetal inner rim, an AMG crimson top highlight arc, and a
 * titanium-white turbine/vortex ring holding a bold downward grab arrow with
 * a crimson core accent. 4x supersampled for crisp edges at every size.
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const EXT_ICONS_DIR = path.resolve(ROOT, 'extension', 'icons');
const DESKTOP_BUILD_DIR = path.resolve(ROOT, 'desktop', 'build');

const EXT_SIZES = [16, 48, 128];
const MASTER_SIZE = 512;
const ICO_SIZES = [16, 32, 48, 64, 128, 256];

// --- PNG encoder -----------------------------------------------------------

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function encodePng(width, height, rgba) {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;   // bit depth
  ihdr[9] = 6;   // colour type RGBA
  ihdr[10] = 0;  // compression
  ihdr[11] = 0;  // filter
  ihdr[12] = 0;  // interlace

  // Each scanline prefixed with filter byte 0 (None)
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0;
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, y * stride + stride);
  }
  const idat = zlib.deflateSync(raw, { level: 9 });

  return Buffer.concat([
    signature,
    chunk('IHDR', ihdr),
    chunk('IDAT', idat),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

// --- Multi-size Windows .ico writer ----------------------------------------
// ICONDIR (6 bytes) + one ICONDIRENTRY (16 bytes) per image + raw PNG data.
// Windows Vista+ accepts PNG-compressed entries for any size (alpha kept).

function encodeIco(pngBuffers) {
  const count = pngBuffers.length;
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);          // reserved
  header.writeUInt16LE(1, 2);          // type: 1 = icon
  header.writeUInt16LE(count, 4);      // image count

  const entrySize = 16;
  const dataOffset = 6 + entrySize * count;
  const entries = [];
  let offset = dataOffset;
  for (const { size, buf } of pngBuffers) {
    const entry = Buffer.alloc(entrySize);
    entry[0] = size === 256 ? 0 : size;  // width  (0 means 256)
    entry[1] = size === 256 ? 0 : size;  // height (0 means 256)
    entry[2] = 0;                        // colour palette count
    entry[3] = 0;                        // reserved
    entry.writeUInt16LE(1, 4);           // colour planes
    entry.writeUInt16LE(32, 6);          // bits per pixel
    entry.writeUInt32LE(buf.length, 8);  // data size
    entry.writeUInt32LE(offset, 12);     // data offset
    entries.push(entry);
    offset += buf.length;
  }

  return Buffer.concat([header, ...entries, ...pngBuffers.map((e) => e.buf)]);
}

// --- Palette / artwork -----------------------------------------------------

const hex = (h) => [
  parseInt(h.slice(1, 3), 16),
  parseInt(h.slice(3, 5), 16),
  parseInt(h.slice(5, 7), 16),
];

const BG_TOP = hex('#0A0B0D');      // Matte Obsidian Carbon (top)
const BG_BOTTOM = hex('#14161A');   // Matte Obsidian Carbon (bottom)
const RIM = hex('#262A32');         // Gunmetal inner rim
const CRIMSON_TOP = hex('#FF4D63'); // AMG Crimson (bright end)
const CRIMSON = hex('#EF233C');     // AMG Performance Crimson
const TITANIUM = hex('#F4F5F7');    // Brushed Titanium White

const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);
const lerp = (a, b, t) => a + (b - a) * t;
const mixRgb = (a, b, t) => [
  Math.round(lerp(a[0], b[0], t)),
  Math.round(lerp(a[1], b[1], t)),
  Math.round(lerp(a[2], b[2], t)),
];

/** Signed-distance for a rounded rectangle (returns <0 inside). */
function sdRoundRect(px, py, cx, cy, hw, hh, r) {
  const qx = Math.abs(px - cx) - (hw - r);
  const qy = Math.abs(py - cy) - (hh - r);
  const ax = Math.max(qx, 0);
  const ay = Math.max(qy, 0);
  return Math.hypot(ax, ay) + Math.min(Math.max(qx, qy), 0) - r;
}

function sdCircle(px, py, cx, cy, r) {
  return Math.hypot(px - cx, py - cy) - r;
}

/** Signed distance for a downward triangle (apex at bottom). */
function sdDownTriangle(px, py, cx, top, bottom, halfTop) {
  const midY = (top + bottom) / 2;
  const halfH = (bottom - top) / 2;
  // Distance outside the vertical extent
  const dy = Math.abs(py - midY) - halfH;
  if (dy > 0) {
    // Outside vertically: approximate with the apex/edge distance
    return Math.max(Math.hypot(px - cx, py - top) - 0.0001, dy);
  }
  const t = clamp01((py - top) / (bottom - top));
  const halfAt = halfTop * (1 - t);
  const dx = Math.abs(px - cx) - halfAt;
  return Math.max(dx, dy);
}

/** Anti-aliased coverage from a signed distance, 1px feather. */
function cov(d, feather) {
  return clamp01(0.5 - d / feather);
}

/**
 * Renders the Matte Black AMG icon at `size` px, 4x supersampled.
 * Layers, back to front:
 *   1. rounded squircle plate, obsidian-carbon vertical gradient
 *   2. gunmetal inner rim inset from the plate edge
 *   3. AMG crimson top highlight arc hugging the rim
 *   4. titanium turbine/vortex ring (blade gap at 12 o'clock)
 *   5. crimson core caliper bar behind the arrowhead
 *   6. bold titanium downward grab arrow on top
 */
function renderIcon(size) {
  const SS = 4; // supersampling factor for smooth edges
  const W = size * SS;
  const u = W / 100; // design unit
  const feather = Math.max(0.9, 1.1 * SS);

  const out = Buffer.alloc(size * size * 4, 0);
  const accum = new Float64Array(size * size * 4);

  const cx = W / 2;
  const cy = W / 2;
  const plateRadius = 0.22 * W;
  const plateHalf = W / 2 - 0.5;

  // Turbine ring geometry: thin precision band with an open top gap
  const ringR = 34 * u;
  const ringHalf = 2.6 * u;
  const gapHalf = 0.42; // radians either side of 12 o'clock

  // Arrow geometry
  const shaftHalf = 6.2 * u;
  const shaftTop = cy - 24 * u;
  const shaftBottom = cy + 2 * u;
  const headTop = cy - 1 * u;
  const headBottom = cy + 27 * u;
  const headHalf = 17.5 * u;

  // Crimson core caliper bar: a slim accent peeking out either side of the
  // arrowhead's widest point (like an AMG brake caliper behind a wheel).
  const coreTop = cy + 0.5 * u;
  const coreBottom = cy + 4.5 * u;
  const coreHalfW = 17.5 * u;

  for (let sy = 0; sy < W; sy++) {
    for (let sx = 0; sx < W; sx++) {
      const px = sx + 0.5;
      const py = sy + 0.5;

      // 1. Squircle plate mask
      const plateD = sdRoundRect(px, py, cx, cy, plateHalf, plateHalf, plateRadius);
      const plateCov = cov(plateD, feather);
      if (plateCov <= 0) continue;

      // Matte obsidian carbon vertical gradient
      let col = mixRgb(BG_TOP, BG_BOTTOM, clamp01(py / W));

      // 2. Gunmetal inner rim: thin band just inside the plate edge
      const rimOuter = sdRoundRect(
        px, py, cx, cy,
        plateHalf - 1.4 * u, plateHalf - 1.4 * u, plateRadius - 1.4 * u
      );
      const rimInner = sdRoundRect(
        px, py, cx, cy,
        plateHalf - 2.8 * u, plateHalf - 2.8 * u, plateRadius - 2.8 * u
      );
      const rimCov = cov(rimInner, feather) - cov(rimOuter, feather);
      if (rimCov > 0) col = mixRgb(col, RIM, rimCov);

      // 3. AMG crimson top highlight arc: a glow band INSIDE the top rim
      //    (brightest at 12 o'clock, fading toward 3 and 9 o'clock)
      if (py < cy) {
        const arcCenterY = cy - plateHalf + 5.0 * u;
        const arcD = Math.abs(py - arcCenterY) - 3.2 * u;
        const arcCov = cov(arcD, feather);
        const sideFade = clamp01(1 - Math.abs(px - cx) / (plateRadius * 0.78));
        const rimGuard = cov(rimInner - 0.5, feather); // never paint over the rim
        const arcStrength = arcCov * sideFade * rimGuard;
        if (arcStrength > 0) {
          col = mixRgb(col, CRIMSON_TOP, arcStrength * 0.8);
        }
      }

      // 4. Titanium turbine/vortex ring with an open blade gap at the top
      let ringCov = cov(Math.abs(sdCircle(px, py, cx, cy, ringR)) - ringHalf, feather);
      if (ringCov > 0) {
        // Angle clockwise from 12 o'clock: atan2(dx, -dy)
        const ang = Math.atan2(px - cx, -(py - cy));
        if (Math.abs(ang) < gapHalf) {
          // Feather the gap cut so it doesn't alias at 16px
          const gapEdge = clamp01((Math.abs(ang) - (gapHalf - 0.09)) / 0.09);
          ringCov *= gapEdge;
        }
        if (ringCov > 0) col = mixRgb(col, TITANIUM, ringCov);
      }

      // 5. Crimson core caliper bar (behind the arrow, brighter at the core)
      const coreD = sdRoundRect(
        px, py, cx,
        (coreTop + coreBottom) / 2,
        coreHalfW,
        (coreBottom - coreTop) / 2,
        3.4 * u
      );
      let coreCov = cov(coreD, feather);

      // 6. Bold titanium downward grab arrow (shaft + head) on top
      const shaftD = sdRoundRect(
        px, py, cx,
        (shaftTop + shaftBottom) / 2,
        shaftHalf,
        (shaftBottom - shaftTop) / 2,
        2.2 * u
      );
      const headD = sdDownTriangle(px, py, cx, headTop, headBottom, headHalf);
      const arrowCov = cov(Math.min(shaftD, headD), feather);

      // Arrow wins over the core bar where they overlap
      coreCov *= 1 - arrowCov;
      if (coreCov > 0) {
        const coreY = clamp01((py - coreTop) / (coreBottom - coreTop));
        col = mixRgb(col, mixRgb(CRIMSON_TOP, CRIMSON, coreY), coreCov * 0.92);
      }
      if (arrowCov > 0) col = mixRgb(col, TITANIUM, arrowCov);

      const ox = Math.floor(sx / SS);
      const oy = Math.floor(sy / SS);
      const idx = (oy * size + ox) * 4;
      accum[idx] += col[0] * plateCov;
      accum[idx + 1] += col[1] * plateCov;
      accum[idx + 2] += col[2] * plateCov;
      accum[idx + 3] += 255 * plateCov;
    }
  }

  const samplesPerPixel = SS * SS;
  for (let i = 0; i < size * size; i++) {
    const a = accum[i * 4 + 3] / samplesPerPixel;
    const r = accum[i * 4] / samplesPerPixel;
    const g = accum[i * 4 + 1] / samplesPerPixel;
    const b = accum[i * 4 + 2] / samplesPerPixel;
    // Un-premultiply so colours stay vivid where alpha is partial
    const alpha01 = a / 255;
    out[i * 4] = alpha01 > 0 ? Math.min(255, Math.round(r / alpha01)) : 0;
    out[i * 4 + 1] = alpha01 > 0 ? Math.min(255, Math.round(g / alpha01)) : 0;
    out[i * 4 + 2] = alpha01 > 0 ? Math.min(255, Math.round(b / alpha01)) : 0;
    out[i * 4 + 3] = Math.round(a);
  }
  return out;
}

// --- Main -----------------------------------------------------------------

fs.mkdirSync(EXT_ICONS_DIR, { recursive: true });
fs.mkdirSync(DESKTOP_BUILD_DIR, { recursive: true });

/** @type {Map<number, Buffer>} */
const pngBySize = new Map();

for (const size of EXT_SIZES) {
  const rgba = renderIcon(size);
  const png = encodePng(size, size, rgba);
  pngBySize.set(size, png);
  const target = path.join(EXT_ICONS_DIR, `icon${size}.png`);
  fs.writeFileSync(target, png);
  console.log(`[icons] wrote ${path.relative(ROOT, target)} (${size}x${size}, ${png.length} bytes)`);
}

// 512x512 master PNG for electron-builder buildResources
{
  const rgba = renderIcon(MASTER_SIZE);
  const png = encodePng(MASTER_SIZE, MASTER_SIZE, rgba);
  pngBySize.set(MASTER_SIZE, png);
  const target = path.join(DESKTOP_BUILD_DIR, 'icon.png');
  fs.writeFileSync(target, png);
  console.log(
    `[icons] wrote ${path.relative(ROOT, target)} (${MASTER_SIZE}x${MASTER_SIZE}, ${png.length} bytes)`
  );
}

// Multi-size Windows .ico with PNG-compressed entries
{
  const pngs = [];
  for (const size of ICO_SIZES) {
    let png = pngBySize.get(size);
    if (!png) {
      png = encodePng(size, size, renderIcon(size));
      pngBySize.set(size, png);
    }
    pngs.push({ size, buf: png });
  }
  const ico = encodeIco(pngs);
  const target = path.join(DESKTOP_BUILD_DIR, 'icon.ico');
  fs.writeFileSync(target, ico);
  console.log(
    `[icons] wrote ${path.relative(ROOT, target)} (${ICO_SIZES.join('/')} sizes, ${ico.length} bytes)`
  );
}

console.log('[icons] done');
