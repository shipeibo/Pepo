'use strict';
// 素材库内核:一个 Library 实例 = 一个 .pepolib 目录(单写者)
// 目录布局(与 Eagle 的 images/<ID>.info 同构,便于以后做 .library 导入器):
//   X.pepolib/pepolib.json            库身份(格式版本/id/名称)
//   X.pepolib/db/                     WAL 数据库(snapshot.json/.bak, journal.log/.old, LOCK)
//   X.pepolib/images/<ID>.info/       每素材一个目录:原文件(复制模式)、_thumbnail.jpg|png、pepo-item.json(元数据镜像,用于重建)
//   X.pepolib/backup/                 元数据自动备份(快照 zip,见 backup.js)
const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');
const U = require('./util');
const C = require('./color');
const Q = require('./query');
const { Store } = require('./store');

const FORMAT = 'pepolib', VERSION = 1;
const ITEMS = 'items', FOLDERS = 'folders', SMART = 'smart', TAGGROUPS = 'tagGroups', TAGS = 'tags', FILTERS = 'filters', SET = 'settings';
const DEFAULTS = { thumbSize: 480, thumbQuality: 82, trashDays: 30, paletteCount: 6, importMode: 'copy', metaMirror: true, maxFolderDepth: 64, durable: true, autoBackupHours: 24, autoBackupKeep: 10 };
const LABELS = ['red', 'orange', 'yellow', 'green', 'cyan', 'blue', 'purple', 'pink', 'gray'];
const tkey = s => U.nfc(s).trim().toLowerCase();
function normTagName(s) { return U.nfc(s).replace(/[\u0000-\u001f]/g, '').replace(/\s+/g, ' ').trim().slice(0, 100); }

class Tx {
  constructor(lib) { this.lib = lib; this.changes = []; this.pend = new Map(); this.touched = new Set(); }
  item(id) { return this.pend.has(id) ? this.pend.get(id) : this.lib.store.get(ITEMS, id); }
  setItem(it) { this.pend.set(it.id, it); this.changes.push([ITEMS, it.id, it]); }
  patch(id, p) {
    const o = this.item(id); if (!o) return null;
    const n = Object.assign({}, o, p, { modifiedAt: this.lib._now() });
    this.setItem(n); return n;
  }
  put(c, k, v) { this.changes.push([c, k, v]); }
  del(c, k) { this.changes.push([c, k, undefined]); }
  get(c, k) { for (let i = this.changes.length - 1; i >= 0; i--) { const ch = this.changes[i]; if (ch[0] === c && ch[1] === k) return ch[2]; } return this.lib.store.get(c, k); }
  commit(label, fx) { if (!this.changes.length) return 0; const n = this.lib.store.commit(this.changes, { label, fx }); return n; }
}

