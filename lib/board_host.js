'use strict';
/**
 * Pepo · 项目画板宿主（对标 PureRef 2.0 并全面加强）
 * 窗口：置顶 / 贴应用 / 沉底 / 锁窗 / 穿透 / Overlay 浮动图
 * 存盘：.pepoboard.json + assets/
 * 加图：看图当前 / 库选中 / 搜图 / 文件 / 拖入
 * 互通：跳转看图 / 与看图同步对比
 * PEPO_BOARD=0 可关闭。
 */
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { pathToFileURL } = require('url');

const P6_MEDIA = new Set(['video', 'audio', 'file']);   // 20261205-p6 视频 / 音频 / 附件
const IMG_EXT = new Set(['.jpg', '.jpeg', '.png', '.webp', '.gif', '.bmp', '.tif', '.tiff', '.avif', '.svg', '.heic', '.jxl', '.psd']);

function init(ctx) {
  const { BrowserWindow, ipcMain, dialog, nativeTheme, getWin, log, app, mgr, openPathsAsync, shell } = ctx;
  let globalShortcut = null;
  try { globalShortcut = require('electron').globalShortcut; } catch (e) { /* */ }

  let boardWin = null;
  /** @type {'normal'|'top'|'topOfApp'|'bottom'} */
  let windowMode = 'normal';
  let alwaysOnTop = false;
  let clickThrough = false;
  let windowLocked = false;
  let overlayMode = false;
  let projectPath = null;
  let shortcutReg = false;
  /* P2 第二期：记住上次画板 + 存回素材库回调 */
  let libSaver = null;
  const P2_STATE = (() => { try { return path.join(app.getPath('userData'), 'board-state.json'); } catch (e) { return null; } })();
  function p2Read() { try { return JSON.parse(fs.readFileSync(P2_STATE, 'utf8')) || {}; } catch (e) { return {}; } }
  function p2Write(patch) { try { if (!P2_STATE) return; const o = Object.assign(p2Read(), patch); fs.writeFileSync(P2_STATE + '.tmp', JSON.stringify(o, null, 1)); fs.renameSync(P2_STATE + '.tmp', P2_STATE); } catch (e) { log && log('board state write', e && e.message); } }
  let p6api = null;   // 20261205-p6
  const p6C = () => { try { const c = p2Read().p6Chrome; if (Array.isArray(c) && c.length === 2 && /^#[0-9a-f]{6}$/i.test(c[0])) return c; } catch (e) { /* */ } return [BOARD_CHROME, BOARD_CHROME_FG]; };   // 标题栏跟随画板主题
  let p4api = null;   // 20261204-p4：画板库 / 导图导入导出 / 模板
  let p5api = null, p5ShowInactive = false;   // 20261204-p5：截图收件箱 / 出处；截图送达时不抢焦点
  function setProjectPath(p) { projectPath = p || null; if (p) { p2Write({ lastProjectPath: p, lastAt: Date.now() }); try { p4api && p4api.addRecent(p); } catch (e) { /* */ } } }
  function boardName(p) { p = p === undefined ? projectPath : p; return p ? path.basename(p).replace(/\.pepoboard\.json$/i, '').replace(/\.json$/i, '') : '未命名画板'; }
  let recreatePending = null;
  let allowClose = false;

  // 1.5.2n：画板窗口跟主 Pepo 一样深色原生标题栏（accentColor + DWM immersive dark），
  // 避免 Win「标题栏强调色」浅蓝条与深色工具栏/画布割裂。PEPO_NO_DWM=1 关闭。
  const BOARD_CHROME = '#1e1e1e';
  const BOARD_CHROME_FG = '#f5f5f7';
  const boardDwm = { last: '', busy: false, next: null, accent: '' };
  function hexRgb(c) {
    const m = /^#([0-9a-f]{6})$/i.exec(String(c || ''));
    if (!m) return null;
    const n = parseInt(m[1], 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  }
  function colorRef(rgb) { return rgb[0] | (rgb[1] << 8) | (rgb[2] << 16); }
  function boardDwmPlan(color, text) {
    const c = hexRgb(color) || [30, 30, 30];
    const dark = (0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]) < 128;
    const t = hexRgb(text) || (dark ? [245, 245, 247] : [29, 29, 31]);
    let build = 0;
    try { build = +String(require('os').release()).split('.')[2] || 0; } catch (_) { /* */ }
    const attrs = [];
    if (build >= 17763) attrs.push([build >= 18985 ? 20 : 19, dark ? 1 : 0]); // DWMWA_USE_IMMERSIVE_DARK_MODE
    if (build >= 22000) attrs.push([36, colorRef(t)]); // DWMWA_TEXT_COLOR
    return { dark, build, attrs };
  }
  function boardDwmScript(hwnd, attrs) {
    return "$ErrorActionPreference='Stop';Add-Type -TypeDefinition 'using System;using System.Runtime.InteropServices;public static class PepoBoardDwm{[DllImport(\"dwmapi.dll\")]public static extern int DwmSetWindowAttribute(IntPtr h,int a,ref int v,int s);}';" +
      '$h=[IntPtr][Int64]' + hwnd + ';$r=@();' +
      attrs.map(([a, v]) => '$v=[int]' + v + ';$r+=[PepoBoardDwm]::DwmSetWindowAttribute($h,' + a + ',[ref]$v,4);').join('') +
      "$r -join ','";
  }
  function applyBoardAccent(w, color) {
    if (process.platform !== 'win32' || process.env.PEPO_NO_DWM === '1' || !w || w.isDestroyed() || typeof w.setAccentColor !== 'function' || !hexRgb(color)) return;
    try {
      // 画板可重建窗口：不按全局色缓存跳过，确保新 HWND 也刷成工具栏色
      w.setAccentColor(color);
      boardDwm.accent = color;
    } catch (err) { log && log('board accent', err && err.message); }
  }
  function applyBoardDwm(w, color, text) {
    color = color || BOARD_CHROME;
    text = text || BOARD_CHROME_FG;
    applyBoardAccent(w, color);
    if (process.platform !== 'win32' || process.env.PEPO_NO_DWM === '1' || !w || w.isDestroyed()) return;
    try {
      const plan = boardDwmPlan(color, text);
      if (!plan.attrs.length) return;
      const buf = w.getNativeWindowHandle();
      const hwnd = buf.length >= 8 ? buf.readBigUInt64LE(0).toString() : String(buf.readUInt32LE(0));
      const key = hwnd + '|' + JSON.stringify(plan.attrs);
      if (key === boardDwm.last) return;
      if (boardDwm.busy) { boardDwm.next = [w, color, text]; return; }
      boardDwm.busy = true;
      boardDwm.last = key;
      const t0 = Date.now();
      // 1.5.2s: 常驻原生助手设置（~1 ms）；以前 PowerShell 每次让主线程卡 ~0.8 s。助手不可用才回退 PowerShell
      if (app && typeof app.pepoDwm === 'function' && process.env.PEPO_DWM_PS !== '1' && !boardDwm.psFallback) {
        Promise.resolve(app.pepoDwm(hwnd, plan.attrs)).catch(() => null).then(r => {
          boardDwm.busy = false;
          if (r) { log && log('board dwm', 'helper', 'hr=' + r.hr.join(','), (Date.now() - t0) + 'ms'); }
          else { boardDwm.last = ''; boardDwm.psFallback = true; }
          const n = boardDwm.next; boardDwm.next = null;
          if (n) applyBoardDwm(...n); else if (!r && w && !w.isDestroyed()) applyBoardDwm(w, color, text);
        });
        return;
      }
      const enc = Buffer.from(boardDwmScript(hwnd, plan.attrs), 'utf16le').toString('base64');
      require('child_process').execFile(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-EncodedCommand', enc],
        { windowsHide: true, timeout: 20000 },
        (err, so, se) => {
          log && log('board dwm', 'build=' + plan.build, 'dark=' + plan.dark, 'hr=' + String(so || '').trim(), err ? 'err=' + (err.message || err) : '', String(se || '').trim().slice(0, 160), (Date.now() - t0) + 'ms');
          if (err) boardDwm.last = '';
          boardDwm.busy = false;
          const n = boardDwm.next; boardDwm.next = null;
          if (n) applyBoardDwm(...n);
        }
      );
    } catch (err) { boardDwm.busy = false; log && log('board dwm', err && err.message); }
  }


  const ok = fn => async (_e, ...a) => {
    try { return { ok: true, data: await fn(...a) }; }
    catch (e) { return { ok: false, error: (e && e.message) || String(e), code: (e && e.code) || 'EFAIL' }; }
  };

  function sendBoard(ch, payload) {
    if (boardWin && !boardWin.isDestroyed()) {
      try { boardWin.webContents.send(ch, payload); } catch (e) { /* */ }
    }
  }

  function pushState() {
    sendBoard('board:state', {
      windowMode, alwaysOnTop, clickThrough, windowLocked, overlayMode, projectPath,
    });
  }

  function applyClickThrough() {
    if (!boardWin || boardWin.isDestroyed()) return;
    try {
      if (clickThrough) boardWin.setIgnoreMouseEvents(true, { forward: true });
      else boardWin.setIgnoreMouseEvents(false);
    } catch (e) { log && log('board clickThrough', e && e.message); }
  }

  function applyWindowLock() {
    if (!boardWin || boardWin.isDestroyed()) return;
    try {
      boardWin.setMovable(!windowLocked);
      boardWin.setResizable(!windowLocked);
      if (typeof boardWin.setMinimizable === 'function') boardWin.setMinimizable(!windowLocked);
    } catch (e) { log && log('board windowLock', e && e.message); }
  }

  function clearParent() {
    if (!boardWin || boardWin.isDestroyed()) return;
    try { boardWin.setParentWindow(null); } catch (e) { /* */ }
  }

  function applyTopOfApp() {
    if (!boardWin || boardWin.isDestroyed()) return;
    const main = getWin && getWin();
    if (main && !main.isDestroyed()) {
      try { boardWin.setParentWindow(main); } catch (e) { log && log('board parent', e && e.message); }
    }
  }

  /** 沉底：最大化并尽量退到其他窗口后面（Windows 用 SetWindowPos HWND_BOTTOM） */
  function applyAlwaysOnBottom() {
    if (!boardWin || boardWin.isDestroyed()) return;
    try {
      boardWin.setAlwaysOnTop(false);
      if (!boardWin.isMaximized()) boardWin.maximize();
    } catch (e) { /* */ }
    if (process.platform === 'win32') {
      try {
        const hwndBuf = boardWin.getNativeWindowHandle();
        // 64/32 位 HWND
        const hwnd = process.arch === 'x64' || process.arch === 'arm64'
          ? (hwndBuf.readBigUInt64LE ? Number(hwndBuf.readBigUInt64LE(0)) : hwndBuf.readUInt32LE(0))
          : hwndBuf.readUInt32LE(0);
        const ps = `
Add-Type @"
using System; using System.Runtime.InteropServices;
public class Win {
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr a, int x, int y, int cx, int cy, uint f);
  public static readonly IntPtr BOTTOM = new IntPtr(1);
}
"@
[Win]::SetWindowPos([IntPtr]${hwnd}, [Win]::BOTTOM, 0,0,0,0, 0x0001 -bor 0x0002 -bor 0x0010) | Out-Null
`;
        require('child_process').execFile('powershell.exe', ['-NoProfile', '-Command', ps], { windowsHide: true }, () => {});
      } catch (e) { log && log('board bottom', e && e.message); }
    }
    const main = getWin && getWin();
    if (main && !main.isDestroyed()) {
      try { setTimeout(() => { try { main.focus(); } catch (e2) { /* */ } }, 80); } catch (e) { /* */ }
    }
  }

  function applyWindowMode() {
    if (!boardWin || boardWin.isDestroyed()) return;
    alwaysOnTop = windowMode === 'top';
    clearParent();
    try {
      if (windowMode === 'top') {
        boardWin.setAlwaysOnTop(true);
      } else if (windowMode === 'topOfApp') {
        boardWin.setAlwaysOnTop(false);
        applyTopOfApp();
      } else if (windowMode === 'bottom') {
        applyAlwaysOnBottom();
      } else {
        boardWin.setAlwaysOnTop(false);
      }
    } catch (e) { log && log('board windowMode', e && e.message); }
  }

  function registerShortcut() {
    if (!globalShortcut || shortcutReg) return;
    try {
      const okReg = globalShortcut.register('CommandOrControl+Shift+T', () => {
        setClickThrough(!clickThrough);
      });
      shortcutReg = !!okReg;
    } catch (e) { log && log('board shortcut', e && e.message); }
  }

  function unregisterShortcut() {
    if (!globalShortcut || !shortcutReg) return;
    try { globalShortcut.unregister('CommandOrControl+Shift+T'); } catch (e) { /* */ }
    shortcutReg = false;
  }

  function boardHtml() {
    return path.join(__dirname, '..', 'ui', 'board', 'board.html');
  }

  function createBoard(forceRecreate) {
    if (boardWin && !boardWin.isDestroyed() && !forceRecreate) {
      if (boardWin.isMinimized()) boardWin.restore();
      boardWin.focus();
      return boardWin;
    }
    let bounds = null;
    if (boardWin && !boardWin.isDestroyed()) {
      try { bounds = boardWin.getBounds(); } catch (e) { /* */ }
      try {
        allowClose = true;
        boardWin.removeAllListeners('closed');
        boardWin.removeAllListeners('close');
        boardWin.destroy();
      } catch (e) { /* */ }
      boardWin = null;
      boardDwm.last = '';
      boardDwm.accent = '';
    }
    const preload = path.join(__dirname, '..', 'preload.js');
    const opts = {
      width: (bounds && bounds.width) || 1180,
      height: (bounds && bounds.height) || 780,
      x: bounds ? bounds.x : undefined,
      y: bounds ? bounds.y : undefined,
      minWidth: 640,
      minHeight: 420,
      title: 'Pepo · 项目画板',
      icon: path.join(__dirname, '..', 'app.ico'),
      backgroundColor: overlayMode ? '#00000000' : p6C()[0], // 1.5.2m/n：与看图 #1e1e1e 一致
      transparent: !!overlayMode,
      hasShadow: !overlayMode,
      alwaysOnTop: windowMode === 'top',
      autoHideMenuBar: true,
      show: false,
      // 1.5.2n：与主窗一致 — Win 原生标题栏跟工具栏同色，不用系统强调蓝
      ...(process.platform === 'win32' && process.env.PEPO_NO_DWM !== '1' && !overlayMode
        ? { accentColor: p6C()[0] }
        : {}),
      webPreferences: {
        preload,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: false,
        webSecurity: false,
        backgroundThrottling: false,
      },
    };
    boardWin = new BrowserWindow(opts);
    boardWin.removeMenu();
    boardWin.setMenuBarVisibility(false);
    // 创建即刷深色标题栏；激活时 Win 可能把强调色盖回来，再刷一次
    if (!overlayMode) applyBoardDwm(boardWin, p6C()[0], p6C()[1]);
    boardWin.on('focus', () => { if (!overlayMode) applyBoardDwm(boardWin, p6C()[0], p6C()[1]); });
    boardWin.on('show', () => { if (!overlayMode) applyBoardDwm(boardWin, p6C()[0], p6C()[1]); });
    boardWin.once('ready-to-show', () => {
      try {
        if (boardWin && !boardWin.isDestroyed()) {
          if (!overlayMode) applyBoardDwm(boardWin, p6C()[0], p6C()[1]);
          applyWindowMode();
          applyWindowLock();
          applyClickThrough();
          if (p5ShowInactive) { p5ShowInactive = false; boardWin.showInactive(); } else boardWin.show();   // 20261204-p5
          pushState();
        }
      } catch (e) { /* */ }
    });
    boardWin.on('close', (e) => {
      // Overlay 重建用 destroy，不走拦截；普通关窗询问未保存
      if (allowClose || recreatePending) return;
      e.preventDefault();
      handleCloseRequest().catch(err => log && log('board close', err && err.message));
    });
    boardWin.on('closed', () => {
      boardWin = null;
      clickThrough = false;
      allowClose = false;
    });
    boardWin.webContents.on('did-fail-load', (_e, code, desc) => log && log('board fail-load', code, desc));
    const restoreAfterLoad = () => {
      const pend = recreatePending;
      recreatePending = null;
      if (!pend) return;
      try {
        sendBoard('board:restoreSession', pend);
      } catch (err) { log && log('board restoreSession', err && err.message); }
    };
    boardWin.webContents.on('did-finish-load', () => {
      if (recreatePending) setTimeout(restoreAfterLoad, 40);
    });
    boardWin.loadFile(boardHtml()).catch(err => log && log('board loadFile', err && err.message));
    registerShortcut();
    return boardWin;
  }

  function openBoard(opts) {
    opts = opts || {};
    const w = createBoard(!!opts.forceRecreate);
    if (opts.paths && opts.paths.length) {
      const once = () => {
        try { w.webContents.removeListener('did-finish-load', once); } catch (e) { /* */ }
        addPaths(opts.paths, opts);
      };
      if (w.webContents.isLoading()) w.webContents.once('did-finish-load', once);
      else setImmediate(() => addPaths(opts.paths, opts));
    }
    return {
      open: true, windowMode, alwaysOnTop, clickThrough, windowLocked, overlayMode, projectPath,
    };
  }

  function setWindowMode(mode) {
    const allowed = ['normal', 'top', 'topOfApp', 'bottom'];
    windowMode = allowed.includes(mode) ? mode : 'normal';
    alwaysOnTop = windowMode === 'top';
    applyWindowMode();
    pushState();
    return { windowMode, alwaysOnTop };
  }

  function setTop(on) {
    return setWindowMode(on ? 'top' : (windowMode === 'top' ? 'normal' : windowMode));
  }

  function setClickThrough(on) {
    clickThrough = !!on;
    applyClickThrough();
    pushState();
    return { clickThrough };
  }

  function setIgnoreMouseTemp(ignore) {
    if (!boardWin || boardWin.isDestroyed()) return { ok: true };
    if (!clickThrough) return { clickThrough: false };
    try {
      if (ignore) boardWin.setIgnoreMouseEvents(true, { forward: true });
      else boardWin.setIgnoreMouseEvents(false);
    } catch (e) { /* */ }
    return { clickThrough, tempIgnore: !!ignore };
  }

  function setWindowLock(on) {
    windowLocked = !!on;
    applyWindowLock();
    pushState();
    return { windowLocked };
  }

  async function captureSession() {
    if (!boardWin || boardWin.isDestroyed()) return null;
    try {
      const sess = await boardWin.webContents.executeJavaScript(
        `(function(){ try { return (typeof window.__pepoBoardSession === 'function') ? window.__pepoBoardSession() : null; } catch (e) { return null; } })()`
      );
      return sess && typeof sess === 'object' ? sess : null;
    } catch (e) {
      log && log('board captureSession', e && e.message);
      return null;
    }
  }

  async function askRendererSave() {
    if (!boardWin || boardWin.isDestroyed()) return false;
    try {
      const okSave = await boardWin.webContents.executeJavaScript(
        `(async function(){ try { return (typeof window.__pepoBoardSave === 'function') ? !!(await window.__pepoBoardSave()) : false; } catch (e) { return false; } })()`
      );
      return !!okSave;
    } catch (e) {
      log && log('board askSave', e && e.message);
      return false;
    }
  }

  async function handleCloseRequest() {
    const w = boardWin;
    if (!w || w.isDestroyed()) return;
    const sess = await captureSession();
    try { p3VersionsFromSession(sess, 'close'); } catch (e) { log && log('board hist close', e && e.message); }
    if (!sess || !sess.dirty) {
      allowClose = true;
      try { w.close(); } catch (e) { try { w.destroy(); } catch (e2) { /* */ } }
      return;
    }
    const r = await dialog.showMessageBox(w, {
      type: 'question',
      buttons: ['保存', '不保存', '取消'],
      defaultId: 0,
      cancelId: 2,
      noLink: true,
      title: '未保存的画板',
      message: '画板有未保存的更改，要保存吗？',
      detail: (Array.isArray(sess.dirtyNames) && sess.dirtyNames.length > 1) ? ('未保存的标签：' + sess.dirtyNames.join('、')) : (sess.path ? String(sess.path) : (sess.dirtyNames && sess.dirtyNames[0]) || '未命名画板'),
    });
    if (r.response === 2) return; // 取消
    if (r.response === 0) {
      const saved = await askRendererSave();
      if (!saved) return; // 用户取消另存为等
    }
    allowClose = true;
    try { w.close(); } catch (e) { try { w.destroy(); } catch (e2) { /* */ } }
  }

  async function setOverlay(on) {
    const next = !!on;
    if (next === overlayMode && boardWin && !boardWin.isDestroyed()) {
      pushState();
      return { overlayMode };
    }
    // Overlay 需要 transparent 窗口：重建前暂存渲染进程会话，重建后还原，不丢未保存内容
    let sess = null;
    const had = !!(boardWin && !boardWin.isDestroyed());
    if (had) {
      sess = await captureSession();
      if (sess) recreatePending = sess;
    }
    overlayMode = next;
    if (had) {
      allowClose = true; // destroy 路径跳过 dirty 拦截
      createBoard(true);
      allowClose = false;
    }
    pushState();
    return { overlayMode, restored: !!sess };
  }

  function normalizePaths(paths) {
    return [].concat(paths || []).map(p => String(p || '').trim()).filter(p => p && path.isAbsolute(p));
  }

  function fileUrl(p) {
    try { return pathToFileURL(p).href; } catch (e) { return ''; }
  }

  function addPaths(paths, o) {
    o = o || {};
    const list = [];
    for (const p of normalizePaths(paths)) {
      try {
        if (!fs.existsSync(p) || !fs.statSync(p).isFile()) continue;
        const ext = path.extname(p).toLowerCase();
        const c6 = p6api ? p6api.classify(p) : { type: 'image' };   // 20261205-p6：视频 / 音频 / 附件也能放进画板
        list.push(Object.assign({
          id: (c6.type === 'image' ? 'img_' : c6.type.slice(0, 3) + '_') + crypto.randomBytes(6).toString('hex'),
          type: c6.type,
          path: p,
          url: fileUrl(p),
          name: path.basename(p),
          ext: ext.replace(/^\./, ''),
        }, c6.x6 ? { x6: c6.x6 } : {}));
      } catch (e) { /* skip */ }
    }
    if (list.length) sendBoard('board:addItems', { items: list, layout: o.layout || 'cascade', noFit: !!o.noFit, toast: o.toast || '', select: !!o.select });
    return { added: list.length, items: list };
  }

  async function askViewerCurrent() {
    const main = getWin && getWin();
    if (!main || main.isDestroyed()) return null;
    try {
      const r = await main.webContents.executeJavaScript(`(function(){
        try {
          if (window.__pepoBoardSources && typeof window.__pepoBoardSources.getCurrentPath === 'function')
            return window.__pepoBoardSources.getCurrentPath();
          var it = (window.__viewer && window.__viewer.items && window.__viewer.idx >= 0) ? window.__viewer.items[window.__viewer.idx] : null;
          return (it && (it.fpath || it.path)) || null;
        } catch (e) { return null; }
      })()`, true);
      return typeof r === 'string' && r ? r : null;
    } catch (e) {
      return null;
    }
  }

  async function askLibrarySelection() {
    const main = getWin && getWin();
    if (!main || main.isDestroyed()) return [];
    try {
      const r = await main.webContents.executeJavaScript(`(function(){
        try {
          if (window.__pepoBoardSources && typeof window.__pepoBoardSources.getLibraryPaths === 'function')
            return window.__pepoBoardSources.getLibraryPaths();
          var PL = window.PepoLibraryUI;
          if (!PL || typeof PL.selItems !== 'function') return [];
          return PL.selItems().map(function(it){ return it && it.path; }).filter(Boolean);
        } catch (e) { return []; }
      })()`, true);
      return Array.isArray(r) ? r.filter(p => typeof p === 'string' && p) : [];
    } catch (e) {
      return [];
    }
  }

  function decorateLibItem(it) {
    if (!it) return null;
    const thumb = it.thumbPath || '';
    const p = it.path || '';
    return {
      id: it.id,
      name: it.name || (p ? path.basename(p) : ''),
      path: p,
      ext: it.ext || '',
      kind: it.kind || '',
      width: it.width || 0,
      height: it.height || 0,
      thumbUrl: thumb ? fileUrl(thumb) : (p ? fileUrl(p) : ''),
      thumbPath: thumb || '',
      fileUrl: p ? fileUrl(p) : '',
      star: it.star || 0,
      tags: it.tags || [],
    };
  }

  /* P2 第二期：搜索 + 颜色容差 + 类型筛选 + 实时计数 */
  const P2_KINDS = { image: { kind: 'image', noGif: true }, gif: { formats: ['gif'] }, psd: { kind: 'psd' }, video: { kind: 'video' } };
  function p2Filter(q, o) {
    const f = {};
    if (q) f.text = q;
    const hex = String(o.color || '').trim();
    if (/^#?[0-9a-f]{6}$/i.test(hex)) {
      const tol = Math.max(4, Math.min(60, +o.tolerance || 18));
      f.rules = [{ field: 'color', op: 'near', value: hex[0] === '#' ? hex : '#' + hex, tolerance: tol, minRatio: 0.05 }];
    }
    if (!q && !f.rules && !o.kind) f.view = o.view || 'recent';
    return f;
  }
  function p2ApplyKind(f, kind) {
    const k = P2_KINDS[kind]; if (!k) return f;
    const g = Object.assign({}, f);
    if (k.kind) g.kind = k.kind;
    if (k.formats) g.formats = k.formats;
    if (k.noGif) g.rules = (g.rules || []).concat([{ field: 'ext', op: 'isNot', value: 'gif' }]);
    return g;
  }
  function searchLibrary(query, o) {
    o = o || {};
    if (!mgr) throw Object.assign(new Error('素材库未接入'), { code: 'ENOLIB' });
    const lib = mgr.current && mgr.current();
    if (!lib) throw Object.assign(new Error('没有打开的素材库（请先在 Pepo 打开素材库）'), { code: 'ENOLIB' });
    const q = String(query || '').trim();
    const limit = Math.min(200, Math.max(1, +(o.limit || 48)));
    const base = p2Filter(q, o);
    const sort = o.sort || (base.view === 'recent' ? 'lastUsed' : 'addedAt');
    const filter = Object.assign(p2ApplyKind(base, o.kind), { limit, offset: +(o.offset || 0), sort, order: o.order || 'desc' });
    let r = lib.search(filter);
    if (base.view === 'recent' && !(r.items || []).length && !filter.offset) {   // 还没有「最近使用」→ 显示最新入库
      delete base.view; r = lib.search(Object.assign({}, base, { limit, offset: 0, sort: 'addedAt', order: 'desc' }));
    }
    const items = (r.items || []).map(decorateLibItem).filter(Boolean);
    const cbase = Object.assign({}, base); delete cbase.view;   // 计数按全库（不只最近使用）
    let counts = null;
    if (o.counts) {
      counts = {};
      for (const k of ['', 'image', 'gif', 'psd', 'video']) {
        try { counts[k || 'all'] = lib.search(Object.assign(p2ApplyKind(cbase, k), { limit: 1, offset: 0, sort: 'addedAt', order: 'desc' })).total || 0; } catch (e) { counts[k || 'all'] = null; }
      }
    }
    return {
      total: r.total != null ? r.total : items.length,
      counts,
      recent: base.view === 'recent',
      items,
      libName: lib.name || '',
      libId: lib.id || '',
    };
  }

  /* P2 第二期：文件夹一键生成画板（子文件夹 → 画框） */
  const P2_WEB_EXT = new Set(['.jpg', '.jpeg', '.jfif', '.png', '.webp', '.gif', '.bmp', '.avif', '.svg']);
  const P2_MAX = 500;
  function p2ListImages(dir, depth, out, cap) {
    let ents = [];
    try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return out; }
    ents.sort((a, b) => a.name.localeCompare(b.name, 'zh-Hans-CN', { numeric: true }));
    for (const e of ents) {
      if (out.length >= cap) break;
      if (e.isFile() && P2_WEB_EXT.has(path.extname(e.name).toLowerCase())) out.push(path.join(dir, e.name));
    }
    if (depth > 0) for (const e of ents) {
      if (out.length >= cap) break;
      if (e.isDirectory() && !/^[.$]/.test(e.name)) p2ListImages(path.join(dir, e.name), depth - 1, out, cap);
    }
    return out;
  }
  function framesFromDisk(dir) {
    if (!dir || !fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) throw Object.assign(new Error('文件夹不存在'), { code: 'ENOENT' });
    let ents = [];
    try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { throw Object.assign(new Error('无法读取文件夹：' + e.message), { code: 'EIO' }); }
    const subs = ents.filter(e => e.isDirectory() && !/^[.$]/.test(e.name)).map(e => e.name).sort((a, b) => a.localeCompare(b, 'zh-Hans-CN', { numeric: true }));
    const frames = []; let used = 0, skipped = 0;
    const top = p2ListImages(dir, 0, [], P2_MAX);
    if (top.length) { frames.push({ title: path.basename(dir) + '（本层）', paths: top }); used += top.length; }
    for (const n of subs) {
      const all = p2ListImages(path.join(dir, n), 3, [], P2_MAX + 1);
      if (!all.length) continue;
      const room = P2_MAX - used;
      if (room <= 0) { skipped += all.length; continue; }
      const take = all.slice(0, room); skipped += all.length - take.length;
      frames.push({ title: n, paths: take }); used += take.length;
    }
    return { title: path.basename(dir), frames, total: used, skipped, source: dir };
  }
  function libFolderList() {
    const lib = mgr && mgr.current && mgr.current();
    if (!lib) throw Object.assign(new Error('没有打开的素材库'), { code: 'ENOLIB' });
    const out = [];
    const walk = (nodes, depth) => { for (const n of nodes || []) { out.push({ id: n.id, name: n.name, depth, total: n.total || 0, children: (n.children || []).length }); walk(n.children, depth + 1); } };
    walk(lib.folderTree ? lib.folderTree() : [], 0);
    return { libName: lib.name || '', folders: out };
  }
  function libItemPath(it) {
    const ext = '.' + String(it.ext || '').toLowerCase();
    if (it.path && P2_WEB_EXT.has(ext)) return it.path;
    if (it.thumbPath && fs.existsSync(it.thumbPath)) return it.thumbPath;   // PSD / 视频等：用缩略图
    return null;
  }
  function framesFromLibFolder(folderId) {
    const lib = mgr && mgr.current && mgr.current();
    if (!lib) throw Object.assign(new Error('没有打开的素材库'), { code: 'ENOLIB' });
    const tree = lib.folderTree ? lib.folderTree() : [];
    let node = null;
    const find = ns => { for (const n of ns || []) { if (n.id === folderId) { node = n; return; } find(n.children); if (node) return; } };
    find(tree);
    if (!node) throw Object.assign(new Error('素材库文件夹不存在'), { code: 'ENOENT' });
    const frames = []; let used = 0, skipped = 0;
    const take = (title, filter) => {
      const r = lib.search(Object.assign({ limit: P2_MAX + 1, offset: 0, sort: 'manual' }, filter));
      const ps = (r.items || []).map(libItemPath).filter(Boolean);
      if (!ps.length) return;
      const room = P2_MAX - used; if (room <= 0) { skipped += ps.length; return; }
      const t = ps.slice(0, room); skipped += ps.length - t.length + Math.max(0, (r.total || 0) - (r.items || []).length);
      frames.push({ title, paths: t }); used += t.length;
    };
    const safe = (title, filter) => { try { take(title, filter); } catch (e) { try { take(title, Object.assign({}, filter, { sort: 'addedAt' })); } catch (x) { log && log('board libframes', x && x.message); } } };
    safe(node.name + (node.children.length ? '（本层）' : ''), { folder: node.id, recursive: false });
    for (const c of node.children || []) safe(c.name, { folder: c.id, recursive: true });
    return { title: node.name, frames, total: used, skipped, source: '素材库 / ' + node.name };
  }
  function sendFrames(res) {
    const payload = {
      title: res.title,
      frames: res.frames.map(fr => ({ title: fr.title, items: fr.paths.map(p => ({ id: 'img_' + crypto.randomBytes(6).toString('hex'), type: 'image', path: p, url: fileUrl(p), name: path.basename(p), ext: path.extname(p).slice(1).toLowerCase() })) })),
    };
    const go = () => sendBoard('board:addFrames', payload);
    const w = createBoard();
    if (w.webContents.isLoading()) w.webContents.once('did-finish-load', () => setTimeout(go, 80)); else go();
    log && log('board frames', JSON.stringify({ source: res.source, frames: res.frames.length, total: res.total, skipped: res.skipped }));
    return { frames: res.frames.length, total: res.total, skipped: res.skipped, title: res.title };
  }

  /* P2 第二期：截图投放到画板（画板开着就静默追加不抢焦点；没开就打开上次画板） */
  function getInfo() {
    const st = p2Read();
    const last = st.lastProjectPath && fs.existsSync(st.lastProjectPath) ? st.lastProjectPath : null;
    const open = !!(boardWin && !boardWin.isDestroyed());
    return { open, projectPath, name: open ? boardName() : (last ? boardName(last) : '新画板'), lastProjectPath: last };
  }
  let openProjectFile = null;   // 下方 IPC 定义后赋值
  function dropToBoard(paths, o) {
    o = o || {};
    const info = getInfo();
    if (p5api) {   // 20261204-p5：带出处 / 去重 / 不重叠摆放 / 不抢焦点
      try {
        const items = normalizePaths(paths).filter(p => { try { return fs.statSync(p).isFile(); } catch (e) { return false; } }).map(p => p5api.itemFromPath(p, Object.assign({ from: 'snip' }, o.origin || {})));
        if (items.length) {
          p5Deliver({ requestId: 'snip_' + Date.now().toString(36) + crypto.randomBytes(3).toString('hex'), purpose: items.length === 1 ? 'screenshot' : 'send', focus: false, target: { type: 'active' }, skipped: [], items, toast: o.toast || '' });
          if (info.open) try { if (o.flash && boardWin.flashFrame) { boardWin.flashFrame(true); setTimeout(() => { try { boardWin && !boardWin.isDestroyed() && boardWin.flashFrame(false); } catch (e) { /* */ } }, 1500); } } catch (e) { /* */ }
          return { added: items.length, board: info.name, opened: !info.open };
        }
      } catch (e) { log && log('board p5 drop', e && e.message); }
    }
    const add = () => addPaths(paths, { layout: 'cascade', noFit: true, select: true, toast: o.toast || '已放入 1 张截图' });
    if (info.open) {
      const r = add();
      try { if (o.flash && boardWin.flashFrame) { boardWin.flashFrame(true); setTimeout(() => { try { boardWin && !boardWin.isDestroyed() && boardWin.flashFrame(false); } catch (e) { /* */ } }, 1500); } } catch (e) { /* */ }
      return { added: r.added, board: info.name, opened: false };
    }
    if (info.lastProjectPath && openProjectFile) {
      openProjectFile(info.lastProjectPath, { after: add }).catch(e => { log && log('board drop open last', e && e.message); openBoard({ paths, layout: 'cascade' }); });
      return { added: paths.length, board: info.name, opened: true };
    }
    openBoard({ paths, layout: 'cascade' });
    return { added: paths.length, board: '新画板', opened: true };
  }

  async function copyIntoProject(srcPaths, projDir) {
    const assets = path.join(projDir, 'assets');
    fs.mkdirSync(assets, { recursive: true });
    const map = {};
    for (const src of normalizePaths(srcPaths)) {
      try {
        if (!fs.existsSync(src)) continue;
        const base = path.basename(src);
        let dest = path.join(assets, base);
        let i = 1;
        const stem = base.replace(/(\.[^.]+)?$/, '');
        const ext = path.extname(base);
        while (fs.existsSync(dest) && path.resolve(dest) !== path.resolve(src)) {
          dest = path.join(assets, stem + '_' + i + ext);
          i++;
        }
        if (path.resolve(dest) !== path.resolve(src)) {
          fs.copyFileSync(src, dest);
        }
        map[src] = path.join('assets', path.basename(dest)).replace(/\\/g, '/');
      } catch (e) {
        log && log('board copy', src, e && e.message);
      }
    }
    return map;
  }

  function resolveItemSrc(item, projDir) {
    if (!item) return item;
    if (item.type !== 'image' && !P6_MEDIA.has(item.type) && !(item.type === 'mind' && (item.src || item.path))) return item;
    let src = item.src || item.path || '';
    if (/^file:/i.test(src)) {
      try { src = require('url').fileURLToPath(src); } catch (e) { /* */ }
    }
    if (src && !path.isAbsolute(src) && projDir) {
      src = path.join(projDir, src);
    }
    const out = Object.assign({}, item);
    if (src && path.isAbsolute(src)) {
      out.path = src;
      out.url = fileUrl(src);
      out.src = item.src && !path.isAbsolute(String(item.src)) ? item.src : path.basename(src);
    }
    return out;
  }

  /** 在看图窗口打开/定位到指定路径 */
  async function openInViewer(filePath, o) {
    o = o || {};
    const p = String(filePath || '').trim();
    if (!p || !path.isAbsolute(p)) throw Object.assign(new Error('无效路径'), { code: 'EBAD' });
    if (!fs.existsSync(p)) throw Object.assign(new Error('文件不存在'), { code: 'ENOENT' });
    const main = getWin && getWin();
    if (openPathsAsync) {
      await openPathsAsync([p]);
    } else if (main && !main.isDestroyed()) {
      await main.webContents.executeJavaScript(`(function(){
        try {
          if (window.openPepoBoard && window.__v && typeof window.__v.setPaths === 'function') { /* */ }
          var H = window.viewerHost;
          if (H && H.open) return H.open(${JSON.stringify(p)});
        } catch (e) {}
        return null;
      })()`, true);
    } else if (shell) {
      await shell.openPath(p);
    }
    if (o.compare && main && !main.isDestroyed()) {
      try {
        await main.webContents.executeJavaScript(`(function(){
          try {
            if (typeof setCompare === 'function') setCompare(true);
            else if (window.__pepoBoardSources && window.__pepoBoardSources.enableCompare) window.__pepoBoardSources.enableCompare();
          } catch (e) {}
        })()`, true);
      } catch (e) { /* */ }
    }
    if (main && !main.isDestroyed()) {
      try { main.focus(); } catch (e) { /* */ }
    }
    return { path: p, compare: !!o.compare };
  }

  async function jumpToViewerCurrent() {
    const p = await askViewerCurrent();
    if (!p) throw Object.assign(new Error('看图窗口没有当前图'), { code: 'ENOENT' });
    sendBoard('board:focusPath', { path: p });
    return { path: p };
  }

  // ---------- IPC ----------
  ipcMain.handle('board:open', ok(async (opts) => openBoard(opts || {})));
  ipcMain.handle('board:close', ok(async () => {
    if (boardWin && !boardWin.isDestroyed()) boardWin.close();
    return true;
  }));
  ipcMain.handle('board:focus', ok(async () => {
    if (boardWin && !boardWin.isDestroyed()) { boardWin.focus(); return true; }
    openBoard();
    return true;
  }));
  ipcMain.handle('board:setAlwaysOnTop', ok(async (on) => setTop(!!on)));
  ipcMain.handle('board:setWindowMode', ok(async (mode) => setWindowMode(String(mode || 'normal'))));
  ipcMain.handle('board:setClickThrough', ok(async (on) => setClickThrough(!!on)));
  ipcMain.handle('board:setIgnoreMouseTemp', ok(async (ignore) => setIgnoreMouseTemp(!!ignore)));
  ipcMain.handle('board:setWindowLock', ok(async (on) => setWindowLock(!!on)));
  ipcMain.handle('board:setOverlay', ok(async (on) => await setOverlay(!!on)));
  ipcMain.handle('board:getState', ok(async () => ({
    open: !!(boardWin && !boardWin.isDestroyed()),
    windowMode,
    alwaysOnTop,
    clickThrough,
    windowLocked,
    overlayMode,
    projectPath,
  })));
  ipcMain.handle('board:searchLibrary', ok(async (query, o) => searchLibrary(query, o || {})));
  ipcMain.handle('board:addLibraryIds', ok(async (ids, o) => {
    openBoard();
    if (!mgr) throw Object.assign(new Error('素材库未接入'), { code: 'ENOLIB' });
    const lib = mgr.current && mgr.current();
    if (!lib) throw Object.assign(new Error('没有打开的素材库'), { code: 'ENOLIB' });
    const rows = lib.getMany([].concat(ids || [])).filter(i => i && i.path);
    const paths = rows.map(i => libItemPath(i) || i.path);
    if (!paths.length) throw Object.assign(new Error('所选素材没有可用文件路径'), { code: 'ENOENT' });
    return addPaths(paths, Object.assign({ layout: 'grid' }, o || {}));
  }));
  ipcMain.handle('board:addPaths', ok(async (paths, o) => {
    openBoard();
    return addPaths(paths, o || {});
  }));
  ipcMain.handle('board:addCurrent', ok(async () => {
    openBoard();
    const p = await askViewerCurrent();
    if (!p) throw Object.assign(new Error('当前没有可加入的看图文件'), { code: 'ENOENT' });
    return addPaths([p], { layout: 'cascade' });
  }));
  ipcMain.handle('board:addLibrarySelection', ok(async () => {
    openBoard();
    const paths = await askLibrarySelection();
    if (!paths.length) throw Object.assign(new Error('素材库没有选中项（请先在素材库勾选图片）'), { code: 'ENOENT' });
    return addPaths(paths, { layout: 'grid' });
  }));
  ipcMain.handle('board:pickFiles', ok(async () => {
    const parent = (boardWin && !boardWin.isDestroyed()) ? boardWin : (getWin && getWin());
    const r = await dialog.showOpenDialog(parent || undefined, {
      title: '添加到项目画板',
      properties: ['openFile', 'multiSelections'],
      filters: [
        { name: '图片', extensions: ['jpg', 'jpeg', 'png', 'webp', 'gif', 'bmp', 'tif', 'tiff', 'avif', 'svg', 'heic', 'jxl', 'psd'] },
        { name: '视频 / 音频（20261205-p6）', extensions: ['mp4', 'webm', 'mov', 'm4v', 'mkv', 'mp3', 'wav', 'ogg', 'm4a', 'flac', 'aac'] },
        { name: '所有文件（附件）', extensions: ['*'] },
      ],
    });
    if (r.canceled || !r.filePaths.length) return { added: 0, items: [] };
    openBoard();
    return addPaths(r.filePaths, { layout: 'cascade' });
  }));
  ipcMain.handle('board:openInViewer', ok(async (filePath, o) => openInViewer(filePath, o || {})));
  ipcMain.handle('board:jumpViewerCurrent', ok(async () => jumpToViewerCurrent()));
  ipcMain.handle('board:sendToList', ok(force => {
    const sendTo = require('./send_to');
    return sendTo.list(!!force);
  }));
  ipcMain.handle('board:sendTo', ok(async (appId, paths) => {
    const sendTo = require('./send_to');
    const r = await sendTo.openIn(String(appId || ''), [].concat(paths || []), { shell, log });
    if (!r.ok) throw Object.assign(new Error(r.error || '送入失败'), { code: r.code || 'EOPEN' });
    return r;
  }));
  ipcMain.handle('board:revealPath', ok(async (filePath) => {
    const sendTo = require('./send_to');
    const r = await sendTo.reveal(filePath, { shell });
    if (!r.ok) throw Object.assign(new Error(r.error || '定位失败'), { code: r.code || 'ENOENT' });
    return r;
  }));

  ipcMain.handle('board:copyText', ok(async (text) => {
    const { clipboard } = require('electron');
    clipboard.writeText(String(text || ''));
    return true;
  }));

  ipcMain.handle('board:saveProject', ok(async (payload) => {
    payload = payload || {};
    const parent = (boardWin && !boardWin.isDestroyed()) ? boardWin : (getWin && getWin());
    // 20261204-p3：多标签——渲染端显式传 path（null＝未命名/另存为），不再回落到别的标签的路径
    let dest = Object.prototype.hasOwnProperty.call(payload, 'path') ? payload.path : projectPath;
    const copyAssets = payload.copyAssets !== false;
    if (!dest) {
      const r = await dialog.showSaveDialog(parent || undefined, {
        title: '保存项目画板',
        defaultPath: (() => { const nm = String(payload.name || '未命名画板').replace(/[\\/:*?"<>|]+/g, '_').replace(/\s*\*$/, '') + '.pepoboard.json'; try { const d = p4api && p4api.libDir(); if (d) { fs.mkdirSync(d, { recursive: true }); return path.join(d, nm); } } catch (e) { /* */ } return nm; })(),
        filters: [{ name: 'Pepo 画板', extensions: ['pepoboard.json', 'json'] }],
      });
      if (r.canceled || !r.filePath) throw Object.assign(new Error('已取消保存'), { code: 'ECANCEL' });
      dest = r.filePath.endsWith('.json') ? r.filePath : (r.filePath + '.pepoboard.json');
    }
    const projDir = path.dirname(dest);
    const doc = {
      version: 3,
      name: payload.name || path.basename(dest).replace(/\.pepoboard\.json$/i, '').replace(/\.json$/i, ''),
      savedAt: new Date().toISOString(),
      camera: payload.camera || { x: 0, y: 0, zoom: 1 },
      windowMode,
      alwaysOnTop: !!alwaysOnTop,
      clickThrough: !!clickThrough,
      windowLocked: !!windowLocked,
      overlayMode: !!overlayMode,
      canvasGrayscale: !!payload.canvasGrayscale,
      items: [],
    };
    const items = Array.isArray(payload.items) ? payload.items : [];
    const absToCopy = [];
    for (const it of items) {
      if (it && (it.type === 'image' || it.type === 'mind' || (P6_MEDIA.has(it.type) && !(it.x6 && it.x6.link))) && it.path && path.isAbsolute(it.path)) absToCopy.push(it.path);   // 20261205-p6：大文件可选「链接原文件」
    }
    let relMap = {};
    if (copyAssets && absToCopy.length) {
      relMap = await copyIntoProject(absToCopy, projDir);
    }
    for (const it of items) {
      if (!it) continue;
      if (it.type === 'image') {
        const abs = it.path && path.isAbsolute(it.path) ? it.path : null;
        const rel = abs && relMap[abs] ? relMap[abs] : (it.src && !path.isAbsolute(String(it.src)) ? it.src : (abs ? path.basename(abs) : ''));
        doc.items.push({
          id: it.id,
          type: 'image',
          src: copyAssets ? rel : (abs || it.src || ''),
          path: copyAssets ? undefined : (abs || undefined),
          name: it.name || (abs ? path.basename(abs) : ''),
          x: +it.x || 0, y: +it.y || 0,
          w: +it.w || 0, h: +it.h || 0,
          z: +it.z || 0,
          rot: +it.rot || 0,
          locked: !!it.locked,
          groupId: it.groupId || undefined,
          parentId: it.parentId || undefined,
          grayscale: !!it.grayscale || undefined,
          sampling: it.sampling || undefined,
          opacity: it.opacity != null ? +it.opacity : undefined,
          flipX: it.flipX ? true : undefined,
          flipY: it.flipY ? true : undefined,
          crop: it.crop && typeof it.crop === 'object' ? { x: +it.crop.x || 0, y: +it.crop.y || 0, w: +it.crop.w || 1, h: +it.crop.h || 1 } : undefined,   // 20261204-p4 非破坏裁切
          marks: Array.isArray(it.marks) && it.marks.length ? it.marks : undefined,   // 20261204-p4 图片标注
        });
      } else if (it.type === 'group' || it.type === 'note' || it.type === 'drawing') {
        const row = {
          id: it.id, type: it.type,
          x: +it.x || 0, y: +it.y || 0,
          w: +it.w || 0, h: +it.h || 0,
          z: +it.z || 0,
          rot: +it.rot || 0,
          label: it.label || '',
          text: it.text || '',
          html: it.html || undefined,
          color: it.color || '',
          locked: !!it.locked,
          groupLocked: it.groupLocked != null ? !!it.groupLocked : undefined,
          groupId: it.groupId || undefined,
          parentId: it.parentId || undefined,
          opacity: it.opacity != null ? +it.opacity : undefined,
          flipX: it.flipX ? true : undefined,
          flipY: it.flipY ? true : undefined,
          strokes: it.strokes || undefined,
          autoSize: it.autoSize != null ? !!it.autoSize : undefined,
          fontScale: it.fontScale && +it.fontScale !== 1 ? +it.fontScale : undefined,
        };
        doc.items.push(row);
      } else if (it.type === 'mind') {   // 20261204-p3 思维导图节点（可带配图）
        const abs = it.path && path.isAbsolute(it.path) ? it.path : null;
        const rel = abs && relMap[abs] ? relMap[abs] : (it.src && !path.isAbsolute(String(it.src)) ? it.src : '');
        doc.items.push({
          id: it.id, type: 'mind',
          x: +it.x || 0, y: +it.y || 0, w: +it.w || 0, h: +it.h || 0, z: +it.z || 0,
          text: it.text || '', color: it.color || undefined,
          mparent: it.mparent || undefined, morder: it.morder != null ? +it.morder : undefined,
          mstyle: it.mstyle || undefined, medge: it.medge || undefined, mlayout: it.mlayout || undefined, mcollapsed: it.mcollapsed ? true : undefined,
          fontScale: it.fontScale && +it.fontScale !== 1 ? +it.fontScale : undefined,
          locked: !!it.locked || undefined,
          src: abs ? (copyAssets ? rel : abs) : (it.src || undefined),
          path: (!copyAssets && abs) ? abs : undefined,
          name: it.name || (abs ? path.basename(abs) : undefined),
        });
      }
    }
    for (const it of items) {   // 20261205-p6 视频 / 音频 / 附件
      if (!it || !P6_MEDIA.has(it.type)) continue;
      const abs = it.path && path.isAbsolute(it.path) ? it.path : null;
      const link = !!(it.x6 && it.x6.link);
      const rel = abs && relMap[abs] ? relMap[abs] : '';
      const keep = !copyAssets || link || !rel;
      doc.items.push({
        id: it.id, type: it.type,
        src: abs ? (keep ? abs : rel) : (it.src || undefined),
        path: abs && keep ? abs : undefined,
        name: it.name || (abs ? path.basename(abs) : ''),
        x: +it.x || 0, y: +it.y || 0, w: +it.w || 0, h: +it.h || 0, z: +it.z || 0, rot: +it.rot || 0,
        locked: !!it.locked || undefined, parentId: it.parentId || undefined, opacity: it.opacity != null ? +it.opacity : undefined,
      });
    }
    {   // 20261205-p6 修：第五期起的新字段（出处、显示名、导图备注 / 完成 / 标签、便签形状、画框底色等）以前保存时被丢掉，这里原样带上
      const byId = new Map(doc.items.map(r => [r.id, r])), NO = new Set(['url', 'path', 'src', 'el', 'packSrc']);
      for (const it of items) {
        const r = it && byId.get(it.id); if (!r) continue;
        for (const k of Object.keys(it)) { if (NO.has(k) || k.charAt(0) === '_' || r[k] !== undefined || it[k] === undefined || it[k] === null || typeof it[k] === 'function') continue; r[k] = it[k]; }
      }
      if (payload.p6 && typeof payload.p6 === 'object') doc.p6 = payload.p6;
    }
    doc.links = (Array.isArray(payload.links) ? payload.links : []).filter(l => l && l.from && l.to).map(l => ({
      id: String(l.id || ''), from: String(l.from), to: String(l.to),
      label: l.label ? String(l.label) : undefined, color: l.color ? String(l.color) : undefined,
      style: l.style ? String(l.style) : undefined, arrow: l.arrow ? String(l.arrow) : undefined, dash: l.dash ? true : undefined,
      width: l.width ? +l.width : undefined, x6: l.x6 && typeof l.x6 === 'object' ? l.x6 : undefined,   // 20261205-p6 连线粗细也保存
    }));
    fs.writeFileSync(dest, JSON.stringify(doc, null, 2), 'utf8');
    if (!payload.__sub) { setProjectPath(dest); pushState(); }   // 20261205-p6：新窗口里的画板保存时不改主窗口的当前画板
    return { path: dest, name: doc.name, items: doc.items.length };
  }));

  ipcMain.handle('board:openProject', ok(async (filePath) => {
    const parent = (boardWin && !boardWin.isDestroyed()) ? boardWin : (getWin && getWin());
    let dest = filePath;
    if (!dest) {
      const r = await dialog.showOpenDialog(parent || undefined, {
        title: '打开项目画板',
        properties: ['openFile'],
        filters: [
          { name: 'Pepo 画板', extensions: ['pepoboard.json', 'json'] },
          { name: '所有文件', extensions: ['*'] },
        ],
      });
      if (r.canceled || !r.filePaths.length) throw Object.assign(new Error('已取消打开'), { code: 'ECANCEL' });
      dest = r.filePaths[0];
    }
    return openProjectFile(dest);
  }));

  openProjectFile = async function (dest, oo) {
    const raw = fs.readFileSync(dest, 'utf8');
    const doc = JSON.parse(raw);
    if (!doc || typeof doc !== 'object') throw Object.assign(new Error('画板文件无效'), { code: 'EBAD' });
    const projDir = path.dirname(dest);
    const items = (doc.items || []).map(it => resolveItemSrc(it, projDir));
    setProjectPath(dest);
    if (doc.windowMode) setWindowMode(doc.windowMode);
    else if (typeof doc.alwaysOnTop === 'boolean') setTop(doc.alwaysOnTop);
    if (typeof doc.windowLocked === 'boolean') setWindowLock(doc.windowLocked);
    if (typeof doc.overlayMode === 'boolean' && doc.overlayMode !== overlayMode) await setOverlay(doc.overlayMode);
    openBoard();
    const push = () => sendBoard('board:loadProject', {
      path: dest,
      name: doc.name || path.basename(dest),
      camera: doc.camera || { x: 0, y: 0, zoom: 1 },
      canvasGrayscale: !!doc.canvasGrayscale,
      items,
      links: Array.isArray(doc.links) ? doc.links : [],
      p6: doc.p6 && typeof doc.p6 === 'object' ? doc.p6 : null,   // 20261205-p6
    });
    const push2 = () => { push(); if (oo && typeof oo.after === 'function') setTimeout(() => { try { oo.after(); } catch (e) { log && log('board open after', e && e.message); } }, 120); };
    if (boardWin && boardWin.webContents.isLoading()) {
      boardWin.webContents.once('did-finish-load', () => setTimeout(push2, 50));
    } else setTimeout(push2, 50);
    pushState();
    return { path: dest, name: doc.name, items: items.length };
  };

  ipcMain.handle('board:newProject', ok(async () => {
    projectPath = null;
    openBoard();
    sendBoard('board:loadProject', { path: null, name: '未命名画板', camera: { x: 0, y: 0, zoom: 1 }, items: [] });
    pushState();
    return true;
  }));

  /* ================= 20261204-p3 第三期：多标签同步 / 选图 / 画板历史版本 ================= */
  const P3_HIST = (() => { try { return path.join(app.getPath('userData'), 'board-history'); } catch (e) { return null; } })();
  const P3_DAY = 24 * 3600e3;
  function p3Key(o) {
    o = o || {};
    if (o.path) return 'p_' + crypto.createHash('sha1').update(path.resolve(String(o.path)).toLowerCase()).digest('hex').slice(0, 16);
    return 'u_' + (String(o.tabId || 'untitled').replace(/[^\w-]/g, '').slice(0, 48) || 'untitled');
  }
  function p3Files(dir) {
    try { return fs.readdirSync(dir).filter(f => /^\d{13}_[a-z-]+_\d+\.json$/.test(f)).sort().reverse(); } catch (e) { return []; }
  }
  /** 保留规则：最近 1 小时全留；24 小时内每 30 分钟留最新一份，合计最多 48 份；更早的每天留 1 份，最多 30 天；「恢复前」在 24 小时内总保留 */
  function p3Prune(dir, now) {
    const files = p3Files(dir);   // 新→旧
    const keep = new Set(), buckets = new Set(), days = new Set();
    let recent = 0;
    // 20261204-p4 修：先定「每个自然日的最后一份」（30 天内，到期后作为每天 1 份），再按半小时桶补足，24 小时内合计严格 ≤48（原先偶尔 49）
    for (const f of files) {
      const ts = +f.slice(0, 13), age = now - ts;
      if (age > 30 * P3_DAY) continue;
      const d = new Date(ts), dk = d.getFullYear() + '-' + d.getMonth() + '-' + d.getDate();
      if (!days.has(dk)) { days.add(dk); keep.add(f); if (age <= P3_DAY) recent++; }
    }
    for (const f of files) {
      if (keep.has(f)) continue;
      const ts = +f.slice(0, 13), age = now - ts;
      // 最近 24 小时：1 小时内全留，之后每半小时一份，「恢复前」必留；合计最多 48 份
      if (age <= P3_DAY && recent < 48) {
        const b = Math.floor(ts / 1800e3);
        if (age <= 3600e3 || !buckets.has(b) || /_before-restore_/.test(f)) { buckets.add(b); keep.add(f); recent++; }
      }
    }
    for (const f of files) if (!keep.has(f)) { try { fs.unlinkSync(path.join(dir, f)); } catch (e) { /* */ } }
    return keep.size;
  }
  function p3Digest(doc) {
    return crypto.createHash('sha1').update(JSON.stringify({ i: (doc && doc.items) || [], l: (doc && doc.links) || [] })).digest('hex');
  }
  function p3HistSave(o) {
    o = o || {};
    if (!P3_HIST) throw new Error('无历史目录');
    const doc = o.doc;
    if (!doc || !Array.isArray(doc.items)) throw Object.assign(new Error('无内容'), { code: 'EBAD' });
    const reason = /^(auto|save|close|before-restore|manual)$/.test(String(o.reason)) ? String(o.reason) : 'auto';
    const dir = path.join(P3_HIST, p3Key(o));
    fs.mkdirSync(dir, { recursive: true });
    // 未命名标签保存成文件后：把它的历史并入文件的历史
    if (o.path && o.tabId) {
      const udir = path.join(P3_HIST, p3Key({ tabId: o.tabId }));
      if (udir !== dir && fs.existsSync(udir)) {
        for (const f of p3Files(udir)) { try { fs.renameSync(path.join(udir, f), path.join(dir, f)); } catch (e) { /* */ } }
        try { fs.rmSync(udir, { recursive: true, force: true }); } catch (e) { /* */ }
      }
    }
    const metaP = path.join(dir, 'meta.json');
    let meta = {}; try { meta = JSON.parse(fs.readFileSync(metaP, 'utf8')) || {}; } catch (e) { /* */ }
    const dg = p3Digest(doc);
    const now = Date.now();
    if (meta.lastDigest === dg && reason !== 'before-restore' && reason !== 'manual' && p3Files(dir).length) return { skipped: true };
    const id = now + '_' + reason + '_' + (doc.items.length + ((doc.links || []).length ? 0 : 0)) + '.json';
    fs.writeFileSync(path.join(dir, id), JSON.stringify({ savedAt: now, reason, name: o.name || '', path: o.path || null, doc }), 'utf8');
    fs.writeFileSync(metaP, JSON.stringify({ lastDigest: dg, name: o.name || '', path: o.path || null, at: now }), 'utf8');
    const kept = p3Prune(dir, now);
    return { id, at: now, kept };
  }
  function p3HistList(o) {
    if (!P3_HIST) return { list: [] };
    const dir = path.join(P3_HIST, p3Key(o));
    return { list: p3Files(dir).map(f => { const m = f.match(/^(\d{13})_([a-z-]+)_(\d+)\.json$/); return { id: f, at: +m[1], reason: m[2], items: +m[3] }; }) };
  }
  function p3HistGet(o, id) {
    if (!/^\d{13}_[a-z-]+_\d+\.json$/.test(String(id || ''))) throw Object.assign(new Error('无效版本'), { code: 'EBAD' });
    const f = path.join(P3_HIST, p3Key(o), String(id));
    const j = JSON.parse(fs.readFileSync(f, 'utf8'));
    return j && j.doc ? Object.assign({}, j.doc, { savedAt: j.savedAt, reason: j.reason }) : null;
  }
  function p3VersionsFromSession(sess, reason) {
    if (!sess) return;
    const tabs = Array.isArray(sess.tabs) && sess.tabs.length ? sess.tabs : [{ id: sess.tabId, doc: sess }];
    for (const t of tabs) {
      const d = t && t.doc; if (!d || !Array.isArray(d.items) || !d.items.length) continue;
      try { p3HistSave({ path: d.path || null, tabId: t.id, name: t.title || d.name || '', reason, doc: d }); } catch (e) { /* */ }
    }
  }
  ipcMain.handle('board:setActive', ok(async (p) => { setProjectPath(p ? String(p) : null); return { projectPath }; }));
  ipcMain.handle('board:pickImage', ok(async () => {
    const parent = (boardWin && !boardWin.isDestroyed()) ? boardWin : (getWin && getWin());
    const r = await dialog.showOpenDialog(parent || undefined, {
      title: '选择图片', properties: ['openFile'],
      filters: [{ name: '图片', extensions: ['jpg', 'jpeg', 'png', 'webp', 'gif', 'bmp', 'avif', 'svg'] }, { name: '所有文件', extensions: ['*'] }],
    });
    if (r.canceled || !r.filePaths.length) return null;
    const p = r.filePaths[0];
    return { path: p, url: fileUrl(p), name: path.basename(p) };
  }));
  ipcMain.handle('board:histSave', ok(async (o) => p3HistSave(o)));
  ipcMain.handle('board:histList', ok(async (o) => p3HistList(o)));
  ipcMain.handle('board:histGet', ok(async (o, id) => p3HistGet(o, id)));

  try {
    p4api = require('./board_p4').init({ ipcMain, dialog, app, log, ok, getBoardWin: () => boardWin, fileUrl, p2Read, p2Write, shell });
  } catch (e) { log && log('board p4 init', e && e.message); }
  /* 20261204-p5：投递到画板（画板没开就开上次的画板；focus=false 时不抢焦点） */
  function p5Deliver(d) {
    const go = () => sendBoard('board:p5Deliver', d);
    if (boardWin && !boardWin.isDestroyed()) {
      if (boardWin.webContents.isLoading()) boardWin.webContents.once('did-finish-load', () => setTimeout(go, 300)); else go();
      if (d.focus) { try { if (boardWin.isMinimized()) boardWin.restore(); boardWin.show(); boardWin.focus(); } catch (e) { /* */ } }
      return;
    }
    if (!d.focus) p5ShowInactive = true;
    const st = p2Read();
    const last = st.lastProjectPath && fs.existsSync(st.lastProjectPath) ? st.lastProjectPath : null;
    if (last && openProjectFile && !(d.target && d.target.type === 'new')) {
      openProjectFile(last, { after: go }).catch(e => { log && log('board p5 open last', e && e.message); const w = createBoard(); w.webContents.once('did-finish-load', () => setTimeout(go, 400)); });
      return;
    }
    const w = createBoard();
    if (w.webContents.isLoading()) w.webContents.once('did-finish-load', () => setTimeout(go, 400)); else setTimeout(go, 100);
  }
  try {
    p5api = require('./board_p5').init({ ipcMain, app, log, ok, shell, fileUrl, deliver: p5Deliver, dialog, getBoardWin: () => boardWin, openProject: f => openProjectFile(f), libDir: () => { try { return p4api && p4api.libDir(); } catch (e) { return null; } } });
    if (process.env.PEPO_BOARD_INBOX !== '0') setTimeout(() => { try { p5api.start(); } catch (e) { log && log('board p5 start', e && e.message); } }, 5000);
  } catch (e) { log && log('board p5 init', e && e.message); }
  try {   // 20261205-p6：媒体 / 导出 / 字体 / 画板库批量 / 只读检测 / 新窗口 / 扩展采集
    p6api = require('./board_p6').init({ ipcMain, app, log, ok, shell, dialog, fileUrl, BrowserWindow, p2Read, p2Write, mgr, deliver: p5Deliver,
      getBoardWin: () => boardWin, itemFromPath: (p, o) => p5api.itemFromPath(p, o), setChrome: (w, c, t) => applyBoardDwm(w, c, t), boardHtml,
      preload: path.join(__dirname, '..', 'preload.js'), resolveItemSrc, zipWrite: require('./board_p4')._t.zipWrite,
      libDir: () => p4api && p4api.libDir(), thumbOf: p => p4api && p4api.thumbOf(p) });
  } catch (e) { log && log('board p6 init', e && e.message); }

  /* P2 第二期 IPC */
  ipcMain.handle('board:saveToLibrary', ok(async (filePath) => {
    const p = String(filePath || '');
    if (!p || !fs.existsSync(p)) throw Object.assign(new Error('图片文件不存在'), { code: 'ENOENT' });
    if (!libSaver) throw Object.assign(new Error('截图模块未启用，无法打开入库面板'), { code: 'ENOSNIP' });
    return libSaver(p, { boardName: boardName() });
  }));
  ipcMain.handle('board:folderFrames', ok(async () => {
    const parent = (boardWin && !boardWin.isDestroyed()) ? boardWin : (getWin && getWin());
    const r = await dialog.showOpenDialog(parent || undefined, { title: '选择文件夹（每个子文件夹生成一个画框）', properties: ['openDirectory'] });
    if (r.canceled || !r.filePaths.length) throw Object.assign(new Error('已取消'), { code: 'ECANCEL' });
    const res = framesFromDisk(r.filePaths[0]);
    if (!res.total) throw Object.assign(new Error('这个文件夹里没有能放进画板的图片（支持 jpg/png/webp/gif/bmp/avif/svg）'), { code: 'EEMPTY' });
    return sendFrames(res);
  }));
  ipcMain.handle('board:libFolders', ok(async () => libFolderList()));
  ipcMain.handle('board:libFolderFrames', ok(async (folderId) => {
    const res = framesFromLibFolder(String(folderId || ''));
    if (!res.total) throw Object.assign(new Error('这个素材库文件夹里没有图片'), { code: 'EEMPTY' });
    return sendFrames(res);
  }));

  ipcMain.on('board:dropPaths', (_e, paths) => {
    openBoard();
    addPaths(paths, { layout: 'cascade' });
  });

  return {
    open: openBoard,
    close: () => {
      if (boardWin && !boardWin.isDestroyed()) {
        // 走 close 事件，触发 dirty 拦截
        boardWin.close();
      }
    },
    stop: () => {
      try { p5api && p5api.stop(); } catch (e) { /* */ }
      allowClose = true;
      try { if (boardWin && !boardWin.isDestroyed()) boardWin.destroy(); } catch (e) { /* */ }
      boardWin = null;
      recreatePending = null;
      unregisterShortcut();
    },
    addPaths,
    dropToBoard,
    getInfo,
    setLibSaver: fn => { libSaver = typeof fn === 'function' ? fn : null; },
    _p2: { framesFromDisk, framesFromLibFolder, libFolderList, searchLibrary },
    setAlwaysOnTop: setTop,
    setWindowMode,
    setClickThrough,
    setWindowLock,
    setOverlay,
  };
}

module.exports = { init };
