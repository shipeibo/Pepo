'use strict';
/**
 * Pepo 内置贴屏截图（Snipaste 级 + 与素材库 / 画板 / 制作软件打通）
 * 流程：全局热键 → 捕获各屏 → 框选 → 贴屏置顶窗口（可标注）→ 一键进画板 / 素材库 / 送制作软件
 * PEPO_SNIP=0 可关闭。
 */
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');

const DEFAULTS = {
  hotkeyCapture: 'F1',
  hotkeyPinClip: 'F3',
  hotkeyHidePins: 'Shift+F3',
  hotkeyClickThroughOff: 'Ctrl+F3',
  hotkeyHistory: '',
  // 1.5.2t: 默认不再隐藏 Pepo（与 Snipaste 一致：截到的就是屏幕上看到的，包括 Pepo 里正在看的图 / 画板 / 贴图）。
  // 以前默认隐藏 + K.35 GDI 快速截屏（隐藏后 ~75 ms 就截）→ 截到 Windows 隐藏淡出动画中的半透明 Pepo 窗口。
  autoHidePepo: false,
  detectMode: 'smart',      // smart 窗口+控件 | window 仅窗口 | off 关闭
  magnifier: true,
  colorFmt: 'hex',
  enterAction: 'pin',       // pin | copy
  dblAction: 'pin',
  autoSave: false,
  autoSaveDir: '',
  historyMax: 60,
  // 20261204-p1B: 「存入素材库」先弹确认面板（选文件夹 / 标签 / AI 建议 / 查重 / 来源）；false = 旧版直接入库
  libConfirm: true,
  libLastFolder: '',
  libRecentTags: [],
};
const HOTKEY_KEYS = ['hotkeyCapture', 'hotkeyPinClip', 'hotkeyHidePins', 'hotkeyClickThroughOff', 'hotkeyHistory'];

