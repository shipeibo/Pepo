'use strict';
// 颜色工具:hex/rgb/hsl/lab、主色提取(色板)、颜色族、颜色距离
const hex2 = n => (n < 0 ? 0 : n > 255 ? 255 : n | 0).toString(16).padStart(2, '0');
const toHex = (r, g, b) => '#' + hex2(r) + hex2(g) + hex2(b);
function parseHex(s) {
  if (typeof s !== 'string') return null;
  let m = /^#?([0-9a-f]{6})$/i.exec(s.trim());
  if (m) { const n = parseInt(m[1], 16); return [(n >> 16) & 255, (n >> 8) & 255, n & 255]; }
  m = /^#?([0-9a-f]{3})$/i.exec(s.trim());
  if (m) { const t = m[1]; return [parseInt(t[0] + t[0], 16), parseInt(t[1] + t[1], 16), parseInt(t[2] + t[2], 16)]; }
  return null;
}
function normHex(s) { const c = parseHex(s); return c ? toHex(c[0], c[1], c[2]) : null; }
function rgb2lab(r, g, b) {
  const f = v => { v /= 255; return v > 0.04045 ? Math.pow((v + 0.055) / 1.055, 2.4) : v / 12.92; };
  const R = f(r), G = f(g), B = f(b);
  let x = (R * 0.4124564 + G * 0.3575761 + B * 0.1804375) / 0.95047, y = R * 0.2126729 + G * 0.7151522 + B * 0.0721750, z = (R * 0.0193339 + G * 0.1191920 + B * 0.9503041) / 1.08883;
  const g2 = t => t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116;
  x = g2(x); y = g2(y); z = g2(z);
  return [116 * y - 16, 500 * (x - y), 200 * (y - z)];
}
function deltaE(l1, l2) { const a = l1[0] - l2[0], b = l1[1] - l2[1], c = l1[2] - l2[2]; return Math.sqrt(a * a + b * b + c * c); }
function hexDelta(h1, h2) { const a = parseHex(h1), b = parseHex(h2); if (!a || !b) return Infinity; return deltaE(rgb2lab(a[0], a[1], a[2]), rgb2lab(b[0], b[1], b[2])); }
function rgb2hsl(r, g, b) {
  r /= 255; g /= 255; b /= 255;
  const mx = Math.max(r, g, b), mn = Math.min(r, g, b), l = (mx + mn) / 2, d = mx - mn;
  if (!d) return [0, 0, l];
  const s = l > 0.5 ? d / (2 - mx - mn) : d / (mx + mn);
  let h = mx === r ? (g - b) / d + (g < b ? 6 : 0) : mx === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return [h * 60, s, l];
}
// 颜色族(用于"按颜色筛选"的色块):红 橙 黄 绿 青 蓝 紫 粉 棕 黑 灰 白
const FAMILIES = ['red', 'orange', 'yellow', 'green', 'cyan', 'blue', 'purple', 'pink', 'brown', 'black', 'gray', 'white'];
const FAMILY_HEX = { red: '#e53935', orange: '#fb8c00', yellow: '#fdd835', green: '#43a047', cyan: '#00acc1', blue: '#1e88e5', purple: '#8e24aa', pink: '#ec407a', brown: '#795548', black: '#212121', gray: '#9e9e9e', white: '#fafafa' };
function family(hex) {
  const c = parseHex(hex); if (!c) return null;
  const [h, s, l] = rgb2hsl(c[0], c[1], c[2]);
  if (l < 0.12) return 'black';
  if (l > 0.92 && s < 0.4) return 'white';
  if (s < 0.12) return l > 0.82 ? 'white' : l < 0.2 ? 'black' : 'gray';
  if ((h >= 10 && h < 50) && l < 0.42 && s < 0.75) return 'brown';
  if (h < 12 || h >= 345) return l > 0.75 && s < 0.9 ? 'pink' : 'red';
  if (h >= 300 && h < 345) return 'pink';
  if (h < 40) return l > 0.78 ? 'pink' : 'orange';
  if (h < 68) return 'yellow';
  if (h < 160) return 'green';
  if (h < 200) return 'cyan';
  if (h < 255) return 'blue';
  return 'purple';
}
const isNearWhite = hex => { const c = parseHex(hex); if (!c) return false; const [, s, l] = rgb2hsl(c[0], c[1], c[2]); return l > 0.93 && s < 0.35 || (c[0] > 242 && c[1] > 242 && c[2] > 242); };

// 色板提取:12 位直方图(每通道 4 bit,4096 桶)→ 按数量排序 → Lab 空间贪心合并(ΔE < thr)
// data: RGBA 缓冲;返回 [{hex, ratio}](ratio 之和≈1),按占比降序
function extractPalette(data, w, h, o) {
  o = o || {};
  const count = o.count || 6, thr = o.mergeDelta || 16;
  const bins = new Float64Array(4096 * 4); // n, r, g, b 累加
  let total = 0;
  const px = w * h;
  const step = px > 90000 ? Math.floor(px / 90000) : 1;
  for (let i = 0; i < px; i += step) {
    const o4 = i * 4, a = data[o4 + 3];
    if (a < 128) continue;
    const r = data[o4], g = data[o4 + 1], b = data[o4 + 2];
    const k = ((r >> 4) << 8) | ((g >> 4) << 4) | (b >> 4);
    bins[k * 4]++; bins[k * 4 + 1] += r; bins[k * 4 + 2] += g; bins[k * 4 + 3] += b; total++;
  }
  if (!total) return [];
  const list = [];
  for (let k = 0; k < 4096; k++) { const n = bins[k * 4]; if (n) { const r = bins[k * 4 + 1] / n, g = bins[k * 4 + 2] / n, b = bins[k * 4 + 3] / n; list.push({ n, r, g, b, lab: rgb2lab(r, g, b) }); } }
  list.sort((a, b) => b.n - a.n);
  const clusters = [];
  for (const e of list) {
    let best = null, bd = thr;
    for (const c of clusters) { const d = deltaE(c.lab, e.lab); if (d < bd) { bd = d; best = c; } }
    if (best) {
      const n = best.n + e.n;
      best.r = (best.r * best.n + e.r * e.n) / n; best.g = (best.g * best.n + e.g * e.n) / n; best.b = (best.b * best.n + e.b * e.n) / n;
      best.n = n; best.lab = rgb2lab(best.r, best.g, best.b);
    } else clusters.push({ n: e.n, r: e.r, g: e.g, b: e.b, lab: e.lab });
  }
  clusters.sort((a, b) => b.n - a.n);
  const top = clusters.slice(0, count);
  const sum = top.reduce((s, c) => s + c.n, 0);
  return top.map(c => ({ hex: toHex(Math.round(c.r), Math.round(c.g), Math.round(c.b)), ratio: Math.round(c.n / sum * 1000) / 1000 }));
}

module.exports = { toHex, parseHex, normHex, rgb2lab, deltaE, hexDelta, rgb2hsl, family, FAMILIES, FAMILY_HEX, isNearWhite, extractPalette };
