'use strict';
// K.40 PSD 快速通道(主进程):只读文件头 + 图像资源(内嵌缩略图)+ 合成图数据段(跳过图层数据),
// 大块顺序读取 + 按优先级调度(当前图 > 下一张 > 上一张 > 缩略图),本地预览缓存,系统缩略图缓存兜底。
// 只读打开用户文件,从不写入用户文件。
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { pathToFileURL } = require('url');

let log = () => {};
let cacheDir = null;
const CHUNK = 8 * 1024 * 1024;
const CACHE_MAX = 2.5 * 1024 * 1024 * 1024, CACHE_LOW = 2 * 1024 * 1024 * 1024;

async function readAt(fh, pos, len) {
  const b = Buffer.allocUnsafe(len); let o = 0;
  while (o < len) { const r = await fh.read(b, o, len - o, pos + o); if (!r.bytesRead) break; o += r.bytesRead; }
  return o === len ? b : b.subarray(0, o);
}
const keyOf = (p, st) => crypto.createHash('sha1').update(String(p).toLowerCase() + '|' + st.size + '|' + Math.round(st.mtimeMs)).digest('hex').slice(0, 32);
const cfile = (key, kind) => path.join(cacheDir, key.slice(0, 2), key + '.' + kind);
async function exists(f) { try { const s = await fs.promises.stat(f); return s.size > 0 ? s : null; } catch (e) { return null; } }

/* ---------- 文件头 ---------- */
async function head(p) {
  const t0 = Date.now();
  let fh = null;
  try {
    fh = await fs.promises.open(p, 'r');
    const st = await fh.stat();
    const h = await readAt(fh, 0, Math.min(st.size, 256 * 1024));
    if (h.length < 34 || h.toString('latin1', 0, 4) !== '8BPS') return { ok: false, err: 'not psd' };
    const ver = h.readUInt16BE(4), ch = h.readUInt16BE(12), H = h.readUInt32BE(14), W = h.readUInt32BE(18), depth = h.readUInt16BE(22), mode = h.readUInt16BE(24);
    const r = { ok: true, ver, ch, w: W, h: H, depth, mode, size: st.size, mtime: Math.round(st.mtimeMs), thumb: null, galpha: false };
    const at = async (pos, len) => (pos + len <= h.length ? h.subarray(pos, pos + len) : await readAt(fh, pos, len));
    let pos = 26;
    const cm = (await at(pos, 4)).readUInt32BE(0); pos += 4 + cm;
    const irLen = (await at(pos, 4)).readUInt32BE(0); pos += 4;
    if (irLen > 0 && irLen < 64 * 1024 * 1024) {
      const ir = await at(pos, irLen);
      let q = 0;
      while (q + 12 <= ir.length && ir.readUInt32BE(q) === 0x3842494D) {
        const id = ir.readUInt16BE(q + 4), nl = ir[q + 6];
        let s = q + 7 + nl; if ((1 + nl) % 2) s++;
        if (s + 4 > ir.length) break;
        const sz = ir.readUInt32BE(s); s += 4;
        if (id === 1036 && s + 28 <= ir.length && ir.readUInt32BE(s) === 1 && sz > 28) {
          r.thumb = Buffer.from(ir.subarray(s + 28, Math.min(ir.length, s + sz)));
          r.tw = ir.readUInt32BE(s + 4); r.th = ir.readUInt32BE(s + 8);
        }
        q = s + sz + (sz % 2);
      }
    }
    pos += irLen;
    const lsz = ver === 2 ? 8 : 4;
    const lb = await at(pos, lsz);
    const lm = ver === 2 ? Number(lb.readBigUInt64BE(0)) : lb.readUInt32BE(0);
    const lmStart = pos + lsz;
    r.mergedOff = lmStart + lm;
    // 合成图是否带透明度:图层数为负(Layr / Lr16 / Lr32)。普通 Alpha 通道(存储的选区)不当透明度
    try {
      if (lm >= lsz) {
        const win = await at(lmStart, Math.min(lm, 64 * 1024));
        const lil = ver === 2 ? Number(win.readBigUInt64BE(0)) : win.readUInt32BE(0);
        if (lil >= 2 && win.length >= lsz + 2) r.galpha = win.readInt16BE(lsz) < 0;
        else {
          let q = lsz + lil;
          if (q + 4 <= win.length) { q += 4 + win.readUInt32BE(q); }
          while (q + 12 <= win.length) {
            const sig = win.toString('latin1', q, q + 4), key = win.toString('latin1', q + 4, q + 8);
            if (sig !== '8BIM' && sig !== '8B64') break;
            const big = ver === 2 && /^(LMsk|Lr16|Lr32|Layr|Mt16|Mt32|Mtrn|Alph|FMsk|lnk2|FEid|FXid|PxSD)$/.test(key);
            const len = big ? Number(win.readBigUInt64BE(q + 8)) : win.readUInt32BE(q + 8);
            const ds = q + 8 + (big ? 8 : 4);
            if (key === 'Lr16' || key === 'Lr32' || key === 'Layr') { if (ds + 2 <= win.length) r.galpha = win.readInt16BE(ds) < 0; break; }
            q = ds + len; if (len % 2) q++;
          }
        }
      }
    } catch (e) { /* 读不到就按不透明处理 */ }
    r.fast = r.mergedOff + 2 <= st.size && (mode === 3 || mode === 1) && (depth === 8 || depth === 16) && ch >= (mode === 3 ? 3 : 1) && W > 0 && H > 0 && W * H <= 30000 * 30000;
    if (cacheDir) {
      r.key = keyOf(p, st);
      const v = await exists(cfile(r.key, 'v.jpg')) || null, vp = v ? null : await exists(cfile(r.key, 'v.png'));
      const t = await exists(cfile(r.key, 't.jpg'));
      if (v || vp) { const f = cfile(r.key, v ? 'v.jpg' : 'v.png'); r.cacheView = pathToFileURL(f).href; const now = new Date(); fs.promises.utimes(f, now, now).catch(() => {}); }
      if (t) r.cacheThumb = pathToFileURL(cfile(r.key, 't.jpg')).href;
    }
    if (!r.thumb && !sh && !shDead && process.platform === 'win32') shStart();   // 预热系统缩略图进程
    r.ms = Date.now() - t0;
    return r;
  } catch (err) {
    return { ok: false, err: String(err && err.message || err) };
  } finally { if (fh) await fh.close().catch(() => {}); }
}

