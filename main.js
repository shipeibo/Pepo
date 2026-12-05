'use strict';
// 1.5.2s: 启动计时（相对进程启动）。log.txt 里 `startup perf {...}` 一行
const PERF_T0 = Date.now() - Math.round(process.uptime() * 1000);
const PERF = {};
const perfMark = k => { if (PERF[k] == null) PERF[k] = Date.now() - PERF_T0; };
const { app, BrowserWindow, ipcMain, Menu, webUtils, nativeTheme, shell, nativeImage, dialog, clipboard } = require('electron');
const path = require('path');
const fs = require('fs');
const { pathToFileURL } = require('url');
const os = require('os');
const { spawn } = require('child_process');
const gpu = require('./gpu');
const ai = require('./ai_remote');
const resample = require('./resample');
const fsops = require('./fsops');
const keyshot = require('./keyshot');
const sendTo = require('./lib/send_to');
const U = require('./lib/util');

// 软件改名为 Pepo:数据目录仍固定为 %APPDATA%\ImageViewer,覆盖安装后设置/历史/日志全部保留
// 1.5.24 任务栏图标:AppUserModelID 只给正式安装的 Pepo.exe 用。便携/测试 electron.exe 用同一个 ID 时,Electron 弹系统通知会自动在开始菜单建
// 「Electron.lnk」(目标 electron.exe、带这个 ID),之后任务栏按 ID 找到它,Pepo 就显示成 Electron 默认图标。
// 所以:正式版换成新 ID(避开被占的旧 ID 'app.pepo.viewer'),非 Pepo.exe 启动一律用 .dev,两边永不串。开机自启的 Run 键名仍是 app.pepo.viewer(tray_host 单独写死),不受影响。
const PEPO_AUMID = process.env.PEPO_AUMID || ((app.isPackaged && /^pepo\.exe$/i.test(path.basename(process.execPath))) ? 'app.pepo.desktop' : 'app.pepo.viewer.dev');
try { if (!app.commandLine.hasSwitch('user-data-dir')) app.setPath('userData', path.join(app.getPath('appData'), 'ImageViewer')); app.setName('Pepo'); if (process.platform === 'win32') app.setAppUserModelId(PEPO_AUMID); } catch (e) {}
/* 1.5.2k-tray */
// 1.5.2k: 开机自启以 `--hidden` 启动 → 不显示窗口,只在托盘常驻(全局热键照常注册);关闭主窗口 = 隐藏到托盘。
// `--pepo-autostart=on|off|query`:只设置/查询开机自启后立即退出(部署/验证用,不建窗口、不抢单实例锁)。
const START_HIDDEN = process.argv.includes('--hidden');
const QUIT_REQ = process.argv.includes('--pepo-quit');   // K.61 更新程序:请正在运行的 Pepo 正常退出
const AS_CLI = (process.argv.find(a => /^--pepo-autostart=(on|off|query)$/.test(a)) || '').split('=')[1] || '';
// 1.5.2t: `--pepo-assoc=register|unregister|query|apply`:默认看图程序注册(lib/file_assoc.js),部署/安装包用,不建窗口、不抢单实例锁
const ASSOC_CLI = (process.argv.find(a => /^--pepo-assoc=(register|unregister|query|apply)$/.test(a)) || '').split('=')[1] || '';
let fileAssoc = null;
let appQuitting = false;
let trayHost = null;
let libHostApi = null;

const EXT_LIST = ('png apng jpg jpeg jpe jfif pjpeg pjp webp gif bmp svg avif ico cur ' +
  'psd psb tif tiff exr hdr tga vda icb vst dds ppm pgm pbm pnm pam pfm heic heif hif jxl ' +
  'cr2 cr3 crw nef nrw arw srf sr2 dng orf rw2 raf pef srw 3fr erf kdc mrw x3f rwl iiq ' +
  'c4d 3dm blend eps pdf ai obj stl glb bip ksp ' +
  'mp4 m4v mov webm mkv ogv' + ' avi' + ' wmv asf flv f4v mpg mpeg m2v vob 3gp 3g2 ts mts m2ts divx').split(' ');   /* K71 */   /* K54 */ /* motion-K51 视频与图片同列 */
const EXTS = new Set(EXT_LIST.map(e => '.' + e));
const isImg = p => EXTS.has(path.extname(p).toLowerCase());
// 看图列表扫描:跳过 AppleDouble(._*) / .DS_Store / Thumbs.db / desktop.ini;可选跳过极小疑似假图
const scanImg = (p, size) => {
  if (!isImg(p) || U.isJunkName(p)) return false;
  if (size != null && size >= 0 && U.isTinySuspectImage(p, size)) return false;
  return true;
};

// ---- 错误日志: %APPDATA%\ImageViewer\log.txt ----
let logFile = null;
function log(...args) {
  try {
    if (!logFile) {
      const dir = app.getPath('userData');
      fs.mkdirSync(dir, { recursive: true });
      logFile = path.join(dir, 'log.txt');
      try { if (fs.statSync(logFile).size > 512 * 1024) fs.writeFileSync(logFile, ''); } catch (e) {}
    }
    const t = new Date().toLocaleString('zh-CN', { hour12: false, timeZone: 'Asia/Shanghai' });
    const line = '[' + t + '] ' + args.map(a => (a && a.stack) ? a.stack : (typeof a === 'string' ? a : JSON.stringify(a))).join(' ') + '\n';
    fs.appendFileSync(logFile, line);
  } catch (e) {}
}
/* motion-K52 低配模式 + 卡顿看门狗(必须在下面启动期 IPC 计时包装之前) */
const LOWSPEC = (AS_CLI || ASSOC_CLI) ? null : (() => { try { return require('./lib/lowspec').init({ app, ipcMain, log, PERF_T0 }); } catch (e) { log('lowspec init failed', e && e.stack || e); return null; } })();
perfMark('mainLoaded');
// 1.5.2s: 启动前 10 秒记录主线程卡顿(>60ms)与慢 IPC(>40ms)，写进 `startup perf`，便于定位「打开慢」
PERF.blocks = []; PERF.slowIpc = [];
{
  let last = Date.now(); const lagT = setInterval(() => { const n = Date.now(); const lag = n - last - 25; if (lag > 60 && PERF.blocks.length < 20) PERF.blocks.push([last - PERF_T0, lag]); last = n; }, 25);
  setTimeout(() => clearInterval(lagT), 10000);
  try {
    const oh = ipcMain.handle.bind(ipcMain), oon = ipcMain.on.bind(ipcMain);
    const wrapT = (ch, fn) => function (...a) { const t = Date.now(); const r = fn.apply(this, a); const done = () => { const ms = Date.now() - t; if (ms > 40 && t - PERF_T0 < 10000 && PERF.slowIpc.length < 30) PERF.slowIpc.push([ch, t - PERF_T0, ms]); }; if (r && typeof r.then === 'function') r.then(done, done); else done(); return r; };
    ipcMain.handle = (ch, fn) => oh(ch, typeof fn === 'function' ? wrapT(ch, fn) : fn);
    ipcMain.on = (ch, fn) => oon(ch, typeof fn === 'function' ? wrapT(ch, fn) : fn);
    setTimeout(() => { ipcMain.handle = oh; ipcMain.on = oon; }, 10000);   // 只包启动期注册的
  } catch (e) { /* */ }
}
process.on('uncaughtException', e => log('uncaughtException', e));
process.on('unhandledRejection', e => log('unhandledRejection', e));

let win = null;
let rendererReady = false;
let pending = null;
let pendingPaths = null;

