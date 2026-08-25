// アプリアイコン(PNG)を外部ライブラリなしで生成する
const fs = require('fs');
const zlib = require('zlib');
const path = require('path');

function crc32(buf) {
  let c, crc = 0xffffffff;
  for (let n = 0; n < buf.length; n++) {
    c = (crc ^ buf[n]) & 0xff;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crc = (crc >>> 8) ^ c;
  }
  return (crc ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}
function png(width, height, rgba) {
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (width * 4 + 1)] = 0;
    rgba.copy(raw, y * (width * 4 + 1) + 1, y * width * 4, (y + 1) * width * 4);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0)),
  ]);
}

function draw(size) {
  const img = Buffer.alloc(size * size * 4);
  const bg = [31, 111, 235], fg = [255, 255, 255];
  const r = size * 0.22; // 角丸
  const inRounded = (x, y) => {
    const cx = Math.min(Math.max(x, r), size - r), cy = Math.min(Math.max(y, r), size - r);
    return (x - cx) ** 2 + (y - cy) ** 2 <= r * r;
  };
  // 音声波形バー 5本
  const bars = [0.30, 0.55, 0.80, 0.55, 0.30];
  const bw = size * 0.09, gap = size * 0.06;
  const totalW = bars.length * bw + (bars.length - 1) * gap;
  const x0 = (size - totalW) / 2;
  const inBar = (x, y) => {
    for (let i = 0; i < bars.length; i++) {
      const bx = x0 + i * (bw + gap), bh = size * bars[i] * 0.75, by = (size - bh) / 2;
      // 角丸バー
      const cx = Math.min(Math.max(x, bx + bw / 2), bx + bw - bw / 2);
      const cy = Math.min(Math.max(y, by + bw / 2), by + bh - bw / 2);
      if ((x - cx) ** 2 + (y - cy) ** 2 <= (bw / 2) ** 2) return true;
    }
    return false;
  };
  const SS = 3; // スーパーサンプリング
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    let a = 0, f = 0;
    for (let sy = 0; sy < SS; sy++) for (let sx = 0; sx < SS; sx++) {
      const px = x + (sx + 0.5) / SS, py = y + (sy + 0.5) / SS;
      if (inRounded(px, py)) { a++; if (inBar(px, py)) f++; }
    }
    const n = SS * SS, cov = a / n, fc = f / n;
    const o = (y * size + x) * 4;
    for (let c = 0; c < 3; c++) img[o + c] = Math.round(bg[c] * (1 - fc / Math.max(cov, 1e-6)) + fg[c] * (fc / Math.max(cov, 1e-6)));
    img[o + 3] = Math.round(255 * cov);
  }
  return png(size, size, img);
}

const out = path.join(__dirname, '..', 'app', 'icons');
fs.mkdirSync(out, { recursive: true });
for (const s of [192, 512]) fs.writeFileSync(path.join(out, `icon-${s}.png`), draw(s));
console.log('icons written to', out);