/* ---------- 其他重格式(TIF/HEIC/RAW…)的本地原尺寸预览缓存:只看缓存,不读用户文件内容 ---------- */
async function cacheLookup(st, p, r) {
  r.key = keyOf(p, st);
  const v = await exists(cfile(r.key, 'v.jpg')) || null, vp = v ? null : await exists(cfile(r.key, 'v.png'));
  const t = await exists(cfile(r.key, 't.jpg'));
  if (v || vp) { const f = cfile(r.key, v ? 'v.jpg' : 'v.png'); r.cacheView = pathToFileURL(f).href; const now = new Date(); fs.promises.utimes(f, now, now).catch(() => {}); }
  if (t) r.cacheThumb = pathToFileURL(cfile(r.key, 't.jpg')).href;
  if (vp) { try { const fh = await fs.promises.open(cfile(r.key, 'v.png'), 'r'); try { const b = await readAt(fh, 0, 24); if (b.length === 24) { r.vw = b.readUInt32BE(16); r.vh = b.readUInt32BE(20); r.lossless = true; } } finally { await fh.close().catch(() => {}); } } catch (e) { /* */ } }
  return r;
}
async function imgHead(p) {
  try {
    const st = await fs.promises.stat(p);
    const r = { ok: true, size: st.size, mtime: Math.round(st.mtimeMs) };
    if (cacheDir) await cacheLookup(st, p, r);
    return r;
  } catch (err) { return { ok: false, err: String(err && err.message || err) }; }
}