function fileEntry(p) {
  let size = 0;
  try { size = fs.statSync(p).size; } catch (e) {}
  return { path: p, name: path.basename(p), url: pathToFileURL(p).href, size };
}
function listDir(dir) {
  try {
    const out = [];
    for (const d of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!d.isFile()) continue;
      const p = path.join(dir, d.name);
      const ent = fileEntry(p);
      if (scanImg(d.name, ent.size)) out.push(ent);
    }
    return out;
  } catch (e) { return []; }
}
function walk(dir, out, depth) {
  if (depth > 6) return;
  let ents = [];
  try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return; }
  for (const d of ents) {
    const p = path.join(dir, d.name);
    if (d.isDirectory()) walk(p, out, depth + 1);
    else if (d.isFile()) { const ent = fileEntry(p); if (scanImg(d.name, ent.size)) out.push(ent); }
  }
}
// 传入的路径(文件或文件夹)解析为图片列表
function resolvePaths(paths) {
  paths = (paths || []).filter(Boolean);
  if (!paths.length) return null;
  const first = paths[0];
  let st = null;
  try { st = fs.statSync(first); } catch (e) { return null; }
  if (paths.length === 1 && st.isFile() && scanImg(first, st.size)) {
    // 单个图片: 加载所在文件夹并定位到这张
    const files = listDir(path.dirname(first));
    if (!files.length) files.push(fileEntry(first));
    return { files, open: first };
  }
  if (paths.length === 1 && st.isDirectory()) {
    const out = []; walk(first, out, 0);
    return { files: out, open: null };
  }
  const out = [];
  for (const p of paths) {
    try {
      const s = fs.statSync(p);
      if (s.isDirectory()) walk(p, out, 0);
      else if (s.isFile()) { const ent = fileEntry(p); if (scanImg(p, ent.size)) out.push(ent); }
    } catch (e) {}
  }
  return { files: out, open: out.length ? out[0].path : null };
}
// ---- 1.5.1: 异步分批扫描(不同步 stat、不阻塞主进程);首批立即显示,其余经 viewer:more 补全 ----
let scanTok = 0;
const entry0 = (p, extra) => Object.assign({ path: p, name: path.basename(p), url: pathToFileURL(p).href, size: -1 }, extra || {});
const sendWin = (ch, payload) => { try { if (win && !win.isDestroyed()) win.webContents.send(ch, payload); } catch (e) { /* ignore */ } };
async function walkAsync(dir, depth, tok, out, hook) {
  if (depth > 6 || tok !== scanTok) return;
  let ents; try { ents = await fs.promises.readdir(dir, { withFileTypes: true }); } catch (e) { return; }
  const subs = [];
  for (const d of ents) {
    if (d.isDirectory()) subs.push(path.join(dir, d.name));
    else if (d.isFile() && scanImg(d.name) && !(/_thumbnail\.(jpe?g|png)$/i.test(d.name) && /\.info$/i.test(dir))) out(entry0(path.join(dir, d.name)));
  }
  if (hook) hook();
  for (const s of subs) { if (tok !== scanTok) return; await walkAsync(s, depth + 1, tok, out, hook); }
}
// 打开路径(文件/文件夹/多个):第一批 viewer:open{partial:true},其余 viewer:more{append|replace}
async function openPathsAsync(paths) {
  paths = (paths || []).filter(Boolean); if (!paths.length) return null;
  const tok = ++scanTok; const t0 = Date.now();
  let first = null; try { first = await fs.promises.stat(paths[0]); } catch (e) { return null; }
  if (paths.length === 1 && first.isFile() && scanImg(paths[0], first.size)) {
    const res = { files: [entry0(paths[0], { size: first.size })], open: paths[0], tok, partial: true };
    deliverRes(res);
    let all = []; try { all = (await fs.promises.readdir(path.dirname(paths[0]), { withFileTypes: true })).filter(d => d.isFile() && scanImg(d.name)).map(d => entry0(path.join(path.dirname(paths[0]), d.name))); } catch (e) { /* 只有这一张 */ }
    if (tok === scanTok) sendWin('viewer:more', { tok, files: all, replace: true, done: true, ms: Date.now() - t0 });
    return res;
  }
  let sent = false, buf = [], lastFlush = Date.now(), total = 0;
  const flush = (done) => {
    if (!buf.length && !done) return;
    if (!sent) { if (!buf.length) { sendWin('viewer:more', { tok, files: [], append: true, done: true }); return; } sent = true; deliverRes({ files: buf, open: null, tok, partial: !done }); }
    else sendWin('viewer:more', { tok, files: buf, append: true, done: !!done, ms: Date.now() - t0 });
    total += buf.length; buf = []; lastFlush = Date.now();
  };
  const add = e => { buf.push(e); if (buf.length >= 600 || (!sent && buf.length >= 1 && Date.now() - lastFlush > 60)) flush(false); };
  for (const p of paths) {
    if (tok !== scanTok) return null;
    let st; try { st = await fs.promises.stat(p); } catch (e) { continue; }
    if (st.isDirectory()) await walkAsync(p, 0, tok, add, () => { if (!sent && buf.length) flush(false); });
    else if (st.isFile() && scanImg(p, st.size)) add(entry0(p, { size: st.size }));
  }
  if (tok === scanTok) flush(true);
  return null;
}
// 由素材库等直接给出文件条目(不再访问文件系统)
function deliverEntries(files, open) { const tok = ++scanTok; deliverRes({ files, open: open || null, tok, partial: false, ordered: true }); }
function deliverRes(res) {
  if (win && rendererReady) {
    sendWin('viewer:open', res);
    if (process.env.PEPO_NO_WINDOW !== '1') { if (!win.isVisible()) win.show(); if (win.isMinimized()) win.restore(); win.focus(); }
  } else pending = res;
}
function argPaths(argv) {
  // 不依赖 isPackaged: 跳过 argv[0],忽略以 - 开头的参数,只保留真实存在的路径
  // 1.5.1: 忽略 Pepo 自身目录(开发模式 `electron <appdir>` 会把应用目录当成要打开的文件夹,导致看图窗口自己弹出并显示 app.ico)、
  // 程序目录、用户数据目录与素材库内部目录(.info / .pepolib 内的 _thumbnail 等),只响应外部传入的真实路径
  const own = [__dirname, path.dirname(process.execPath), (() => { try { return app.getPath('userData'); } catch (e) { return ''; } })()].filter(Boolean).map(x => path.resolve(x).toLowerCase());
  return argv.slice(1).filter(a => {
    if (!a || a.startsWith('-') || !fs.existsSync(a)) return false;
    const r = path.resolve(a).toLowerCase();
    if (own.some(o => r === o || r.startsWith(o + path.sep))) return false;
    if (/[\\/][^\\/]+\.info[\\/][^\\/]*_thumbnail\.(jpe?g|png)$/i.test(r)) return false;
    return true;
  });
}
function deliver(res) {
  if (!res) return;
  if (win && rendererReady) {
    win.webContents.send('viewer:open', res);
    if (process.env.PEPO_NO_WINDOW !== '1') { if (!win.isVisible()) win.show(); if (win.isMinimized()) win.restore(); win.focus(); }
  } else pending = res;
}


