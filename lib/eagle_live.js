'use strict';
// Eagle 资源库「就地打开」(影子库)。
// 做法:在 Pepo 数据目录里建一个影子素材库(kind:'eagle'),素材全部是 link 模式、指向 Eagle 库里的原文件,
// 文件夹/智能文件夹/标签组/素材元数据从 Eagle 的 metadata.json 读入。Eagle 库本身:
//   · 默认只读 —— 影子库的所有写操作都会被拒绝(EEAGLERO),Eagle 目录里一个字节都不会动;
//   · 用户显式打开「写回 Eagle」后,才会把改动(标签/备注/来源/名称/文件夹/回收站/文件夹树)合并回 Eagle 的 JSON:
//     写前先把被改的文件备份到 Pepo 数据目录(不在 Eagle 库里),写入用临时文件 + rename(原子),Eagle 不认识的字段原样保留。
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const cp = require('child_process');
const U = require('./util');
const L = require('./library');
const C = require('./color');
const imaging = require('./imaging');
const { Library, ITEMS, FOLDERS, SMART, TAGGROUPS, TAGS, SET } = L;
const P = Library.prototype;
const { isEagleLibrary } = require('./eagle');
const { kindOf } = require('./importer');
const { convRule } = require('./eagle');
const arr = v => (v == null ? [] : Array.isArray(v) ? v : [v]);
const readJ = f => { try { return JSON.parse(fs.readFileSync(f, 'utf8').replace(/^\uFEFF/, '')); } catch (e) { return null; } };
const readJA = async f => { try { return JSON.parse((await fs.promises.readFile(f, 'utf8')).replace(/^\uFEFF/, '')); } catch (e) { return null; } };
const yieldLoop = () => new Promise(r => setImmediate(r));
const nowMs = () => Date.now();
const samePath = (a, b) => (process.platform === 'win32' ? path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase() : path.resolve(a) === path.resolve(b));
const keyOf = dir => crypto.createHash('sha1').update(process.platform === 'win32' ? path.resolve(dir).toLowerCase() : path.resolve(dir)).digest('hex').slice(0, 12);
const isUnderDir = (p, dir) => { const a = path.resolve(p), b = path.resolve(dir); const A = process.platform === 'win32' ? a.toLowerCase() : a, B = process.platform === 'win32' ? b.toLowerCase() : b; return A === B || A.startsWith(B.endsWith(path.sep) ? B : B + path.sep); };
const isThumbName = n => /_thumbnail\.[a-z0-9]+$/i.test(n);

// ================= 发现 =================
function eagleSettingsFile() {
  if (process.platform === 'win32') return path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'Eagle', 'Settings');
  if (process.platform === 'darwin') return path.join(os.homedir(), 'Library', 'Application Support', 'Eagle', 'Settings');
  return path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'Eagle', 'Settings');
}
function quickInfo(dir) {
  let items = 0; try { for (const n of fs.readdirSync(path.join(dir, 'images'))) if (n.endsWith('.info')) items++; } catch (e) { /* ignore */ }
  const meta = readJ(path.join(dir, 'metadata.json')) || {}; let mt = 0; try { mt = fs.statSync(path.join(dir, 'metadata.json')).mtimeMs; } catch (e) { /* ignore */ }
  return { path: dir, name: path.basename(dir).replace(/\.library$/i, ''), items, version: meta.applicationVersion || null, modifiedAt: Math.round(mt) };
}
// 只读扫描:Eagle 自己的设置里记录的库 + 常见位置(文档/桌面/各盘根目录及 eagle 目录,深度 ≤2)
function scanEagle(o) {
  o = o || {}; const found = new Map(); const add = p => { try { p = path.resolve(p); if (!/\.library$/i.test(p) && !isEagleLibrary(p)) return; if (!isEagleLibrary(p)) return; const k = process.platform === 'win32' ? p.toLowerCase() : p; if (!found.has(k)) found.set(k, quickInfo(p)); } catch (e) { /* ignore */ } };
  const st = readJ(eagleSettingsFile());
  if (st) { for (const k of ['libraryDirs', 'libraryHistory']) for (const p of arr(st[k])) if (typeof p === 'string') add(p); if (typeof st.rootDir === 'string') add(st.rootDir); }
  const roots = new Set(arr(o.roots));
  const home = os.homedir(); for (const n of ['Documents', 'Desktop', 'Pictures', 'Downloads', '']) roots.add(path.join(home, n));
  if (process.platform === 'win32') for (const d of 'CDEFGHIJ') { roots.add(d + ':\\'); roots.add(d + ':\\eagle'); roots.add(d + ':\\Eagle'); }
  else { roots.add('/Volumes'); roots.add('/mnt'); roots.add('/media'); }
  const walk = (dir, depth) => {
    let ents; try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return; }
    for (const e of ents) {
      if (!e.isDirectory()) continue; const full = path.join(dir, e.name);
      if (/\.library$/i.test(e.name)) { add(full); if (depth > 0) walk(full, depth - 1); continue; }
      if (depth > 0 && !e.name.startsWith('.') && !/^(\$|windows$|program files|programdata|node_modules|system volume)/i.test(e.name)) walk(full, depth - 1);
    }
  };
  for (const r of roots) walk(r, r.length <= 3 ? 1 : 2);
  return [...found.values()].sort((a, b) => b.items - a.items);
}