const WEB_THUMB_EXT = /^(jpe?g|jpe|jfif|png|webp|avif|gif|bmp|svg|ico)$/i;   // Chromium <img> 能直接显示的格式
class Library extends EventEmitter {
  constructor(dir, o) {
    super();
    this.dir = path.resolve(dir); this.readOnly = !!(o && o.readOnly);
    this.opts = o || {};
    this.info = null; this.store = null;
    this.tagIdx = new Map();        // key -> {name, ids:Set} 仅未删除素材
    this.folderIdx = new Map();     // folderId -> Set(itemId) 仅未删除素材
    this.childIdx = new Map();      // parent|'' -> Set(folderId)
    this.hashIdx = new Map();       // hash -> Set(itemId) 全部素材
    this.trashIds = new Set();
    this.cnt = { live: 0, uncategorized: 0, untagged: 0 };
    this.dirtyMeta = new Set();
    this.tagClipboard = [];
    this.clock = null;
    this.closed = false;
  }
  _now() { return this.clock ? this.clock() : Date.now(); }
  // ---------------- 创建 / 打开
  static create(parentDir, name, o) {
    o = o || {};
    name = U.nfc(name || '').trim(); if (!name) throw U.err('EARG', '库名称不能为空');
    const base = U.sanitizeFileName(name, 'Library', 60);
    U.mkdirp(parentDir);
    let dir = path.join(parentDir, base + '.pepolib');
    if (fs.existsSync(dir)) {
      if (!o.unique) throw U.err('EEXIST', '已存在同名素材库:' + dir);
      dir = U.uniquePath(parentDir, base, 'pepolib');
    }
    const tmp = dir + '.creating-' + process.pid;
    U.rmrf(tmp); U.mkdirp(path.join(tmp, 'db')); U.mkdirp(path.join(tmp, 'images')); U.mkdirp(path.join(tmp, 'backup'));
    const info = { format: FORMAT, version: VERSION, id: U.genId(), name, createdAt: Date.now(), app: 'Pepo' };
    U.writeFileAtomic(path.join(tmp, 'pepolib.json'), JSON.stringify(info, null, 2));
    fs.renameSync(tmp, dir);
    return Library.open(dir, o);
  }
  static isLibrary(dir) { const j = U.readJSON(path.join(dir, 'pepolib.json'), null); return !!(j && j.format === FORMAT); }
  static readInfo(dir) { return U.readJSON(path.join(dir, 'pepolib.json'), null); }
  static open(dir, o) {
    const lib = new Library(dir, o);
    const info = U.readJSON(path.join(lib.dir, 'pepolib.json'), null);
    if (!fs.existsSync(lib.dir)) throw U.err('ENOENT', '素材库目录不存在:' + lib.dir);
    if (!info || info.format !== FORMAT) throw U.err('ENOTLIB', '这不是 Pepo 素材库(缺少或损坏的 pepolib.json):' + lib.dir);
    if (info.version > VERSION) throw U.err('EVERSION', '素材库版本(' + info.version + ')比当前程序支持的(' + VERSION + ')新,请升级程序');
    lib.info = info;
    lib.store = new Store(path.join(lib.dir, 'db'), { readOnly: lib.readOnly, durable: (o && o.durable) !== false, checkpointBytes: o && o.checkpointBytes, checkpointRecords: o && o.checkpointRecords });
    lib.store.onApply((c, k, a, b) => lib._onApply(c, k, a, b));
    lib.store.open();
    if (!lib.readOnly) lib.store.on('checkpoint', () => lib._flushMeta());
    lib._buildIndexes();
    lib.settings = Object.assign({}, DEFAULTS, lib.store.get(SET, 'main') || {});
    if (!lib.readOnly) { try { for (const n of fs.readdirSync(path.join(lib.dir, 'images'))) if (n.endsWith('.undone')) U.rmrf(path.join(lib.dir, 'images', n)); } catch (e) { /* ignore */ } }
    if (!lib.readOnly && !(o && o.noAutoTrash)) { try { lib.purgeExpiredTrash(); } catch (e) { /* 不影响打开 */ } }
    if (!lib.readOnly && !(o && (o.noAutoBackup || o.noAutoTrash)) && lib.store.size(ITEMS) > 0) { try { lib.autoMetaBackup(); } catch (e) { /* 不影响打开 */ } }
    return lib;
  }
  close() {
    if (this.closed) return; this.closed = true;
    try { if (!this.readOnly) { this._flushMeta(); this._writeInfoStats(); } } catch (e) { /* ignore */ }
    this.store.close(); this.emit('close');
  }
  get id() { return this.info.id; }
  get name() { return this.info.name; }
  get recovery() { return this.store.recovery; }
  _writeInfoStats() {
    this.info = Object.assign({}, this.info, { stats: { items: this.cnt.live, trash: this.trashIds.size, at: Date.now() } });
    U.writeFileAtomic(path.join(this.dir, 'pepolib.json'), JSON.stringify(this.info, null, 2), { fsync: false });
  }
  _rw() { if (this.readOnly) throw U.err('EREADONLY', '素材库以只读方式打开'); if (this.closed) throw U.err('ECLOSED', '素材库已关闭'); }
  // ---------------- 路径
  itemDir(id) { return path.join(this.dir, 'images', id + '.info'); }
  filePath(it) { if (typeof it === 'string') it = this.store.get(ITEMS, it); if (!it) return null; return it.storage === 'link' ? it.src : path.join(this.itemDir(it.id), it.file); }
  thumbPath(it) { if (typeof it === 'string') it = this.store.get(ITEMS, it); return it && it.thumb ? (path.isAbsolute(it.thumb) ? it.thumb : path.join(this.itemDir(it.id), it.thumb)) : null; }
  // ---------------- 索引
  _buildIndexes() {
    this.tagIdx.clear(); this.folderIdx.clear(); this.childIdx.clear(); this.hashIdx.clear(); this.trashIds.clear();
    this.cnt = { live: 0, uncategorized: 0, untagged: 0 };
    for (const it of this.store.values(ITEMS)) this._idxItem(it, +1);
    for (const f of this.store.values(FOLDERS)) this._idxFolder(f, +1);
  }
  _idxItem(it, d) {
    const add = d > 0;
    if (it.hash) { let s = this.hashIdx.get(it.hash); if (add) { if (!s) this.hashIdx.set(it.hash, s = new Set()); s.add(it.id); } else if (s) { s.delete(it.id); if (!s.size) this.hashIdx.delete(it.hash); } }
    if (it.deleted) { if (add) this.trashIds.add(it.id); else this.trashIds.delete(it.id); return; }
    this.cnt.live += d;
    if (!(it.folders && it.folders.length)) this.cnt.uncategorized += d;
    if (!(it.tags && it.tags.length)) this.cnt.untagged += d;
    for (const t of it.tags || []) {
      const k = tkey(t); let e = this.tagIdx.get(k);
      if (add) { if (!e) this.tagIdx.set(k, e = { name: t, ids: new Set() }); e.ids.add(it.id); } else if (e) { e.ids.delete(it.id); if (!e.ids.size) this.tagIdx.delete(k); }
    }
    for (const f of it.folders || []) {
      let s = this.folderIdx.get(f);
      if (add) { if (!s) this.folderIdx.set(f, s = new Set()); s.add(it.id); } else if (s) { s.delete(it.id); if (!s.size) this.folderIdx.delete(f); }
    }
  }
  _idxFolder(f, d) {
    const p = f.parent || ''; let s = this.childIdx.get(p);
    if (d > 0) { if (!s) this.childIdx.set(p, s = new Set()); s.add(f.id); } else if (s) { s.delete(f.id); if (!s.size) this.childIdx.delete(p); }
  }
  _onApply(c, k, old, nw) {
    if (c === ITEMS) {
      if (old) this._idxItem(old, -1);
      if (nw) this._idxItem(nw, +1);
      if (this.settings && this.settings.metaMirror) this.dirtyMeta.add(k);
    } else if (c === FOLDERS) { if (old) this._idxFolder(old, -1); if (nw) this._idxFolder(nw, +1); }
  }
  _flushMeta() {
    if (this.readOnly) return;
    for (const id of this.dirtyMeta) {
      const it = this.store.get(ITEMS, id); const dir = this.itemDir(id);
      if (!it) continue;
      try { if (fs.existsSync(dir)) U.writeFileAtomic(path.join(dir, 'pepo-item.json'), JSON.stringify(it), { fsync: false }); } catch (e) { /* 目录丢了由 fsck 报告 */ }
    }
    this.dirtyMeta.clear();
  }
  _tx() { this._rw(); return new Tx(this); }
  _emit(type, ids) { this.emit('change', { type, ids }); }
  // ---------------- 设置
  setSettings(p) {
    const n = Object.assign({}, this.store.get(SET, 'main') || {}, p);
    for (const k of Object.keys(n)) if (!(k in DEFAULTS)) delete n[k];
    this._rw(); this.store.commit([[SET, 'main', n]], { undoable: false }); this.settings = Object.assign({}, DEFAULTS, n); return this.settings;
  }
  // ---------------- 素材读取
  view(it) {
    if (!it) return null;
    const v = Object.assign({}, it);
    v.tags = (it.tags || []).slice(); v.folders = (it.folders || []).slice(); v.palette = (it.palette || []).map(p => ({ hex: p.hex, ratio: p.ratio }));
    v.path = this.filePath(it); v.thumbPath = this.thumbPath(it);
    // K.37: 还没有缩略图(Eagle 对小图不生成 _thumbnail、后台分析还没轮到/失败)但浏览器能直接解码的格式 → 直接用原图当缩略图,
    // 和 Eagle 自己的做法一致;后台分析完成后 thumb 会换成 Pepo 生成的小图
    if (!v.thumbPath && v.path && !it.missing && (it.state === 'ok' || it.state === 'damaged' || !it.state) && it.size !== 0 && WEB_THUMB_EXT.test(String(it.ext || '')) && !(it.size > 80 * 1024 * 1024)) {
      v.thumbPath = v.path; v.thumb = v.path; v.thumbFromOrig = true;
      if (!v.tw || !v.th) { v.tw = it.width || 0; v.th = it.height || 0; }
    }
    v.inTrash = !!it.deleted;
    return v;
  }
  get(id) { return this.view(this.store.get(ITEMS, id)); }
  getMany(ids) { return ids.map(i => this.get(i)).filter(Boolean); }
  has(id) { return this.store.has(ITEMS, id); }
  all() { return [...this.store.values(ITEMS)]; }
  counts() {
    return { all: this.cnt.live, uncategorized: this.cnt.uncategorized, untagged: this.cnt.untagged, trash: this.trashIds.size, folders: this.store.size(FOLDERS), smartFolders: this.store.size(SMART), tags: this.tagIdx.size, recent: [...this.store.values(ITEMS)].filter(i => i.lastUsed && !i.deleted).length };
  }
  findByHash(hash) { return [...(this.hashIdx.get(hash) || [])]; }
  // ---------------- 单字段更新
  _ids(ids) { if (ids == null) return []; return Array.isArray(ids) ? ids : [ids]; }
  setStar(ids, n) {
    n = Math.round(Number(n)); if (!(n >= 0 && n <= 5)) throw U.err('EARG', '星级必须是 0-5');
    const tx = this._tx(); let c = 0; for (const id of this._ids(ids)) { const it = tx.item(id); if (it && (it.star || 0) !== n) { tx.patch(id, { star: n }); c++; } }
    tx.commit(n ? '评 ' + n + ' 星' : '清除星级'); this._emit('star', this._ids(ids)); return c;
  }
  setLabel(ids, label) {
    if (label != null && label !== '' && !LABELS.includes(label) && !C.parseHex(label)) throw U.err('EARG', '颜色标记必须是 ' + LABELS.join('/') + ' 或 #hex');
    const l = label ? (C.parseHex(label) ? C.normHex(label) : label) : null;
    const tx = this._tx(); for (const id of this._ids(ids)) if (tx.item(id)) tx.patch(id, { label: l });
    tx.commit(l ? '颜色标记' : '清除颜色标记'); this._emit('label', this._ids(ids)); return true;
  }
  setInfo(ids, p) {      // 备注 note / 来源 url / 注释 annotation(批量)
    const allowed = ['note', 'url', 'annotation']; const q = {};
    for (const k of allowed) if (k in p) { const v = p[k] == null ? '' : U.nfc(String(p[k])); if (v.length > 100000) throw U.err('EARG', k + ' 太长'); q[k] = v; }
    if (q.url && !/^[a-z][a-z0-9+.-]*:/i.test(q.url) && p.urlStrict) throw U.err('EARG', '来源网址格式不对');
    const tx = this._tx(); for (const id of this._ids(ids)) if (tx.item(id)) tx.patch(id, q);
    tx.commit('修改' + Object.keys(q).map(k => ({ note: '备注', url: '来源', annotation: '注释' })[k]).join('/')); this._emit('info', this._ids(ids)); return true;
  }
  touch(ids) {           // 记录"最近使用"
    const now = Math.max(this._now(), (this._lastTouch || 0) + 1); this._lastTouch = now; const ch = [];      // 严格递增:同一毫秒内连续 touch 也有先后
    for (const id of this._ids(ids)) { const it = this.store.get(ITEMS, id); if (it && !it.deleted) ch.push([ITEMS, id, Object.assign({}, it, { lastUsed: now, uses: (it.uses || 0) + 1 })]); }
    if (ch.length) { this._rw(); this.store.commit(ch, { undoable: false, quiet: true }); }
    return ch.length;
  }
  clearRecent() { const ch = []; for (const it of this.store.values(ITEMS)) if (it.lastUsed) ch.push([ITEMS, it.id, Object.assign({}, it, { lastUsed: 0 })]); if (ch.length) { this._rw(); this.store.commit(ch, { label: '清除最近使用' }); } return ch.length; }
  // ---------------- 名称 / 扩展名(磁盘同步)
  _diskName(name, ext) { return U.sanitizeFileName(name, 'untitled') + (ext ? '.' + ext : ''); }
  renameLibrary(name) {
    name = U.nfc(name).trim(); if (!name) throw U.err('EARG', '库名称不能为空');
    this._rw(); this.info = Object.assign({}, this.info, { name }); U.writeFileAtomic(path.join(this.dir, 'pepolib.json'), JSON.stringify(this.info, null, 2)); this.emit('change', { type: 'library' }); return name;
  }
  // opts.syncDisk: 引用模式时是否同时改原文件名(默认否)
  renameItem(id, newName, opts) {
    opts = opts || {}; const it = this.store.get(ITEMS, id); if (!it) throw U.err('ENOENT', '素材不存在');
    newName = U.nfc(String(newName == null ? '' : newName)).replace(/[\u0000-\u001f]/g, '').trim();
    if (!newName) throw U.err('EARG', '名称不能为空'); if (newName.length > 200) throw U.err('EARG', '名称太长(>200)');
    if (newName === it.name) return this.get(id);
    const tx = this._tx(); const patch = { name: newName }; let fx = null;
    if (it.storage === 'copy') {
      const nf = this._diskName(newName, it.ext), dir = this.itemDir(id);
      if (nf !== it.file) {
        const from = path.join(dir, it.file), to = path.join(dir, nf);
        const caseOnly = nf.toLowerCase() === it.file.toLowerCase();
        if (fs.existsSync(to) && !caseOnly) throw U.err('EEXIST', '目标文件已存在');
        if (fs.existsSync(from)) fs.renameSync(from, to);
        patch.file = nf; fx = { undo: () => { if (fs.existsSync(to)) fs.renameSync(to, from); }, redo: () => { if (fs.existsSync(from)) fs.renameSync(from, to); } };
      }
    } else if (it.storage === 'link' && opts.syncDisk) {
      const dir = path.dirname(it.src), nf = this._diskName(newName, path.extname(it.src).slice(1) || it.ext), to = path.join(dir, nf), from = it.src;
      if (fs.existsSync(to) && to.toLowerCase() !== from.toLowerCase()) throw U.err('EEXIST', '原目录已有同名文件:' + nf);
      fs.renameSync(from, to); patch.src = to;
      fx = { undo: () => { if (fs.existsSync(to)) fs.renameSync(to, from); }, redo: () => { if (fs.existsSync(from)) fs.renameSync(from, to); } };
    }
    try { tx.patch(id, patch); tx.commit('重命名', fx); }
    catch (e) { if (fx) { try { fx.undo(); } catch (e2) { /* ignore */ } } throw e; }
    this._emit('rename', [id]); return this.get(id);
  }
  // 批量命名模板:{name} 原名 {n} 序号 {date} {tags} {ext} {w} {h};也兼容 Eagle 语法:* 原名 %N 序号 %D 日期 %T 标签
  previewRename(ids, o) {
    o = o || {}; const tpl = o.template || '{name}', start = o.start == null ? 1 : o.start; const items = this._ids(ids).map(i => this.store.get(ITEMS, i)).filter(Boolean);
    const pad = o.pad != null ? o.pad : String(items.length + start - 1).length;
    const out = [];
    items.forEach((it, i) => {
      let s = tpl;
      const d = new Date(it.addedAt), ds = d.getFullYear() + String(d.getMonth() + 1).padStart(2, '0') + String(d.getDate()).padStart(2, '0');
      s = s.replace(/%(N+)/g, (m, ns) => String(start + i).padStart(Math.max(ns.length, pad), '0')).replace(/%D/g, ds).replace(/%T/g, (it.tags || []).join('-')).replace(/\*/g, it.name);
      s = s.replace(/\{name\}/g, it.name).replace(/\{n(?::(\d+))?\}/g, (m, p) => String(start + i).padStart(p ? +p : pad, '0')).replace(/\{date\}/g, ds).replace(/\{tags\}/g, (it.tags || []).join('-')).replace(/\{ext\}/g, it.ext).replace(/\{w\}/g, it.width).replace(/\{h\}/g, it.height);
      if (o.find) { try { s = o.regex ? s.replace(new RegExp(o.find, o.flags || 'g'), o.replace || '') : s.split(o.find).join(o.replace || ''); } catch (e) { throw U.err('EARG', '正则无效:' + o.find); } }
      out.push({ id: it.id, from: it.name, to: U.nfc(s).trim() });
    });
    return out;
  }
  batchRename(ids, o) {
    const plan = this.previewRename(ids, o); const res = [];
    // 逐个改名,整体作为一个撤销步骤(改名涉及磁盘,所以合并 undo 记录)
    const done = [];
    for (const p of plan) {
      try { if (!p.to) throw U.err('EARG', '新名称为空'); if (p.to !== p.from) { this.renameItem(p.id, p.to, o); done.push(p); } res.push({ id: p.id, from: p.from, to: p.to, ok: true }); }
      catch (e) { res.push({ id: p.id, from: p.from, to: p.to, ok: false, error: e.message }); }
    }
    this._mergeUndo(done.length, '批量重命名 ' + done.length + ' 个'); return res;
  }
  _mergeUndo(n, label) {
    if (n < 2) return; const st = this.store.undoStack; const take = st.splice(st.length - n, n);
    st[st.length] = { label, ts: Date.now(), recs: [].concat(...take.map(e => e.recs)), fx: { undo: () => { for (const e of take.slice().reverse()) if (e.fx && e.fx.undo) e.fx.undo(); }, redo: () => { for (const e of take) if (e.fx && e.fx.redo) e.fx.redo(); }, dispose: () => { for (const e of take) if (e.fx && e.fx.dispose) e.fx.dispose(); } }, seq: take[take.length - 1].seq };
    // recs 以"从新到旧"的顺序还原:undo 时按数组顺序写入,先出现的是最旧的 before,所以倒序
    st[st.length - 1].recs = [].concat(...take.slice().reverse().map(e => e.recs)); st[st.length - 1].merged = true;
    this.store.undoRecs = st.reduce((a, e) => a + e.recs.length, 0);
  }
  // 修改扩展名(检查真实格式,除非 force)
  setExt(id, ext, opts) {
    opts = opts || {}; const it = this.store.get(ITEMS, id); if (!it) throw U.err('ENOENT', '素材不存在');
    ext = String(ext || '').replace(/^\./, '').toLowerCase(); if (!/^[a-z0-9]{1,10}$/.test(ext)) throw U.err('EARG', '扩展名无效');
    if (ext === it.ext) return this.get(id);
    if (!opts.force) {
      const real = sniffFormat(this.filePath(it));
      if (real && !(real === ext || (real === 'jpg' && ['jpeg', 'jpe', 'jfif'].includes(ext)) || (real === 'tif' && ext === 'tiff'))) throw U.err('EFORMAT', '文件真实格式是 ' + real + ',不能改成 .' + ext + '(可用 force 强制)');
    }
    const tx = this._tx(); const patch = { ext }; let fx = null;
    if (it.storage === 'copy') {
      const nf = this._diskName(it.name, ext), dir = this.itemDir(id), from = path.join(dir, it.file), to = path.join(dir, nf);
      if (from !== to) { if (fs.existsSync(to) && to.toLowerCase() !== from.toLowerCase()) throw U.err('EEXIST', '目标文件已存在'); fs.renameSync(from, to); fx = { undo: () => fs.renameSync(to, from), redo: () => fs.renameSync(from, to) }; patch.file = nf; }
    }
    try { tx.patch(id, patch); tx.commit('修改扩展名', fx); } catch (e) { if (fx) { try { fx.undo(); } catch (e2) { /* ignore */ } } throw e; }
    this._emit('ext', [id]); return this.get(id);
  }
  undo() { const r = this.store.undo(); if (r) this._emit('undo', []); return r; }
  redo() { const r = this.store.redo(); if (r) this._emit('redo', []); return r; }
  undoList() { return this.store.undoList(); }
  redoList() { return this.store.redoList(); }
}

