'use strict';
/* K.79 / 1.5.23 MP4 无损拼接(纯 JS):把参数一致的几段 mp4(同分辨率/帧率/编码参数,由 pepotool 先统一转好)
   头尾相接成一个 mp4。只复制 mdat 数据、重写 moov 的采样表;不依赖 ffmpeg 的 concat(自带 ffmpeg 没编进去)。 */
const fs = require('fs');
const CONT = new Set(['moov', 'trak', 'mdia', 'minf', 'stbl', 'dinf', 'edts', 'mvex']);
function parse(buf, off, end) {
  const out = [];
  while (off + 8 <= end) {
    let size = buf.readUInt32BE(off); const type = buf.toString('latin1', off + 4, off + 8); let hs = 8;
    if (size === 1) { size = Number(buf.readBigUInt64BE(off + 8)); hs = 16; } else if (size === 0) size = end - off;
    if (size < hs || off + size > end) throw new Error('mp4 结构损坏(' + type + ')');
    const n = { type, off, size, hs, buf };
    if (CONT.has(type)) n.kids = parse(buf, off + hs, off + size);
    out.push(n); off += size;
  }
  return out;
}
const find = (list, t) => list && list.find(n => n.type === t);
const path_ = (n, ...ts) => { let c = n; for (const t of ts) { c = c && find(c.kids, t); } return c; };
const body = n => n.buf.subarray(n.off + n.hs, n.off + n.size);
function box(type, payload) { const h = Buffer.alloc(8); h.writeUInt32BE(8 + payload.length, 0); h.write(type, 4, 'latin1'); return Buffer.concat([h, payload]); }
function ser(n) {
  if (n.rep) return box(n.type, n.rep);
  if (n.kids) return box(n.type, Buffer.concat(n.kids.filter(k => !k.drop).map(ser)));
  return Buffer.from(n.buf.subarray(n.off, n.off + n.size));
}
// 只读顶层盒子头,找 moov / mdat / ftyp,不把整个文件读进内存
function scanTop(file) {
  const fd = fs.openSync(file, 'r'); const st = fs.fstatSync(fd); const hb = Buffer.alloc(16); let off = 0; const r = {};
  try {
    while (off + 8 <= st.size) {
      fs.readSync(fd, hb, 0, 16, off); let size = hb.readUInt32BE(0); const type = hb.toString('latin1', 4, 8); let hs = 8;
      if (size === 1) { size = Number(hb.readBigUInt64BE(8)); hs = 16; } else if (size === 0) size = st.size - off;
      if (size < hs) throw new Error('mp4 结构损坏');
      if (type === 'moov' || type === 'ftyp') { const b = Buffer.alloc(size); fs.readSync(fd, b, 0, size, off); r[type] = b; }
      else if (type === 'mdat') { if (r.mdat) throw new Error('mp4 有多个 mdat,无法拼接'); r.mdat = { start: off + hs, end: off + size }; }
      off += size;
    }
  } finally { fs.closeSync(fd); }
  if (!r.moov || !r.mdat) throw new Error('不是完整的 mp4(缺少 moov/mdat)');
  return r;
}
function fullHdr(b) { return { v: b[0], f: b.readUIntBE(1, 3) }; }
function readTable(n) {
  const b = body(n); const cnt = b.readUInt32BE(4);
  switch (n.type) {
    case 'stts': case 'ctts': { const a = []; for (let i = 0; i < cnt; i++) a.push([b.readUInt32BE(8 + i * 8), b.readUInt32BE(12 + i * 8)]); return { v: b[0], a }; }
    case 'stss': case 'stco': { const a = []; for (let i = 0; i < cnt; i++) a.push(b.readUInt32BE(8 + i * 4)); return { a }; }
    case 'co64': { const a = []; for (let i = 0; i < cnt; i++) a.push(Number(b.readBigUInt64BE(8 + i * 8))); return { a }; }
    case 'stsc': { const a = []; for (let i = 0; i < cnt; i++) a.push([b.readUInt32BE(8 + i * 12), b.readUInt32BE(12 + i * 12), b.readUInt32BE(16 + i * 12)]); return { a }; }
  }
}
function readStsz(n) { const b = body(n); const ss = b.readUInt32BE(4), cnt = b.readUInt32BE(8); const a = []; for (let i = 0; i < cnt; i++) a.push(ss || b.readUInt32BE(12 + i * 4)); return a; }
function u32(...xs) { const b = Buffer.alloc(xs.length * 4); xs.forEach((x, i) => b.writeUInt32BE(x >>> 0, i * 4)); return b; }
function mkPairs(v, a) { const b = Buffer.alloc(8 + a.length * 8); b[0] = v || 0; b.writeUInt32BE(a.length, 4); a.forEach((p, i) => { b.writeUInt32BE(p[0] >>> 0, 8 + i * 8); b.writeUInt32BE(p[1] >>> 0, 12 + i * 8); }); return b; }
function mdhdInfo(n) { const b = body(n); return b[0] === 1 ? { ts: b.readUInt32BE(20), dur: Number(b.readBigUInt64BE(24)) } : { ts: b.readUInt32BE(12), dur: b.readUInt32BE(16) }; }
function setDur(n, kind, dur) {   // kind: mvhd/mdhd → 偏移同;tkhd 不同
  const b = Buffer.from(body(n)); const v = b[0];
  if (kind === 'tkhd') { if (v === 1) b.writeBigUInt64BE(BigInt(dur), 28); else b.writeUInt32BE(Math.min(dur, 0xffffffff), 20); }
  else { if (v === 1) b.writeBigUInt64BE(BigInt(dur), 24); else b.writeUInt32BE(Math.min(dur, 0xffffffff), 16); }
  n.rep = b;
}
const hdlr = trak => { const h = path_(trak, 'mdia', 'hdlr'); return h ? body(h).toString('latin1', 8, 12) : ''; };
const stsdKey = trak => {   // 忽略码率统计字段(btrt / esds 里的 bufferSize·max·avg 码率),其余必须一致
  const s = path_(trak, 'mdia', 'minf', 'stbl', 'stsd'); if (!s) return '';
  let h = body(s).toString('hex').replace(/00000014627472740{0}[0-9a-f]{24}/g, '');
  h = h.replace(/(4015)[0-9a-f]{22}/g, '$1'); return h.replace(/^[0-9a-f]{8}/, '').replace(/^([0-9a-f]{8})[0-9a-f]{8}/, '$1');
};

