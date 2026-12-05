'use strict';
/** P0-3~7 主进程接线骨架:槽位/旗标/导出预设为纯函数 IPC;监视目录轮询。PEPO_P0=0 关闭。 */
const path = require('path');
const slots = require('./slots');
const pick = require('./pick_keys');
const exportPresets = require('./export_presets');
const { seedSmartFolders, seedTagGroups } = require('./p0_organize');
const { WatchInbox } = require('./watch_inbox');

function init(ctx) {
  const { ipcMain, dialog, getWin, log, mgr } = ctx;
  const ok = fn => async (_e, ...a) => { try { return { ok: true, data: await fn(...a) }; } catch (e) { return { ok: false, error: e && e.message || String(e), code: e && e.code || 'EFAIL' }; } };

  ipcMain.handle('p0:slotsSuggest', ok(q => slots.suggestTokens(q, 12)));
  ipcMain.handle('p0:slotsParse', ok(q => slots.parseSlotQuery(q)));
  ipcMain.handle('p0:slotsDict', ok(() => slots.SLOTS));
  ipcMain.handle('p0:pickMap', ok(k => pick.mapKey(k)));
  ipcMain.handle('p0:exportList', ok(() => exportPresets.listPresets()));
  ipcMain.handle('p0:exportValidate', ok((w, h, id) => exportPresets.validateSize(w, h, exportPresets.getPreset(id))));
  ipcMain.handle('p0:seedOrganize', ok(() => ({ smart: seedSmartFolders(), tagGroups: seedTagGroups() })));

  // 一键种「待审」等智能夹/标签组(幂等:同名跳过)
  ipcMain.handle('p0:applySeeds', ok(() => {
    if (!mgr) throw Object.assign(new Error('素材库未就绪'), { code: 'ENOLIB' });
    const lib = mgr.current(); if (!lib) throw Object.assign(new Error('没有打开的素材库'), { code: 'ENOLIB' });
    const r = { smart: 0, tagGroups: 0 };
    const existingSmart = new Set((lib.listSmartFolders && lib.listSmartFolders() || []).map(s => s.name));
    for (const s of seedSmartFolders()) {
      if (existingSmart.has(s.name)) continue;
      try { lib.createSmartFolder(s.name, { match: s.match, rules: s.rules }); r.smart++; } catch (e) { log && log('p0 seed smart', e.message); }
    }
    const existingG = new Set((lib.listTagGroups && lib.listTagGroups() || []).map(g => g.name));
    for (const g of seedTagGroups()) {
      if (existingG.has(g.name)) continue;
      try {
        const ng = lib.createTagGroup(g.name, {});
        if (g.tags && g.tags.length && lib.addTagsToGroup) lib.addTagsToGroup(ng.id, g.tags);
        r.tagGroups++;
      } catch (e) { log && log('p0 seed tagGroup', e.message); }
    }
    return r;
  }));

  const watch = new WatchInbox({ intervalMs: 3000 });
  const send = (type, payload) => { const w = getWin && getWin(); if (w && !w.isDestroyed()) try { w.webContents.send('p0:event', Object.assign({ type }, payload)); } catch (e) {} };
  watch.on('new', ev => {
    send('watch-new', ev);
    // 骨架:若库已开,给新文件打「待审」标签的路径留给 UI 确认后 import+tag;此处只通知
    log && log('p0 watch new', ev.files.length, 'in', ev.root);
  });
  watch.on('error', ev => send('watch-error', ev));

  ipcMain.handle('p0:watchList', ok(() => watch.list()));
  ipcMain.handle('p0:watchAdd', ok(async () => {
    const w = getWin && getWin();
    const r = await dialog.showOpenDialog(w, { title: '选择渲染输出目录(新图将提示入「待审」)', properties: ['openDirectory'] });
    if (r.canceled || !r.filePaths[0]) return null;
    const id = watch.addRoot(r.filePaths[0], path.basename(r.filePaths[0]));
    return watch.list().find(x => x.id === id) || { id };
  }));
  ipcMain.handle('p0:watchAddPath', ok(p => { const id = watch.addRoot(p); return watch.list().find(x => x.id === id); }));
  ipcMain.handle('p0:watchRemove', ok(id => { watch.removeRoot(id); return true; }));

  return {
    stop() { try { watch.stop(); } catch (e) {} },
    watch
  };
}

module.exports = { init };
