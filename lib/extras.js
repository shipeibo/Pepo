'use strict';
// 扩展功能:区域标注(O30)、动作(O32)、文件夹密码(O17)、快速切换(O15,模糊+拼音)、素材包(E01)、外部文件夹同步(L14)、自动元数据备份(L08)
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const U = require('./util');
const L = require('./library');
const { Library, ITEMS, FOLDERS, SMART, TAGS, SET } = L;
const P = Library.prototype;
const arr = v => (v == null ? [] : Array.isArray(v) ? v : [v]);

// =============== 区域标注(Annotation) ===============
// item.annotations = [{id, x, y, w, h, text, createdAt}],坐标是 0~1 的比例(相对原图左上角),不改原图;item.annotation(纯文本)自动 = 各标注文字用换行连接,搜索/筛选沿用。
const clamp01 = v => Math.max(0, Math.min(1, Number(v) || 0));
const annoText = list => list.map(a => a.text).filter(Boolean).join('\n');
P.listAnnotations = function (id) { const it = this.store.get(ITEMS, id); if (!it) throw U.err('ENOENT', '素材不存在'); return (it.annotations || []).map(a => Object.assign({}, a)); };
P._setAnnotations = function (id, list, label) {
  this._rw(); const tx = this._tx(); if (!tx.item(id)) throw U.err('ENOENT', '素材不存在');
  tx.patch(id, { annotations: list, annotation: annoText(list) }); tx.commit(label); this._emit('info', [id]); return list.map(a => Object.assign({}, a));
};
P.addAnnotation = function (id, a) {
  const it = this.store.get(ITEMS, id); if (!it) throw U.err('ENOENT', '素材不存在'); a = a || {}; const text = String(a.text == null ? '' : a.text).slice(0, 2000);
  const n = { id: U.genId(), x: clamp01(a.x), y: clamp01(a.y), w: clamp01(a.w == null ? 0.1 : a.w), h: clamp01(a.h == null ? 0.1 : a.h), text, createdAt: this._now() };
  n.w = Math.min(n.w, 1 - n.x); n.h = Math.min(n.h, 1 - n.y);
  return this._setAnnotations(id, (it.annotations || []).concat(n), '添加标注').slice(-1)[0];
};
P.updateAnnotation = function (id, aid, p) {
  const it = this.store.get(ITEMS, id); if (!it) throw U.err('ENOENT', '素材不存在'); const cur = it.annotations || []; if (!cur.some(a => a.id === aid)) throw U.err('ENOENT', '标注不存在');
  const list = cur.map(a => { if (a.id !== aid) return a; const n = Object.assign({}, a); for (const k of ['x', 'y', 'w', 'h']) if (p[k] != null) n[k] = clamp01(p[k]); if (p.text != null) n.text = String(p.text).slice(0, 2000); return n; });
  return this._setAnnotations(id, list, '修改标注').find(a => a.id === aid);
};
P.removeAnnotation = function (id, aid) { const it = this.store.get(ITEMS, id); if (!it) throw U.err('ENOENT', '素材不存在'); return this._setAnnotations(id, (it.annotations || []).filter(a => a.id !== aid), '删除标注'); };

