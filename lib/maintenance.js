'use strict';
// 校验/修复(fsck)、导出(单个/批量/转格式/保留文件夹结构)、CSV
const fs = require('fs');
const path = require('path');
const U = require('./util');
const imaging = require('./imaging');
const L = require('./library');
const { Library, ITEMS, FOLDERS, TAGS, TAGGROUPS } = L;
const P = Library.prototype;
const arr = v => (v == null ? [] : Array.isArray(v) ? v : [v]);

// 校验库:缺文件、缺缩略图、孤儿目录(崩溃/撤销遗留)、悬空的文件夹引用、重复 id 等。
// o.repair: 修复 —— 孤儿目录里有完整元数据则收养回库,否则删除;悬空引用清掉;缺缩略图重新生成
P.fsck = async function (o) {
  o = o || {}; const rep = { items: this.store.size(ITEMS), missingFiles: [], missingThumbs: [], orphans: [], adopted: [], removedOrphans: [], danglingFolders: [], danglingLinks: [], brokenState: [], repaired: false };
  const imgDir = path.join(this.dir, 'images'); let dirs = []; try { dirs = fs.readdirSync(imgDir); } catch (e) { /* 没有 */ }
  const known = new Set();
  for (const it of this.store.values(ITEMS)) {
    known.add(it.id + '.info'); const d = this.itemDir(it.id);
    if (it.storage === 'copy') { if (!fs.existsSync(path.join(d, it.file))) rep.missingFiles.push(it.id); }
    else if (it.src && !fs.existsSync(it.src)) rep.danglingLinks.push(it.id);
    if (it.thumb && !fs.existsSync(path.isAbsolute(it.thumb) ? it.thumb : path.join(d, it.thumb))) rep.missingThumbs.push(it.id);
    if ((it.folders || []).some(f => !this.store.has(FOLDERS, f))) rep.danglingFolders.push(it.id);
    if (it.state === 'broken') rep.brokenState.push(it.id);
  }
  for (const n of dirs) if (n.endsWith('.info') && !known.has(n)) rep.orphans.push(n);
  if (o.repair && !this.readOnly) {
    const tx = this._tx();
    for (const n of rep.orphans) {
      const d = path.join(imgDir, n); const meta = U.readJSON(path.join(d, 'pepo-item.json'), null);
      if (meta && meta.id + '.info' === n && (meta.storage === 'link' || (meta.file && fs.existsSync(path.join(d, meta.file)))) && !this.store.has(ITEMS, meta.id)) {
        meta.folders = (meta.folders || []).filter(f => this.store.has(FOLDERS, f)); tx.setItem(meta); rep.adopted.push(meta.id);
      } else if (o.removeOrphans !== false) { U.rmrf(d); rep.removedOrphans.push(n); }
    }
    for (const id of rep.danglingFolders) { const it = tx.item(id); tx.patch(id, { folders: it.folders.filter(f => this.store.has(FOLDERS, f)) }); }
    for (const id of rep.missingFiles) tx.patch(id, { missing: true });
    tx.commit('修复素材库');
    for (const id of rep.danglingLinks) { const it = this.store.get(ITEMS, id); if (!it.missing) { const t2 = this._tx(); t2.patch(id, { missing: true }); t2.commit('标记缺失'); } }
    if (rep.missingThumbs.length) await this.reanalyze(rep.missingThumbs.filter(id => !rep.missingFiles.includes(id)));
    rep.repaired = true; this._buildIndexes();
  }
  rep.ok = !rep.missingFiles.length && !rep.orphans.length && !rep.danglingFolders.length && !rep.missingThumbs.length && !rep.danglingLinks.length;
  return rep;
};
// 数据库彻底损坏时:从各素材目录的 pepo-item.json 重建(文件夹结构按引用生成占位文件夹;标签重新登记)
Library.rebuildFromDisk = function (dir, o) {
  const info = Library.readInfo(dir); if (!info) throw U.err('ENOTLIB', '不是素材库');
  const dbDir = path.join(dir, 'db'); const bak = dbDir + '.broken-' + Date.now();
  if (fs.existsSync(dbDir)) fs.renameSync(dbDir, bak); U.mkdirp(dbDir);
  const lib = Library.open(dir, o); const imgDir = path.join(dir, 'images'); const tx = lib._tx(); const missingFolders = new Set(); let n = 0, skipped = 0;
  for (const nm of fs.readdirSync(imgDir)) {
    if (!nm.endsWith('.info')) continue; const meta = U.readJSON(path.join(imgDir, nm, 'pepo-item.json'), null);
    if (!meta || !meta.id || meta.id + '.info' !== nm) { skipped++; continue; }
    tx.setItem(meta); n++; for (const f of meta.folders || []) missingFolders.add(f);
    for (const t of meta.tags || []) if (!tx.get(TAGS, L.tkey(t))) tx.put(TAGS, L.tkey(t), { name: t, createdAt: Date.now(), star: false });
  }
  let i = 0; for (const f of missingFolders) tx.put(FOLDERS, f, { id: f, name: '恢复的文件夹 ' + (++i), parent: null, order: i, icon: null, color: null, desc: '', autoTags: [], createdAt: Date.now(), modifiedAt: Date.now() });
  tx.commit('重建索引'); lib.store.clearUndo(); lib._buildIndexes();
  return { lib, items: n, skipped, foldersRecreated: missingFolders.size, oldDb: bak };
};

