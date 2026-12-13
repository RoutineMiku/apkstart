'use strict';
/**
 * 图标生成器：从 build/logo-source.jpg（2000x2000）裁出全部图标
 *   npm run icons
 *
 *   ≥64px  整个圆形徽章
 *   ≤48px  只取虎头（徽章缩到 16px 会糊成一团）
 */
const { app, nativeImage } = require('electron');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const UI = path.join(ROOT, 'src', 'ui', 'assets');
const STORE = path.join(ROOT, 'build', 'store-assets');
const DOCS = path.join(ROOT, 'docs', 'images');

// 原图里的坐标
const EMBLEM = { cx: 1005, cy: 1005, r: 722 };
const FACE = { cx: 1005, cy: 1010, r: 410 };
const BACKDROP = [0x1f, 0x15, 0x10]; // BGR，和原图背景一致

/** 裁出一个圆，圆外透明（边缘 2px 抗锯齿） */
function disc(src, { cx, cy, r }) {
  const img = src.crop({ x: cx - r, y: cy - r, width: r * 2, height: r * 2 });
  const px = img.toBitmap();
  const size = r * 2;
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const a = Math.min(1, Math.max(0, (r - Math.hypot(x - r + 0.5, y - r + 0.5)) / 2));
      const i = (y * size + x) * 4;
      for (let c = 0; c < 4; c += 1) px[i + c] = Math.round(px[i + c] * a); // 预乘 alpha
    }
  }
  return nativeImage.createFromBitmap(px, { width: size, height: size });
}

const png = (img, s) => img.resize({ width: s, height: s, quality: 'best' }).toPNG();

/** 徽章居中放在深色底上（商店宽磁贴与启动图） */
function banner(emblem, w, h) {
  const s = Math.round(h * 0.86);
  const logo = emblem.resize({ width: s, height: s, quality: 'best' }).toBitmap();
  const out = Buffer.alloc(w * h * 4);
  for (let i = 0; i < out.length; i += 4) out.set([...BACKDROP, 255], i);
  const left = Math.round((w - s) / 2);
  const top = Math.round((h - s) / 2);
  for (let y = 0; y < s; y += 1) {
    for (let x = 0; x < s; x += 1) {
      const from = (y * s + x) * 4;
      const to = ((y + top) * w + x + left) * 4;
      const keep = 1 - logo[from + 3] / 255;
      for (let c = 0; c < 3; c += 1) out[to + c] = Math.round(logo[from + c] + out[to + c] * keep);
    }
  }
  return nativeImage.createFromBitmap(out, { width: w, height: h }).toPNG();
}

/** PNG-in-ICO：Vista 起 ICO 条目可直接内嵌 PNG */
function ico(entries) {
  const head = Buffer.alloc(6);
  head.writeUInt16LE(1, 2);
  head.writeUInt16LE(entries.length, 4);
  const dir = Buffer.alloc(entries.length * 16);
  let offset = 6 + dir.length;
  entries.forEach(([size, buf], i) => {
    const p = i * 16;
    dir.writeUInt8(size % 256, p);
    dir.writeUInt8(size % 256, p + 1);
    dir.writeUInt16LE(1, p + 4);
    dir.writeUInt16LE(32, p + 6);
    dir.writeUInt32LE(buf.length, p + 8);
    dir.writeUInt32LE(offset, p + 12);
    offset += buf.length;
  });
  return Buffer.concat([head, dir, ...entries.map(([, buf]) => buf)]);
}

function save(file, buf) {
  fs.writeFileSync(file, buf);
  console.log(`  ${path.relative(ROOT, file)}  ${(buf.length / 1024).toFixed(1)}KB`);
}

app.whenReady().then(() => {
  const src = nativeImage.createFromPath(path.join(__dirname, 'logo-source.jpg'));
  if (src.getSize().width !== 2000) throw new Error('logo-source.jpg 应为 2000x2000');
  const emblem = disc(src, EMBLEM);
  const face = disc(src, FACE);
  const pick = (s) => png(s <= 48 ? face : emblem, s);

  save(path.join(DOCS, 'logo.png'), png(emblem, 1024));
  save(path.join(UI, 'logo.png'), png(emblem, 512));
  for (const s of [256, 128, 64]) save(path.join(UI, `logo-${s}.png`), png(emblem, s));
  for (const s of [16, 20, 24, 32]) save(path.join(UI, `tray-${s}.png`), pick(s));
  save(path.join(UI, 'appicon.ico'), ico([16, 20, 24, 32, 40, 48, 64, 128, 256].map((s) => [s, pick(s)])));

  save(path.join(STORE, 'StoreLogo.png'), png(emblem, 50));
  for (const s of [44, 71, 150, 310]) save(path.join(STORE, `Square${s}x${s}Logo.png`), pick(s));
  save(path.join(STORE, 'Wide310x150Logo.png'), banner(emblem, 310, 150));
  save(path.join(STORE, 'SplashScreen.png'), banner(emblem, 620, 300));
  app.exit(0);
}).catch((e) => { console.error(e); app.exit(1); });
