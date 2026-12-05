'use strict';
/* K.68 Pepo 内置自动更新(1.5.12)
 * 更新源(二选一,设置里可改):
 *   - 局域网共享目录,默认 \\172.16.16.9\1\Pepo_update(UNC 路径或本地路径都行)
 *   - 可选 HTTP(S) 地址(同样的目录结构)
 * 目录结构(由盒子上的 publish_update.py 生成):
 *   latest.json                       {"version":"1.5.13","dir":"1.5.13","notes":"...","released":"..."}
 *   1.5.13/manifest.json              {"version","files":[{"p":"resources/app/main.js","sha256","size"}..]}
 *   1.5.13/files/<p>                  文件本体(p 相对 Pepo 安装根目录;只允许 resources/app/** 与 extension/**)
 * 流程:检查 → 只下载 sha256 不同的文件到 userData/update/stage/<ver>/ 并逐个校验 → 「就绪」
 *   → 空闲(没在截图、没有贴图、系统空闲 ≥ 3 分钟、主窗口不在前台)时:临时文件 + rename 替换(旧文件先备份),然后重启 Pepo;
 *   或者退出 Pepo 时替换(下次打开就是新版)。
 * 回滚:替换中途失败 → 立即用备份还原;新版启动后 90 s 内没报「启动成功」且连续 2 次 → 启动时自动还原到旧版。
 * 不碰素材库 / 设计文件 / Eagle;不弹浏览器下载。 */
