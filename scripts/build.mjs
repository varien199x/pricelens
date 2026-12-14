import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const srcExtDir = path.join(rootDir, 'src', 'extension');
const srcCoreDir = path.join(rootDir, 'src', 'core');
const distExtDir = path.join(rootDir, 'dist', 'extension');

// Pure-Node minimal RGBA PNG encoder (zero external dependencies)
const crcTable = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) {
    c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  }
  crcTable[n] = c >>> 0;
}

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcInput = Buffer.concat([typeBuf, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function renderIconPng(size) {
  const stride = size * 4 + 1;
  const raw = Buffer.alloc(stride * size);
  const cx = size / 2;
  const cy = size / 2;
  const lensCx = size * 0.45;
  const lensCy = size * 0.45;
  const lensR = size * 0.25;
  const ringT = Math.max(1.5, size * 0.085);

  for (let y = 0; y < size; y++) {
    raw[y * stride] = 0; // filter None
    for (let x = 0; x < size; x++) {
      // Rounded square badge background (#0f172a) with crisp border (#38bdf8)
      const pad = size * 0.06;
      const rad = size * 0.22;
      const dx = Math.max(Math.abs(x + 0.5 - cx) - (size / 2 - pad - rad), 0);
      const dy = Math.max(Math.abs(y + 0.5 - cy) - (size / 2 - pad - rad), 0);
      const distBox = Math.hypot(dx, dy) - rad;

      let r = 0, g = 0, b = 0, a = 0;
      if (distBox <= 0) {
        r = 15; g = 23; b = 42; a = 255;
        if (distBox > -Math.max(1.2, size * 0.05)) {
          r = 45; g = 65; b = 90;
        }
        // Magnifying glass ring (#38bdf8)
        const dLens = Math.hypot(x + 0.5 - lensCx, y + 0.5 - lensCy);
        if (Math.abs(dLens - lensR) <= ringT / 2) {
          r = 56; g = 189; b = 248;
        } else if (dLens < lensR - ringT / 2) {
          // Split glass inside lens (left dark slate, right subtle emerald tint representing price diff)
          if (x < lensCx) {
            r = 22; g = 34; b = 52;
          } else {
            r = 20; g = 75; b = 62;
          }
        }
        // Diagonal lens handle
        const hx = (x + 0.5) - (lensCx + lensR * 0.72);
        const hy = (y + 0.5) - (lensCy + lensR * 0.72);
        const proj = (hx + hy) / Math.SQRT2;
        const perp = Math.abs(hx - hy) / Math.SQRT2;
        if (proj >= -ringT * 0.2 && proj <= size * 0.24 && perp <= ringT * 0.55) {
          r = 56; g = 189; b = 248;
        }
      }

      const off = y * stride + 1 + x * 4;
      raw[off] = r;
      raw[off + 1] = g;
      raw[off + 2] = b;
      raw[off + 3] = a;
    }
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const idat = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0))
  ]);
}

function copyDirRecursive(src, dest) {
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, entry.name);
    const d = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      copyDirRecursive(s, d);
    } else {
      fs.copyFileSync(s, d);
    }
  }
}

function totalBytes(dir) {
  let total = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    total += entry.isDirectory() ? totalBytes(full) : fs.statSync(full).size;
  }
  return total;
}

fs.rmSync(distExtDir, { recursive: true, force: true });
copyDirRecursive(srcExtDir, distExtDir);
copyDirRecursive(srcCoreDir, path.join(distExtDir, 'core'));

const iconsDir = path.join(distExtDir, 'icons');
fs.mkdirSync(iconsDir, { recursive: true });
for (const sz of [16, 48, 128]) {
  fs.writeFileSync(path.join(iconsDir, `icon${sz}.png`), renderIconPng(sz));
}

const bytes = totalBytes(distExtDir);
console.log(`Built PriceLens MV3 extension -> ${distExtDir} (${(bytes / 1024).toFixed(1)} KiB, 0 external deps)`);
