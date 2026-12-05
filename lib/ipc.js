'use strict';
// Electron 主进程接线(整合时用):require('./lib/ipc').setup(ipcMain, { registryFile, onEvent })
// 所有通道前缀 lib:,返回 {ok:true,data} 或 {ok:false,error,code}。不依赖 electron,可用假的 ipcMain 测试。
const path = require('path');
const { pathToFileURL } = require('url');
const { LibraryManager } = require('./manager');
require('./index');      // 装上全部 mixin(含 eagle / extras)
const { Library } = require('./library');

// 通道名 -> (mgr, lib, ...args) => 结果。lib 为当前库;库管理类通道只用 mgr。
const MGR = {
  'lib:list': m => m.list(),
  'lib:create': (m, parent, name, o) => libInfo(m.create(parent, name, o)),
  'lib:open': (m, dir, o) => libInfo(m.switchTo(dir, o)),
  'lib:switch': (m, idOrPath, o) => libInfo(m.switchTo(idOrPath, o)),
  'lib:remove': (m, id) => m.remove(id),
  'lib:relocate': (m, id, dir) => m.relocate(id, dir),
  'lib:current': m => { const l = m.current(); return l ? libInfo(l) : null; },
  'lib:importBackup': async (m, zip, parent, o) => { const r = await m.importBackup(zip, parent, o); return Object.assign(libInfo(r.lib), { restored: r.restored.items }); },
  'lib:inspectEagle': (m, dir) => Library.inspectEagle(dir),
  'lib:importEagleAsNew': async (m, eagleDir, parent, name, o) => { const r = await m.importEagleAsNew(eagleDir, parent, name, o); return Object.assign(libInfo(r.lib), { report: r.report }); },
  'lib:scanEagle': (m, o) => require('./eagle_live').scanEagle(o),
  'lib:openEagle': async (m, dir, o) => { o = Object.assign({}, o || {}); const onEvent = setup._onEvent; if (!o.onProgress && onEvent) o.onProgress = p => { try { onEvent({ type: 'eagle', sub: 'extract', phase: (p && p.phase) || p.type || 'extract', done: p && p.done, total: p && p.total, bytes: p && p.bytes, file: p && p.file }); } catch (e) { /* ignore */ } }; const l = await m.openEagle(dir, o); return libInfo(l); },
  'lib:copyItems': (m, srcId, ids, dstId, o) => m.copyItems(srcId, ids, dstId, o),
  'lib:mergeLibrary': (m, srcId, dstId, o) => m.mergeLibrary(srcId, dstId, o),
};
const LIBM = ['counts', 'get', 'getMany', 'search', 'count', 'facets', 'randomItems', 'setStar', 'setLabel', 'setInfo', 'touch', 'clearRecent', 'renameItem', 'previewRename', 'batchRename', 'setExt',
  'importFiles', 'planImport', 'reanalyze', 'setCustomThumb', 'checkLinks', 'relink',
  'getFolder', 'listFolders', 'folderTree', 'folderInfo', 'folderPath', 'createFolder', 'createFolders', 'ensureFolderPath', 'renameFolder', 'updateFolder', 'moveFolder', 'reorderFolders', 'sortFolders', 'deleteFolder', 'addToFolders', 'removeFromFolders', 'setFolders', 'moveToFolder', 'setManualOrder', 'batchRenameFolders', 'quickAccess', 'setQuickAccess',
  'addTags', 'createTags', 'removeTags', 'setTags', 'clearTags', 'copyTags', 'pasteTags', 'renameTag', 'mergeTags', 'deleteTag', 'setTagStar', 'listTags', 'tagCount', 'suggestTags', 'setAiTags', 'clearAiTags', 'listTagGroups', 'createTagGroup', 'updateTagGroup', 'deleteTagGroup', 'addTagsToGroup', 'removeTagsFromGroup',
  'createSmartFolder', 'updateSmartFolder', 'deleteSmartFolder', 'listSmartFolders', 'reorderSmartFolders', 'saveFilter', 'listFilters', 'deleteFilter', 'pushRecentSearch', 'recentSearches',
  'trash', 'restore', 'purge', 'emptyTrash', 'purgeExpiredTrash', 'trashList',
  'findDuplicates', 'searchByImage', 'mergeDuplicates', 'exportItems', 'exportCSV', 'backupToZip', 'metaBackup', 'listMetaBackups', 'fsck',
  'undo', 'redo', 'undoList', 'redoList', 'setSettings', 'renameLibrary',
  'importEagle', 'listAnnotations', 'addAnnotation', 'updateAnnotation', 'removeAnnotation', 'listActions', 'saveAction', 'deleteAction', 'runAction',
  'syncEagle', 'eagleSetWrite', 'eagleStatus', 'pushEagleNow', 'setFolderPassword', 'unlockFolder', 'lockFolder', 'changeFolderPassword', 'removeFolderPassword', 'folderLockInfo', 'listLockedFolders', 'quickSwitch', 'exportPack', 'importPack', 'syncSources', 'folderDescendants'];