/* ---------- 合成图数据段读取:单线程顺序大块读,按优先级逐块调度 ---------- */
const jobs = new Map();
let pumping = false, jseq = 0;
function merged(p, off, prio, id, expectSize) {
  return new Promise((res, rej) => {
    if (jobs.has(id)) { rej(new Error('DUP')); return; }
    jobs.set(id, { id, p, off, prio: +prio || 0, t: ++jseq, res, rej, fh: null, buf: null, pos: 0, len: 0, expectSize, t0: Date.now() });
    pump();
  });
}
function pick() { let b = null; for (const j of jobs.values()) { if (!b || j.prio > b.prio || (j.prio === b.prio && j.t < b.t)) b = j; } return b; }
function finish(j, err, val) { jobs.delete(j.id); if (j.fh) j.fh.close().catch(() => {}); j.fh = null; if (err) j.rej(err); else j.res(val); }
async function pump() {
  if (pumping) return; pumping = true;
  try {
    while (jobs.size) {
      const j = pick(); if (!j) break;
      try {
        if (!j.fh) {
          const fh = await fs.promises.open(j.p, 'r');
          if (!jobs.has(j.id)) { await fh.close().catch(() => {}); continue; }
          j.fh = fh;
          const st = await fh.stat();
          if (j.expectSize && st.size !== j.expectSize) throw new Error('CHANGED');
          j.len = st.size - j.off;
          if (!(j.len > 2) || j.len > 1.9 * 1024 * 1024 * 1024) throw new Error('BADLEN ' + j.len);
          j.buf = Buffer.allocUnsafe(j.len);
        }
        if (!jobs.has(j.id)) continue;
        const n = Math.min(CHUNK, j.len - j.pos);
        const r = await j.fh.read(j.buf, j.pos, n, j.off + j.pos);
        if (!jobs.has(j.id)) continue; // 读的时候被取消
        if (!r.bytesRead) { finish(j, null, j.buf.subarray(0, j.pos)); continue; }
        j.pos += r.bytesRead;
        if (j.pos >= j.len) { log('psdfast merged', path.basename(j.p), (j.len / 1048576).toFixed(1) + 'MB', (Date.now() - j.t0) + 'ms', 'prio', j.prio); finish(j, null, j.buf); }
      } catch (err) { if (jobs.has(j.id)) finish(j, err); }
    }
  } finally { pumping = false; }
}
function abort(id) { const j = jobs.get(id); if (j) finish(j, new Error('ABORT')); return !!j; }
function setPrio(id, prio) { const j = jobs.get(id); if (j) j.prio = +prio || 0; return !!j; }

/* ---------- 本地预览缓存 ---------- */
let pruneT = null;
async function cachePut(key, kind, data) {
  if (!cacheDir || !/^[0-9a-f]{32}$/.test(key) || !/^(v\.jpg|v\.png|t\.jpg)$/.test(kind) || !data) return null;
  const f = cfile(key, kind), tmp = f + '.' + process.pid + '.tmp';
  await fs.promises.mkdir(path.dirname(f), { recursive: true });
  await fs.promises.writeFile(tmp, Buffer.from(data));
  await fs.promises.rename(tmp, f).catch(async e => { await fs.promises.unlink(tmp).catch(() => {}); throw e; });
  clearTimeout(pruneT); pruneT = setTimeout(prune, 20000);
  return pathToFileURL(f).href;
}
async function prune() {
  try {
    const all = []; let total = 0;
    for (const d of await fs.promises.readdir(cacheDir).catch(() => [])) {
      const dd = path.join(cacheDir, d);
      for (const n of await fs.promises.readdir(dd).catch(() => [])) {
        const f = path.join(dd, n); const s = await fs.promises.stat(f).catch(() => null);
        if (!s || !s.isFile()) continue;
        if (n.endsWith('.tmp') && Date.now() - s.mtimeMs > 3600e3) { await fs.promises.unlink(f).catch(() => {}); continue; }
        all.push({ f, size: s.size, t: s.mtimeMs }); total += s.size;
      }
    }
    if (total <= CACHE_MAX) return;
    all.sort((a, b) => a.t - b.t);
    for (const x of all) { if (total <= CACHE_LOW) break; await fs.promises.unlink(x.f).catch(() => {}); total -= x.size; }
    log('psdfast cache pruned to', Math.round(total / 1048576) + 'MB');
  } catch (e) { log('psdfast prune', e && e.message); }
}