// ================= 打开 / 创建影子库 =================
// 返回 Library。shadowParent: Pepo 数据目录下放影子库的父目录。
Library.openEagle = function (eagleDir, shadowParent, o) {
  o = o || {}; eagleDir = path.resolve(eagleDir);
  if (!isEagleLibrary(eagleDir)) {
    const inner = fs.existsSync(eagleDir) && fs.readdirSync(eagleDir, { withFileTypes: true }).filter(e => e.isDirectory() && /\.library$/i.test(e.name)).map(e => path.join(eagleDir, e.name)).filter(isEagleLibrary);
    if (inner && inner.length === 1) eagleDir = inner[0]; else throw U.err('ENOTLIB', '这不是 Eagle 资源库(需要有 metadata.json 和 images 目录;可以选 .library 文件夹本身)');
  }
  const key = keyOf(eagleDir); const dir = path.join(shadowParent, 'eagle-' + key + '.pepolib'); U.mkdirp(shadowParent);
  const openOpts = { noAutoBackup: true, noAutoTrash: true };
  if (!Library.isLibrary(dir)) {
    const lib = Library.create(shadowParent, 'eagle-' + key, openOpts); lib.close();
    const info = Library.readInfo(dir);
    U.writeFileAtomic(path.join(dir, 'pepolib.json'), JSON.stringify(Object.assign(info, { name: o.name || path.basename(eagleDir).replace(/\.library$/i, ''), kind: 'eagle', eagleDir, eagleWrite: false }), null, 2));
  }
  const lib = Library.open(dir, openOpts); attachEagle(lib, eagleDir);
  if (lib.settings.metaMirror) lib.setSettingsInternal({ metaMirror: false, importMode: 'link' });
  return lib;
};
function attachEagle(lib, eagleDir) {
  const E = lib.eagle = { dir: eagleDir, write: !!lib.info.eagleWrite, pushed: new Map(), fsig: null, selfMt: new Map(), session: null, lastSync: 0, lastPush: 0, backups: new Set(), warnings: [], timer: null, lastOwnWrite: 0 };
  lib._allow = 0; lib._syncing = 0;
  const base = lib._rw.bind(lib);
  lib._rw = function () { base(); if (!lib._allow && !lib.eagle.write && !lib.eagle.local) throw U.err('EEAGLERO', '这是 Eagle 资源库的只读视图:Pepo 不会修改 Eagle 库里的任何文件。要编辑,请先「导入到 Pepo 库(复制)」,或在库设置里打开「写回 Eagle」。'); };
  const touch = lib.touch.bind(lib); lib.touch = function (ids) { return lib._withRw(() => touch(ids)); };
  const clr = lib.clearRecent.bind(lib); lib.clearRecent = function () { return lib._withRw(() => clr()); };
  const ss = lib.setSettings.bind(lib); lib.setSettings = function (p) { return lib._withRw(() => ss(p)); };
  const sf = lib.saveFilter && lib.saveFilter.bind(lib); if (sf) lib.saveFilter = function (...a) { return lib._withRw(() => sf(...a)); };
  const pr = lib.pushRecentSearch && lib.pushRecentSearch.bind(lib); if (pr) lib.pushRecentSearch = function (...a) { return lib._withRw(() => pr(...a)); };
  // K57: 打开时以影子库当前内容为"已写回"基线。之前 pushed 为空,开库后的第一次 _pushNow 会把所有素材都当成改动,
  //      在主线程里同步重写 Eagle 库里每一个 metadata.json(每个两次 fsync),几千个素材就卡死几分钟。
  try { for (const it of lib.store.values(ITEMS)) E.pushed.set(it.id, itemSig(it)); E.fsig = folderSig(lib); } catch (e) { /* ignore */ }
  lib.on('change', () => { if (lib.eagle.write && !lib._syncing) lib._schedulePush(); });
  lib.on('close', () => { clearTimeout(E.timer); if (E.watcher) { try { E.watcher.close(); } catch (e) { /* ignore */ } } E.closed = true; });
}
P.setSettingsInternal = function (p) { return this._withRw(() => { const n = Object.assign({}, this.store.get(SET, 'main') || {}, p); this.store.commit([[SET, 'main', n]], { undoable: false }); this.settings = Object.assign({}, L.DEFAULTS, n); return this.settings; }); };
P._withRw = function (fn) { this._allow = (this._allow || 0) + 1; try { return fn(); } finally { this._allow--; } };
P.isEagle = function () { return !!this.eagle; };
P.eagleStatus = function () { const E = this.eagle; if (!E) return null; return { dir: E.dir, write: E.write, lastSync: E.lastSync, lastPush: E.lastPush, warnings: E.warnings.slice(0, 50), backupDir: E.session || null, syncing: !!this._syncP, analyzing: !!E.analyzing, local: !!E.local }; };

