'use strict';
/* Pepo · 选盘/共享盘旁路索引宿主（主进程）
 * IPC fi:* ；CLIP 复用 smart_search_host.run（同一 worker，libId=folder_<rootId>）
 * 方案: /workspace/viewer/SHARE_DRIVE_SEARCH.md
 */
const path = require('path');
const fs = require('fs');
const { pathToFileURL } = require('url');
const { FolderIndex, normPath, isUnc, pathId, CLIP_EXT } = require('./folder_index');

function init(ctx) {
  const { ipcMain, dialog, getWin, openPathsAsync, userData, log, ssHost } = ctx;
  const L = (...a) => { try { log('[folder]', ...a); } catch (e) { /* */ } };
  if (process.env.PEPO_FOLDER === '0') { L('disabled PEPO_FOLDER=0'); return null; }

  const stateFile = path.join(userData, 'folder_index.json');
  const cacheDir = path.join(userData, 'folder_index_cache');
  let prefs = { autoScan: true, maxDepth: 12, clipAuto: false };
  let ix = new FolderIndex();
  let scanning = false, clipProg = null, lastErr = '';

  function load() {
    try {
      const j = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
      if (j.prefs) Object.assign(prefs, j.prefs);
      ix = FolderIndex.fromJSON(j);
      for (const r of ix.listRoots()) loadCache(r.id);
    } catch (e) { /* 首次 */ }
  }
  function save() {
    try {
      fs.mkdirSync(userData, { recursive: true });
      fs.writeFileSync(stateFile, JSON.stringify({ prefs, roots: ix.listRoots(), saved: Date.now() }, null, 2));
    } catch (e) { L('save', e.message); }
  }
  function cachePath(id) { return path.join(cacheDir, id + '.json'); }
  function loadCache(id) {
    try {
      const j = JSON.parse(fs.readFileSync(cachePath(id), 'utf8'));
      if (Array.isArray(j.entries)) ix.setEntries(id, j.entries);
    } catch (e) { /* 无缓存 */ }
  }
  function saveCache(id) {
    try {
      fs.mkdirSync(cacheDir, { recursive: true });
      const ents = ix.byRoot.get(id) || [];
      fs.writeFileSync(cachePath(id), JSON.stringify({ rootId: id, n: ents.length, saved: Date.now(), entries: ents }));
    } catch (e) { L('cache', e.message); }
  }
  function emit(op, p) {
    try {
      const w = getWin && getWin();
      if (w && !w.isDestroyed()) w.webContents.send('lib:event', { type: 'progress', op, progress: p });
    } catch (e) { /* */ }
  }

  load();

  const ok = fn => async (_e, ...a) => {
    try { return { ok: true, data: await fn(...a) }; }
    catch (e) { lastErr = e && e.message || String(e); return { ok: false, error: lastErr, code: e && e.code || 'EFAIL' }; }
  };

  function decorate(it, score) {
    const o = Object.assign({}, it);
    if (score != null) o.score = Math.round(score * 1e4) / 1e4;
    try { o.fileUrl = pathToFileURL(it.path).href; } catch (e) { o.fileUrl = null; }
    o.thumbUrl = o.fileUrl; // 骨架：原图当缩略（后续可加本机 thumb 缓存）
    return o;
  }

  async function pickDir() {
    const w = getWin && getWin();
    const r = await dialog.showOpenDialog(w || undefined, {
      title: '添加要索引的文件夹（不入库，支持网络盘）',
      properties: ['openDirectory'],
    });
    if (r.canceled || !r.filePaths.length) return null;
    return r.filePaths[0];
  }

  async function addPath(p, o) {
    o = o || {};
    const n = normPath(p);
    if (!n) throw Object.assign(new Error('路径为空'), { code: 'EBADPATH' });
    // 已存在同路径
    for (const r of ix.listRoots()) if (normPath(r.path) === n) return { root: r, existed: true };
    const meta = ix.addRootMeta({ path: n, label: o.label });
    save();
    if (prefs.autoScan !== false) await rescan(meta.id);
    return { root: ix.getRoot(meta.id), existed: false };
  }

  async function rescan(rootId) {
    scanning = true;
    emit('folderIndex', { running: true, rootId: rootId || null, phase: 'scan' });
    try {
      const ids = rootId ? [rootId] : ix.listRoots().map(r => r.id);
      const out = [];
      for (const id of ids) {
        emit('folderIndex', { running: true, rootId: id, phase: 'scan' });
        const r = ix.scan(id, { maxDepth: prefs.maxDepth });
        if (!r.kept) saveCache(id);
        out.push(r);
        L('scan', id, r.count, r.ms + 'ms', r.kept ? 'kept-offline' : '', (r.errors && r.errors[0]) || '');
      }
      save();
      return { results: out, roots: ix.listRoots() };
    } finally {
      scanning = false;
      emit('folderIndex', { running: false, roots: ix.listRoots() });
    }
  }

  function folderLibId(rootId) { return 'folder_' + String(rootId).replace(/[^\w.-]/g, '_'); }

  async function clipSync(rootId) {
    if (!ssHost || typeof ssHost.run !== 'function') throw Object.assign(new Error('智能搜图宿主不可用'), { code: 'ENOSS' });
    const ids = rootId ? [rootId] : ix.listRoots().map(r => r.id);
    const summary = [];
    for (const id of ids) {
      const items = ix.clipCandidates([id]);
      clipProg = { running: true, rootId: id, done: 0, total: items.length };
      emit('folderClip', clipProg);
      try {
        const r = await ssHost.run({ op: 'sync', libId: folderLibId(id), items });
        summary.push({ rootId: id, n: items.length, result: r });
      } catch (e) {
        if (e && e.code === 'ENOMODEL') throw e;
        L('clipSync', id, e.message);
        summary.push({ rootId: id, error: e.message });
      }
    }
    clipProg = { running: false };
    emit('folderClip', clipProg);
    return { summary };
  }

  function cutHits(hits, kind) {
    try { return require('./smart_search_host').cutHits(hits, kind); }
    catch (e) { return hits; }
  }

  async function clipText(q, o) {
    o = o || {};
    if (!ssHost || typeof ssHost.run !== 'function') throw Object.assign(new Error('智能搜图宿主不可用'), { code: 'ENOSS' });
    const rootIds = o.rootIds || ix.listRoots().map(r => r.id);
    const all = [];
    let ms = 0, indexed = 0;
    for (const id of rootIds) {
      const r = await ssHost.run({ op: 'text', libId: folderLibId(id), q: String(q || ''), k: o.k || 100, cand: null });
      ms += r.ms || 0; indexed += r.indexed || 0;
      for (const h of (r.hits || [])) all.push(Object.assign({ rootId: id }, h));
    }
    all.sort((a, b) => b.score - a.score);
    const hits = o.raw ? all : cutHits(all.slice(0, o.k || 100), 'text');
    const items = hits.map(h => {
      const it = ix.byId.get(h.id); return it ? decorate(it, h.score) : null;
    }).filter(Boolean);
    return { items, total: items.length, ms, indexed, top: hits[0] && hits[0].score || 0 };
  }

  async function clipImage(src, o) {
    o = o || {}; src = src || {};
    if (!ssHost || typeof ssHost.run !== 'function') throw Object.assign(new Error('智能搜图宿主不可用'), { code: 'ENOSS' });
    let s = {};
    if (src.path) {
      if (!fs.existsSync(src.path)) throw new Error('文件不存在');
      s = { file: src.path };
    } else if (src.id) {
      const it = ix.byId.get(src.id);
      if (!it) throw new Error('索引中无此文件');
      s = { id: it.id, file: it.path };
    } else throw new Error('缺少参考图');
    const rootIds = o.rootIds || ix.listRoots().map(r => r.id);
    const all = [];
    let ms = 0, indexed = 0;
    const ex = s.id ? new Set([s.id]) : null;
    for (const id of rootIds) {
      const r = await ssHost.run({ op: 'image', libId: folderLibId(id), src: s, k: o.k || 100, cand: null });
      ms += r.ms || 0; indexed += r.indexed || 0;
      for (const h of (r.hits || [])) {
        if (ex && ex.has(h.id)) continue;
        all.push(Object.assign({ rootId: id }, h));
      }
    }
    all.sort((a, b) => b.score - a.score);
    const hits = o.raw ? all : cutHits(all.slice(0, o.k || 100), 'image');
    const items = hits.map(h => {
      const it = ix.byId.get(h.id); return it ? decorate(it, h.score) : null;
    }).filter(Boolean);
    return { items, total: items.length, ms, indexed, top: hits[0] && hits[0].score || 0 };
  }

  ipcMain.handle('fi:status', ok(async () => ({
    prefs, roots: ix.listRoots(), scanning, clipProg, lastError: lastErr,
    clip: !!(ssHost && ssHost.run),
    totalFiles: ix.listRoots().reduce((a, r) => a + (r.fileCount || 0), 0),
  })));
  ipcMain.handle('fi:listRoots', ok(async () => ix.listRoots()));
  ipcMain.handle('fi:addRoot', ok(async () => {
    const p = await pickDir();
    if (!p) return { canceled: true };
    return addPath(p);
  }));
  ipcMain.handle('fi:addRootPath', ok(async (p, o) => addPath(p, o || {})));
  ipcMain.handle('fi:removeRoot', ok(async (id, o) => {
    o = o || {};
    const r = ix.removeRoot(id);
    try { fs.unlinkSync(cachePath(id)); } catch (e) { /* */ }
    if (o.wipeClip && ssHost && ssHost.run) {
      // 骨架：下次 sync 会按内容指纹对齐；完整 wipe 可删 foldersearch 目录
      try {
        const dir = path.join(userData, 'smartsearch', folderLibId(id));
        fs.rmSync(dir, { recursive: true, force: true });
      } catch (e) { /* */ }
    }
    save();
    return r;
  }));
  ipcMain.handle('fi:rescan', ok(async id => rescan(id || null)));
  ipcMain.handle('fi:search', ok(async (q, o) => {
    const r = ix.search(q, o || {});
    return {
      items: r.items.map(it => decorate(it)),
      total: r.total,
      ms: r.ms,
      es: r.es,
    };
  }));
  ipcMain.handle('fi:clipSync', ok(async id => clipSync(id || null)));
  ipcMain.handle('fi:clipText', ok(async (q, o) => clipText(q, o)));
  ipcMain.handle('fi:clipImage', ok(async (src, o) => clipImage(src, o)));
  ipcMain.handle('fi:open', ok(async paths => {
    const ps = [].concat(paths || []).filter(Boolean);
    if (!ps.length) return { opened: 0 };
    if (typeof openPathsAsync === 'function') await openPathsAsync(ps);
    else throw new Error('openPathsAsync 不可用');
    return { opened: ps.length };
  }));
  ipcMain.handle('fi:setPrefs', ok(async p => {
    p = p || {};
    for (const k of ['autoScan', 'maxDepth', 'clipAuto']) if (k in p) prefs[k] = p[k];
    save();
    return prefs;
  }));

  // 启动后若有根且缓存为空，后台扫一次
  setTimeout(() => {
    if (!prefs.autoScan) return;
    for (const r of ix.listRoots()) {
      if (!(ix.byRoot.get(r.id) || []).length) rescan(r.id).catch(e => L('autoscan', e.message));
    }
  }, process.env.PEPO_LOWSPEC_ON === '1' ? 30000 : 5000);

  function stop() { /* 无长期子进程 */ }
  return { stop, index: ix, rescan, addPath };
}

module.exports = { init };
