import { mkdirSync, writeFileSync } from "node:fs";
import { deflateSync } from "node:zlib";
const crc32 = (data) => {
  let crc = 0xffffffff;
  for (const byte of data) {
    crc ^= byte;
    for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
};
const chunk = (name, data) => {
  const type = Buffer.from(name),
    size = Buffer.alloc(4),
    crc = Buffer.alloc(4);
  size.writeUInt32BE(data.length);
  crc.writeUInt32BE(crc32(Buffer.concat([type, data])));
  return Buffer.concat([size, type, data, crc]);
};
const rounded = (x, y, l, t, w, h, r) => {
  const dx = Math.max(l + r - x, 0, x - (l + w - r)),
    dy = Math.max(t + r - y, 0, y - (t + h - r));
  return (
    x >= l && x <= l + w && y >= t && y <= t + h && dx * dx + dy * dy <= r * r
  );
};
function png(size) {
  const pixels = Buffer.alloc((size * 4 + 1) * size),
    scale = 256 / size;
  for (let y = 0; y < size; y++)
    for (let x = 0; x < size; x++) {
      const color = [0, 0, 0, 0];
      for (let sy = 0; sy < 4; sy++)
        for (let sx = 0; sx < 4; sx++) {
          const px = (x + (sx + 0.5) / 4) * scale,
            py = (y + (sy + 0.5) / 4) * scale;
          if (!rounded(px, py, 4, 4, 248, 248, 52)) continue;
          const a = -0.14,
            xx = (px - 128) * Math.cos(a) - (py - 128) * Math.sin(a) + 128,
            yy = (px - 128) * Math.sin(a) + (py - 128) * Math.cos(a) + 128;
          let rgb = [23, 37, 57];
          for (const [i, height] of [76, 134, 112, 64].entries())
            if (rounded(xx, yy, 63 + i * 34, 128 - height / 2, 20, height, 10))
              rgb = i === 3 ? [126, 175, 245] : [185, 222, 214];
          for (let c = 0; c < 3; c++) color[c] += rgb[c];
          color[3]++;
        }
      const p = y * (size * 4 + 1) + 1 + x * 4;
      for (let c = 0; c < 3; c++)
        pixels[p + c] = color[3] ? Math.round(color[c] / color[3]) : 0;
      pixels[p + 3] = Math.round((color[3] / 16) * 255);
    }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header[8] = 8;
  header[9] = 6;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(pixels)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}
mkdirSync("assets", { recursive: true });
const sizes = [16, 32, 48, 256],
  images = sizes.map(png),
  header = Buffer.alloc(6 + 16 * sizes.length);
header.writeUInt16LE(1, 2);
header.writeUInt16LE(sizes.length, 4);
let offset = header.length;
images.forEach((image, i) => {
  const p = 6 + 16 * i;
  header[p] = header[p + 1] = sizes[i] === 256 ? 0 : sizes[i];
  header.writeUInt16LE(1, p + 4);
  header.writeUInt16LE(32, p + 6);
  header.writeUInt32LE(image.length, p + 8);
  header.writeUInt32LE(offset, p + 12);
  offset += image.length;
});
writeFileSync("assets/meetive.ico", Buffer.concat([header, ...images]));
writeFileSync("assets/meetive.png", images.at(-1));