// ================= 读:Eagle → 影子库 =================
async function readInfoDir(infoDir, m) {
  let names; try { names = await fs.promises.readdir(infoDir); } catch (e) { return null; }
  const cand = names.filter(n => n !== 'metadata.json' && !isThumbName(n) && !n.startsWith('.'));
  const want = m && m.name != null && m.ext ? m.name + '.' + m.ext : null;
  let hit = want && cand.find(n => n === want); if (!hit && want) hit = cand.find(n => n.toLowerCase() === want.toLowerCase());
  if (!hit && cand.length) { let best = null, bs = -1; for (const n of cand) { try { const s = await fs.promises.stat(path.join(infoDir, n)); if (s.isFile() && s.size > bs) { bs = s.size; best = n; } } catch (e) { /* ignore */ } } hit = best; }
  const th = names.find(n => /_thumbnail\.(png|jpe?g|webp)$/i.test(n));
  return { orig: hit ? path.join(infoDir, hit) : null, thumb: th ? path.join(infoDir, th) : null };
}
const clampStar = v => Math.max(0, Math.min(5, Math.round(Number(v) || 0)));
function palOf(ps) {
  const list = arr(ps).filter(p => p && Array.isArray(p.color) && p.color.length >= 3).map(p => ({ c: p.color, r: Number(p.ratio) || 0 })); if (!list.length) return [];
  const sum = list.reduce((a, b) => a + b.r, 0) || 1;
  return list.slice(0, 8).map(p => ({ hex: C.toHex(p.c[0] | 0, p.c[1] | 0, p.c[2] | 0), ratio: Math.round(p.r / sum * 1000) / 1000 }));
}
function itemSig(it) { return JSON.stringify([it.name, it.ext, it.tags || [], it.note || '', it.url || '', it.star || 0, it.deleted ? 1 : 0, it.deleted ? (it.deletedFrom || []) : (it.folders || [])]); }
function folderSig(lib) { const out = []; for (const f of lib.store.values(FOLDERS)) out.push([f.id, f.name, f.parent || '', f.order || 0, f.desc || '', f.color || '', (f.autoTags || []).join('\u0001')]); out.sort((a, b) => (a[0] < b[0] ? -1 : 1)); return JSON.stringify(out); }

