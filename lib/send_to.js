'use strict';
/**
 * Pepo「一键送入制作软件」
 * 把参考图 / 贴图 / HDRI 送到 Photoshop、Cinema 4D、KeyShot。
 * 策略（按优先级）：
 *  1) 探测常见安装路径 → spawn(exe, files)
 *  2) 系统关联：shell.openPath(file)（用默认应用打开）
 * 另提供 reveal：资源管理器定位原文件。
 */
const fs = require('fs');
const path = require('path');
const { spawn, execFile } = require('child_process');

const APPS = [
  {
    id: 'photoshop',
    name: 'Photoshop',
    // 适合：参考图、贴图、PSD、HDR/EXR（作参考）
    winNames: ['Photoshop.exe'],
    winGlobs: [
      ['C:\\Program Files\\Adobe', /^Adobe Photoshop/i, 'Photoshop.exe'],
      ['C:\\Program Files (x86)\\Adobe', /^Adobe Photoshop/i, 'Photoshop.exe'],
    ],
    winFixed: [
      'C:\\Program Files\\Adobe\\Adobe Photoshop 2026\\Photoshop.exe',
      'C:\\Program Files\\Adobe\\Adobe Photoshop 2025\\Photoshop.exe',
      'C:\\Program Files\\Adobe\\Adobe Photoshop 2024\\Photoshop.exe',
      'C:\\Program Files\\Adobe\\Adobe Photoshop 2023\\Photoshop.exe',
      'C:\\Program Files\\Adobe\\Adobe Photoshop 2022\\Photoshop.exe',
      'C:\\Program Files\\Adobe\\Adobe Photoshop 2021\\Photoshop.exe',
      'C:\\Program Files\\Adobe\\Adobe Photoshop 2020\\Photoshop.exe',
      'C:\\Program Files\\Adobe\\Adobe Photoshop CC 2019\\Photoshop.exe',
      'C:\\Program Files\\Adobe\\Adobe Photoshop CC 2018\\Photoshop.exe',
    ],
    macNames: ['Adobe Photoshop*.app', 'Adobe Photoshop.app'],
    macFixed: [
      '/Applications/Adobe Photoshop 2026/Adobe Photoshop 2026.app',
      '/Applications/Adobe Photoshop 2025/Adobe Photoshop 2025.app',
      '/Applications/Adobe Photoshop 2024/Adobe Photoshop 2024.app',
    ],
  },
  {
    id: 'c4d',
    name: 'Cinema 4D',
    // 适合：参考图、贴图、HDRI、.c4d
    winNames: ['Cinema 4D.exe', 'Cinema4D.exe', 'CINEMA 4D.exe'],
    winGlobs: [
      ['C:\\Program Files\\Maxon Cinema 4D 2026', null, 'Cinema 4D.exe'],
      ['C:\\Program Files\\Maxon Cinema 4D 2025', null, 'Cinema 4D.exe'],
      ['C:\\Program Files\\Maxon Cinema 4D 2024', null, 'Cinema 4D.exe'],
      ['C:\\Program Files\\Maxon', /^Cinema 4D/i, 'Cinema 4D.exe'],
      ['C:\\Program Files\\Maxon', /^Maxon Cinema 4D/i, 'Cinema 4D.exe'],
      ['C:\\Program Files', /^Maxon Cinema 4D/i, 'Cinema 4D.exe'],
      ['C:\\Program Files', /^Cinema 4D/i, 'Cinema 4D.exe'],
    ],
    winFixed: [
      'C:\\Program Files\\Maxon Cinema 4D 2026\\Cinema 4D.exe',
      'C:\\Program Files\\Maxon Cinema 4D 2025\\Cinema 4D.exe',
      'C:\\Program Files\\Maxon Cinema 4D 2024\\Cinema 4D.exe',
      'C:\\Program Files\\Maxon\\Cinema 4D 2025\\Cinema 4D.exe',
      'C:\\Program Files\\Maxon\\Cinema 4D 2024\\Cinema 4D.exe',
      'C:\\Program Files\\Maxon\\Cinema 4D R26\\Cinema 4D.exe',
      'C:\\Program Files\\Maxon\\Cinema 4D R25\\Cinema 4D.exe',
    ],
    macNames: ['Cinema 4D.app'],
    macFixed: [
      '/Applications/Maxon Cinema 4D 2026/Cinema 4D.app',
      '/Applications/Maxon Cinema 4D 2025/Cinema 4D.app',
      '/Applications/Maxon Cinema 4D 2024/Cinema 4D.app',
    ],
  },
  {
    id: 'keyshot',
    name: 'KeyShot',
    // 适合：HDRI、贴图、参考图、.bip/.ksp
    winNames: ['keyshot.exe', 'KeyShot.exe', 'keyshot_studio.exe'],
    winGlobs: [
      ['C:\\Program Files\\KeyShot', null, 'bin\\keyshot.exe'],
      ['C:\\Program Files\\KeyShot', null, 'bin\\KeyShot.exe'],
      ['C:\\Program Files\\KeyShot 2025', null, 'bin\\keyshot.exe'],
      ['C:\\Program Files\\KeyShot 2024', null, 'bin\\keyshot.exe'],
      ['C:\\Program Files\\KeyShot13', null, 'bin\\keyshot.exe'],
      ['C:\\Program Files\\KeyShot12', null, 'bin\\keyshot.exe'],
      ['C:\\Program Files\\KeyShot11', null, 'bin\\keyshot.exe'],
      ['C:\\Program Files\\KeyShot10', null, 'bin\\keyshot.exe'],
      ['C:\\Program Files', /^KeyShot/i, 'bin\\keyshot.exe'],
      ['C:\\Program Files', /^Luxion/i, 'bin\\keyshot.exe'],
      ['C:\\Program Files', /^KeyShot Studio/i, 'bin\\keyshot.exe'],
    ],
    winFixed: [
      'C:\\Program Files\\KeyShot Studio2025.3\\bin\\keyshot.exe',
      'C:\\Program Files\\KeyShot Studio\\bin\\keyshot.exe',
      'C:\\Program Files\\KeyShot\\bin\\keyshot.exe',
      'C:\\Program Files\\KeyShot 2025\\bin\\keyshot.exe',
      'C:\\Program Files\\KeyShot 2024\\bin\\keyshot.exe',
      'C:\\Program Files\\KeyShot13\\bin\\keyshot.exe',
      'C:\\Program Files\\KeyShot12\\bin\\keyshot.exe',
      'C:\\Program Files\\KeyShot11\\bin\\keyshot.exe',
      'C:\\Program Files\\KeyShot10\\bin\\keyshot.exe',
    ],
    macNames: ['KeyShot.app', 'KeyShot *.app'],
    macFixed: [
      '/Applications/KeyShot.app',
      '/Applications/KeyShot 2025.app',
      '/Applications/KeyShot 2024.app',
    ],
  },
];

