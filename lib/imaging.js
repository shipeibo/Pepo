'use strict';
// 图像后端:分析(尺寸/缩略图/小图)与转换(导出)。
//  - 首选 sharp(Apache-2.0,libvips);不可用时回退到纯 JS(jpeg-js / pngjs / utif2 / ag-psd)
//  - PSD/PSB 用 ag-psd 读合成图;KeyShot .bip/.ksp 复用 ../keyshot.js 的预览提取
//  - 环境变量 PEPO_LIB_BACKEND=js 强制用纯 JS 后端(测试用)
//  - 主进程也可 setBackend(自定义对象) 换成别的实现(接口见 analyze / convert)
const fs = require('fs');
const path = require('path');
const U = require('./util');

const SHARP_EXT = new Set(['jpg', 'jpeg', 'jpe', 'jfif', 'png', 'webp', 'gif', 'avif', 'tif', 'tiff', 'svg', 'heic', 'heif']);
const JS_EXT = new Set(['jpg', 'jpeg', 'jpe', 'jfif', 'png', 'bmp', 'tif', 'tiff']);
const PSD_EXT = new Set(['psd', 'psb']);
const KS_EXT = new Set(['bip', 'ksp']);
const PREVIEWABLE = new Set([...SHARP_EXT, 'bmp', ...PSD_EXT, ...KS_EXT]);
const MAX_PSD = 1200 * 1024 * 1024;

let sharp = null, sharpTried = false;
function getSharp() {
  if (process.env.PEPO_LIB_BACKEND === 'js') return null;
  if (!sharpTried) { sharpTried = true; try { sharp = U.dep('sharp', true); if (sharp) { sharp.cache(false); sharp.concurrency(Math.max(1, Math.min(process.env.PEPO_LOWSPEC_ON === '1' ? 2 : 4, require('os').cpus().length))); } } catch (e) { sharp = null; } }
  return sharp;
}