// =============== 动作(Action):把"加标签/加文件夹/评分/…"打包成一键操作 ===============
// 动作 = {id, name, shortcut, steps:[{type, ...}]};type: addTags{tags} removeTags{tags} clearTags addToFolders{folders} removeFromFolders{folders} setFolders{folders} clearFolders star{value} label{value} trash
const STEP_TYPES = ['addTags', 'removeTags', 'clearTags', 'addToFolders', 'removeFromFolders', 'setFolders', 'clearFolders', 'star', 'label', 'trash'];
P.listActions = function () { return (this.store.get(SET, 'actions') || []).map(a => Object.assign({}, a, { steps: a.steps.map(s => Object.assign({}, s)) })); };
P._checkSteps = function (steps) {
  if (!Array.isArray(steps) || !steps.length) throw U.err('EARG', '动作至少要有一个步骤');
  return steps.map(s => { if (!s || !STEP_TYPES.includes(s.type)) throw U.err('EARG', '不支持的动作步骤:' + (s && s.type)); const o = { type: s.type };
    if (/Tags$/.test(s.type) && s.type !== 'clearTags') o.tags = arr(s.tags).map(String); if (/Folders$/.test(s.type) && s.type !== 'clearFolders') { o.folders = arr(s.folders); for (const f of o.folders) if (!this.store.has(FOLDERS, f)) throw U.err('ENOENT', '动作里的文件夹不存在'); }
    if (s.type === 'star') { o.value = Math.max(0, Math.min(5, Number(s.value) || 0)); } if (s.type === 'label') o.value = s.value || null; return o; });
};
P.saveAction = function (a) {
  this._rw(); a = a || {}; const name = String(a.name || '').trim().slice(0, 60); if (!name) throw U.err('EARG', '动作名称不能为空'); const steps = this._checkSteps(a.steps);
  const list = this.listActions(); const id = a.id && list.some(x => x.id === a.id) ? a.id : U.genId(); const rec = { id, name, shortcut: a.shortcut || null, steps };
  const next = list.some(x => x.id === id) ? list.map(x => x.id === id ? rec : x) : list.concat(rec);
  if (rec.shortcut && next.some(x => x.id !== id && x.shortcut === rec.shortcut)) throw U.err('ECONFLICT', '快捷键已被其它动作使用');
  this.store.commit([[SET, 'actions', next]], { label: '保存动作' }); return rec;
};
P.deleteAction = function (id) { this._rw(); const list = this.listActions(); if (!list.some(x => x.id === id)) return false; this.store.commit([[SET, 'actions', list.filter(x => x.id !== id)]], { label: '删除动作' }); return true; };
P.runAction = function (idOrAction, ids) {
  this._rw(); const act = typeof idOrAction === 'string' ? this.listActions().find(x => x.id === idOrAction) : { steps: this._checkSteps(idOrAction && idOrAction.steps) }; if (!act) throw U.err('ENOENT', '动作不存在');
  ids = arr(ids).filter(i => this.store.has(ITEMS, i)); if (!ids.length) return { ok: true, ids: [], steps: 0 };
  const before = this.undoList().length; let n = 0;
  for (const s of act.steps) {
    switch (s.type) {
      case 'addTags': this.addTags(ids, s.tags); break; case 'removeTags': this.removeTags(ids, s.tags); break; case 'clearTags': this.clearTags(ids); break;
      case 'addToFolders': this.addToFolders(ids, s.folders); break; case 'removeFromFolders': this.removeFromFolders(ids, s.folders); break; case 'setFolders': this.setFolders(ids, s.folders); break; case 'clearFolders': this.setFolders(ids, []); break;
      case 'star': this.setStar(ids, s.value); break; case 'label': this.setLabel(ids, s.value); break; case 'trash': this.trash(ids); break;
    } n++;
  }
  const made = this.undoList().length - before; if (made > 1) this._mergeUndo(made, '动作:' + (act.name || '临时动作'));       // 整个动作一次撤销
  return { ok: true, ids, steps: n };
};