// ================= AI 高清放大 (Real-ESRGAN ncnn vulkan) =================
function findUpscaler() {
  const exeName = process.platform === 'win32' ? 'realesrgan-ncnn-vulkan.exe' : 'realesrgan-ncnn-vulkan';
  const cands = [];
  if (process.env.REALESRGAN_DIR) cands.push(process.env.REALESRGAN_DIR);
  if (process.resourcesPath) cands.push(path.join(process.resourcesPath, 'realesrgan'));
  cands.push(path.join(__dirname, '..', 'realesrgan'), path.join(__dirname, 'realesrgan'));
  for (const dir of cands) {
    const exe = path.join(dir, exeName);
    if (fs.existsSync(exe) && fs.existsSync(path.join(dir, 'models'))) return { dir, exe, models: path.join(dir, 'models') };
  }
  return null;
}
let upJob = null;
function uniqueOut(dir, base, scale) {
  let n = 0, p;
  do { p = path.join(dir, base + '_x' + scale + (n ? '_' + (n + 1) : '') + '.png'); n++; } while (fs.existsSync(p) && n < 999);
  return p;
}
function explainUpscaleError(text, code) {
  const t = text || '';
  if (/vkCreateInstance failed|invalid gpu device|no vulkan|failed to load vulkan|vkEnumeratePhysicalDevices failed/i.test(t))
    return { msg: '没有找到可用的显卡或 Vulkan 驱动,无法进行 AI 放大。\n请先更新显卡驱动(NVIDIA / AMD / Intel 官网下载最新版;RTX 50 系列需要较新的驱动才支持 Vulkan),并确认显卡支持 Vulkan。\n也可以在放大窗口的"显卡"下拉框里换一个设备再试。', mem: false };
  if (/vkAllocateMemory failed|vkCreateBuffer failed|out of (device )?memory|alloc.*fail|bad_alloc/i.test(t))
    return { msg: '显存或内存不足。\n请勾选下面的"低显存模式"后重试,或改用 2x,或先缩小原图。', mem: true };
  if (/decode image .* failed|failed to (read|load|decode)|unsupported/i.test(t))
    return { msg: '放大程序无法读取这张图片(格式或内容异常)。', mem: false };
  return { msg: '放大失败(退出代码 ' + code + ')。\n如果反复出现,请把 %APPDATA%\\ImageViewer\\log.txt 发给开发者。', mem: true };
}
// 1.4.1 合规: 仅随包商业可用(BSD-3)的模型; UltraSharp(CC BY-NC-SA)与 NMKD Siax(非商业)已移除
const UP_MODELS = [
  { id: 'realesrgan-x4plus', label: '通用写实 x4plus(偏平滑)' },
  { id: 'realesr-general-x4v3', label: 'General x4v3(轻量快速)' },
  { id: 'realesrgan-x4plus-anime', label: '插画 / 动漫 x4plus-anime' }
];
function availableModels(u, withDl) {
  const have = UP_MODELS.filter(m => fs.existsSync(path.join(u.models, m.id + '.param')) && fs.existsSync(path.join(u.models, m.id + '.bin')));
  if (!withDl || !aiModels) return have;
  // K.72 1.5.16: 精简安装没带的放大模型也列出来,第一次用时从模型源下载
  return UP_MODELS.filter(m => have.includes(m) || (aiModels.UP_GROUP[m.id] && fs.existsSync(path.join(u.models, m.id + '.param'))))
    .map(m => have.includes(m) ? m : Object.assign({}, m, { label: m.label + '(首次使用下载约 ' + aiModels.GROUPS[aiModels.UP_GROUP[m.id]].mb + ' MB)', dl: true }));
}
let aiModels = null;   // K.72 lib/models.js 按需下载
function pickTile(opt) {
  const t = parseInt(opt.tile, 10);
  if (opt.lowMem) return 64;
  if (t >= 32) return t;
  const mp = (opt.w || 0) * (opt.h || 0) / 1e6;
  return mp >= 4 ? 200 : 0;   // 0 = 交给 ncnn 按显存自动选择;大图固定分块,带 10px 重叠预填充,避免接缝
}
// 运行一次 ncnn,返回 { code, errText }
function runNcnn(u, args, job, onPct) {
  return new Promise(resolve => {
    let errText = '', child;
    try { child = spawn(u.exe, args, { cwd: u.dir, windowsHide: true }); }
    catch (err) { log('spawn failed', err); return resolve({ code: -1, errText: String(err && err.message) }); }
    job.child = child;
    const onData = d => {
      const t = d.toString();
      errText = (errText + t).slice(-6000);
      const m = t.match(/(\d+(?:\.\d+)?)%/g);
      if (m) onPct(parseFloat(m[m.length - 1]));
    };
    child.stdout.on('data', onData); child.stderr.on('data', onData);
    child.on('error', err => { log('upscale child error', err); errText += '\n' + String(err && err.message); resolve({ code: -1, errText }); });
    child.on('close', c => resolve({ code: c, errText }));
  });
}
// 根因修复(1.4.0): 所有放大模型都是 x4 网络, 对它们传 -s 2 会得到内容错位/裁切的输出(只显示局部放大)。
// 因此始终以 -s 4 运行, 需要 2x 时再用 Lanczos3 精确缩小一半(与 Real-ESRGAN 官方 outscale=2 做法一致)。
const UP_MID_MAX_MP = 120;   // 2x 需要先生成 4x 中间图, 中间图上限(百万像素)
function downscalePngFile(file, factor) {
  const img = nativeImage.createFromPath(file);
  const sz = img.getSize();
  if (!sz.width || !sz.height) throw new Error('无法读取放大结果');
  const dw = Math.max(1, Math.round(sz.width / factor)), dh = Math.max(1, Math.round(sz.height / factor));
  const out = resample.resize(img.toBitmap(), sz.width, sz.height, dw, dh);
  const png = nativeImage.createFromBitmap(out, { width: dw, height: dh }).toPNG();
  fs.writeFileSync(file, png);
  return { w: dw, h: dh };
}
const isUpTmp = p => typeof p === 'string' && path.basename(p).startsWith('imgviewer-up-') && path.dirname(path.resolve(p)) === path.resolve(os.tmpdir());
let devCache = null;
async function getDevices(u, refresh) {
  if (!devCache || refresh) {
    devCache = await gpu.enumerate(u, log);
    log('vulkan recommended:', JSON.stringify(gpu.pickDevice(devCache)));
  }
  return devCache;
}
// 按 设备顺序 x 分块阶梯 依次尝试,直到成功。返回 { code, errText, dev, tile, tried }
async function runWithFallback(u, baseArgs, job, opt, onPct, onNote) {
  const devs = await getDevices(u, false);
  let chosen = opt.gpu === 'auto' || opt.gpu == null ? null : parseInt(opt.gpu, 10);
  if (chosen == null || !devs.some(d => d.index === chosen)) { const r = gpu.pickDevice(devs); chosen = r ? r.index : null; }
  const order = devs.length ? gpu.fallbackOrder(devs, chosen) : [null];
  const inMp = (opt.w || 0) * (opt.h || 0) / 1e6;
  const tried = [];
  let last = { code: -1, errText: '' };
  for (const dev of order) {
    let tile = opt.lowMem ? 64 : (parseInt(opt.tile, 10) >= 32 ? parseInt(opt.tile, 10) : gpu.defaultTile(dev, inMp));
    for (let attempt = 0; attempt < 4; attempt++) {
      if (job.cancelled) return Object.assign(last, { cancelled: true, tried });
      const args = baseArgs.slice();
      if (dev) args.push('-g', String(dev.index));
      if (tile) args.push('-t', String(tile));
      const label = dev ? ('[' + dev.index + ' ' + dev.name + ']') : '[默认设备]';
      log('upscale try', label, 'tile', tile || 'auto', args.join(' '));
      if (onNote) onNote('使用 ' + label + (tile ? ',分块 ' + tile : ''));
      const r = await runNcnn(u, args, job, onPct);
      last = { code: r.code, errText: r.errText, dev, tile };
      tried.push(label + ' tile=' + (tile || 'auto') + ' -> ' + r.code);
      if (r.code === 0) return Object.assign(last, { tried });
      if (job.cancelled) return Object.assign(last, { cancelled: true, tried });
      const ex = explainUpscaleError(r.errText, r.code);
      if (/decode image .* failed/i.test(r.errText || '')) return Object.assign(last, { tried });   // 图片本身的问题,换设备没用
      log('upscale attempt failed', label, 'code', r.code, 'tail:', (r.errText || '').slice(-400).replace(/\s+/g, ' '));
      if (ex.mem && attempt < 3) { const nt = gpu.smallerTile(tile); if (nt && nt !== tile) { tile = nt; continue; } }
      break;   // 驱动/设备问题或已无法再减小分块: 换下一个设备
    }
  }
  return Object.assign(last, { tried });
}
/* motion-K53 分块高清放大:有 sharp 时一律走子进程 upscale_tile.js(任意尺寸、2× 每块缩小、主进程不卡);没有才回退旧的整图流程 */
const UP_TILE_MAX_SIDE = 65000, UP_TILE_MAX_MP = 1200;   // 硬上限(PNG/内存安全);界面另有 16k 提醒
function tileUpOk() { try { return process.env.PEPO_UP_TILED !== '0' && !!U.dep('sharp', true) && fs.existsSync(path.join(__dirname, 'upscale_tile.js')); } catch (e) { return false; } }
async function runTiledUpscale(u, inFile, outFile, model, scale, job, opt, onPct, onNote) {
  const devs = await getDevices(u, false);
  let chosen = opt.gpu === 'auto' || opt.gpu == null ? null : parseInt(opt.gpu, 10);
  if (chosen == null || !devs.some(d => d.index === chosen)) { const r0 = gpu.pickDevice(devs); chosen = r0 ? r0.index : null; }
  const order = devs.length ? gpu.fallbackOrder(devs, chosen) : [];
  const low = process.env.PEPO_LOWSPEC_ON === '1', dev0 = order[0] || null;
  const tile = opt.lowMem ? 64 : (parseInt(opt.tile, 10) >= 32 ? parseInt(opt.tile, 10) : gpu.defaultTile(dev0, 2));
  const block = (low || opt.lowMem || !dev0 || dev0.kind !== 'discrete') ? 768 : 2048;
  const { fork } = require('child_process');
  const tmp = path.dirname(outFile);
  log('upscale tiled', JSON.stringify({ model, scale, block, tile, devs: order.map(d => d.index + ':' + d.name), w: opt.w, h: opt.h, low }));
  return new Promise(resolve => {
    let c, fin = false, last = null;
    const done = r => { if (fin) return; fin = true; job.child = null; job.onCancel = null; resolve(r); };
    try { c = fork(path.join(__dirname, 'upscale_tile.js'), [], { env: Object.assign({}, process.env, { ELECTRON_RUN_AS_NODE: '1' }), stdio: ['ignore', 'ignore', 'ignore', 'ipc'] }); }
    catch (e) { return done({ code: -1, errText: String(e && e.message || e), tried: [], tiled: true }); }
    job.child = c; job.onCancel = () => { try { c.send({ op: 'cancel' }); } catch (e) { /* */ } };
    try { const os2 = require('os'); os2.setPriority(c.pid, os2.constants.priority.PRIORITY_BELOW_NORMAL); } catch (e) { /* */ }
    c.on('message', m => {
      if (!m) return;
      if (m.ev === 'progress') { if (m.note && onNote) onNote(m.note); else if (onNote && m.n > 1) onNote('分块 ' + m.i + ' / ' + m.n); onPct(Math.max(0, Math.min(100, m.pct))); }
      else if (m.ev === 'done') { last = m; const d = order.find(x => x.index === m.dev) || dev0; log('upscale tiled done', JSON.stringify({ w: m.w, h: m.h, tiles: m.tiles, tile: m.tile, secs: m.secs, tried: m.tried })); try { c.disconnect(); } catch (e) { /* */ } done({ code: 0, errText: '', dev: d, tile: m.tile, tried: m.tried || [], tiled: true }); }
      else if (m.ev === 'error') { log('upscale tiled error', m.msg); done({ code: /cancelled/.test(m.msg) ? -9 : -1, errText: String(m.msg || ''), dev: dev0, tile, tried: [], tiled: true, cancelled: /cancelled/.test(m.msg) || job.cancelled }); }
    });
    c.on('exit', (code, sig) => done({ code: code || -1, errText: '分块放大进程退出(' + (sig || code) + ')', dev: dev0, tile, tried: [], tiled: true, cancelled: job.cancelled }));
    c.send({ op: 'run', input: inFile, output: outFile, exe: u.exe, dir: u.dir, models: u.models, model, scale, block, overlap: 24, devs: order.map(d => d.index), tile, tmp, lowSpec: low });
  });
}
function setupUpscaleIpc() {
  ipcMain.handle('upscale:check', async (e, refresh) => {
    const u = findUpscaler();
    if (!u) return { available: false, reason: '组件缺失(安装目录 resources\\realesrgan 不存在)' };
    const devs = await getDevices(u, !!refresh);
    const rec = gpu.pickDevice(devs);
    return { available: true, dir: u.dir, platform: process.platform, models: availableModels(u, true), devices: devs, recommended: rec ? rec.index : null,
      sec: { perMp: gpu.SEC_PER_MP, model: gpu.MODEL_FACTOR } };
  });
  ipcMain.on('upscale:cancel', () => {
    if (upJob && upJob.child) {
      upJob.cancelled = true;
      try { upJob.onCancel && upJob.onCancel(); } catch (e) { /* */ }
      log('upscale cancel requested');
      try {
        if (process.platform === 'win32') spawn('taskkill', ['/PID', String(upJob.child.pid), '/T', '/F']);
        else upJob.child.kill('SIGKILL');
      } catch (e) { log('cancel failed', e); }
    }
  });
  ipcMain.handle('upscale:start', async (e, opt) => {
    if (upJob) return { ok: false, message: '已有一个放大任务正在进行,请先等待或取消。' };
    const u = findUpscaler();
    if (!u) return { ok: false, message: '没有找到 AI 放大组件(realesrgan)。请重新安装本软件。' };
    const avail = availableModels(u, true).map(m => m.id);
    const model = avail.includes(opt.model) ? opt.model : ((availableModels(u)[0] || {}).id || 'realesr-general-x4v3');
    if (aiModels && aiModels.UP_GROUP[model] && !fs.existsSync(path.join(u.models, model + '.bin'))) {   // K.72 首次使用:先下载模型
      const r = await aiModels.ensure(aiModels.UP_GROUP[model], 'upscale');
      if (!r.ok) return { ok: false, message: r.err };
    }
    const scale = opt.scale === 2 ? 2 : 4;
    if (tileUpOk() && (Math.max(opt.w || 0, opt.h || 0) * scale > UP_TILE_MAX_SIDE || (opt.w || 0) * (opt.h || 0) * scale * scale > UP_TILE_MAX_MP * 1e6)) return { ok: false, message: '输出尺寸超出上限(单边 ' + UP_TILE_MAX_SIDE + ' 像素 / ' + UP_TILE_MAX_MP + ' 百万像素),请先裁剪或选择 2×。' };   // UP_TILE_MAX_SIDE ||
    if (!tileUpOk() && scale === 2 && (opt.w || 0) * (opt.h || 0) * 16 > UP_MID_MAX_MP * 1e6) return { ok: false, message: '2× 需要先生成 4× 的中间图,原图超过约 ' + Math.floor(UP_MID_MAX_MP / 16 * 10) / 10 + ' 百万像素时无法处理。请先缩小/裁剪原图。' };
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'imgviewer-up-'));
    const started = Date.now();
    const job = { cancelled: false, child: null };
    upJob = job;
    const cleanup = () => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e2) {} };
    try {
      const srcDir = path.dirname(opt.srcPath);
      try { fs.accessSync(srcDir, fs.constants.W_OK); }
      catch (e3) { cleanup(); upJob = null; return { ok: false, message: '原图所在文件夹没有写入权限,无法在旁边保存结果:\n' + srcDir }; }
      let inFile;
      const ext = path.extname(opt.srcPath).toLowerCase();
      if (!opt.bytes && ['.png', '.jpg', '.jpeg', '.webp'].includes(ext)) inFile = opt.srcPath;
      else { inFile = path.join(tmp, 'in.png'); fs.writeFileSync(inFile, Buffer.from(opt.bytes)); }
      const outTmp = path.join(tmp, 'out.png');
      const baseArgs = ['-i', inFile, '-o', outTmp, '-n', model, '-s', '4', '-m', u.models, '-f', 'png', '-v'];
      let lastPct = null, note = '';
      const iv = setInterval(() => {
        if (win && !win.isDestroyed()) win.webContents.send('upscale:progress', { pct: lastPct == null ? 0 : lastPct, elapsed: (Date.now() - started) / 1000, note: note || (lastPct == null ? '处理中…' : '') });
      }, 1000);
      const onP = p => { lastPct = p; if (win && !win.isDestroyed()) win.webContents.send('upscale:progress', { pct: p, elapsed: (Date.now() - started) / 1000, note }); };
      const r = tileUpOk() ? await runTiledUpscale(u, inFile, outTmp, model, scale, job, opt, onP, n => { note = n; }) : await runWithFallback(u, baseArgs, job, opt, onP, n => { note = n; lastPct = null; });   /* motion-K53 */
      clearInterval(iv);
      const code = r.code, errText = r.errText, tile = r.tile;
      if (r.cancelled) job.cancelled = true;
      log('upscale exit', code, 'device', r.dev ? r.dev.name : '-', 'tried:', JSON.stringify(r.tried), 'tail:', errText.slice(-800));
      if (job.cancelled) { cleanup(); upJob = null; return { ok: false, cancelled: true, message: '已取消。' }; }
      if (code !== 0 || !fs.existsSync(outTmp) || fs.statSync(outTmp).size < 100) {
        const ex = explainUpscaleError(errText, code);
        cleanup(); upJob = null;
        return { ok: false, message: ex.msg + (r.tried && r.tried.length > 1 ? '\n(已自动尝试:' + r.tried.join(';') + ')' : ''), suggestCpu: ex.mem };
      }
      if (scale === 2 && !r.tiled) {
        try { const d = downscalePngFile(outTmp, 2); log('upscale downscale 4x->2x', d.w + 'x' + d.h); }
        catch (e4) { cleanup(); upJob = null; return { ok: false, message: '放大完成但缩小到 2× 失败:' + (e4 && e4.message || e4) }; }
      }
      const seconds = (Date.now() - started) / 1000;
      if (opt.deferSave) {   // 交给界面做后处理(纹理保留/锐化),稍后调用 upscale:finalize 保存
        upJob = null;
        return { ok: true, deferred: true, aiPath: outTmp, tmpDir: tmp, seconds, tile, device: r.dev ? r.dev.name : '' };
      }
      const base = path.basename(opt.srcName || opt.srcPath, path.extname(opt.srcName || opt.srcPath));
      const finalPath = uniqueOut(srcDir, base, scale);
      fs.copyFileSync(outTmp, finalPath);
      const entry = fileEntry(finalPath);
      cleanup(); upJob = null;
      log('upscale done', finalPath, entry.size);
      return { ok: true, entry, seconds, tile, device: r.dev ? r.dev.name : '' };
    } catch (err) {
      log('upscale error', err);
      cleanup(); upJob = null;
      return { ok: false, message: '放大失败:' + (err && err.message || err) };
    }
  });
  // 保存后处理结果(bytes 为空时保存 AI 原始输出),并清理临时目录
  ipcMain.handle('upscale:finalize', (e, o) => {
    try {
      if (!isUpTmp(o.tmpDir)) return { ok: false, message: '临时目录无效' };
      const srcDir = path.dirname(o.srcPath);
      const base = path.basename(o.srcName || o.srcPath, path.extname(o.srcName || o.srcPath));
      const finalPath = uniqueOut(srcDir, base, o.scale === 2 ? 2 : 4);
      if (o.bytes) fs.writeFileSync(finalPath, Buffer.from(o.bytes));
      else fs.copyFileSync(path.join(o.tmpDir, 'out.png'), finalPath);
      try { fs.rmSync(o.tmpDir, { recursive: true, force: true }); } catch (e2) {}
      const entry = fileEntry(finalPath);
      log('upscale finalize', finalPath, entry.size, o.bytes ? '(post)' : '(raw)');
      return { ok: true, entry };
    } catch (err) { log('finalize error', err); return { ok: false, message: '保存失败:' + (err && err.message || err) }; }
  });
  ipcMain.handle('upscale:discard', (e, tmpDir) => { if (isUpTmp(tmpDir)) { try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (e2) {} } return true; });
  // 局部试放大:对一小块依次跑多个模型,返回每个模型的原始 PNG 结果
  ipcMain.handle('upscale:trial', async (e, opt) => {
    if (upJob) return { ok: false, message: '已有一个放大任务正在进行,请先等待或取消。' };
    const u = findUpscaler();
    if (!u) return { ok: false, message: '没有找到 AI 放大组件(realesrgan)。' };
    const avail = availableModels(u).map(m => m.id);
    const models = (opt.models || []).filter(m => avail.includes(m)).slice(0, 6);
    if (!models.length) return { ok: false, message: '没有选择可用的模型。' };
    const scale = opt.scale === 2 ? 2 : 4;
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'imgviewer-up-'));
    const job = { cancelled: false, child: null };
    upJob = job;
    const out = [];
    try {
      const inFile = path.join(tmp, 'crop.png');
      fs.writeFileSync(inFile, Buffer.from(opt.bytes));
      for (let i = 0; i < models.length; i++) {
        if (job.cancelled) break;
        const t0 = Date.now(), outF = path.join(tmp, 'o' + i + '.png');
        if (win && !win.isDestroyed()) win.webContents.send('upscale:trialProgress', { i, n: models.length, model: models[i] });
        const args = ['-i', inFile, '-o', outF, '-n', models[i], '-s', '4', '-m', u.models, '-f', 'png'];
        const r = await runWithFallback(u, args, job, { gpu: opt.gpu, lowMem: opt.lowMem, tile: 0, w: opt.w || 128, h: opt.h || 128 }, () => {}, null);
        if (job.cancelled) break;
        if (r.code === 0 && fs.existsSync(outF) && scale === 2) { try { downscalePngFile(outF, 2); } catch (e4) { r.code = -2; } }
        if (r.code === 0 && fs.existsSync(outF)) out.push({ model: models[i], ok: true, seconds: (Date.now() - t0) / 1000, device: r.dev ? r.dev.name : '', bytes: fs.readFileSync(outF) });
        else { const ex = explainUpscaleError(r.errText, r.code); out.push({ model: models[i], ok: false, message: ex.msg }); if (/显卡|Vulkan/.test(ex.msg)) break; }
      }
      try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e2) {}
      upJob = null;
      if (job.cancelled) return { ok: false, cancelled: true, message: '已取消。' };
      return { ok: true, results: out };
    } catch (err) {
      try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e2) {}
      upJob = null;
      return { ok: false, message: '试放大失败:' + (err && err.message || err) };
    }
  });
}


