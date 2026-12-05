'use strict';
// KeyShot 场景(.bip)/资源包(.ksp)的内嵌预览图提取。
// 文件格式未公开:.bip 以 "//---luxion:dal:" 开头;我们不解析场景,只在文件前部扫描 JPEG / PNG 魔数并校验结构。
// .ksp 若是 zip 就直接读压缩包里的图片(或内部的 .bip);否则按原始字节扫描。
const fs = require('fs');
const zlib = require('zlib');

const SCAN_FIRST = 32 * 1024 * 1024;     // 第一轮窗口
const SCAN_MAX = 1024 * 1024 * 1024;     // 最多往后找到这里
const WIN = 64 * 1024 * 1024, OVERLAP = 8 * 1024 * 1024;
const EARLY = 4 * 1024 * 1024;           // 文件前 4MB 内的候选里挑面积最大的(预览通常紧跟文件头)
const MAXIMG = 48 * 1024 * 1024;

function pngAt(b, o) {
  if (o + 33 > b.length) return null;
  if (b.readUInt32BE(o + 8) !== 13 || b.toString('latin1', o + 12, o + 16) !== 'IHDR') return null;
  const w = b.readUInt32BE(o + 16), h = b.readUInt32BE(o + 20), bd = b[o + 24], ct = b[o + 25];
  if (!w || !h || w > 32768 || h > 32768) return null;
  if (![1, 2, 4, 8, 16].includes(bd) || ![0, 2, 3, 4, 6].includes(ct)) return null;
  let p = o + 8, sawIdat = false;
  while (p + 12 <= b.length && p - o < MAXIMG) {
    const len = b.readUInt32BE(p), type = b.toString('latin1', p, p + 0 + 8).slice(4);
    if (!/^[A-Za-z]{4}$/.test(type) || len > MAXIMG) return null;
    if (type === 'IDAT') sawIdat = true;
    p += 12 + len;
    if (type === 'IEND') return sawIdat && p <= b.length ? { start: o, end: p, w, h, mime: 'image/png' } : null;
  }
  return null;
}
function jpegAt(b, o) {
  if (b[o] !== 0xFF || b[o + 1] !== 0xD8 || b[o + 2] !== 0xFF) return null;
  let p = o + 2, w = 0, h = 0, comps = 0, sawSOF = false;
  while (p + 4 <= b.length) {
    if (b[p] !== 0xFF) return null;
    let m = b[p + 1];
    while (m === 0xFF && p + 2 < b.length) { p++; m = b[p + 1]; }
    if (m === 0xD8 || m === 0x01 || (m >= 0xD0 && m <= 0xD7)) { p += 2; continue; }
    if (m === 0xD9) return null;
    const len = b.readUInt16BE(p + 2);
    if (len < 2) return null;
    if (m >= 0xC0 && m <= 0xCF && m !== 0xC4 && m !== 0xC8 && m !== 0xCC) {
      h = b.readUInt16BE(p + 5); w = b.readUInt16BE(p + 7); comps = b[p + 9]; sawSOF = true;
      if (!w || !h || ![1, 3, 4].includes(comps)) return null;
    }
    if (m === 0xDA) {
      if (!sawSOF) return null;
      // 熵编码数据: 找 FFD9(FF00 与 RSTn 不算)
      let q = p + 2 + len;
      while (q + 1 < b.length && q - o < MAXIMG) {
        const i = b.indexOf(0xFF, q);
        if (i < 0 || i + 1 >= b.length) return null;
        const n = b[i + 1];
        if (n === 0xD9) return { start: o, end: i + 2, w, h, mime: 'image/jpeg' };
        if (n === 0x00 || (n >= 0xD0 && n <= 0xD7) || n === 0xFF) { q = i + 1 + (n === 0xFF ? 0 : 1); continue; }
        // 多扫描(渐进式)里的下一个标记段
        const l2 = b.readUInt16BE(i + 2);
        if (n === 0xDA || n === 0xC4 || n === 0xDB || n === 0xDD || n === 0xFE || (n >= 0xE0 && n <= 0xEF)) { q = i + 2 + l2; continue; }
        return null;
      }
      return null;
    }
    p += 2 + len;
  }
  return null;
}