// =============== 文件夹密码(访问控制,不是磁盘加密!) ===============
// 被锁文件夹(及其子孙)里的素材:不出现在 search/facets/findDuplicates/exportItems 里;文件仍是普通文件,知道路径的人/程序读得到——界面必须如实告知。
const scryptHash = (pwd, salt) => crypto.scryptSync(String(pwd), salt, 32, { N: 16384, r: 8, p: 1 });
P._locks = function () { return this.store.get(SET, 'locks') || {}; };
P._unlockedSet = function () { return this._unlocked || (this._unlocked = new Set()); };
P._lockState = function (fid) { const l = this._locks()[fid]; return l ? { hasPassword: true, unlocked: this._unlockedSet().has(fid), tip: l.tip || '' } : null; };
P._lockedFolderSet = function () {       // 当前"实际锁着"的文件夹集合(含子孙);没有任何锁返回 null
  const locks = this._locks(); const ids = Object.keys(locks).filter(f => this.store.has(FOLDERS, f) && !this._unlockedSet().has(f)); if (!ids.length) return null;
  const s = new Set(); for (const f of ids) for (const d of this.folderDescendants(f)) s.add(d); return s;
};
P._itemLocked = function (it, set) { set = set || this._lockedFolderSet(); if (!set) return false; return (it.folders || []).some(f => set.has(f)) || (!!it.deleted && (it.deletedFrom || []).some(f => set.has(f))); };
P.setFolderPassword = function (id, pwd, tip) {
  this._rw(); if (!this.store.has(FOLDERS, id)) throw U.err('ENOENT', '文件夹不存在'); if (this._locks()[id]) throw U.err('EEXIST', '已有密码,请用 changeFolderPassword');
  pwd = String(pwd || ''); if (pwd.length < 1) throw U.err('EARG', '密码不能为空'); const salt = crypto.randomBytes(16);
  this.store.commit([[SET, 'locks', Object.assign({}, this._locks(), { [id]: { salt: salt.toString('hex'), hash: scryptHash(pwd, salt).toString('hex'), tip: String(tip || '').slice(0, 200) } })]], { label: '设置文件夹密码', undoable: false });
  this._unlockedSet().add(id); this._emit('folder', [id]); return true;     // 设置者当前会话视为已解锁
};
P._checkPwd = function (id, pwd) { const l = this._locks()[id]; if (!l) return false; const h = scryptHash(pwd, Buffer.from(l.salt, 'hex')); const want = Buffer.from(l.hash, 'hex'); return h.length === want.length && crypto.timingSafeEqual(h, want); };
P.unlockFolder = function (id, pwd) { if (!this._locks()[id]) return true; if (!this._checkPwd(id, pwd)) return false; this._unlockedSet().add(id); this._emit('folder', [id]); return true; };
P.lockFolder = function (id) { if (id) this._unlockedSet().delete(id); else this._unlockedSet().clear(); this._emit('folder', id ? [id] : []); return true; };   // 立即锁定;不传 id = 全部锁上
P.changeFolderPassword = function (id, oldPwd, newPwd, tip) { this._rw(); if (!this._checkPwd(id, oldPwd)) throw U.err('EPASSWORD', '原密码不正确'); const locks = Object.assign({}, this._locks()); delete locks[id]; this.store.commit([[SET, 'locks', locks]], { label: '改密码', undoable: false }); return this.setFolderPassword(id, newPwd, tip); };
P.removeFolderPassword = function (id, pwd) { this._rw(); if (!this._locks()[id]) return true; if (!this._checkPwd(id, pwd)) throw U.err('EPASSWORD', '密码不正确'); const locks = Object.assign({}, this._locks()); delete locks[id]; this.store.commit([[SET, 'locks', locks]], { label: '移除文件夹密码', undoable: false }); this._unlockedSet().delete(id); this._emit('folder', [id]); return true; };
P.folderLockInfo = function (id) { return this._lockState(id) || { hasPassword: false, unlocked: true, tip: '' }; };
P.listLockedFolders = function () { return Object.keys(this._locks()).filter(f => this.store.has(FOLDERS, f)).map(f => Object.assign({ id: f }, this._lockState(f))); };

