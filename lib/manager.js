'use strict';
// 多素材库管理(注册表、当前库、切换、最近列表、失效路径)与库间复制/合并
const fs = require('fs');
const path = require('path');
const U = require('./util');
const L = require('./library');
const { Library, ITEMS, FOLDERS, TAGGROUPS, TAGS } = L;
const arr = v => (v == null ? [] : Array.isArray(v) ? v : [v]);
const samePath = (a, b) => (process.platform === 'win32' ? path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase() : path.resolve(a) === path.resolve(b));

class LibraryManager {
  // registryFile: 例如 path.join(app.getPath('userData'), 'libraries.json')
  constructor(registryFile, o) {
    this.file = registryFile; this.opts = o || {}; this.openLibs = new Map(); // path -> Library
    const reg = U.readJSON(registryFile, null); this.reg = reg && Array.isArray(reg.libs) ? reg : { version: 1, current: null, libs: [] };
  }
  _save() { U.mkdirp(path.dirname(this.file)); U.writeFileAtomic(this.file, JSON.stringify(this.reg, null, 2)); }
  _find(idOrPath) { return this.reg.libs.find(l => l.id === idOrPath || samePath(l.path, idOrPath)); }
  _register(lib) {
    let e = this._find(lib.dir);
    if (!e) { e = { id: lib.id, name: lib.name, path: lib.dir, createdAt: lib.info.createdAt, lastOpened: Date.now() }; this.reg.libs.push(e); }
    else { e.id = lib.id; e.name = lib.name; e.path = lib.dir; e.lastOpened = Date.now(); }
    this._save(); return e;
  }
  list() {
    return this.reg.libs.map(e => { const exists = fs.existsSync(e.path) && Library.isLibrary(e.path); const info = exists ? Library.readInfo(e.path) : null; const open = this.openLibs.has(e.path);
      return { id: e.id, name: (info && info.name) || e.name, path: e.path, exists, missing: !exists, open, current: e.id === this.reg.current, lastOpened: e.lastOpened, createdAt: e.createdAt, stats: info && info.stats || null, kind: (info && info.kind) || 'pepo', eagleDir: info && info.eagleDir || null, eaglePack: info && info.eaglePack || null, eagleWrite: !!(info && info.eagleWrite) };
    }).sort((a, b) => b.lastOpened - a.lastOpened);
  }
  create(parentDir, name, o) {
    const lib = Library.create(parentDir, name, o); this.openLibs.set(lib.dir, lib); lib.on('close', () => { if (this.openLibs.get(lib.dir) === lib) this.openLibs.delete(lib.dir); }); this._register(lib);
    if (!(o && o.makeCurrent === false)) this.reg.current = lib.id; this._save(); return lib;
  }
  open(dir, o) {
    dir = path.resolve(dir); let lib = this.openLibs.get(dir);
    if (!lib) {
      lib = this._reopenEagle(dir, o);   // K.37: Eagle 影子库重启后也要按 Eagle 方式打开(同步 + 后台补缩略图 + 只读保护)
      if (!lib) lib = Library.open(dir, o);
      this.openLibs.set(dir, lib); lib.on('close', () => { if (this.openLibs.get(dir) === lib) this.openLibs.delete(dir); });
    }
    this._register(lib); return lib;
  }
  // K.37: 之前 switchTo/open 一律用 Library.open,Eagle 影子库在 Pepo 重启后就变成了普通库:不再从 Eagle 同步、
  // 不再后台生成缩略图(Eagle 对小图不生成 _thumbnail,这些素材就一直显示占位图)。这里按 pepolib.json 的 kind 识别并恢复。
  _reopenEagle(dir, o) {
    if (o && o.plainEagle) return null;
    let info = null; try { info = Library.readInfo(dir); } catch (e) { info = null; }
    if (!info || (info.kind !== 'eagle' && info.kind !== 'eaglepack') || !info.eagleDir || typeof Library.openEagle !== 'function') return null;
    try {
      const crypto = require('crypto'); const ed = path.resolve(info.eagleDir);
      const key = crypto.createHash('sha1').update(process.platform === 'win32' ? ed.toLowerCase() : ed).digest('hex').slice(0, 12);
      if (path.basename(dir).toLowerCase() !== ('eagle-' + key + '.pepolib').toLowerCase()) return null;   // 目录名对不上就别新建另一个影子库
      // 素材包:必要时重新解压到 virtual.library(包未变则跳过)
      if (info.kind === 'eaglepack' && info.eaglePack && typeof Library.openEaglePack === 'function') {
        const parent = path.dirname(dir);
        // openEaglePack 是 async,同步 reopen 时只确保 marker 仍有效;否则退回已缓存的 virtual.library
        try {
          const EP = require('./eagle_pack');
          const st = require('fs').statSync(info.eaglePack);
          const marker = path.join(EP.packsRoot(parent), EP.keyOf(info.eaglePack), 'pack-source.json');
          let ok = false;
          if (require('fs').existsSync(marker)) {
            const m = JSON.parse(require('fs').readFileSync(marker, 'utf8'));
            ok = m.complete && m.size === st.size && m.mtimeMs === st.mtimeMs;
          }
          if (!ok) {
            // 同步路径无法 await 解压;标记错误,退回已有缓存(若有)
            this.lastEagleError = 'Eagle 素材包缓存过期,请重新打开该 .eaglepack';
          }
        } catch (e) { this.lastEagleError = e && e.message || String(e); }
      }
      const lib = Library.openEagle(ed, path.dirname(dir), {});
      if (!samePath(lib.dir, dir)) { try { lib.close(); } catch (e) { /* ignore */ } return null; }
      if (info.kind === 'eaglepack') {
        try { require('./eagle_pack').markPackLib(lib, info.eaglePack, info.name); } catch (e) { /* ignore */ }
      } else {
        // 之前重启后这个库一直是可编辑的(采集/打标签都存进 Pepo),保持这个行为:"本地整理"——改动只存在 Pepo 里,不写 Eagle 文件
        if (!lib.eagle.write && !(o && o.eagleReadOnly)) lib.eagle.local = true;
      }
      if (!(o && o.sync === false)) setTimeout(() => { if (lib.closed) return; lib.syncEagle().catch(err => { try { lib.eagle.warnings.unshift('同步失败:' + err.message); lib.emit('eagle', { type: 'syncError', error: err.message }); } catch (e) { /* ignore */ } }); }, 0);
      return lib;
    } catch (e) {
      this.lastEagleError = e && e.message || String(e);   // Eagle 库不在了(移动盘未连接等)→ 退回普通方式打开影子库(只看已同步的内容)
      return null;
    }
  }
  current() { const e = this._find(this.reg.current || ''); return e ? this.openLibs.get(e.path) || null : null; }
  currentId() { return this.reg.current; }
  // 切换:默认关闭之前的当前库(释放锁),打开目标库并设为当前
  switchTo(idOrPath, o) {
    o = o || {}; const e = this._find(idOrPath); const dir = e ? e.path : path.resolve(idOrPath);
    if (e && !fs.existsSync(dir)) throw U.err('EMOVED', '素材库路径已不存在(可能被移动或硬盘未连接):' + dir, { id: e.id });
    const prev = this.current();
    const lib = this.open(dir, o);
    if (prev && prev !== lib && o.keepOpen !== true) prev.close();
    this.reg.current = lib.id; this._save(); return lib;
  }
  relocate(id, newDir) { const e = this._find(id); if (!e) throw U.err('ENOENT', '未登记的库'); if (!Library.isLibrary(newDir)) throw U.err('ENOTLIB', '新路径不是素材库'); e.path = path.resolve(newDir); this._save(); return e; }
  remove(id) { const e = this._find(id); if (!e) return false; const lib = this.openLibs.get(e.path); if (lib) lib.close(); this.reg.libs = this.reg.libs.filter(x => x !== e); if (this.reg.current === e.id) this.reg.current = null; this._save(); return true; }
  closeAll() { for (const l of [...this.openLibs.values()]) l.close(); this.openLibs.clear(); }
  async importBackup(zipPath, destParent, o) { const r = await Library.restoreFromZip(zipPath, destParent, o); const lib = this.open(r.dir); if (!(o && o.makeCurrent === false)) { this.reg.current = lib.id; this._save(); } return { lib, restored: r }; }
  async importEagleAsNew(eagleDir, parentDir, name, o) { const r = await Library.importEagleAsNew(eagleDir, parentDir, name, o); const dir = r.lib.dir; r.lib.close(); const lib = this.open(dir); if (!(o && o.makeCurrent === false)) { this.reg.current = lib.id; this._save(); } return { lib, report: r.report }; }
  // 就地打开 Eagle 库(影子库):shadowParent 默认放在注册表同目录的 eagle-libs/ 下
  async openEagle(eagleDir, o) {
    o = o || {}; const parent = o.shadowParent || path.join(path.dirname(this.file), 'eagle-libs');
    // .eaglepack → 解压到缓存 virtual.library 再开只读影子库(写回永久关闭)
    if (typeof Library.isEaglePackPath === 'function' && Library.isEaglePackPath(eagleDir)) {
      const lib = await Library.openEaglePack(eagleDir, parent, o);
      this.openLibs.set(lib.dir, lib); lib.on('close', () => { if (this.openLibs.get(lib.dir) === lib) this.openLibs.delete(lib.dir); });
      this._register(lib); const e = this._find(lib.dir); e.kind = 'eaglepack'; e.eagleDir = lib.eagle && lib.eagle.dir; e.eaglePack = eagleDir;
      const prev = this.current(); if (prev && prev !== lib && o.keepOpen !== true) prev.close();
      this.reg.current = lib.id; this._save();
      if (o.sync !== false) { if (o.wait) await lib.syncEagle(); else lib.syncEagle().catch(err => { lib.eagle.warnings.unshift('同步失败:' + err.message); lib.emit('eagle', { type: 'syncError', error: err.message }); }); }
      return lib;
    }
    const lib = Library.openEagle(eagleDir, parent, o); this.openLibs.set(lib.dir, lib); lib.on('close', () => { if (this.openLibs.get(lib.dir) === lib) this.openLibs.delete(lib.dir); });
    this._register(lib); const e = this._find(lib.dir); e.kind = 'eagle'; e.eagleDir = lib.eagle.dir;
    const prev = this.current(); if (prev && prev !== lib && o.keepOpen !== true) prev.close();
    this.reg.current = lib.id; this._save();
    if (o.sync !== false) { if (o.wait) await lib.syncEagle(); else lib.syncEagle().catch(err => { lib.eagle.warnings.unshift('同步失败:' + err.message); lib.emit('eagle', { type: 'syncError', error: err.message }); }); }
    return lib;
  }
  _lib(x) { if (x instanceof Library) return x; const e = this._find(x); let l = e && this.openLibs.get(e.path); if (!l && e && fs.existsSync(e.path)) l = this.open(e.path); if (!l) throw U.err('ENOENT', '库不存在或路径失效:' + x); return l; }
  copyItems(src, ids, dst, o) { return copyItems(this._lib(src), ids, this._lib(dst), o); }
  mergeLibrary(src, dst, o) { return copyItems(this._lib(src), null, this._lib(dst), Object.assign({ folders: 'mirror', tagGroups: true, includeTrash: false }, o)); }
}

