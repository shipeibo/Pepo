'use strict';
// 高质量缩放(Lanczos3,可分离,和 PIL 的 LANCZOS 行为一致)。输入/输出均为 4 通道 8 位缓冲(RGBA 或 BGRA,通道顺序无关)。
function lanczos(x) {
  if (x === 0) return 1;
  if (x <= -3 || x >= 3) return 0;
  const px = Math.PI * x;
  return (3 * Math.sin(px) * Math.sin(px / 3)) / (px * px);
}
function makeWeights(srcLen, dstLen) {
  const ratio = srcLen / dstLen, fscale = Math.max(1, ratio), support = 3 * fscale;
  const idx = new Int32Array(dstLen * 2);          // 每个输出像素: 起点, 个数
  const taps = [];
  let total = 0;
  const lists = new Array(dstLen);
  for (let i = 0; i < dstLen; i++) {
    const c = (i + 0.5) * ratio;
    let lo = Math.max(0, Math.floor(c - support + 0.5)), hi = Math.min(srcLen, Math.floor(c + support + 0.5));
    if (hi <= lo) { lo = Math.min(Math.max(0, Math.floor(c)), srcLen - 1); hi = lo + 1; }
    const w = new Float32Array(hi - lo); let s = 0;
    for (let k = lo; k < hi; k++) { const v = lanczos((k + 0.5 - c) / fscale); w[k - lo] = v; s += v; }
    if (s !== 0) for (let k = 0; k < w.length; k++) w[k] /= s;
    lists[i] = w; idx[i * 2] = lo; idx[i * 2 + 1] = hi - lo; total += hi - lo;
  }
  return { idx, lists };
}
function resize(src, sw, sh, dw, dh) {
  if (sw === dw && sh === dh) return Buffer.from(src.buffer ? Buffer.from(src.buffer, src.byteOffset, src.byteLength) : src);
  // 横向
  const hx = makeWeights(sw, dw), mid = new Uint8ClampedArray(dw * sh * 4);
  for (let y = 0; y < sh; y++) {
    const srow = y * sw * 4, drow = y * dw * 4;
    for (let x = 0; x < dw; x++) {
      const lo = hx.idx[x * 2], n = hx.idx[x * 2 + 1], w = hx.lists[x];
      let r = 0, g = 0, b = 0, a = 0;
      for (let k = 0; k < n; k++) { const o = srow + (lo + k) * 4, wk = w[k]; r += src[o] * wk; g += src[o + 1] * wk; b += src[o + 2] * wk; a += src[o + 3] * wk; }
      const o2 = drow + x * 4; mid[o2] = r + 0.5; mid[o2 + 1] = g + 0.5; mid[o2 + 2] = b + 0.5; mid[o2 + 3] = a + 0.5;
    }
  }
  // 纵向
  const vy = makeWeights(sh, dh), out = new Uint8ClampedArray(dw * dh * 4), rowLen = dw * 4;
  const acc = new Float32Array(rowLen);
  for (let y = 0; y < dh; y++) {
    const lo = vy.idx[y * 2], n = vy.idx[y * 2 + 1], w = vy.lists[y];
    acc.fill(0);
    for (let k = 0; k < n; k++) { const base = (lo + k) * rowLen, wk = w[k]; for (let i = 0; i < rowLen; i++) acc[i] += mid[base + i] * wk; }
    const ob = y * rowLen; for (let i = 0; i < rowLen; i++) out[ob + i] = acc[i] + 0.5;
  }
  return Buffer.from(out.buffer);
}
module.exports = { resize };