// =============== 快速切换(Ctrl+J):文件夹 / 智能文件夹 / 标签,模糊 + 拼音 ===============
let pinyinMod; const pyCache = new Map();
function pinyinOf(s) {
  if (pyCache.has(s)) return pyCache.get(s); let r = { full: '', init: '' };
  if (pinyinMod === undefined) { try { pinyinMod = U.dep('pinyin-pro'); } catch (e) { pinyinMod = null; } }
  if (pinyinMod && /[\u3400-\u9fff]/.test(s)) { try { r = { full: pinyinMod.pinyin(s, { toneType: 'none', type: 'array', v: true }).join('').toLowerCase().replace(/\s+/g, ''), init: pinyinMod.pinyin(s, { pattern: 'first', toneType: 'none', type: 'array' }).join('').toLowerCase() }; } catch (e) { /* 忽略 */ } }
  if (pyCache.size > 20000) pyCache.clear(); pyCache.set(s, r); return r;
}
function subseq(q, t) { let i = 0, gaps = 0, last = -1; for (let j = 0; j < t.length && i < q.length; j++) if (t[j] === q[i]) { if (last >= 0) gaps += j - last - 1; last = j; i++; } return i === q.length ? gaps : -1; }
function scoreName(q, name, extra) {
  const n = U.nfc(name).toLowerCase(); let best = 0; const at = n.indexOf(q);
  if (at === 0) best = 100; else if (at > 0) best = 85 - Math.min(at, 20);
  const g = subseq(q, n); if (g >= 0) best = Math.max(best, 55 - Math.min(g, 30));
  const py = pinyinOf(name); if (py.full || py.init) {
    const q2 = q.replace(/\s+/g, ''); if (py.init.startsWith(q2)) best = Math.max(best, 80); else if (py.init.includes(q2)) best = Math.max(best, 62);
    if (py.full.startsWith(q2)) best = Math.max(best, 78); else if (py.full.includes(q2)) best = Math.max(best, 60);
    const g2 = subseq(q2, py.full); if (g2 >= 0 && q2.length >= 2) best = Math.max(best, 45 - Math.min(g2, 25));
  }
  return best;
}
P.quickSwitch = function (query, o) {
  o = Object.assign({ limit: 20, types: ['folder', 'smart', 'tag'] }, o || {}); const q = U.nfc(String(query || '')).trim().toLowerCase(); const out = [];
  const locked = this._lockedFolderSet();
  if (o.types.includes('folder')) for (const f of this.store.values(FOLDERS)) { if (locked && locked.has(f.id)) continue; const sc = q ? scoreName(q, f.name) : 1; if (sc > 0) out.push({ type: 'folder', id: f.id, name: f.name, path: this.folderPath(f.id), score: sc }); }
  if (o.types.includes('smart')) for (const s of this.store.values(SMART)) { const sc = q ? scoreName(q, s.name) : 1; if (sc > 0) out.push({ type: 'smart', id: s.id, name: s.name, path: [s.name], score: sc }); }
  if (o.types.includes('tag')) for (const [, t] of this.tagIdx) { const sc = q ? scoreName(q, t.name) : 1; if (sc > 0) out.push({ type: 'tag', name: t.name, path: [t.name], score: sc, count: t.ids.size }); }
  out.sort((a, b) => b.score - a.score || (a.path.length - b.path.length) || (b.count || 0) - (a.count || 0) || (a.name < b.name ? -1 : 1)); return out.slice(0, o.limit);
};

// =============== 素材包 .pepopack(E01)===============
// 实质是"迷你库"的 zip(带 manifest):含所选素材、文件夹层级(挂在包内)、标签、标签组(可选);也能读取 .eaglepack(Eagle 素材包,按 Eagle 库结构解析)。
P.exportPack = async function (zipPath, o) {
  o = Object.assign({ includeTagGroups: false }, o || {}); const M = require('./manager');
  let ids = o.ids; if (!ids && o.folder != null) ids = this.search({ folder: arr(o.folder), recursive: o.recursive !== false, allIds: true, limit: 0 }).allIds; if (!ids) throw U.err('EARG', '需要 ids 或 folder');
  const tmpParent = path.join(path.dirname(path.resolve(zipPath)), '.pack-' + process.pid + '-' + Date.now()); U.mkdirp(tmpParent);
  let tmp; try {
    tmp = Library.create(tmpParent, 'pack', {}); const rep = await M.copyItems(this, ids, tmp, { duplicate: 'import', folders: 'mirror', keepId: true, tagGroups: o.includeTagGroups, includeTrash: false, onlyFolders: o.folder != null ? new Set([].concat(...arr(o.folder).map(f => this.folderDescendants(f)))) : null });     // 只带上所选文件夹子树,不泄露素材所属的其它文件夹名
    if (o.folder != null && !o.keepRootFolder) { /* 文件夹层级保持(镜像时已含根文件夹名) */ }
    const r = await tmp.backupToZip(zipPath, { onProgress: o.onProgress, signal: o.signal }); return Object.assign({ copied: rep.copied.length, failed: rep.failed }, r);
  } finally { try { if (tmp) tmp.close(); } catch (_) {} U.rmrf(tmpParent); }
};
P.importPack = async function (zipPath, o) {
  o = Object.assign({ duplicate: 'skip' }, o || {}); this._rw(); const M = require('./manager');
  const tmpParent = path.join(this.dir, '.pack-import-' + process.pid + '-' + Date.now()); U.mkdirp(tmpParent);
  try {
    // 先判断是 Pepo 包还是 Eagle 包
    const probe = path.join(tmpParent, 'x'); const cnt = await Library.extractZip(zipPath, probe);
    const eagle = require('./eagle');
    if (eagle.isEagleLibrary(probe)) { const rep = await this.importEagle(probe, { folder: o.folder, duplicate: o.duplicate === 'skip' ? 'skip' : 'import', mode: 'copy', signal: o.signal, onProgress: o.onProgress }); rep.kind = 'eaglepack'; return rep; }
    // 否则当作 Pepo 包
    U.rmrf(probe); const r = await Library.restoreFromZip(zipPath, tmpParent, { newId: false }); const src = Library.open(r.dir, { readOnly: true, noAutoTrash: true });
    try { const rep = await M.copyItems(src, null, this, { duplicate: o.duplicate, folders: 'mirror', folder: o.folder || null, keepId: true, tagGroups: !!o.tagGroups }); rep.kind = 'pepopack'; return rep; } finally { src.close(); }
  } finally { U.rmrf(tmpParent); }
};

