'use strict';
// 整库备份 / 还原(zip)、元数据自动备份(backup/ 目录)
const fs = require('fs');
const path = require('path');
const U = require('./util');
const L = require('./library');
const { writeSnapshotFile, Store } = require('./store');
const { Library, ITEMS } = L;
const P = Library.prototype;

const STORE_EXT = new Set(['jpg', 'jpeg', 'png', 'webp', 'avif', 'gif', 'zip', 'mp4', 'mov', 'webm', 'mkv', 'psd', 'psb', 'ksp', 'mp3', 'heic', 'jxl', '7z', 'rar', 'woff2']);
const MANIFEST = 'manifest.json';

// o: includeTrash(默认 true) includeLinked(把引用模式的原文件一并打包,还原后变成复制模式) onProgress signal
P.backupToZip = async function (zipPath, o) {
  o = Object.assign({ includeTrash: true, includeLinked: false }, o || {});
  const yazl = U.dep('yazl'); this._flushMeta(); if (!this.readOnly) this.store.checkpoint();
  U.mkdirp(path.dirname(zipPath));
  const tmpSnap = U.tmpName(path.join(this.dir, 'db', 'backup-snap')); const tmpZip = zipPath + '.partial-' + process.pid;
  const keepItem = it => o.includeTrash || !it.deleted;
  const linked = [];
  writeSnapshotFile(tmpSnap, this.store.data, this.store.seq, (c, k, v) => {
    if (c !== ITEMS) return v; if (!keepItem(v)) return undefined;
    if (v.storage === 'link' && o.includeLinked && v.src && fs.existsSync(v.src)) { const file = this._diskName(v.name, v.ext); linked.push({ id: v.id, src: v.src, file }); return Object.assign({}, v, { storage: 'copy', file, src: null, missing: false }); }
    return v;
  });
  const zip = new yazl.ZipFile(); let zipErr = null; zip.on('error', e => { zipErr = e; }); const out = fs.createWriteStream(tmpZip); zip.outputStream.pipe(out);
  const manifest = { format: 'pepolib-backup', version: 1, libId: this.info.id, name: this.info.name, createdAt: Date.now(), items: 0, files: 0, bytes: 0, linkedMissing: [] };
  let total = 0, wrote = 0;
  const add = (src, name, size) => { const comp = !STORE_EXT.has(path.extname(name).slice(1).toLowerCase()); const opt = { mtime: new Date(fs.statSync(src).mtimeMs) }; if (comp) opt.compressionLevel = 3; else opt.compress = false; zip.addFile(src, name, opt); manifest.files++; manifest.bytes += size || 0; };
  try {
    add(path.join(this.dir, 'pepolib.json'), 'pepolib.json'); add(tmpSnap, 'db/snapshot.json', fs.statSync(tmpSnap).size);
    const linkedIds = new Map(linked.map(l => [l.id, l]));
    for (const it of this.store.values(ITEMS)) {
      if (!keepItem(it)) continue; manifest.items++;
      const d = this.itemDir(it.id); let names = []; try { names = fs.readdirSync(d); } catch (e) { /* 目录丢失 */ }
      for (const n of names) { if (n.startsWith('.') || /\.tmp-/.test(n)) continue; if (n === 'pepo-item.json') continue; const p = path.join(d, n); let st; try { st = fs.statSync(p); } catch (e) { continue; } if (st.isFile()) { add(p, 'images/' + it.id + '.info/' + n, st.size); total += st.size; } }
      const lk = linkedIds.get(it.id); if (lk) { try { const st = fs.statSync(lk.src); add(lk.src, 'images/' + it.id + '.info/' + lk.file, st.size); total += st.size; } catch (e) { manifest.linkedMissing.push(it.id); } }
    }
    zip.addBuffer(Buffer.from(JSON.stringify(manifest, null, 2)), MANIFEST);
    zip.end();
    await new Promise((resolve, reject) => { out.on('finish', resolve); out.on('error', reject); zip.outputStream.on('error', reject); zip.on('error', reject); if (zipErr) reject(zipErr); if (o.signal) o.signal.addEventListener('abort', () => reject(U.err('EABORT', '已取消'))); if (o.onProgress) zip.outputStream.on('data', c => { wrote += c.length; try { o.onProgress({ bytes: wrote, total }); } catch (e) { /* ignore */ } }); });
    fs.renameSync(tmpZip, zipPath);
  } catch (e) { try { out.destroy(); } catch (_) {} U.rmrf(tmpZip); throw e; } finally { U.rmrf(tmpSnap); }
  return { path: zipPath, size: fs.statSync(zipPath).size, items: manifest.items, files: manifest.files, linkedMissing: manifest.linkedMissing };
};