// 在缓冲区里找全部有效图片;base 是 buf 在文件中的起始偏移
function scanBuf(buf, base, out, seen, limit) {
  let i = 0;
  while (i < buf.length - 8 && out.length < limit) {
    const a = buf.indexOf(0xFF, i), p = buf.indexOf(0x89, i);
    let o;
    if (a < 0 && p < 0) break;
    if (p < 0 || (a >= 0 && a < p)) o = a; else o = p;
    let r = null;
    if (buf[o] === 0xFF) r = jpegAt(buf, o); else if (buf[o + 1] === 0x50 && buf[o + 2] === 0x4E && buf[o + 3] === 0x47 && buf[o + 4] === 0x0D) r = pngAt(buf, o);
    if (r) {
      const abs = base + r.start;
      if (!seen.has(abs)) { seen.add(abs); out.push({ off: abs, len: r.end - r.start, w: r.w, h: r.h, mime: r.mime, bytes: buf.subarray(r.start, r.end) }); }
      i = r.end;
    } else i = o + 1;
  }
}

function pick(cands) {
  const ok = cands.filter(c => Math.min(c.w, c.h) >= 48);
  const pool = ok.length ? ok : cands;
  const early = pool.filter(c => c.off < EARLY);
  if (early.length) return early.reduce((a, b) => (b.w * b.h > a.w * a.h ? b : a));
  return pool[0];
}

function scanFile(file, size) {
  const fd = fs.openSync(file, 'r');
  try {
    const out = [], seen = new Set();
    let pos = 0;
    while (pos < size && pos < SCAN_MAX) {
      const want = Math.min(pos === 0 ? SCAN_FIRST : WIN, size - pos);
      const buf = Buffer.allocUnsafe(want);
      const n = fs.readSync(fd, buf, 0, want, pos);
      scanBuf(buf.subarray(0, n), pos, out, seen, 24);
      if (out.length && pos + n >= SCAN_FIRST) break;       // 第一轮窗口里找到了就不再往后扫
      if (pos + n >= size) break;
      pos += Math.max(1, n - OVERLAP);
    }
    // 已拷贝出来,避免引用大缓冲区
    return out.map(c => ({ ...c, bytes: Buffer.from(c.bytes) }));
  } finally { fs.closeSync(fd); }
}

// ---- zip ----
function zipEntries(file, size) {
  const fd = fs.openSync(file, 'r');
  try {
    const tail = Math.min(size, 65557 + 22), tb = Buffer.alloc(tail);
    fs.readSync(fd, tb, 0, tail, size - tail);
    let e = tb.lastIndexOf(Buffer.from([0x50, 0x4B, 0x05, 0x06]));
    if (e < 0) return null;
    const total = tb.readUInt16LE(e + 10), cdSize = tb.readUInt32LE(e + 12), cdOff = tb.readUInt32LE(e + 16);
    if (cdOff === 0xFFFFFFFF || cdOff + cdSize > size) return null;
    const cd = Buffer.alloc(cdSize); fs.readSync(fd, cd, 0, cdSize, cdOff);
    const list = []; let p = 0;
    for (let i = 0; i < total && p + 46 <= cd.length; i++) {
      if (cd.readUInt32LE(p) !== 0x02014B50) break;
      const method = cd.readUInt16LE(p + 10), csize = cd.readUInt32LE(p + 20), usize = cd.readUInt32LE(p + 24);
      const nl = cd.readUInt16LE(p + 28), el = cd.readUInt16LE(p + 30), cl = cd.readUInt16LE(p + 32), lo = cd.readUInt32LE(p + 42);
      const name = cd.toString('utf8', p + 46, p + 46 + nl);
      list.push({ name, method, csize, usize, lo });
      p += 46 + nl + el + cl;
    }
    return list;
  } finally { fs.closeSync(fd); }
}
function zipRead(file, ent, maxOut) {
  const fd = fs.openSync(file, 'r');
  try {
    const h = Buffer.alloc(30); fs.readSync(fd, h, 0, 30, ent.lo);
    if (h.readUInt32LE(0) !== 0x04034B50) throw new Error('zip 本地头损坏');
    const ds = ent.lo + 30 + h.readUInt16LE(26) + h.readUInt16LE(28);
    const need = Math.min(ent.csize, maxOut ? Math.max(maxOut, 1 << 20) : ent.csize);
    const cb = Buffer.alloc(need); fs.readSync(fd, cb, 0, need, ds);
    if (ent.method === 0) return cb.subarray(0, maxOut || cb.length);
    if (ent.method === 8) {
      if (!maxOut || need >= ent.csize) { const r = zlib.inflateRawSync(cb, { maxOutputLength: Math.max(maxOut || 0, ent.usize, 1 << 20) + 1024, finishFlush: zlib.constants.Z_SYNC_FLUSH }); return maxOut ? r.subarray(0, maxOut) : r; }
      const r = zlib.inflateRawSync(cb, { finishFlush: zlib.constants.Z_SYNC_FLUSH, maxOutputLength: maxOut + 1024 }); return r.subarray(0, maxOut);
    }
    throw new Error('不支持的压缩方式 ' + ent.method);
  } finally { fs.closeSync(fd); }
}