P.syncEagle = function (o) {
  if (!this.eagle) return Promise.reject(U.err('ENOTEAGLE', '不是 Eagle 影子库'));
  if (this._syncP) return this._syncP;
  const p = this._syncEagle(o || {}); this._syncP = p; const done = () => { if (this._syncP === p) this._syncP = null; }; p.then(done, done); return p;
};
P._syncEagle = async function (o) {
  const E = this.eagle; const root = E.dir; const warnings = []; const rep = { added: 0, updated: 0, removed: 0, unchanged: 0, missingFiles: 0, folders: 0, warnings };
  if (E.write) { try { await this._pushNow(); } catch (e) { warnings.push('同步前写回失败:' + e.message); } }
  const meta = await readJA(path.join(root, 'metadata.json')); if (!meta) throw U.err('ECORRUPT', 'Eagle 库的 metadata.json 读不出来(可能 Eagle 正在写入,稍后再试)');
  const emit = (t, d) => { try { this.emit('eagle', Object.assign({ type: t }, d)); } catch (e) { /* ignore */ } };
  emit('sync', { phase: 'folders' });
  // ---- 文件夹树
  const want = new Map(); const walk = (list, parent) => { arr(list).forEach((f, i) => { if (!f || !f.id || !f.name) return; if (want.has(f.id)) return; want.set(f.id, { f, parent, order: i }); walk(f.children, f.id); }); }; walk(meta.folders, null);
  this._withRw(() => {
    const tx = this._tx();
    for (const f of [...this.store.values(FOLDERS)]) if (!want.has(f.id)) tx.del(FOLDERS, f.id);
    for (const [id, w] of want) {
      const old = this.store.get(FOLDERS, id); const f = w.f;
      tx.put(FOLDERS, id, Object.assign({}, old || {}, { id, name: U.nfc(String(f.name)), parent: w.parent, order: w.order, icon: null, eIcon: f.icon || null, color: f.iconColor || null, desc: typeof f.description === 'string' ? f.description : '', autoTags: arr(f.tags).map(String), createdAt: (old && old.createdAt) || Number(f.modificationTime) || nowMs(), modifiedAt: Number(f.modificationTime) || nowMs(), eOrderBy: f.orderBy || null, eSortInc: f.sortIncrease == null ? null : !!f.sortIncrease, locked: !!f.password }));
    }
    tx.commit('Eagle 同步:文件夹'); rep.folders = want.size;
  });
  // ---- 智能文件夹、标签组、常用标签(整体来自 Eagle,有变化就重建)
  const aux = JSON.stringify([meta.smartFolders, meta.tagsGroups, meta.quickAccess, readJ(path.join(root, 'tags.json'))]);
  if (aux !== E.auxSig) {
    this._withRw(() => {
      const smart = new Map();
      for (const s of [...this.store.values(SMART)]) { const tx = this._tx(); tx.del(SMART, s.id); tx.commit('x'); }
      for (const g of [...this.store.values(TAGGROUPS)]) { const tx = this._tx(); tx.del(TAGGROUPS, g.id); tx.commit('x'); }
      const fmap = new Map([...want.keys()].map(k => [k, k]));
      const addSmart = (list, parent) => {
        arr(list).forEach((s, i) => {
          if (!s || !s.name) return; const rules = []; let match = 'all', bad = 0;
          for (const c of arr(s.conditions)) { if (String(c.match || 'AND').toUpperCase() === 'OR') match = 'any'; for (const r of arr(c.rules)) { let x = null; try { x = convRule(r, fmap); } catch (e) { /* ignore */ } if (x) rules.push(x); else bad++; } }
          const id = U.genId(); const rec = { id, name: String(s.name), parent: parent || null, order: i, icon: null, color: null, createdAt: Number(s.modificationTime) || nowMs(), match, rules, eagleId: s.id, partial: bad > 0 };
          try { this._validateRules({ match, rules }); } catch (e) { rec.rules = []; rec.partial = true; }
          const tx = this._tx(); tx.put(SMART, id, rec); tx.commit('x'); smart.set(s.id, id); if (rec.partial) warnings.push('智能文件夹「' + s.name + '」有 ' + (bad || 1) + ' 条条件 Pepo 暂时无法转换,结果可能和 Eagle 里不同');
          addSmart(s.children, id);
        });
      };
      addSmart(meta.smartFolders, null);
      const qa = arr(meta.quickAccess).map(q => { const sm = q && (q.type === 'smartFolder' || q.type === 'smart'); const id = q && (sm ? smart.get(q.id) : (want.has(q.id) ? q.id : null)); return id ? { type: sm ? 'smart' : 'folder', id } : null; }).filter(Boolean);
      this.store.commit([[SET, 'quick', qa]], { label: 'Eagle 同步:快速访问', undoable: false });
      arr(meta.tagsGroups).forEach((g, i) => { if (!g || !g.name) return; const id = U.genId(); const tx = this._tx(); const tags = []; const seen = new Set(); for (const t of arr(g.tags)) { const n = L.normTagName(String(t)); if (n && !seen.has(L.tkey(n))) { seen.add(L.tkey(n)); tags.push(n); } } tx.put(TAGGROUPS, id, { id, name: String(g.name), color: g.color || null, desc: '', tags, order: i, createdAt: nowMs() }); tx.commit('x'); });
      const tj = readJ(path.join(root, 'tags.json'));
      if (tj) for (const t of arr(tj.starredTags)) { const n = L.normTagName(String(t)); if (!n) continue; const k = L.tkey(n); const m = this.store.get(TAGS, k) || { name: n, createdAt: nowMs() }; if (!m.star) { const tx = this._tx(); tx.put(TAGS, k, Object.assign({}, m, { star: true })); tx.commit('x'); } }
    });
    E.auxSig = aux;
  }
  // ---- 素材
  emit('sync', { phase: 'items' });
  const base = path.join(root, 'images'); let names; try { names = (await fs.promises.readdir(base)).filter(n => n.endsWith('.info')); } catch (e) { throw U.err('EREAD', '读不了 Eagle 库的 images 目录:' + e.message); }
  const mtimes = (await readJA(path.join(root, 'mtime.json'))) || {};
  const ids = new Set(names.map(n => n.slice(0, -5)));
  const toTrashLocal = [];
  // K.37: 只移除"来自 Eagle 的影子记录";在 Pepo 里新加进来的素材(采集/导入,storage=copy 或引用别处文件)不是 Eagle 的,不能删
  const fromEagle = it => it.storage === 'link' && (!it.src || isUnderDir(it.src, base));
  for (const it of this.store.values(ITEMS)) if (!ids.has(it.id) && fromEagle(it)) toTrashLocal.push(it.id);
  let done = 0; const total = names.length; const BATCH = 160;
  for (let i = 0; i < names.length; i += BATCH) {
    const chunk = names.slice(i, i + BATCH); const prep = [];
    await Promise.all(chunk.map(async n => {
      const id = n.slice(0, -5); const old = this.store.get(ITEMS, id); const mt = mtimes[id];
      if (!o.force && old && old.emt != null && mt != null && old.emt === mt && !old.missing) { rep.unchanged++; return; }
      if (!o.force && old && mt != null && E.selfMt.get(id) === mt) { rep.unchanged++; return; }
      const infoDir = path.join(base, n); const m = await readJA(path.join(infoDir, 'metadata.json'));
      if (!m || typeof m !== 'object') { warnings.push('读不出素材元数据:' + n); return; }
      const f = await readInfoDir(infoDir, m);
      if (!o.force && old && old.missing && !(f && f.orig) && mt == null && Number(m.modificationTime) === old.modifiedAt) { rep.unchanged++; rep.missingFiles++; return; }
      prep.push({ id, m, f, old, mt, infoDir });
    }));
    this._withRw(() => {
      const tx = this._tx(); const now = nowMs();
      for (const { id, m, f, old, mt } of prep) {
        const ext = String(m.ext || (f && f.orig ? path.extname(f.orig).slice(1) : '') || '').toLowerCase();
        const folders = arr(m.folders).filter(x => want.has(x)); const del = !!m.isDeleted;
        const analysed = old && old.an === 1;
        const wnum = Number(m.width) || (old && old.width) || 0, hnum = Number(m.height) || (old && old.height) || 0;
        const rec = Object.assign({}, old || {
          id, file: null, storage: 'link', label: null, annotation: '', hash: null, lastUsed: 0, uses: 0, state: 'ok', err: '', thumb: null, tw: 0, th: 0, palette: [], dominant: null, dhash: null, phash: null, flat: false, format: ext,
        }, {
          id, name: U.nfc(String(m.name != null ? m.name : id)), ext, storage: 'link', src: f && f.orig ? f.orig : (old && old.src) || null, origin: f && f.orig ? f.orig : (old && old.origin) || null,
          size: Number(m.size) || (old && old.size) || 0, mtime: Number(m.mtime || m.lastModified) || 0, btime: Number(m.btime || m.modificationTime) || 0,
          addedAt: (old && old.addedAt) || Number(m.btime || m.modificationTime) || now, modifiedAt: Number(m.modificationTime) || now, kind: kindOf(ext),
          tags: arr(m.tags).map(t => L.normTagName(String(t))).filter(Boolean), folders: del ? [] : folders, star: m.star != null ? clampStar(m.star) : (old && old.star) || 0,
          note: typeof m.annotation === 'string' ? m.annotation : '', url: typeof m.url === 'string' ? m.url : '',
          deleted: del ? (Number(m.deletedTime) || (old && old.deleted) || now) : 0, deletedFrom: del ? folders : [], missing: !(f && f.orig), emt: mt != null ? mt : null, eNoThumb: !!m.noThumbnail, eOrient: m.orientation || null,
        });
        if (!analysed) {
          rec.width = wnum; rec.height = hnum; rec.tw = wnum; rec.th = hnum;
          if (f && f.thumb) { rec.thumb = f.thumb; rec.state = 'ok'; } else if (!old || !old.thumb) { rec.thumb = null; rec.state = imaging.PREVIEWABLE.has(ext) || imaging.JS_EXT.has(ext) ? 'ok' : 'nopreview'; }
          const pal = palOf(m.palettes); if (pal.length) { rec.palette = pal; rec.dominant = pal[0].hex; }
        }
        if (!rec.src) { rec.missing = true; rep.missingFiles++; rec.state = 'broken'; rec.err = '找不到原文件'; }
        tx.setItem(rec); if (old) rep.updated++; else rep.added++;
        E.pushed.set(id, itemSig(rec));
      }
      tx.commit('Eagle 同步:素材'); 
    });
    done += chunk.length; emit('sync', { phase: 'items', done, total }); await yieldLoop();
  }
  // Eagle 里已不存在的素材 → 从影子库移除(永久,只是影子记录)
  if (toTrashLocal.length) {
    this._withRw(() => { const tx = this._tx(); for (const id of toTrashLocal) { tx.del(ITEMS, id); E.pushed.delete(id); } tx.commit('Eagle 同步:移除'); });
    rep.removed = toTrashLocal.length;
  }
  for (const [id, sig] of [...E.pushed]) if (!this.store.has(ITEMS, id)) E.pushed.delete(id);
  E.fsig = folderSig(this); E.lastSync = nowMs(); E.warnings = warnings;
  this._withRw(() => { this.info = Object.assign({}, this.info, { eagleLastSync: E.lastSync }); });
  emit('sync', { phase: 'done', rep }); this._emit('eagleSync', []);
  this._startWatch(); this._analyzeLater();
  return rep;
};

