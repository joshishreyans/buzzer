// Generates every logo asset from scripts/brand.mjs. No dependencies: rasterises
// the geometry itself and writes PNG / ICO with Node's zlib.
//   node scripts/make-icons.mjs
import { deflateSync } from "node:zlib";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { markSvg, sample } from "./brand.mjs";

const root = join(import.meta.dirname, "..");
const out = join(root, "client", "brand");
mkdirSync(out, { recursive: true });

/** Rasterise at `size` px with 4×4 supersampling. Returns RGBA buffer. */
function raster(size, opts) {
  const SS = 4, buf = Buffer.alloc(size * size * 4);
  for (let py = 0; py < size; py++) {
    for (let px = 0; px < size; px++) {
      let r = 0, g = 0, b = 0, a = 0;
      for (let sy = 0; sy < SS; sy++) {
        for (let sx = 0; sx < SS; sx++) {
          const x = ((px + (sx + 0.5) / SS) / size) * 64, y = ((py + (sy + 0.5) / SS) / size) * 64;
          const c = sample(x, y, opts);
          if (c) { const w = c[3] / 255; r += c[0] * w; g += c[1] * w; b += c[2] * w; a += w; }
        }
      }
      const n = SS * SS, i = (py * size + px) * 4;
      buf[i] = a ? Math.round(r / a) : 0;
      buf[i + 1] = a ? Math.round(g / a) : 0;
      buf[i + 2] = a ? Math.round(b / a) : 0;
      buf[i + 3] = Math.round((a / n) * 255);
    }
  }
  return buf;
}

const CRC = new Int32Array(256).map((_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c; });
const crc32 = (b) => { let c = -1; for (const x of b) c = CRC[(c ^ x) & 255] ^ (c >>> 8); return (c ^ -1) >>> 0; };
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}
function png(size, opts) {
  const rgba = raster(size, opts);
  const raw = Buffer.alloc(size * (size * 4 + 1));
  for (let y = 0; y < size; y++) rgba.copy(raw, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(size, 4); ihdr[8] = 8; ihdr[9] = 6;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw, { level: 9 })), chunk("IEND", Buffer.alloc(0))]);
}
function ico(pngs) {
  const head = Buffer.alloc(6); head.writeUInt16LE(1, 2); head.writeUInt16LE(pngs.length, 4);
  let offset = 6 + 16 * pngs.length;
  const dir = pngs.map(([size, data]) => {
    const e = Buffer.alloc(16);
    e[0] = size >= 256 ? 0 : size; e[1] = size >= 256 ? 0 : size;
    e.writeUInt16LE(1, 4); e.writeUInt16LE(32, 6); e.writeUInt32LE(data.length, 8); e.writeUInt32LE(offset, 12);
    offset += data.length;
    return e;
  });
  return Buffer.concat([head, ...dir, ...pngs.map(([, d]) => d)]);
}

writeFileSync(join(out, "mark.svg"), markSvg() + "\n");
writeFileSync(join(out, "icon.svg"), markSvg({ tile: true }) + "\n");
writeFileSync(join(out, "icon-180.png"), png(180, { tile: true }));
writeFileSync(join(out, "icon-512.png"), png(512, { tile: true }));
writeFileSync(join(out, "favicon.ico"), ico([16, 32, 48].map((s) => [s, png(s, { tile: true })])));
writeFileSync(join(out, "app.ico"), ico([16, 24, 32, 48, 64, 128, 256].map((s) => [s, png(s, { tile: true })])));
console.log("Wrote logo assets to client/brand/");
