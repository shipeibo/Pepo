'use strict';
// 整理体系:文件夹树、标签与标签组、智能文件夹、保存的筛选器、回收站(以 mixin 方式装到 Library 上)
const fs = require('fs');
const path = require('path');
const U = require('./util');
const Q = require('./query');
const L = require('./library');
const { Library, tkey, normTagName, ITEMS, FOLDERS, SMART, TAGGROUPS, TAGS, FILTERS, SET } = L;

const P = Library.prototype;
const arr = v => (v == null ? [] : Array.isArray(v) ? v : [v]);

// =============== 文件夹 ===============
P.getFolder = function (id) { const f = this.store.get(FOLDERS, id); return f ? Object.assign({}, f, { autoTags: (f.autoTags || []).slice() }) : null; };
P._siblings = function (parent) {
  const ids = this.childIdx.get(parent || '') || new Set();
  return [...ids].map(i => this.store.get(FOLDERS, i)).filter(Boolean).sort((a, b) => a.order - b.order || (a.id < b.id ? -1 : 1));
};
P.listFolders = function () { return [...this.store.values(FOLDERS)].map(f => Object.assign({}, f)); };
P.folderDescendants = function (id, includeSelf) {
  const out = []; if (includeSelf !== false) out.push(id);
  const st = [id];
  while (st.length) { const c = this.childIdx.get(st.pop()); if (c) for (const x of c) { out.push(x); st.push(x); } }
  return out;
};
P.folderPath = function (id) {
  const names = []; let f = this.store.get(FOLDERS, id), guard = 0;
  while (f && guard++ < 200) { names.unshift(f.name); f = f.parent ? this.store.get(FOLDERS, f.parent) : null; }
  return names;
};
P._depth = function (id) { let d = 0, f = this.store.get(FOLDERS, id); while (f && d < 500) { d++; f = f.parent ? this.store.get(FOLDERS, f.parent) : null; } return d; };
P._height = function (id) { let h = 1; const c = this.childIdx.get(id); if (c) for (const x of c) h = Math.max(h, 1 + this._height(x)); return h; };
const cleanFolderName = s => U.nfc(String(s == null ? '' : s)).replace(/[\u0000-\u001f]/g, '').replace(/\s+/g, ' ').trim().slice(0, 100);
P._uniqueSibling = function (parent, name, exceptId) {
  const names = new Set(this._siblings(parent).filter(f => f.id !== exceptId).map(f => f.name.toLowerCase()));
  if (!names.has(name.toLowerCase())) return name;
  let i = 2; while (names.has((name + ' ' + i).toLowerCase())) i++; return name + ' ' + i;
};
P.createFolder = function (name, parent, o) {
  o = o || {}; name = cleanFolderName(name); if (!name) throw U.err('EARG', '文件夹名称不能为空');
  parent = parent || null;
  if (parent && !this.store.has(FOLDERS, parent)) throw U.err('ENOENT', '父文件夹不存在');
  if (parent && this._depth(parent) + 1 > this.settings.maxFolderDepth) throw U.err('EDEPTH', '文件夹层级过深');
  const tx = this._tx(); const id = o.id || U.genId();
  const sib = this._siblings(parent); let index = o.index == null ? sib.length : Math.max(0, Math.min(sib.length, o.index));
  const now = this._now();
  const f = { id, name: o.exact ? name : this._uniqueSibling(parent, name), parent, order: index, icon: o.icon || null, color: o.color || null, desc: o.desc || '', autoTags: arr(o.autoTags).map(normTagName).filter(Boolean), createdAt: now, modifiedAt: now };
  sib.splice(index, 0, f); sib.forEach((s, i) => { if (s.id === id) tx.put(FOLDERS, id, Object.assign(f, { order: i })); else if (s.order !== i) tx.put(FOLDERS, s.id, Object.assign({}, s, { order: i })); });
  tx.commit('新建文件夹'); this._emit('folder', [id]); return this.getFolder(id);
};
P.createFolders = function (text, parent) {      // 批量创建(一行一个,或逗号/分号分隔),只建一层
  const names = (Array.isArray(text) ? text : String(text).split(/[\r\n,;，；]+/)).map(cleanFolderName).filter(Boolean);
  const tx = this._tx(); const sib = this._siblings(parent || null); const out = [];
  if (parent && !this.store.has(FOLDERS, parent)) throw U.err('ENOENT', '父文件夹不存在');
  const taken = new Set(sib.map(f => f.name.toLowerCase())); let order = sib.length; const now = this._now();
  for (const n0 of names) {
    let n = n0, i = 2; while (taken.has(n.toLowerCase())) n = n0 + ' ' + i++; taken.add(n.toLowerCase());
    const id = U.genId(); tx.put(FOLDERS, id, { id, name: n, parent: parent || null, order: order++, icon: null, color: null, desc: '', autoTags: [], createdAt: now, modifiedAt: now }); out.push(id);
  }
  tx.commit('批量新建 ' + out.length + ' 个文件夹'); this._emit('folder', out); return out.map(i => this.getFolder(i));
};
P.ensureFolderPath = function (names, parent) {   // 逐级找或建(导入文件夹时用)
  let cur = parent || null;
  for (const n0 of names) {
    const n = cleanFolderName(n0); if (!n) continue;
    const hit = this._siblings(cur).find(f => f.name.toLowerCase() === n.toLowerCase());
    cur = hit ? hit.id : this.createFolder(n, cur, { exact: true }).id;
  }
  return cur;
};
P.renameFolder = function (id, name) {
  const f = this.store.get(FOLDERS, id); if (!f) throw U.err('ENOENT', '文件夹不存在'); name = cleanFolderName(name); if (!name) throw U.err('EARG', '文件夹名称不能为空');
  const tx = this._tx(); tx.put(FOLDERS, id, Object.assign({}, f, { name: this._uniqueSibling(f.parent, name, id), modifiedAt: this._now() })); tx.commit('重命名文件夹'); this._emit('folder', [id]); return this.getFolder(id);
};
P.updateFolder = function (id, p) {     // icon / color / desc / autoTags / cover
  const f = this.store.get(FOLDERS, id); if (!f) throw U.err('ENOENT', '文件夹不存在');
  const n = Object.assign({}, f, { modifiedAt: this._now() });
  if ('icon' in p) n.icon = p.icon || null; if ('color' in p) n.color = p.color || null; if ('desc' in p) n.desc = String(p.desc || '').slice(0, 5000);
  if ('autoTags' in p) n.autoTags = arr(p.autoTags).map(normTagName).filter(Boolean);
  if ('cover' in p) n.cover = p.cover || null;
  const tx = this._tx(); tx.put(FOLDERS, id, n); tx.commit('修改文件夹'); this._emit('folder', [id]); return this.getFolder(id);
};
P.moveFolder = function (id, newParent, index) {
  const f = this.store.get(FOLDERS, id); if (!f) throw U.err('ENOENT', '文件夹不存在');
  newParent = newParent || null;
  if (newParent) {
    if (!this.store.has(FOLDERS, newParent)) throw U.err('ENOENT', '目标文件夹不存在');
    if (this.folderDescendants(id).includes(newParent)) throw U.err('ECYCLE', '不能把文件夹移动到它自己或它的子文件夹里');
    if (this._depth(newParent) + this._height(id) > this.settings.maxFolderDepth) throw U.err('EDEPTH', '文件夹层级过深');
  }
  const tx = this._tx(); const oldSib = this._siblings(f.parent).filter(s => s.id !== id);
  const sameParent = (f.parent || null) === newParent;
  const newSib = sameParent ? oldSib : this._siblings(newParent);
  const idx = index == null ? newSib.length : Math.max(0, Math.min(newSib.length, index));
  const moved = Object.assign({}, f, { parent: newParent, modifiedAt: this._now(), name: sameParent ? f.name : this._uniqueSibling(newParent, f.name, id) });
  newSib.splice(idx, 0, moved);
  newSib.forEach((s, i) => { tx.put(FOLDERS, s.id, s.id === id ? Object.assign(moved, { order: i }) : (s.order === i ? s : Object.assign({}, s, { order: i }))); });
  if (!sameParent) oldSib.forEach((s, i) => { if (s.order !== i) tx.put(FOLDERS, s.id, Object.assign({}, s, { order: i })); });
  tx.commit('移动文件夹'); this._emit('folder', [id]); return this.getFolder(id);
};
P.reorderFolders = function (parent, orderedIds) {
  const sib = this._siblings(parent || null); const map = new Map(sib.map(s => [s.id, s]));
  for (const i of orderedIds) if (!map.has(i)) throw U.err('EARG', '不属于该层级:' + i);
  const rest = sib.filter(s => !orderedIds.includes(s.id)).map(s => s.id); const final = [...orderedIds, ...rest];
  const tx = this._tx(); final.forEach((i, k) => { const s = map.get(i); if (s.order !== k) tx.put(FOLDERS, i, Object.assign({}, s, { order: k })); });
  tx.commit('调整文件夹顺序'); this._emit('folder', final); return true;
};
P.sortFolders = function (parent, by, o) {   // by: name | created | modified;o.desc, o.recursive
  o = o || {}; const coll = new Intl.Collator(['zh-Hans-CN', 'en'], { numeric: true, sensitivity: 'base' });
  const tx = this._tx(); const dir = o.desc ? -1 : 1;
  const run = p => {
    const sib = this._siblings(p); const key = by === 'created' ? ((a, b) => a.createdAt - b.createdAt) : by === 'modified' ? ((a, b) => a.modifiedAt - b.modifiedAt) : ((a, b) => coll.compare(a.name, b.name));
    const sorted = sib.slice().sort((a, b) => dir * key(a, b)); sorted.forEach((s, i) => { if (s.order !== i) tx.put(FOLDERS, s.id, Object.assign({}, s, { order: i })); });
    if (o.recursive) for (const s of sib) run(s.id);
  };
  run(parent || null); tx.commit('文件夹排序'); this._emit('folder', []); return true;
};
P.deleteFolder = function (id, o) {      // o.items: 'keep'(默认,素材变为不在该文件夹)| 'trash'
  o = o || {}; const f = this.store.get(FOLDERS, id); if (!f) throw U.err('ENOENT', '文件夹不存在');
  const ids = this.folderDescendants(id); const set = new Set(ids); const tx = this._tx(); const now = this._now();
  const touched = new Set();
  for (const fid of ids) for (const iid of (this.folderIdx.get(fid) || [])) touched.add(iid);
  for (const iid of touched) {
    const it = tx.item(iid); const left = (it.folders || []).filter(x => !set.has(x));
    if (o.items === 'trash') tx.patch(iid, { folders: left, deleted: now, deletedFrom: (it.folders || []).slice() });
    else tx.patch(iid, { folders: left });
  }
  // 回收站里的素材也要清掉对这些文件夹的引用
  for (const iid of this.trashIds) { const it = tx.item(iid); if ((it.deletedFrom || []).some(x => set.has(x)) || (it.folders || []).some(x => set.has(x))) tx.patch(iid, { folders: (it.folders || []).filter(x => !set.has(x)), deletedFrom: (it.deletedFrom || []).filter(x => !set.has(x)) }); }
  for (const fid of ids) tx.del(FOLDERS, fid);
  // 清理智能文件夹/快速访问里的引用
  const quick = (this.store.get(SET, 'quick') || []).filter(q => !(q.type === 'folder' && set.has(q.id))); tx.put(SET, 'quick', quick);
  const sibs = this._siblings(f.parent).filter(s => s.id !== id); sibs.forEach((s, i) => { if (s.order !== i) tx.put(FOLDERS, s.id, Object.assign({}, s, { order: i })); });
  tx.commit('删除文件夹'); this._emit('folder', ids); return { folders: ids.length, items: touched.size };
};
P.folderInfo = function (id) {
  const f = this.getFolder(id); if (!f) return null; const ids = this.folderDescendants(id); const direct = this.folderIdx.get(id) || new Set(); const all = new Set(); let size = 0;
  for (const fid of ids) for (const iid of (this.folderIdx.get(fid) || [])) if (!all.has(iid)) { all.add(iid); size += this.store.get(ITEMS, iid).size || 0; }
  return Object.assign(f, { path: this.folderPath(id), direct: direct.size, total: all.size, size, subfolders: ids.length - 1 });
};
P.folderTree = function (o) {
  o = o || {}; const build = parent => this._siblings(parent).map(f => {
    const node = { id: f.id, name: f.name, parent: f.parent, icon: f.icon, eIcon: f.eIcon || null, color: f.color, desc: f.desc, autoTags: f.autoTags, order: f.order, locked: this._lockState ? this._lockState(f.id) : null, children: build(f.id) };
    if (o.counts !== false) { const direct = this.folderIdx.get(f.id); node.count = direct ? direct.size : 0; const u = new Set(direct || []); const stack = node.children.slice(); const stk = [...node.children]; while (stk.length) { const c = stk.pop(); for (const x of (this.folderIdx.get(c.id) || [])) u.add(x); stk.push(...c.children); } node.total = u.size; }
    return node;
  });
  return build(null);
};
// 添加到文件夹(自动标签 O16);o.removeFrom: 同时从这些文件夹移除
P.addToFolders = function (ids, folderIds, o) {
  o = o || {}; folderIds = arr(folderIds); for (const f of folderIds) if (!this.store.has(FOLDERS, f)) throw U.err('ENOENT', '文件夹不存在:' + f);
  const tx = this._tx(); const rm = new Set(arr(o.removeFrom)); let n = 0;
  const auto = []; for (const f of folderIds) for (const t of (this.store.get(FOLDERS, f).autoTags || [])) auto.push(t);
  for (const id of arr(ids)) {
    const it = tx.item(id); if (!it) continue;
    const set = new Set(it.folders || []); const before = set.size; for (const f of rm) set.delete(f); for (const f of folderIds) set.add(f);
    const tags = auto.length ? this._mergeTagList(it.tags, auto, tx) : it.tags;
    tx.patch(id, { folders: [...set], tags }); n++;
  }
  tx.commit('添加到文件夹'); this._emit('folderItems', arr(ids)); return n;
};
P.removeFromFolders = function (ids, folderIds) {
  const rm = new Set(arr(folderIds)); const tx = this._tx(); let n = 0;
  for (const id of arr(ids)) { const it = tx.item(id); if (it && (it.folders || []).some(f => rm.has(f))) { tx.patch(id, { folders: it.folders.filter(f => !rm.has(f)) }); n++; } }
  tx.commit('从文件夹移除'); this._emit('folderItems', arr(ids)); return n;
};
P.setFolders = function (ids, folderIds) {
  folderIds = arr(folderIds); for (const f of folderIds) if (!this.store.has(FOLDERS, f)) throw U.err('ENOENT', '文件夹不存在:' + f);
  const tx = this._tx(); for (const id of arr(ids)) if (tx.item(id)) tx.patch(id, { folders: folderIds.slice() });
  tx.commit('设置文件夹'); this._emit('folderItems', arr(ids)); return true;
};
P.moveToFolder = function (ids, from, to) { return this.addToFolders(ids, to ? [to] : [], { removeFrom: from }); };
P.setManualOrder = function (folderId, orderedIds) {     // 自定义排序:sort:'manual'
  const f = this.store.get(FOLDERS, folderId); if (!f) throw U.err('ENOENT', '文件夹不存在');
  const tx = this._tx(); tx.put(FOLDERS, folderId, Object.assign({}, f, { itemOrder: arr(orderedIds).slice() })); tx.commit('自定义排序'); return true;
};
P.batchRenameFolders = function (ids, o) {     // 模板支持 %N 序号 / * 原名 / %D 日期 / {name} {n}
  o = o || {}; const start = o.start == null ? 1 : o.start; const res = []; const tpl = o.template || '*';
  arr(ids).forEach((id, i) => {
    const f = this.store.get(FOLDERS, id); if (!f) { res.push({ id, ok: false, error: '不存在' }); return; }
    const d = new Date(); const ds = d.getFullYear() + String(d.getMonth() + 1).padStart(2, '0') + String(d.getDate()).padStart(2, '0');
    let s = tpl.replace(/%(N+)/g, (m, ns) => String(start + i).padStart(Math.max(ns.length, o.pad || 1), '0')).replace(/%D/g, ds).replace(/\*/g, f.name).replace(/\{name\}/g, f.name).replace(/\{n\}/g, String(start + i));
    if (o.find) s = o.regex ? s.replace(new RegExp(o.find, 'g'), o.replace || '') : s.split(o.find).join(o.replace || '');
    if (o.dryRun) { res.push({ id, from: f.name, to: s, ok: true }); return; }
    try { this.renameFolder(id, s); res.push({ id, from: f.name, to: s, ok: true }); } catch (e) { res.push({ id, ok: false, error: e.message }); }
  });
  if (!o.dryRun) this._mergeUndo(res.filter(r => r.ok).length, '批量重命名文件夹');
  return res;
};
P.quickAccess = function () { return (this.store.get(SET, 'quick') || []).slice(); };
P.setQuickAccess = function (list) { this._rw(); this.store.commit([[SET, 'quick', arr(list).map(q => ({ type: q.type === 'smart' ? 'smart' : 'folder', id: q.id }))]], { label: '快速访问' }); return this.quickAccess(); };

