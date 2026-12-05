'use strict';
/**
 * Pepo L14 · 外部文件夹 ↔ 素材库同步宿主（主进程）
 * IPC fs:* ；监视目录可配置、持久化；增删改 → 入库 / 重新分析 / 标缺失。
 * 独立于 P0 / Codex；PEPO_FSYNC=0 关闭。
 */
const path = require('path');
const fs = require('fs');
const { FolderSyncWatcher, under, norm } = require('./folder_sync');

function init(ctx) {
  const { ipcMain, dialog, getWin, userData, log, mgr } = ctx;
  if (process.env.PEPO_FSYNC === '0') {
    try { log('[fsync] disabled PEPO_FSYNC=0'); } catch (e) { /* */ }
    return null;
  }
  const L = (...a) => { try { log('[fsync]', ...a); } catch (e) { /* */ } };

  const stateFile = path.join(userData, 'folder_sync.json');
  let prefs = {
    enabled: true,
    intervalMs: 2800,
    stabilizeMs: 900,
    mode: 'link',            // 默认识别引用（与 L13/L14 搭配）
    mirrorFolders: true,
    autoImport: true,        // 新增自动入库
    reanalyzeOnChange: true, // 改动重新分析缩略图
    markMissingOnDelete: true,
    recursive: true,
  };
  let lastErr = '';
  let syncing = false;
  let lastSync = null;
  const watch = new FolderSyncWatcher({
    intervalMs: prefs.intervalMs,
    stabilizeMs: prefs.stabilizeMs,
  });

  function load() {
    try {
      const j = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
      if (j.prefs) Object.assign(prefs, j.prefs);
      watch.opts.intervalMs = prefs.intervalMs || 2800;
      watch.opts.stabilizeMs = prefs.stabilizeMs || 900;
      for (const r of (j.roots || [])) {
        try {
          if (!r || !r.path || !fs.existsSync(r.path)) continue;
          watch.addRoot(r.path, {
            label: r.label,
            folderId: r.folderId || null,
            mode: r.mode || prefs.mode,
            mirrorFolders: r.mirrorFolders != null ? r.mirrorFolders : prefs.mirrorFolders,
            recursive: r.recursive != null ? r.recursive : prefs.recursive,
            enabled: prefs.enabled && (r.enabled !== false),
          });
        } catch (e) { L('load root', r && r.path, e.message); }
      }
    } catch (e) { /* 首次 */ }
  }

  function save() {
    try {
      fs.mkdirSync(userData, { recursive: true });
      fs.writeFileSync(stateFile, JSON.stringify({
        prefs,
        roots: watch.list().map(r => ({
          id: r.id, path: r.path, label: r.label, folderId: r.folderId,
          mode: r.mode, mirrorFolders: r.mirrorFolders, recursive: r.recursive, enabled: r.enabled,
        })),
        saved: Date.now(),
      }, null, 2));
    } catch (e) { L('save', e.message); }
  }

  function emit(type, payload) {
    try {
      const w = getWin && getWin();
      if (w && !w.isDestroyed()) w.webContents.send('fsync:event', Object.assign({ type }, payload || {}));
      // 也走 lib:event，方便素材库 UI 统一订阅
      if (w && !w.isDestroyed()) w.webContents.send('lib:event', Object.assign({ type: 'fsync', sub: type }, payload || {}));
    } catch (e) { /* */ }
  }

  function curLib() {
    if (!mgr) return null;
    try { return mgr.current(); } catch (e) { return null; }
  }

  function findItemsByPath(lib, filePath) {
    const fp = norm(filePath);
    const out = [];
    if (!lib || !fp) return out;
    for (const it of lib.store.values(require('./library').ITEMS)) {
      if (it.deleted) continue;
      const src = it.storage === 'link' ? it.src : null;
      const origin = it.origin || null;
      if ((src && norm(src) === fp) || (origin && norm(origin) === fp)) out.push(it);
    }
    return out;
  }

  async function applyChange(ev) {
    if (!prefs.enabled || !prefs.autoImport) {
      emit('change', { root: ev.root, skipped: true, reason: 'disabled' });
      return null;
    }
    const lib = curLib();
    if (!lib) {
      emit('change', { root: ev.root, skipped: true, reason: 'nolib' });
      return null;
    }
    if (syncing) {
      // 合并到下次；简单丢弃细节，靠后续全量 syncNow
      emit('busy', { root: ev.root });
      return null;
    }
    syncing = true;
    const rep = {
      root: ev.root, id: ev.id,
      added: [], updated: [], missing: [], failed: [],
    };
    try {
      const mode = ev.mode || prefs.mode || 'link';
      const mirror = ev.mirrorFolders != null ? ev.mirrorFolders : prefs.mirrorFolders;
      const folderId = ev.folderId || null;

      if (ev.added && ev.added.length) {
        const paths = ev.added.map(f => f.path);
        try {
          const r = await lib.importFiles(paths, {
            mode, duplicate: 'skip', recursive: false,
            mirrorFolders: false, folder: folderId || undefined,
          });
          rep.added = (r.added || []).slice();
          if (r.failed && r.failed.length) rep.failed = rep.failed.concat(r.failed);
          L('import', paths.length, '→', rep.added.length, 'in', ev.root);
        } catch (e) {
          rep.failed.push({ error: e.message });
          L('import fail', e.message);
        }
      }

      if (prefs.reanalyzeOnChange && ev.changed && ev.changed.length) {
        const ids = [];
        for (const f of ev.changed) {
          for (const it of findItemsByPath(lib, f.path)) ids.push(it.id);
        }
        const uniq = [...new Set(ids)];
        if (uniq.length) {
          try {
            await lib.reanalyze(uniq);
            rep.updated = uniq;
            L('reanalyze', uniq.length);
          } catch (e) {
            rep.failed.push({ error: e.message });
          }
        }
      }

      if (prefs.markMissingOnDelete && ev.removed && ev.removed.length) {
        const ids = [];
        for (const f of ev.removed) {
          for (const it of findItemsByPath(lib, f.path)) ids.push(it.id);
        }
        const uniq = [...new Set(ids)];
        if (uniq.length && lib.checkLinks) {
          try {
            const chk = lib.checkLinks(uniq);
            rep.missing = chk.missing || uniq;
            L('missing', rep.missing.length);
          } catch (e) {
            rep.failed.push({ error: e.message });
          }
        }
      }

      lastSync = Object.assign({ at: Date.now() }, rep);
      emit('synced', rep);
      return rep;
    } finally {
      syncing = false;
    }
  }

  async function syncRoot(rootId, o) {
    o = o || {};
    const lib = curLib();
    if (!lib) throw Object.assign(new Error('没有打开的素材库'), { code: 'ENOLIB' });
    const roots = rootId
      ? [watch.get(rootId)].filter(Boolean)
      : watch.list().filter(r => r.enabled);
    if (!roots.length) return { roots: 0, added: [], updated: [], missing: [], failed: [] };

    if (syncing) throw Object.assign(new Error('同步进行中'), { code: 'EBUSY' });
    syncing = true;
    const total = { roots: roots.length, added: [], updated: [], missing: [], failed: [], reports: [] };
    try {
      for (const r of roots) {
        emit('progress', { running: true, rootId: r.id, path: r.path, phase: 'sync' });
        try {
          const rep = await lib.syncSources([r.path], {
            mode: r.mode || prefs.mode || 'link',
            mirrorFolders: r.mirrorFolders != null ? r.mirrorFolders : prefs.mirrorFolders,
            folder: r.folderId || undefined,
            recursive: r.recursive !== false,
            reanalyze: prefs.reanalyzeOnChange !== false,
            scopeDirs: true,
          });
          total.added = total.added.concat(rep.added || []);
          total.updated = total.updated.concat(rep.updated || []);
          total.missing = total.missing.concat(rep.missing || []);
          if (rep.failed) total.failed = total.failed.concat(rep.failed);
          total.reports.push(Object.assign({ rootId: r.id, path: r.path }, rep));
          // 刷新监视器 seen，避免刚同步完又当「新增」
          try { watch.scanNow(r.id); } catch (e) { /* */ }
        } catch (e) {
          total.failed.push({ path: r.path, error: e.message });
          L('syncRoot', r.path, e.message);
        }
      }
      lastSync = Object.assign({ at: Date.now() }, total);
      emit('synced', total);
      return total;
    } finally {
      syncing = false;
      emit('progress', { running: false });
    }
  }

  watch.on('change', ev => {
    applyChange(ev).catch(e => { lastErr = e.message; L('apply', e.message); emit('error', { error: e.message }); });
  });
  watch.on('error', ev => { lastErr = ev.error || ''; emit('error', ev); });

  load();

  const ok = fn => async (_e, ...a) => {
    try { return { ok: true, data: await fn(...a) }; }
    catch (e) { lastErr = e && e.message || String(e); return { ok: false, error: lastErr, code: e && e.code || 'EFAIL' }; }
  };

  async function pickDir() {
    const w = getWin && getWin();
    const r = await dialog.showOpenDialog(w || undefined, {
      title: '选择要监视并同步到素材库的文件夹',
      properties: ['openDirectory'],
    });
    if (r.canceled || !r.filePaths.length) return null;
    return r.filePaths[0];
  }

  async function addPath(p, o) {
    o = o || {};
    const n = norm(p);
    if (!n) throw Object.assign(new Error('路径为空'), { code: 'EBADPATH' });
    for (const r of watch.list()) if (norm(r.path) === n) return { root: r, existed: true };
    const id = watch.addRoot(n, {
      label: o.label,
      folderId: o.folderId || null,
      mode: o.mode || prefs.mode,
      mirrorFolders: o.mirrorFolders != null ? o.mirrorFolders : prefs.mirrorFolders,
      recursive: o.recursive != null ? o.recursive : prefs.recursive,
      enabled: prefs.enabled,
    });
    save();
    let sync = null;
    if (o.sync !== false && prefs.autoImport) {
      try { sync = await syncRoot(id); } catch (e) { L('initial sync', e.message); }
    }
    emit('roots', { roots: watch.list() });
    return { root: watch.get(id), existed: false, sync };
  }

  ipcMain.handle('fsync:status', ok(async () => ({
    prefs,
    roots: watch.list(),
    syncing,
    lastSync,
    lastError: lastErr,
    enabled: prefs.enabled,
  })));
  ipcMain.handle('fsync:listRoots', ok(async () => watch.list()));
  ipcMain.handle('fsync:addRoot', ok(async o => {
    const p = await pickDir();
    if (!p) return { canceled: true };
    return addPath(p, o || {});
  }));
  ipcMain.handle('fsync:addRootPath', ok(async (p, o) => addPath(p, o || {})));
  ipcMain.handle('fsync:removeRoot', ok(async id => {
    watch.removeRoot(id);
    save();
    emit('roots', { roots: watch.list() });
    return true;
  }));
  ipcMain.handle('fsync:updateRoot', ok(async (id, patch) => {
    const r = watch.updateRoot(id, patch || {});
    if (!r) throw Object.assign(new Error('监视目录不存在'), { code: 'ENOENT' });
    save();
    emit('roots', { roots: watch.list() });
    return r;
  }));
  ipcMain.handle('fsync:setPrefs', ok(async p => {
    p = p || {};
    const keys = ['enabled', 'intervalMs', 'stabilizeMs', 'mode', 'mirrorFolders', 'autoImport', 'reanalyzeOnChange', 'markMissingOnDelete', 'recursive'];
    for (const k of keys) if (p[k] !== undefined) prefs[k] = p[k];
    if (typeof prefs.intervalMs === 'number' && prefs.intervalMs >= 800) watch.opts.intervalMs = prefs.intervalMs;
    if (typeof prefs.stabilizeMs === 'number' && prefs.stabilizeMs >= 200) watch.opts.stabilizeMs = prefs.stabilizeMs;
    // 全局关：停轮询/fs.watch；全局开：恢复所有已配置根的监视
    if (!prefs.enabled) watch.stop();
    else for (const r of watch.list()) watch.updateRoot(r.id, { enabled: true });
    save();
    emit('prefs', { prefs });
    return prefs;
  }));
  ipcMain.handle('fsync:syncNow', ok(async (id, o) => syncRoot(id || null, o || {})));
  ipcMain.handle('fsync:pickDir', ok(async () => pickDir()));

  // 启动后若已有监视根且开启自动入库，延迟做一次全量对齐（避免启动卡顿）
  try {
    if (prefs.enabled && prefs.autoImport && watch.list().length) {
      setTimeout(() => { syncRoot(null).catch(e => L('boot sync', e.message)); }, process.env.PEPO_LOWSPEC_ON === '1' ? 30000 : 3500);
    }
  } catch (e) { /* */ }

  return {
    stop() { try { watch.stop(); } catch (e) { /* */ } },
    watch,
    syncNow: syncRoot,
    prefs: () => prefs,
  };
}

module.exports = { init };
