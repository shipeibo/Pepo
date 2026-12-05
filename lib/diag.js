'use strict';
/* K.69 诊断包:崩溃 / 卡死(渲染进程无响应、主进程卡住 ≥10 s、子进程崩溃、未捕获异常、上次异常退出)时自动生成;
 * 设置里「导出诊断包」一键生成。放在 %USERPROFILE%\Pepo诊断包\,最多保留 10 个。
 * 只含:版本 / 系统 / 显示器 / GPU / 进程内存信息、Pepo 自己的 log.txt(文件路径已隐去,只留扩展名)、更新状态、崩溃转储(minidump)。
 * 不含任何用户的图片、设计文件、素材库内容或文件名。 */
const fs = require('fs'), path = require('path'), os = require('os'), zlib = require('zlib');
let CRC = null;
function crc32(b) {
  if (zlib.crc32) return zlib.crc32(b) >>> 0;
  if (!CRC) { CRC = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; CRC[n] = c >>> 0; } }
  let c = 0xFFFFFFFF; for (let i = 0; i < b.length; i++) c = CRC[(c ^ b[i]) & 255] ^ (c >>> 8); return (c ^ 0xFFFFFFFF) >>> 0;
}
function zipBuf(entries) {   // [{name, data:Buffer}] → Buffer(UTF-8 文件名)
  const parts = [], cen = []; let off = 0; const d = new Date();
  const dt = ((d.getFullYear() - 1980) << 25 | (d.getMonth() + 1) << 21 | d.getDate() << 16 | d.getHours() << 11 | d.getMinutes() << 5 | (d.getSeconds() >> 1)) >>> 0;
  for (const e of entries) {
    const nm = Buffer.from(e.name, 'utf8'), raw = Buffer.isBuffer(e.data) ? e.data : Buffer.from(String(e.data), 'utf8'), z = zlib.deflateRawSync(raw, { level: 6 }), crc = crc32(raw);
    const h = Buffer.alloc(30); h.writeUInt32LE(0x04034b50, 0); h.writeUInt16LE(20, 4); h.writeUInt16LE(0x0800, 6); h.writeUInt16LE(8, 8); h.writeUInt32LE(dt, 10); h.writeUInt32LE(crc, 14); h.writeUInt32LE(z.length, 18); h.writeUInt32LE(raw.length, 22); h.writeUInt16LE(nm.length, 26);
    parts.push(h, nm, z);
    const c = Buffer.alloc(46); c.writeUInt32LE(0x02014b50, 0); c.writeUInt16LE(20, 4); c.writeUInt16LE(20, 6); c.writeUInt16LE(0x0800, 8); c.writeUInt16LE(8, 10); c.writeUInt32LE(dt, 12); c.writeUInt32LE(crc, 16); c.writeUInt32LE(z.length, 20); c.writeUInt32LE(raw.length, 24); c.writeUInt16LE(nm.length, 28); c.writeUInt32LE(off, 42);
    cen.push(c, nm); off += 30 + nm.length + z.length;
  }
  const cb = Buffer.concat(cen), end = Buffer.alloc(22); end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10); end.writeUInt32LE(cb.length, 12); end.writeUInt32LE(off, 16);
  return Buffer.concat([...parts, cb, end]);
}
/* 隐去文件路径(盘符路径 / UNC / file:// / 用户目录),只保留扩展名,避免泄露文件名和目录结构 */
const EXT_RE = /\.([A-Za-z0-9]{1,6})$/;
function redact(s) {
  s = String(s);
  const user = os.userInfo().username;
  s = s.replace(/file:\/\/\/?[^\s"'<>)\]]+/gi, m => '<路径' + ((decodeSafe(m).match(EXT_RE) || ['', ''])[1] ? ' .' + decodeSafe(m).match(EXT_RE)[1] : '') + '>');
  // 盘符 / UNC 路径:一直吃到行尾、引号或下一个字段分隔前;路径里的空格也算(取到 .扩展名 为止)
  s = s.replace(/(?:[A-Za-z]:[\\/]|\\\\[^\\\s]+\\)(?:[^\r\n"'<>|*?\t]*?)(?:\.([A-Za-z0-9]{1,6})(?=$|[\s"'<>|,;)\]\t])|(?=$|[\r\n"'<>|\t,;)\]]|\s{2}))/gm, (m, ext) => '<路径' + (ext ? ' .' + ext : '') + '>');
  s = s.replace(/(?:\/(?:Users|home)\/)[^\s"'<>]+/g, '<路径>');
  if (user && user.length > 1) s = s.split(user).join('<用户>');
  return s;
}
function decodeSafe(m) { try { return decodeURIComponent(m); } catch (e) { return m; } }
function init({ app, log, BrowserWindow, ipcMain, shell, screen, logFile }) {
  const ud = app.getPath('userData'), D = process.env.PEPO_DIAG_DIR || path.join(app.getPath('home'), 'Pepo诊断包'), lockF = path.join(ud, 'diag_session.json');
  const L = (...a) => { try { log('[diag]', ...a); } catch (e) { /* */ } };
  try { require('electron').crashReporter.start({ uploadToServer: false, compress: true }); } catch (e) { /* 已经启动过 */ }
  const last = new Map();
  function info(reason, detail) {
    let gpu = null; try { gpu = app.getGPUFeatureStatus(); } catch (e) { /* */ }
    let metrics = null; try { metrics = app.getAppMetrics().map(m => ({ type: m.type, name: m.name || m.serviceName || '', cpu: m.cpu && Math.round(m.cpu.percentCPUUsage * 10) / 10, memMB: m.memory && Math.round((m.memory.workingSetSize || 0) / 1024), sandboxed: m.sandboxed })); } catch (e) { /* */ }
    let displays = null; try { displays = screen.getAllDisplays().map(d => ({ bounds: d.bounds, scale: d.scaleFactor, rotation: d.rotation, primary: d.id === screen.getPrimaryDisplay().id })); } catch (e) { /* */ }
    let ver = ''; try { ver = JSON.parse(fs.readFileSync(path.join(app.getAppPath(), 'package.json'), 'utf8')).version; } catch (e) { /* */ }
    return { reason, detail: detail ? JSON.parse(redact(JSON.stringify(detail))) : null, at: new Date().toString(), pepo: ver, electron: process.versions.electron, chrome: process.versions.chrome, node: process.versions.node,
      os: { platform: process.platform, release: os.release(), arch: process.arch, cpus: (os.cpus() || []).length, cpuModel: ((os.cpus() || [])[0] || {}).model, totalMemMB: Math.round(os.totalmem() / 1048576), freeMemMB: Math.round(os.freemem() / 1048576), uptimeH: Math.round(os.uptime() / 360) / 10 },
      appUptimeMin: Math.round(process.uptime() / 6) / 10, mainMemMB: Math.round(process.memoryUsage().rss / 1048576), gpu, displays, metrics, locale: (() => { try { return app.getLocale(); } catch (e) { return ''; } })() };
  }
  function readTail(f, max) { try { const st = fs.statSync(f); const fd = fs.openSync(f, 'r'); const n = Math.min(st.size, max); const b = Buffer.alloc(n); fs.readSync(fd, b, 0, n, st.size - n); fs.closeSync(fd); return b.toString('utf8'); } catch (e) { return ''; } }
  function bundle(reason, detail, o) {
    o = o || {};
    const k = reason; if (!o.manual && Date.now() - (last.get(k) || 0) < 5 * 60e3) return null; last.set(k, Date.now());
    try {
      fs.mkdirSync(D, { recursive: true });
      const E = [];
      E.push({ name: 'info.json', data: JSON.stringify(info(reason, detail), null, 1) });
      const lf = (typeof logFile === 'function' ? logFile() : logFile) || path.join(ud, 'log.txt');
      E.push({ name: 'log.txt', data: redact(readTail(lf, 2 * 1048576)) });
      for (const f of ['state.json', 'config.json', 'applied.json']) { const p = path.join(ud, 'update', f); if (fs.existsSync(p)) E.push({ name: 'update/' + f, data: redact(readTail(p, 65536)) }); }
      try { const pf = path.join(ud, 'diag_freeze.json'); if (fs.existsSync(pf)) E.push({ name: 'freeze.json', data: redact(readTail(pf, 65536)) }); } catch (e) { /* */ }
      try {
        const cd = app.getPath('crashDumps'); const dumps = [];
        (function walk(d, depth) { for (const n of fs.readdirSync(d)) { const p = path.join(d, n); const st = fs.statSync(p); if (st.isDirectory() && depth < 3) walk(p, depth + 1); else if (/\.dmp$/i.test(n)) dumps.push({ p, n, t: st.mtimeMs, size: st.size }); } })(cd, 0);
        dumps.sort((a, b) => b.t - a.t);
        for (const x of dumps.slice(0, 3)) if (x.size < 25 * 1048576) E.push({ name: 'crashdumps/' + x.n, data: fs.readFileSync(x.p) });
        E.push({ name: 'crashdumps/list.json', data: JSON.stringify(dumps.map(x => ({ n: x.n, size: x.size, t: new Date(x.t).toString() })), null, 1) });
      } catch (e) { /* 没有转储 */ }
      E.push({ name: '说明.txt', data: 'Pepo 诊断包(' + reason + ')\r\n只含:版本/系统/显示器/GPU/内存信息、Pepo 日志(文件路径已隐去)、自动更新状态、崩溃转储。\r\n不含你的图片、设计文件、素材库内容或文件名。\r\n' });
      const ts = (d => [d.getFullYear(), d.getMonth() + 1, d.getDate()].map(n => String(n).padStart(2, '0')).join('') + '_' + [d.getHours(), d.getMinutes(), d.getSeconds()].map(n => String(n).padStart(2, '0')).join(''))(new Date());
      const out = path.join(D, 'Pepo诊断_' + ts + '_' + String(reason).replace(/[^a-z0-9-]/gi, '') + '.zip'), tmp = out + '.tmp';
      fs.writeFileSync(tmp, zipBuf(E)); fs.renameSync(tmp, out);
      try { const xs = fs.readdirSync(D).filter(n => /^Pepo诊断_.*\.zip$/.test(n)).sort(); for (const n of xs.slice(0, Math.max(0, xs.length - 10))) fs.unlinkSync(path.join(D, n)); } catch (e) { /* */ }
      L('bundle', reason, out.replace(/^.*[\\/]/, ''));
      return out;
    } catch (e) { L('bundle failed', e && e.message); return null; }
  }
  /* 自动触发 */
  app.on('render-process-gone', (e, wc, d) => { if (d && d.reason !== 'clean-exit') bundle('renderer-' + d.reason, { reason: d.reason, exitCode: d.exitCode, url: (() => { try { return path.basename(new URL(wc.getURL()).pathname); } catch (x) { return ''; } })() }); });
  app.on('child-process-gone', (e, d) => { if (d && !/clean-exit|killed/.test(d.reason)) bundle('child-' + d.type + '-' + d.reason, { type: d.type, reason: d.reason, exitCode: d.exitCode, name: d.name || d.serviceName }); });
  app.on('browser-window-created', (e, w) => {
    let t = 0;
    w.on('unresponsive', () => { clearTimeout(t); t = setTimeout(() => { if (!w.isDestroyed()) bundle('freeze-renderer', { title: '', bounds: w.getBounds() }); }, 5000); });
    w.on('responsive', () => clearTimeout(t));
  });
  process.on('uncaughtException', er => bundle('main-exception', { message: String(er && er.message || er), stack: String(er && er.stack || '').slice(0, 4000) }));
  /* 主进程卡死监视:worker 线程每秒看一次心跳,≥10 s 没跳就记下来;主进程恢复后(或下次启动时)打包 */
  try {
    const { Worker } = require('worker_threads');
    const sab = new SharedArrayBuffer(8), hb = new Float64Array(sab); hb[0] = Date.now();
    setInterval(() => { hb[0] = Date.now(); }, 1000).unref();
    const pf = path.join(ud, 'diag_freeze.json');
    const w = new Worker(`const {workerData:{sab, pf}} = require('worker_threads'); const fs = require('fs'); const hb = new Float64Array(sab); let inF = 0;
      setInterval(() => { const lag = Date.now() - hb[0]; if (lag >= 10000 && !inF) { inF = Date.now(); try { fs.writeFileSync(pf, JSON.stringify({ start: new Date(hb[0]).toString(), lagMs: lag })); } catch (e) {} } else if (lag < 3000 && inF) { try { const j = JSON.parse(fs.readFileSync(pf, 'utf8')); j.durMs = Date.now() - inF; j.recovered = true; fs.writeFileSync(pf, JSON.stringify(j)); } catch (e) {} inF = 0; } }, 1000);`, { eval: true, workerData: { sab, pf } });
    w.unref();
    setInterval(() => { try { const j = JSON.parse(fs.readFileSync(pf, 'utf8')); if (j.recovered) { bundle('freeze-main', j); fs.unlinkSync(pf); } } catch (e) { /* 没有 */ } }, 5000).unref();
  } catch (e) { L('watchdog', e && e.message); }
  /* 上次没有正常退出(进程被杀 / 崩溃 / 卡死后被强制结束) */
  try {
    const prev = fs.existsSync(lockF) ? JSON.parse(fs.readFileSync(lockF, 'utf8')) : null;
    let alive = false; if (prev && prev.pid) { try { process.kill(prev.pid, 0); alive = prev.pid !== process.pid; } catch (e) { alive = false; } }
    if (prev && !alive) setTimeout(() => { let fz = null; try { fz = JSON.parse(fs.readFileSync(path.join(ud, 'diag_freeze.json'), 'utf8')); } catch (e) { /* */ } bundle('unclean-exit', { prevStart: prev.start, prevVer: prev.ver, freeze: fz }); try { fs.unlinkSync(path.join(ud, 'diag_freeze.json')); } catch (e) { /* */ } }, 8000).unref();
    if (!alive) fs.writeFileSync(lockF, JSON.stringify({ pid: process.pid, start: new Date().toString(), ver: app.getVersion && app.getVersion() }));
  } catch (e) { /* */ }
  app.on('will-quit', () => { try { const j = JSON.parse(fs.readFileSync(lockF, 'utf8')); if (j.pid === process.pid) fs.unlinkSync(lockF); } catch (e) { /* */ } });
  /* 一键导出 */
  ipcMain.handle('diag:export', async () => { const f = bundle('manual', null, { manual: true }); if (f) { try { if (!process.env.PEPO_DIAG_DIR) shell.showItemInFolder(f); } catch (e) { /* */ } return { ok: true, path: f, dir: D }; } return { ok: false, dir: D }; });
  ipcMain.handle('diag:dir', () => D);
  return { bundle, dir: D, _redact: redact, _zip: zipBuf };
}
module.exports = { init, redact, zipBuf };