// =============== 标签 ===============
P._tagCanon = function (name, tx) {      // 取已有写法(大小写按第一次出现)
  const n = normTagName(name); if (!n) return null;
  const k = tkey(n); const meta = tx ? tx.get(TAGS, k) : this.store.get(TAGS, k);
  if (meta) return meta.name; const e = this.tagIdx.get(k); return e ? e.name : n;
};
P._mergeTagList = function (cur, add, tx) {
  const out = (cur || []).slice(); const seen = new Set(out.map(tkey));
  for (const t of add) { const c = this._tagCanon(t, tx); if (!c) continue; const k = tkey(c); if (!seen.has(k)) { seen.add(k); out.push(c); this._regTag(c, tx); } }
  return out;
};
P._regTag = function (name, tx) { const k = tkey(name); if (!tx.get(TAGS, k)) tx.put(TAGS, k, { name, createdAt: this._now(), star: false }); };
P.parseTagText = function (text) { return (Array.isArray(text) ? text : String(text).split(/[\r\n,;，；、\t]+/)).map(normTagName).filter(Boolean); };
P.addTags = function (ids, tags) {
  tags = this.parseTagText(tags); if (!tags.length) return 0; const tx = this._tx(); let n = 0;
  for (const id of arr(ids)) { const it = tx.item(id); if (!it) continue; const nt = this._mergeTagList(it.tags, tags, tx); if (nt.length !== (it.tags || []).length) { tx.patch(id, { tags: nt }); n++; } }
  for (const t of tags) this._regTag(this._tagCanon(t, tx), tx);
  tx.commit('添加标签'); this._emit('tags', arr(ids)); return n;
};
P.createTags = function (text) { const tags = this.parseTagText(text); const tx = this._tx(); for (const t of tags) this._regTag(this._tagCanon(t, tx), tx); tx.commit('新建标签'); this._emit('tags', []); return tags; };
P.removeTags = function (ids, tags) {
  const rm = new Set(this.parseTagText(tags).map(tkey)); const tx = this._tx(); let n = 0;
  for (const id of arr(ids)) { const it = tx.item(id); if (it && (it.tags || []).some(t => rm.has(tkey(t)))) { tx.patch(id, { tags: it.tags.filter(t => !rm.has(tkey(t))) }); n++; } }
  tx.commit('移除标签'); this._emit('tags', arr(ids)); return n;
};
P.setTags = function (ids, tags) {
  tags = this.parseTagText(tags); const tx = this._tx(); for (const id of arr(ids)) if (tx.item(id)) tx.patch(id, { tags: this._mergeTagList([], tags, tx) });
  tx.commit('设置标签'); this._emit('tags', arr(ids)); return true;
};
P.clearTags = function (ids) { return this.setTags(ids, []); };
P.copyTags = function (id) { const it = this.store.get(ITEMS, id); if (!it) throw U.err('ENOENT', '素材不存在'); this.tagClipboard = (it.tags || []).slice(); return this.tagClipboard.slice(); };
P.pasteTags = function (ids, o) { return o && o.replace ? this.setTags(ids, this.tagClipboard) : this.addTags(ids, this.tagClipboard); };
P.renameTag = function (oldName, newName) {      // 新名字已存在 = 合并
  const ok = tkey(oldName), nn = normTagName(newName); if (!nn) throw U.err('EARG', '标签名不能为空');
  const nk = tkey(nn); const e = this.tagIdx.get(ok), meta = this.store.get(TAGS, ok);
  if (!e && !meta) throw U.err('ENOENT', '标签不存在:' + oldName);
  const tx = this._tx(); const canon = this._tagCanon(nn, tx);
  const same = ok === nk;
  if (e) for (const id of e.ids) { const it = tx.item(id); const out = []; const seen = new Set(); for (const t of it.tags) { const x = tkey(t) === ok ? canon : t; if (!seen.has(tkey(x))) { seen.add(tkey(x)); out.push(x); } } tx.patch(id, { tags: out }); }
  for (const id of this.trashIds) { const it = tx.item(id); if ((it.tags || []).some(t => tkey(t) === ok)) { const out = []; const seen = new Set(); for (const t of it.tags) { const x = tkey(t) === ok ? canon : t; if (!seen.has(tkey(x))) { seen.add(tkey(x)); out.push(x); } } tx.patch(id, { tags: out }); } }
  if (!same || canon !== (meta && meta.name)) {
    if (!same) tx.del(TAGS, ok);
    const prev = tx.get(TAGS, nk);
    tx.put(TAGS, nk, Object.assign({ createdAt: this._now(), star: false }, meta || {}, prev || {}, { name: same ? nn : canon, star: !!((meta && meta.star) || (prev && prev.star)) }));
  }
  for (const g of this.store.values(TAGGROUPS)) { if ((g.tags || []).some(t => tkey(t) === ok)) { const seen = new Set(); const out = []; for (const t of g.tags) { const x = tkey(t) === ok ? canon : t; if (!seen.has(tkey(x))) { seen.add(tkey(x)); out.push(x); } } tx.put(TAGGROUPS, g.id, Object.assign({}, g, { tags: out })); } }
  tx.commit(same ? '重命名标签' : '重命名/合并标签'); this._emit('tags', []); return canon;
};
P.mergeTags = function (sources, target) {
  const tx0 = sources.filter(s => tkey(s) !== tkey(target)); if (!tx0.length) return normTagName(target);
  // 多个源逐个并入,合并为一个撤销步骤
  const before = this.store.undoStack.length; let canon;
  for (const s of tx0) { try { canon = this.renameTag(s, target); } catch (e) { if (e.code !== 'ENOENT') throw e; } }
  this._mergeUndo(this.store.undoStack.length - before, '合并标签'); return canon || normTagName(target);
};
P.deleteTag = function (name) {
  const k = tkey(name); const tx = this._tx(); const e = this.tagIdx.get(k); let n = 0;
  const strip = id => { const it = tx.item(id); tx.patch(id, { tags: it.tags.filter(t => tkey(t) !== k) }); n++; };
  if (e) for (const id of e.ids) strip(id);
  for (const id of this.trashIds) { const it = tx.item(id); if ((it.tags || []).some(t => tkey(t) === k)) strip(id); }
  tx.del(TAGS, k);
  for (const g of this.store.values(TAGGROUPS)) if ((g.tags || []).some(t => tkey(t) === k)) tx.put(TAGGROUPS, g.id, Object.assign({}, g, { tags: g.tags.filter(t => tkey(t) !== k) }));
  tx.commit('删除标签'); this._emit('tags', []); return n;
};
P.setTagStar = function (name, v) { const k = tkey(name); const m = this.store.get(TAGS, k) || { name: this._tagCanon(name), createdAt: this._now() }; const tx = this._tx(); tx.put(TAGS, k, Object.assign({}, m, { star: !!v })); tx.commit('常用标签'); return true; };
// 标签列表:{name,count,star,groups:[id]} ;o.sort: count|name|recent  o.q 过滤  o.group 只看某组  o.unused 只看 0 次
P.listTags = function (o) {
  o = o || {}; const rows = new Map();
  for (const [k, e] of this.tagIdx) rows.set(k, { name: e.name, count: e.ids.size, star: false, createdAt: 0, groups: [] });
  for (const [k, m] of this.store.col(TAGS)) { const r = rows.get(k); if (r) { r.star = !!m.star; r.createdAt = m.createdAt || 0; r.name = m.name || r.name; } else rows.set(k, { name: m.name, count: 0, star: !!m.star, createdAt: m.createdAt || 0, groups: [] }); }
  for (const g of this.store.values(TAGGROUPS)) for (const t of g.tags || []) { const r = rows.get(tkey(t)); if (r) r.groups.push(g.id); }
  let list = [...rows.values()];
  if (o.q) { const q = Q.fold(o.q); list = list.filter(r => Q.fold(r.name).includes(q)); }
  if (o.group === 'none') list = list.filter(r => !r.groups.length); else if (o.group) list = list.filter(r => r.groups.includes(o.group));
  if (o.unused) list = list.filter(r => r.count === 0); if (o.starred) list = list.filter(r => r.star);
  const coll = new Intl.Collator(['zh-Hans-CN', 'en'], { numeric: true, sensitivity: 'base' });
  if (o.sort === 'name') list.sort((a, b) => coll.compare(a.name, b.name)); else if (o.sort === 'recent') list.sort((a, b) => b.createdAt - a.createdAt || coll.compare(a.name, b.name)); else list.sort((a, b) => b.count - a.count || coll.compare(a.name, b.name));
  return o.limit ? list.slice(0, o.limit) : list;
};
P.tagCount = function (name) { const e = this.tagIdx.get(tkey(name)); return e ? e.ids.size : 0; };
P.suggestTags = function (prefix, limit) { const q = Q.fold(prefix || ''); return this.listTags({ q, limit: limit || 20 }).map(r => r.name); };
P.setAiTags = function (ids, tags) {
  tags = this.parseTagText ? this.parseTagText(tags) : (Array.isArray(tags) ? tags : String(tags || '').split(/[,;，；\n]+/)).map(s => String(s || '').trim()).filter(Boolean);
  const tx = this._tx(); let n = 0;
  for (const id of (Array.isArray(ids) ? ids : [ids])) {
    const it = tx.item(id); if (!it) continue;
    tx.patch(id, { aiTags: tags.slice() }); n++;
  }
  if (n) tx.commit('设置 AI 标签');
  return n;
};
P.clearAiTags = function (ids) {
  const tx = this._tx(); let n = 0;
  for (const id of (Array.isArray(ids) ? ids : [ids])) {
    const it = tx.item(id); if (!it || !(it.aiTags && it.aiTags.length)) continue;
    tx.patch(id, { aiTags: [] }); n++;
  }
  if (n) tx.commit('清除 AI 标签');
  return n;
};