// 还原:解到临时目录 → 校验(CRC、清单、路径穿越)→ 重命名为最终目录。返回新库目录。
// 安全解压:路径穿越/绝对路径/盘符/空字节一律拒绝,逐条 CRC 校验,失败抛 EZIP(调用方负责清理 tmp)。返回写出的文件数。
async function extractZip(zipPath, tmp) {
  const yauzl = U.dep('yauzl'); let count = 0; const rootReal = path.resolve(tmp) + path.sep;
  const zf = await new Promise((res, rej) => yauzl.open(zipPath, { lazyEntries: true, autoClose: false, validateEntrySizes: true, strictFileNames: false }, (e, z) => e ? rej(U.err('EZIP', '不是有效的备份文件:' + e.message)) : res(z)));
  try {
    U.mkdirp(tmp);
    await new Promise((resolve, reject) => {
      zf.on('error', reject); zf.on('end', resolve);
      zf.on('entry', entry => {
        const name = entry.fileName.replace(/\\/g, '/');
        const bad = /^\/|^[a-zA-Z]:|(^|\/)\.\.(\/|$)|\u0000/.test(name);
        if (bad) return reject(U.err('EZIP', '备份文件含有不安全的路径:' + name));
        if (name.endsWith('/')) { U.mkdirp(path.join(tmp, name)); return zf.readEntry(); }
        const target = path.join(tmp, name); if (!path.resolve(target).startsWith(rootReal)) return reject(U.err('EZIP', '备份文件含有不安全的路径:' + name));
        U.mkdirp(path.dirname(target));
        zf.openReadStream(entry, (e, rs) => {
          if (e) return reject(e); let crc = 0; const ws = fs.createWriteStream(target);
          rs.on('data', d => { crc = U.crc32(d, crc); }); rs.on('error', reject); ws.on('error', reject);
          ws.on('finish', () => { if (crc !== entry.crc32) return reject(U.err('EZIP', '校验失败(CRC 不一致):' + name)); count++; zf.readEntry(); });
          rs.pipe(ws);
        });
      });
      zf.readEntry();
    });
  } catch (e) { try { zf.close(); } catch (_) {} throw (e && e.code ? e : U.err('EZIP', '备份文件无法读取:' + (e && e.message))); }
  zf.close(); return count;
}
Library.extractZip = extractZip;

// 还原:解到临时目录 → 校验(CRC、清单、路径穿越)→ 重命名为最终目录。返回新库目录。
Library.restoreFromZip = async function (zipPath, destParent, o) {
  o = o || {}; U.mkdirp(destParent);
  const tmp = path.join(destParent, '.restoring-' + process.pid + '-' + Date.now());
  const fail = e => { U.rmrf(tmp); throw (e && e.code ? e : U.err('EZIP', '备份文件无法读取:' + (e && e.message))); };
  let manifest = null, info = null, count = 0;
  try {
    count = await extractZip(zipPath, tmp);
    manifest = U.readJSON(path.join(tmp, MANIFEST), null); info = Library.readInfo(tmp);
    if (!manifest || manifest.format !== 'pepolib-backup') throw U.err('EZIP', '不是素材库备份(缺少 manifest.json)');
    if (!info || info.format !== L.FORMAT) throw U.err('EZIP', '备份里缺少 pepolib.json');
    if (!fs.existsSync(path.join(tmp, 'db', 'snapshot.json'))) throw U.err('EZIP', '备份里缺少数据库快照');
    U.mkdirp(path.join(tmp, 'images')); U.mkdirp(path.join(tmp, 'backup')); fs.unlinkSync(path.join(tmp, MANIFEST));
    const name = o.name || info.name;
    let final = path.join(destParent, U.sanitizeFileName(name, 'Library', 60) + '.pepolib');
    if (fs.existsSync(final)) { if (o.overwrite) throw U.err('EEXIST', '目标已存在'); final = U.uniquePath(destParent, U.sanitizeFileName(name, 'Library', 60), 'pepolib'); }
    if (o.newId !== false) { info = Object.assign({}, info, { id: U.genId(), name, restoredFrom: manifest.libId }); U.writeFileAtomic(path.join(tmp, 'pepolib.json'), JSON.stringify(info, null, 2)); }
    fs.renameSync(tmp, final);
    return { dir: final, items: manifest.items, files: count, manifest };
  } catch (e) { fail(e); }
};

// ---- 元数据自动备份(只含数据库快照,很小)
P.metaBackup = function (o) {
  o = Object.assign({ keep: 10 }, o || {}); this._rw(); const dir = path.join(this.dir, 'backup'); U.mkdirp(dir);
  const name = 'meta-' + new Date(this._now()).toISOString().replace(/[:.]/g, '-') + '.snap'; writeSnapshotFile(path.join(dir, name), this.store.data, this.store.seq);
  const all = fs.readdirSync(dir).filter(n => /^meta-.*\.snap$/.test(n)).sort(); for (const old of all.slice(0, Math.max(0, all.length - o.keep))) U.rmrf(path.join(dir, old));
  return name;
};
P.listMetaBackups = function () { const dir = path.join(this.dir, 'backup'); try { return fs.readdirSync(dir).filter(n => /^meta-.*\.snap$/.test(n)).sort().reverse().map(n => ({ name: n, size: fs.statSync(path.join(dir, n)).size, mtime: fs.statSync(path.join(dir, n)).mtimeMs })); } catch (e) { return []; } };
// 离线还原(库必须是关闭的)
Library.restoreMetaBackup = function (dir, name) {
  const snap = path.join(dir, 'backup', name);
  if (!fs.existsSync(snap)) throw U.err('ENOENT', '备份不存在');
  const chk = new Store(path.join(dir, 'backup'), { readOnly: true }); chk._readSnapshot = Store.prototype._readSnapshot; const parsed = chk._readSnapshot(snap); if (!parsed) throw U.err('EBADSNAP', '备份文件已损坏');
  const lockFile = path.join(dir, 'db', 'LOCK'); if (fs.existsSync(lockFile)) { const cur = U.readJSON(lockFile, null); if (cur) { try { process.kill(cur.pid, 0); throw U.err('ELOCKED', '库正在使用,请先关闭'); } catch (e) { if (e.code === 'ELOCKED') throw e; } } }
  const dbDir = path.join(dir, 'db'); const old = dbDir + '.before-restore-' + Date.now(); if (fs.existsSync(dbDir)) fs.renameSync(dbDir, old);
  U.mkdirp(dbDir); fs.copyFileSync(snap, path.join(dbDir, 'snapshot.json')); return { previousDb: old, seq: parsed.seq };
};
module.exports = {};