// ================= 离线 AI: 去除产品 / 抠图 (onnxruntime-node, DirectML / CPU) =================
function uniqueSuffix(dir, base, suffix) {
  let n = 0, p;
  do { p = path.join(dir, base + suffix + (n ? '_' + (n + 1) : '') + '.png'); n++; } while (fs.existsSync(p) && n < 999);
  return p;
}
function setupAiIpc() {
  ipcMain.handle('ai:status', async (e, refresh) => {
    let st; try { st = await ai.status(); } catch (err) { st = { ok: false, error: String(err && err.message || err), modelDir: null, models: {} }; }
    // K.72 1.5.16: 没装的模型标成「可用(首次使用时下载)」,真正运行前 ai:run 会先下载
    try {
      if (aiModels) {
        st.dl = {};
        for (const k of Object.keys(aiModels.KIND_GROUP)) { const g = aiModels.KIND_GROUP[k]; if (aiModels.missing(g).length) { st.dl[k] = aiModels.GROUPS[g].mb; st.models = Object.assign({}, st.models, { [k]: true }); } }
        if (!st.modelDir) st.modelDir = path.join(process.resourcesPath, 'aimodels');
        if (st.dl.segment_hq && !st.hqName) { st.hqName = 'birefnet-lite.onnx'; st.hqSize = 1024; }
      }
    } catch (err) { log('ai status dl', err && err.message); }
    let probe = null;
    try { if (st.ok && st.modelDir) probe = await ai.probeDevices(log, !!refresh); } catch (err) { log('ai probe error', err); }
    return Object.assign({ platform: process.platform }, st, { probe });
  });
  ipcMain.handle('ai:run', async (e, o) => {
    try {
      if (!['segment', 'segment_hq', 'inpaint'].includes(o.kind)) return { ok: false, message: '未知任务' };
      if (aiModels && aiModels.missing(aiModels.KIND_GROUP[o.kind]).length) {   // K.72 首次使用:先下载模型(进度在右下角)
        const d = await aiModels.ensure(aiModels.KIND_GROUP[o.kind], 'ai:' + o.kind);
        if (!d.ok) return { ok: false, message: d.err, dlFailed: true };
      }
      const inputs = {};
      for (const k of Object.keys(o.inputs || {})) {
        const v = o.inputs[k];
        const buf = v.data instanceof ArrayBuffer ? v.data : v.data.buffer.slice(v.data.byteOffset, v.data.byteOffset + v.data.byteLength);
        inputs[k] = { data: new Float32Array(buf), dims: v.dims };
      }
      const r = await ai.runModel(o.kind, inputs, o.pref == null ? 'auto' : String(o.pref), log);
      const out = new Float32Array(r.data.length); out.set(r.data);
      return { ok: true, data: out, dims: Array.from(r.dims), provider: r.provider, ms: r.ms, fallbackReason: r.fallbackReason || '', tried: r.tried || [] };
    } catch (err) {
      log('ai run error', err && err.stack || err);
      return { ok: false, message: 'AI 处理失败:' + (err && err.message || err) };
    }
  });
  ipcMain.handle('ai:save', (e, o) => {
    try {
      if (!o.srcPath || !o.bytes) return { ok: false, message: '缺少参数' };
      const suffix = o.suffix === '_cutout' ? '_cutout' : '_clean';
      const srcDir = path.dirname(o.srcPath);
      try { fs.accessSync(srcDir, fs.constants.W_OK); } catch (e3) { return { ok: false, message: '原图所在文件夹没有写入权限,无法在旁边保存结果:\n' + srcDir }; }
      const base = path.basename(o.srcName || o.srcPath, path.extname(o.srcName || o.srcPath));
      const finalPath = uniqueSuffix(srcDir, base, suffix);
      fs.writeFileSync(finalPath, Buffer.from(o.bytes));
      const entry = fileEntry(finalPath);
      log('ai save', finalPath, entry.size);
      return { ok: true, entry };
    } catch (err) { log('ai save error', err); return { ok: false, message: '保存失败:' + (err && err.message || err) }; }
  });
}