// ---- 标签组
const groupOrder = (lib) => [...lib.store.values(TAGGROUPS)].sort((a, b) => a.order - b.order);
P.listTagGroups = function () { return groupOrder(this).map(g => Object.assign({}, g, { tags: (g.tags || []).slice() })); };
P.createTagGroup = function (name, o) {
  o = o || {}; name = cleanFolderName(name); if (!name) throw U.err('EARG', '标签组名称不能为空');
  const tx = this._tx(); const id = U.genId(); const n = this.store.size(TAGGROUPS);
  const g = { id, name, color: o.color || null, desc: o.desc || '', tags: [], order: n, createdAt: this._now() };
  tx.put(TAGGROUPS, id, g); if (o.tags) { g.tags = this._mergeTagList([], this.parseTagText(o.tags), tx); } tx.commit('新建标签组'); return Object.assign({}, g);
};
P.updateTagGroup = function (id, p) { const g = this.store.get(TAGGROUPS, id); if (!g) throw U.err('ENOENT', '标签组不存在'); const n = Object.assign({}, g); if (p.name != null) n.name = cleanFolderName(p.name) || g.name; if ('color' in p) n.color = p.color || null; if ('desc' in p) n.desc = String(p.desc || ''); if ('order' in p) n.order = p.order; const tx = this._tx(); tx.put(TAGGROUPS, id, n); tx.commit('修改标签组'); return n; };
P.deleteTagGroup = function (id) { if (!this.store.has(TAGGROUPS, id)) throw U.err('ENOENT', '标签组不存在'); const tx = this._tx(); tx.del(TAGGROUPS, id); tx.commit('删除标签组'); return true; };
P.addTagsToGroup = function (id, tags) { const g = this.store.get(TAGGROUPS, id); if (!g) throw U.err('ENOENT', '标签组不存在'); const tx = this._tx(); tx.put(TAGGROUPS, id, Object.assign({}, g, { tags: this._mergeTagList(g.tags, this.parseTagText(tags), tx) })); tx.commit('标签加入组'); return true; };
P.removeTagsFromGroup = function (id, tags) { const g = this.store.get(TAGGROUPS, id); if (!g) throw U.err('ENOENT', '标签组不存在'); const rm = new Set(this.parseTagText(tags).map(tkey)); const tx = this._tx(); tx.put(TAGGROUPS, id, Object.assign({}, g, { tags: g.tags.filter(t => !rm.has(tkey(t))) })); tx.commit('标签移出组'); return true; };