// ---------- 纯 JS 解码
function exifOrientation(buf) {
  if (buf[0] !== 0xFF || buf[1] !== 0xD8) return 1;
  let p = 2;
  while (p + 4 < buf.length && buf[p] === 0xFF) {
    const m = buf[p + 1]; const len = buf.readUInt16BE(p + 2);
    if (m === 0xE1 && buf.toString('latin1', p + 4, p + 8) === 'Exif') {
      const t = p + 10, le = buf.toString('latin1', t, t + 2) === 'II';
      const r16 = o => le ? buf.readUInt16LE(o) : buf.readUInt16BE(o), r32 = o => le ? buf.readUInt32LE(o) : buf.readUInt32BE(o);
      const ifd = t + r32(t + 4); const n = r16(ifd);
      for (let i = 0; i < n; i++) { const e = ifd + 2 + i * 12; if (e + 12 > buf.length) break; if (r16(e) === 0x0112) return r16(e + 8) || 1; }
      return 1;
    }
    if (m === 0xDA) break;
    p += 2 + len;
  }
  return 1;
}
function orient(rgba, w, h, o) {
  if (!o || o === 1) return { data: rgba, w, h };
  const swap = o >= 5; const W = swap ? h : w, H = swap ? w : h; const out = Buffer.alloc(W * H * 4);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    let nx, ny;
    switch (o) { case 2: nx = w - 1 - x; ny = y; break; case 3: nx = w - 1 - x; ny = h - 1 - y; break; case 4: nx = x; ny = h - 1 - y; break; case 5: nx = y; ny = x; break; case 6: nx = h - 1 - y; ny = x; break; case 7: nx = h - 1 - y; ny = w - 1 - x; break; case 8: nx = y; ny = w - 1 - x; break; default: nx = x; ny = y; }
    const s = (y * w + x) * 4, d = (ny * W + nx) * 4; out[d] = rgba[s]; out[d + 1] = rgba[s + 1]; out[d + 2] = rgba[s + 2]; out[d + 3] = rgba[s + 3];
  }
  return { data: out, w: W, h: H };
}
function decodeBmp(b) {
  if (b.length < 54 || b[0] !== 0x42 || b[1] !== 0x4D) throw U.err('EBADIMG', 'BMP 头无效');
  const off = b.readUInt32LE(10), hs = b.readUInt32LE(14);
  let w, h, bpp, comp = 0;
  if (hs === 12) { w = b.readUInt16LE(18); h = b.readUInt16LE(20); bpp = b.readUInt16LE(24); } else { w = b.readInt32LE(18); h = b.readInt32LE(22); bpp = b.readUInt16LE(28); comp = b.readUInt32LE(30); }
  const top = h < 0; h = Math.abs(h);
  if (!w || !h || w > 30000 || h > 30000 || (comp !== 0 && comp !== 3)) throw U.err('EBADIMG', 'BMP 不支持的格式');
  if (![24, 32].includes(bpp)) throw U.err('EBADIMG', 'BMP 仅支持 24/32 位');
  const stride = Math.floor((w * bpp + 31) / 32) * 4;
  if (off + stride * h > b.length) throw U.err('EBADIMG', 'BMP 数据被截断');
  const out = Buffer.alloc(w * h * 4);
  for (let y = 0; y < h; y++) { const sy = top ? y : h - 1 - y; for (let x = 0; x < w; x++) { const s = off + sy * stride + x * (bpp / 8), d = (y * w + x) * 4; out[d] = b[s + 2]; out[d + 1] = b[s + 1]; out[d + 2] = b[s]; out[d + 3] = bpp === 32 ? b[s + 3] || 255 : 255; } }
  return { data: out, w, h };
}
function jsDecode(buf, ext) {
  const m4 = buf.subarray(0, 4);
  if (m4[0] === 0xFF && m4[1] === 0xD8) {
    const jpeg = U.dep('jpeg-js');
    const r = jpeg.decode(buf, { useTArray: true, formatAsRGBA: true, maxMemoryUsageInMB: 1024, tolerantDecoding: false });
    return orient(Buffer.from(r.data.buffer, r.data.byteOffset, r.data.length), r.width, r.height, exifOrientation(buf));
  }
  if (m4[0] === 0x89 && m4[1] === 0x50) { const { PNG } = U.dep('pngjs'); const p = PNG.sync.read(buf); return { data: p.data, w: p.width, h: p.height }; }
  if (m4[0] === 0x42 && m4[1] === 0x4D) return decodeBmp(buf);
  if ((m4[0] === 0x49 && m4[1] === 0x49 && m4[2] === 0x2A) || (m4[0] === 0x4D && m4[1] === 0x4D && m4[3] === 0x2A)) {
    const UTIF = U.dep('utif2'); const ifds = UTIF.decode(buf); if (!ifds.length) throw U.err('EBADIMG', 'TIFF 无图像');
    UTIF.decodeImage(buf, ifds[0]); const rgba = UTIF.toRGBA8(ifds[0]);
    return { data: Buffer.from(rgba.buffer, rgba.byteOffset, rgba.length), w: ifds[0].width, h: ifds[0].height };
  }
  if (JS_EXT.has(ext)) throw U.err('EBADIMG', '文件内容不是有效的 ' + ext + ' 图像');
  throw U.err('ENOPREVIEW', '纯 JS 后端不支持此格式(' + ext + ')');
}
function jsEncode(rgba, w, h, fmt, quality) {
  if (fmt === 'jpg' || fmt === 'jpeg') { const jpeg = U.dep('jpeg-js'); const flat = Buffer.from(rgba); for (let i = 0; i < w * h; i++) { const a = flat[i * 4 + 3] / 255; if (a < 1) for (let c = 0; c < 3; c++) flat[i * 4 + c] = Math.round(flat[i * 4 + c] * a + 255 * (1 - a)); flat[i * 4 + 3] = 255; } return Buffer.from(jpeg.encode({ data: flat, width: w, height: h }, quality || 80).data); }
  if (fmt === 'png') { const { PNG } = U.dep('pngjs'); const p = new PNG({ width: w, height: h }); Buffer.from(rgba.buffer, rgba.byteOffset, rgba.length).copy(p.data); return PNG.sync.write(p, { colorType: 6 }); }
  throw U.err('ENOSUP', '纯 JS 后端不能输出 ' + fmt);
}
function resizeRGBA(rgba, w, h, maxEdge) {
  const s = Math.min(1, maxEdge / Math.max(w, h)); if (s >= 1) return { data: rgba, w, h };
  const tw = Math.max(1, Math.round(w * s)), th = Math.max(1, Math.round(h * s)), out = Buffer.alloc(tw * th * 4);
  // 预乘 alpha 的面积平均
  for (let ty = 0; ty < th; ty++) {
    const y0 = Math.floor(ty * h / th), y1 = Math.max(y0 + 1, Math.floor((ty + 1) * h / th));
    for (let tx = 0; tx < tw; tx++) {
      const x0 = Math.floor(tx * w / tw), x1 = Math.max(x0 + 1, Math.floor((tx + 1) * w / tw));
      let r = 0, g = 0, b = 0, a = 0, n = 0;
      for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) { const i = (y * w + x) * 4, al = rgba[i + 3]; r += rgba[i] * al; g += rgba[i + 1] * al; b += rgba[i + 2] * al; a += al; n++; }
      const d = (ty * tw + tx) * 4; if (a > 0) { out[d] = r / a; out[d + 1] = g / a; out[d + 2] = b / a; } out[d + 3] = a / n;
    }
  }
  return { data: out, w: tw, h: th };
}
function hasAlphaData(d, w, h) { for (let i = 3, n = w * h * 4; i < n; i += 4 * Math.max(1, Math.floor(w * h / 20000))) if (d[i] < 250) return true; return false; }