// ---- 后台补分析(感知哈希/相似图/色板):Eagle 的缩略图先用着,分析完逐步替换成 Pepo 自己的
P._analyzeLater = function () {
  const E = this.eagle; if (E.analyzing || E.noAnalyze) return; E.analyzing = true;
  (async () => {
    try {
      const todo = [...this.store.values(ITEMS)].filter(it => it.an !== 1 && !it.missing && !it.deleted && (imaging.PREVIEWABLE.has(it.ext) || imaging.JS_EXT.has(it.ext)) && it.src);
      todo.sort((a, b) => (a.thumb ? 1 : 0) - (b.thumb ? 1 : 0));   // K.37: 没有任何缩略图的先做(占位图最先消失)
      const withTimeout = (p, ms) => new Promise((res, rej) => { const t = setTimeout(() => rej(U.err('ETIMEOUT', '分析超时')), ms); p.then(v => { clearTimeout(t); res(v); }, e => { clearTimeout(t); rej(e); }); });
      for (let i = 0; i < todo.length && !E.closed; i += 48) {
        const part = todo.slice(i, i + 48); const results = [];
        await U.mapPool(part, 3, async it => {
          try {
            if (!fs.existsSync(it.src)) return; U.mkdirp(this.itemDir(it.id)); const an = await withTimeout(this._analyzeFile(it.src, it.ext, this.itemDir(it.id)), 90000);   // K.37: 单个文件卡住不再拖住整批
            if (an.state === 'broken') { results.push([it.id, { an: 1, state: it.state }]); return; }
            const keep = {}; for (const k of ['state', 'err', 'width', 'height', 'thumb', 'tw', 'th', 'palette', 'dominant', 'dhash', 'phash', 'flat']) keep[k] = an[k];
            if (!keep.thumb) { delete keep.thumb; delete keep.tw; delete keep.th; }
            results.push([it.id, Object.assign(keep, { an: 1 })]);
          } catch (e) { /* 单个失败不影响 */ }
        });
        if (E.closed || this.closed) break;
        this._withRw(() => { const ch = []; for (const [id, p] of results) { const cur = this.store.get(ITEMS, id); if (cur) ch.push([ITEMS, id, Object.assign({}, cur, p)]); } if (ch.length) this.store.commit(ch, { undoable: false, quiet: true }); });
        this.emit('eagle', { type: 'analyze', done: Math.min(todo.length, i + 48), total: todo.length }); await yieldLoop();
      }
    } catch (e) { /* ignore */ } finally { E.analyzing = false; this.emit('eagle', { type: 'analyze', done: -1 }); }
  })();
};