// =============== 智能文件夹 / 保存的筛选器 ===============
P._validateRules = function (g) {
  const ctx = { now: Date.now(), folderDesc: id => [id] };
  const dummy = { id: 'x', name: 'n', ext: 'jpg', tags: ['t'], folders: [], palette: [{ hex: '#808080', ratio: 1 }], width: 1, height: 1, size: 1, star: 0, note: '', url: 'http://a.b', annotation: '', addedAt: 1, modifiedAt: 1, mtime: 1, btime: 1, lastUsed: 0, uses: 0, kind: 'image', state: 'ok', label: null };
  try { const p = Q.compileGroup(g, ctx); p(dummy); }      // 编译并试算一次,运算符/正则/颜色值错误当场暴露
  catch (e) { throw U.err('EBADRULE', '智能文件夹规则无效:' + e.message); }
};
P.createSmartFolder = function (name, def) {
  name = cleanFolderName(name); if (!name) throw U.err('EARG', '名称不能为空'); def = def || {};
  const g = { match: def.match === 'any' ? 'any' : 'all', rules: arr(def.rules) }; this._validateRules(g);
  if (def.parent && !this.store.has(SMART, def.parent)) throw U.err('ENOENT', '父智能文件夹不存在');
  const id = U.genId(); const siblings = [...this.store.values(SMART)].filter(s => (s.parent || null) === (def.parent || null));
  const s = Object.assign({ id, name, parent: def.parent || null, order: siblings.length, icon: def.icon || null, color: def.color || null, createdAt: this._now() }, g);
  const tx = this._tx(); tx.put(SMART, id, s); tx.commit('新建智能文件夹'); this._emit('smart', [id]); return Object.assign({}, s);
};
P.updateSmartFolder = function (id, p) {
  const s = this.store.get(SMART, id); if (!s) throw U.err('ENOENT', '智能文件夹不存在'); const n = Object.assign({}, s);
  if (p.name != null) n.name = cleanFolderName(p.name) || s.name; if (p.match) n.match = p.match === 'any' ? 'any' : 'all'; if (p.rules) n.rules = arr(p.rules);
  if ('icon' in p) n.icon = p.icon || null; if ('color' in p) n.color = p.color || null;
  this._validateRules(n); const tx = this._tx(); tx.put(SMART, id, n); tx.commit('修改智能文件夹'); this._emit('smart', [id]); return Object.assign({}, n);
};
P.deleteSmartFolder = function (id) {
  if (!this.store.has(SMART, id)) throw U.err('ENOENT', '智能文件夹不存在');
  const all = [...this.store.values(SMART)]; const del = new Set([id]); let grow = true; while (grow) { grow = false; for (const s of all) if (s.parent && del.has(s.parent) && !del.has(s.id)) { del.add(s.id); grow = true; } }
  const tx = this._tx(); for (const d of del) tx.del(SMART, d); tx.commit('删除智能文件夹'); this._emit('smart', [...del]); return del.size;
};
P.listSmartFolders = function (o) {
  const list = [...this.store.values(SMART)].sort((a, b) => a.order - b.order);
  const mk = s => { const n = Object.assign({}, s); if (o && o.counts) n.count = this.search({ smart: s.id, limit: 0 }).total; n.children = list.filter(x => x.parent === s.id).map(mk); return n; };
  return list.filter(s => !s.parent).map(mk);
};
P.reorderSmartFolders = function (orderedIds) { const tx = this._tx(); orderedIds.forEach((i, k) => { const s = this.store.get(SMART, i); if (s && s.order !== k) tx.put(SMART, i, Object.assign({}, s, { order: k })); }); tx.commit('智能文件夹排序'); return true; };
P.saveFilter = function (name, filter) { name = cleanFolderName(name); if (!name) throw U.err('EARG', '名称不能为空'); const id = U.genId(); const tx = this._tx(); tx.put(FILTERS, id, { id, name, filter: JSON.parse(JSON.stringify(filter || {})), createdAt: this._now() }); tx.commit('保存筛选器'); return id; };
P.listFilters = function () { return [...this.store.values(FILTERS)].sort((a, b) => a.createdAt - b.createdAt).map(f => Object.assign({}, f)); };
P.deleteFilter = function (id) { const tx = this._tx(); tx.del(FILTERS, id); tx.commit('删除筛选器'); return true; };
P.pushRecentSearch = function (q) {
  q = String(q || '').trim(); if (!q) return this.recentSearches(); const cur = this.recentSearches().filter(x => x !== q); cur.unshift(q);
  this._rw(); this.store.commit([[SET, 'recentSearch', cur.slice(0, 8)]], { undoable: false, quiet: true }); return cur.slice(0, 8);
};
P.recentSearches = function () { return (this.store.get(SET, 'recentSearch') || []).slice(); };