function libInfo(l) { const kind = (l.info && l.info.kind === 'eaglepack') ? 'eaglepack' : (l.eagle ? 'eagle' : 'pepo'); return { kind, eagle: l.eagleStatus ? l.eagleStatus() : null, id: l.id, name: l.name, path: l.dir, counts: l.counts(), settings: l.settings, recovery: l.recovery }; }
// 渲染进程用的视图增强:给每个 item 加 file:// 地址(缩略图/原图)
function decorate(x) {
  if (Array.isArray(x)) return x.map(decorate);
  if (x && typeof x === 'object') {
    if (x.thumbPath !== undefined && x.id && 'path' in x) { x.thumbUrl = x.thumbPath ? pathToFileURL(x.thumbPath).href : null; x.fileUrl = x.path ? pathToFileURL(x.path).href : null; }
    for (const k of ['items', 'item']) if (x[k]) decorate(x[k]);
  }
  return x;
}
const LONG = { importFiles: 1, exportItems: 2, backupToZip: 1, findDuplicates: 0, reanalyze: 1, planImport: 1, importEagle: 1, exportPack: 1, importPack: 1, syncSources: 1, mergeDuplicates: null };
function setup(ipcMain, o) {
  o = o || {}; setup._onEvent = o.onEvent; const running = new Map(); let opSeq = 0; const mgr = o.manager || new LibraryManager(o.registryFile); const names = [];
  const wrap = fn => async (_e, ...args) => { try { return { ok: true, data: decorate(await fn(...args)) }; } catch (e) { return { ok: false, error: e.message, code: e.code || 'EFAIL' }; } };
  for (const [ch, fn] of Object.entries(MGR)) { ipcMain.handle(ch, wrap((...a) => fn(mgr, ...a))); names.push(ch); }
  for (const m of LIBM) {
    const ch = 'lib:' + m; ipcMain.handle(ch, wrap(async (...a) => {
      const lib = mgr.current(); if (!lib) throw Object.assign(new Error('没有打开的素材库'), { code: 'ENOLIB' });
      // 长任务:渲染进程传 opts.opId,进度以 'progress' 事件转发,可用 lib:cancel(opId) 取消(函数不能跨 IPC,所以在这里注入)
      const pi = LONG[m]; if (pi != null) {
        const opts = Object.assign({}, a[pi] || {}); const opId = opts.opId || ('op' + (++opSeq)); const ac = new AbortController(); running.set(opId, ac);
        opts.signal = ac.signal; delete opts.duplicate_cb; opts.onProgress = p => { if (o.onEvent) { try { o.onEvent({ libId: lib.id, type: 'progress', op: m, opId, progress: p }); } catch (e) { /* ignore */ } } };
        a[pi] = opts; try { return await lib[m](...a); } finally { running.delete(opId); }
      }
      return lib[m](...a);
    })); names.push(ch);
  }
  ipcMain.handle('lib:cancel', wrap(opId => { const ac = running.get(opId); if (ac) ac.abort(); return !!ac; })); names.push('lib:cancel');
  // 事件转发:当前库的 change 事件 -> webContents.send('lib:event', ...)
  const hook = lib => { if (lib.__ipcHooked) return; lib.__ipcHooked = true; lib.on('change', ev => { if (o.onEvent) { try { o.onEvent(Object.assign({ libId: lib.id }, ev)); } catch (e) { /* ignore */ } } }); };
  const hook0 = hook; const hookE = lib => { hook0(lib); if (lib.__ipcHookedE) return; lib.__ipcHookedE = true; lib.on('eagle', ev => { if (o.onEvent) { try { const { type, ...rest } = ev; o.onEvent(Object.assign({ libId: lib.id, type: 'eagle', sub: type }, rest)); } catch (e) { /* ignore */ } } }); };
  const origOE = mgr.openEagle.bind(mgr); mgr.openEagle = async (...a) => { const l = await origOE(...a); hookE(l); return l; };
  const origOpen = mgr.open.bind(mgr); mgr.open = (...a) => { const l = origOpen(...a); hookE(l); return l; };
  const origCreate = mgr.create.bind(mgr); mgr.create = (...a) => { const l = origCreate(...a); hook(l); return l; };
  return { manager: mgr, channels: names };
}
module.exports = { setup, MGR, LIBM };