// =============== 外部文件夹同步(L14)===============
// 对监视/指定来源目录扫一遍:新文件入库(查重跳过);目录内 link 素材检查缺失/变更;变更可 reanalyze。
// 实时 fs.watch/轮询由 folder_sync_host 触发;此处是按需/全量同步入口。
P.syncSources = async function (dirs, o) {
  o = Object.assign({ mode: 'link', mirrorFolders: false, reanalyze: true, scopeDirs: true }, o || {});
  dirs = arr(dirs).map(d => path.resolve(String(d))).filter(Boolean);
  const rep = { added: [], updated: [], missing: [], restored: [], failed: [], dirs: dirs.length };
  if (!dirs.length) return rep;
  const r = await this.importFiles(dirs, Object.assign({ duplicate: 'skip' }, o));
  rep.added = r.added || []; rep.failed = r.failed || [];
  const under = (p) => {
    if (!p) return false;
    let n; try { n = path.resolve(p); } catch (e) { return false; }
    return dirs.some(d => n === d || n.startsWith(d + path.sep));
  };
  let ids;
  if (o.scopeDirs !== false) {
    ids = [];
    for (const it of this.store.values(ITEMS)) {
      if (it.deleted || it.storage !== 'link') continue;
      if (under(it.src) || under(it.origin)) ids.push(it.id);
    }
  } else {
    ids = this.search({ storage: 'link', allIds: true, limit: 0 }).allIds;
  }
  if (!ids.length) return rep;
  // checkLinks: 标 missing / 清 missing,并返回 changed
  const beforeMissing = new Set(ids.map(i => this.store.get(ITEMS, i)).filter(x => x && x.missing).map(x => x.id));
  const chk = this.checkLinks(ids);
  rep.missing = chk.missing || [];
  for (const id of ids) {
    const it = this.store.get(ITEMS, id);
    if (it && !it.missing && beforeMissing.has(id)) rep.restored.push(id);
  }
  const changed = (chk.changed || []).filter(id => !(rep.missing || []).includes(id));
  if (o.reanalyze !== false && changed.length) {
    try {
      await this.reanalyze(changed);
      rep.updated = changed;
    } catch (e) {
      rep.failed = (rep.failed || []).concat([{ error: e.message || String(e) }]);
    }
  } else {
    rep.updated = changed;
  }
  return rep;
};

// =============== 自动元数据备份(库打开时检查:距上一份超过 autoBackupHours 就做一份)===============
P.autoMetaBackup = function () {
  if (this.readOnly) return null; const hrs = this.settings.autoBackupHours; if (!hrs || hrs <= 0) return null;
  const last = this.listMetaBackups()[0]; if (last && this._now() - last.mtime < hrs * 3600 * 1000) return null;
  try { return this.metaBackup({ keep: this.settings.autoBackupKeep || 10 }); } catch (e) { return null; }
};
module.exports = {};
