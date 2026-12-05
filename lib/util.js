'use strict';
// 公共小工具:依赖加载、CRC32、原子写文件、ID、文件名清理、并发池
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const { createRequire } = require('module');

// ---- 依赖加载:先走普通 require;找不到再到 PEPO_LIB_DEPS / lib/node_modules / ../../libdeps/node_modules 找
// (整合进主程序后把依赖装进 app/node_modules,这个回退就不会再被用到)
const depDirs = () => [process.env.PEPO_LIB_DEPS, path.join(__dirname, 'node_modules'), path.join(__dirname, '..', '..', 'libdeps', 'node_modules')].filter(Boolean);
const depCache = new Map();
function dep(name, optional) {
  if (depCache.has(name)) return depCache.get(name);
  let mod = null, err = null;
  try { mod = require(name); } catch (e) { err = e; }
  if (!mod) {
    for (const d of depDirs()) {
      try { mod = createRequire(path.join(d, 'x.js'))(name); err = null; break; } catch (e) { if (!err || e.code !== 'MODULE_NOT_FOUND') err = e; }
    }
  }
  depCache.set(name, mod);
  if (!mod && !optional) { const e = new Error('缺少依赖模块 ' + name + (err ? ':' + err.message : '')); e.code = 'EDEP'; throw e; }
  return mod;
}

// ---- CRC32
let crcTable = null;
function crc32(buf, prev) {
  if (zlib.crc32 && !process.env.PEPO_LIB_NO_ZLIB_CRC) return zlib.crc32(buf, prev || 0) >>> 0;
  if (!crcTable) { crcTable = new Int32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; crcTable[n] = c; } }
  let c = ~(prev || 0);
  if (typeof buf === 'string') buf = Buffer.from(buf);
  for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 255] ^ (c >>> 8);
  return ~c >>> 0;
}
const hex8 = n => (n >>> 0).toString(16).padStart(8, '0');

// ---- 文件
function fsyncDir(dir) {
  if (process.platform === 'win32') return;
  try { const fd = fs.openSync(dir, 'r'); try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); } } catch (e) { /* 某些文件系统不支持 */ }
}
let tmpSeq = 0;
const tmpName = f => f + '.tmp-' + process.pid + '-' + (++tmpSeq) + '-' + crypto.randomBytes(3).toString('hex');
// 原子写:临时文件 + fsync + rename;断电后要么是旧内容要么是新内容
function writeFileAtomic(file, data, o) {
  o = o || {};
  const tmp = tmpName(file);
  let fd = fs.openSync(tmp, 'w');
  try {
    if (typeof data === 'string') fs.writeSync(fd, data, null, 'utf8'); else fs.writeSync(fd, data, 0, data.length);
    if (o.fsync !== false) fs.fsyncSync(fd);
  } catch (e) { try { fs.closeSync(fd); } catch (_) {} try { fs.unlinkSync(tmp); } catch (_) {} throw e; }
  fs.closeSync(fd);
  try { fs.renameSync(tmp, file); } catch (e) { try { fs.unlinkSync(tmp); } catch (_) {} throw e; }
  if (o.fsync !== false) fsyncDir(path.dirname(file));
}
function readJSON(file, dflt) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')); } catch (e) { return dflt; }
}
function rmrf(p) { try { fs.rmSync(p, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); } catch (e) { /* 忽略 */ } }
function mkdirp(p) { fs.mkdirSync(p, { recursive: true }); }
async function copyFileAtomic(src, dst) {
  const tmp = tmpName(dst);
  try { await fs.promises.copyFile(src, tmp, fs.constants.COPYFILE_FICLONE); await fs.promises.rename(tmp, dst); }
  catch (e) { try { await fs.promises.unlink(tmp); } catch (_) {} throw e; }
}

// ---- ID:时间前缀 + 随机,16 位大写 base32,按时间大致有序
const B32 = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
let lastTs = 0, tsCounter = 0;
function genId() {
  let t = Date.now();
  if (t === lastTs) tsCounter++; else { lastTs = t; tsCounter = 0; }
  let s = '';
  let n = t * 8 + (tsCounter & 7);   // 时间部分 9 位
  for (let i = 0; i < 9; i++) { s = B32[n % 32] + s; n = Math.floor(n / 32); }
  const r = crypto.randomBytes(5);
  let bits = 0, acc = 0, out = '';
  for (const b of r) { acc = (acc << 8) | b; bits += 8; while (bits >= 5) { bits -= 5; out += B32[(acc >> bits) & 31]; } }
  return s + out.slice(0, 7);
}