/* files: 输入路径数组;out: 输出路径;signal: AbortSignal;onProgress(0..1) */
async function concat(files, out, o) {
  o = o || {};
  if (!files || files.length < 2) throw new Error('至少需要两段视频');
  const ins = files.map(f => { const t = scanTop(f); const moov = parse(t.moov, 0, t.moov.length)[0]; return { f, t, moov, traks: moov.kids.filter(k => k.type === 'trak') }; });
  const base = ins[0]; const mvTs = (() => { const b = body(find(base.moov.kids, 'mvhd')); return b[0] === 1 ? b.readUInt32BE(20) : b.readUInt32BE(12); })();
  const kinds = base.traks.map(hdlr);
  for (const x of ins) {
    const k = x.traks.map(hdlr);
    if (k.join(',') !== kinds.join(',')) throw new Error('各段视频的轨道不一致(有的有声音有的没有)');
    x.traks.forEach((t, i) => { if (stsdKey(t) !== stsdKey(base.traks[i])) throw new Error('各段视频编码参数不一致,无法无损拼接'); if (mdhdInfo(path_(t, 'mdia', 'mdhd')).ts !== mdhdInfo(path_(base.traks[i], 'mdia', 'mdhd')).ts) throw new Error('各段视频时间基不一致'); });
  }
  // 输出布局:ftyp | mdat(header 16 字节,用 64 位长度) | moov
  const ftyp = base.t.ftyp || box('ftyp', Buffer.concat([Buffer.from('isom', 'latin1'), u32(512), Buffer.from('isomiso2avc1mp41', 'latin1')]));
  const mdatHdr = 16; let pos = ftyp.length + mdatHdr; const shifts = [];
  for (const x of ins) { shifts.push(pos - x.t.mdat.start); pos += x.t.mdat.end - x.t.mdat.start; }
  const mdatSize = pos - ftyp.length;
  let movieDur = 0;
  base.traks.forEach((trak, ti) => {
    const stts = [], ctts = [], stss = [], stsz = [], stsc = [], co = []; let nSamp = 0, nChunk = 0, mdur = 0, hasCtts = false, cttsV = 0, allSync = true;
    ins.forEach((x, xi) => {
      const t = x.traks[ti]; const st = path_(t, 'mdia', 'minf', 'stbl'); const g = ty => find(st.kids, ty);
      const sz = readStsz(g('stsz') || g('stz2')); const tts = readTable(g('stts')).a; tts.forEach(p => stts.push(p.slice()));
      if (g('ctts')) { hasCtts = true; const c = readTable(g('ctts')); cttsV = c.v; c.a.forEach(p => ctts.push(p.slice())); } else if (hasCtts || ins.some(y => path_(y.traks[ti], 'mdia', 'minf', 'stbl', 'ctts'))) ctts.push([sz.length, 0]);
      if (g('stss')) readTable(g('stss')).a.forEach(s => stss.push(s + nSamp)); else { for (let i = 1; i <= sz.length; i++) stss.push(i + nSamp); if (xi && !allSync) { /* */ } }
      if (!g('stss')) { /* 全是关键帧(音频) */ } else allSync = false;
      sz.forEach(s => stsz.push(s));
      const offs = readTable(g('stco') || g('co64')).a; readTable(g('stsc')).a.forEach(p => stsc.push([p[0] + nChunk, p[1], p[2]]));
      offs.forEach(v => co.push(v + shifts[xi]));
      nSamp += sz.length; nChunk += offs.length; mdur += mdhdInfo(path_(t, 'mdia', 'mdhd')).dur;
    });
    const stbl = path_(trak, 'mdia', 'minf', 'stbl');
    const keepStss = !!find(stbl.kids, 'stss');
    const big = co.some(v => v > 0xffffffff);
    const kids = [];
    for (const k of stbl.kids) {
      if (k.type === 'stsd') kids.push(k);
    }
    const mk = (type, rep) => ({ type, rep });
    kids.push(mk('stts', mkPairs(0, stts)));
    if (ctts.length && hasCtts) kids.push(mk('ctts', mkPairs(cttsV, ctts)));
    if (keepStss) kids.push(mk('stss', Buffer.concat([u32(0, stss.length), u32(...stss)])));
    kids.push(mk('stsc', Buffer.concat([u32(0, stsc.length), ...stsc.map(p => u32(...p))])));
    kids.push(mk('stsz', Buffer.concat([u32(0, 0, stsz.length), u32(...stsz)])));
    if (big) { const b = Buffer.alloc(8 + co.length * 8); b.writeUInt32BE(co.length, 4); co.forEach((v, i) => b.writeBigUInt64BE(BigInt(v), 8 + i * 8)); kids.push(mk('co64', b)); }
    else kids.push(mk('stco', Buffer.concat([u32(0, co.length), u32(...co)])));
    for (const k of stbl.kids) if (k.type === 'sgpd' || k.type === 'sbgp') { /* 丢弃:roll 分组只对首段有效 */ }
    stbl.kids = kids;
    const mdhd = path_(trak, 'mdia', 'mdhd'); const ts = mdhdInfo(mdhd).ts; setDur(mdhd, 'mdhd', mdur);
    const tdur = Math.round(mdur / ts * mvTs); setDur(find(trak.kids, 'tkhd'), 'tkhd', tdur); movieDur = Math.max(movieDur, tdur);
    const ed = find(trak.kids, 'edts'); if (ed) ed.drop = true;
  });
  setDur(find(base.moov.kids, 'mvhd'), 'mvhd', movieDur);
  for (const k of base.moov.kids) if (k.type === 'udta' || k.type === 'meta') k.drop = true;
  const moovBuf = ser(base.moov);
  const tmp = out + '.part' + process.pid;
  const fd = fs.openSync(tmp, 'w');
  try {
    fs.writeSync(fd, ftyp);
    const mh = Buffer.alloc(16); mh.writeUInt32BE(1, 0); mh.write('mdat', 4, 'latin1'); mh.writeBigUInt64BE(BigInt(mdatSize), 8); fs.writeSync(fd, mh);
    const total = pos; let done = 0; const cb = Buffer.allocUnsafe(4 << 20);
    for (const x of ins) {
      const rfd = fs.openSync(x.f, 'r');
      try {
        let p = x.t.mdat.start;
        while (p < x.t.mdat.end) {
          if (o.signal && o.signal.aborted) throw new Error('已取消');
          const n = fs.readSync(rfd, cb, 0, Math.min(cb.length, x.t.mdat.end - p), p); if (n <= 0) throw new Error('读取中断');
          fs.writeSync(fd, cb, 0, n); p += n; done += n;
          if (o.onProgress) o.onProgress(done / total);
          await new Promise(r => setImmediate(r));
        }
      } finally { fs.closeSync(rfd); }
    }
    fs.writeSync(fd, moovBuf);
  } catch (e) { try { fs.closeSync(fd); } catch (x) { /* */ } try { fs.unlinkSync(tmp); } catch (x) { /* */ } throw e; }
  fs.closeSync(fd);
  fs.renameSync(tmp, out);
  return { out, size: fs.statSync(out).size, dur: movieDur / mvTs };
}
module.exports = { concat, scanTop, parse };