// ---------- PSD / KeyShot -> 一张原始图(RGBA 或 压缩图字节)
let psdInit = false;
// pepo-green fix(2026-10-26): 16/32 位 PSD 的 imageData 是 Uint16Array/Float32Array,
// 原来直接按字节当 8 位 RGBA 用 → 缩略图偏青/偏紫、放大错位。这里先正确转成 8 位 RGBA。
function rgba8(d) {
  if (d instanceof Uint8Array || d instanceof Uint8ClampedArray) return Buffer.from(d.buffer, d.byteOffset, d.length);
  const n = d.length, out = Buffer.allocUnsafe(n);
  if (d instanceof Uint16Array) { for (let i = 0; i < n; i++) out[i] = ((d[i] + 128) / 257) | 0; return out; }
  if (d instanceof Float32Array) {
    for (let i = 0; i < n; i++) { let v = d[i]; v = v > 0 ? (v < 1 ? v : 1) : 0; out[i] = Math.round(((i & 3) === 3 ? v : Math.pow(v, 1 / 2.2)) * 255); }
    return out;
  }
  return Buffer.from(d.buffer, d.byteOffset, d.byteLength);
}
function readPsdRGBA(file) {
  const st = fs.statSync(file);
  if (st.size < 26) throw U.err('EBADIMG', 'PSD 文件太小/已损坏');
  if (st.size > MAX_PSD) throw U.err('ENOPREVIEW', 'PSD 超过 ' + (MAX_PSD >> 20) + 'MB,不生成预览');
  const buf = fs.readFileSync(file);
  if (buf.toString('latin1', 0, 4) !== '8BPS') throw U.err('EBADIMG', '不是有效的 PSD(文件头不是 8BPS)');
  const agpsd = U.dep('ag-psd');
  const { readPsd } = agpsd;
  if (!psdInit) {   // 不需要真 canvas:useImageData 时只要能造 ImageData 即可
    const mkData = (w, h) => ({ width: w, height: h, data: new Uint8ClampedArray(w * h * 4) });
    agpsd.initializeCanvas((w, h) => ({ width: w, height: h, getContext: () => ({ createImageData: mkData, putImageData() {}, getImageData: () => mkData(w, h) }) }), mkData);
    psdInit = true;
  }
  let psd;
  try { psd = readPsd(buf, { skipLayerImageData: true, skipThumbnail: true, useImageData: true, throwForMissingFeatures: false }); }
  catch (e) { throw U.err('EBADIMG', 'PSD 解析失败:' + String(e.message || e).slice(0, 120)); }
  const im = psd.imageData;
  if (im && im.data && im.width) return { data: rgba8(im.data), w: im.width, h: im.height, width: psd.width, height: psd.height };
  const th = psd.imageResources && (psd.imageResources.thumbnailRaw || psd.imageResources.thumbnail);
  if (th && th.data && th.width && th.data.length === th.width * th.height * 4) return { data: Buffer.from(th.data.buffer || th.data, th.data.byteOffset || 0, th.data.length), w: th.width, h: th.height, width: psd.width, height: psd.height, fromThumb: true };
  if (th && th.data && (th.data[0] === 0xFF)) return { jpeg: Buffer.from(th.data), width: psd.width, height: psd.height, fromThumb: true };
  throw U.err('ENOPREVIEW', 'PSD 没有合成图(保存时未勾选"最大兼容")');
}
function keyshotBytes(file) {
  const ks = require('../keyshot');
  const r = ks.preview(file);
  if (!r.ok) throw U.err('ENOPREVIEW', r.message);
  return { bytes: Buffer.from(r.bytes), mime: r.mime };
}

