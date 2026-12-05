'use strict';
// 感知哈希:dHash(差值哈希)、pHash(DCT 哈希),汉明距离,相似分组
// 输入统一是 RGBA 小图(通常最长边 ≤128);透明部分按白底合成。

function gray(data, w, h) {
  const g = new Float32Array(w * h);
  for (let i = 0, n = w * h; i < n; i++) {
    const a = data[i * 4 + 3] / 255;
    const r = data[i * 4] * a + 255 * (1 - a), gg = data[i * 4 + 1] * a + 255 * (1 - a), b = data[i * 4 + 2] * a + 255 * (1 - a);
    g[i] = 0.299 * r + 0.587 * gg + 0.114 * b;
  }
  return g;
}
// 面积平均缩放(对缩小最稳定),sw*sh -> tw*th
function areaResize(src, sw, sh, tw, th) {
  const out = new Float32Array(tw * th);
  for (let ty = 0; ty < th; ty++) {
    const y0 = ty * sh / th, y1 = (ty + 1) * sh / th;
    for (let tx = 0; tx < tw; tx++) {
      const x0 = tx * sw / tw, x1 = (tx + 1) * sw / tw;
      let acc = 0, wsum = 0;
      for (let y = Math.floor(y0); y < Math.min(sh, Math.ceil(y1)); y++) {
        const wy = Math.min(y + 1, y1) - Math.max(y, y0);
        for (let x = Math.floor(x0); x < Math.min(sw, Math.ceil(x1)); x++) {
          const wx = Math.min(x + 1, x1) - Math.max(x, x0);
          const ww = wx * wy; acc += src[y * sw + x] * ww; wsum += ww;
        }
      }
      out[ty * tw + tx] = wsum ? acc / wsum : 0;
    }
  }
  return out;
}
function bitsToHex(bits) { // bits: 64 个 0/1
  let s = '';
  for (let i = 0; i < 64; i += 4) s += (bits[i] * 8 + bits[i + 1] * 4 + bits[i + 2] * 2 + bits[i + 3]).toString(16);
  return s;
}
function dhash(g, w, h) {
  const r = areaResize(g, w, h, 9, 8), bits = new Array(64);
  for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) bits[y * 8 + x] = r[y * 9 + x] > r[y * 9 + x + 1] ? 1 : 0;
  return bitsToHex(bits);
}
const COS = (() => { const N = 32, K = 8, m = new Float64Array(K * N); for (let k = 0; k < K; k++) for (let n = 0; n < N; n++) m[k * N + n] = Math.cos((2 * n + 1) * k * Math.PI / (2 * N)); return m; })();
function phash(g, w, h) {
  const N = 32, K = 8, r = areaResize(g, w, h, N, N);
  // 只算左上 8x8 的 DCT 系数:先对行变换(只要前 8 列),再对列
  const tmp = new Float64Array(N * K);
  for (let y = 0; y < N; y++) for (let k = 0; k < K; k++) { let s = 0; for (let x = 0; x < N; x++) s += r[y * N + x] * COS[k * N + x]; tmp[y * K + k] = s; }
  const co = new Float64Array(K * K);
  for (let l = 0; l < K; l++) for (let k = 0; k < K; k++) { let s = 0; for (let y = 0; y < N; y++) s += tmp[y * K + k] * COS[l * N + y]; co[l * K + k] = s; }
  const sorted = Array.from(co.slice(1)).sort((a, b) => a - b), med = (sorted[30] + sorted[31]) / 2;  // 去掉 DC 取中位数
  const bits = new Array(64);
  for (let i = 0; i < 64; i++) bits[i] = co[i] > med ? 1 : 0;
  return bitsToHex(bits);
}
function stddev(g) { let m = 0; for (let i = 0; i < g.length; i++) m += g[i]; m /= g.length || 1; let v = 0; for (let i = 0; i < g.length; i++) v += (g[i] - m) * (g[i] - m); return Math.sqrt(v / (g.length || 1)); }
// 返回 {dhash, phash, flat}
function hashes(data, w, h) {
  const g = gray(data, w, h);
  const flat = stddev(g) < 3;
  if (flat) return { dhash: '0000000000000000', phash: '0000000000000000', flat: true };   // 纯色图:位序列只是噪声,固定为全 0,是否相似由主色决定
  return { dhash: dhash(g, w, h), phash: phash(g, w, h), flat: false };
}

