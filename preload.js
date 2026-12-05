'use strict';
const { contextBridge, ipcRenderer, webUtils } = require('electron');
/* motion-K52 低配模式 + 卡顿看门狗(渲染端):回应主进程心跳,带上最近几步操作;长任务 >2 s 记日志 */
const __k52 = (() => {
  const ops = []; let inv = '', low = null;
  const op = l => { try { const s = String(l).slice(0, 140), c = s.split(' ')[0]; const same = ops.filter(o => o[0].split(' ')[0] === c); if (same.length >= 2) ops.splice(ops.indexOf(same[0]), 1); ops.push([s, Date.now()]); if (ops.length > 6) ops.shift(); } catch (e) { /* */ } };   // 同类操作最多留 2 条,别让缩略图刷掉“看图/解码”
  try { const oi = ipcRenderer.invoke.bind(ipcRenderer); ipcRenderer.invoke = (ch, ...a) => { inv = ch; return oi(ch, ...a); }; } catch (e) { /* */ }
  const ctx = () => { try { const d = document, c = d.documentElement; return [d.title.slice(0, 80), c.classList.contains('pl-open') ? '素材库' : '', d.visibilityState].filter(Boolean).join(' · '); } catch (e) { return ''; } };
  const rel = () => { const n = Date.now(); return ops.map(o => [o[0], n - o[1]]).reverse(); };
  ipcRenderer.on('pepo:hb', (_e, s) => { try { ipcRenderer.send('pepo:hb', s, rel(), inv, ctx()); } catch (e) { /* */ } });
  try {
    new PerformanceObserver(l => { for (const e of l.getEntries()) if (e.duration >= 2000) { try { ipcRenderer.send('pepo:hanglog', { kind: '长任务', ms: Math.round(e.duration), ago: Math.round(performance.now() - e.startTime - e.duration), ops: rel().map(o => o[0] + ' @' + (o[1] / 1000).toFixed(1) + 's').join(' | '), lastInvoke: inv, ctx: ctx() }); } catch (x) { /* */ } } }).observe({ entryTypes: ['longtask'] });
  } catch (e) { /* */ }
  return {
    op,
    low: () => { if (!low) { try { low = ipcRenderer.sendSync('pepo:lowspec'); } catch (e) { low = { on: false }; } } return low; },
    onLow: cb => { if (typeof cb === 'function') ipcRenderer.on('pepo:lowspec', (_e, s) => { low = s; try { cb(s); } catch (e) { /* */ } }); },
  };
})();
contextBridge.exposeInMainWorld('pepoWin', { wco: (process.platform === 'win32' || process.platform === 'linux') && process.env.PEPO_WCO === '1' && process.env.PEPO_NATIVE_FRAME !== '1', platform: process.platform, mica: process.env.PEPO_MICA_ON === '1', setOverlay: o => ipcRenderer.send('win:overlay', o), lowSpec: () => __k52.low(), onLowSpec: cb => __k52.onLow(cb), op: l => __k52.op(l) });
/* K.69 诊断包 */
try { contextBridge.exposeInMainWorld('pepoDiag', { export: () => ipcRenderer.invoke('diag:export'), dir: () => ipcRenderer.invoke('diag:dir') }); } catch (e) { /* */ }
/* K.71 视频转换 */
try { contextBridge.exposeInMainWorld('pepoVT', { available: () => ipcRenderer.invoke('vt:available'), prepare: p => ipcRenderer.invoke('vt:prepare', p), poster: p => ipcRenderer.invoke('vt:poster', p), cancel: p => ipcRenderer.invoke('vt:cancel', p), onProgress: cb => { const f = (e, ev) => cb(ev); ipcRenderer.on('vt:progress', f); return () => ipcRenderer.removeListener('vt:progress', f); } }); } catch (e) { /* */ }
/* 1.5.24 从链接下载视频 */
try { contextBridge.exposeInMainWorld('pepoUrlDl', { parse: t => ipcRenderer.invoke('urldl:parse', t), cancelParse: () => ipcRenderer.invoke('urldl:cancelParse'), download: (tk, opt, o) => ipcRenderer.invoke('urldl:download', tk, opt, o), cancel: id => ipcRenderer.invoke('urldl:cancel', id), clipboard: () => ipcRenderer.invoke('urldl:clipboard'), login: s => ipcRenderer.invoke('urldl:login', s), logout: () => ipcRenderer.invoke('urldl:logout'), info: () => ipcRenderer.invoke('urldl:info'), openUrl: u => ipcRenderer.invoke('urldl:openUrl', u), onEvent: cb => { const f = (_e, ev) => { try { cb(ev); } catch (x) { /* */ } }; ipcRenderer.on('urldl:event', f); return () => ipcRenderer.removeListener('urldl:event', f); } }); } catch (e) { /* */ }
/* K.70 迁移旧素材库 */
try { contextBridge.exposeInMainWorld('pepoMigrate', { detect: d => ipcRenderer.invoke('mig:detect', d), preview: (d, o) => ipcRenderer.invoke('mig:preview', d, o), run: (d, o) => ipcRenderer.invoke('mig:run', d, o), cancel: id => ipcRenderer.invoke('mig:cancel', id), onProgress: cb => { const f = (e, ev) => cb(ev); ipcRenderer.on('mig:progress', f); return () => ipcRenderer.removeListener('mig:progress', f); } }); } catch (e) { /* */ }
/* K.72 AI 模型按需下载 */
try { contextBridge.exposeInMainWorld('pepoTool', { info: f => ipcRenderer.invoke('pt:info', f), listDir: d => ipcRenderer.invoke('pt:listDir', d), probe: f => ipcRenderer.invoke('pt:probe', f), video: o => ipcRenderer.invoke('pt:video', o), mergeVideos: o => ipcRenderer.invoke('pt:mergeVideos', o), cancel: id => ipcRenderer.invoke('pt:cancel', id), outDir: (s, d) => ipcRenderer.invoke('pt:outDir', s, d), write: o => ipcRenderer.invoke('pt:write', o), pickDir: () => ipcRenderer.invoke('pt:pickDir'), pickFiles: () => ipcRenderer.invoke('pt:pickFiles'), reveal: p => ipcRenderer.invoke('pt:reveal', p), available: () => ipcRenderer.invoke('pt:available'), onProgress: cb => { const f = (_e, ev) => { try { cb(ev); } catch (x) { /* */ } }; ipcRenderer.on('pt:progress', f); return () => ipcRenderer.removeListener('pt:progress', f); } }); } catch (e) { /* */ }   /* K.79 工具箱 */
try { contextBridge.exposeInMainWorld('pepoModels', { status: () => ipcRenderer.invoke('models:status'), ensure: g => ipcRenderer.invoke('models:ensure', g), cancel: g => ipcRenderer.invoke('models:cancel', g), setCfg: o => ipcRenderer.invoke('models:setCfg', o), test: () => ipcRenderer.invoke('models:test'), onProgress: cb => { const f = (_e, ev) => { try { cb(ev); } catch (x) { /* */ } }; ipcRenderer.on('models:progress', f); return () => ipcRenderer.removeListener('models:progress', f); } }); } catch (e) { /* */ }
/* K.68 自动更新 */
try { contextBridge.exposeInMainWorld('pepoUpdate', { get: () => ipcRenderer.invoke('update:get'), check: () => ipcRenderer.invoke('update:check'), setCfg: o => ipcRenderer.invoke('update:setCfg', o), restartNow: () => ipcRenderer.invoke('update:restartNow'), booted: () => ipcRenderer.send('update:booted'), onState: cb => { const f = (_e, s) => { try { cb(s); } catch (x) { /* */ } }; ipcRenderer.on('update:state', f); return () => ipcRenderer.removeListener('update:state', f); }, onNotice: cb => { const f = (_e, s) => { try { cb(s); } catch (x) { /* */ } }; ipcRenderer.on('update:notice', f); return () => ipcRenderer.removeListener('update:notice', f); } }); } catch (e) { /* */ }
contextBridge.exposeInMainWorld('viewerHost', {
  onOpen: cb => ipcRenderer.on('viewer:open', (e, res) => cb(res)),
  onMore: cb => ipcRenderer.on('viewer:more', (e, res) => cb(res)),
  openFolderDialog: () => ipcRenderer.invoke('viewer:openFolder'),
  fileSizes: ps => ipcRenderer.invoke('viewer:fileSizes', ps),
  ready: () => ipcRenderer.send('viewer:ready'),
  resolve: paths => ipcRenderer.invoke('viewer:resolve', paths),
  fsList: o => ipcRenderer.invoke('fs:list', o),
  fsStat: ps => ipcRenderer.invoke('fs:stat', ps),
  fsExists: ps => ipcRenderer.invoke('fs:exists', ps),
  fsRename: ops => ipcRenderer.invoke('fs:rename', ops),
  fsSave: o => ipcRenderer.invoke('fs:save', o),
  pickDir: o => ipcRenderer.invoke('fs:pickDir', o || {}),
  asset: n => ipcRenderer.invoke('app:asset', n),
  keyshotPreview: f => ipcRenderer.invoke('keyshot:preview', f),
  dirname: p => ipcRenderer.invoke('fs:dirname', p),
  reveal: p => ipcRenderer.invoke('viewer:reveal', p),
  startDrag: (paths, icon) => ipcRenderer.send('viewer:startDrag', { paths: [].concat(paths || []), icon: icon || '' }),   /* K.61 */
  onDropBlocked: cb => { const f = (_e, r) => { try { cb(r); } catch (x) { /* */ } }; ipcRenderer.on('pepo:dropBlocked', f); return () => ipcRenderer.removeListener('pepo:dropBlocked', f); },   /* K.66 */
  copyFiles: (paths, png) => ipcRenderer.invoke('viewer:copyFiles', { paths: [].concat(paths || []), png: png || '' }),   /* K.65 */
  onDragDone: cb => { const f = () => { try { cb(); } catch (x) { /* */ } }; ipcRenderer.on('pepo:dragDone', f); return () => ipcRenderer.removeListener('pepo:dragDone', f); },   /* K.65 */
  videoTmpFrame: o => ipcRenderer.invoke('video:tmpFrame', o),
  hqResizeProbe: o => ipcRenderer.invoke('hqresize:probe', o), hqResizeRun: o => ipcRenderer.invoke('hqresize:run', o), hqResizePickDir: () => ipcRenderer.invoke('hqresize:pickDir'),
  sendToList: force => ipcRenderer.invoke('sendto:list', !!force),
  sendTo: (app, paths) => ipcRenderer.invoke('sendto:open', app, paths),
  sendToReveal: p => ipcRenderer.invoke('sendto:reveal', p),
  trash: p => ipcRenderer.invoke('viewer:trash', p),
  openLicenses: () => ipcRenderer.invoke('viewer:licenses'),
  readFile: (p, max) => ipcRenderer.invoke('viewer:readFile', p, max || 0),
  pdfEditSave: o => ipcRenderer.invoke('pdfedit:saveAs', o), pdfEditFonts: () => ipcRenderer.invoke('pdfedit:fonts'),   /* K.78 */
  log: (...a) => ipcRenderer.send('viewer:log', ...a),
  upscaleCheck: () => ipcRenderer.invoke('upscale:check'),
  upscaleStart: opt => ipcRenderer.invoke('upscale:start', opt),
  upscaleFinalize: o => ipcRenderer.invoke('upscale:finalize', o),
  upscaleDiscard: d => ipcRenderer.invoke('upscale:discard', d),
  upscaleTrial: o => ipcRenderer.invoke('upscale:trial', o),
  onTrialProgress: cb => ipcRenderer.on('upscale:trialProgress', (e, p) => cb(p)),
  aiStatus: r => ipcRenderer.invoke('ai:status', !!r),
  aiRun: o => ipcRenderer.invoke('ai:run', o),
  aiSave: o => ipcRenderer.invoke('ai:save', o),
  upscaleCancel: () => ipcRenderer.send('upscale:cancel'),
  onUpscaleProgress: cb => ipcRenderer.on('upscale:progress', (e, p) => cb(p)),
  pathOf: file => { try { return webUtils.getPathForFile(file); } catch (e) { return ''; } }
});