// ---------- 后端:sharp
const sharpBackend = {
  name: 'sharp',
  async analyze(file, o) {
    const S = getSharp(); const ext = o.ext;
    let input = file, rawIn = null, src = 'native', wOrig = 0, hOrig = 0;
    if (PSD_EXT.has(ext)) {
      const p = readPsdRGBA(file); src = 'psd';
      if (p.jpeg) input = p.jpeg; else rawIn = p;
      wOrig = p.width; hOrig = p.height;
    } else if (KS_EXT.has(ext)) { const k = keyshotBytes(file); input = k.bytes; src = 'keyshot'; }
    const mk = (strict) => rawIn ? S(rawIn.data, { raw: { width: rawIn.w, height: rawIn.h, channels: 4 } }) : S(input, { failOn: strict ? 'warning' : 'none', limitInputPixels: 2e9, sequentialRead: true, animated: false });
    let damaged = false, img = mk(true), meta;
    try { meta = await img.metadata(); await mk(true).resize(8, 8, { fit: 'inside' }).raw().toBuffer(); }
    catch (e1) {
      if (rawIn) throw U.err('EBADIMG', String(e1.message).slice(0, 160));
      try { img = mk(false); meta = await img.metadata(); await mk(false).resize(8, 8, { fit: 'inside' }).raw().toBuffer(); damaged = true; }
      catch (e2) { throw U.err('EBADIMG', String(e2.message || e1.message).slice(0, 160)); }
    }
    const orientation = meta.orientation || 1;
    let width = wOrig || meta.width, height = hOrig || meta.height;
    if (!wOrig && orientation >= 5) { width = meta.height; height = meta.width; }
    const alphaReal = rawIn ? hasAlphaData(rawIn.data, rawIn.w, rawIn.h) : !!meta.hasAlpha;
    const out = { width, height, format: rawIn ? ext : (meta.format || ext), hasAlpha: alphaReal, source: src, damaged, orientation };
    if (o.thumb === false) return out;
    const T = o.thumbSize, alpha = alphaReal;
    const base = mk(!damaged).rotate().resize({ width: T, height: T, fit: 'inside', withoutEnlargement: true });
    const useAlphaFmt = alpha && o.alphaFormat !== 'jpg';
    const tb = await (useAlphaFmt ? base.png({ compressionLevel: 6 }) : base.flatten({ background: '#ffffff' }).jpeg({ quality: o.quality, mozjpeg: false })).toBuffer({ resolveWithObject: true });
    out.thumb = { buffer: tb.data, ext: useAlphaFmt ? 'png' : 'jpg', width: tb.info.width, height: tb.info.height };
    const sm = await S(tb.data).resize({ width: o.smallSize, height: o.smallSize, fit: 'inside', withoutEnlargement: true }).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    out.small = { data: sm.data, w: sm.info.width, h: sm.info.height };
    return out;
  },
  // 把原图(或 PSD/KeyShot 预览)转成 fmt 写到 dst
  async convert(file, dst, o) {
    const S = getSharp(); const ext = o.ext; let input = file, rawIn = null;
    if (PSD_EXT.has(ext)) { const p = readPsdRGBA(file); if (p.jpeg) input = p.jpeg; else rawIn = p; }
    else if (KS_EXT.has(ext)) input = keyshotBytes(file).bytes;
    let img = rawIn ? S(rawIn.data, { raw: { width: rawIn.w, height: rawIn.h, channels: 4 } }) : S(input, { failOn: 'error', limitInputPixels: 2e9 });
    img = img.rotate();
    if (o.maxSize) img = img.resize({ width: o.maxSize, height: o.maxSize, fit: 'inside', withoutEnlargement: true });
    const f = o.format;
    if (f === 'jpg' || f === 'jpeg') img = img.flatten({ background: '#ffffff' }).jpeg({ quality: o.quality || 90 });
    else if (f === 'png') img = img.png(); else if (f === 'webp') img = img.webp({ quality: o.quality || 90 });
    else if (f === 'avif') img = img.avif({ quality: o.quality || 60 }); else if (f === 'tif' || f === 'tiff') img = img.tiff();
    else throw U.err('ENOSUP', '不支持输出格式 ' + f);
    await img.toFile(dst);
  },
  // 把 RGBA 小图做成缩略图(以图搜图用)
  async rgbaFromBuffer(buf, size) {
    const S = getSharp();
    const r = await S(buf, { failOn: 'error', limitInputPixels: 2e9 }).rotate().resize({ width: size, height: size, fit: 'inside', withoutEnlargement: true }).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    return { data: r.data, w: r.info.width, h: r.info.height };
  },
};

