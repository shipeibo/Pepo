'use strict';
// Pepo 素材库 / 浏览器扩展采集 的主进程宿主(1.5.0)。main.js 在 single-instance 分支里调用 init(ctx)。
// 任何一步失败都只记日志,不影响看图器本身。
const path = require('path');
const fs = require('fs');
const os = require('os');
const zlib = require('zlib');

function init(ctx) {
  const { app, ipcMain, dialog, shell, clipboard, nativeImage, getWin, deliver, resolvePaths, deliverEntries, openPathsAsync, log, BrowserWindow, nativeTheme } = ctx;
  let libIpc = null, Collector = null;
  try { libIpc = require('./lib/ipc'); } catch (e) { log('素材库后端不可用', e && e.stack || e); }
  try { Collector = require('./lib/collector'); } catch (e) { log('采集服务不可用', e && e.stack || e); }
  if (!libIpc) return null;
  const U = (() => { try { return require('./lib/util'); } catch (e) { return null; } })();
  const userData = app.getPath('userData');
  let ssHost = null;   // 智能搜图(Chinese-CLIP)宿主:素材库事件 → 增量建向量
  const send = ev => { const w = getWin(); if (w && !w.isDestroyed()) { try { w.webContents.send('lib:event', ev); } catch (e) { /* ignore */ } } try { ssHost && ssHost.onLibEvent(ev); } catch (e) { /* ignore */ } };
  const { manager: mgr } = libIpc.setup(ipcMain, { registryFile: path.join(userData, 'libraries.json'), onEvent: send });
  if (process.env.PEPO_SMART !== '0') { try { ssHost = require('./lib/smart_search_host').init({ ipcMain, mgr, send, userData, log }); } catch (e) { log('智能搜图不可用', e && e.stack || e); } }   // PEPO_SMART=0 = 应急关闭
  let fiHost = null;   // 选盘/共享盘旁路索引（不入库）; PEPO_FOLDER=0 关闭
  if (process.env.PEPO_FOLDER !== '0') { try { fiHost = require('./lib/folder_index_host').init({ ipcMain, dialog, getWin, openPathsAsync, userData, log, ssHost }); } catch (e) { log('文件夹索引不可用', e && e.stack || e); } }
  let p0Host = null;   // P0-3~7 骨架; PEPO_P0=0 关闭
  if (process.env.PEPO_P0 !== '0') { try { p0Host = require('./lib/p0_host').init({ ipcMain, dialog, getWin, log, mgr }); } catch (e) { log('P0 骨架不可用', e && e.stack || e); } }
  let boardHost = null;   // 项目画板(PureRef MVP); PEPO_BOARD=0 关闭
  if (process.env.PEPO_BOARD !== '0') {
    try {
      const BW = BrowserWindow || require('electron').BrowserWindow;
      const NT = nativeTheme || require('electron').nativeTheme;
      boardHost = require('./lib/board_host').init({ BrowserWindow: BW, ipcMain, dialog, nativeTheme: NT, getWin, log, app, mgr, openPathsAsync, shell });
    } catch (e) { log('项目画板不可用', e && e.stack || e); }
  }
  let snipHost = null;   // 贴屏截图(Snipaste 级); PEPO_SNIP=0 关闭
  if (process.env.PEPO_SNIP !== '0') {
    try {
      const elec = require('electron');
      const BW = BrowserWindow || elec.BrowserWindow;
      snipHost = require('./lib/snip_host').init({
        BrowserWindow: BW, ipcMain, dialog, clipboard, nativeImage,
        screen: elec.screen, desktopCapturer: elec.desktopCapturer, globalShortcut: elec.globalShortcut,
        app, getWin, log, mgr, boardHost, shell,
        ssHost,   // 20261204-p1C：截图入库前查重 / AI 建议标签
      });
      // 1.5.2s: 主窗口 / 画板的 DWM 标题栏设置共用截图助手（替代 PowerShell，避免主线程卡顿）
      if (snipHost && snipHost.dwm) app.pepoDwm = (h, a) => snipHost.dwm(h, a);
      if (snipHost && boardHost && boardHost.setLibSaver && snipHost.openLibSaveFile) boardHost.setLibSaver((p, o) => snipHost.openLibSaveFile(p, o));   // 20261204-p2 画板图片存回素材库
    } catch (e) { log('贴屏截图不可用', e && e.stack || e); }
  }
  let fsyncHost = null;   // L14 外部文件夹监视同步入库; PEPO_FSYNC=0 关闭（勿与 P0 混用）
  if (process.env.PEPO_FSYNC !== '0') {
    try { fsyncHost = require('./lib/folder_sync_host').init({ ipcMain, dialog, getWin, userData, log, mgr }); }
    catch (e) { log('文件夹同步不可用', e && e.stack || e); }
  }

  app.on('before-quit', () => { try { ssHost && ssHost.stop(); } catch (e) { /* */ } try { fiHost && fiHost.stop(); } catch (e) { /* */ } try { p0Host && p0Host.stop(); } catch (e) { /* */ } try { boardHost && boardHost.stop(); } catch (e) { /* */ } try { snipHost && snipHost.stop(); } catch (e) { /* */ } try { fsyncHost && fsyncHost.stop(); } catch (e) { /* */ } });
  app.on('before-quit', () => { try { collector && collector.stop(); } catch (e) { /* */ } try { mgr.closeAll(); } catch (e) { log('closeAll', e); } });
  ipcMain.on('libhost:methods', e => { e.returnValue = { lib: libIpc.LIBM, mgr: Object.keys(libIpc.MGR) }; });
  const libInfo = l => ({ kind: l.eagle ? 'eagle' : 'pepo', eagle: l.eagleStatus ? l.eagleStatus() : null, id: l.id, name: l.name, path: l.dir, counts: l.counts(), settings: l.settings, recovery: l.recovery });

  // ---------- 当前库:没有就打开最近一个,再没有就在“文档”里建默认库 ----------
  function ensureLibrary() {
    let cur = mgr.current(); if (cur) return cur;
    for (const e of mgr.list()) {
      if (!e.exists) continue;
      try { return mgr.switchTo(e.id); } catch (err) { log('打开素材库失败', e.path, err && err.message); }
    }
    let parent; try { parent = app.getPath('documents'); } catch (e) { parent = os.homedir(); }
    return mgr.create(parent, '我的素材库');
  }
  const ok = fn => async (_e, ...a) => { try { return { ok: true, data: await fn(...a) }; } catch (e) { return { ok: false, error: e && e.message || String(e), code: e && e.code || 'EFAIL' }; } };
  ipcMain.handle('libhost:ensure', ok(() => libInfo(ensureLibrary())));
  ipcMain.handle('libhost:pick', ok(async o => {
    o = o || {}; const w = getWin();
    const props = [o.directory ? 'openDirectory' : 'openFile']; if (o.multiple !== false) props.push('multiSelections');
    const r = await dialog.showOpenDialog(w, { title: o.title || (o.directory ? '选择文件夹' : '选择图片'), properties: props, filters: o.directory ? undefined : (o.filters || [{ name: '所有文件', extensions: ['*'] }]) });
    return r.canceled ? [] : r.filePaths;
  }));
  const itemsOf = ids => { const lib = ensureLibrary(); return lib.getMany([].concat(ids || [])); };
  ipcMain.handle('libhost:openInViewer', ok(async (ids, o) => {
    // 1.5.1: 不再同步扫描目录/stat;条目直接取自素材库(含缩略图地址与尺寸),渲染端先显示缩略图再换原图
    ids = [].concat(ids || []); const lib = ensureLibrary(); o = o || {};
    const ctx = Array.isArray(o.context) && o.context.length ? o.context.slice(0, 3000) : ids; const want = ids[0];
    const pathUrl = require('url').pathToFileURL;
    const rows = lib.getMany(ctx.includes(want) ? ctx : [want].concat(ctx)).filter(i => i && i.path);
    if (!rows.length) throw Object.assign(new Error('文件不存在'), { code: 'ENOENT' });
    const hit = rows.find(i => i.id === want) || rows[0];
    if (hit.kind && !['image', 'psd', 'keyshot'].includes(hit.kind)) { if (!fs.existsSync(hit.path)) throw Object.assign(new Error('文件不存在或已被移走:' + hit.name), { code: 'ENOENT' }); const r0 = await shell.openPath(hit.path); if (r0) throw new Error(r0); setImmediate(() => { try { lib.touch([want]); } catch (e) { /* */ } }); return 1; }
    try { if (!fs.existsSync(hit.path)) throw 0; } catch (e) { throw Object.assign(new Error('文件不存在或已被移走:' + hit.name), { code: 'ENOENT' }); }
    const files = rows.map(i => ({ path: i.path, name: require('path').basename(i.path), url: pathUrl(i.path).href, size: i.size >= 0 ? i.size : -1, preview: i.thumbPath ? pathUrl(i.thumbPath).href : null, pw: i.width || 0, ph: i.height || 0 }));
    deliverEntries(files, hit.path); setImmediate(() => { try { lib.touch([want]); } catch (e) { /* */ } }); return files.length;
  }));
  ipcMain.handle('libhost:openDefault', ok(async ids => { let n = 0; for (const i of itemsOf(ids)) if (i.path && fs.existsSync(i.path)) { const r = await shell.openPath(i.path); if (!r) n++; } return n; }));
  ipcMain.handle('libhost:reveal', ok(id => { const i = itemsOf([id])[0]; if (!i || !i.path) throw Object.assign(new Error('素材不存在'), { code: 'ENOENT' }); if (fs.existsSync(i.path)) shell.showItemInFolder(i.path); else shell.openPath(path.dirname(i.path)); return true; }));
  /* K.73 另存为(复制一份到用户选的位置,原文件不动) */
  ipcMain.handle('libhost:saveCopyAs', ok(async id => {
    const i = itemsOf([id])[0]; if (!i || !i.path || !fs.existsSync(i.path)) throw Object.assign(new Error('原文件找不到了'), { code: 'ENOENT' });
    const base = path.basename(i.path), ext = path.extname(base).slice(1);
    let dst = null;
    if (process.env.PEPO_TEST_SAVEAS_DIR) dst = path.join(process.env.PEPO_TEST_SAVEAS_DIR, base);   // 仅隐藏测试
    else {
      let def = base; try { def = path.join(app.getPath('downloads'), base); } catch (e) { /* */ }
      const r = await dialog.showSaveDialog(getWin(), { title: '另存为', defaultPath: def, filters: ext ? [{ name: ext.toUpperCase(), extensions: [ext] }, { name: '所有文件', extensions: ['*'] }] : [] });
      if (r.canceled || !r.filePath) return null; dst = r.filePath;
    }
    if (path.resolve(dst).toLowerCase() === path.resolve(i.path).toLowerCase()) throw Object.assign(new Error('不能覆盖原文件,请换个位置或文件名'), { code: 'EARG' });
    const tmp = dst + '.pepotmp'; await fs.promises.copyFile(i.path, tmp); await fs.promises.rename(tmp, dst).catch(async e => { try { await fs.promises.unlink(dst); } catch (x) { /* */ } await fs.promises.rename(tmp, dst); });
    return { path: dst };
  }));
  /* K.73 设为桌面壁纸:先把图片复制/转换到 userData\wallpaper(原文件不动),再 SystemParametersInfo */
  ipcMain.handle('libhost:copyText', ok(async t => { clipboard.writeText(String(t == null ? '' : t).slice(0, 100000)); return true; }));   // K.76 取色板复制 HEX
  ipcMain.handle('libhost:setWallpaper', ok(async id => {
    if (process.platform !== 'win32') throw Object.assign(new Error('仅支持 Windows'), { code: 'EUNAVAIL' });
    const i = itemsOf([id])[0]; if (!i || !i.path || !fs.existsSync(i.path)) throw Object.assign(new Error('原文件找不到了'), { code: 'ENOENT' });
    const dir = path.join(userData, 'wallpaper'); fs.mkdirSync(dir, { recursive: true });
    for (const f of fs.readdirSync(dir)) { try { fs.unlinkSync(path.join(dir, f)); } catch (e) { /* 正在使用的壁纸 */ } }
    const ext = path.extname(i.path).toLowerCase(); let out;
    if (/^\.(jpe?g|png|bmp)$/.test(ext)) { out = path.join(dir, 'pepo_wallpaper_' + Date.now() + ext); await fs.promises.copyFile(i.path, out); }
    else {
      let img = nativeImage.createFromPath(i.path); if (img.isEmpty() && i.thumbPath) img = nativeImage.createFromPath(i.thumbPath);
      if (img.isEmpty()) throw Object.assign(new Error('这个格式不能设为壁纸'), { code: 'EARG' });
      out = path.join(dir, 'pepo_wallpaper_' + Date.now() + '.png'); fs.writeFileSync(out, img.toPNG());
    }
    if (process.env.PEPO_WALLPAPER_DRYRUN === '1') return { path: out, dry: true };   // 仅隐藏测试:不改用户桌面
    const ps = 'Add-Type -TypeDefinition \'using System;using System.Runtime.InteropServices;public static class PepoWp{[DllImport("user32.dll",CharSet=CharSet.Unicode,SetLastError=true)]public static extern bool SystemParametersInfo(int a,int b,string c,int d);}\';if(-not [PepoWp]::SystemParametersInfo(20,0,$env:PEPO_WP,3)){exit 3}';
    await new Promise((res, rej) => require('child_process').execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', ps], { windowsHide: true, timeout: 20000, env: Object.assign({}, process.env, { PEPO_WP: out }) }, (e) => e ? rej(Object.assign(new Error('设置壁纸失败'), { code: 'EFAIL' })) : res()));
    return { path: out };
  }));
  ipcMain.handle('libhost:openExternal', ok(async u => {
    const s = String(u || '').trim();
    if (!/^https?:\/\//i.test(s)) throw Object.assign(new Error('只允许打开 http/https 链接'), { code: 'EARG' });
    await shell.openExternal(s);
    return true;
  }));
  // 一键送入制作软件（Photoshop / C4D / KeyShot）
  ipcMain.handle('libhost:sendToList', ok(force => {
    const sendTo = require('./lib/send_to');
    return sendTo.list(!!force);
  }));
  ipcMain.handle('libhost:sendTo', ok(async (appId, ids) => {
    const sendTo = require('./lib/send_to');
    const its = itemsOf(ids);
    const paths = its.map(i => i && i.path).filter(Boolean);
    if (!paths.length) throw Object.assign(new Error('选中的素材没有可用的本地路径'), { code: 'ENOENT' });
    const r = await sendTo.openIn(String(appId || ''), paths, { shell, log });
    if (!r.ok) throw Object.assign(new Error(r.error || '送入失败'), { code: r.code || 'EOPEN' });
    try { ensureLibrary().touch(its.map(i => i.id).filter(Boolean)); } catch (e) { /* */ }
    return r;
  }));

  // 1.5.2s: Electron 44 剪贴板 API 变更（readImage/writeImage/writeBuffer 已删除）→ 兼容层
  const clipC = (() => { try { const el = require('electron'); return require('./lib/clip_compat').create({ clipboard: clipboard || el.clipboard, nativeImage: nativeImage || el.nativeImage, ClipboardItem: el.ClipboardItem }); } catch (e) { log('clip compat', e && e.message); return null; } })();
  ipcMain.handle('libhost:copy', ok(async (ids, what) => {
    const its = itemsOf(ids); if (!its.length) return 0;
    const f = its[0];
    switch (what) {
      case 'file':
        /* K.65:真正的 CF_HDROP(全部选中文件)+ 第一张的位图;Electron 44 的 'FileNameW' 自定义格式别的软件不认 */
        await require('./lib/clip_files').create({ clipboard, nativeImage, log }).write({ paths: its.map(i => i.path), thumb: f.thumbPath });
        break;
      case 'path': clipboard.writeText(its.map(i => i.path).join('\n')); break;
      case 'folderPath': clipboard.writeText([...new Set(its.map(i => path.dirname(i.path)))].join('\n')); break;
      case 'name': clipboard.writeText(its.map(i => i.name + (i.ext ? '.' + i.ext : '')).join('\n')); break;
      case 'link': clipboard.writeText(its.map(i => i.url || '').filter(Boolean).join('\n')); break;
      case 'image': { /* K.73 复制图片(位图):原图能直接解码就用原图,否则用缩略图 */
        let img = /\.(png|jpe?g|jfif|bmp|gif|ico)$/i.test(f.path || '') && fs.existsSync(f.path) ? nativeImage.createFromPath(f.path) : null;
        if (!img || img.isEmpty()) img = nativeImage.createFromPath(f.thumbPath || '');
        if (img.isEmpty()) throw new Error('这个文件无法复制为图片');
        if (clipC) await clipC.writeImage(img); else clipboard.writeImage(img); break; }
      case 'thumbnail': { const img = nativeImage.createFromPath(f.thumbPath || f.path); if (img.isEmpty()) throw new Error('没有缩略图'); if (clipC) await clipC.writeImage(img); else clipboard.writeImage(img); break; }
      case 'base64': { const buf = fs.readFileSync(f.thumbPath || f.path); clipboard.writeText('data:image/' + ((f.thumbPath || f.path).split('.').pop() || 'png') + ';base64,' + buf.toString('base64')); break; }
      default: throw Object.assign(new Error('不支持的复制类型'), { code: 'EARG' });
    }
    return its.length;
  }));
  /* K.66 */
  function k66AfterDrag(sender, paths, thumb, pngBuf) {
    try {
      const { screen } = require('electron'); let pt = screen.getCursorScreenPoint(); try { if (screen.dipToScreenPoint) pt = screen.dipToScreenPoint(pt); } catch (x) { /* */ }
      require('./lib/drop_probe').afterDrag({ pt, paths, thumb, pngBuf, clip: require('./lib/clip_files').create({ clipboard, nativeImage, log }), ownPid: process.pid, log,
        notify: r => { try { if (!sender.isDestroyed()) sender.send('pepo:dropBlocked', r); } catch (x) { /* */ } } }).catch(() => {});
    } catch (e) { log('k66 afterDrag', e && e.message); }
  }
  ipcMain.on('libhost:startDrag', (e, ids) => {
    try {
      const its = itemsOf(ids).filter(i => i.path && fs.existsSync(i.path)); if (!its.length) return;
      let icon = nativeImage.createFromPath(its[0].thumbPath || its[0].path); if (icon.isEmpty()) icon = nativeImage.createFromPath(path.join(__dirname, 'app.ico'));
      if (!icon.isEmpty()) icon = icon.resize({ width: 64 });
      if (icon.isEmpty()) icon = nativeImage.createFromDataURL('data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAGklEQVR42mP8/5+hnoEIwDiqYVTDqIbBpwEAWqIP8Z1Xh2YAAAAASUVORK5CYII=');
      const o = its.length > 1 ? { files: its.map(i => i.path), file: its[0].path, icon } : { file: its[0].path, icon };
      try { e.sender.startDrag(o); } finally { try { e.sender.send('pepo:dragDone'); } catch (x) { /* */ } } log('lib startDrag', its.length, its[0].path); k66AfterDrag(e.sender, its.map(i => i.path), its[0].thumbPath, null); try { ensureLibrary().touch(its.map(i => i.id)); } catch (e2) { /* */ }
    } catch (err) { log('startDrag', err && err.message); }
  });
  ipcMain.handle('libhost:importClipboard', ok(async o => {
    const img = clipC ? await clipC.readImage() : clipboard.readImage(); if (img.isEmpty()) throw Object.assign(new Error('剪贴板里没有图片'), { code: 'ENOENT' });
    const tmp = path.join(os.tmpdir(), 'pepo-clip-' + Date.now()); fs.mkdirSync(tmp, { recursive: true });
    const f = path.join(tmp, '剪贴板图片-' + new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19) + '.png'); fs.writeFileSync(f, img.toPNG());
    try { return await ensureLibrary().importFiles([f], Object.assign({ mode: 'copy' }, o || {})); } finally { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) { /* */ } }
  }));
  try { require('./lib/migrate').setup({ ipcMain, getLib: () => ensureLibrary(), log }); } catch (e) { log('迁移不可用', e && e.stack || e); }   // K.70
  try { require('./lib/vtrans').setup({ ipcMain, app, log }); } catch (e) { log('视频转换不可用', e && e.stack || e); }   // K.71
  if (process.env.PEPO_URLDL !== '0') { try { require('./lib/urldl_host').setup({ ipcMain, app, log, getWin, getLib: () => ensureLibrary(), send, shell, clipboard, BrowserWindow }); } catch (e) { log('链接下载不可用', e && e.stack || e); } }   // 1.5.24 从链接下载视频
  ipcMain.handle('libhost:pickEagle', ok(async () => { const r = await dialog.showOpenDialog(getWin(), { title: '选择 Eagle 资源库(.library 文件夹)', properties: ['openDirectory'] }); return r.canceled ? null : r.filePaths[0]; }));
  ipcMain.handle('libhost:pickEaglePack', ok(async () => { const r = await dialog.showOpenDialog(getWin(), { title: '选择 Eagle 素材包(.eaglepack)', properties: ['openFile'], filters: [{ name: 'Eagle 素材包', extensions: ['eaglepack'] }, { name: '所有文件', extensions: ['*'] }] }); return r.canceled ? null : r.filePaths[0]; }));
  ipcMain.handle('libhost:pickExportDir', ok(async () => { const r = await dialog.showOpenDialog(getWin(), { title: '选择导出到的文件夹', properties: ['openDirectory', 'createDirectory'] }); return r.canceled ? null : r.filePaths[0]; }));

  // ---------- 采集服务(浏览器扩展) ----------
  let collector = null; const cfgFile = path.join(userData, 'collector.json');
  const readCfg = () => { try { return JSON.parse(fs.readFileSync(cfgFile, 'utf8')); } catch (e) { return {}; } };
  const writeCfg = c => { try { fs.writeFileSync(cfgFile, JSON.stringify(c, null, 2)); } catch (e) { log('collector cfg', e); } };
  const safeName = s => String(s || '').replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').replace(/\s+/g, ' ').trim().slice(0, 80);
  function solidPng(w, h, rgb) {
    const raw = Buffer.alloc((w * 3 + 1) * h); for (let y = 0; y < h; y++) { const o = y * (w * 3 + 1); raw[o] = 0; for (let x = 0; x < w; x++) { raw[o + 1 + x * 3] = rgb[0]; raw[o + 2 + x * 3] = rgb[1]; raw[o + 3 + x * 3] = rgb[2]; } }
    const crcT = (() => { const t = []; for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
    const crc = b => { let c = 0xffffffff; for (const x of b) c = crcT[(c ^ x) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
    const chunk = (t, d) => { const l = Buffer.alloc(4); l.writeUInt32BE(d.length); const td = Buffer.concat([Buffer.from(t), d]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([l, td, c]); };
    const ih = Buffer.alloc(13); ih.writeUInt32BE(w, 0); ih.writeUInt32BE(h, 4); ih[8] = 8; ih[9] = 2;
    return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ih), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
  }
  function pickSourceUrl(item) {
    // Pixcall 对齐：来源优先「页面 URL」；没有页面时退回图片地址（http/https）
    const page = String((item && item.pageUrl) || '').trim();
    const img = String((item && item.url) || '').trim();
    if (/^https?:\/\//i.test(page)) return page;
    if (/^https?:\/\//i.test(img)) return img;
    return page || img || '';
  }
  async function importCollected(item) {
    const lib = ensureLibrary();
    let data = item.data, ext = item.ext, name = safeName(item.title || item.pageTitle) || 'web-image';
    let url = pickSourceUrl(item);
    if (item.kind === 'bookmark') {
      name = safeName(item.title || item.pageTitle || item.url) || 'bookmark'; url = String(item.url || '').trim() || url;
      if (item.thumbnail && item.thumbnail.data) { data = item.thumbnail.data; ext = item.thumbnail.ext; } else { data = solidPng(480, 300, [120, 130, 150]); ext = 'png'; }
    }
    if (!data) throw new Error('没有可保存的图片数据');
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pepo-col-')); const f = path.join(tmp, name + '.' + (ext || 'png'));
    try {
      fs.writeFileSync(f, data);
      let folder = item.folderId || null; if (folder && !lib.getFolder(folder)) folder = null;
      const note = [item.note, item.kind === 'bookmark' ? item.description : ''].filter(Boolean).join('\n');
      const tags = (item.tags || []).concat(item.kind === 'bookmark' ? ['书签'] : []);
      // 网页采集默认打「网页」标签，便于筛选；已有则不重复
      if (item.kind !== 'bookmark' && url && !tags.includes('网页')) tags.push('网页');
      const rep = await lib.importFiles([f], { mode: 'copy', folder, tags, note, url, duplicate: 'skip', all: true });
      if (folder) { recentFolderIds = [folder].concat(recentFolderIds.filter(x => x !== folder)).slice(0, 12); }
      if (rep.added.length) { collectedIds.add(rep.added[0]); return { id: rep.added[0], duplicate: false, name, url }; }
      if (rep.duplicates.length) {
        const id = rep.duplicates[0].existingId;
        // 重复入库时：若旧条目没有来源，用本次页面/图片 URL 补上
        if (url && id) {
          try {
            const cur = lib.get(id);
            if (cur && !cur.url) lib.setInfo([id], { url });
          } catch (e) { /* */ }
        }
        return { id, duplicate: true, name: rep.duplicates[0].name || name, url };
      }
      const fail = rep.failed[0] || rep.skipped[0]; throw new Error(fail && (fail.error || fail.reason) || '导入失败');
    } finally { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) { /* */ } }
  }
  function folderRows() {
    const lib = ensureLibrary(); const rows = lib.listFolders();
    return rows.map(f => ({ id: f.id, name: f.name, parentId: f.parent || null, path: (lib.folderPath(f.id) || []).join(' / ') || f.name }));
  }
  let recentFolderIds = []; const collectedIds = new Set();   // 只允许撤销本次运行中由扩展新增的素材      // 扩展保存时用过的文件夹(本次运行内,供扩展“最近文件夹”)
  async function undoCollected(ids) { const lib = ensureLibrary(); const ok = ids.filter(id => collectedIds.has(id)); ok.forEach(id => collectedIds.delete(id)); return ok.length ? lib.trash(ok) : 0; }
  // pepo:// 协议:扩展在 Pepo 未运行时“一键唤起”。main.js 的 argPaths 只接受真实存在的路径,pepo://… 会被忽略,不会误开文件。
  try { if (process.platform === 'win32' && !process.env.PEPO_NO_WINDOW && app.isPackaged) app.setAsDefaultProtocolClient('pepo'); } catch (e) { log('protocol', e && e.message); }
  async function startCollector() {
    if (!Collector || collector) return collector;
    const cfg = readCfg();
    const c = Collector.createCollector({
      token: cfg.token, appVersion: app.getVersion(),
      importHandler: importCollected, undoHandler: undoCollected,
      // 1.5.24 扩展在视频上点「保存到 Pepo」→ 交给「从链接下载视频」(lib/urldl_host)
      videoLinkHandler: async m => { const u = require('./lib/urldl_host').api; if (!u) throw new Error('「从链接下载视频」功能没有启用'); return u.startLink(m); },
      videoLinkStatus: async id => { const u = require('./lib/urldl_host').api; return u ? u.linkStatus(id) : null; },
      listFolders: async () => folderRows(),
      listTags: async () => ensureLibrary().listTags({ sort: 'count', limit: 300 }).map(t => ({ name: t.name, count: t.count })),
      getContext: async () => ({ currentFolderId: null, recentFolderIds: recentFolderIds.slice() }),
    });
    c.on('tokenChanged', t => { const x = readCfg(); x.token = t; writeCfg(x); });
    c.on('paired', origin => { const x = readCfg(); x.token = c.token; writeCfg(x); send({ type: 'collector-paired', origin }); });
    c.on('saved', (item, result) => { send({ type: 'collector-saved', kind: item.kind, id: result && result.id, duplicate: !!(result && result.duplicate) }); try { if (global.__pepoBoardCollect) global.__pepoBoardCollect(item, result); } catch (e) { /* 20261205-p6 扩展采集同时放进画板 */ } });
    try { const r = await c.start(); log('采集服务已启动', JSON.stringify(r)); if (!cfg.token || cfg.token !== c.token) { cfg.token = c.token; writeCfg(cfg); } collector = c; } catch (e) { log('采集服务启动失败', e && e.message); }
    return collector;
  }
  const colStatus = () => collector ? { enabled: true, listening: collector.listening, port: collector.port, host: collector.host, code: collector.pairingCode, stats: collector.stats || null } : { enabled: false, listening: false };
  ipcMain.handle('collector:status', ok(() => colStatus()));
  ipcMain.handle('collector:newCode', ok(async () => { await startCollector(); if (!collector) throw new Error('采集服务未能启动'); collector.newPairingCode(); return colStatus(); }));
  ipcMain.handle('collector:reset', ok(async () => { await startCollector(); if (collector) collector.regenerateToken(); return colStatus(); }));
  ipcMain.handle('collector:setEnabled', ok(async on => {
    const x = readCfg(); x.enabled = !!on; writeCfg(x);
    if (on) { await startCollector(); if (collector) collector.newPairingCode(); } else if (collector) { await collector.stop(); collector = null; }
    return colStatus();
  }));
  ipcMain.handle('collector:openExtensionDir', ok(async () => {
    const roots = [path.dirname(process.execPath), process.resourcesPath, path.join(__dirname, '..', '..'), __dirname, path.join(__dirname, '..')].filter(Boolean);
    for (const r of roots) { const d = path.join(r, 'extension'); if (fs.existsSync(path.join(d, 'manifest.json'))) { await shell.openPath(d); return d; } }
    throw new Error('找不到随包的浏览器扩展文件夹(extension)');
  }));
  // 1.5.1 安装向导:扩展目录 / 已装浏览器 / 用浏览器打开 扩展程序 页
  function findExtDir() {
    const roots = [path.dirname(process.execPath), process.resourcesPath, path.join(__dirname, '..', '..'), __dirname, path.join(__dirname, '..')].filter(Boolean);
    for (const r of roots) { const d = path.join(r, 'extension'); if (fs.existsSync(path.join(d, 'manifest.json'))) return d; }
    return null;
  }
  function findBrowsers() {
    const E = process.env, out = { chrome: null, edge: null };
    const cand = {
      chrome: [E.PROGRAMFILES, E['PROGRAMFILES(X86)'], E.LOCALAPPDATA].filter(Boolean).map(b => path.join(b, 'Google', 'Chrome', 'Application', 'chrome.exe')).concat(process.platform === 'darwin' ? ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'] : [], process.platform === 'linux' ? ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium'] : []),
      edge: [E['PROGRAMFILES(X86)'], E.PROGRAMFILES, E.LOCALAPPDATA].filter(Boolean).map(b => path.join(b, 'Microsoft', 'Edge', 'Application', 'msedge.exe')).concat(process.platform === 'darwin' ? ['/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'] : [], process.platform === 'linux' ? ['/usr/bin/microsoft-edge', '/usr/bin/microsoft-edge-stable'] : []),
    };
    for (const k of Object.keys(cand)) out[k] = cand[k].find(f => { try { return fs.existsSync(f); } catch (_) { return false; } }) || null;
    return out;
  }
  ipcMain.handle('collector:extInfo', ok(async () => {
    const dir = findExtDir(); let version = '';
    try { version = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8')).version; } catch (_) {}
    let zip = null; for (const r of [path.dirname(process.execPath), process.resourcesPath, path.join(__dirname, '..', '..')].filter(Boolean)) { try { const z = fs.readdirSync(r).find(n => /\.zip$/i.test(n) && /扩展|extension/i.test(n)); if (z) { zip = path.join(r, z); break; } } catch (_) {} }
    return { dir, zip, version, browsers: findBrowsers(), platform: process.platform };
  }));
  ipcMain.handle('collector:openBrowserExt', ok(async o => {
    const b = findBrowsers(); const which = o && o.browser === 'edge' ? 'edge' : 'chrome';
    if (!b[which]) throw new Error((which === 'edge' ? 'Edge' : 'Chrome') + ' 没有安装在常见位置,请手动在浏览器地址栏输入 ' + (which === 'edge' ? 'edge' : 'chrome') + '://extensions');
    const { spawn } = require('child_process');
    const c = spawn(b[which], [(which === 'edge' ? 'edge' : 'chrome') + '://extensions'], { detached: true, stdio: 'ignore' }); c.on('error', () => {}); c.unref();
    return { exe: b[which] };
  }));
  ipcMain.handle('collector:importUrl', ok(async o => {      // 从网页拖进 Pepo 窗口的图片(application/x-pepo-image)
    if (!Collector || !o || !o.url) throw new Error('缺少图片地址');
    const r = await Collector.downloadImage(o.url, { referer: o.pageUrl || '' });
    const s = Collector.sniffImage(r.data); if (!s) throw new Error('下载的内容不是图片');
    return importCollected({ kind: 'image', data: r.data, ext: s.ext, mime: s.mime, title: o.title, pageTitle: o.pageTitle, pageUrl: o.pageUrl, url: o.url, tags: o.tags || [], folderId: o.folderId || null, note: '' });
  }));
  ipcMain.handle('collector:importDataUrl', ok(async o => {
    if (!Collector || !o || !o.dataURL) throw new Error('缺少图片数据');
    const p = Collector.parseDataURL(o.dataURL, 200 * 1024 * 1024); const s = Collector.sniffImage(p.data); if (!s) throw new Error('不是图片');
    return importCollected({ kind: 'image', data: p.data, ext: s.ext, mime: s.mime, title: o.title, pageUrl: o.pageUrl, url: o.url || '', tags: o.tags || [], folderId: o.folderId || null, note: '' });
  }));
  const cfg0 = readCfg(); if (cfg0.enabled !== false) app.whenReady().then(() => startCollector()).catch(e => log('startCollector', e));
  return { mgr, ensureLibrary, startCollector, snipHost, boardHost, fsyncHost };
}
module.exports = { init };