// 库间复制 / 移动 / 合并。o: duplicate 'skip'|'import'|'merge'; folders 'none'|'mirror'; folder 目标父文件夹; move; tagGroups; keepId(默认 true,id 空闲时沿用,便于合并);includeTrash
async function copyItems(src, ids, dst, o) {
  o = Object.assign({ duplicate: 'skip', folders: 'none', keepId: true, move: false }, o || {}); dst._rw(); if (o.move) src._rw();
  if (src === dst) throw U.err('EARG', '源库和目标库相同');
  const list = (ids == null ? [...src.store.values(ITEMS)].filter(i => o.includeTrash || !i.deleted) : arr(ids).map(i => src.store.get(ITEMS, i)).filter(Boolean));
  const rep = { copied: [], skipped: [], failed: [], idMap: {} }; const tx = dst._tx(); const fmap = new Map();
  const mapFolder = fid => {
    if (o.folders !== 'mirror') return o.folder || null; if (fmap.has(fid)) return fmap.get(fid);
    const names = src.folderPath(fid); if (!names.length) return o.folder || null; const id = dst.ensureFolderPath(names, o.folder || null); fmap.set(fid, id); return id;
  };
  const done = [];
  for (const it of list) {
    const hit = it.hash ? [...(dst.hashIdx.get(it.hash) || [])].map(i => dst.store.get(ITEMS, i)).find(x => x && !x.deleted) : null;
    if (hit && o.duplicate !== 'import') {
      if (o.duplicate === 'merge') { tx.patch(hit.id, { tags: dst._mergeTagList(hit.tags, it.tags, tx), note: hit.note || it.note, url: hit.url || it.url, star: Math.max(hit.star || 0, it.star || 0) }); }
      rep.skipped.push({ id: it.id, reason: 'duplicate', existingId: hit.id }); rep.idMap[it.id] = hit.id; if (o.move) done.push(it.id); continue;
    }
    const sameId = o.keepId && !dst.store.has(ITEMS, it.id) && !tx.pend.has(it.id);
    const nid = sameId ? it.id : U.genId(); const sdir = src.itemDir(it.id), ddir = dst.itemDir(nid), tmp = ddir + '.copying';
    try {
      U.rmrf(tmp); U.mkdirp(tmp);
      for (const n of fs.existsSync(sdir) ? fs.readdirSync(sdir) : []) { if (n === 'pepo-item.json') continue; if (it.storage === 'link' && n !== it.thumb) continue; await fs.promises.copyFile(path.join(sdir, n), path.join(tmp, n), fs.constants.COPYFILE_FICLONE); }
      if (it.storage === 'copy' && !fs.existsSync(path.join(tmp, it.file))) throw U.err('ENOENT', '源文件缺失');
      U.rmrf(ddir); fs.renameSync(tmp, ddir);
      const folders = (it.folders || []).filter(f => !o.onlyFolders || o.onlyFolders.has(f)).map(mapFolder).filter(Boolean); if (!folders.length && o.folder && o.folders !== 'mirror') folders.push(o.folder);
      const tags = dst._mergeTagList([], it.tags || [], tx);
      const ni = Object.assign({}, it, { id: nid, folders: [...new Set(folders)], tags, addedAt: dst._now(), modifiedAt: dst._now(), origin: it.origin, copiedFrom: src.id + ':' + it.id });
      if (o.includeTrash === false || !it.deleted) { ni.deleted = 0; ni.deletedFrom = []; }
      tx.setItem(ni); rep.copied.push(nid); rep.idMap[it.id] = nid; done.push(it.id);
    } catch (e) { U.rmrf(tmp); rep.failed.push({ id: it.id, error: e.message }); }
  }
  if (o.tagGroups) for (const g of src.store.values(TAGGROUPS)) { const ex = [...dst.store.values(TAGGROUPS)].find(x => x.name === g.name); if (!ex) { const id = U.genId(); tx.put(TAGGROUPS, id, Object.assign({}, g, { id, order: dst.store.size(TAGGROUPS), tags: dst._mergeTagList([], g.tags || [], tx) })); } else tx.put(TAGGROUPS, ex.id, Object.assign({}, ex, { tags: dst._mergeTagList(ex.tags, g.tags || [], tx) })); }
  tx.commit('从其它库复制 ' + rep.copied.length + ' 个');
  if (o.move && done.length) { src.purge(done, { force: true }); }
  dst._emit('copyIn', rep.copied); return rep;
}
module.exports = { LibraryManager, copyItems };