// ---------- 后端:纯 JS
const jsBackend = {
  name: 'js',
  async analyze(file, o) {
    const ext = o.ext; let dec, src = 'native', damaged = false, wOrig = 0, hOrig = 0;
    if (PSD_EXT.has(ext)) {
      const p = readPsdRGBA(file); src = 'psd'; wOrig = p.width; hOrig = p.height;
      dec = p.jpeg ? jsDecode(p.jpeg, 'jpg') : { data: p.data, w: p.w, h: p.h };
    } else if (KS_EXT.has(ext)) { const k = keyshotBytes(file); src = 'keyshot'; dec = jsDecode(k.bytes, 'preview'); }
    else {
      if (!JS_EXT.has(ext)) throw U.err('ENOPREVIEW', '纯 JS 后端不支持 .' + ext);
      const st = fs.statSync(file); if (st.size > 400 * 1024 * 1024) throw U.err('ENOPREVIEW', '文件过大,纯 JS 后端不生成预览');
      dec = jsDecode(fs.readFileSync(file), ext);
    }
    await U.tick();
    const out = { width: wOrig || dec.w, height: hOrig || dec.h, format: ext, hasAlpha: hasAlphaData(dec.data, dec.w, dec.h), source: src, damaged, orientation: 1 };
    if (o.thumb === false) return out;
    const t = resizeRGBA(dec.data, dec.w, dec.h, o.thumbSize);
    const alpha = out.hasAlpha && o.alphaFormat !== 'jpg';
    out.thumb = { buffer: jsEncode(t.data, t.w, t.h, alpha ? 'png' : 'jpg', o.quality), ext: alpha ? 'png' : 'jpg', width: t.w, height: t.h };
    out.small = resizeRGBA(t.data, t.w, t.h, o.smallSize);
    return out;
  },
  async convert(file, dst, o) {
    const ext = o.ext; let dec;
    if (PSD_EXT.has(ext)) { const p = readPsdRGBA(file); dec = p.jpeg ? jsDecode(p.jpeg, 'jpg') : { data: p.data, w: p.w, h: p.h }; }
    else if (KS_EXT.has(ext)) dec = jsDecode(keyshotBytes(file).bytes, 'preview');
    else dec = jsDecode(fs.readFileSync(file), ext);
    if (o.maxSize) dec = resizeRGBA(dec.data, dec.w, dec.h, o.maxSize);
    fs.writeFileSync(dst, jsEncode(dec.data, dec.w, dec.h, o.format, o.quality));
  },
  async rgbaFromBuffer(buf, size) { const d = jsDecode(buf, 'img'); return resizeRGBA(d.data, d.w, d.h, size); },
};

let custom = null;
function getBackend() {
  if (custom) return custom;
  return getSharp() ? sharpBackend : jsBackend;
}
function setBackend(b) { custom = b; }
// 带回退:sharp 失败(例如 .bmp)时对纯 JS 支持的格式再试一次
async function analyze(file, o) {
  o = Object.assign({ thumbSize: 480, quality: 82, smallSize: 128, thumb: true }, o || {});
  o.ext = (o.ext || path.extname(file).slice(1)).toLowerCase();
  if (!PREVIEWABLE.has(o.ext) && !JS_EXT.has(o.ext)) throw U.err('ENOPREVIEW', '该类型没有预览(.' + o.ext + ')');
  const b = getBackend();
  try {
    if (b === sharpBackend && o.ext === 'bmp') return await jsBackend.analyze(file, o);
    return await b.analyze(file, o);
  } catch (e) {
    if (e.code === 'EBADIMG' || e.code === 'ENOPREVIEW') throw e;
    throw U.err('EBADIMG', String(e.message || e).slice(0, 200));
  }
}
async function convert(file, dst, o) {
  o = Object.assign({}, o || {}); o.ext = (o.ext || path.extname(file).slice(1)).toLowerCase();
  const b = getBackend();
  if (b === sharpBackend && o.ext === 'bmp') return jsBackend.convert(file, dst, o);
  return b.convert(file, dst, o);
}
// 查询用图(以图搜图):给文件路径或 Buffer,返回 RGBA 小图
async function smallFromFile(file, ext, size) {
  const r = await analyze(file, { ext, thumb: true, thumbSize: Math.max(size, 128), smallSize: size });
  return r.small;
}
module.exports = { analyze, convert, smallFromFile, getBackend, setBackend, PREVIEWABLE, SHARP_EXT, JS_EXT, PSD_EXT, KS_EXT, exifOrientation, jsDecode, jsEncode, resizeRGBA };