/* ---------- Windows 系统缩略图缓存(只查缓存,不触发生成) ---------- */
let sh = null, shBuf = Buffer.alloc(0), shSeq = 0, shDead = false, shIdle = null;
const shPend = new Map();
function shStart() {
  const exe = path.join(__dirname, 'bin', 'pepo_shthumb.exe');
  if (process.platform !== 'win32' || !fs.existsSync(exe)) { shDead = true; return; }
  try { sh = spawn(exe, [], { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] }); } catch (e) { shDead = true; sh = null; return; }
  const me = sh;
  me.on('error', () => { shDead = true; if (sh === me) sh = null; });
  me.on('exit', () => { if (sh === me) sh = null; for (const cb of shPend.values()) cb(null); shPend.clear(); shBuf = Buffer.alloc(0); });
  me.stdin.on('error', () => {});
  me.stdout.on('data', d => {
    shBuf = shBuf.length ? Buffer.concat([shBuf, d]) : d;
    for (;;) {
      const nl = shBuf.indexOf(10); if (nl < 0) return;
      const [id, st, len] = shBuf.toString('utf8', 0, nl).split('\t'); const n = +len || 0;
      if (shBuf.length < nl + 1 + n) return;
      const png = n ? Buffer.from(shBuf.subarray(nl + 1, nl + 1 + n)) : null;
      shBuf = shBuf.subarray(nl + 1 + n);
      const cb = shPend.get(+id); if (cb) { shPend.delete(+id); cb(st === 'ok' ? png : null); }
    }
  });
}
function shellThumb(p, size) {
  return new Promise(res => {
    if (shDead || typeof p !== 'string' || /[\t\r\n]/.test(p)) { res(null); return; }
    if (!sh) shStart();
    if (!sh) { res(null); return; }
    const id = ++shSeq;
    const to = setTimeout(() => { shPend.delete(id); res(null); }, 2500);
    shPend.set(id, v => { clearTimeout(to); res(v); });
    try { sh.stdin.write(id + '\t' + (size | 0 || 256) + '\t24\t' + p + '\n'); } catch (e) { shPend.delete(id); clearTimeout(to); res(null); }
    clearTimeout(shIdle); shIdle = setTimeout(() => { try { if (sh) sh.stdin.end(); } catch (e) {} }, 90000);
  });
}

function setup(ipcMain, opts) {
  log = (opts && opts.log) || log;
  try { cacheDir = path.join(opts.app.getPath('userData'), 'cache', 'psd'); fs.mkdirSync(cacheDir, { recursive: true }); } catch (e) { cacheDir = null; log('psdfast cache dir', e && e.message); }
  ipcMain.handle('psdfast:head', (e, p) => head(String(p || '')));
  ipcMain.handle('psdfast:imgHead', (e, p) => imgHead(String(p || '')));
  ipcMain.handle('psdfast:merged', (e, p, off, prio, id, sz) => merged(String(p || ''), +off, prio, String(id), +sz || 0));
  ipcMain.handle('psdfast:abort', (e, id) => abort(String(id)));
  ipcMain.handle('psdfast:prio', (e, id, prio) => setPrio(String(id), prio));
  ipcMain.handle('psdfast:cachePut', (e, key, kind, data) => cachePut(String(key), String(kind), data).catch(err => { log('psdfast cachePut', err && err.message); return null; }));
  ipcMain.handle('psdfast:shellThumb', (e, p, size) => shellThumb(p, size));
  setTimeout(prune, 90000);
}
module.exports = { setup, head, merged, abort, setPrio, cachePut, shellThumb, _prune: prune };