// =============== 回收站 ===============
P.trash = function (ids) {
  const tx = this._tx(); const now = this._now(); let n = 0;
  for (const id of arr(ids)) { const it = tx.item(id); if (it && !it.deleted) { tx.patch(id, { deleted: now, deletedFrom: (it.folders || []).slice(), folders: [] }); n++; } }
  tx.commit('移入回收站 ' + n + ' 个'); this._emit('trash', arr(ids)); return n;
};
P.restore = function (ids) {
  const tx = this._tx(); let n = 0;
  for (const id of arr(ids)) { const it = tx.item(id); if (it && it.deleted) { const folders = (it.deletedFrom || []).filter(f => this.store.has(FOLDERS, f)); tx.patch(id, { deleted: 0, deletedFrom: [], folders }); n++; } }
  tx.commit('恢复 ' + n + ' 个'); this._emit('trash', arr(ids)); return n;
};
P._removeItemFiles = function (id) { U.rmrf(this.itemDir(id)); };
P.purge = function (ids, o) {      // 永久删除(只允许回收站里的素材,除非 o.force)
  o = o || {}; const tx = this._tx(); const del = [];
  for (const id of arr(ids)) { const it = tx.item(id); if (!it) continue; if (!it.deleted && !o.force) continue; tx.del(ITEMS, id); del.push(id); }
  if (!del.length) return 0;
  this.store.commit(tx.changes, { undoable: false, label: '永久删除' });
  const gone = new Set(del); this.store.dropUndoWhere((c, k) => c === ITEMS && gone.has(k));
  for (const id of del) { this._removeItemFiles(id); this.dirtyMeta.delete(id); }
  this._emit('purge', del); return del.length;
};
P.emptyTrash = function () { return this.purge([...this.trashIds]); };
P.purgeExpiredTrash = function (days) {
  days = days == null ? this.settings.trashDays : days; if (!(days > 0)) return 0;
  const cutoff = this._now() - days * 86400000; const old = [...this.trashIds].filter(id => this.store.get(ITEMS, id).deleted < cutoff);
  return old.length ? this.purge(old) : 0;
};
P.trashList = function (o) { return this.search(Object.assign({}, o, { trash: 'only', sort: (o && o.sort) || 'deletedAt' })); };
module.exports = {};