// ================= 1.5.0 素材库 / 采集 =================
// window.pepoLibrary.*  — 与 handoff_codex/LIBRARY_API.md 的约定一致:返回 Promise,失败 reject(Error 带中文 message 与 code)
(function () {
  let names = { lib: [], mgr: [] };
  try { names = ipcRenderer.sendSync('libhost:methods') || names; } catch (e) { return; }
  if (!names.lib.length) return;
  const urlCache = new Map();           // id -> {t, f}  (从搜索结果里记住缩略图/原图的 file:// 地址,assetURL 同步取)
  const remember = x => {
    if (!x || typeof x !== 'object') return;
    if (Array.isArray(x)) { for (const y of x) remember(y); return; }
    if (x.id && ('thumbUrl' in x || 'fileUrl' in x)) { urlCache.set(x.id, { t: x.thumbUrl || '', f: x.fileUrl || '' }); if (urlCache.size > 60000) urlCache.delete(urlCache.keys().next().value); }
    if (x.items) remember(x.items); if (x.item) remember(x.item);
  };
  const fail = r => new Error('\u0001' + (r && r.code || 'EFAIL') + '\u0001' + (r && r.error || '操作失败'));   // contextBridge 会丢掉 Error 的自定义属性,所以把 code 编进 message,由页面里的 shim 还原
  const call = (ch, ...a) => ipcRenderer.invoke(ch, ...a).then(r => { if (r && r.ok === false) throw fail(r); const d = r && r.ok ? r.data : r; remember(d); return d; });
  const api = {};
  for (const m of names.lib) api[m] = (...a) => call('lib:' + m, ...a);
  const evCbs = new Set(), progCbs = new Set(), chgCbs = new Set(); let opSeq = 0, lastImportOp = null;
  const fire = (set, ev) => { set.forEach(cb => { try { cb(JSON.parse(JSON.stringify(ev))); } catch (x) { try { ipcRenderer.send('viewer:log', 'lib event cb error', String(x && x.message || x)); } catch (y) { /* */ } } }); };
  ipcRenderer.on('lib:event', (e, ev) => {
    if (ev && ev.type === 'progress') { if (ev.op === 'importFiles') fire(progCbs, Object.assign({ opId: ev.opId }, ev.progress)); }
    fire(evCbs, ev);
    if (ev && ev.type !== 'progress' && !/^collector-/.test(ev.type || '')) fire(chgCbs, ev);
  });
  Object.assign(api, {
    onChange: cb => { chgCbs.add(cb); return () => chgCbs.delete(cb); },
    onEvent: cb => { evCbs.add(cb); return () => evCbs.delete(cb); },
    onImportProgress: cb => { progCbs.add(cb); return () => progCbs.delete(cb); },
    assetURL: (id, kind) => { const c = urlCache.get(id); return c ? (kind === 'file' ? c.f : c.t) : ''; },
    pathOf: file => { try { return webUtils.getPathForFile(file); } catch (e) { return ''; } },
    startDrag: ids => { ipcRenderer.send('libhost:startDrag', [].concat(ids || [])); },
    ensure: () => call('libhost:ensure'),
    info: async () => { const c = await call('lib:current'); return c ? { id: c.id, name: c.name, dir: c.path, kind: c.kind || 'pepo', eagle: c.eagle || null, readOnly: false, version: 1, counts: c.counts, recovery: c.recovery } : null; },
    settings: async () => { const c = await call('lib:current'); return c ? c.settings : null; },
    importFiles: (paths, o) => { o = Object.assign({}, o || {}); lastImportOp = o.opId || ('imp' + (++opSeq) + '_' + Date.now()); o.opId = lastImportOp; return call('lib:importFiles', paths, o); },
    cancelImport: () => lastImportOp ? call('lib:cancel', lastImportOp) : Promise.resolve(false),
    pickImportPaths: o => call('libhost:pick', o),
    openInViewer: (ids, o) => call('libhost:openInViewer', ids, o),
    openDefault: ids => call('libhost:openDefault', ids),
    reveal: id => call('libhost:reveal', id),
    openExternal: u => call('libhost:openExternal', u),
    sendTo: (app, ids) => call('libhost:sendTo', app, ids),
    sendToList: force => call('libhost:sendToList', !!force),
    copyToClipboard: (ids, what) => call('libhost:copy', ids, what),
    saveCopyAs: id => call('libhost:saveCopyAs', id),   // K.73
    setWallpaper: id => call('libhost:setWallpaper', id),   // K.73
    copyText: t => call('libhost:copyText', t),   // K.76
    importClipboard: o => call('libhost:importClipboard', o),
    pickExportDir: () => call('libhost:pickExportDir'),
    exportItems: async (ids, o) => { o = Object.assign({}, o || {}); const dir = o.dir || await call('libhost:pickExportDir'); if (!dir) return { done: [], failed: [], skipped: [], cancelled: true }; return call('lib:exportItems', ids, dir, o); },
    findSimilar: async (x, o) => { const r = await call('lib:searchByImage', x, o || {}); return Array.isArray(r) ? r : (r && (r.items || r.results)) || []; },
    findDuplicates: async f => { const r = await call('lib:findDuplicates', Object.assign({ mode: 'exact' }, f || {})); return (r.groups || []).map(g => g.ids); },
    libraries: {
      list: () => call('lib:list'), recent: () => call('lib:list'), open: dir => call('lib:open', dir), switch: id => call('lib:switch', id),
      scanEagle: o => call('lib:scanEagle', o || {}), openEagle: (dir, o) => call('lib:openEagle', dir, o || {}), pickEagle: () => call('libhost:pickEagle'), pickEaglePack: () => call('libhost:pickEaglePack'), create: (parent, name, o) => call('lib:create', parent, name, o), remove: id => call('lib:remove', id), relocate: (id, dir) => call('lib:relocate', id, dir),
    },
    mgr: Object.fromEntries(names.mgr.map(ch => [ch.slice(4), (...a) => call(ch, ...a)])),
  });
  api.trashList = f => call('lib:search', Object.assign({}, f || {}, { view: 'trash' }));
  // 智能搜图(第 2/3 层,Chinese-CLIP):文字搜图 / 以图搜图 / 索引状态;进度在 onEvent 里 type='progress' op='smartIndex'
  api.smart = {
    status: () => call('ss:status'), text: (q, filter, o) => call('ss:text', q, filter || null, o || {}), image: (src, filter, o) => call('ss:image', src, filter || null, o || {}),
    index: cmd => call('ss:index', cmd || 'sync'), setPrefs: p => call('ss:setPrefs', p || {}), unload: () => call('ss:unload'),
    vocab: () => call('ss:vocab'), classify: (ids, o) => call('ss:classify', ids || null, o || {}),
    autoTag: (ids, o) => call('ss:autoTag', ids || null, o || {}), clearAiTags: ids => call('ss:clearAiTags', ids || []),
    onProgress: cb => { const h = ev => { if (ev && ev.type === 'progress' && ev.op === 'smartIndex') cb(ev.progress); }; evCbs.add(h); return () => evCbs.delete(h); },
  };
  contextBridge.exposeInMainWorld('pepoLibraryRaw', api);
  // 选盘/共享盘旁路索引（不入库）+ 文件夹内 CLIP
  const fiCall = (ch, ...a) => ipcRenderer.invoke(ch, ...a).then(r => { if (!r || !r.ok) { const e = new Error((r && r.error) || '文件夹索引失败'); e.code = r && r.code; throw e; } return r.data; });
  contextBridge.exposeInMainWorld('pepoFolder', {
    status: () => fiCall('fi:status'), listRoots: () => fiCall('fi:listRoots'),
    addRoot: () => fiCall('fi:addRoot'), addRootPath: (p, o) => fiCall('fi:addRootPath', p, o || {}),
    removeRoot: (id, o) => fiCall('fi:removeRoot', id, o || {}), rescan: id => fiCall('fi:rescan', id || null),
    search: (q, o) => fiCall('fi:search', q, o || {}),
    clipSync: id => fiCall('fi:clipSync', id || null), clipText: (q, o) => fiCall('fi:clipText', q, o || {}), clipImage: (src, o) => fiCall('fi:clipImage', src, o || {}),
    open: paths => fiCall('fi:open', paths), setPrefs: p => fiCall('fi:setPrefs', p || {}),
    onProgress: cb => { const h = ev => { if (ev && ev.type === 'progress' && (ev.op === 'folderIndex' || ev.op === 'folderClip')) cb(ev.progress); }; evCbs.add(h); return () => evCbs.delete(h); },
  });

  // L14 外部文件夹监视 → 素材库同步（独立于 P0）
  const fsCall = (ch, ...a) => ipcRenderer.invoke(ch, ...a).then(r => { if (!r || !r.ok) { const e = new Error((r && r.error) || '文件夹同步失败'); e.code = r && r.code; throw e; } return r.data; });
  contextBridge.exposeInMainWorld('pepoFolderSync', {
    status: () => fsCall('fsync:status'),
    listRoots: () => fsCall('fsync:listRoots'),
    addRoot: o => fsCall('fsync:addRoot', o || {}),
    addRootPath: (p, o) => fsCall('fsync:addRootPath', p, o || {}),
    removeRoot: id => fsCall('fsync:removeRoot', id),
    updateRoot: (id, patch) => fsCall('fsync:updateRoot', id, patch || {}),
    setPrefs: p => fsCall('fsync:setPrefs', p || {}),
    syncNow: (id, o) => fsCall('fsync:syncNow', id || null, o || {}),
    pickDir: () => fsCall('fsync:pickDir'),
    onEvent: cb => { const h = (_e, ev) => cb(ev); ipcRenderer.on('fsync:event', h); return () => ipcRenderer.removeListener('fsync:event', h); },
  });

  // P0-3~7 骨架 API
  const p0 = (ch, ...a) => ipcRenderer.invoke(ch, ...a).then(r => { if (!r || !r.ok) { const e = new Error((r && r.error) || 'P0 失败'); e.code = r && r.code; throw e; } return r.data; });
  contextBridge.exposeInMainWorld('pepoP0', {
    slotsSuggest: q => p0('p0:slotsSuggest', q), slotsParse: q => p0('p0:slotsParse', q), slotsDict: () => p0('p0:slotsDict'),
    pickMap: k => p0('p0:pickMap', k),
    exportList: () => p0('p0:exportList'), exportValidate: (w, h, id) => p0('p0:exportValidate', w, h, id),
    seedOrganize: () => p0('p0:seedOrganize'), applySeeds: () => p0('p0:applySeeds'),
    watchList: () => p0('p0:watchList'), watchAdd: () => p0('p0:watchAdd'), watchAddPath: pth => p0('p0:watchAddPath', pth), watchRemove: id => p0('p0:watchRemove', id),
    onEvent: cb => { const h = (_e, ev) => cb(ev); ipcRenderer.on('p0:event', h); return () => ipcRenderer.removeListener('p0:event', h); },
  });

  const colApi = {
    status: () => call('collector:status'), newCode: () => call('collector:newCode'), reset: () => call('collector:reset'),
    setEnabled: on => call('collector:setEnabled', !!on), openExtensionDir: () => call('collector:openExtensionDir'), extInfo: () => call('collector:extInfo'), openBrowserExt: b => call('collector:openBrowserExt', { browser: b }),
    importUrl: o => call('collector:importUrl', o), importDataUrl: o => call('collector:importDataUrl', o),
    onEvent: cb => { const h = ev => { if (ev && /^collector-/.test(ev.type || '')) cb(ev); }; evCbs.add(h); return () => evCbs.delete(h); },
  };
  contextBridge.exposeInMainWorld('pepoCollectorRaw', colApi);
})();