function sniffFormat(file) {
  let fd; try { fd = fs.openSync(file, 'r'); const b = Buffer.alloc(16); const n = fs.readSync(fd, b, 0, 16, 0); fs.closeSync(fd); fd = null;
    if (n < 4) return null;
    if (b[0] === 0xFF && b[1] === 0xD8) return 'jpg'; if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4E) return 'png';
    if (b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP') return 'webp';
    if (b.toString('latin1', 0, 3) === 'GIF') return 'gif'; if (b[0] === 0x42 && b[1] === 0x4D) return 'bmp';
    if ((b[0] === 0x49 && b[1] === 0x49 && b[2] === 0x2A) || (b[0] === 0x4D && b[1] === 0x4D && b[3] === 0x2A)) return 'tif';
    if (b.toString('latin1', 0, 4) === '8BPS') return 'psd'; if (b.toString('latin1', 4, 8) === 'ftyp' && /avif|avis/.test(b.toString('latin1', 8, 12))) return 'avif';
    return null;
  } catch (e) { if (fd != null) try { fs.closeSync(fd); } catch (_) {} return null; }
}
module.exports = { Library, Tx, FORMAT, VERSION, DEFAULTS, LABELS, tkey, normTagName, sniffFormat, ITEMS, FOLDERS, SMART, TAGGROUPS, TAGS, FILTERS, SET };