function result(c, source, total) {
  return { ok: true, bytes: new Uint8Array(c.bytes), mime: c.mime, w: c.w, h: c.h, offset: c.off, source, count: total };
}

function preview(file) {
  let st;
  try { st = fs.statSync(file); } catch (e) { return { ok: false, message: '读不到这个文件:' + (e.message || e) }; }
  const ext = (file.match(/\.([^.\\/]+)$/) || [])[1] || '';
  const E = ext.toLowerCase() === 'ksp' ? 'KeyShot 资源包(.ksp)' : 'KeyShot 场景(.bip)';
  if (st.size < 16) return { ok: false, message: E + ' 文件是空的或已损坏(只有 ' + st.size + ' 字节)。' };
  try {
    const fd = fs.openSync(file, 'r'); const head = Buffer.alloc(64); fs.readSync(fd, head, 0, 64, 0); fs.closeSync(fd);
    const isZip = head[0] === 0x50 && head[1] === 0x4B && (head[2] === 3 || head[2] === 5);
    let cands = [], kind = 'raw', srcName = '';
    if (isZip) {
      kind = 'zip';
      const ents = zipEntries(file, st.size);
      if (ents) {
        const imgs = ents.filter(e => /\.(jpe?g|png)$/i.test(e.name) && e.usize > 0 && e.usize <= MAXIMG);
        const pv = imgs.filter(e => /(preview|thumb|snapshot|icon|cover)/i.test(e.name));
        const order = (pv.length ? pv : imgs).sort((a, b) => b.usize - a.usize);
        for (const e of order.slice(0, 6)) {
          try { const buf = Buffer.from(zipRead(file, e)); const t = []; scanBuf(buf, 0, t, new Set(), 1); if (t[0]) { t[0].off = e.lo; t[0].zipName = e.name; cands.push(t[0]); if (pv.length) break; } } catch (_) {}
        }
        if (!cands.length) {
          const inner = ents.filter(e => /\.bip$/i.test(e.name)).sort((a, b) => a.lo - b.lo)[0];
          if (inner) { try { const buf = Buffer.from(zipRead(file, inner, SCAN_FIRST)); scanBuf(buf, 0, cands, new Set(), 24); cands.forEach(c => { c.zipName = inner.name; }); } catch (_) {} }
        }
        if (!cands.length) return { ok: false, message: E + ' 是 zip 压缩包(共 ' + ents.length + ' 个文件),但里面没有找到预览图,也没有可读的场景头部。这个文件没有内嵌预览。' };
      } else kind = 'raw';
    }
    if (!cands.length) cands = scanFile(file, st.size);
    if (!cands.length) {
      const sig = head.toString('latin1', 0, 15);
      return { ok: false, message: E + ' 里没有找到内嵌预览图(扫描了' + (st.size > SCAN_MAX ? '前 1GB' : '全部内容') + ',没有可用的 JPEG/PNG 数据)。' + (/luxion/.test(sig) ? '文件头是 KeyShot 场景(luxion:dal),可能是用不保存缩略图的方式存的,或是新版本的加密/压缩格式。' : '文件头不是 KeyShot 场景(//---luxion:dal:),它可能不是有效的 KeyShot 文件。') };
    }
    const c = pick(cands);
    return Object.assign(result(c, kind === 'zip' ? ('zip:' + (c.zipName || '')) : 'raw', cands.length), { header: head.toString('latin1', 0, 15) });
  } catch (e) {
    return { ok: false, message: E + ' 读取失败:' + String(e && e.message || e).slice(0, 200) };
  }
}

function setup(ipcMain) { ipcMain.handle('keyshot:preview', async (_e, file) => preview(String(file))); }
module.exports = { preview, setup, scanBuf };
