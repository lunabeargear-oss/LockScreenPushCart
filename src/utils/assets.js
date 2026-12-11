'use strict';

const zlib = require('zlib');

/**
 * Pure-Node PNG generator for Apple Wallet required icons (`icon.png`, `icon@2x.png`, `logo.png`).
 * Avoids native C++ dependencies like sharp/canvas so deploys on Render work cleanly out of the box.
 */
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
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

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function hexToRgb(hex) {
  const clean = String(hex || '#1E293B').replace('#', '');
  const full = clean.length === 3
    ? clean.split('').map((c) => c + c).join('')
    : clean.padEnd(6, '0').slice(0, 6);
  const n = parseInt(full, 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

function generateBrandPng(width, height, bgHex, accentHex) {
  const [br, bg, bb] = hexToRgb(bgHex);
  const [ar, ag, ab] = hexToRgb(accentHex || '#38BDF8');

  const raw = Buffer.alloc((width * 4 + 1) * height);
  const radius = Math.floor(Math.min(width, height) * 0.22);
  const cx = width / 2;
  const cy = height / 2;
  const ringOuter = Math.min(width, height) * 0.30;
  const ringInner = Math.min(width, height) * 0.16;

  for (let y = 0; y < height; y++) {
    const rowStart = y * (width * 4 + 1);
    raw[rowStart] = 0; // PNG filter type 0
    for (let x = 0; x < width; x++) {
      const idx = rowStart + 1 + x * 4;
      // Rounded corner alpha mask
      const dxCorner = Math.max(radius - x, 0, x - (width - 1 - radius));
      const dyCorner = Math.max(radius - y, 0, y - (height - 1 - radius));
      const outsideCorner = (dxCorner * dxCorner + dyCorner * dyCorner) > (radius * radius);

      if (outsideCorner) {
        raw[idx] = 0;
        raw[idx + 1] = 0;
        raw[idx + 2] = 0;
        raw[idx + 3] = 0;
        continue;
      }

      // Subtle accent geometric mark in center
      const dist = Math.hypot(x - cx, y - cy);
      const isAccent = dist <= ringOuter && dist >= ringInner;
      if (isAccent) {
        raw[idx] = ar;
        raw[idx + 1] = ag;
        raw[idx + 2] = ab;
        raw[idx + 3] = 255;
      } else {
        raw[idx] = br;
        raw[idx + 1] = bg;
        raw[idx + 2] = bb;
        raw[idx + 3] = 255;
      }
    }
  }

  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const compressed = zlib.deflateSync(raw, { level: 6 });
  return Buffer.concat([
    signature,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', compressed),
    pngChunk('IEND', Buffer.alloc(0))
  ]);
}

module.exports = { generateBrandPng, hexToRgb };