function init(ctx) {
  const {
    BrowserWindow, ipcMain, dialog, clipboard, nativeImage, screen,
    desktopCapturer, globalShortcut, app, getWin, log, mgr, boardHost, shell,
  } = ctx;
  const ssHost = ctx.ssHost || null;   // 20261204-p1C: 智能搜图(CLIP)宿主，入库前查重 / AI 建议标签；没有时面板里降级提示

  const sendTo = (() => { try { return require('./send_to'); } catch (e) { return null; } })();
  // 智能识别窗口 / 控件（Snipaste 式悬停高亮）；PEPO_SNIP_DETECT=0 关闭
  const detect = (() => {
    try { return require('./snip_detect').create({ screen, log }); }
    catch (e) { log && log('snip detect init', e && e.message); return null; }
  })();

  // 1.5.2s: Electron 44 删了 clipboard.readImage/writeImage → 统一走兼容层（async）
  const clipWriteImage = img => (clip ? clip.writeImage(img) : Promise.resolve(clipboard.writeImage(img)));

  /** @type {Map<string, import('electron').BrowserWindow>} */
  const pinWins = new Map();
  /** @type {import('electron').BrowserWindow[]} */
  let selectWins = [];
  let capturing = false;
  let pinSeq = 0;
  let registered = [];          // 已注册的全局热键
  const pinState = new Map();   // id -> { clickThrough, top }
  const pinPaths = new Map();   // id -> 原图文件
  let pinsHidden = false;
  let rectHistory = [];         // 最近选区 [{displayId,x,y,w,h}]
  let lastWins = null;          // 20261204-p1B：本次截图会话的窗口列表（物理像素，Z 序从上到下）
  const pinSources = new Map(); // 20261204-p1B：贴图 id -> 截图时识别到的来源（贴图后再入库也能带上）
  let settingsWin = null, historyWin = null;
  let firstPinHint = true;
  let electron = {};
  try { electron = require('electron'); } catch (e) { electron = {}; }
  const Menu = ctx.Menu || electron.Menu;
  const clip = (() => { try { return require('./clip_compat').create({ clipboard: clipboard || electron.clipboard, nativeImage: nativeImage || electron.nativeImage, ClipboardItem: electron.ClipboardItem }); } catch (e) { log && log('snip clip compat', e && e.message); return null; } })();

  const CFG_FILE = () => path.join(app.getPath('userData'), 'snip-settings.json');
  const SNIP_DIR = () => {
    const d = path.join(app.getPath('userData'), 'snips');
    try { fs.mkdirSync(d, { recursive: true }); } catch (e) { /* */ }
    return d;
  };

  function readCfg() {
    let j = {};
    try { j = JSON.parse(fs.readFileSync(CFG_FILE(), 'utf8')) || {}; } catch (e) { j = {}; }
    const c = Object.assign({}, DEFAULTS, j);
    if (!c.autoSaveDir) {
      try { c.autoSaveDir = path.join(app.getPath('pictures'), 'Pepo截图'); } catch (e) { c.autoSaveDir = path.join(os.homedir(), 'Pictures', 'Pepo截图'); }
    }
    return c;
  }
  function writeCfg(c) {
    try { fs.writeFileSync(CFG_FILE(), JSON.stringify(c, null, 2), 'utf8'); } catch (e) { log && log('snip cfg', e && e.message); }
  }

  const ok = fn => async (_e, ...a) => {
    try { return { ok: true, data: await fn(...a) }; }
    catch (e) { return { ok: false, error: e && e.message || String(e), code: e && e.code || 'EFAIL' }; }
  };

  const okE = fn => async (e, ...a) => {
    try { return { ok: true, data: await fn(e, ...a) }; }
    catch (err) { return { ok: false, error: err && err.message || String(err), code: err && err.code || 'EFAIL' }; }
  };

  // 1.5.2k: 系统级提示(托盘气泡;无托盘时用系统通知)。主窗口不在前台时,热键操作的提示也走这里,否则用户看不到
  function notifySys(title, body, onClick) {
    try { if (app.pepoNotify && app.pepoNotify(String(title || 'Pepo'), String(body || ''), onClick)) return true; } catch (e) { /* */ }
    try {
      const N = electron.Notification;
      if (N && N.isSupported && N.isSupported()) { const n = new N({ title: String(title || 'Pepo'), body: String(body || '') }); if (onClick) n.on('click', onClick); n.show(); return true; }
    } catch (e) { /* */ }
    return false;
  }
  function toastMain(msg) {
    const w = getWin && getWin();
    let shown = false;
    if (w && !w.isDestroyed()) {
      try { w.webContents.send('snip:toast', String(msg || '')); shown = w.isVisible() && w.isFocused() && !w.isMinimized(); } catch (e) { /* */ }
    }
    if (!shown) notifySys('Pepo 截图', msg);
  }

  function snipPreload() { return path.join(__dirname, '..', 'preload.js'); }
  function selectHtml() { return path.join(__dirname, '..', 'ui', 'snip', 'select.html'); }
  function pinHtml() { return path.join(__dirname, '..', 'ui', 'snip', 'pin.html'); }
  const uiDir = (...p) => path.join(__dirname, '..', 'ui', 'snip', ...p);
  const webPrefs = () => ({ preload: snipPreload(), contextIsolation: true, nodeIntegration: false, sandbox: false, webSecurity: false, backgroundThrottling: false });

  function destroySelects() {
    const list = selectWins.slice();
    selectWins = [];
    for (const w of list) {
      try { if (w && !w.isDestroyed()) w.destroy(); } catch (e) { /* */ }
    }
    if (list.length) scheduleSpares(700);
    try { dropCapFiles(); } catch (e) { /* */ }
  }

  // ---------- 1.5.2s 预热：每块屏一个「已加载好的隐藏选区窗口」，F1 时直接注入截图并显示 ----------
  // 冷建窗口 + 加载 select.html 实测 300–400 ms；预热后 F1 只剩 截屏 + 发送 + 首帧。PEPO_SNIP_SPARE=0 关闭。
  const SPARE_ON = process.env.PEPO_SNIP_SPARE !== '0';
  const spares = new Map();   // displayId -> { w, ready, bounds }
  let spareTimer = null;
  const readyWaiters = new Map();   // webContents.id -> fn
  const sameB = (a, b) => a && b && a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
  // 1.5.2t: 选区层必须「严丝合缝」盖住整块屏。实测（ZG001792：竖屏 1080×1920@100% + 3840×2160@150%）
  // 默认 thickFrame 的无边框窗口会被 Windows 按工作区裁小、带隐形边框：主屏 [-11,0,3867,2102]（客户区 2564×1394 DIP，
  // 底部任务栏一条是实时画面，冻结帧被拉伸），竖屏 1080×1872。thickFrame:false + 创建后再 setBounds → 精确 [0,0,3840,2160] / [-1080,117,1080,1920]。
  function newSelectWin(b) {
    const w = new BrowserWindow({
      x: b.x, y: b.y, width: b.width, height: b.height,
      frame: false, thickFrame: false, enableLargerThanScreen: true, transparent: false, resizable: false, movable: false, minimizable: false, maximizable: false,
      fullscreen: false, simpleFullscreen: false, skipTaskbar: true, alwaysOnTop: true, hasShadow: false, show: false, opacity: 1,
      backgroundColor: '#000000', title: 'Pepo · 截图', icon: path.join(__dirname, '..', 'app.ico'),
      webPreferences: { preload: snipPreload(), contextIsolation: true, nodeIntegration: false, sandbox: false, webSecurity: false, backgroundThrottling: false },
    });
    fitSelectWin(w, b);
    try { w.setAlwaysOnTop(true, 'screen-saver'); } catch (e) { try { w.setAlwaysOnTop(true); } catch (e2) { /* */ } }
    try { w.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true }); } catch (e) { /* */ }
    // 选区层显示/关闭不要 DWM 淡入淡出（淡入期间冻结帧与实时屏幕叠在一起 = 「两层图混在一起」）
    noTransitions(w, true);
    return w;
  }
  // 20261029-blackshot: hidden spare windows (idle for a while) have no fresh compositor frame; on show() Windows
  // paints backgroundColor #000 until the renderer presents -> black screen on the first capture. Keep the window
  // fully transparent until two animation frames ran while visible (or a 700 ms fallback). PEPO_SNIP_VEIL=0 disables.
  const VEIL_ON = process.platform === 'win32' && process.env.PEPO_SNIP_VEIL !== '0';
  function unveilWhenPainted(w, cb) {
    let done = false; const t0 = Date.now();
    const un = how => { if (done) return; done = true; try { if (w && !w.isDestroyed()) w.setOpacity(1); } catch (e) { /* */ } try { cb && cb(how, Date.now() - t0); } catch (e) { /* */ } };
    const fb = setTimeout(() => un('timeout'), 700);
    try {
      w.webContents.executeJavaScript('new Promise(function(r){var n=0;function f(){if(++n>=3)setTimeout(r,16);else requestAnimationFrame(f);}requestAnimationFrame(f);})', true)
        .then(() => { clearTimeout(fb); un('paint'); }, () => { clearTimeout(fb); un('error'); });
    } catch (e) { clearTimeout(fb); un('error'); }
  }
  // ---------- 20261029-blackshot2 ----------
  // Root-cause guard: (a) the captured frame itself can be all-black (first BitBlt right after the monitor wakes from
  // power-save / DWM not yet presenting) -> re-capture before showing; (b) a long-idle hidden spare window can have a
  // lost/unrestored 2D canvas (GPU process restart, driver TDR, sleep) -> drawImage silently draws nothing -> black.
  // Preload now verifies the draw and reports; a failed draw is redone in a fresh window. Spares are rebuilt when old
  // or after resume / unlock / GPU process gone. PEPO_SNIP_BS2=0 disables the re-capture / redo.
  const BS2_ON = process.env.PEPO_SNIP_BS2 !== '0';
  const SPARE_MAX_AGE = Math.max(60e3, Number(process.env.PEPO_SNIP_SPARE_AGE_MS) || 8 * 60e3);
  const redoFns = new Map();   // webContents.id -> fn(diag)
  function lumaOfBuf(buf, w, h) {
    // 32x18 point grid, BGRA/BGRX
    let sum = 0, n = 0, max = 0;
    if (!buf || w <= 0 || h <= 0 || buf.length < w * h * 4) return null;
    for (let gy = 0; gy < 18; gy++) { const y = Math.min(h - 1, Math.floor((gy + 0.5) * h / 18));
      for (let gx = 0; gx < 32; gx++) { const x = Math.min(w - 1, Math.floor((gx + 0.5) * w / 32)), o = (y * w + x) * 4;
        const l = (buf[o] * 29 + buf[o + 1] * 150 + buf[o + 2] * 77) >> 8; sum += l; n++; if (l > max) max = l; } }
    return { luma: +(sum / n).toFixed(1), max };
  }
  function lumaOfFile(file, w, h) {
    // 20261029-blackshot3: 同步读 18 行（本地 TEMP 文件映射，~1–3 ms）。不能用 fs.promises：素材库在网络盘上扫描时
    // libuv 线程池被占满，异步读要排队 10–50 s → 选区窗口迟迟不出、截图文件被 20 s 兜底删掉 → 黑/空截图（09:44–09:47 实测）。
    let fd = -1; const t0 = Date.now();
    try {
      fd = fs.openSync(file, 'r');
      const row = Buffer.allocUnsafe(w * 4); let sum = 0, n = 0, max = 0;
      for (let gy = 0; gy < 18; gy++) {
        const y = Math.min(h - 1, Math.floor((gy + 0.5) * h / 18));
        if (fs.readSync(fd, row, 0, row.length, y * w * 4) < row.length) return null;
        for (let gx = 0; gx < 32; gx++) { const o = Math.min(w - 1, Math.floor((gx + 0.5) * w / 32)) * 4;
          const l = (row[o] * 29 + row[o + 1] * 150 + row[o + 2] * 77) >> 8; sum += l; n++; if (l > max) max = l; }
        if (Date.now() - t0 > 200) return null;   // 磁盘异常慢：放弃检查，不拖慢截图
      }
      return { luma: +(sum / n).toFixed(1), max };
    } catch (e) { return null; } finally { if (fd >= 0) { try { fs.closeSync(fd); } catch (e) { /* */ } } }
  }
  const isBlack = st => !!st && st.max <= 3;
  function shotLuma(x) { return x.file ? lumaOfFile(x.file, x.width, x.height) : lumaOfBuf(x.bitmap, x.width, x.height); }
  // all-black (or 0-size) frame -> wait a moment and capture again (helper, then desktopCapturer). Returns shots (maybe replaced).
  let p2BlackAt = 0;
  function p2BlackNotify(ds) {
    try {
      if (readCfg().blackNotify === false || Date.now() - p2BlackAt < 10 * 60 * 1000) return;
      p2BlackAt = Date.now();
      const desc = ds.map(d => { const w = Math.round(d.size.width * (d.scaleFactor || 1)), h = Math.round(d.size.height * (d.scaleFactor || 1)); return (h > w ? '竖屏 ' : '') + w + '×' + h; }).join('、');
      notifySys('Pepo 截图：有屏幕截到全黑', desc + ' 自动重拍 5 次仍是全黑（显示器可能休眠，或内容本身是黑的）。按 Esc 退出后再按一次截图键即可；其它屏幕照常可截。');
    } catch (e) { /* */ }
  }
  async function fixBlackShots(shots, perf, T) {
    if (!BS2_ON || !shots || !shots.length) return shots;
    const st = shots.map(x => (x.width > 0 && x.height > 0 ? shotLuma(x) : { luma: 0, max: 0, zero: 1 }));
    perf.luma = st.map(v => (v ? v.luma : null));
    const bad = shots.map((x, i) => isBlack(st[i]));
    if (!bad.some(Boolean)) return shots;
    const ds = []; let allD = []; try { allD = screen.getAllDisplays(); } catch (e) { /* */ }
    shots.forEach((x, i) => { if (bad[i]) { const d = allD.find(z => z.id === x.displayId); if (d) ds.push(d); } });
    log && log('snip blackshot: black frame', JSON.stringify({ luma: perf.luma, sizes: shots.map(x => x.width + 'x' + x.height), ms: Date.now() - T }));
    for (let attempt = 1; attempt <= 3 && ds.length; attempt++) {
      await new Promise(r => setTimeout(r, attempt === 1 ? 0 : 150));   // 实测：助手刚启动的第一帧全黑，紧接着再截一次就正常
      let again = null;
      if (attempt < 3) again = await captureDisplaysFile(ds).catch(() => null);
      else { try { again = (await captureDisplays()).filter(x => ds.some(d => d.id === x.displayId)); } catch (e) { again = null; } }
      if (!again || !again.length) continue;
      const st2 = again.map(shotLuma);
      log && log('snip blackshot: recapture', attempt, JSON.stringify({ via: attempt < 3 ? 'helper' : 'desktopCapturer', luma: st2.map(v => (v ? v.luma : null)), ms: Date.now() - T }));
      again.forEach((x, k) => {
        if (isBlack(st2[k])) { if (x.file) dropCapFile(x.file); return; }
        const i = shots.findIndex(y => y.displayId === x.displayId);
        if (i >= 0) { if (shots[i].file) dropCapFile(shots[i].file); shots[i] = x; const j = ds.findIndex(d => d.id === x.displayId); if (j >= 0) ds.splice(j, 1); }
      });
      perf.recap = attempt;
    }
    // 20261204-p1A: 2026-12-02~04 日志里竖屏(1440x2560@1.5)三次重抓仍全黑约十几次。再给助手两次机会：
    // 换「一次截所有屏」的旧通道 + 等 450 ms 让刚暖机的助手出帧；仍黑就标记，选区层明确提示，不再静默给一块黑布。
    for (let attempt = 4; attempt <= 5 && ds.length && process.env.PEPO_SNIP_BS4 !== '0'; attempt++) {
      await new Promise(r => setTimeout(r, attempt === 4 ? 250 : 450));
      let again = null;
      if (attempt === 4) { const all = await captureDisplaysFast().catch(() => null); again = all ? all.filter(x => ds.some(d => d.id === x.displayId)) : null; }
      else again = await captureDisplaysFile(ds).catch(() => null);
      if (!again || !again.length) { log && log('snip blackshot: recapture', attempt, '{"via":"' + (attempt === 4 ? 'fast' : 'helper') + '","none":1}'); continue; }
      const st2 = again.map(shotLuma);
      log && log('snip blackshot: recapture', attempt, JSON.stringify({ via: attempt === 4 ? 'fast' : 'helper', luma: st2.map(v => (v ? v.luma : null)), ms: Date.now() - T }));
      again.forEach((x, k) => {
        if (isBlack(st2[k])) { if (x.file) dropCapFile(x.file); return; }
        const i = shots.findIndex(y => y.displayId === x.displayId);
        if (i >= 0) { if (shots[i].file && shots[i].file !== x.file) dropCapFile(shots[i].file); shots[i] = x; const j = ds.findIndex(d => d.id === x.displayId); if (j >= 0) ds.splice(j, 1); }
      });
      perf.recap = attempt;
    }
    if (ds.length) {
      perf.stillBlack = ds.length;
      for (const d of ds) { const x = shots.find(y => y.displayId === d.id); if (x) x.stillBlack = true; }
      p2BlackNotify(ds);   // 20261204-p2：托盘气泡提醒（10 分钟内只提醒一次）
      log && log('snip blackshot: still black after 5 tries', JSON.stringify({ displays: ds.map(d => d.id + ':' + Math.round(d.size.width * (d.scaleFactor || 1)) + 'x' + Math.round(d.size.height * (d.scaleFactor || 1))), ms: Date.now() - T }));
    }
    return shots;
  }
  function fitSelectWin(w, b) {
    try {
      if (!w || w.isDestroyed()) return;
      const cur = w.getBounds();
      if (!sameB(cur, b)) w.setBounds({ x: b.x, y: b.y, width: b.width, height: b.height });
    } catch (e) { /* */ }
  }
  // DWMWA_TRANSITIONS_FORCEDISABLED(3)：经常驻助手 pepo_snapdetect.exe dwm（~1 ms）设置。返回 Promise<bool>
  function hwndOf(w) {
    try { const b = w.getNativeWindowHandle(); return b.length >= 8 ? b.readBigUInt64LE(0).toString() : String(b.readUInt32LE(0)); } catch (e) { return null; }
  }
  function noTransitions(w, on) {
    if (process.platform !== 'win32' || !detect || !detect.available() || !w || w.isDestroyed()) return Promise.resolve(false);
    const h = hwndOf(w); if (!h) return Promise.resolve(false);
    return Promise.resolve(detect.dwm(h, [[3, on ? 1 : 0]])).then(r => !!(r && r.hr && r.hr[0] === 0)).catch(() => false);
  }
  function dropSpares() {
    for (const [, sp] of spares) { try { if (sp.w && !sp.w.isDestroyed()) sp.w.destroy(); } catch (e) { /* */ } }
    spares.clear();
  }
  function ensureSpares() {
    if (!SPARE_ON || capturing) return;
    let displays = [];
    try { displays = screen.getAllDisplays(); } catch (e) { return; }
    const ids = new Set(displays.map(d => d.id));
    for (const [id, sp] of spares) { if (!ids.has(id) || !sp.w || sp.w.isDestroyed()) { try { if (sp.w && !sp.w.isDestroyed()) sp.w.destroy(); } catch (e) { /* */ } spares.delete(id); } }
    for (const d of displays) {
      const cur = spares.get(d.id);
      if (cur && sameB(cur.bounds, d.bounds)) continue;
      if (cur) { try { cur.w.destroy(); } catch (e) { /* */ } spares.delete(d.id); }
      const w = newSelectWin(d.bounds);
      const sp = { w, ready: false, bounds: Object.assign({}, d.bounds), t0: Date.now() };
      spares.set(d.id, sp);
      w.on('closed', () => { if (spares.get(d.id) === sp) spares.delete(d.id); });
      w.webContents.once('did-finish-load', () => { sp.ready = true; sp.loadMs = Date.now() - sp.t0; });
      w.loadFile(selectHtml()).catch(err => { log && log('snip spare load', err && err.message); try { if (!w.isDestroyed()) w.destroy(); } catch (e) { /* */ } });
    }
  }
  function scheduleSpares(ms) {
    if (!SPARE_ON) return;
    if (spareTimer) clearTimeout(spareTimer);
    spareTimer = setTimeout(() => { spareTimer = null; try { ensureSpares(); } catch (e) { log && log('snip spares', e && e.message); } }, ms == null ? 800 : ms);
  }
  function takeSpare(shot) {
    const sp = spares.get(shot.displayId);
    if (!sp || !sp.ready || !sp.w || sp.w.isDestroyed() || !sameB(sp.bounds, shot.bounds)) return null;
    spares.delete(shot.displayId);
    try { sp.w.__bs2Age = Date.now() - sp.t0; } catch (e) { /* */ }
    return sp.w;
  }
  try {
    for (const ev of ['display-added', 'display-removed', 'display-metrics-changed']) screen.on(ev, () => { dropSpares(); scheduleSpares(2500); });
  } catch (e) { /* */ }
  // 20261029-blackshot2: never hand out a spare whose renderer/GPU state may be stale
  function rebuildSpares(why, ms) {
    if (!SPARE_ON || capturing || !spares.size) return;
    log && log('snip spares rebuild', why);
    dropSpares(); scheduleSpares(ms == null ? 1500 : ms);
  }
  try {
    const pm = electron.powerMonitor;
    if (pm && pm.on) for (const ev of ['resume', 'unlock-screen', 'user-did-become-active']) pm.on(ev, () => { rebuildSpares(ev, 1200); setTimeout(() => primeHelper(ev), 1500); });
  } catch (e) { /* */ }
  try {
    app && app.on && app.on('child-process-gone', (_e, d) => { if (d && d.type === 'GPU') { log && log('snip gpu process gone', d.reason, d.exitCode); rebuildSpares('gpu-gone', 2000); } });
  } catch (e) { /* */ }
  try {
    const ageT = setInterval(() => {
      if (capturing) return;
      for (const [, sp] of spares) if (sp && sp.ready && Date.now() - sp.t0 > SPARE_MAX_AGE) { rebuildSpares('age', 300); return; }
    }, 60e3);
    if (ageT.unref) ageT.unref();
  } catch (e) { /* */ }
  // 20261029-blackshot2 根因：pepo_snapdetect.exe 空闲 20 分钟自退；新启动的助手第一次 cap2 对 4K 主屏返回全黑帧
  // （ZG001792 实测 9 次里 7 次 max=0，第二次立刻正常）。所以：助手每次（重新）启动后先空截一帧「暖机」丢掉。
  let priming = null;
  function primeHelper(why) {
    if (!BS2_ON || priming || capturing || !detect || !detect.available() || !detect.capture2 || process.env.PEPO_SNIP_GDI === '0' || process.env.PEPO_SNIP_CAP2 === '0') return priming || Promise.resolve(false);
    const t0 = Date.now();
    priming = (async () => {
      let ds = []; try { ds = screen.getAllDisplays(); } catch (e) { /* */ }
      if (!ds.length) return false;
      if (!(await detect.warm())) return false;
      if (capturing) return false;
      const prefix = path.join(os.tmpdir(), 'pepo_prime_' + process.pid + '_' + (++capSeq).toString(36));
      const r = await detect.capture2(prefix, ds.map(d => detect.physBounds(d)), 1500);
      const L = [];
      for (let i = 0; i < ds.length; i++) {
        const f = prefix + '.' + i;
        if (r && r.rects && r.rects[i]) { try { const v = lumaOfFile(f, r.rects[i][0] | 0, r.rects[i][1] | 0); L.push(v ? v.max : null); } catch (e) { L.push(null); } }
        fs.promises.unlink(f).catch(() => {});
      }
      log && log('snip helper primed', why, JSON.stringify({ ok: !!r, max: L, ms: Date.now() - t0 }));
      return !!r;
    })().catch(() => false).finally(() => { priming = null; });
    return priming;
  }
  try {
    // 助手自退后 ≤60 s 内重新拉起并暖机（每 20 分钟一次 ~70 ms 截屏，几乎无开销），保证按 F1 时助手总是热的
    const primeT = setInterval(() => {
      if (!prewarmed || capturing || !detect || !detect.available() || (detect.alive && detect.alive())) return;
      primeHelper('respawn');
    }, 60e3);
    if (primeT.unref) primeT.unref();
  } catch (e) { /* */ }

  async function captureDisplays() {
    const displays = screen.getAllDisplays();
    // 取最大物理像素，保证缩略图够清晰
    let maxW = 0, maxH = 0;
    for (const d of displays) {
      const f = d.scaleFactor || 1;
      maxW = Math.max(maxW, Math.round(d.size.width * f));
      maxH = Math.max(maxH, Math.round(d.size.height * f));
    }
    maxW = Math.min(Math.max(maxW, 800), 7680);
    maxH = Math.min(Math.max(maxH, 600), 4320);

    let sources = [];
    try {
      sources = await desktopCapturer.getSources({
        types: ['screen'],
        thumbnailSize: { width: maxW, height: maxH },
        fetchWindowIcons: false,
      });
    } catch (e) {
      log && log('snip desktopCapturer', e && e.message);
      throw Object.assign(new Error('无法捕获屏幕（系统可能禁止截图权限）'), { code: 'ECAPTURE' });
    }
    if (!sources.length) throw Object.assign(new Error('没有可用的屏幕源'), { code: 'ECAPTURE' });

    // 按 display_id / 顺序匹配
    const out = [];
    for (let i = 0; i < displays.length; i++) {
      const d = displays[i];
      const idStr = String(d.id);
      let src = sources.find(s => String(s.display_id) === idStr);
      if (!src && sources[i]) src = sources[i];
      if (!src) src = sources[0];
      const img = src.thumbnail;
      if (!img || img.isEmpty()) continue;
      const f = d.scaleFactor || 1;
      const wantW = Math.round(d.size.width * f);
      const wantH = Math.round(d.size.height * f);
      let png = img;
      const sz = img.getSize();
      // 若捕获尺寸与物理分辨率差很多，按显示区域裁到比例
      if (sz.width > 0 && sz.height > 0 && (Math.abs(sz.width - wantW) > 4 || Math.abs(sz.height - wantH) > 4)) {
        try {
          // 等比缩放铺满
          png = img.resize({ width: wantW, height: wantH, quality: 'best' });
        } catch (e) { /* keep original */ }
      }
      // 1.5.2s: 原来 toDataURL()（PNG 编码，实测 1080×1920 416 ms + 3840×2160 136 ms）→ 改送原始 BGRA（toBitmap 1–4 ms）
      out.push({
        displayId: d.id,
        bounds: d.bounds,
        scaleFactor: f,
        size: d.size,
        bitmap: png.toBitmap(),
        width: png.getSize().width,
        height: png.getSize().height,
      });
    }
    if (!out.length) throw Object.assign(new Error('屏幕截图像为空'), { code: 'ECAPTURE' });
    return out;
  }

  /** 1.5.2s 快速截屏：pepo_snapdetect.exe 的 GDI BitBlt（物理像素），失败返回 null → 回退 desktopCapturer */
  const CAP_FILE = path.join(os.tmpdir(), 'pepo_cap_' + process.pid + '.bin');
  async function captureDisplaysFast() {
    if (!detect || !detect.available() || process.env.PEPO_SNIP_GDI === '0') return null;
    const displays = screen.getAllDisplays();
    const phys = displays.map(d => detect.physBounds(d));
    const r = await detect.capture(CAP_FILE, phys, 1500);
    if (!r) return null;
    const fh = await fs.promises.open(CAP_FILE, 'r');
    try {
      const out = [];
      let off = 0;
      for (let i = 0; i < displays.length; i++) {
        const d = displays[i];
        const w = r.rects[i][0] | 0, h = r.rects[i][1] | 0, len = w * h * 4;
        const buf = Buffer.allocUnsafeSlow(len);   // 每屏独立 ArrayBuffer（IPC 只拷这一屏）
        let got = 0;
        while (got < len) { const rr = await fh.read(buf, got, len - got, off + got); if (!rr.bytesRead) break; got += rr.bytesRead; }
        if (got !== len) return null;
        off += len;
        out.push({ displayId: d.id, bounds: d.bounds, scaleFactor: d.scaleFactor || 1, size: d.size, bitmap: buf, width: w, height: h });
      }
      out._ms = r.ms;
      return out;
    } finally {
      await fh.close().catch(() => {});
      fs.promises.unlink(CAP_FILE).catch(() => {}); // 不在 TEMP 留下屏幕内容
    }
  }

  // K.64：helper cap2（每屏一个文件映射文件，选区层在自己进程里直接读，主进程不读、不经 IPC 送 33 MB 像素）
  const capFiles = new Set();
  const loadedFiles = new Map();   // select webContents.id -> 像素文件（选区层读完就删）
  let capSeq = 0;
  function dropCapFile(f) { if (!f || !capFiles.has(f)) return; capFiles.delete(f); fs.promises.unlink(f).catch(() => {}); }
  function dropCapFiles() { for (const f of Array.from(capFiles)) dropCapFile(f); loadedFiles.clear(); }
  async function captureDisplaysFile(displays) {
    if (!detect || !detect.available() || !detect.capture2 || process.env.PEPO_SNIP_GDI === '0' || process.env.PEPO_SNIP_CAP2 === '0' || !displays.length) return null;
    const prefix = path.join(os.tmpdir(), 'pepo_cap_' + process.pid + '_' + (++capSeq).toString(36));
    const phys = displays.map(d => detect.physBounds(d));
    const r = await detect.capture2(prefix, phys, 1500);
    if (!r) { for (let i = 0; i < displays.length; i++) fs.promises.unlink(prefix + '.' + i).catch(() => {}); return null; }
    const out = displays.map((d, i) => {
      const f = prefix + '.' + i; capFiles.add(f);
      return { displayId: d.id, bounds: d.bounds, scaleFactor: d.scaleFactor || 1, size: d.size, file: f, width: r.rects[i][0] | 0, height: r.rects[i][1] | 0 };
    });
    out._ms = r.ms; out._blt = r.rects.map(x => x[2]);
    setTimeout(() => out.forEach(x => dropCapFile(x.file)), 20000);   // 兜底：不在 TEMP 留下屏幕内容
    return out;
  }

  // 「截图时隐藏 Pepo」（设置里开启时）：隐藏所有可见的 Pepo 窗口（主窗口 / 项目画板 / 贴图 / 设置 / 历史）。
  // 1.5.2t 根因修复：Windows 隐藏窗口有 ~100–200 ms 的 DWM 淡出动画，GDI 截屏在隐藏后 ~75 ms 就执行 →
  // 冻结帧里是半透明的 Pepo 窗口叠在后面的内容上。现在隐藏前先关掉这些窗口的 DWM 过渡动画（瞬间消失），恢复后再打开。
  async function hidePepoBriefly() {
    const hidden = [];
    const sel = new Set(selectWins);
    for (const [, sp] of spares) if (sp && sp.w) sel.add(sp.w);
    let all = [];
    try { all = BrowserWindow.getAllWindows(); } catch (e) { all = []; }
    const main = getWin && getWin();
    if (main && !all.includes(main)) all.push(main);
    pinWins.forEach(w => { if (!all.includes(w)) all.push(w); });
    const vis = all.filter(w => { try { return w && !w.isDestroyed() && !sel.has(w) && w.isVisible() && !w.isMinimized(); } catch (e) { return false; } });
    const okNoAnim = vis.length ? (await Promise.all(vis.map(w => noTransitions(w, true)))).every(Boolean) : true;
    for (const w of vis) { try { if (!w.isDestroyed()) { w.hide(); hidden.push(w); } } catch (e) { /* */ } }
    const restore = () => {
      for (const w of hidden) {
        try { if (w && !w.isDestroyed()) w.showInactive ? w.showInactive() : w.show(); } catch (e) { /* */ }
      }
      // 恢复后把系统动画还给这些窗口（最小化/最大化动画照常）
      setTimeout(() => { for (const w of hidden) noTransitions(w, false); }, 120);
    };
    restore.count = hidden.length;
    restore.noAnim = okNoAnim;
    return restore;
  }

  let captureT0 = 0;
  async function startRegionCapture(opts) {
    opts = opts || {};
    if (capturing) {
      // 再按一次截图热键：取消当前截图
      if (selectWins.length) { cancelSelect(); return { cancelled: true }; }
      // 1.5.2k: 防止 capturing 卡死(无选区窗口却一直 busy → 之后 F1 永远没反应)
      if (Date.now() - captureT0 < 8000) return { busy: true };
      log && log('snip capture: reset stuck capturing flag');
      capturing = false;
    }
    capturing = true;
    captureT0 = Date.now();
    destroySelects();
    const T = captureT0;
    const perf = {};

    const cfg = readCfg();
    let restore = () => {};
    try {
      if (cfg.autoHidePepo === true && !opts.keepVisible) {
        restore = await hidePepoBriefly();
        // 有窗口被隐藏时等它真正从屏幕上消失：已关淡出动画 → 等 2–3 帧；关不掉（助手不可用）→ 等淡出动画结束
        if (restore.count) await new Promise(r => setTimeout(r, restore.noAnim ? 50 : 320));
      }
      perf.hide = Date.now() - T;
      const useDetect = detect && cfg.detectMode !== 'off' && detect.available();
      // K.64：先截「光标所在的屏」（helper cap2：DIB 建在文件映射上，4K 一块 ~45–50 ms），这块屏的选区层马上显示；
      // 其它屏随后再截（选区层只盖住光标那块屏，截不到它）。旧版先把所有屏一起截完（2×4K 120–150 ms）再一起显示。
      let allD = [];
      try { allD = screen.getAllDisplays(); } catch (e) { allD = []; }
      let curD = null;
      try { curD = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()); } catch (e) { curD = null; }
      let firstD = curD ? allD.filter(d => d.id === curD.id) : [];
      if (!firstD.length) firstD = allD.slice();
      const restD = allD.filter(d => !firstD.includes(d));
      let shots = allD.length ? await captureDisplaysFile(firstD).catch(e => { log && log('snip cap2', e && e.message); return null; }) : null;
      const staged = !!shots;
      perf.cap = Date.now() - T; perf.capHelper = shots && shots._ms;
      if (staged) { perf.cap2 = 1; perf.blt = shots._blt; }
      let rawP = null;
      if (!staged) {
        // 旧路径：helper cap（一次截完所有屏，经主进程读文件 + IPC 送像素）→ 再不行 desktopCapturer
        shots = await captureDisplaysFast().catch(e => { log && log('snip fastcap', e && e.message); return null; });
        perf.cap = Date.now() - T; perf.capHelper = shots && shots._ms;
        rawP = useDetect ? detect.snapRaw(1500).catch(() => null) : Promise.resolve(null);
        if (!shots) { perf.fallback = 1; shots = await captureDisplays(); perf.cap = Date.now() - T; }
      }
      restore();
      restore = () => {};
      if (!shots || !shots.length) throw Object.assign(new Error('没有截到屏幕画面（系统未返回显示器图像），请再按一次'), { code: 'ENOSHOT' });
      try { shots = await fixBlackShots(shots, perf, T); } catch (e) { log && log('snip blackshot check', e && e.message); }   // 20261029-blackshot2
      perf.chk = Date.now() - T;
      let cursorDip = null;
      try { cursorDip = screen.getCursorScreenPoint(); } catch (e) { /* */ }

      const total = staged ? firstD.length + restD.length : shots.length;
      let remaining = total;
      const doneOne = () => {
        remaining -= 1;
        if (remaining <= 0) capturing = false;
      };
      const wins = [];
      let shownN = 0;
      let logged = false;
      function logPerf() { if (logged || !perf.allShown || (useDetect && perf.detect == null)) return; logged = true; log && log('snip perf', JSON.stringify(perf)); }

      const openOne = (shot, fresh) => {
        const spare = fresh ? null : takeSpare(shot);
        const w = spare || newSelectWin(shot.bounds);
        const wd = { spare: !!spare, age: spare ? (w.__bs2Age | 0) : 0, t0: Date.now() };   // 20261029-blackshot2 per-window diag
        selectWins.push(w);
        wins.push({ w, shot });
        w.on('closed', () => {
          selectWins = selectWins.filter(x => x !== w);
          if (shot.file && !shot.keepFile) dropCapFile(shot.file);
          if (!selectWins.length && !shot.redoing) { capturing = false; scheduleSpares(700); }
        });
        const b = shot.bounds;
        const cursor = (cursorDip && cursorDip.x >= b.x && cursorDip.y >= b.y && cursorDip.x < b.x + b.width && cursorDip.y < b.y + b.height)
          ? { x: cursorDip.x - b.x, y: cursorDip.y - b.y } : null;
        const payload = {
          k64: 1,   // 主进程支持 bgra 直传（选区层据此决定送原始像素还是 PNG）
          displayId: shot.displayId,
          bounds: shot.bounds,
          scaleFactor: shot.scaleFactor,
          bitmap: shot.bitmap,
          file: shot.file,
          dataURL: shot.dataURL,
          width: shot.width,
          height: shot.height,
          detect: null,
          detectPending: !!useDetect,
          cursor,
          blackHint: !!shot.stillBlack,   // 20261204-p1A
          history: rectHistory.filter(h => h.displayId === shot.displayId),
          cfg: { magnifier: cfg.magnifier, colorFmt: cfg.colorFmt, enterAction: cfg.enterAction, dblAction: cfg.dblAction, detectMode: cfg.detectMode },
        };
        const go = () => {
          if (w.isDestroyed()) return;
          const wcId = w.webContents.id;
          let shown = false;
          const show = why => {
            if (shown || w.isDestroyed()) return; shown = true; readyWaiters.delete(wcId); redoFns.delete(wcId);
            wd.why = why; wd.showAt = Date.now() - T;
            fitSelectWin(w, shot.bounds);
            // 20261029-blackshot: veil until the now-visible renderer has really presented a frame (first F1 after idle showed the black backgroundColor)
            const veil = VEIL_ON && !w.isDestroyed();
            if (veil) { try { w.setOpacity(0); } catch (e) { /* */ } }
            try { w.show(); w.focus(); } catch (e) { /* */ }
            fitSelectWin(w, shot.bounds);
            const logWin = (how, ms) => { wd.veil = how; wd.veilMs = ms; log && log('snip shot', JSON.stringify(wd)); };
            if (veil) unveilWhenPainted(w, logWin); else logWin('off', 0);
            shownN += 1;
            if (shownN === 1) perf.shown = Date.now() - T;
            if (shownN === total) { perf.allShown = Date.now() - T; perf.why = why; perf.spare = !!spare; logPerf(); }
          };
          readyWaiters.set(wcId, () => show('ready'));
          if (shot.file) loadedFiles.set(wcId, shot.file);
          // 20261029-blackshot2: preload reports whether the frame really reached the canvas
          redoFns.set(wcId, diag => {
            wd.draw = diag || null; wd.loadAt = Date.now() - T;
            if (!diag || !diag.bad || !BS2_ON || shot.redo || shown || w.isDestroyed()) return false;
            shown = true; readyWaiters.delete(wcId); redoFns.delete(wcId);
            log && log('snip blackshot: canvas draw failed, redo in fresh window', JSON.stringify(wd));
            const s2 = Object.assign({}, shot, { redo: 1, keepFile: false, redoing: false });
            shot.keepFile = true; shot.redoing = true;
            const i = shots.indexOf(shot); if (i >= 0) shots[i] = s2;
            openOne(s2, true);
            try { w.destroy(); } catch (e) { /* */ }
            return true;
          });
          try { w.webContents.send('snip:selectInit', payload); } catch (e) { /* */ }
          payload.bitmap = null; // 已发送，释放主进程引用
          setTimeout(() => show('timeout'), 600);
        };
        if (spare) go();
        else {
          w.webContents.once('did-finish-load', go);
          w.loadFile(selectHtml()).catch(err => {
            log && log('snip select load', err && err.message);
            if (w.isDestroyed()) { doneOne(); return; }
            // 1.5.2k: 偶发 ERR_FAILED 时重试一次;仍失败则销毁隐藏的置顶窗口并提示,避免「按了 F1 没反应」
            setTimeout(() => {
              if (w.isDestroyed()) { doneOne(); return; }
              w.loadFile(selectHtml()).catch(err2 => {
                log && log('snip select load retry', err2 && err2.message);
                try { if (!w.isDestroyed()) w.destroy(); } catch (e) { /* */ }
                doneOne();
                toastMain('截图界面加载失败，请再按一次截图快捷键');
              });
            }, 150);
          });
        }
      };
      for (const shot of shots.slice()) openOne(shot);

      // 其它屏：紧接着截（helper 串行：先截屏，再枚举窗口），截完立刻显示
      const allShotsP = (async () => {
        if (!staged) return shots;
        if (restD.length) {
          let more = await captureDisplaysFile(restD).catch(() => null);
          if (!more) {
            const all = await captureDisplaysFast().catch(() => null);
            more = all ? all.filter(x => restD.some(d => d.id === x.displayId)) : [];
          }
          try { if (more && more.length) more = await fixBlackShots(more, {}, T); } catch (e) { /* */ }   // 20261029-blackshot2
          perf.capRest = Date.now() - T;
          if (capturing || selectWins.length) { for (const shot of more) { shots.push(shot); openOne(shot); } }
          else for (const shot of more) if (shot.file) dropCapFile(shot.file);
          const missing = restD.length - more.length;
          for (let i = 0; i < missing; i++) doneOne();
        }
        return shots;
      })();
      if (!rawP) rawP = allShotsP.then(() => (useDetect && selectWins.length ? detect.snapRaw(1500).catch(() => null) : null));

      // 识别结果异步补上（首次悬停先是整屏 / 手动框选，结果到了立刻刷新高亮）
      Promise.all([rawP, allShotsP]).then(([raw]) => {
        perf.detect = Date.now() - T;
        if (raw && Array.isArray(raw.wins)) raw.wins = raw.wins.filter(x => x.t !== 'Pepo · 截图');
        lastWins = raw && Array.isArray(raw.wins) ? raw.wins.map(x => ({ h: x.h, r: x.r, t: x.t || '', c: x.c || '' })) : null;   // 20261204-p1B 来源识别
        let detMap = null;
        try { detMap = useDetect ? detect.convert(raw, shots) : null; } catch (e) { log && log('snip detect', e && e.message); detMap = null; }
        for (const { w, shot } of wins) {
          if (w.isDestroyed()) continue;
          const det = detMap && detMap.get(shot.displayId);
          try { w.webContents.send('snip:selectInit', { detectUpdate: true, detect: det ? { wins: det.wins, origin: det.origin, scale: det.scale } : null }); } catch (e) { /* */ }
        }
        for (const x of shots) x.bitmap = null;
        logPerf();
      }).catch(e => log && log('snip detect', e && e.message));
      return { displays: shots.length };
    } catch (e) {
      restore();
      capturing = false;
      destroySelects();
      throw e;
    }
  }

  function cancelSelect() {
    if (detect) detect.endSession();
    destroySelects();
    capturing = false;
    return true;
  }

  function stamp() {
    const d = new Date();
    const p = n => String(n).padStart(2, '0');
    return d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + '-' + p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds());
  }
  function savePngBuffer(buf, nameHint) {
    const dir = SNIP_DIR();
    const base = (nameHint || '截图').replace(/[\\/:*?"<>|]/g, '_').slice(0, 40);
    const file = path.join(dir, base + '-' + stamp() + '-' + crypto.randomBytes(2).toString('hex') + '.png');
    fs.writeFileSync(file, buf);
    setTimeout(pruneHistory, 1500);
    return file;
  }
  function autoSaveCopy(buf) {
    const cfg = readCfg();
    if (!cfg.autoSave) return null;
    try {
      fs.mkdirSync(cfg.autoSaveDir, { recursive: true });
      const f = path.join(cfg.autoSaveDir, 'Pepo截图-' + stamp() + '-' + crypto.randomBytes(2).toString('hex') + '.png');
      fs.writeFileSync(f, buf);
      return f;
    } catch (e) { log && log('snip autosave', e && e.message); toastMain('自动保存失败：' + (e && e.message)); return null; }
  }
  function listHistory(limit) {
    const dir = SNIP_DIR();
    let files = [];
    try {
      files = fs.readdirSync(dir).filter(n => /\.png$/i.test(n)).map(n => {
        const p = path.join(dir, n);
        try { const s = fs.statSync(p); return { path: p, name: n, mtime: s.mtimeMs, size: s.size }; } catch (e) { return null; }
      }).filter(Boolean);
    } catch (e) { files = []; }
    files.sort((a, b) => b.mtime - a.mtime);
    return typeof limit === 'number' ? files.slice(0, limit) : files;
  }
  function pruneHistory() {
    // 历史缓存只保留最近 N 张（仅本功能自己的 snips 目录）
    const keep = Math.max(100, Number(readCfg().historyMax) || 60);
    const all = listHistory();
    for (const f of all.slice(keep)) { try { fs.unlinkSync(f.path); } catch (e) { /* */ } }
  }

  function pngDataURL(buf) { return 'data:image/png;base64,' + buf.toString('base64'); }

  // K.64：预热一个隐藏的贴图窗口（已加载 pin.html），截图→贴图不用冷建窗口（实测冷建 + 加载 ~100 ms）
  let pinSpare = null;      // { w, ready }
  let pinSpareTimer = null;
  let prewarmed = false;    // 低配模式不预热（main.js 不调 prewarm）→ 也不预建贴图窗口
  const pinReadyWaiters = new Map();   // webContents.id -> fn
  function newPinWin(x, y, w, h) {
    const win = new BrowserWindow({
      x, y, width: w, height: h, useContentSize: true,
      minWidth: 8, minHeight: 8,
      frame: false, transparent: true, resizable: false, movable: true, minimizable: false, maximizable: false,
      fullscreenable: false, skipTaskbar: true, alwaysOnTop: true, hasShadow: false, show: false, enableLargerThanScreen: true,
      backgroundColor: '#00000000', title: 'Pepo · 贴图', icon: path.join(__dirname, '..', 'app.ico'),
      webPreferences: webPrefs(),
    });
    try { win.setAlwaysOnTop(true, 'floating'); } catch (e) { try { win.setAlwaysOnTop(true); } catch (e2) { /* */ } }
    try { win.setContentBounds({ x, y, width: w, height: h }); } catch (e) { /* */ }
    return win;
  }
  function ensurePinSpare() {
    if (!SPARE_ON || !prewarmed || pinSpare) return;
    try {
      const w = newPinWin(0, 0, 64, 64);
      const sp = { w, ready: false };
      pinSpare = sp;
      w.on('closed', () => { if (pinSpare === sp) pinSpare = null; });
      w.webContents.once('did-finish-load', () => { sp.ready = true; });
      w.loadFile(uiDir('pin.html')).catch(err => { log && log('snip pin spare load', err && err.message); try { if (!w.isDestroyed()) w.destroy(); } catch (e) { /* */ } });
    } catch (e) { log && log('snip pin spare', e && e.message); }
  }
  function schedulePinSpare(ms) {
    if (!SPARE_ON || !prewarmed) return;
    if (pinSpareTimer) clearTimeout(pinSpareTimer);
    pinSpareTimer = setTimeout(() => { pinSpareTimer = null; ensurePinSpare(); }, ms == null ? 1200 : ms);
  }
  function takePinSpare() {
    const sp = pinSpare;
    if (!sp || !sp.ready || !sp.w || sp.w.isDestroyed()) return null;
    pinSpare = null;
    return sp.w;
  }
  function dropPinSpare() {
    if (pinSpareTimer) { clearTimeout(pinSpareTimer); pinSpareTimer = null; }
    const sp = pinSpare; pinSpare = null;
    try { if (sp && sp.w && !sp.w.isDestroyed()) sp.w.destroy(); } catch (e) { /* */ }
  }

  /** 打开贴图窗口。meta: { path, rect (DIP，原位贴出), name, deferSave } */
  function openPin(img, meta) {
    meta = meta || {};
    if (!img || img.isEmpty()) throw Object.assign(new Error('图片无效'), { code: 'EARG' });
    const sz = img.getSize();
    let filePath = meta.path && fs.existsSync(meta.path) ? meta.path : null;
    if (!filePath && !meta.deferSave) filePath = savePngBuffer(img.toPNG(), meta.name || '贴图');
    let x, y, w, h, sf, zoom = 1;
    if (meta.rect && meta.rect.width > 0) {
      const disp = screen.getDisplayMatching(meta.rect);
      sf = sz.width / Math.max(1, meta.rect.width);
      x = Math.round(meta.rect.x); y = Math.round(meta.rect.y);
      w = Math.round(meta.rect.width); h = Math.round(meta.rect.height);
      if (!(sf > 0.2 && sf < 8)) sf = disp.scaleFactor || 1;
    } else {
      const cursor = screen.getCursorScreenPoint();
      const disp = screen.getDisplayNearestPoint(cursor);
      const work = disp.workArea || disp.bounds;
      sf = disp.scaleFactor || 1;
      w = sz.width / sf; h = sz.height / sf;
      zoom = Math.min(1, work.width * 0.9 / Math.max(1, w), work.height * 0.9 / Math.max(1, h));
      w = Math.max(8, Math.round(w * zoom)); h = Math.max(8, Math.round(h * zoom));
      x = Math.round(cursor.x - w / 2); y = Math.round(cursor.y - h / 2);
      x = Math.min(Math.max(work.x, x), work.x + work.width - w);
      y = Math.min(Math.max(work.y, y), work.y + work.height - h);
    }
    const id = 'pin_' + (++pinSeq) + '_' + crypto.randomBytes(3).toString('hex');
    let win = takePinSpare();
    const fromSpare = !!win;
    if (win) { try { win.setContentBounds({ x, y, width: w, height: h }); } catch (e) { /* */ } }
    else win = newPinWin(x, y, w, h);
    pinWins.set(id, win);
    pinState.set(id, { clickThrough: false, top: true });
    if (filePath) pinPaths.set(id, filePath);
    const wcId = win.webContents.id;
    win.on('closed', () => { pinWins.delete(id); pinState.delete(id); pinPaths.delete(id); pinReadyWaiters.delete(wcId); });
    // K.64：送原始 BGRA 像素（旧版：PNG 编码 → base64 data URL → 贴图窗口再解码）
    const initPayload = { id, k64: 1, bgra: img.toBitmap(), path: filePath, width: sz.width, height: sz.height, sf, zoom, hint: firstPinHint };
    firstPinHint = false;
    let shown = false;
    const afterShow = () => {
      if (filePath || !meta.deferSave) return;
      setTimeout(() => {
        try {
          const buf = img.toPNG();
          const f = savePngBuffer(buf, meta.name || '截图');
          autoSaveCopy(buf);
          if (pinWins.get(id) === win) pinPaths.set(id, f);
        } catch (e) { log && log('snip pin save', e && e.message); }
      }, 80);
    };
    const showPin = () => {
      if (shown || win.isDestroyed()) return; shown = true; pinReadyWaiters.delete(wcId);
      try { if (pinsHidden) showAllPins(); win.show(); win.focus(); } catch (e) { /* */ }
      afterShow();
    };
    const send = () => {
      if (win.isDestroyed()) return;
      pinReadyWaiters.set(wcId, showPin);   // 贴图窗口画好第一帧后 snip:pinReady → 显示（不会先闪一下空白）
      try { win.webContents.send('snip:pinInit', initPayload); } catch (e) { /* */ }
      initPayload.bgra = null;
      setTimeout(showPin, 160);
    };
    if (fromSpare) send();
    else {
      win.webContents.once('did-finish-load', send);
      win.loadFile(uiDir('pin.html')).catch(err => log && log('snip pin load', err && err.message));
    }
    schedulePinSpare();
    return { id, path: filePath, width: sz.width, height: sz.height };
  }

  function openPinFromDataURL(dataURL, meta) {
    if (!dataURL || typeof dataURL !== 'string') throw Object.assign(new Error('没有图片数据'), { code: 'EARG' });
    return openPin(nativeImage.createFromDataURL(dataURL), meta);
  }

  function finishSelect(payload) {
    if (detect) detect.endSession();
    destroySelects();
    capturing = false;
    if (!payload || !payload.dataURL) return { cancelled: true };
    return openPinFromDataURL(payload.dataURL, { name: '截图', rect: payload.rect });
  }

  async function pinFromClipboard() {
    const img = clip ? await clip.readImage() : clipboard.readImage();
    if (!img || img.isEmpty()) {
      // 剪贴板是图片文件路径 / 文本时也尝试
      const t = String((clip ? await clip.readText() : clipboard.readText()) || '').trim().replace(/^"|"$/g, '');
      if (t && /\.(png|jpe?g|bmp|gif|webp)$/i.test(t) && fs.existsSync(t)) return openPin(nativeImage.createFromPath(t), { name: '剪贴板' });
      toastMain('剪贴板里没有图片（先复制一张图片，再按贴图快捷键）');
      throw Object.assign(new Error('剪贴板里没有图片'), { code: 'ENOENT', toasted: true });
    }
    return openPin(img, { name: '剪贴板' });
  }

  function ensureLibrary() {
    if (!mgr) throw Object.assign(new Error('素材库不可用'), { code: 'ENOLIB' });
    let cur = mgr.current();
    if (cur) return cur;
    for (const e of mgr.list()) {
      if (!e.exists) continue;
      try { return mgr.switchTo(e.id); } catch (err) { /* */ }
    }
    let parent;
    try { parent = app.getPath('documents'); } catch (e) { parent = os.homedir(); }
    return mgr.create(parent, '我的素材库');
  }

  async function importToLibrary(filePath, o) {
    o = o || {};
    const lib = ensureLibrary();
    const io = { mode: 'copy', tags: [].concat(o.tags || ['截图', '贴屏']), note: o.note || 'Pepo 截图', duplicate: 'skip', all: true };
    if (o.folder) io.folder = o.folder;   // 20261204-p1B
    if (o.url) io.url = o.url;
    const rep = await lib.importFiles([filePath], io);
    if (o.aiTags && o.aiTags.length && rep && rep.added && rep.added.length && typeof lib.setAiTags === 'function') { try { lib.setAiTags(rep.added, o.aiTags); } catch (e) { log && log('snip lib aiTags', e && e.message); } }
    const dup = rep && rep.duplicates && rep.duplicates[0];
    if (dup && !(rep.added && rep.added.length)) {   // 20261204-p1B：完全相同的图不重复入库；选了文件夹就把已有的那张加进去（与网页收藏一致）
      try { const it = lib.get(dup.existingId); if (it) { dup.name = dup.name || it.name || ''; if (o.folder && !it.deleted && !(it.folders || []).includes(o.folder) && typeof lib.addToFolders === 'function') { lib.addToFolders([dup.existingId], [o.folder]); dup.addedToFolder = true; } } } catch (e) { log && log('snip lib dup', e && e.message); }
    }
    toastMain(dup && !(rep.added && rep.added.length) ? '库里已有完全相同的图，没有重复存入' + (dup.name ? '：' + dup.name : '') + (dup.addedToFolder ? '（已加入所选文件夹）' : '') : '已存入素材库');
    const main = getWin && getWin();
    if (main && !main.isDestroyed()) { try { main.webContents.send('lib:event', { type: 'change', reason: 'import', libId: lib.id }); } catch (e) { /* */ } }
    return { path: filePath, report: rep };
  }
  // 20261204-p2：入库后同时放进画板（画板开着就静默追加不抢焦点；没开则打开上次画板）
  function p2LibPathOf(rep, fallback) {
    try {
      const lib = ensureLibrary(); const dup = rep && rep.duplicates && rep.duplicates[0];
      const id = rep && rep.added && rep.added[0] ? rep.added[0] : (dup && dup.existingId);
      const p = id ? lib.filePath(id) : null; if (p && fs.existsSync(p)) return p;
    } catch (e) { /* */ }
    return fallback;
  }
  function p2DropToBoard(p, toast, origin) {
    if (!boardHost || typeof boardHost.dropToBoard !== 'function') return null;
    try { const r = boardHost.dropToBoard([p], { toast: toast || '已从截图放入 1 张', origin: origin || null }); /* 20261204-p5 带出处 */ log && log('snip p2 toBoard', JSON.stringify({ board: r && r.board, opened: !!(r && r.opened) })); return r; } catch (e) { log && log('snip p2 toBoard fail', e && e.message); return null; }
  }
  function p2AfterImport(r, file) {
    if (readCfg().libToBoard === true) p2DropToBoard(p2LibPathOf(r && r.report, file));
    return r;
  }
  function addToBoard(filePath, origin) {
    if (!boardHost || typeof boardHost.open !== 'function') throw Object.assign(new Error('项目画板不可用'), { code: 'ENOBOARD' });
    if (typeof boardHost.dropToBoard === 'function') {   // 20261204-p2：画板开着就静默追加；没开就打开上次的画板
      const b = p2DropToBoard(filePath, '已从截图放入 1 张', origin);
      if (b) { if (!b.opened) toastMain('已放进画板「' + b.board + '」'); return { path: filePath, added: 1, board: b.board }; }
    }
    boardHost.open();
    const r = boardHost.addPaths([filePath], { layout: 'cascade' });
    toastMain('已加入项目画板');
    return { path: filePath, added: r && r.added };
  }
  async function sendFile(filePath, appId) {
    if (!sendTo) throw Object.assign(new Error('送入制作软件不可用'), { code: 'EUNAVAIL' });
    const r = await sendTo.openIn(String(appId || ''), [filePath], { shell, log });
    if (!r.ok) throw Object.assign(new Error(r.error || '送入失败'), { code: r.code || 'EOPEN' });
    return r;
  }
  async function saveImageAs(img, parent) {
    const r = await dialog.showSaveDialog(parent && !parent.isDestroyed() ? parent : undefined, {
      title: '保存截图',
      defaultPath: path.join(readCfg().autoSaveDir || app.getPath('pictures'), 'Pepo截图-' + stamp() + '.png'),
      filters: [{ name: 'PNG 图片', extensions: ['png'] }, { name: 'JPEG', extensions: ['jpg', 'jpeg'] }],
    });
    if (r.canceled || !r.filePath) return { cancelled: true };
    let dest = r.filePath;
    const ext = path.extname(dest).toLowerCase();
    try { fs.mkdirSync(path.dirname(dest), { recursive: true }); } catch (e) { /* */ }
    if (ext === '.jpg' || ext === '.jpeg') fs.writeFileSync(dest, img.toJPEG(92));
    else { if (!ext) dest += '.png'; fs.writeFileSync(dest, img.toPNG()); }
    return { path: dest };
  }

  /** 框选层动作 */
  async function selectAction(p) {
    p = p || {};
    if (p.hist && p.displayId != null) {
      const h = Object.assign({ displayId: p.displayId }, p.hist);
      rectHistory = [h].concat(rectHistory.filter(x => !(x.displayId === h.displayId && x.x === h.x && x.y === h.y && x.w === h.w && x.h === h.h))).slice(0, 20);
    }
    if (detect) detect.endSession();
    destroySelects();
    capturing = false;
    if (!p.dataURL && !p.bgra) return { cancelled: true };
    let img;
    const bw = p.bw | 0, bh = p.bh | 0;
    if (p.bgra && bw > 0 && bh > 0 && p.bgra.byteLength >= bw * bh * 4) {
      // K.64：选区层直接送原始 BGRA（不做 PNG 编码 → base64 → 解码）
      const b = Buffer.from(p.bgra.buffer || p.bgra, p.bgra.byteOffset || 0, bw * bh * 4);
      img = nativeImage.createFromBitmap(b, { width: bw, height: bh, scaleFactor: 1 });
    } else if (p.dataURL) img = nativeImage.createFromDataURL(p.dataURL);
    if (!img || img.isEmpty()) throw Object.assign(new Error('图片无效'), { code: 'EARG' });
    if (p.act === 'pin' || !p.act) {
      // K.64：先把贴图显示出来，PNG 编码 / 写历史 / 自动保存放到显示之后（大图 PNG 编码要几十到几百 ms）
      const r = openPin(img, { rect: p.rect, name: '截图', deferSave: true });
      try { const w0 = winAtRect(p.rect); if (r && r.id && w0) { pinSources.set(r.id, { hwnd: w0.h, title: w0.t }); const pw = pinWins.get(r.id); if (pw) pw.once('closed', () => pinSources.delete(r.id)); } } catch (e) { /* */ }
      return r;
    }
    if (p.act === 'ocr') return openOcr(img, { from: 'select' });   // K.73 文字识别:不写历史、不自动保存
    const buf = img.toPNG();
    const file = savePngBuffer(buf, '截图');
    autoSaveCopy(buf);
    switch (p.act) {
      case 'copy': await clipWriteImage(img); return { path: file, copied: true };
      case 'save': return saveImageAs(img);
      case 'lib': clipWriteImage(img).catch(() => {});
        if (readCfg().libConfirm !== false ? !p.quick : p.quick) return openLibSave(file, img, { rect: p.rect, from: 'select' });   // 20261204-p1B
        return p2AfterImport(await importToLibrary(file), file);
      case 'board': {
        clipWriteImage(img).catch(() => {});
        let origin = null;   // 20261204-p5：顺手记下截图来源（软件 / 窗口标题 / 网址），最多等 1.2 秒
        try {
          const w0 = winAtRect(p.rect);
          if (w0) {
            origin = { title: w0.t };
            const s = await Promise.race([detectSource(w0.h, w0.t).catch(() => null), new Promise(r => setTimeout(() => r(null), 1200))]);
            if (s) origin = { app: s.app, title: s.title || w0.t, url: s.url };
          }
        } catch (e) { /* */ }
        return addToBoard(file, origin);
      }
      case 'send': return sendFile(file, p.appId);
      case 'pin':
      default:
        return openPin(img, { path: file, rect: p.rect });
    }
  }

  // ---------- 贴图窗口：兼容旧 IPC ----------
  async function persistPinImage(pinId, dataURL) {
    let filePath = null;
    if (dataURL) {
      const img = nativeImage.createFromDataURL(dataURL);
      if (img.isEmpty()) throw Object.assign(new Error('图片无效'), { code: 'EARG' });
      filePath = savePngBuffer(img.toPNG(), '贴图标注');
      try { await clipWriteImage(img); } catch (e) { /* */ }
    }
    return { path: filePath, win: pinWins.get(pinId) };
  }
  async function toLibrary(pinId, dataURL, o) {
    const { path: filePath, win } = await persistPinImage(pinId, dataURL);
    if (!filePath) throw Object.assign(new Error('没有可入库的文件'), { code: 'ENOENT' });
    o = o || {};
    if (readCfg().libConfirm !== false ? !o.quick : o.quick) {   // 20261204-p1B 贴图里的「素材库」同样先确认
      let rect = null; try { if (win && !win.isDestroyed()) { const b = win.getContentBounds(); rect = { x: b.x, y: b.y, width: b.width, height: b.height }; } } catch (e) { /* */ }
      return openLibSave(filePath, nativeImage.createFromPath(filePath), { rect, from: 'pin', source: pinSources.get(pinId) || null });
    }
    return importToLibrary(filePath, o);
  }
  async function toBoard(pinId, dataURL) {
    const { path: filePath } = await persistPinImage(pinId, dataURL);
    if (!filePath) throw Object.assign(new Error('没有可放入画板的文件'), { code: 'ENOENT' });
    const ps = pinSources.get(pinId);
    return addToBoard(filePath, ps && ps.title ? { title: ps.title } : null);
  }
  async function sendPinTo(pinId, dataURL, appId) {
    const { path: filePath } = await persistPinImage(pinId, dataURL);
    if (!filePath) throw Object.assign(new Error('没有可送入的文件'), { code: 'ENOENT' });
    return sendFile(filePath, appId);
  }
  async function savePinAs(pinId, dataURL) {
    const img = nativeImage.createFromDataURL(dataURL);
    if (img.isEmpty()) throw Object.assign(new Error('图片无效'), { code: 'EARG' });
    return saveImageAs(img, pinWins.get(pinId));
  }
  async function copyPin(dataURL) {
    const img = nativeImage.createFromDataURL(dataURL);
    if (img.isEmpty()) throw Object.assign(new Error('图片无效'), { code: 'EARG' });
    await clipWriteImage(img);
    return true;
  }
  function closePin(pinId) {
    const w = pinWins.get(pinId);
    if (w && !w.isDestroyed()) { try { w.close(); } catch (e) { try { w.destroy(); } catch (e2) { /* */ } } }
    pinWins.delete(pinId);
    return true;
  }
  function setPinOpacity(pinId, opacity) {
    const w = pinWins.get(pinId);
    if (!w || w.isDestroyed()) return false;
    const v = Math.max(0.1, Math.min(1, Number(opacity) || 1));
    try { w.setOpacity(v); } catch (e) { /* */ }
    return v;
  }
  function setPinClickThrough(pinId, on) {
    const w = pinWins.get(pinId);
    if (!w || w.isDestroyed()) return false;
    try {
      if (on) { w.setIgnoreMouseEvents(true); w.setFocusable && w.setFocusable(false); w.blur(); }
      else { w.setIgnoreMouseEvents(false); w.setFocusable && w.setFocusable(true); }
    } catch (e) { /* */ }
    const s = pinState.get(pinId); if (s) s.clickThrough = !!on;
    if (on) toastMain('贴图已鼠标穿透，按 ' + (readCfg().hotkeyClickThroughOff || 'Ctrl+F3') + ' 恢复');
    return !!on;
  }
  function clickThroughOffAll() {
    let n = 0;
    pinWins.forEach((w, id) => { const s = pinState.get(id); if (s && s.clickThrough) { setPinClickThrough(id, false); n++; } });
    if (n) toastMain('已恢复 ' + n + ' 张贴图的鼠标操作');
    return n;
  }
  function hideAllPins() { pinWins.forEach(w => { try { if (!w.isDestroyed()) w.hide(); } catch (e) { /* */ } }); pinsHidden = true; }
  function showAllPins() { pinWins.forEach(w => { try { if (!w.isDestroyed()) w.showInactive(); } catch (e) { /* */ } }); pinsHidden = false; }
  function toggleAllPins() {
    if (!pinWins.size) { pinsHidden = false; return false; }
    if (pinsHidden) showAllPins(); else hideAllPins();
    return !pinsHidden;
  }
  function closeAllPins() { Array.from(pinWins.keys()).forEach(closePin); pinsHidden = false; }

  function pinIdOf(sender) {
    for (const [id, w] of pinWins) { try { if (!w.isDestroyed() && w.webContents === sender) return id; } catch (e) { /* */ } }
    return null;
  }
  function movePinBy(pinId, dx, dy) {
    const w = pinWins.get(pinId);
    if (!w || w.isDestroyed()) return false;
    const b = w.getBounds();
    w.setPosition(Math.round(b.x + (Number(dx) || 0)), Math.round(b.y + (Number(dy) || 0)));
    return true;
  }
  function resizePinBy(pinId, factor) {
    const w = pinWins.get(pinId);
    if (!w || w.isDestroyed()) return false;
    const f = Number(factor) || 1;
    if (!(f > 0.5 && f < 2)) return false;
    const b = w.getContentBounds();
    const nw = Math.max(8, Math.round(b.width * f)), nh = Math.max(8, Math.round(b.height * f));
    w.setContentBounds({ x: Math.round(b.x + b.width / 2 - nw / 2), y: Math.round(b.y + b.height / 2 - nh / 2), width: nw, height: nh });
    return true;
  }
  function pinLayout(sender, o) {
    const id = pinIdOf(sender);
    const w = id && pinWins.get(id);
    if (!w || w.isDestroyed() || !o) return false;
    const W = Math.max(8, Math.round(Number(o.w) || 8)), H = Math.max(8, Math.round(Number(o.h) || 8));
    const b = w.getContentBounds();
    if (b.width === W && b.height === H) return true;
    let x = b.x, y = b.y;
    if (o.anchor === 'center') { x = Math.round(b.x + b.width / 2 - W / 2); y = Math.round(b.y + b.height / 2 - H / 2); }
    else if (o.anchor === 'cursor') {
      const c = screen.getCursorScreenPoint();
      const rx = (c.x - b.x) / Math.max(1, b.width), ry = (c.y - b.y) / Math.max(1, b.height);
      x = Math.round(c.x - rx * W); y = Math.round(c.y - ry * H);
    }
    w.setContentBounds({ x, y, width: W, height: H });
    return true;
  }

  function pinMenu(sender, st) {
    const id = pinIdOf(sender);
    const w = id && pinWins.get(id);
    if (!w || w.isDestroyed() || !Menu) return false;
    st = st || {};
    const ps = pinState.get(id) || {};
    const cmd = (c, arg) => () => { try { w.webContents.send('snip:pinCmd', { cmd: c, arg }); } catch (e) { /* */ } };
    const cfg = readCfg();
    const tpl = [
      { label: st.annotating ? '结束标注' : '标注', accelerator: 'Space', click: cmd('annotate') },
      { type: 'separator' },
      { label: '复制', accelerator: 'Ctrl+C', click: cmd('copy') },
      { label: '文字识别（OCR）', accelerator: 'O', click: cmd('ocr') },
      { label: '另存为…', accelerator: 'Ctrl+S', click: cmd('save') },
      { label: '存入素材库', click: cmd('lib') },
      { label: '加入项目画板', click: cmd('board') },
      { label: '送入制作软件', submenu: [
        { label: 'Photoshop', click: cmd('send', 'photoshop') },
        { label: 'Cinema 4D', click: cmd('send', 'c4d') },
        { label: 'KeyShot', click: cmd('send', 'keyshot') },
      ] },
      { type: 'separator' },
      { label: '旋转 / 翻转', submenu: [
        { label: '向左旋转', accelerator: '1', click: cmd('rotl') },
        { label: '向右旋转', accelerator: '2', click: cmd('rotr') },
        { label: '水平翻转', accelerator: '3', click: cmd('fliph') },
        { label: '垂直翻转', accelerator: '4', click: cmd('flipv') },
      ] },
      { label: '缩放（' + Math.round((st.zoom || 1) * 100) + '%）', submenu: [25, 50, 75, 100, 150, 200, 300].map(z => ({ label: z + '%', type: 'radio', checked: Math.round((st.zoom || 1) * 100) === z, click: cmd('zoom', z / 100) })) },
      { label: '不透明度（' + Math.round((st.opacity || 1) * 100) + '%）', submenu: [100, 90, 80, 70, 60, 50, 40, 30, 20].map(v => ({ label: v + '%', type: 'radio', checked: Math.round((st.opacity || 1) * 100) === v, click: cmd('opacity', v / 100) })) },
      { label: '鼠标穿透（' + (cfg.hotkeyClickThroughOff || 'Ctrl+F3') + ' 恢复）', type: 'checkbox', checked: !!ps.clickThrough, click: () => setPinClickThrough(id, !ps.clickThrough) },
      { label: '始终置顶', type: 'checkbox', checked: ps.top !== false, click: () => { ps.top = !(ps.top !== false); try { w.setAlwaysOnTop(ps.top, 'floating'); } catch (e) { /* */ } } },
      { type: 'separator' },
      { label: '在文件夹中显示原图', click: () => { const p = initPathOf(id); if (p) shell.showItemInFolder(p); } },
      { label: '隐藏全部贴图' + (cfg.hotkeyHidePins ? '（' + cfg.hotkeyHidePins + ' 恢复）' : ''), click: () => hideAllPins() },
      { label: '截图历史…', click: () => openHistory() },
      { label: '截图设置…', click: () => openSettings() },
      { type: 'separator' },
      { label: '关闭', accelerator: 'Esc', click: cmd('close') },
      { label: '关闭全部贴图', click: () => closeAllPins() },
    ];
    Menu.buildFromTemplate(tpl).popup({ window: w });
    return true;
  }
  function initPathOf(id) { return pinPaths.get(id) || null; }

  // ---------- 20261204 第一期 B/C：「存入素材库」确认面板 ----------
  // 截图 → 面板：选文件夹（记住上次）/ 标签（最近用过）/ AI 建议标签（Chinese-CLIP 零样本）/ 库里相似图（CLIP 近邻）/ 来源（软件 · 窗口 · 浏览器网址）。
  // 一次 CLIP 编码同时得到「查重」和「AI 标签」；模型没装 / 智能搜图关闭时面板照常可用，只是这两块显示原因。
  const libSaves = new Map();   // webContents.id -> state
  function winAtRect(rect) {
    if (!rect || !lastWins || !lastWins.length) return null;
    let pt = { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
    try { if (screen.dipToScreenPoint) pt = screen.dipToScreenPoint({ x: Math.round(pt.x), y: Math.round(pt.y) }); } catch (e) { /* */ }
    const own = new Set(); try { for (const w of BrowserWindow.getAllWindows()) { try { own.add(Number(w.getNativeWindowHandle().readBigUInt64LE ? w.getNativeWindowHandle().readBigUInt64LE(0) : w.getNativeWindowHandle().readUInt32LE(0))); } catch (e) { /* */ } } } catch (e) { /* */ }
    for (const w of lastWins) {
      const r = w.r; if (!r || !w.h || own.has(Number(w.h))) continue;
      if (/^Pepo( ·|$)/.test(w.t || '')) continue;
      if (pt.x >= r[0] && pt.y >= r[1] && pt.x < r[0] + r[2] && pt.y < r[1] + r[3]) return w;
    }
    return null;
  }
  function detectSource(hwnd, title) {
    return new Promise(resolve => {
      const base = { app: '', proc: '', title: title || '', url: '' };
      const script = path.join(__dirname, 'snip_source.ps1');
      const h = Math.round(Number(hwnd) || 0);
      if (process.platform !== 'win32' || !h || !fs.existsSync(script)) return resolve(base);
      let out = ''; let done = false;
      const fin = v => { if (done) return; done = true; resolve(v); };
      let child;
      try {
        child = require('child_process').spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script, '-Hwnd', String(h)], { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
      } catch (e) { return fin(base); }
      const to = setTimeout(() => { try { child.kill(); } catch (e) { /* */ } fin(base); }, 6000);
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', d => { out += d; });
      child.on('error', () => { clearTimeout(to); fin(base); });
      child.on('exit', () => {
        clearTimeout(to);
        try {
          const j = JSON.parse(out.replace(/\uFEFF/g, '').trim().split(/\r?\n/).filter(Boolean).pop() || '{}');
          let url = String(j.url || '').trim();
          if (url && !/^[a-z]+:\/\//i.test(url)) url = 'https://' + url;
          const zw = v => String(v || '').replace(/[\u200B-\u200F\u202A-\u202E\u2060-\u2064\uFEFF]/g, '').trim();   // 飞书等网页标题里夹带零宽字符
          fin({ app: zw(j.app), proc: zw(j.proc), title: zw(j.title || title), url });
        } catch (e) { fin(base); }
      });
    });
  }
  function flatFolders(lib) {
    const out = [];
    let tree = []; try { tree = lib.folderTree() || []; } catch (e) { tree = []; }
    const walk = (nodes, depth) => { for (const n of nodes || []) { out.push({ id: n.id, name: n.name, depth, count: n.count || 0 }); walk(n.children, depth + 1); } };
    walk(tree, 0);
    return out;
  }
  function thumbDataURL(file, max) {
    try { let im = nativeImage.createFromPath(file); if (im.isEmpty()) return ''; const z = im.getSize(); if (Math.max(z.width, z.height) > max) im = im.resize(z.width >= z.height ? { width: max, quality: 'good' } : { height: max, quality: 'good' }); return im.toDataURL(); } catch (e) { return ''; }
  }
  async function probeForLib(file) {
    if (!ssHost || typeof ssHost.probeFile !== 'function') return { error: '智能搜图不可用（未接入），可以照常存入' };
    try {
      const r = await ssHost.probeFile(file, { k: 6 });
      const similar = (r.similar || []).filter(x => x.score >= 0.80).slice(0, 3).map(x => Object.assign({}, x, {
        level: x.score >= 0.95 ? 'dup' : x.score >= 0.88 ? 'high' : 'near',
        thumb: x.thumbFile ? thumbDataURL(x.thumbFile, 160) : '',
      }));
      for (const x of similar) delete x.thumbFile;
      return { tags: (r.tags || []).slice(0, 8), similar, indexed: r.indexed || 0, ms: r.ms };
    } catch (e) {
      const m = (e && e.message) || String(e);
      return { error: e && e.code === 'ENOMODEL' ? '智能搜图模型未安装，暂不能查重 / AI 建议' : e && e.code === 'EOFF' ? '智能搜图已关闭，暂不能查重 / AI 建议' : '查重 / AI 建议失败：' + m };
    }
  }
  function openLibSave(filePath, img, o) {
    o = o || {};
    let lib; try { lib = ensureLibrary(); } catch (e) { throw e; }
    const cfg = readCfg();
    const sz = img && !img.isEmpty() ? img.getSize() : { width: 0, height: 0 };
    const folders = flatFolders(lib);
    const fromBoard = o.from === 'board';
    let bInfo = null; try { bInfo = boardHost && boardHost.getInfo ? boardHost.getInfo() : null; } catch (e) { /* */ }
    const st = {
      file: filePath, w: sz.width, h: sz.height, preview: thumbDataURL(filePath, 900), libId: lib.id,
      folders, lastFolder: folders.some(f => f.id === cfg.libLastFolder) ? cfg.libLastFolder : '',
      defaultTags: ['截图'], recentTags: (cfg.libRecentTags || []).filter(t => t !== '截图'),
      askNext: cfg.libConfirm !== false, source: null, probe: null, from: o.from || '',
      toBoard: !fromBoard && cfg.libToBoard === true, boardAvail: !fromBoard && !!bInfo, boardName: bInfo ? bInfo.name : '', boardOpen: !!(bInfo && bInfo.open),
    };
    if (fromBoard) { st.defaultTags = ['参考']; st.recentTags = (cfg.libRecentTags || []).filter(t => t !== '参考'); }
    const w = smallWin('libsave.html', { width: 860, height: 600, minWidth: 640, minHeight: 440, title: 'Pepo · 存入素材库', alwaysOnTop: true });
    const wid = w.webContents.id; libSaves.set(wid, st);
    w.on('closed', () => libSaves.delete(wid));
    const push = u => { try { if (!w.isDestroyed()) w.webContents.send('snip:libSaveUpdate', u); } catch (e) { /* */ } };
    if (fromBoard) { st.source = { app: 'Pepo 项目画板', proc: '', title: o.boardName || '', url: '' }; setTimeout(() => push({ source: st.source }), 50); }
    const src0 = fromBoard ? null : o.source || (() => { const x = winAtRect(o.rect); return x ? { hwnd: x.h, title: x.t } : null; })();
    if (fromBoard) { /* 已设置 */ } else if (src0 && src0.hwnd) detectSource(src0.hwnd, src0.title).then(s => { st.source = s; push({ source: s }); log && log('snip libsave source', JSON.stringify({ app: s.app, proc: s.proc, url: !!s.url })); });
    else { st.source = { app: '', proc: '', title: '', url: '' }; setTimeout(() => push({ source: st.source }), 50); }
    const t0 = Date.now();
    probeForLib(filePath).then(pr => { st.probe = pr; push({ probe: pr }); log && log('snip libsave probe', JSON.stringify({ ms: Date.now() - t0, sim: (pr.similar || []).map(x => x.score), tags: (pr.tags || []).map(t => t.name), err: pr.error || '' })); });
    return { pending: true, libSave: wid, path: filePath };
  }
  ipcMain.handle('snip:libSaveGet', okE(e => { const s = libSaves.get(e.sender.id); return s ? Object.assign({}, s, { file: undefined }) : null; }));
  ipcMain.handle('snip:libSaveOpen', ok(p => { if (typeof p === 'string' && p && fs.existsSync(p)) { shell.showItemInFolder(p); return true; } return false; }));
  ipcMain.handle('snip:libSaveNewFolder', okE((e, name, parent) => {
    const s = libSaves.get(e.sender.id); if (!s) throw new Error('面板已失效');
    const lib = ensureLibrary(); if (lib.id !== s.libId) throw new Error('素材库已切换，请关闭面板后重试');
    const f = lib.createFolder(String(name || '').trim().slice(0, 80), parent || null);
    const id = f && (f.id || f);
    s.folders = flatFolders(lib);
    return { id, folders: s.folders };
  }));
  ipcMain.handle('snip:libSaveCommit', okE(async (e, o) => {
    const s = libSaves.get(e.sender.id); if (!s) throw new Error('面板已失效，请重新截图');
    o = o || {};
    const lib = ensureLibrary(); if (lib.id !== s.libId) throw new Error('素材库已切换，请关闭面板后重试');
    const tags = [...new Set([].concat(o.tags || []).map(t => String(t).trim()).filter(Boolean))].slice(0, 40);
    const src = s.source || {};
    const noteLines = [];
    if (o.note && String(o.note).trim()) noteLines.push(String(o.note).trim());
    noteLines.push((s.from === 'board' ? '来自' : 'Pepo 截图') + (src.app ? ' · ' + src.app : '') + (src.title ? ' · ' + src.title : ''));
    let url = String(o.url || '').trim(); if (url && !/^[a-z]+:\/\//i.test(url)) url = 'https://' + url;
    const folder = o.folderId && flatFolders(lib).some(f => f.id === o.folderId) ? o.folderId : null;
    const r = await importToLibrary(s.file, { tags: tags.length ? tags : ['截图'], note: noteLines.join('\n'), url, folder, aiTags: [].concat(o.aiTags || []) });
    const rec = [...new Set(tags.filter(t => t !== '截图').concat(readCfg().libRecentTags || []))].slice(0, 16);
    const next = Object.assign(readCfg(), { libLastFolder: folder || '', libRecentTags: rec, libConfirm: o.askNext !== false });
    if (s.from !== 'board' && typeof o.toBoard === 'boolean') next.libToBoard = o.toBoard;   // 20261204-p2
    Object.keys(next).forEach(k => { if (k.startsWith('_')) delete next[k]; });
    writeCfg(next);
    const rep = r && r.report; const dup = rep && rep.duplicates && rep.duplicates[0];
    let board = null; if (s.from !== 'board' && o.toBoard === true) board = p2DropToBoard(p2LibPathOf(rep, s.file), null, { app: src.app, title: src.title, url, note: o.note, tags });   // 20261204-p5 出处随图上板
    log && log('snip libsave commit', JSON.stringify({ added: rep && rep.added ? rep.added.length : 0, dup: !!dup, folder: !!folder, tags: tags.length, url: !!url, from: s.from, toBoard: !!board }));
    if (dup && !(rep.added && rep.added.length)) return { duplicate: true, existingName: dup.name || '', addedToFolder: !!dup.addedToFolder, board: board && board.board };
    return { added: rep && rep.added ? rep.added.length : 0, board: board && board.board };
  }));

  // ---------- 设置 / 历史窗口 ----------
  function smallWin(file, opts) {
    const w = new BrowserWindow(Object.assign({
      width: 560, height: 640, minWidth: 420, minHeight: 360,
      frame: false, resizable: true, show: false, backgroundColor: '#1c1c1e', title: 'Pepo',
      icon: path.join(__dirname, '..', 'app.ico'), alwaysOnTop: false, skipTaskbar: false,
      webPreferences: webPrefs(),
    }, opts || {}));
    w.once('ready-to-show', () => { try { w.show(); w.focus(); } catch (e) { /* */ } });
    w.loadFile(uiDir(file)).catch(err => log && log('snip win load', err && err.message));
    return w;
  }
  function openSettings() {
    if (settingsWin && !settingsWin.isDestroyed()) { settingsWin.show(); settingsWin.focus(); return true; }
    settingsWin = smallWin('settings.html', { width: 560, height: 700, title: 'Pepo · 截图设置' });
    settingsWin.on('closed', () => { settingsWin = null; });
    return true;
  }
  // ---------- K.73 文字识别(Windows.Media.Ocr,常驻 PowerShell 助手,不下载模型) ----------
  let ocrEng = null; const ocrStates = new Map();
  function ocrEngine() { if (!ocrEng) ocrEng = require('./ocr_win').create({ log, tmpDir: path.join(os.tmpdir(), 'pepo_ocr') }); return ocrEng; }
  function openOcr(img, o) {
    o = o || {};
    if (!img || img.isEmpty()) throw Object.assign(new Error('图片无效'), { code: 'EARG' });
    const sz = img.getSize(); const mx = Math.max(sz.width, sz.height);
    const pv = mx > 1600 ? img.resize(sz.width >= sz.height ? { width: 1600, quality: 'good' } : { height: 1600, quality: 'good' }) : img;
    const stt = { src: pv.toDataURL(), w: sz.width, h: sz.height, from: o.from || '', autoTr: !!o.autoTr, t0: Date.now(), result: null, error: null };
    const w = smallWin('ocr.html', { width: 900, height: 580, minWidth: 560, minHeight: 360, title: 'Pepo · 文字识别', alwaysOnTop: true });
    const wid = w.webContents.id; ocrStates.set(wid, stt);
    w.on('closed', () => ocrStates.delete(wid));
    const push = () => { try { if (!w.isDestroyed()) w.webContents.send('snip:ocrResult', { result: stt.result, error: stt.error }); } catch (e) { /* */ } };
    ocrEngine().recognize(img).then(r => { stt.result = r; log && log('snip ocr', JSON.stringify({ lang: r.lang, lines: r.lines.length, chars: r.text.length, ms: r.ms, ocrMs: r.ocrMs, scale: r.scale, from: stt.from })); push(); },
      e => { stt.error = { message: (e && e.message) || String(e), code: e && e.code }; log && log('snip ocr fail', stt.error.message); push(); });
    return { ocr: true, win: wid };
  }
  function warmOcr() { try { const e = ocrEngine(); if (e.available()) e.start().catch(() => {}); } catch (e) { /* */ } }

  function openHistory() {
    if (historyWin && !historyWin.isDestroyed()) { historyWin.show(); historyWin.focus(); try { historyWin.webContents.send('snip:historyRefresh'); } catch (e) { /* */ } return true; }
    historyWin = smallWin('history.html', { width: 820, height: 600, title: 'Pepo · 截图历史' });
    historyWin.on('closed', () => { historyWin = null; });
    return true;
  }

  // ---------- 热键 ----------
  // 1.5.2k: 热键注册失败(被其他软件/正在退出的旧 Pepo 占用,登录自启时其他软件也在抢注)以前只写日志、永不重试,
  // 用户按 F1 毫无反应。现在:失败的键按 2s/5s/15s/30s/60s 后每 2 分钟(共 30 分钟)自动重试;15 秒仍失败就托盘气泡提示一次。
  const HK_ACTIONS = {
    hotkeyCapture: () => startRegionCapture(),
    hotkeyPinClip: () => pinFromClipboard(),
    hotkeyHidePins: () => toggleAllPins(),
    hotkeyClickThroughOff: () => clickThroughOffAll(),
    hotkeyHistory: () => openHistory(),
  };
  const HK_NAMES = { hotkeyCapture: '截图', hotkeyPinClip: '贴图', hotkeyHidePins: '隐藏/显示全部贴图', hotkeyClickThroughOff: '恢复穿透贴图', hotkeyHistory: '截图历史' };
  const RETRY_MS = [2000, 5000, 15000, 30000, 60000];
  let hkFailed = [];          // [{key, acc}]
  let hkRetryTimer = null, hkRetryN = 0, hkGen = 0;
  const hkNotified = new Set();
  function bindKey(key, acc) {
    const fn = HK_ACTIONS[key];
    try {
      const okReg = globalShortcut.register(acc, () => {
        Promise.resolve().then(fn).catch(err => {
          log && log('snip hotkey ' + key, err && err.message);
          if (!(err && err.toasted)) toastMain((err && err.message) || String(err));
        });
      });
      if (okReg) { registered.push(acc); return true; }
    } catch (e) { log && log('snip hotkey error', acc, e && e.message); }
    return false;
  }
  function scheduleRetry(gen) {
    if (hkRetryTimer) { clearTimeout(hkRetryTimer); hkRetryTimer = null; }
    if (!hkFailed.length) return;
    const delay = hkRetryN < RETRY_MS.length ? RETRY_MS[hkRetryN] : 120000;
    if (hkRetryN >= RETRY_MS.length + 14) { log && log('snip hotkey give up', hkFailed.map(f => f.acc).join(',')); return; }
    hkRetryTimer = setTimeout(() => {
      hkRetryTimer = null;
      if (gen !== hkGen) return;
      hkRetryN += 1;
      const still = [];
      for (const f of hkFailed) {
        if (bindKey(f.key, f.acc)) { log && log('snip hotkey ok (retry ' + hkRetryN + ')', f.acc); if (hkNotified.has(f.acc)) notifySys('Pepo 快捷键已恢复', f.acc + ' ' + (HK_NAMES[f.key] || '') + ' 现在可以用了'); hkNotified.delete(f.acc); }
        else still.push(f);
      }
      hkFailed = still;
      if (still.length && hkRetryN === 3) notifyHotkeyFail(still);
      scheduleRetry(gen);
    }, delay);
  }
  function notifyHotkeyFail(list) {
    const fresh = list.filter(f => !hkNotified.has(f.acc));
    if (!fresh.length) return;
    fresh.forEach(f => hkNotified.add(f.acc));
    const keys = fresh.map(f => f.acc + '（' + (HK_NAMES[f.key] || f.key) + '）').join('、');
    log && log('snip hotkey notify', keys);
    notifySys('Pepo 截图快捷键不可用', keys + ' 被其他软件占用。Pepo 会继续自动重试；也可点这里打开「截图设置」换一个按键。', () => openSettings());
  }
  function registerShortcuts() {
    if (!globalShortcut) return [];
    unregisterShortcuts();
    const cfg = readCfg();
    const failed = [];
    for (const key of HOTKEY_KEYS) {
      const acc = String(cfg[key] || '').trim();
      if (!acc || !HK_ACTIONS[key]) continue;
      if (!bindKey(key, acc)) { failed.push({ key, acc }); log && log('snip hotkey fail', acc); }
    }
    log && log('snip hotkeys registered', registered.join(',') || '(none)', failed.length ? 'failed ' + failed.map(f => f.acc).join(',') : '');
    hkFailed = failed.map(f => ({ key: f.key, acc: f.acc }));
    hkRetryN = 0; hkGen += 1;
    scheduleRetry(hkGen);
    return failed;
  }
  function unregisterShortcuts() {
    if (hkRetryTimer) { clearTimeout(hkRetryTimer); hkRetryTimer = null; }
    hkGen += 1; hkFailed = [];
    if (!globalShortcut) return;
    for (const acc of registered) { try { globalShortcut.unregister(acc); } catch (e) { /* */ } }
    registered = [];
  }

  // ---------- IPC ----------
  ipcMain.handle('snip:start', ok(o => startRegionCapture(o || {})));
  ipcMain.handle('snip:cancelSelect', ok(() => cancelSelect()));
  ipcMain.handle('snip:finishSelect', ok(payload => finishSelect(payload || {})));
  ipcMain.handle('snip:pinClipboard', ok(() => pinFromClipboard()));
  ipcMain.handle('snip:toLibrary', ok((id, dataURL, o) => toLibrary(id, dataURL, o)));
  ipcMain.handle('snip:toBoard', ok((id, dataURL) => toBoard(id, dataURL)));
  ipcMain.handle('snip:sendTo', ok((id, dataURL, appId) => sendPinTo(id, dataURL, appId)));
  ipcMain.handle('snip:sendToList', ok(force => (sendTo ? sendTo.list(!!force) : [])));
  ipcMain.handle('snip:saveAs', ok((id, dataURL) => savePinAs(id, dataURL)));
  ipcMain.handle('snip:copy', ok((_id, dataURL) => copyPin(dataURL)));
  ipcMain.handle('snip:ocr', ok((_id, dataURL, o6) => { warmOcr(); return openOcr(nativeImage.createFromDataURL(String(dataURL || '')), { from: o6 && o6.from === 'board' ? 'board' : 'pin', autoTr: !!(o6 && o6.translate) }); }));   // 20261205-p6 画板图片识别 / 翻译   // K.73
  ipcMain.handle('snip:translate', ok(async (text, to) => {   // 20261204-p2：免账号翻译（点「翻译」才联网）
    const r = await require('./translate').translate(text, { to: to || 'auto' });
    log && log('snip translate', JSON.stringify({ provider: r.provider, from: r.from, to: r.to, chars: r.chars, ms: r.ms }));
    return r;
  }));
  ipcMain.handle('snip:ocrGet', okE(e => { const s = ocrStates.get(e.sender.id); return s ? { src: s.src, w: s.w, h: s.h, result: s.result, error: s.error, autoTr: !!s.autoTr } : null; }));
  /* K.69 贴图拖出:写成临时 PNG(%TEMP%\Pepo截图,24 小时后清理)再发起系统拖拽;落点是管理员权限程序时自动复制 + 提示 */
  let k69drag = 0;
  ipcMain.on('snip:dragOut', (e, o) => {
    try {
      if (Date.now() - k69drag < 400) return;
      const img = nativeImage.createFromDataURL(String((o && o.dataURL) || '')); if (img.isEmpty()) return;
      const png = img.toPNG(), d = path.join(os.tmpdir(), 'Pepo截图'); fs.mkdirSync(d, { recursive: true });
      try { for (const n of fs.readdirSync(d)) { const p = path.join(d, n); try { if (Date.now() - fs.statSync(p).mtimeMs > 864e5) fs.unlinkSync(p); } catch (x) { /* */ } } } catch (x) { /* */ }
      const t = new Date(), ts = [t.getFullYear(), t.getMonth() + 1, t.getDate()].map(n => String(n).padStart(2, '0')).join('') + '_' + [t.getHours(), t.getMinutes(), t.getSeconds()].map(n => String(n).padStart(2, '0')).join('');
      const f = path.join(d, 'Pepo截图_' + ts + '_' + crypto.createHash('md5').update(png).digest('hex').slice(0, 6) + '.png');
      if (!fs.existsSync(f)) { fs.writeFileSync(f + '.tmp', png); fs.renameSync(f + '.tmp', f); }
      const z = img.getSize(); const icon = (z.width > 128 || z.height > 128) ? img.resize(z.width >= z.height ? { width: 128 } : { height: 128 }) : img;
      k69drag = Date.now();
      try { e.sender.startDrag({ file: f, icon }); } finally { k69drag = Date.now(); }
      log('pin dragOut', z.width + 'x' + z.height);
      try {
        let pt = screen.getCursorScreenPoint(); try { if (screen.dipToScreenPoint) pt = screen.dipToScreenPoint(pt); } catch (x) { /* */ }
        require('./drop_probe').afterDrag({ pt, paths: [f], thumb: null, pngBuf: png, clip: require('./clip_files').create({ clipboard, nativeImage, log }), ownPid: process.pid, log,
          notify: r => { try { if (!e.sender.isDestroyed()) e.sender.send('pepo:dropBlocked', r); } catch (x) { /* */ } } }).catch(() => {});
      } catch (x) { /* */ }
    } catch (err) { log('pin dragOut failed', err && err.message); }
  });
  ipcMain.handle('snip:close', ok(id => closePin(id)));
  ipcMain.handle('snip:setOpacity', ok((id, v) => setPinOpacity(id, v)));
  ipcMain.handle('snip:setClickThrough', ok((id, on) => setPinClickThrough(id, on)));
  ipcMain.handle('snip:moveBy', ok((id, dx, dy) => movePinBy(id, dx, dy)));
  ipcMain.handle('snip:resizeBy', ok((id, f) => resizePinBy(id, f)));
  ipcMain.handle('snip:detectPick', ok((displayId, x, y, hwnd) => (detect ? detect.pick(displayId, Number(x) || 0, Number(y) || 0, hwnd) : { chain: [] })));
  ipcMain.handle('snip:copyText', ok(async t => { if (clip) await clip.writeText(t); else clipboard.writeText(String(t == null ? '' : t)); return true; }));
  ipcMain.handle('snip:selectAction', ok(p => selectAction(p)));
  ipcMain.on('snip:pinMoveTo', (e, x, y) => {
    const id = pinIdOf(e.sender); const w = id && pinWins.get(id);
    if (w && !w.isDestroyed()) { try { w.setPosition(Math.round(x), Math.round(y)); } catch (err) { /* */ } }
  });
  ipcMain.handle('snip:pinLayout', okE((e, o) => pinLayout(e.sender, o)));
  // K.64：缩放动画每帧一次（renderer 已按光标算好位置），直接 setContentBounds
  ipcMain.on('snip:pinFrame', (e, x, y, w, h) => {
    const id = pinIdOf(e.sender); const win = id && pinWins.get(id);
    if (!win || win.isDestroyed()) return;
    const W = Math.max(8, Math.round(Number(w) || 8)), H = Math.max(8, Math.round(Number(h) || 8));
    try { win.setContentBounds({ x: Math.round(Number(x) || 0), y: Math.round(Number(y) || 0), width: W, height: H }); } catch (err) { /* */ }
  });
  ipcMain.on('snip:pinReady', (e) => { const fn = pinReadyWaiters.get(e.sender.id); if (fn) fn(); });
  ipcMain.handle('snip:pinMenu', okE((e, st) => pinMenu(e.sender, st)));
  ipcMain.handle('snip:hideAllPins', ok(() => toggleAllPins()));
  ipcMain.handle('snip:clickThroughOffAll', ok(() => clickThroughOffAll()));
  // 1.5.2k: 开机自启开关(由 main.js 的托盘模块提供 app.pepoAutoStart;不可用时为 null,界面置灰)
  const autoStartGet = () => { try { const a = app.pepoAutoStart; if (!a) return null; const s = a.get(); return s && s.supported ? !!s.on : null; } catch (e) { return null; } };
  ipcMain.handle('snip:getSettings', ok(() => Object.assign(readCfg(), { _detectAvailable: !!(detect && detect.available()), _registered: registered.slice(), _autoStart: autoStartGet() })));
  ipcMain.handle('snip:setSettings', ok(c => {
    c = Object.assign({}, c || {});
    if (Object.prototype.hasOwnProperty.call(c, 'autoStart')) {
      const want = !!c.autoStart; delete c.autoStart;
      try { if (app.pepoAutoStart) app.pepoAutoStart.set(want); } catch (e) { log && log('autostart set', e && e.message); }
      if (!Object.keys(c).length) return Object.assign(readCfg(), { _autoStart: autoStartGet(), _registered: registered.slice(), _failed: [] });
    }
    const next = Object.assign(readCfg(), c);
    Object.keys(next).forEach(k => { if (k.startsWith('_')) delete next[k]; });
    writeCfg(next);
    const failed = registerShortcuts();
    return Object.assign({}, next, { _failed: failed, _autoStart: autoStartGet() });
  }));
  ipcMain.handle('snip:resetSettings', ok(() => { writeCfg(Object.assign({}, DEFAULTS)); const failed = registerShortcuts(); return Object.assign(readCfg(), { _failed: failed }); }));
  ipcMain.handle('snip:pickFolder', okE(async (e, cur) => {
    const r = await dialog.showOpenDialog(BrowserWindow.fromWebContents(e.sender) || undefined, { title: '选择自动保存文件夹', defaultPath: cur || undefined, properties: ['openDirectory', 'createDirectory'] });
    return r.canceled ? null : (r.filePaths[0] || null);
  }));
  ipcMain.handle('snip:openFolder', ok(p => {
    const dir = p === 'history' ? SNIP_DIR() : (p || readCfg().autoSaveDir);
    try { fs.mkdirSync(dir, { recursive: true }); } catch (e) { /* */ }
    return shell.openPath(dir);
  }));
  ipcMain.handle('snip:openSettings', ok(() => openSettings()));
  ipcMain.handle('snip:openHistory', ok(() => openHistory()));
  ipcMain.handle('snip:historyList', ok(n => listHistory(Math.min(500, Number(n) || readCfg().historyMax || 60))));
  ipcMain.handle('snip:pinFile', ok(p => {
    if (typeof p !== 'string' || !fs.existsSync(p)) throw Object.assign(new Error('文件不存在'), { code: 'ENOENT' });
    return openPin(nativeImage.createFromPath(p), { path: p });
  }));
  ipcMain.handle('snip:copyFile', ok(p => {
    if (typeof p !== 'string' || !fs.existsSync(p)) throw Object.assign(new Error('文件不存在'), { code: 'ENOENT' });
    return clipWriteImage(nativeImage.createFromPath(p)).then(() => true);
  }));
  ipcMain.on('snip:winCtl', (e, a) => {
    const w = BrowserWindow.fromWebContents(e.sender);
    if (!w || w.isDestroyed()) return;
    if (a === 'close') w.close(); else if (a === 'min') w.minimize();
  });
  ipcMain.handle('snip:reveal', ok(p => {
    if (typeof p === 'string' && p && fs.existsSync(p)) { shell.showItemInFolder(p); return true; }
    return false;
  }));

  // 多屏：鼠标进入哪块屏的选区层，就把键盘焦点给它（滚轮 / Tab / 方向键才对得上）
  ipcMain.on('snip:selectFocus', (e) => {
    try {
      const w = BrowserWindow.fromWebContents(e.sender);
      if (w && !w.isDestroyed() && selectWins.includes(w) && !w.isFocused()) w.focus();
    } catch (err) { /* */ }
  });

  // 1.5.2s: 选区层画完第一帧（截图已上屏）→ 再显示窗口，避免黑屏一闪
  ipcMain.on('snip:selectLoaded', (e, diag) => {
    const rf = redoFns.get(e.sender.id);   // 20261029-blackshot2
    if (rf) { redoFns.delete(e.sender.id); let redo = false; try { redo = rf(diag); } catch (err) { /* */ } if (redo) { loadedFiles.delete(e.sender.id); return; } }
    const f = loadedFiles.get(e.sender.id);
    if (f) { loadedFiles.delete(e.sender.id); dropCapFile(f); }
  });
  ipcMain.on('snip:selectReady', (e) => {
    const fn = readyWaiters.get(e.sender.id);
    if (fn) { try { fn(); } catch (err) { /* */ } }
  });

  // 选区窗口之间：任一屏开始拖选时通知其他屏
  ipcMain.on('snip:selectAbortOthers', (e) => {
    for (const w of selectWins) {
      if (w && !w.isDestroyed() && w.webContents !== e.sender) {
        try { w.webContents.send('snip:selectAbort'); } catch (err) { /* */ }
      }
    }
  });

  app.whenReady().then(() => {
    try { registerShortcuts(); } catch (e) { log && log('snip shortcuts', e && e.message); }
  }).catch(() => {});

  return {
    start: startRegionCapture,
    pinClipboard: pinFromClipboard,
    openSettings,
    openHistory,
    toggleAllPins,
    getCfg: () => readCfg(),
    hotkeyStatus: () => ({ registered: registered.slice(), failed: hkFailed.map(f => f.acc) }),
    // 1.5.2s: 主窗口显示后空闲时调用：预热识别助手 + 预建隐藏选区窗口
    prewarm: () => {
      const t0 = Date.now();
      try { if (detect && detect.available() && (readCfg().detectMode !== 'off' || process.env.PEPO_SNIP_GDI !== '0')) detect.warm().then(okW => { log && log('snip prewarm helper', okW, (Date.now() - t0) + 'ms'); if (okW) primeHelper('startup'); }); } catch (e) { /* */ }
      scheduleSpares(0);
      prewarmed = true; schedulePinSpare(2500);
    },
    dwm: (hwnd, attrs) => (detect && detect.available() ? detect.dwm(hwnd, attrs) : Promise.resolve(null)),
    ocrImage: (img, o) => openOcr(img, o),   // K.73
    openLibSaveFile: (p, o) => { o = o || {}; const img = nativeImage.createFromPath(p); if (img.isEmpty()) throw Object.assign(new Error('图片无法读取（画板里的这张可能不是常见图片格式）'), { code: 'EARG' }); return openLibSave(p, img, { from: 'board', boardName: o.boardName || '' }); },   // 20261204-p2
    busy: () => !!(capturing || selectWins.length || pinWins.size),   /* K.68 自动更新:截图中 / 有贴图时不重启 */
    releaseSpares: () => { if (spareTimer) { clearTimeout(spareTimer); spareTimer = null; } dropSpares(); dropPinSpare(); },
    spareStatus: () => Array.from(spares.entries()).map(([id, sp]) => ({ id, ready: sp.ready, loadMs: sp.loadMs })).concat(pinSpare ? [{ id: 'pin', ready: pinSpare.ready }] : []),
    stop: () => {
      if (spareTimer) { clearTimeout(spareTimer); spareTimer = null; }
      dropSpares();
      dropPinSpare();
      try { detect && detect.stop(); } catch (e) { /* */ }
      unregisterShortcuts();
      destroySelects();
      pinWins.forEach(w => { try { if (w && !w.isDestroyed()) w.destroy(); } catch (e) { /* */ } });
      pinWins.clear();
      try { ocrEng && ocrEng.stop(); } catch (e) { /* */ }
      for (const w of [settingsWin, historyWin]) { try { if (w && !w.isDestroyed()) w.destroy(); } catch (e) { /* */ } }
      capturing = false;
    },
  };
}

module.exports = { init, DEFAULTS };