const byId = Object.fromEntries(APPS.map(a => [a.id, a]));
let cache = null; // { id -> { found, path, name } }
let cacheAt = 0;
const CACHE_MS = 60 * 1000;

function exists(p) {
  try { return !!(p && fs.existsSync(p)); } catch (e) { return false; }
}

function listDirSafe(dir) {
  try { return fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return []; }
}

function probeWin(app) {
  for (const p of app.winFixed || []) if (exists(p)) return p;
  for (const [root, re, rel] of app.winGlobs || []) {
    if (!exists(root)) continue;
    if (!re) {
      const cand = path.join(root, rel);
      if (exists(cand)) return cand;
      continue;
    }
    for (const d of listDirSafe(root)) {
      if (!d.isDirectory() || !re.test(d.name)) continue;
      const cand = path.join(root, d.name, rel);
      if (exists(cand)) return cand;
      // KeyShot 有时 exe 直接在版本目录
      for (const n of app.winNames || []) {
        const c2 = path.join(root, d.name, n);
        if (exists(c2)) return c2;
        const c3 = path.join(root, d.name, 'bin', n);
        if (exists(c3)) return c3;
      }
    }
  }
  return '';
}

function probeMac(app) {
  for (const p of app.macFixed || []) if (exists(p)) return p;
  try {
    for (const d of listDirSafe('/Applications')) {
      if (!d.isDirectory() && !d.name.endsWith('.app')) continue;
      for (const pat of app.macNames || []) {
        const re = new RegExp('^' + pat.replace(/\./g, '\\.').replace(/\*/g, '.*') + '$', 'i');
        if (re.test(d.name)) {
          const full = path.join('/Applications', d.name);
          if (exists(full)) return full;
        }
      }
    }
  } catch (e) { /* */ }
  return '';
}

function detectOne(app) {
  const exe = process.platform === 'darwin' ? probeMac(app) : probeWin(app);
  return { id: app.id, name: app.name, found: !!exe, path: exe || '' };
}

function list(force) {
  if (!force && cache && Date.now() - cacheAt < CACHE_MS) return APPS.map(a => cache[a.id]);
  const map = {};
  for (const a of APPS) map[a.id] = detectOne(a);
  cache = map; cacheAt = Date.now();
  return APPS.map(a => map[a.id]);
}

function normalizePaths(paths) {
  const out = [];
  const seen = new Set();
  for (const p of [].concat(paths || [])) {
    if (typeof p !== 'string' || !p) continue;
    const n = path.normalize(p);
    if (seen.has(n)) continue;
    seen.add(n);
    if (!exists(n)) continue;
    try { if (!fs.statSync(n).isFile()) continue; } catch (e) { continue; }
    out.push(n);
  }
  return out;
}

function spawnDetached(exe, args) {
  return new Promise((resolve, reject) => {
    try {
      const child = spawn(exe, args, {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
        shell: false,
      });
      child.on('error', reject);
      child.unref();
      // 给一点时间捕获立即失败（找不到 dll 等）
      setTimeout(() => resolve({ pid: child.pid }), 80);
    } catch (e) { reject(e); }
  });
}