/* 1.5.2b-dwm */
// 1.5.2b: Windows 标题栏/窗口边框统一成工具栏颜色。系统开了「在标题栏和窗口边框上显示强调色」时,Electron 会在每次
// 激活时把 DWM 标题栏/边框设成亮蓝(用户 1.5.2a 截图)。① win.setAccentColor(工具栏色) 让 Electron 自己把
// CAPTION/BORDER 设成 #1e1e1e/#fff(Win11);② 隐藏 PowerShell 调 dwmapi 只补 TEXT_COLOR 与深色标题栏(按钮/文字可读;
// Win10 17763+ 只有深色标题栏)。异步,不阻塞启动。PEPO_NO_DWM=1 全部关闭。
// 1.5.2d: 默认关闭 Windows/Linux titleBarOverlay(WCO)+hidden titleBar,改用系统原生标题栏。
// 原因:WCO 原生系统按钮叠在网页工具栏右侧,分数 DPI(尤其 150%)下 -webkit-app-region:drag 热区/取整偏差会盖住
// 「工具/更多」,动态留白(1.5.2c)仍不够;用户也宁可放弃半透明合一、要统一可点的深色原生栏。
// 仅当 PEPO_WCO=1 才开启叠层标题栏。PEPO_NATIVE_FRAME=1 语义保留(=默认:原生标题栏,即使误设了 PEPO_WCO=1 也强制关)。
const WCO_ON = (process.platform === 'win32' || process.platform === 'linux') && process.env.PEPO_WCO === '1' && process.env.PEPO_NATIVE_FRAME !== '1';
const dwmState = { last: '', busy: false, next: null, accent: '' };
function hexRgb(c) { const m = /^#([0-9a-f]{6})$/i.exec(String(c || '')); if (!m) return null; const n = parseInt(m[1], 16); return [(n >> 16) & 255, (n >> 8) & 255, n & 255]; }
function colorRef(rgb) { return rgb[0] | (rgb[1] << 8) | (rgb[2] << 16); }   // COLORREF = 0x00BBGGRR
function dwmPlan(color, text) {
  const c = hexRgb(color) || [30, 30, 30]; const dark = (0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]) < 128;
  const t = hexRgb(text) || (dark ? [245, 245, 247] : [29, 29, 31]);
  let build = 0; try { build = +String(require('os').release()).split('.')[2] || 0; } catch (_) { /* */ }
  const attrs = [];
  if (build >= 17763) attrs.push([build >= 18985 ? 20 : 19, dark ? 1 : 0]);   // DWMWA_USE_IMMERSIVE_DARK_MODE
  if (build >= 22000) attrs.push([36, colorRef(t)]);   // TEXT_COLOR(CAPTION/BORDER 由 Electron setAccentColor 管,外部设了会被它在激活时覆盖)
  return { dark, build, attrs };
}
function dwmScript(hwnd, attrs) {
  return "$ErrorActionPreference='Stop';Add-Type -TypeDefinition 'using System;using System.Runtime.InteropServices;public static class PepoDwm{[DllImport(\"dwmapi.dll\")]public static extern int DwmSetWindowAttribute(IntPtr h,int a,ref int v,int s);}';" +
    '$h=[IntPtr][Int64]' + hwnd + ';$r=@();' +
    attrs.map(([a, v]) => '$v=[int]' + v + ';$r+=[PepoDwm]::DwmSetWindowAttribute($h,' + a + ',[ref]$v,4);').join('') + "$r -join ','";
}
function applyAccent(w, color) {
  if (process.platform !== 'win32' || process.env.PEPO_NO_DWM === '1' || !w || w.isDestroyed() || typeof w.setAccentColor !== 'function' || !hexRgb(color)) return;
  try { if (dwmState.accent !== color) { w.setAccentColor(color); dwmState.accent = color; log('accent', color); } } catch (err) { log('accent', err && err.message); }
}
function applyDwm(w, color, text) {
  applyAccent(w, color);
  if (process.platform !== 'win32' || process.env.PEPO_NO_DWM === '1' || !w || w.isDestroyed()) return;
  try {
    const plan = dwmPlan(color, text); if (!plan.attrs.length) return;
    const buf = w.getNativeWindowHandle(); const hwnd = buf.length >= 8 ? buf.readBigUInt64LE(0).toString() : String(buf.readUInt32LE(0));
    const key = hwnd + '|' + JSON.stringify(plan.attrs); if (key === dwmState.last) return;
    if (dwmState.busy) { dwmState.next = [w, color, text]; return; }
    dwmState.busy = true; dwmState.last = key; const t0 = Date.now();
    const done = (err) => { if (err) dwmState.last = ''; dwmState.busy = false; const n = dwmState.next; dwmState.next = null; if (n) applyDwm(...n); };
    // 1.5.2s: 先走常驻原生助手（pepo_snapdetect.exe dwm，~1 ms）。以前每次 execFile('powershell.exe') 在本机让主线程卡 0.7–1.2 s
    //（启动时 2 次 = 主窗口晚出 1 s+，页面加载完又卡一次）。助手不可用时才回退 PowerShell，并推迟到启动 4 s 后。
    const sh = libHostApi && libHostApi.snipHost;
    if (sh && typeof sh.dwm === 'function' && process.env.PEPO_DWM_PS !== '1') {
      sh.dwm(hwnd, plan.attrs).then(r => {
        if (r) { log('dwm', 'helper', 'dark=' + plan.dark, 'attrs=' + plan.attrs.map(a => a[0]).join('/'), 'hr=' + r.hr.join(','), (Date.now() - t0) + 'ms'); done(false); }
        else { dwmState.busy = false; dwmState.last = ''; dwmPs(w, plan, hwnd, key); }
      }, () => { dwmState.busy = false; dwmState.last = ''; dwmPs(w, plan, hwnd, key); });
      return;
    }
    dwmState.busy = false; dwmState.last = '';
    dwmPs(w, plan, hwnd, key);
  } catch (err) { dwmState.busy = false; log('dwm', err && err.message); }
}
function dwmPs(w, plan, hwnd, key) {
  const wait = Math.max(0, 4000 - (Date.now() - PERF_T0));
  if (wait > 0) { setTimeout(() => { if (w && !w.isDestroyed() && dwmState.last !== key) dwmPs(w, plan, hwnd, key); }, wait); return; }
  if (dwmState.busy) return;
  try {
    dwmState.busy = true; dwmState.last = key; const t0 = Date.now();
    const enc = Buffer.from(dwmScript(hwnd, plan.attrs), 'utf16le').toString('base64');
    require('child_process').execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-EncodedCommand', enc], { windowsHide: true, timeout: 20000 }, (err, so, se) => {
      log('dwm', 'build=' + plan.build, 'dark=' + plan.dark, 'attrs=' + plan.attrs.map(a => a[0]).join('/'), 'hr=' + String(so || '').trim(), err ? 'err=' + (err.message || err) : '', String(se || '').trim().slice(0, 200), (Date.now() - t0) + 'ms');
      if (err) dwmState.last = '';
      dwmState.busy = false; const n = dwmState.next; dwmState.next = null; if (n) applyDwm(...n);
    });
  } catch (err) { dwmState.busy = false; log('dwm', err && err.message); }
}
ipcMain.on('win:overlay', (e, o) => {
  try { if (!win || !o) return; const ok = c => typeof c === 'string' && /^#[0-9a-f]{6}$/i.test(c);
    applyDwm(win, ok(o.color) ? o.color : null, ok(o.symbolColor) ? o.symbolColor : null);
    if (!WCO_ON || typeof win.setTitleBarOverlay !== 'function') return;
    const opt = {}; if (ok(o.color)) opt.color = o.color; if (ok(o.symbolColor)) opt.symbolColor = o.symbolColor; if (o.height > 20 && o.height < 120) opt.height = Math.round(o.height);
    win.setTitleBarOverlay(opt); } catch (err) { log('overlay', err && err.message); }
});
// 显示主窗口(托盘「打开 Pepo」/ 再次启动 Pepo);窗口已被销毁时重建
function showMain() {
  if (process.env.PEPO_NO_WINDOW === '1') return;
  try {
    if (!win || win.isDestroyed()) { if (typeof global.__pepoCreateWindow === 'function') { global.__pepoForceShow = true; global.__pepoCreateWindow(); } return; }
    if (!win.isVisible()) win.show();
    closeSplash(120);
    if (win.isMinimized()) win.restore();
    win.focus();
  } catch (e) { log('showMain', e && e.message); }
}
// ---- 1.5.2s 启动闪屏（Pepo 熊）：app ready 后立刻显示（原生窗口 + 深色底，几十毫秒内可见），主窗口首帧画好后关闭 ----
let splash = null;
function openSplash() {
  if (splash || process.env.PEPO_NO_WINDOW === '1' || process.env.PEPO_SPLASH === '0' || START_HIDDEN) return;
  try {
    const { screen } = require('electron');
    const wa = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea;
    const W = 380, H = 300;
    splash = new BrowserWindow({
      width: W, height: H, x: Math.round(wa.x + (wa.width - W) / 2), y: Math.round(wa.y + (wa.height - H) / 2),
      frame: false, resizable: false, movable: true, minimizable: false, maximizable: false, fullscreenable: false,
      skipTaskbar: false, show: true, backgroundColor: '#1c1c1f', title: 'Pepo', icon: path.join(__dirname, 'app.ico'),
      webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false },
    });
    perfMark('splashShown');
    splash.on('closed', () => { splash = null; });
    splash.loadFile(path.join(__dirname, 'ui', 'splash', 'splash.html')).catch(() => {});
    splash.webContents.once('did-finish-load', () => perfMark('splashPainted'));
    setTimeout(() => closeSplash(0), 15000);   // 兜底
  } catch (e) { log('splash', e && e.message); splash = null; }
}
function closeSplash(delay) {
  const s = splash; if (!s) return;
  setTimeout(() => { try { if (!s.isDestroyed()) s.destroy(); } catch (e) { /* */ } }, delay || 0);
}
function quitApp() { appQuitting = true; try { trayHost && trayHost.destroy(); } catch (e) { /* */ } app.quit(); }
const gotLock = (AS_CLI || ASSOC_CLI) ? false : app.requestSingleInstanceLock({ hidden: START_HIDDEN, noWindow: process.env.PEPO_NO_WINDOW === '1', quit: QUIT_REQ });
if (AS_CLI) {
  // 部署/验证:只处理开机自启,输出 JSON 后退出
  app.whenReady().then(() => {
    let out;
    try {
      const as = require('./lib/tray_host').createAutoStart(app, log);
      if (AS_CLI === 'on' || AS_CLI === 'off') as.set(AS_CLI === 'on');
      const st = as.state();
      out = { ok: true, mode: AS_CLI, name: as.NAME, exe: process.execPath, args: as.ARGS, registered: st.registered, on: st.on, pathOk: st.pathOk, raw: st.raw };
    } catch (e) { out = { ok: false, error: String(e && e.message || e) }; }
    const s = JSON.stringify(out);
    try { process.stdout.write(s + '\n'); } catch (e) { /* */ }
    try { if (process.env.PEPO_AS_OUT) fs.writeFileSync(process.env.PEPO_AS_OUT, s, 'utf8'); } catch (e) { /* */ }
    app.exit(0);
  });
} else if (ASSOC_CLI) {
  app.whenReady().then(async () => {
    let out;
    try { out = Object.assign({ ok: true }, await require('./lib/file_assoc').cli({ app, shell, log }, ASSOC_CLI, process.argv)); }
    catch (e) { out = { ok: false, mode: ASSOC_CLI, error: String(e && e.message || e) }; }
    const s = JSON.stringify(out);
    try { process.stdout.write(s + '\n'); } catch (e) { /* */ }
    try { if (process.env.PEPO_ASSOC_OUT) fs.writeFileSync(process.env.PEPO_ASSOC_OUT, s, 'utf8'); } catch (e) { /* */ }
    app.exit(out.ok ? 0 : 1);
  });
} else if (!gotLock || QUIT_REQ) {
  app.quit();
} else {
  app.on('second-instance', (e, argv, cwd, extra) => {
    if ((extra && extra.quit) || (argv || []).includes('--pepo-quit')) { log('quit requested (--pepo-quit)'); quitApp(); return; }   // K.61
    const ap = argPaths(argv); log('second-instance', JSON.stringify(ap.slice(0, 3)), JSON.stringify(extra || {}));
    if (ap.length) { if (!(extra && extra.noWindow)) showMain(); closeLibraryForOpen(); openPathsAsync(ap).catch(err => log('open failed', err)); return; }
    // 1.5.2k: 托盘常驻时再次启动 Pepo = 显示主窗口(开机自启的 --hidden / 测试实例不弹窗)
    if (extra && (extra.hidden || extra.noWindow)) return;
    showMain();
  });
  app.on('before-quit', () => { appQuitting = true; });
  // 1.5.2t: 从资源管理器双击 / 「打开方式」打开图片时,素材库若开着会盖住看图器 → 先收起素材库(只隐藏,状态保留)
  function closeLibraryForOpen() {
    try { if (win && !win.isDestroyed() && rendererReady) win.webContents.executeJavaScript('try{var L=window.PepoLibraryUI;if(L&&L.isOpen&&L.isOpen())L.close();}catch(e){}', true).catch(() => {}); } catch (e) { /* */ }
  }
  // 1.5.2t: 默认看图程序(注册 ProgID/Capabilities + 打开系统「默认应用」页);托盘 / 设置页经 defapp:* 调用
  try { fileAssoc = require('./lib/file_assoc').create({ app, shell, log }); fileAssoc.setupIpc(ipcMain); app.pepoDefaultApp = fileAssoc; } catch (e) { log('file_assoc init failed', e && e.stack || e); fileAssoc = null; }

  ipcMain.on('viewer:ready', () => {
    rendererReady = true;
    perfMark('viewerReady');
    if (!PERF._logged) { PERF._logged = 1; setTimeout(() => { const o = Object.assign({}, PERF); delete o._logged; log('startup perf', JSON.stringify(o)); }, 4000); }
    if (pending) { win.webContents.send('viewer:open', pending); pending = null; }
    if (pendingPaths) { const pp = pendingPaths; pendingPaths = null; openPathsAsync(pp).catch(err => log('open failed', err)); }
  });
  ipcMain.handle('viewer:resolve', async (e, paths) => {
    // 异步:首批作为返回值,其余经 viewer:more 补全(返回值带 tok)
    paths = (paths || []).filter(Boolean); if (!paths.length) return null;
    const tok = ++scanTok; const t0 = Date.now(); let st; try { st = await fs.promises.stat(paths[0]); } catch (err) { return null; }
    if (paths.length === 1 && st.isFile() && scanImg(paths[0], st.size)) {
      setImmediate(async () => { let all = []; try { const dd = path.dirname(paths[0]); all = (await fs.promises.readdir(dd, { withFileTypes: true })).filter(d => d.isFile() && scanImg(d.name)).map(d => entry0(path.join(dd, d.name))); } catch (e2) {} if (tok === scanTok) sendWin('viewer:more', { tok, files: all, replace: true, done: true, ms: Date.now() - t0 }); });
      return { files: [entry0(paths[0], { size: st.size })], open: paths[0], tok, partial: true };
    }
    const out = []; let firstBatch = null, resolveFirst; const fp = new Promise(r => { resolveFirst = r; });
    let buf = [], sent = false;
    const flush = done => { if (!sent) { sent = true; resolveFirst({ files: buf, open: buf.length ? null : null, tok, partial: !done }); } else if (buf.length || done) sendWin('viewer:more', { tok, files: buf, append: true, done: !!done, ms: Date.now() - t0 }); buf = []; };
    (async () => {
      const add = en => { buf.push(en); if (sent && buf.length >= 600) flush(false); };
      for (const p of paths) { if (tok !== scanTok) return; let s2; try { s2 = await fs.promises.stat(p); } catch (e2) { continue; } if (s2.isDirectory()) { await walkAsync(p, 0, tok, add, () => { if (!sent && buf.length) flush(false); }); } else if (s2.isFile() && scanImg(p, s2.size)) add(entry0(p, { size: s2.size })); }
      if (tok === scanTok) flush(true);
    })().catch(() => resolveFirst({ files: [], open: null, tok }));
    return fp;
  });
  ipcMain.handle('viewer:openFolder', async () => {
    try { const r = await dialog.showOpenDialog(win, { title: '打开文件夹', properties: ['openDirectory'] }); if (r.canceled || !r.filePaths.length) return false; openPathsAsync([r.filePaths[0]]).catch(err => log('open folder failed', err)); return true; } catch (e2) { log('openFolder', e2); return false; }
  });
  ipcMain.handle('viewer:fileSizes', async (e, ps) => { const out = []; for (const p of (ps || []).slice(0, 50)) { try { out.push((await fs.promises.stat(p)).size); } catch (e2) { out.push(-1); } } return out; });
  ipcMain.handle('viewer:licenses', async () => { try { const f = path.join(__dirname, 'THIRD_PARTY_LICENSES.txt'); if (fs.existsSync(f)) { const r = await shell.openPath(f); return r === ''; } } catch (e2) {} return false; });
  /* motion-K51 视频帧设为封面:先写到系统临时目录(1 小时后清理),再交给 setCustomThumb */
  ipcMain.handle('video:tmpFrame', (e, o) => { try { const d = path.join(app.getPath('temp'), 'pepo_frames'); fs.mkdirSync(d, { recursive: true }); try { for (const f of fs.readdirSync(d)) { const q = path.join(d, f); try { if (Date.now() - fs.statSync(q).mtimeMs > 3600e3) fs.unlinkSync(q); } catch (x) {} } } catch (x) {} const q = path.join(d, 'frame_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8) + '.png'); fs.writeFileSync(q, Buffer.from((o && o.bytes) || [])); return { ok: true, path: q }; } catch (err) { log('video tmpFrame error', err); return { ok: false, message: String(err && err.message || err) }; } });
  /* K.61 看图缩略图条 / 主图拖出为真实文件(可多选):只接受存在的本地文件,图标优先用界面传来的缩略图 */
  /* K.65 复制为文件(CF_HDROP + 位图),微信/飞书/PS/资源管理器 Ctrl+V 都能粘 */
  let k65clip = null; const k65c = () => k65clip || (k65clip = require('./lib/clip_files').create({ clipboard, nativeImage, log }));
  ipcMain.handle('viewer:copyFiles', async (e, o) => { try { const png = o && typeof o.png === 'string' && o.png.startsWith('data:image/png;base64,') ? Buffer.from(o.png.slice(22), 'base64') : null; const r = await k65c().write({ paths: [].concat((o && o.paths) || []), pngBuf: png }); return Object.assign({ ok: true }, r); } catch (err) { log('copyFiles failed', err && err.message); return { ok: false, message: String(err && err.message || err) }; } });
  let k65drag = 0;
  /* K.66 拖放落点是管理员权限窗口(UIPI 拦截)→ 自动复制 + 提示 */
  function k66AfterDrag(sender, paths, thumb, pngBuf) {
    try {
      const { screen } = require('electron'); let pt = screen.getCursorScreenPoint(); try { if (screen.dipToScreenPoint) pt = screen.dipToScreenPoint(pt); } catch (x) { /* */ }
      require('./lib/drop_probe').afterDrag({ pt, paths, thumb, pngBuf, clip: require('./lib/clip_files').create({ clipboard, nativeImage, log }), ownPid: process.pid, log,
        notify: r => { try { if (!sender.isDestroyed()) sender.send('pepo:dropBlocked', r); } catch (x) { /* */ } } }).catch(() => {});
    } catch (e) { log('k66 afterDrag', e && e.message); }
  }
  ipcMain.on('viewer:startDrag', (e, o) => {
    try {
      if (Date.now() - k65drag < 400) return; /* K.65 同一手势只发起一次系统拖拽 */
      const ps = [].concat((o && o.paths) || []).filter(p => typeof p === 'string' && p && path.isAbsolute(p)).filter(p => { try { return fs.statSync(p).isFile(); } catch (x) { return false; } }).slice(0, 500);
      if (!ps.length) return;
      let icon = null;
      if (o && typeof o.icon === 'string' && o.icon.startsWith('data:image/png;base64,') && o.icon.length < 4e6) { try { icon = nativeImage.createFromDataURL(o.icon); } catch (x) { icon = null; } }
      if ((!icon || icon.isEmpty()) && /\.(png|jpe?g)$/i.test(ps[0])) { try { const st = fs.statSync(ps[0]); if (st.size < 30e6) icon = nativeImage.createFromPath(ps[0]); } catch (x) { icon = null; } }
      if (!icon || icon.isEmpty()) icon = nativeImage.createFromPath(path.join(__dirname, 'app.ico'));
      if (!icon.isEmpty()) { const z = icon.getSize(); if (z.width > 128 || z.height > 128) icon = icon.resize(z.width >= z.height ? { width: 128 } : { height: 128 }); }
      if (icon.isEmpty()) icon = nativeImage.createFromDataURL('data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAGklEQVR42mP8/5+hnoEIwDiqYVTDqIbBpwEAWqIP8Z1Xh2YAAAAASUVORK5CYII=');
      k65drag = Date.now();
      try { e.sender.startDrag(ps.length > 1 ? { file: ps[0], files: ps, icon } : { file: ps[0], icon }); } finally { k65drag = Date.now(); try { e.sender.send('pepo:dragDone'); } catch (x) { /* */ } }
      log('viewer startDrag', ps.length, ps[0]);
      k66AfterDrag(e.sender, ps, null, null);
    } catch (err) { log('viewer startDrag failed', err && err.message); try { e.sender.send('pepo:dragDone'); } catch (x) { /* */ } }
  });
  ipcMain.handle('viewer:reveal', (e, p) => { try { if (typeof p === 'string' && p && fs.existsSync(p)) { shell.showItemInFolder(p); return true; } } catch (e2) {} return false; });
  // 1.5.2a: 看图「删除」= 移到系统回收站(只接受存在的本地文件)
  ipcMain.handle('viewer:trash', async (e, p) => { try { if (typeof p !== 'string' || !p || !path.isAbsolute(p)) return { ok: false, message: '路径无效' }; const st = await fs.promises.stat(p).catch(() => null); if (!st || !st.isFile()) return { ok: false, message: '文件不存在或已被移走' }; await shell.trashItem(p); return { ok: true }; } catch (err) { log('trash', err && err.message); return { ok: false, message: (err && err.message) || String(err) }; } });
  // 1.5.1: 异步读取,不阻塞主进程(171MB PSD 以前 readFileSync 会冻结整个应用)
  ipcMain.handle('viewer:readFile', async (e, p, max) => {
    let fh = null;
    try {
      fh = await fs.promises.open(p, 'r');
      const size = max ? Math.min(max, (await fh.stat()).size) : (await fh.stat()).size;
      const buf = Buffer.allocUnsafe(size);
      let off = 0;
      while (off < size) { const r = await fh.read(buf, off, Math.min(size - off, 8 * 1024 * 1024), off); if (!r.bytesRead) break; off += r.bytesRead; }
      return off === size ? buf : buf.subarray(0, off);
    } catch (err) { log('readFile failed', p, err); throw err; }
    finally { if (fh) await fh.close().catch(() => {}); }
  });
  /* K.72 AI 模型按需下载(精简安装包) */
  try { aiModels = require('./lib/models').init({ app, ipcMain, log, BrowserWindow }); } catch (e) { log('models init failed', e && e.stack || e); }
  setupUpscaleIpc();
  try { require('./lib/hq_resize').setup(ipcMain, { dialog, getWin: () => win, log, fileEntry }); } catch (e) { log('hq_resize setup failed', e && e.stack || e); }   /* motion-K53 */
  try { require('./lib/pdfedit_host').setup(ipcMain, { dialog, getWin: () => win, log }); } catch (e) { log('pdfedit setup failed', e && e.stack || e); }   /* K.78 PDF 编辑 */
  try { require('./lib/pepotool_host').setup(ipcMain, { app, dialog, shell, getWin: () => win, log }); } catch (e) { log('pepotool setup failed', e && e.stack || e); }   /* K.79 转换 / 工具箱 */
  setupAiIpc();
  keyshot.setup(ipcMain);
  try { require('./psdfast').setup(ipcMain, { app, log }); } catch (e) { log('psdfast setup failed', e && e.stack || e); } /* psdfast-K40 */
  try { sendTo.setup(ipcMain, { shell, log }); } catch (e) { log('sendto setup failed', e && e.stack || e); }
  fsops.setup(ipcMain, { dialog, getWin: () => win, log, isImg });
  ipcMain.on('viewer:log', (e, ...a) => log('renderer', ...a));
  // 1.5.0: 素材库 + 浏览器扩展采集服务(失败只记日志,不影响看图)
  perfMark('preLibhost');
  try { libHostApi = require('./libhost').init({ app, ipcMain, dialog, shell, clipboard, nativeImage, BrowserWindow, nativeTheme, getWin: () => win, deliver, resolvePaths, deliverEntries, openPathsAsync, log }); } catch (e) { log('libhost init failed', e && e.stack || e); }

  perfMark('libhostDone');
  /* K.69 崩溃 / 卡死诊断包(不含用户文件) */
  try { require('./lib/diag').init({ app, log, BrowserWindow, ipcMain, shell, screen: require('electron').screen, logFile: () => logFile }); } catch (e) { log('diag init failed', e && e.stack || e); }
  /* K.68 内置自动更新(局域网共享 / HTTP 源;sha256 校验;空闲时重启或退出时替换;失败回滚) */
  try { require('./lib/updater').init({ app, ipcMain, log, getWin: () => win, getSnip: () => (libHostApi && libHostApi.snipHost) || null, powerMonitor: require('electron').powerMonitor }); } catch (e) { log('updater init failed', e && e.stack || e); }
  function createWindow() {
    perfMark('createWindow');
    Menu.setApplicationMenu(null);
    rendererReady = false;
    // 1.5.1b: Windows 11(22H2+)侧边栏用系统 Mica 材质;失败/旧系统回退 CSS 毛玻璃
    const MICA = (() => { try { if (process.platform !== 'win32' || process.env.PEPO_MICA !== '1') return false; /* 1.5.1f:默认关闭,PEPO_MICA=1 才开 */ const b = +String(require('os').release()).split('.')[2]; return b >= 22621; } catch (_) { return false; } })();
    process.env.PEPO_MICA_ON = MICA ? '1' : '0';
    win = new BrowserWindow({
      width: 1400, height: 900, minWidth: 720, minHeight: 480,
      title: 'Pepo',
      icon: path.join(__dirname, 'app.ico'),
      backgroundColor: MICA ? '#00000000' : (nativeTheme.shouldUseDarkColors ? '#1e1e1e' : '#f5f5f7'),
      ...(MICA ? { backgroundMaterial: 'mica' } : {}),
      autoHideMenuBar: true,
      // 1.5.2b: 标题栏/边框不用系统强调色(亮蓝),跟工具栏同色;页面加载后由 win:overlay 按实际主题再同步
      ...(process.platform === 'win32' && process.env.PEPO_NO_DWM !== '1' ? { accentColor: nativeTheme.shouldUseDarkColors ? '#1e1e1e' : '#ffffff' } : {}),
      // 1.5.2d: 默认系统原生标题栏;仅 PEPO_WCO=1(且未设 PEPO_NATIVE_FRAME=1)时 hidden+titleBarOverlay 合一
      ...(WCO_ON ? { titleBarStyle: 'hidden', titleBarOverlay: { color: nativeTheme.shouldUseDarkColors ? '#1e1e1e' : '#ffffff', symbolColor: nativeTheme.shouldUseDarkColors ? '#f5f5f7' : '#1d1d1f', height: 52 } } : {}),
      show: false,
      webPreferences: {
        preload: path.join(__dirname, 'preload.js'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: false,
        backgroundThrottling: process.env.PEPO_NO_WINDOW === '1' ? false : true,
        webSecurity: false   // 允许 file:// 页面读取本地图片用于生成缩略图
      }
    });
    perfMark('bwNew');
    // 1.5.24 窗口自带 ID/图标/重新启动命令:固定到任务栏时指向 Pepo.exe 和 Pepo 图标(不会指到别的 electron.exe)
    try { if (process.platform === 'win32' && win.setAppDetails) { const exe = process.execPath; const ico = path.join(__dirname, 'app.ico'); win.setAppDetails(app.isPackaged ? { appId: PEPO_AUMID, appIconPath: fs.existsSync(ico) ? ico : exe, appIconIndex: 0, relaunchCommand: '"' + exe + '"', relaunchDisplayName: 'Pepo' } : { appId: PEPO_AUMID, appIconPath: ico, appIconIndex: 0 }); } } catch (e) { log('appDetails', e && e.message); }
    win.removeMenu();
    win.setMenuBarVisibility(false);
    // 1.5.2b: 窗口一创建就按系统主题把标题栏/边框设成深色(浅色),页面加载后再按实际主题色同步(win:overlay)
    applyDwm(win, nativeTheme.shouldUseDarkColors ? '#1e1e1e' : '#ffffff', nativeTheme.shouldUseDarkColors ? '#f5f5f7' : '#1d1d1f');
    perfMark('dwmSpawned');
    // 保险: 即使页面加载失败或迟迟不触发 ready-to-show, 窗口也一定会显示出来
    let shown = false;
    // 1.5.1: 测试/自动化实例(PEPO_NO_WINDOW=1)永不显示窗口,避免在用户屏幕上弹出看图窗口
    const NO_WIN = process.env.PEPO_NO_WINDOW === '1';
    // 1.5.2k: 开机自启(--hidden)只在托盘常驻,不显示窗口;托盘「打开 Pepo」/再次启动时再显示
    const HIDE_START = START_HIDDEN && !global.__pepoForceShow && !!(trayHost && trayHost.active);
    global.__pepoForceShow = false;
    const showOnce = why => {
      if (!shown && win) {
        shown = true; perfMark('mainShown'); PERF.showBy = typeof why === 'string' ? why : 'ready-to-show';
        if (!NO_WIN && !HIDE_START) { win.show(); closeSplash(120); } else closeSplash(0);
        // 1.5.2s: 主窗口出来后空闲时预热截图（识别助手常驻 + 每屏一个隐藏的已加载选区窗口）→ F1 不再冷启动
        setTimeout(() => { try { const sh = libHostApi && libHostApi.snipHost; if (LOWSPEC && LOWSPEC.on) log('snip prewarm skipped (lowspec)'); else if (sh && sh.prewarm) sh.prewarm(); } catch (e) { log('snip prewarm', e && e.message); } }, HIDE_START ? 4000 : 1500);
      }
    };
    setTimeout(() => { try { log('window visible=' + (win && win.isVisible()) + ' noWindow=' + NO_WIN + ' hiddenStart=' + HIDE_START); } catch (e) { /* */ } }, 3500);
    // 1.5.2k: 点关闭 = 隐藏到托盘(全局热键继续可用);托盘「退出 Pepo」/系统注销关机才真正退出
    win.on('close', ev => {
      if (appQuitting || !trayHost || !trayHost.active || process.env.PEPO_NO_WINDOW === '1') return;
      ev.preventDefault();
      try { win.hide(); } catch (e) { /* */ }
      try { trayHost.notifyHidden(); } catch (e) { /* */ }
    });
    win.on('query-session-end', () => { appQuitting = true; });
    win.on('session-end', () => { appQuitting = true; });
    win.once('ready-to-show', () => { perfMark('readyToShow'); showOnce('ready-to-show'); });
    win.webContents.once('did-fail-load', () => showOnce('fail'));
    win.webContents.once('did-finish-load', () => perfMark('didFinishLoad'));
    setTimeout(() => showOnce('timeout'), 3000);
    win.on('page-title-updated', () => {});   // 标题由页面设置（含文件名与序号）
    win.on('closed', () => {
      win = null;
      // 预热的隐藏选区窗口会挡住 window-all-closed（无托盘时关主窗口=退出）
      if (!trayHost || !trayHost.active) { try { const sh = libHostApi && libHostApi.snipHost; if (sh && sh.releaseSpares) sh.releaseSpares(); } catch (e) { /* */ } }
    });
    const htmlPath = path.join(__dirname, 'ImageViewer.html');
    log('start', 'v' + app.getVersion(), 'electron', process.versions.electron, 'packaged', app.isPackaged, 'aumid', PEPO_AUMID,
        'dir', __dirname, 'html exists', fs.existsSync(htmlPath), 'preload exists', fs.existsSync(path.join(__dirname, 'preload.js')),
        'argv', process.argv);
    win.webContents.on('did-fail-load', (e, code, desc, url) => log('did-fail-load', code, desc, url));
    win.webContents.on('render-process-gone', (e, d) => log('render-process-gone', d));
    win.webContents.on('preload-error', (e, p, err) => log('preload-error', p, err));
    win.webContents.on('console-message', (e, level, msg, line, src) => { if (level >= 3) log('console', msg, src + ':' + line); });
    win.loadFile(htmlPath).catch(err => log('loadFile failed', err));
    perfMark('loadFileCalled');
    { const ap = argPaths(process.argv); if (ap.length) pendingPaths = ap; }
  }
  global.__pepoCreateWindow = createWindow;
  app.whenReady().then(() => {
    perfMark('ready');
    try { LOWSPEC && LOWSPEC.onReady(); } catch (e) { log('lowspec ready', e && e.message); }
    openSplash();
    // 1.5.2k: 托盘 + 开机自启(先建托盘,createWindow 据此决定 --hidden 是否真的隐藏)
    if (process.env.PEPO_NO_WINDOW !== '1' && process.env.PEPO_TRAY !== '0') {
      try {
        const { Tray } = require('electron');
        trayHost = require('./lib/tray_host').init({
          app, Tray, Menu, log, iconPath: path.join(__dirname, 'app.ico'),
          getSnip: () => (libHostApi && libHostApi.snipHost) || null,
          showMain, quit: quitApp,
          defaultApp: fileAssoc,
        });
        app.pepoAutoStart = { get: () => trayHost.autoStart.state(), set: on => trayHost.autoStart.set(!!on) };
        app.pepoNotify = (title, body, onClick) => !!(trayHost && trayHost.notify(title, body, onClick));
        if (app.isPackaged && process.env.PEPO_AUTOSTART !== '0') { const st = trayHost.autoStart.sync(); log('autostart', JSON.stringify({ registered: st && st.registered, on: st && st.on, hidden: START_HIDDEN })); }
      } catch (e) { log('tray init failed', e && e.stack || e); trayHost = null; }
    }
    perfMark('trayDone');
    createWindow();
    perfMark('createWindowDone');
    // 1.5.2t: 安装版启动后后台核对一次文件关联注册(缺失 / 程序路径变了才重写;不改用户的默认程序)
    if (fileAssoc && app.isPackaged && process.env.PEPO_NO_WINDOW !== '1' && process.env.PEPO_ASSOC !== '0') setTimeout(() => { fileAssoc.startupSync().then(r => log('defapp startup', JSON.stringify(r))).catch(e => log('defapp startup', e && e.message)); }, 12000);
  });
  app.on('window-all-closed', () => { if (!appQuitting && trayHost && trayHost.active) return; app.quit(); });
}
