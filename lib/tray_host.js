'use strict';
/**
 * 1.5.2k 托盘常驻 + 开机自启（登录后隐藏在托盘，F1 截图 / F3 贴图 立即可用）
 * - 开机自启：Electron app.setLoginItemSettings → HKCU\...\Run「app.pepo.viewer」= "Pepo.exe" --hidden
 *   默认开启；用户在托盘 / 截图设置里关掉后记到 %APPDATA%\ImageViewer\autostart.json，不再自动加回。
 *   只在安装版（app.isPackaged）且非测试实例（PEPO_NO_WINDOW≠1）时同步；PEPO_AUTOSTART=0 不做自动同步。
 * - 托盘：截图(F1) / 贴图(F3) / 打开 Pepo / 截图设置… / 设为默认看图程序… / 开机自启 / 退出；左键单击或双击 = 打开 Pepo。
 * - 1.5.2t「设为默认看图程序…」：ctx.defaultApp（lib/file_assoc.js）重写注册并打开系统「默认应用 › Pepo」页面。
 */
const path = require('path');
const fs = require('fs');

const AS_NAME = 'app.pepo.viewer';   // = AppUserModelId（Electron 的 openAtLogin 判定按这个名字读 Run 键）
const AS_ARGS = ['--hidden'];

function createAutoStart(app, log) {
  const cfgFile = () => path.join(app.getPath('userData'), 'autostart.json');
  const readCfg = () => { try { return JSON.parse(fs.readFileSync(cfgFile(), 'utf8')) || {}; } catch (e) { return {}; } };
  const writeCfg = c => { try { fs.mkdirSync(path.dirname(cfgFile()), { recursive: true }); fs.writeFileSync(cfgFile(), JSON.stringify(c, null, 2), 'utf8'); } catch (e) { log && log('autostart cfg', e && e.message); } };
  const supported = () => process.platform === 'win32';
  const opts = () => ({ path: process.execPath, args: AS_ARGS.slice(), name: AS_NAME });
  const norm = p => { try { return path.resolve(String(p || '')).toLowerCase(); } catch (e) { return ''; } };

  function state() {
    if (!supported()) return { supported: false, registered: false, on: false };
    try {
      const s = app.getLoginItemSettings(opts()) || {};
      const item = (s.launchItems || []).find(i => i && i.name === AS_NAME) || null;
      const registered = !!(s.openAtLogin || item);
      const pathOk = s.openAtLogin || !item || !item.path || norm(item.path) === norm(process.execPath);
      // 任务管理器「启动」页可禁用（StartupApproved），那时不算开启
      const enabled = registered && (item ? item.enabled !== false : s.executableWillLaunchAtLogin !== false);
      return { supported: true, registered, pathOk: !!pathOk, on: !!enabled, raw: s };
    } catch (e) { return { supported: true, registered: false, on: false, error: e && e.message }; }
  }
  function apply(on) {
    if (!supported()) return false;
    app.setLoginItemSettings(Object.assign(opts(), { openAtLogin: !!on, enabled: true }));
    return true;
  }
  // 用户手动切换（托盘 / 截图设置）
  function set(on) {
    if (!supported()) return false;
    try { apply(on); } catch (e) { log && log('autostart set failed', e && e.message); }
    const c = readCfg(); c.enabled = !!on; c.changedAt = new Date().toISOString(); writeCfg(c);
    const st = state();
    log && log('autostart set', !!on, '-> registered=' + st.registered + ' on=' + st.on);
    return st.on;
  }
  // 启动时同步：默认开启；只在缺失 / 路径变了时写，不覆盖用户在任务管理器里的禁用
  function sync() {
    if (!supported()) return null;
    const c = readCfg();
    const st = state();
    try {
      if (c.enabled === false) {
        if (st.registered) { apply(false); log && log('autostart sync: removed (user off)'); }
      } else if (!st.registered || !st.pathOk) {
        apply(true);
        if (c.enabled !== true) { c.enabled = true; c.changedAt = new Date().toISOString(); writeCfg(c); }
        log && log('autostart sync: registered', process.execPath, AS_ARGS.join(' '));
      }
    } catch (e) { log && log('autostart sync failed', e && e.message); }
    return state();
  }
  return { state, set, sync, readCfg, writeCfg, NAME: AS_NAME, ARGS: AS_ARGS };
}