// ================= 1.5.2i 项目画板（PureRef+ 全面加强） =================
(function () {
  const call = (ch, ...a) => ipcRenderer.invoke(ch, ...a).then(r => {
    if (r && r.ok === false) {
      const e = new Error((r && r.error) || '画板操作失败');
      e.code = r && r.code;
      throw e;
    }
    return r && r.ok ? r.data : r;
  });
  const api = {
    open: opts => call('board:open', opts || {}),
    close: () => call('board:close'),
    focus: () => call('board:focus'),
    setAlwaysOnTop: on => call('board:setAlwaysOnTop', !!on),
    setWindowMode: mode => call('board:setWindowMode', mode || 'normal'),
    setClickThrough: on => call('board:setClickThrough', !!on),
    setIgnoreMouseTemp: ignore => call('board:setIgnoreMouseTemp', !!ignore),
    setWindowLock: on => call('board:setWindowLock', !!on),
    setOverlay: on => call('board:setOverlay', !!on),
    getState: () => call('board:getState'),
    searchLibrary: (q, o) => call('board:searchLibrary', q || '', o || {}),
    addLibraryIds: (ids, o) => call('board:addLibraryIds', ids || [], o || {}),
    addPaths: (paths, o) => call('board:addPaths', paths, o || {}),
    addCurrent: () => call('board:addCurrent'),
    addLibrarySelection: () => call('board:addLibrarySelection'),
    pickFiles: () => call('board:pickFiles'),
    openInViewer: (p, o) => call('board:openInViewer', p, o || {}),
    sendTo: (app, paths) => call('board:sendTo', app, paths),
    sendToList: force => call('board:sendToList', !!force),
    revealPath: p => call('board:revealPath', p),
    jumpViewerCurrent: () => call('board:jumpViewerCurrent'),
    copyText: t => call('board:copyText', t || ''),
    saveProject: payload => call('board:saveProject', payload || {}),
    openProject: filePath => call('board:openProject', filePath || null),
    newProject: () => call('board:newProject'),
    saveToLibrary: p => call('board:saveToLibrary', p || ''),   // 20261204-p2
    folderFrames: () => call('board:folderFrames'),
    libFolders: () => call('board:libFolders'),
    libFolderFrames: id => call('board:libFolderFrames', id || ''),
    setActive: p => call('board:setActive', p || null),   // 20261204-p3
    pickImage: () => call('board:pickImage'),
    histSave: o => call('board:histSave', o || {}),
    histList: o => call('board:histList', o || {}),
    histGet: (o, id) => call('board:histGet', o || {}, id || ''),
    mindImport: f => call('board:mindImport', f || null),   // 20261204-p4
    mindExport: o => call('board:mindExport', o || {}),
    mindToText: o => call('board:mindToText', o || {}),
    capture: o => call('board:capture', o || {}),
    saveThumb: o => call('board:saveThumb', o || {}),
    startDrag: p => ipcRenderer.send('board:startDrag', p || ''),
    library: () => call('board:library'),
    libraryOp: o => call('board:libraryOp', o || {}),
    tplList: () => call('board:tplList'),
    tplGet: id => call('board:tplGet', id || ''),
    tplSave: o => call('board:tplSave', o || {}),
    tplDelete: id => call('board:tplDelete', id || ''),
    p5Done: r => call('board:p5Done', r || {}),   // 20261204-p5
    p5InboxInfo: () => call('board:p5InboxInfo'),
    p5InboxSet: on => call('board:p5InboxSet', !!on),
    p5InboxOpen: () => call('board:p5InboxOpen'),
    p5OpenUrl: u => call('board:p5OpenUrl', String(u || '')),
    p5Clip: () => call('board:p5Clip'),
    p5Pdf: o => call('board:p5Pdf', o || {}),
    p5PackExport: o => call('board:p5PackExport', o || {}),
    p5PackImport: f => call('board:p5PackImport', f || null),
    p5SaveText: o => call('board:p5SaveText', o || {}),
    p6SaveFile: o => call('board:p6SaveFile', o || {}),   // 20261205-p6
    p6SaveFrame: o => call('board:p6SaveFrame', o || {}),
    p6FileInfo: p => call('board:p6FileInfo', String(p || '')),
    p6BigMB: v => call('board:p6BigMB', v == null ? null : +v),
    p6OpenPath: p => call('board:p6OpenPath', String(p || '')),
    p6CopyFile: p => call('board:p6CopyFile', String(p || '')),
    p6Docx: o => call('board:p6Docx', o || {}),
    p6Fonts: () => call('board:p6Fonts'),
    p6FontImport: () => call('board:p6FontImport'),
    p6FontRemove: f => call('board:p6FontRemove', String(f || '')),
    p6Cursor: () => call('board:p6Cursor'),
    p6Chrome: t => call('board:p6Chrome', t === 'light' ? 'light' : 'dark'),
    p6Lock: o => call('board:p6Lock', o || {}),
    p6LibBatch: o => call('board:p6LibBatch', o || {}),
    p6LibMigrate: o => call('board:p6LibMigrate', o || {}),
    p6NewWindow: o => call('board:p6NewWindow', o || {}),
    p6ReadDoc: p => call('board:p6ReadDoc', String(p || '')),
    p6SubWin: (op, v) => call('board:p6SubWin', String(op || ''), v),
    p6Collect: v => call('board:p6Collect', v == null ? null : !!v),
    p6Capture: rect => call('board:p6Capture', rect || null),
    p6Bytes: p => call('board:p6Bytes', p),
    onP5Deliver: cb => { const h = (_e, msg) => cb(msg); ipcRenderer.on('board:p5Deliver', h); return () => ipcRenderer.removeListener('board:p5Deliver', h); },
    onAddFrames: cb => { const h = (_e, msg) => cb(msg); ipcRenderer.on('board:addFrames', h); return () => ipcRenderer.removeListener('board:addFrames', h); },
    pathOf: file => { try { return webUtils.getPathForFile(file); } catch (e) { return ''; } },
    onAddItems: cb => { const h = (_e, msg) => cb(msg); ipcRenderer.on('board:addItems', h); return () => ipcRenderer.removeListener('board:addItems', h); },
    onLoadProject: cb => { const h = (_e, doc) => cb(doc); ipcRenderer.on('board:loadProject', h); return () => ipcRenderer.removeListener('board:loadProject', h); },
    onState: cb => { const h = (_e, st) => cb(st); ipcRenderer.on('board:state', h); return () => ipcRenderer.removeListener('board:state', h); },
    onFocusPath: cb => { const h = (_e, msg) => cb(msg); ipcRenderer.on('board:focusPath', h); return () => ipcRenderer.removeListener('board:focusPath', h); },
    onRestoreSession: cb => { const h = (_e, doc) => cb(doc); ipcRenderer.on('board:restoreSession', h); return () => ipcRenderer.removeListener('board:restoreSession', h); },
  };
  contextBridge.exposeInMainWorld('pepoBoard', api);
})();