const POP = (() => { const t = new Uint8Array(65536); for (let i = 1; i < 65536; i++) t[i] = t[i >> 1] + (i & 1); return t; })();
const pop32 = x => POP[x & 0xFFFF] + POP[x >>> 16];
function hexToPair(hex) { return [parseInt(hex.slice(0, 8), 16) | 0, parseInt(hex.slice(8, 16), 16) | 0]; }
function hamming(a, b) {
  if (!a || !b || a.length !== 16 || b.length !== 16) return 64;
  const x = hexToPair(a), y = hexToPair(b);
  return pop32(x[0] ^ y[0]) + pop32(x[1] ^ y[1]);
}
// 在 hex 数组里找相似对(阈值 ≤ th),返回 [i,j,d] 数组;pigeonhole 分桶:th<=? 时把 64 位切成 th+1 段,至少一段完全相等
function similarPairs(hexes, th, o) {
  o = o || {};
  const n = hexes.length, hi = new Int32Array(n), lo = new Int32Array(n), ok = new Uint8Array(n);
  for (let i = 0; i < n; i++) { const h = hexes[i]; if (h && h.length === 16) { hi[i] = parseInt(h.slice(0, 8), 16) | 0; lo[i] = parseInt(h.slice(8, 16), 16) | 0; ok[i] = 1; } }
  const pairs = [];
  const check = (i, j) => { const d = pop32(hi[i] ^ hi[j]) + pop32(lo[i] ^ lo[j]); if (d <= th) pairs.push([i, j, d]); };
  if (n <= 3000 || th >= 12) {
    for (let i = 0; i < n; i++) { if (!ok[i]) continue; for (let j = i + 1; j < n; j++) if (ok[j]) check(i, j); }
    return pairs;
  }
  // 分桶: segs = th+1 段(≤13 段,每段 ≥4 位)。同一对在多个桶里重复,用 Set 去重
  const segs = th + 1, seen = new Set();
  const segBits = Math.floor(64 / segs);
  for (let s = 0; s < segs; s++) {
    const start = s * segBits, end = s === segs - 1 ? 64 : start + segBits;
    const buckets = new Map();
    for (let i = 0; i < n; i++) {
      if (!ok[i]) continue;
      let key = '';
      for (let b = start; b < end; b += 16) {
        const len = Math.min(16, end - b);
        let v = 0; for (let q = 0; q < len; q++) { const bit = b + q; const word = bit < 32 ? hi[i] : lo[i]; v = (v << 1) | ((word >>> (31 - (bit & 31))) & 1); }
        key += v.toString(36) + ',';
      }
      const arr = buckets.get(key); if (arr) arr.push(i); else buckets.set(key, [i]);
    }
    for (const arr of buckets.values()) {
      if (arr.length < 2 || arr.length > 20000) { if (arr.length > 20000) for (let a = 0; a < arr.length; a++) for (let b = a + 1; b < arr.length; b++) { const k = arr[a] * n + arr[b]; if (!seen.has(k)) { seen.add(k); check(arr[a], arr[b]); } } continue; }
      for (let a = 0; a < arr.length; a++) for (let b = a + 1; b < arr.length; b++) { const k = arr[a] * n + arr[b]; if (seen.has(k)) continue; seen.add(k); check(arr[a], arr[b]); }
    }
  }
  return pairs;
}
module.exports = { hashes, dhash, phash, gray, areaResize, hamming, similarPairs, stddev };