/** macOS: open -a App.app --args files */
function openMacApp(appPath, files) {
  return new Promise((resolve, reject) => {
    const args = ['-a', appPath, ...files];
    execFile('open', args, { timeout: 15000 }, (err) => {
      if (err) reject(err); else resolve({ method: 'open-a' });
    });
  });
}

/**
 * @param {string} appId photoshop|c4d|keyshot
 * @param {string[]} paths
 * @param {{ shell: Electron.Shell }} deps
 */
async function openIn(appId, paths, deps) {
  const app = byId[appId];
  if (!app) return { ok: false, code: 'EARG', error: '未知软件: ' + appId };
  const files = normalizePaths(paths);
  if (!files.length) return { ok: false, code: 'ENOENT', error: '没有可用的本地文件（可能是虚拟项或文件已移走）' };

  const info = list().find(x => x.id === appId) || detectOne(app);
  const shell = deps && deps.shell;

  // 1) 探测到安装路径 → 直接启动并传文件
  if (info.found && info.path) {
    try {
      if (process.platform === 'darwin' && /\.app$/i.test(info.path)) {
        await openMacApp(info.path, files);
      } else {
        await spawnDetached(info.path, files);
      }
      return {
        ok: true,
        app: appId,
        name: app.name,
        method: 'spawn',
        exe: info.path,
        opened: files,
        message: '已用 ' + app.name + ' 打开 ' + files.length + ' 个文件',
      };
    } catch (e) {
      // 继续走系统关联回退
      if (deps && deps.log) deps.log('sendto spawn failed', appId, e && e.message);
    }
  }

  // 2) 系统关联 / shell.openPath（逐个打开）
  if (!shell || typeof shell.openPath !== 'function') {
    return {
      ok: false,
      code: 'ENOSW',
      error: '未找到 ' + app.name + ' 安装路径，且无法使用系统关联打开。请安装后重试，或用「在资源管理器中显示」手动拖入。',
      hint: '常见路径已探测过 Program Files；也可把文件关联到 ' + app.name + ' 后重试。',
    };
  }
  const opened = [];
  const failed = [];
  for (const f of files) {
    try {
      const r = await shell.openPath(f);
      if (r) failed.push({ path: f, error: r });
      else opened.push(f);
    } catch (e) {
      failed.push({ path: f, error: String(e && e.message || e) });
    }
  }
  if (!opened.length) {
    return {
      ok: false,
      code: 'EOPEN',
      error: (info.found ? app.name + ' 启动失败；' : '未找到 ' + app.name + '；') +
        '系统关联打开也失败: ' + (failed[0] && failed[0].error || '未知错误'),
      failed,
    };
  }
  return {
    ok: true,
    app: appId,
    name: app.name,
    method: info.found ? 'openPath-fallback' : 'openPath',
    exe: info.path || '',
    opened,
    failed,
    message: (info.found
      ? '已回退用系统关联打开 ' + opened.length + ' 个文件（' + app.name + ' 启动未成功）'
      : '未检测到 ' + app.name + ' 安装路径，已用系统默认关联打开 ' + opened.length + ' 个文件'),
  };
}

async function reveal(filePath, deps) {
  const shell = deps && deps.shell;
  if (!shell) return { ok: false, error: 'shell 不可用' };
  const p = typeof filePath === 'string' ? filePath : '';
  if (!p) return { ok: false, code: 'ENOENT', error: '没有文件路径' };
  try {
    if (exists(p)) { shell.showItemInFolder(p); return { ok: true, path: p }; }
    const dir = path.dirname(p);
    if (exists(dir)) {
      const r = await shell.openPath(dir);
      if (r) return { ok: false, error: r };
      return { ok: true, path: dir, note: '原文件不在，已打开所在文件夹' };
    }
    return { ok: false, code: 'ENOENT', error: '文件不存在: ' + p };
  } catch (e) {
    return { ok: false, error: String(e && e.message || e) };
  }
}

function setup(ipcMain, deps) {
  const d = deps || {};
  ipcMain.handle('sendto:list', async (_e, force) => {
    try { return { ok: true, data: list(!!force) }; }
    catch (e) { return { ok: false, error: String(e && e.message || e) }; }
  });
  ipcMain.handle('sendto:open', async (_e, appId, paths) => {
    try {
      const r = await openIn(String(appId || ''), paths, d);
      return r.ok ? { ok: true, data: r } : { ok: false, error: r.error || '打开失败', code: r.code, data: r };
    } catch (e) {
      return { ok: false, error: String(e && e.message || e) };
    }
  });
  ipcMain.handle('sendto:reveal', async (_e, filePath) => {
    try {
      const r = await reveal(filePath, d);
      return r.ok ? { ok: true, data: r } : { ok: false, error: r.error || '定位失败', code: r.code };
    } catch (e) {
      return { ok: false, error: String(e && e.message || e) };
    }
  });
  return { list, openIn, reveal, APPS };
}

module.exports = { setup, list, openIn, reveal, APPS };