function init(ctx) {
  const { app, Tray, Menu, getSnip, showMain, quit, log, iconPath } = ctx;
  const defApp = ctx.defaultApp || null;
  const as = ctx.autoStart || createAutoStart(app, log);
  let tray = null;
  let balloonClick = null;
  // 托盘气泡(Win10/11 显示为系统通知);onClick 为点击气泡时的动作
  function notify(title, content, onClick) {
    try {
      if (!tray || tray.isDestroyed()) return false;
      balloonClick = onClick || null;
      tray.displayBalloon({ iconType: 'info', title: String(title || 'Pepo'), content: String(content || ' ') });
      return true;
    } catch (e) { log && log('tray balloon', e && e.message); return false; }
  }

  const snipCfg = () => { try { const s = getSnip && getSnip(); return (s && s.getCfg) ? (s.getCfg() || {}) : {}; } catch (e) { return {}; } };
  const keyOf = (c, k, d) => { const v = c[k] == null ? d : String(c[k] || '').trim(); return v; };
  const lab = (t, k) => t + (k ? '（' + k + '）' : '');
  const later = fn => setTimeout(() => { try { Promise.resolve(fn()).catch(err => log && log('tray action', err && err.message)); } catch (err) { log && log('tray action', err && err.message); } }, 180);

  function tooltip() {
    const c = snipCfg();
    const a = keyOf(c, 'hotkeyCapture', 'F1'), b = keyOf(c, 'hotkeyPinClip', 'F3');
    return 'Pepo' + ((a || b) ? ' · ' + [a && a + ' 截图', b && b + ' 贴图'].filter(Boolean).join(' / ') : '');
  }
  function buildMenu() {
    const c = snipCfg();
    const snip = getSnip && getSnip();
    const st = as.state();
    return Menu.buildFromTemplate([
      { label: lab('截图', keyOf(c, 'hotkeyCapture', 'F1')), enabled: !!snip, click: () => later(() => snip.start()) },
      { label: lab('贴图', keyOf(c, 'hotkeyPinClip', 'F3')), enabled: !!snip, click: () => later(() => snip.pinClipboard()) },
      { type: 'separator' },
      { label: '打开 Pepo', click: () => showMain() },
      { label: '截图设置…', enabled: !!(snip && snip.openSettings), click: () => snip.openSettings() },
      { label: '设为默认看图程序…', enabled: !!defApp && process.platform === 'win32', click: () => later(setDefaultViewer) },
      { label: '开机自启', type: 'checkbox', checked: !!st.on, enabled: st.supported && app.isPackaged, click: () => { as.set(!st.on); refresh(); } },
      { type: 'separator' },
      { label: '退出 Pepo', click: () => quit() },
    ]);
  }
  // 1.5.2t: 重写文件关联注册 → 打开 ms-settings 默认应用页（Windows 不允许程序静默设默认，需用户点一下）
  function setDefaultViewer() {
    if (!defApp) return Promise.resolve(false);
    return defApp.apply(null).then(r => {
      notify('Pepo 已注册为看图程序', r && r.win11
        ? '在打开的「默认应用 › Pepo」页面：逐个点 .jpg / .png / .webp / .psd 等类型 → 选 Pepo → 设为默认值（页面顶部若有「设为默认值」按钮，点一次即可）。'
        : '在打开的「默认应用」里点「照片查看器」选择 Pepo（或「按文件类型指定默认应用」）。', () => { defApp.openSettings().catch(() => {}); });
      return true;
    }).catch(e => { notify('设为默认看图程序失败', (e && e.message) || String(e)); return false; });
  }
  function refresh() { try { if (tray && !tray.isDestroyed()) tray.setToolTip(tooltip()); } catch (e) { /* */ } }

  try {
    tray = new Tray(iconPath);
    tray.setToolTip(tooltip());
    tray.on('click', () => showMain());
    tray.on('double-click', () => showMain());
    tray.on('balloon-click', () => { const f = balloonClick; balloonClick = null; if (f) { try { f(); } catch (e) { /* */ } } else showMain(); });
    tray.on('right-click', () => { try { refresh(); tray.popUpContextMenu(buildMenu()); } catch (e) { log && log('tray menu', e && e.message); } });
    log && log('tray ready');
  } catch (e) { log && log('tray failed', e && e.stack || e); tray = null; }

  // 首次「关闭主窗口 → 留在托盘」时提示一次
  function notifyHidden() {
    try {
      if (!tray || tray.isDestroyed()) return;
      const c = as.readCfg(); if (c.trayTipShown) return;
      c.trayTipShown = true; as.writeCfg(c);
      const k = snipCfg();
      notify('Pepo 仍在托盘运行', (keyOf(k, 'hotkeyCapture', 'F1') || 'F1') + ' 截图、' + (keyOf(k, 'hotkeyPinClip', 'F3') || 'F3') + ' 贴图随时可用。右键托盘图标可「退出 Pepo」。', () => showMain());
    } catch (e) { /* */ }
  }
  return {
    get active() { return !!(tray && !tray.isDestroyed()); },
    autoStart: as,
    notifyHidden,
    notify,
    refresh,
    setDefaultViewer,
    destroy: () => { try { if (tray && !tray.isDestroyed()) tray.destroy(); } catch (e) { /* */ } tray = null; },
  };
}

module.exports = { init, createAutoStart, AS_NAME, AS_ARGS };