// ---- 监视 Eagle 库自身的变化(用户同时开着 Eagle 时)
P._startWatch = function () {
  const E = this.eagle; if (E.watcher || E.closed) return;
  try {
    let t = null; E.watcher = fs.watch(E.dir, { persistent: false }, (ev, fn) => {
      if (!fn || !/^(mtime|metadata)\.json$/.test(fn)) return; if (Date.now() - E.lastOwnWrite < 2500) return;
      clearTimeout(t); t = setTimeout(() => { if (!E.closed && !this._syncP) this.syncEagle().catch(() => {}); }, 1500);
    });
    E.watcher.on('error', () => {});
  } catch (e) { /* 监视失败不影响使用,可手动同步 */ }
};

// ================= 写:影子库 → Eagle(默认关闭) =================
function eagleRunning() {
  return new Promise(res => {
    try {
      if (process.platform === 'win32') cp.execFile('tasklist', ['/FI', 'IMAGENAME eq Eagle.exe', '/FO', 'CSV', '/NH'], { windowsHide: true, timeout: 4000 }, (e, out) => res(!!out && /eagle\.exe/i.test(out)));
      else cp.execFile('pgrep', ['-ix', 'Eagle'], { timeout: 3000 }, (e, out) => res(!!out && out.trim().length > 0));
    } catch (e) { res(false); }
  });
}
P.eagleSetWrite = async function (on) {
  const E = this.eagle; if (!E) throw U.err('ENOTEAGLE', '不是 Eagle 影子库');
  on = !!on; let running = false; if (on) running = await eagleRunning();
  E.write = on; this._withRw(() => { this.info = Object.assign({}, this.info, { eagleWrite: on }); U.writeFileAtomic(path.join(this.dir, 'pepolib.json'), JSON.stringify(this.info, null, 2), { fsync: false }); });
  if (on) { if (!E.fsig) E.fsig = folderSig(this); if (!E.pushed.size) for (const it of this.store.values(ITEMS)) E.pushed.set(it.id, itemSig(it)); E.session = null; }
  this._emit('eagleMode', []); return { write: on, running };
};
P._schedulePush = function () { const E = this.eagle; clearTimeout(E.timer); E.timer = setTimeout(() => { this._pushNow().catch(e => { E.warnings.unshift('写回失败:' + e.message); this.emit('eagle', { type: 'pushError', error: e.message }); }); }, 900); };
function stamp() { const d = new Date(); const p = n => String(n).padStart(2, '0'); return d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + '-' + p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds()); }
P._backupEagleFile = function (file) {
  const E = this.eagle; if (E.backups.has(file)) return; if (!E.session) E.session = path.join(this.dir, 'eagle-writeback', stamp());
  const rel = path.relative(E.dir, file); const dst = path.join(E.session, rel); U.mkdirp(path.dirname(dst)); if (fs.existsSync(file)) fs.copyFileSync(file, dst, fs.constants.COPYFILE_EXCL); E.backups.add(file);
};
function writeJsonAtomic(file, obj, pretty) { U.writeFileAtomic(file, JSON.stringify(obj, null, pretty ? 2 : undefined), {}); }
// K57: 异步版(临时文件 + fsync + rename),写回大量素材时不阻塞主线程
async function writeJsonAtomicA(file, obj) {
  const tmp = U.tmpName(file); const fh = await fs.promises.open(tmp, 'w');
  try { await fh.writeFile(JSON.stringify(obj), 'utf8'); await fh.sync(); } catch (e) { try { await fh.close(); } catch (_) {} try { await fs.promises.unlink(tmp); } catch (_) {} throw e; }
  await fh.close();
  try { await fs.promises.rename(tmp, file); } catch (e) { try { await fs.promises.unlink(tmp); } catch (_) {} throw e; }
}
P._backupEagleFileA = async function (file) {
  const E = this.eagle; if (E.backups.has(file)) return; if (!E.session) E.session = path.join(this.dir, 'eagle-writeback', stamp());
  const rel = path.relative(E.dir, file); const dst = path.join(E.session, rel); await fs.promises.mkdir(path.dirname(dst), { recursive: true });
  try { await fs.promises.copyFile(file, dst, fs.constants.COPYFILE_EXCL); } catch (e) { if (e.code !== 'ENOENT' && e.code !== 'EEXIST') throw e; }
  E.backups.add(file);
};
P._pushNow = async function () {
  const E = this.eagle; if (!E || !E.write) return { items: 0, folders: false };
  if (E.pushing) { E.again = true; return E.pushing; }
  const run = async () => {
    const rep = { items: 0, renamed: 0, folders: false, skipped: [], backedUp: 0 }; const root = E.dir; const now = nowMs();
    const changed = [], sigs = new Map(); for (const it of this.store.values(ITEMS)) { const sg = itemSig(it); if (E.pushed.get(it.id) !== sg) { changed.push(it); sigs.set(it.id, sg); } }
    const removed = [...E.pushed.keys()].filter(id => !this.store.has(ITEMS, id));
    const fs2 = folderSig(this); const folderChanged = fs2 !== E.fsig;
    if (!changed.length && !removed.length && !folderChanged) return rep;
    const mtimeFile = path.join(root, 'mtime.json'); let mtimes = readJ(mtimeFile); const mtOk = mtimes && typeof mtimes === 'object';
    const patches = []; const newMt = {};
    let nw = 0; const breathe = async () => { if (++nw % 16 === 0) { E.lastOwnWrite = Date.now(); await yieldLoop(); } };   // K57: 每 16 个让出一次事件循环
    const writeItem = async (id, fn) => {
      const infoDir = path.join(root, 'images', id + '.info'); const mf = path.join(infoDir, 'metadata.json'); const cur = await readJA(mf);
      if (!cur) { rep.skipped.push({ id, reason: 'Eagle 里没有这个素材(Pepo 不会往 Eagle 库里新建素材)' }); return false; }
      const renames = []; let out;
      try {
        out = fn(cur, infoDir, renames); await this._backupEagleFileA(mf);
        for (const [a, b] of renames) await fs.promises.rename(a, b);
        out.modificationTime = now; await writeJsonAtomicA(mf, out);
      } catch (e) { for (const [a, b] of renames.reverse()) { try { if (fs.existsSync(b) && !fs.existsSync(a)) fs.renameSync(b, a); } catch (e2) { /* ignore */ } } rep.skipped.push({ id, reason: e.message }); return false; }
      finally { await breathe(); }
      newMt[id] = now; E.selfMt.set(id, now); return true;
    };
    for (const it of changed) {
      if (E.closed || this.closed) break;
      const ok = await writeItem(it.id, (cur, infoDir, renames) => {
        const out = Object.assign({}, cur); let name = it.name;
        if (name !== cur.name) {
          const safe = U.sanitizeFileName(name, cur.name || 'untitled', 120);
          const oldOrig = path.join(infoDir, cur.name + '.' + cur.ext), newOrig = path.join(infoDir, safe + '.' + (cur.ext || it.ext));
          if (safe !== cur.name && fs.existsSync(oldOrig) && !fs.existsSync(newOrig)) {
            renames.push([oldOrig, newOrig]); const oldT = path.join(infoDir, cur.name + '_thumbnail.png'), newT = path.join(infoDir, safe + '_thumbnail.png'); if (fs.existsSync(oldT) && !fs.existsSync(newT)) renames.push([oldT, newT]);
            out.name = safe; rep.renamed++; patches.push([it.id, { name: safe, src: newOrig, origin: newOrig }]);
          } else if (safe === cur.name) out.name = safe; else rep.skipped.push({ id: it.id, reason: '改名未写回(目标文件已存在或原文件缺失),其它修改已写回' });
        }
        out.tags = (it.tags || []).slice(); out.annotation = it.note || ''; out.url = it.url || '';
        if ((it.star || 0) > 0 || 'star' in cur) out.star = it.star || 0;
        if (it.deleted) { out.isDeleted = true; out.deletedTime = it.deleted; out.folders = (it.deletedFrom || []).slice(); } else { out.isDeleted = false; if ('deletedTime' in out) delete out.deletedTime; out.folders = (it.folders || []).slice(); }
        return out;
      });
      if (ok) rep.items++;
    }
    for (const id of removed) { if (E.closed || this.closed) break; await writeItem(id, (cur) => { const out = Object.assign({}, cur, { isDeleted: true }); if (!out.deletedTime) out.deletedTime = now; return out; }); }
    if (folderChanged) {
      const mf = path.join(root, 'metadata.json'); const cur = readJ(mf);
      if (cur) {
        const byId = new Map(); const idx = list => { for (const f of arr(list)) { if (f && f.id) { byId.set(f.id, f); idx(f.children); } } }; idx(cur.folders);
        const build = parent => [...(this.childIdx.get(parent || '') || [])].map(id => this.store.get(FOLDERS, id)).filter(Boolean).sort((a, b) => (a.order || 0) - (b.order || 0)).map(f => {
          const ex = byId.get(f.id);
          const out = Object.assign(ex ? {} : { id: f.id, name: f.name, description: '', children: [], modificationTime: now, tags: [], iconColor: '', password: '', passwordTips: '' }, ex || {});
          if (out.name !== f.name || (out.description || '') !== (f.desc || '') || (out.iconColor || '') !== (f.color || '') || JSON.stringify(out.tags || []) !== JSON.stringify(f.autoTags || [])) out.modificationTime = now;
          out.id = f.id; out.name = f.name; out.description = f.desc || ''; out.iconColor = f.color || ''; out.tags = (f.autoTags || []).slice(); out.children = build(f.id); return out;
        });
        const nf = build(null); this._backupEagleFile(mf); E.lastOwnWrite = Date.now(); writeJsonAtomic(mf, Object.assign({}, cur, { folders: nf, modificationTime: now })); rep.folders = true;
      } else rep.skipped.push({ id: 'metadata.json', reason: '读不出 Eagle 的 metadata.json,文件夹改动未写回' });
    }
    if (Object.keys(newMt).length && mtOk) { this._backupEagleFile(mtimeFile); E.lastOwnWrite = Date.now(); writeJsonAtomic(mtimeFile, Object.assign({}, mtimes, newMt)); }
    E.lastOwnWrite = Date.now(); rep.backedUp = E.backups.size;
    if (patches.length && !this.closed) this._withRw(() => { const ch = patches.filter(([id]) => this.store.has(ITEMS, id)).map(([id, p]) => [ITEMS, id, Object.assign({}, this.store.get(ITEMS, id), p)]); if (ch.length) this.store.commit(ch, { undoable: false, quiet: true }); });
    // K57: 只把这次处理过的素材按"开始时的签名"记为已写回;写回期间用户的新改动签名不同,下一轮(E.again)再写
    const patched = new Set(patches.map(p => p[0]));
    for (const [id, sg] of sigs) { if (!this.store.has(ITEMS, id)) continue; E.pushed.set(id, patched.has(id) ? itemSig(this.store.get(ITEMS, id)) : sg); }
    for (const id of removed) E.pushed.delete(id);
    E.fsig = folderSig(this); E.lastPush = now; this.emit('eagle', { type: 'push', rep }); return rep;
  };
  E.pushing = run().finally(() => { E.pushing = null; if (E.again) { E.again = false; this._schedulePush(); } });
  return E.pushing;
};
P.pushEagleNow = function () { return this._pushNow(); };

module.exports = { scanEagle, eagleRunning, keyOf, eagleSettingsFile, quickInfo };