// ================= Pepo 贴屏截图（Snipaste 级） =================
(function () {
  const call = (ch, ...a) => ipcRenderer.invoke(ch, ...a).then(r => {
    if (r && r.ok === false) {
      const e = new Error((r && r.error) || '截图操作失败');
      e.code = r && r.code;
      throw e;
    }
    return r && r.ok ? r.data : r;
  });
  const api = {
    start: opts => call('snip:start', opts || {}),
    cancelSelect: () => call('snip:cancelSelect'),
    finishSelect: payload => call('snip:finishSelect', payload || {}),
    pinClipboard: () => call('snip:pinClipboard'),
    dragOut: (id, dataURL) => ipcRenderer.send('snip:dragOut', { id, dataURL }),   /* K.69 贴图拖出为 PNG 文件 */
    toLibrary: (id, dataURL, o) => call('snip:toLibrary', id, dataURL, o || {}),
    toBoard: (id, dataURL) => call('snip:toBoard', id, dataURL),
    sendTo: (id, dataURL, app) => call('snip:sendTo', id, dataURL, app),
    sendToList: force => call('snip:sendToList', !!force),
    saveAs: (id, dataURL) => call('snip:saveAs', id, dataURL),
    copy: (id, dataURL) => call('snip:copy', id, dataURL),
    close: id => call('snip:close', id),
    setOpacity: (id, v) => call('snip:setOpacity', id, v),
    setClickThrough: (id, on) => call('snip:setClickThrough', id, !!on),
    moveBy: (dx, dy) => {
      // pin 窗口内调用：从当前 webContents 反查 id 不够方便，由 pin 页带 id
      return false;
    },
    moveById: (id, dx, dy) => call('snip:moveBy', id, dx, dy),
    resizeById: (id, f) => call('snip:resizeBy', id, f),
    getSettings: () => call('snip:getSettings'),
    setSettings: c => call('snip:setSettings', c || {}),
    reveal: p => call('snip:reveal', p),
    selectAbortOthers: () => ipcRenderer.send('snip:selectAbortOthers'),
    detectPick: (displayId, x, y, hwnd) => call('snip:detectPick', displayId, x, y, hwnd),
    copyText: t => call('snip:copyText', String(t == null ? '' : t)),
    selectFocus: () => ipcRenderer.send('snip:selectFocus'),
    selectReady: () => ipcRenderer.send('snip:selectReady'),
    onSelectInit: cb => { const h = (_e, msg) => cb(msg); ipcRenderer.on('snip:selectInit', h); return () => ipcRenderer.removeListener('snip:selectInit', h); },
    onSelectAbort: cb => { const h = () => cb(); ipcRenderer.on('snip:selectAbort', h); return () => ipcRenderer.removeListener('snip:selectAbort', h); },
    onPinInit: cb => { const h = (_e, msg) => cb(msg); ipcRenderer.on('snip:pinInit', h); return () => ipcRenderer.removeListener('snip:pinInit', h); },
    onToast: cb => { const h = (_e, msg) => cb(msg); ipcRenderer.on('snip:toast', h); return () => ipcRenderer.removeListener('snip:toast', h); },
    // —— 截图标注工具条 / 贴图增强 / 历史 / 设置（P2·P3）——
    selectAction: p => call('snip:selectAction', p || {}),
    onPinCmd: cb => { const h = (_e, msg) => cb(msg); ipcRenderer.on('snip:pinCmd', h); return () => ipcRenderer.removeListener('snip:pinCmd', h); },
    onHistoryRefresh: cb => { const h = () => cb(); ipcRenderer.on('snip:historyRefresh', h); return () => ipcRenderer.removeListener('snip:historyRefresh', h); },
    pinLayout: o => call('snip:pinLayout', o || {}),
    pinMoveTo: (x, y) => ipcRenderer.send('snip:pinMoveTo', x, y),
    pinMenu: st => call('snip:pinMenu', st || {}),
    hideAllPins: () => call('snip:hideAllPins'),
    clickThroughOffAll: () => call('snip:clickThroughOffAll'),
    resetSettings: () => call('snip:resetSettings'),
    pickFolder: cur => call('snip:pickFolder', cur || ''),
    openFolder: p => call('snip:openFolder', p || ''),
    openSettings: () => call('snip:openSettings'),
    openHistory: () => call('snip:openHistory'),
    historyList: n => call('snip:historyList', n || 0),
    pinFile: p => call('snip:pinFile', p),
    copyFile: p => call('snip:copyFile', p),
    winCtl: a => ipcRenderer.send('snip:winCtl', a),
    ocr: (id, dataURL, o) => call('snip:ocr', id, dataURL, o || {}),   // 20261205-p6：o.translate＝识别完自动翻译   // K.73 文字识别
    ocrGet: () => call('snip:ocrGet'),
    translate: (text, to) => call('snip:translate', String(text || ''), to || 'auto'),   // 20261204-p2 识别结果翻译
    // 20261204-p1B：「存入素材库」确认面板
    libSaveGet: () => call('snip:libSaveGet'),
    libSaveCommit: o => call('snip:libSaveCommit', o || {}),
    libSaveNewFolder: (name, parent) => call('snip:libSaveNewFolder', name, parent || ''),
    libSaveOpen: p => call('snip:libSaveOpen', p),
    onLibSaveUpdate: cb => { const h = (_e, msg) => cb(msg); ipcRenderer.on('snip:libSaveUpdate', h); return () => ipcRenderer.removeListener('snip:libSaveUpdate', h); },
    onOcrResult: cb => { const h = (_e, msg) => cb(msg); ipcRenderer.on('snip:ocrResult', h); return () => ipcRenderer.removeListener('snip:ocrResult', h); },
  };
  // pin.js 用 api.moveBy / resizeBy，这里用闭包在 onPinInit 时绑定 id
  let _pinId = null;
  const origOnPin = api.onPinInit;
  api.onPinInit = cb => origOnPin(msg => { _pinId = msg && msg.id; cb(msg); });
  api.moveBy = (dx, dy) => (_pinId ? call('snip:moveBy', _pinId, dx, dy) : Promise.resolve(false));
  api.resizeBy = f => (_pinId ? call('snip:resizeBy', _pinId, f) : Promise.resolve(false));
  api.pinMoveBy = (dx, dy) => (_pinId ? call('snip:moveBy', _pinId, dx, dy) : Promise.resolve(false));
  // K.64 截图提速:选区层直接在本进程读 helper 写好的屏幕像素文件(不经主进程读 + 33 MB IPC);只允许读系统临时目录里的 pepo_cap_* 文件
  api.readShot = async (p) => {
    try {
      const fs = require('fs'), path = require('path'), os = require('os');
      const f = String(p || '');
      if (!/^pepo_cap_\d+_[0-9a-z]+\.\d+$/i.test(path.basename(f)) || path.resolve(path.dirname(f)).toLowerCase() !== path.resolve(os.tmpdir()).toLowerCase()) return null;
      const b = fs.readFileSync(f);   // 一次系统调用读完（比 promises.readFile 分块读快 ~10 ms）
      return (b.byteOffset === 0 && b.byteLength === b.buffer.byteLength) ? b.buffer : b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
    } catch (e) { return null; }
  };
  let _shot = null;
  // 20261029-blackshot2 helpers: average luma of a 32x18 point grid of the BGRX source / of a 32x18 downscale of the canvas
  let _bs2Diag = null;
  function _bs2Src(b, w, h) {
    let sum = 0, n = 0, max = 0;
    for (let gy = 0; gy < 18; gy++) { const y = Math.min(h - 1, Math.floor((gy + 0.5) * h / 18));
      for (let gx = 0; gx < 32; gx++) { const x = Math.min(w - 1, Math.floor((gx + 0.5) * w / 32)), o = (y * w + x) * 4;
        const l = (b[o] * 29 + b[o + 1] * 150 + b[o + 2] * 77) >> 8; sum += l; n++; if (l > max) max = l; } }
    return { luma: n ? sum / n : 0, max };
  }
  function _bs2Cv(c) {
    try {
      const s = document.createElement('canvas'); s.width = 32; s.height = 18;
      const sg = s.getContext('2d', { willReadFrequently: true }); sg.drawImage(c, 0, 0, 32, 18);
      const d = sg.getImageData(0, 0, 32, 18).data; let sum = 0;
      for (let i = 0; i < d.length; i += 4) sum += (d[i] * 77 + d[i + 1] * 150 + d[i + 2] * 29) >> 8;
      return sum / (d.length / 4);
    } catch (e) { return -1; }
  }
  api.drawShot = (p, w, h) => {
    try {
      const fs = require('fs'), path = require('path'), os = require('os');
      const f = String(p || ''); w = w | 0; h = h | 0;
      if (!/^pepo_cap_\d+_[0-9a-z]+\.\d+$/i.test(path.basename(f)) || path.resolve(path.dirname(f)).toLowerCase() !== path.resolve(os.tmpdir()).toLowerCase()) return false;
      if (typeof VideoFrame !== 'function' || w <= 0 || h <= 0) return false;
      const t0 = performance.now();
      const b = fs.readFileSync(f);
      if (b.byteLength < w * h * 4) return false;
      const c = document.getElementById('base'); if (!c) return false;
      const t1 = performance.now();
      const vf = new VideoFrame(b, { format: 'BGRX', codedWidth: w, codedHeight: h, timestamp: 0 });
      const t2 = performance.now();
      if (c.width !== w || c.height !== h) { c.width = w; c.height = h; }
      const g = c.getContext('2d', { alpha: false });
      const lost0 = !!(g && g.isContextLost && g.isContextLost());
      g.drawImage(vf, 0, 0);
      vf.close();
      // 20261029-blackshot2: verify the frozen frame really landed on #base (a hidden spare window whose 2D context was
      // lost / not restored after a GPU-process restart or long idle draws NOTHING -> alpha:false canvas = black screen)
      try {
        const t3 = performance.now();
        const ss = _bs2Src(b, w, h);
        const lost = lost0 || !!(g.isContextLost && g.isContextLost());
        let cvL = -1, fb = '';
        if (ss.luma >= 4) {
          cvL = lost ? 0 : _bs2Cv(c);
          if (cvL >= 0 && cvL < ss.luma * 0.25 + 0.5) {
            // CPU path into the same canvas (works when only the GPU upload / VideoFrame draw failed)
            try {
              if (!lost) { const n = w * h, s32 = new Uint32Array(b.buffer, b.byteOffset, n); const id = new ImageData(w, h); const d32 = new Uint32Array(id.data.buffer);
                for (let i = 0; i < n; i++) { const q = s32[i]; d32[i] = 0xff000000 | ((q & 0xff) << 16) | (q & 0xff00) | ((q >>> 16) & 0xff); }
                g.putImageData(id, 0, 0); }
              const cv2 = lost ? 0 : _bs2Cv(c);
              fb = cv2 >= ss.luma * 0.25 + 0.5 ? 'cpu' : 'fail'; cvL = cv2;
            } catch (e2) { fb = 'fail'; }
          }
        }
        _bs2Diag = { w, h, src: +ss.luma.toFixed(1), srcMax: ss.max, cv: +(+cvL).toFixed(1), lost, fb, bad: fb === 'fail', vms: +(performance.now() - t3).toFixed(1),
          vis: document.visibilityState, dpr: window.devicePixelRatio, iw: window.innerWidth, ih: window.innerHeight };
      } catch (e3) { _bs2Diag = { err: String(e3 && e3.message || e3) }; }
      try { document.documentElement.dataset.k64 = [t1 - t0, t2 - t1, performance.now() - t2].map(x => x.toFixed(1)).join(','); } catch (e) { /* */ }
      _shot = b;
      return true;
    } catch (e) { return false; }
  };
  api.shotBytes = () => { const b = _shot; _shot = null; if (!b) return null; return (b.byteOffset === 0 && b.byteLength === b.buffer.byteLength) ? b.buffer : b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength); };
  api.selectLoaded = () => { const d = _bs2Diag; _bs2Diag = null; ipcRenderer.send('snip:selectLoaded', d); };   // 20261029-blackshot2: + draw diagnostics
  // K.64 贴图:缩放动画每帧一次窗口位置/大小(fire-and-forget,主进程合并到最新一帧);首帧画好后通知主进程再显示
  api.pinFrame = (x, y, w, h) => ipcRenderer.send('snip:pinFrame', x, y, w, h);
  api.pinReady = () => ipcRenderer.send('snip:pinReady');
  api.lowspec = () => { try { return !!(__k52 && __k52.low().on); } catch (e) { return false; } };
  contextBridge.exposeInMainWorld('pepoSnip', api);
})();