const fs = require('fs'), fsp = fs.promises, path = require('path'), crypto = require('crypto'), https = require('https'), http = require('http');
const DEFAULT_SRC = '\\\\172.16.16.9\\1\\Pepo_update';
function vparts(v) { return String(v || '0').split(/[.\-+]/).map(x => parseInt(x, 10) || 0); }
function vcmp(a, b) { const A = vparts(a), B = vparts(b); for (let i = 0; i < Math.max(A.length, B.length); i++) { const d = (A[i] || 0) - (B[i] || 0); if (d) return d > 0 ? 1 : -1; } return 0; }
const withTimeout = (p, ms, what) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error((what || '操作') + '超时')), ms))]);
function sha256File(f) { return new Promise((res, rej) => { const h = crypto.createHash('sha256'); const s = fs.createReadStream(f); s.on('error', rej); s.on('data', d => h.update(d)); s.on('end', () => res(h.digest('hex'))); }); }
function safeRel(p) {
  const r = String(p || '').replace(/\\/g, '/');
  if (!r || r.startsWith('/') || /^[a-z]:/i.test(r) || r.split('/').some(x => x === '..' || x === '')) return null;
  if (!/^(resources\/app\/|extension\/)/.test(r)) return null;
  if (/^resources\/app\/node_modules\//.test(r)) return null;
  return r;
}

function init({ app, ipcMain, log, getWin, getSnip, powerMonitor }) {
  const L = (...a) => { try { log && log('[update]', ...a); } catch (e) { /* */ } };
  const ud = app.getPath('userData'), U = path.join(ud, 'update');
  const cfgF = path.join(U, 'config.json'), stateF = path.join(U, 'state.json'), appliedF = path.join(U, 'applied.json');
  const appDir = app.getAppPath();                       // ...\resources\app
  const root = path.resolve(appDir, '..', '..');           // 安装根目录
  const curVer = () => { try { return JSON.parse(fs.readFileSync(path.join(appDir, 'package.json'), 'utf8')).version; } catch (e) { return app.getVersion(); } };
  const mk = d => { try { fs.mkdirSync(d, { recursive: true }); } catch (e) { /* */ } };
  mk(U);
  const readJ = (f, d) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { return d; } };
  const writeJ = (f, o) => { const t = f + '.tmp'; fs.writeFileSync(t, JSON.stringify(o, null, 1)); fs.renameSync(t, f); };
  const cfg = () => Object.assign({ source: DEFAULT_SRC, url: '', auto: true, intervalH: 4 }, readJ(cfgF, {}));
  let state = Object.assign({ status: 'idle' }, readJ(stateF, {}));
  const setState = o => { state = Object.assign({}, state, o, { at: Date.now() }); try { writeJ(stateF, state); } catch (e) { /* */ } broadcast(); };
  function broadcast() { try { const w = getWin && getWin(); if (w && !w.isDestroyed()) w.webContents.send('update:state', pub()); } catch (e) { /* */ } }
  const pub = () => ({ cur: curVer(), status: state.status, ver: state.ver || null, notes: state.notes || '', err: state.err || '', checkedAt: state.checkedAt || 0, files: state.nFiles || 0, bytes: state.bytes || 0, cfg: cfg() });

  // ---------- 读源 ----------
  function httpGet(url, maxBytes) {
    return new Promise((res, rej) => {
      const m = url.startsWith('https:') ? https : http;
      const rq = m.get(url, { timeout: 20000 }, r => {
        if (r.statusCode >= 300 && r.statusCode < 400 && r.headers.location) { r.resume(); return httpGet(new URL(r.headers.location, url).href, maxBytes).then(res, rej); }
        if (r.statusCode !== 200) { r.resume(); return rej(new Error('HTTP ' + r.statusCode)); }
        const bufs = []; let n = 0; r.on('data', d => { n += d.length; if (n > maxBytes) { rq.destroy(); rej(new Error('文件太大')); } else bufs.push(d); }); r.on('end', () => res(Buffer.concat(bufs)));
      });
      rq.on('timeout', () => rq.destroy(new Error('网络超时'))); rq.on('error', rej);
    });
  }
  function src() { const c = cfg(); return c.url ? { kind: 'http', base: c.url.replace(/\/+$/, '') + '/' } : (c.source ? { kind: 'fs', base: c.source } : null); }
  async function readSrc(s, rel, max) {
    if (s.kind === 'http') return httpGet(s.base + rel.split('/').map(encodeURIComponent).join('/'), max || 200e6);
    return withTimeout(fsp.readFile(path.join(s.base, ...rel.split('/'))), 60000, '读取更新源');
  }

  // ---------- 检查 + 下载 ----------
  let running = null;
  async function check(manual) {
    if (running) return running;
    running = (async () => {
      const s = src(); if (!s) { setState({ status: 'nosrc', err: '没有设置更新源' }); return pub(); }
      try {
        setState({ status: 'checking', err: '' });
        const latest = JSON.parse((await withTimeout(readSrc(s, 'latest.json', 1e6), 15000, '连接更新源')).toString('utf8'));
        const v = String(latest.version || ''), dir = String(latest.dir || v);
        if (!/^[0-9][0-9A-Za-z.\-]*$/.test(v) || !/^[0-9A-Za-z.\-_]+$/.test(dir)) throw new Error('latest.json 格式不对');
        if (vcmp(v, curVer()) <= 0) { setState({ status: 'latest', ver: v, checkedAt: Date.now() }); return pub(); }
        if (state.status === 'ready' && state.ver === v) return pub();
        if (!manual && state.skip === v) { setState({ status: 'rolledback', checkedAt: Date.now() }); return pub(); }   // 自动回滚过的版本不再自动装,手动「检查更新」仍可重试
        const man = JSON.parse((await readSrc(s, dir + '/manifest.json', 20e6)).toString('utf8'));
        if (man.version !== v || !Array.isArray(man.files)) throw new Error('manifest.json 与 latest.json 版本不一致');
        const stage = path.join(U, 'stage', v); fs.rmSync(stage, { recursive: true, force: true }); mk(stage);
        const need = []; let bytes = 0;
        for (const f of man.files) {
          const rel = safeRel(f.p); if (!rel || !/^[0-9a-f]{64}$/.test(f.sha256 || '')) throw new Error('manifest 里有非法路径:' + f.p);
          const dst = path.join(root, ...rel.split('/'));
          let same = false; try { same = (await sha256File(dst)) === f.sha256; } catch (e) { same = false; }
          if (!same) { need.push(Object.assign({}, f, { p: rel })); bytes += f.size || 0; }
        }
        setState({ status: 'downloading', ver: v, notes: String(latest.notes || man.notes || '').slice(0, 2000), nFiles: need.length, bytes, got: 0 });
        let got = 0;
        for (const f of need) {
          const buf = await readSrc(s, dir + '/files/' + f.p, 300e6);
          const h = crypto.createHash('sha256').update(buf).digest('hex');
          if (h !== f.sha256) throw new Error('校验失败(sha256 不对):' + f.p);
          const out = path.join(stage, ...f.p.split('/')); mk(path.dirname(out)); fs.writeFileSync(out, buf); got++;
          if (got % 5 === 0) setState({ got });
        }
        writeJ(path.join(stage, 'plan.json'), { version: v, from: curVer(), files: need });
        setState({ status: 'ready', ver: v, checkedAt: Date.now(), got });
        L('ready', v, need.length, 'files', bytes, 'bytes', manual ? 'manual' : 'auto');
        notify('ready'); scheduleIdle();
        return pub();
      } catch (e) {
        L('check failed', e && e.message);
        setState({ status: 'error', err: String(e && e.message || e), checkedAt: Date.now() });
        return pub();
      } finally { running = null; }
    })();
    return running;
  }

  // ---------- 替换(临时文件 + rename,先备份,失败回滚) ----------
  function applySync(reason) {
    if (state.status !== 'ready' || !state.ver) return false;
    const v = state.ver, stage = path.join(U, 'stage', v), plan = readJ(path.join(stage, 'plan.json'), null);
    if (!plan || plan.version !== v) { setState({ status: 'error', err: '更新文件不完整,重新检查' }); return false; }
    const from = curVer(), ts = (d => [d.getFullYear(), d.getMonth() + 1, d.getDate()].map(n => String(n).padStart(2, '0')).join('') + '_' + [d.getHours(), d.getMinutes(), d.getSeconds()].map(n => String(n).padStart(2, '0')).join(''))(new Date());
    const bk = path.join(U, 'backup', from + '_' + ts); mk(bk);
    const done = [];
    const hashSync = f => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');
    try {
      for (const f of plan.files) {
        const rel = safeRel(f.p); if (!rel) throw new Error('bad path');
        const s = path.join(stage, ...rel.split('/')), d = path.join(root, ...rel.split('/'));
        if (hashSync(s) !== f.sha256) throw new Error('暂存文件校验失败:' + rel);
        const existed = fs.existsSync(d);
        if (existed) { const b = path.join(bk, ...rel.split('/')); mk(path.dirname(b)); fs.copyFileSync(d, b); }
        mk(path.dirname(d));
        const t = d + '.pepo_upd'; fs.copyFileSync(s, t);
        if (hashSync(t) !== f.sha256) throw new Error('写入后校验失败:' + rel);
        if (existed && /\.exe$/i.test(d)) { const old = d + '.old_' + ts; fs.renameSync(d, old); done.push({ rel, existed, old }); fs.renameSync(t, d); }   // 正在运行的 exe 只能改名
        else { fs.renameSync(t, d); done.push({ rel, existed }); }
      }
      writeJ(path.join(bk, 'backup.json'), { from, to: v, files: done.map(x => ({ p: x.rel, existed: x.existed })), at: Date.now() });
      writeJ(appliedF, { from, to: v, backup: bk, tries: 0, at: Date.now() });
      setState({ status: 'applied', ver: v });
      L('applied', from, '->', v, done.length, 'files', reason);
      try { fs.rmSync(stage, { recursive: true, force: true }); } catch (e) { /* */ }
      return true;
    } catch (e) {
      L('apply failed, rolling back', e && e.message);
      restoreFrom(bk, done.map(x => ({ p: x.rel, existed: x.existed })));
      setState({ status: 'error', err: '替换失败已还原:' + (e && e.message || e) });
      return false;
    }
  }
  function restoreFrom(bk, files) {
    for (const f of files.slice().reverse()) {
      const d = path.join(root, ...f.p.split('/')), b = path.join(bk, ...f.p.split('/'));
      try {
        if (f.existed && fs.existsSync(b)) { const t = d + '.pepo_rb'; fs.copyFileSync(b, t); if (/\.exe$/i.test(d) && fs.existsSync(d)) { try { fs.renameSync(d, d + '.bad_' + Date.now()); } catch (x) { /* */ } } fs.renameSync(t, d); }
        else if (!f.existed && fs.existsSync(d)) fs.unlinkSync(d);
      } catch (e) { L('restore', f.p, e && e.message); }
    }
  }
  // 启动时:上次更新后的启动确认 / 自动回滚
  (function bootCheck() {
    const a = readJ(appliedF, null); if (!a) return;
    if (a.to !== curVer()) { try { fs.unlinkSync(appliedF); } catch (e) { /* */ } return; }
    a.tries = (a.tries || 0) + 1;
    if (a.tries > 2) {
      L('new version failed to start twice, rolling back to', a.from);
      const b = readJ(path.join(a.backup, 'backup.json'), null);
      if (b) restoreFrom(a.backup, b.files);
      try { fs.unlinkSync(appliedF); } catch (e) { /* */ }
      setState({ status: 'rolledback', err: a.to + ' 启动失败,已自动还原到 ' + a.from, skip: a.to });
      app.relaunch(); app.exit(0); return;
    }
    try { writeJ(appliedF, a); } catch (e) { /* */ }
  })();
  function confirmBoot() {
    const a = readJ(appliedF, null); if (!a || a.to !== curVer()) return;
    try { fs.unlinkSync(appliedF); } catch (e) { /* */ }
    setState({ status: 'latest', ver: a.to, justUpdated: a.from });
    notify('updated', { from: a.from, to: a.to });
    // 清理:旧 exe 改名留下的文件 + 只保留最近 3 份备份
    try { for (const d of [path.join(appDir, 'bin'), root]) for (const f of fs.readdirSync(d)) if (/\.(old|bad)_[\w]+$/.test(f) && /\.(exe|dll|node)\.(old|bad)_/i.test(f)) { try { fs.unlinkSync(path.join(d, f)); } catch (x) { /* */ } } } catch (e) { /* */ }
    try { const bd = path.join(U, 'backup'); const xs = fs.readdirSync(bd).sort(); for (const x of xs.slice(0, Math.max(0, xs.length - 3))) fs.rmSync(path.join(bd, x), { recursive: true, force: true }); } catch (e) { /* */ }
  }

  // ---------- 何时应用 ----------
  function busy() {
    try { const sh = getSnip && getSnip(); if (sh && sh.busy && sh.busy()) return 'snip'; } catch (e) { /* */ }
    try { const w = getWin && getWin(); if (w && !w.isDestroyed() && w.isVisible() && w.isFocused()) return 'focused'; } catch (e) { /* */ }
    try { if (powerMonitor && powerMonitor.getSystemIdleTime() < 180) return 'user-active'; } catch (e) { /* */ }
    return '';
  }
  let idleT = null;
  function scheduleIdle() {
    if (idleT) return;
    idleT = setInterval(() => {
      if (state.status !== 'ready' || !cfg().auto) return;
      const b = busy(); if (b) return;
      clearInterval(idleT); idleT = null;
      restartNow('idle');
    }, 30000);
  }
  function restartNow(reason) {
    const w = getWin && getWin(); const wasVisible = !!(w && !w.isDestroyed() && w.isVisible());
    if (!applySync(reason)) return false;
    app.relaunch({ args: process.argv.slice(1).filter(a => a !== '--hidden').concat(wasVisible ? [] : ['--hidden']) });
    app.quit();
    return true;
  }
  app.on('will-quit', () => { try { if (state.status === 'ready') applySync('quit'); } catch (e) { /* */ } });

  function notify(kind, extra) { try { const w = getWin && getWin(); if (w && !w.isDestroyed()) w.webContents.send('update:notice', Object.assign({ kind, ver: state.ver, cur: curVer() }, extra || {})); } catch (e) { /* */ } }

  ipcMain.handle('update:get', () => pub());
  ipcMain.handle('update:check', () => check(true));
  ipcMain.handle('update:setCfg', (e, o) => { const c = cfg(); if (o && typeof o.source === 'string') c.source = o.source.trim().slice(0, 500); if (o && typeof o.url === 'string') c.url = /^https?:\/\//i.test(o.url.trim()) || !o.url.trim() ? o.url.trim().slice(0, 500) : c.url; if (o && typeof o.auto === 'boolean') c.auto = o.auto; writeJ(cfgF, c); broadcast(); return pub(); });
  ipcMain.handle('update:restartNow', () => restartNow('user'));
  ipcMain.on('update:booted', () => confirmBoot());

  // K.72 1.5.16: 备份一律放在安装目录外(本模块: userData\update\backup;更新包脚本: %USERPROFILE%\Pepo_backup_*)。
  // 老版本补丁脚本留在安装目录里的 _patch_backup_* / _backup_* 文件夹 → 启动 5 分钟后整体挪到 %USERPROFILE%\Pepo_backup_old_install\(只改名不删除,可还原)
  function moveOldBackups() {
    const out = path.join(require('os').homedir(), 'Pepo_backup_old_install'); let n = 0;
    for (const d of [root, path.join(root, 'resources')]) {
      let names = []; try { names = fs.readdirSync(d, { withFileTypes: true }).filter(x => x.isDirectory() && /^(_patch_backup_|_backup_)/.test(x.name)).map(x => x.name); } catch (e) { continue; }
      for (const nm of names) {
        try { const sub = d === root ? '' : 'resources'; const dst0 = path.join(out, sub, nm); let dst = dst0, k = 1; while (fs.existsSync(dst)) dst = dst0 + '_' + (++k); mk(path.dirname(dst)); fs.renameSync(path.join(d, nm), dst); n++; } catch (e) { L('move old backup', nm, e && e.code || e); }
      }
    }
    if (n) L('moved', n, 'old backup folders out of install dir ->', out);
    return n;
  }
  setTimeout(() => { try { moveOldBackups(); } catch (e) { /* */ } }, 300000).unref?.();
  // 启动 90 s 后第一次检查,之后每 intervalH 小时
  setTimeout(() => { if (cfg().auto) check(false); }, 90000);
  setInterval(() => { if (cfg().auto) check(false); }, Math.max(1, cfg().intervalH || 4) * 3600e3);
  if (state.status === 'ready') scheduleIdle();
  if (['checking', 'downloading'].includes(state.status)) setState({ status: 'idle' });
  return { check, applySync, restartNow, pub, confirmBoot, moveOldBackups, _vcmp: vcmp };
}
module.exports = { init, vcmp, safeRel, DEFAULT_SRC };