// ---- 导出
// o: format 'original'|'jpg'|'png'|'webp'|'avif'|'tif'  quality  maxSize  keepFolders(按库内文件夹建目录)  nameTemplate  conflict 'rename'|'skip'|'overwrite'  onProgress  signal
P.exportItems = async function (ids, destDir, o) {
  o = Object.assign({ format: 'original', conflict: 'rename', concurrency: 3 }, o || {});
  U.mkdirp(destDir); const lk = this._lockedFolderSet ? this._lockedFolderSet() : null; const items = arr(ids).map(i => this.store.get(ITEMS, i)).filter(i => i && !(lk && this._itemLocked(i, lk)));
  const rep = { done: [], failed: [], skipped: [] }; const taken = new Set(); let n = 0;
  // 先在同步段里分配好不冲突的目标路径(并发安全)
  const plan = items.map((it, idx) => {
    const sub = o.keepFolders && it.folders && it.folders.length ? this.folderPath(it.folders[0]).map(x => U.sanitizeFileName(x, '_', 60)) : [];
    const dir = path.join(destDir, ...sub); U.mkdirp(dir);
    const ext = o.format === 'original' ? it.ext : (o.format === 'jpeg' ? 'jpg' : o.format);
    const base = o.nameTemplate ? this.previewRename([it.id], { template: o.nameTemplate, start: idx + 1, pad: String(items.length).length })[0].to : it.name;
    const safe = U.sanitizeFileName(base, 'untitled', 120);
    let target = path.join(dir, safe + (ext ? '.' + ext : ''));
    const key = process.platform === 'win32' ? target.toLowerCase() : target;
    if (o.conflict === 'rename') target = U.uniquePath(dir, safe, ext, taken);
    else if (fs.existsSync(target) && o.conflict === 'skip') return { it, skip: true, target };
    else taken.add(key);
    return { it, target };
  });
  await U.mapPool(plan, o.concurrency, async (p) => {
    if (p.skip) { rep.skipped.push({ id: p.it.id, path: p.target, reason: 'exists' }); return; }
    const src = this.filePath(p.it);
    try {
      if (!src || !fs.existsSync(src)) throw U.err('ENOENT', '源文件不存在');
      const tmp = U.tmpName(p.target);
      if (o.format === 'original' && !o.maxSize) { await fs.promises.copyFile(src, tmp); }
      else if (o.format === 'original') { await imaging.convert(src, tmp, { ext: p.it.ext, format: p.it.ext === 'jpeg' ? 'jpg' : p.it.ext, quality: o.quality, maxSize: o.maxSize }); }
      else await imaging.convert(src, tmp, { ext: p.it.ext, format: o.format, quality: o.quality, maxSize: o.maxSize });
      await fs.promises.rename(tmp, p.target); rep.done.push({ id: p.it.id, path: p.target });
      if (o.writeMeta) fs.writeFileSync(p.target + '.json', JSON.stringify({ name: p.it.name, tags: p.it.tags, star: p.it.star, note: p.it.note, url: p.it.url, annotation: p.it.annotation, palette: p.it.palette }, null, 2));
    } catch (e) { try { fs.unlinkSync(U.tmpName(p.target)); } catch (_) {} rep.failed.push({ id: p.it.id, error: e.message }); }
    n++; if (o.onProgress) try { o.onProgress({ done: n, total: plan.length }); } catch (_) {}
  }, o.signal);
  return rep;
};
const csvCell = v => { const s = v == null ? '' : String(v); return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };
P.exportCSV = function (ids, file, o) {
  const items = (ids == null ? [...this.store.values(ITEMS)].filter(i => !i.deleted) : arr(ids).map(i => this.store.get(ITEMS, i)).filter(Boolean));
  const cols = ['id', 'name', 'ext', 'width', 'height', 'size', 'star', 'tags', 'folders', 'url', 'note', 'annotation', 'dominant', 'addedAt', 'path'];
  const rows = [cols.join(',')];
  for (const it of items) rows.push([it.id, it.name, it.ext, it.width, it.height, it.size, it.star || 0, (it.tags || []).join(';'), (it.folders || []).map(f => this.folderPath(f).join('/')).join(';'), it.url, it.note, it.annotation, it.dominant || '', new Date(it.addedAt).toISOString(), this.filePath(it)].map(csvCell).join(','));
  fs.writeFileSync(file, '\uFEFF' + rows.join('\r\n') + '\r\n'); return items.length;
};
module.exports = {};