// ================= 1.5.2t 默认看图程序（lib/file_assoc.js；设置页 / 看图主窗口都可用） =================
(function () {
  const call = (ch, ...a) => ipcRenderer.invoke(ch, ...a).then(r => {
    if (r && r.ok === false) throw new Error((r && r.error) || '操作失败');
    return r && r.ok ? r.data : r;
  });
  contextBridge.exposeInMainWorld('pepoDefaultApp', {
    get: () => call('defapp:get'),                       // { supported, win11, types:{images,psd}, registered, groups:[{id,label,total,pepo,on}] }
    setTypes: t => call('defapp:setTypes', t || {}),     // 只改「默认应用」页面列出的类型（重写注册）
    apply: t => call('defapp:apply', t || {}),           // 重写注册 + 打开 ms-settings:defaultapps?registeredAppUser=Pepo
    setThumbs: on => call('defapp:setThumbs', !!on),     // K59 资源管理器 PSD/PSB 缩略图开关（HKCU 注册 / 注销 pepothumb.dll）
  });
})();
/* psdfast-K40 */
try { contextBridge.exposeInMainWorld('pepoPsd', { head: p => ipcRenderer.invoke('psdfast:head', p), merged: (p, off, prio, id, sz) => ipcRenderer.invoke('psdfast:merged', p, off, prio, id, sz), abort: id => ipcRenderer.invoke('psdfast:abort', id), prio: (id, pr) => ipcRenderer.invoke('psdfast:prio', id, pr), cachePut: (k, kind, data) => ipcRenderer.invoke('psdfast:cachePut', k, kind, data), shellThumb: (p, s) => ipcRenderer.invoke('psdfast:shellThumb', p, s), imgHead: p => ipcRenderer.invoke('psdfast:imgHead', p) }); } catch (e) { /* */ }
