'use strict';
/* motion-K52 低配模式 + 卡顿看门狗(主进程)。main.js 在 log() 定义后立刻 init(),whenReady 里调 onReady()。
 * 低配判定(任一条即开启): 内存 ≤ 8 GB / 逻辑核心 ≤ 4 / GPU 合成被禁用(软件渲染)/ 没有独立显卡。
 * 手动覆盖: 环境变量 PEPO_LOWSPEC=1|0,或 %APPDATA%\ImageViewer\lowspec.json {"mode":"on"|"off"|"auto"}。
 * 结果写进 process.env.PEPO_LOWSPEC_ON(子进程/窗口继承),渲染端经 pepoWin.lowSpec() 读取。
 * 看门狗: 主线程卡 >1 s、渲染进程 >2 s 不响应(心跳)、渲染端长任务 >2 s、进程崩溃 → log.txt 里 [hang] / [gone] 行,带当时在做什么。 */
const os = require('os');
const fs = require('fs');
const path = require('path');

const GB = 1024 * 1024 * 1024;
function init(ctx) {
  const { app, ipcMain, log } = ctx;
  const T0 = ctx.PERF_T0 || Date.now();
  const L = (...a) => { try { log(...a); } catch (e) { /* */ } };
  const ram = os.totalmem(), cores = (os.cpus() || []).length || 1;
  let file = {}; try { file = JSON.parse(fs.readFileSync(path.join(app.getPath('userData'), 'lowspec.json'), 'utf8')) || {}; } catch (e) { /* 默认 auto */ }
  const env = process.env.PEPO_LOWSPEC;
  const force = env === '1' || env === '0' ? { on: env === '1', src: 'env' } : (file.mode === 'on' || file.mode === 'off') ? { on: file.mode === 'on', src: 'file' } : null;
  const S = { on: false, src: force ? force.src : 'auto', why: [], ram: +(ram / GB).toFixed(1), cores, ramLow: ram <= 8.6 * GB, cpuLow: cores <= 4, soft: false, noDGPU: false, gpu: null, gpuDone: false };
  if (S.ramLow) S.why.push('内存 ' + S.ram + ' GB');
  if (S.cpuLow) S.why.push(cores + ' 核');
  const recompute = () => {
    S.on = force ? force.on : S.why.length > 0;
    process.env.PEPO_LOWSPEC_ON = S.on ? '1' : '0';
    process.env.PEPO_LOWSPEC_DGPU = S.noDGPU || S.soft ? '0' : '1';
  };
  recompute();
  // 内存/核心不足时一开始就不预建截图选区窗口(每屏一个隐藏渲染进程,约 100 MB/个);GPU 判定较晚,由 main.js 跳过 prewarm
  if (S.on && process.env.PEPO_SNIP_SPARE == null) process.env.PEPO_SNIP_SPARE = '0';
  ipcMain.on('pepo:lowspec', e => { e.returnValue = S; });
  const broadcast = () => { try { const { webContents } = require('electron'); for (const wc of webContents.getAllWebContents()) { try { if (!wc.isDestroyed()) wc.send('pepo:lowspec', S); } catch (e) { /* */ } } } catch (e) { /* */ } };
  const report = tag => L('lowspec', tag, JSON.stringify({ on: S.on, src: S.src, why: S.why, ram: S.ram, cores, soft: S.soft, noDGPU: S.noDGPU, gpu: S.gpu }));

  // GPU 判定要等 GPU 进程真正初始化之后(app ready 时 getGPUFeatureStatus 还是未初始化的 disabled_software,会误判)
  const base = S.why.slice(); let gpuWhy = [], gpuInfo = null, featOk = false, reported = false;
  const evalGpu = tag => {
    try {
      const fsx = app.getGPUFeatureStatus() || {};
      const gc = String(fsx.gpu_compositing || '');
      S.gpu = Object.assign(S.gpu || {}, { compositing: gc, raster: String(fsx.rasterization || ''), at: tag });
      S.soft = !!gc && !/^enabled/.test(gc);
    } catch (e) { /* */ }
    gpuWhy = [];
    if (S.soft) gpuWhy.push('软件渲染(' + S.gpu.compositing + ')');
    if (gpuInfo) {
      const devs = gpuInfo;
      S.gpu.devices = devs.map(x => x.v.toString(16) + ':' + x.d.toString(16) + (x.active ? '*' : '')).join(' ');
      const discrete = x => x.v === 0x10de || x.v === 0x1002 || (x.v === 0x8086 && ((x.d >= 0x5690 && x.d <= 0x56ff) || x.d === 0xe20b || x.d === 0xe20c));
      const real = devs.filter(x => x.v && x.v !== 0x1414);   // 0x1414 = Microsoft Basic Render(软件)
      S.noDGPU = !!devs.length && !real.some(discrete);
      if (S.noDGPU) gpuWhy.push(real.length ? '无独立显卡' : '只有软件显卡');
    }
    S.why = base.concat(gpuWhy);
    const was = S.on; recompute();
    if (featOk && gpuInfo && !reported) { reported = true; S.gpuDone = true; report('gpu'); broadcast(); }
    else if (reported && was !== S.on) { report('changed'); broadcast(); }
  };
  function onReady() {
    try { app.getGPUInfo('basic').then(info => { gpuInfo = ((info && info.gpuDevice) || []).map(d => ({ v: d.vendorId >>> 0, d: d.deviceId >>> 0, active: !!d.active })); evalGpu('basic'); }, () => { gpuInfo = []; evalGpu('basic-fail'); }); } catch (e) { gpuInfo = []; }
    // 第一个页面加载完 = GPU 进程已就绪;再兜底 8 s
    const post = tag => { if (featOk) return; featOk = true; if (!gpuInfo) gpuInfo = []; evalGpu(tag); };
    app.once('web-contents-created', (_e, wc) => wc.once('did-finish-load', () => setTimeout(() => post('loaded'), 300)));
    setTimeout(() => post('8s'), 8000);
    let gT = null; app.on('gpu-info-update', () => { if (!featOk) return; clearTimeout(gT); gT = setTimeout(() => evalGpu('update'), 1000); });
  }

  // ---------------- 看门狗 ----------------
  const NOWD = process.env.PEPO_WATCHDOG === '0';
  // 1) 主线程:250 ms 心跳,迟到 >1 s 记一条(连同刚刚跑过的慢 IPC)
  let cur = null, lastSlow = null; const inflight = new Map(); let nHang = 0;
  const cap = () => nHang < 300 && ++nHang;
  try {
    const oh = ipcMain.handle.bind(ipcMain), oon = ipcMain.on.bind(ipcMain);
    const wrap = (ch, fn) => function (...a) {
      const t = Date.now(); const prev = cur; cur = ch; let r;
      try { r = fn.apply(this, a); return r; }
      finally {
        cur = prev; const ms = Date.now() - t;
        if (ms > 300) { lastSlow = [ch, ms, Date.now()]; if (ms > 1000 && cap()) L('[hang] main ipc', ch, ms + 'ms(同步执行,主进程全卡)'); }
        if (r && typeof r.then === 'function') { inflight.set(ch, (inflight.get(ch) || 0) + 1); const end = () => { const n = (inflight.get(ch) || 1) - 1; if (n) inflight.set(ch, n); else inflight.delete(ch); }; r.then(end, end); }
      }
    };
    if (!NOWD) {
      ipcMain.handle = (ch, fn) => oh(ch, typeof fn === 'function' && ch !== 'pepo:hb' ? wrap(ch, fn) : fn);
      ipcMain.on = (ch, fn) => oon(ch, typeof fn === 'function' && ch !== 'pepo:hb' && ch !== 'pepo:lowspec' ? wrap(ch, fn) : fn);
    }
  } catch (e) { /* */ }
  const memInfo = () => { try { let ws = 0; for (const m of app.getAppMetrics()) ws += (m.memory && m.memory.workingSetSize) || 0; return { pepoMB: Math.round(ws / 1024), freeMB: Math.round(os.freemem() / 1048576) }; } catch (e) { return null; } };
  let lastTick = Date.now(), mainLagAt = 0;
  if (!NOWD) {
    const t = setInterval(() => {
      const n = Date.now(), lag = n - lastTick - 250; lastTick = n;
      if (lag > 1000) {
        mainLagAt = n;
        if (cap()) L('[hang] main 主线程卡顿', (lag / 1000).toFixed(1) + 's', JSON.stringify({ ipc: lastSlow && n - lastSlow[2] < lag + 1000 ? lastSlow[0] + ' ' + lastSlow[1] + 'ms' : null, pending: Array.from(inflight.keys()).slice(0, 8), mem: memInfo(), up: Math.round((n - T0) / 1000) + 's' }));
      }
    }, 250);
    if (t.unref) t.unref();
  }
  // 2) 渲染进程心跳:每个页面每秒(隐藏窗口每 5 秒)ping 一次,>2 s 不回 = 卡住;恢复时再记一条总时长
  const W = new Map(); let seq = 0;
  const nameOf = wc => { try { const u = wc.getURL(); const m = /\/([^/?#]+?)(?:\.html)?(?:[?#].*)?$/.exec(u); return (m && m[1]) || u.slice(0, 60); } catch (e) { return '?'; } };
  const fmtOps = ops => (ops || []).map(o => o[0] + ' @' + (o[1] / 1000).toFixed(1) + 's').join(' | ');
  app.on('web-contents-created', (_e, wc) => {
    const w = { wc, pend: 0, capable: false, hung: 0, ops: null, inv: '', ctx: '', lastPing: 0 };
    W.set(wc.id, w);
    wc.once('destroyed', () => W.delete(wc.id));
    wc.on('did-start-navigation', (_e2, _u, inPlace, isMain) => { if (isMain && !inPlace) { w.pend = 0; w.hung = 0; } });
    wc.on('render-process-gone', (_e2, d) => { L('[gone] renderer', nameOf(wc), JSON.stringify(d), 'ops=' + fmtOps(w.ops)); w.pend = 0; w.capable = false; });
    wc.on('unresponsive', () => { if (cap()) L('[hang] renderer', nameOf(wc), 'Chromium 报告无响应', 'ops=' + fmtOps(w.ops)); });
    wc.on('responsive', () => L('[hang] renderer', nameOf(wc), 'Chromium 报告恢复响应'));
  });
  app.on('child-process-gone', (_e, d) => { if (d && d.reason !== 'clean-exit') L('[gone] child', JSON.stringify(d)); });
  ipcMain.on('pepo:hb', (e, s, ops, inv, ctxs) => {
    const w = W.get(e.sender.id); if (!w) return;
    w.capable = true; w.ops = ops; w.inv = inv; w.ctx = ctxs;
    if (w.hung) { const ms = Date.now() - w.hung; L('[hang] renderer', nameOf(w.wc), '已恢复,卡了约 ' + (ms / 1000).toFixed(1) + 's', JSON.stringify({ ops: fmtOps(ops), lastInvoke: inv, ctx: ctxs })); w.hung = 0; }
    w.pend = 0;
  });
  ipcMain.on('pepo:hanglog', (e, o) => { try { if (cap()) L('[hang] renderer', nameOf(e.sender), (o && o.kind) || '', JSON.stringify(o || {}).slice(0, 1500)); } catch (x) { /* */ } });
  if (!NOWD) {
    const hb = setInterval(() => {
      const n = Date.now(); const mainOk = n - mainLagAt > 3000;
      for (const w of W.values()) {
        const wc = w.wc;
        try {
          if (wc.isDestroyed() || (typeof wc.isCrashed === 'function' && wc.isCrashed()) || wc.isLoading()) { w.pend = 0; continue; }
          let vis = true; try { const { BrowserWindow } = require('electron'); const bw = BrowserWindow.fromWebContents(wc); vis = !!(bw && bw.isVisible() && !bw.isMinimized()); } catch (x) { /* */ }
          if (w.capable && w.pend && !w.hung && n - w.pend > 2000 && mainOk) {
            w.hung = w.pend;
            if (cap()) L('[hang] renderer', nameOf(wc), '超过 2s 没有响应', JSON.stringify({ visible: vis, ops: fmtOps(w.ops), lastInvoke: w.inv, ctx: w.ctx, mem: memInfo() }));
            try { const f = wc.mainFrame; if (f && typeof f.collectJavaScriptCallStack === 'function') f.collectJavaScriptCallStack().then(st => { if (st && !/opted in/i.test(st)) L('[hang] renderer', nameOf(wc), 'JS 调用栈', String(st).slice(0, 1500)); }, () => {}); } catch (x) { /* */ }
          }
          if (!vis && n - w.lastPing < 5000) continue;
          if (!w.pend) w.pend = n;
          w.lastPing = n; wc.send('pepo:hb', ++seq);
        } catch (x) { /* */ }
      }
    }, 1000);
    if (hb.unref) hb.unref();
    // 3) 资源快照:启动 60 s 后一次,之后每 30 分钟一次(便于看别人电脑上的空闲内存/CPU)
    const snap = tag => { try { const by = {}; for (const m of app.getAppMetrics()) { const k = m.type === 'Tab' ? 'renderer' : m.type; const b = by[k] || (by[k] = { n: 0, mb: 0, cpu: 0 }); b.n++; b.mb += Math.round(((m.memory && m.memory.workingSetSize) || 0) / 1024); b.cpu += +((m.cpu && m.cpu.percentCPUUsage) || 0).toFixed(1); } L('[res]', tag, JSON.stringify({ by, freeMB: Math.round(os.freemem() / 1048576), lowspec: S.on })); } catch (e) { /* */ } };
    const s1 = setTimeout(() => snap('60s'), 60000); if (s1.unref) s1.unref();
    const s2 = setInterval(() => snap('30min'), 30 * 60000); if (s2.unref) s2.unref();
  }
  report('init');
  return { state: S, onReady, get on() { return S.on; } };
}
module.exports = { init };