// ---- 文件名
const WIN_RESERVED = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\..*)?$/i;
function nfc(s) { return String(s == null ? '' : s).normalize('NFC'); }
function sanitizeFileName(name, fallback, maxLen) {
  maxLen = maxLen || 80;
  let s = nfc(name).replace(/[<>:"/\\|?*\u0000-\u001f\u007f]/g, '_').replace(/\s+/g, ' ').trim();
  s = s.replace(/[. ]+$/g, '').replace(/^\.+/, '');
  if (WIN_RESERVED.test(s)) s = '_' + s;
  const chars = Array.from(s); if (chars.length > maxLen) s = chars.slice(0, maxLen).join('').trim();
  while (Buffer.byteLength(s) > 220) s = Array.from(s).slice(0, -1).join('');
  return s || fallback || 'untitled';
}
function splitName(file) {
  const b = path.basename(file); const i = b.lastIndexOf('.');
  if (i <= 0) return { name: nfc(b), ext: '' };
  return { name: nfc(b.slice(0, i)), ext: b.slice(i + 1).toLowerCase() };
}
// 目标目录里不重名:a.jpg -> a (1).jpg
function uniquePath(dir, base, ext, taken) {
  const dot = ext ? '.' + ext : '';
  let p = path.join(dir, base + dot), i = 0;
  const has = q => (taken && taken.has(process.platform === 'win32' ? q.toLowerCase() : q)) || fs.existsSync(q);
  while (has(p)) { i++; p = path.join(dir, base + ' (' + i + ')' + dot); }
  if (taken) taken.add(process.platform === 'win32' ? p.toLowerCase() : p);
  return p;
}

// ---- 并发池:fn(item,index) 最多 n 个同时;signal 中止后不再启动新的
async function mapPool(items, n, fn, signal) {
  const res = new Array(items.length);
  let next = 0, failed = null;
  const worker = async () => {
    for (;;) {
      if (failed || (signal && signal.aborted)) return;
      const i = next++; if (i >= items.length) return;
      try { res[i] = await fn(items[i], i); } catch (e) { failed = e; return; }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(n, items.length)) }, worker));
  if (failed) throw failed;
  return res;
}
const tick = () => new Promise(r => setImmediate(r));
function err(code, msg, extra) { const e = new Error(msg); e.code = code; if (extra) Object.assign(e, extra); return e; }
// 确定性伪随机(mulberry32),用于"随机排序/随机模式"可复现
function rng(seed) { let a = (seed >>> 0) || 1; return () => { a |= 0; a = (a + 0x6D2B79F5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
function strSeedHash(s) { let h = 2166136261; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); } return h >>> 0; }


// ---- 扫描忽略:AppleDouble(._*)、系统垃圾文件;极小疑似假图为软启发(不强依赖)
const JUNK_EXACT = /^(?:\.DS_Store|Thumbs\.db|desktop\.ini|ehthumbs\.db|\.localized)$/i;
function isJunkName(name) {
  const n = path.basename(String(name == null ? '' : name));
  if (!n) return true;
  if (n.startsWith('._')) return true; // Mac AppleDouble 元数据(常冒充 .tif/.jpg)
  return JUNK_EXACT.test(n);
}
// 软启发:体积 <1KB 且扩展名像图 → 多半是假图/残片;调用方可选用,测试不强依赖
const TINY_IMG_EXT = new Set(['.tif', '.tiff', '.jpg', '.jpeg', '.jpe', '.jfif', '.png', '.gif', '.bmp', '.webp', '.heic', '.heif', '.psd', '.psb']);
function isTinySuspectImage(name, size) {
  if (!(size >= 0 && size < 1024)) return false;
  return TINY_IMG_EXT.has(path.extname(String(name || '')).toLowerCase());
}

module.exports = { dep, crc32, hex8, writeFileAtomic, readJSON, rmrf, mkdirp, copyFileAtomic, fsyncDir, genId, nfc, sanitizeFileName, splitName, uniquePath, mapPool, tick, err, rng, strSeedHash, tmpName, isJunkName, isTinySuspectImage };
