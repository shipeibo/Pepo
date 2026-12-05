'use strict';
/**
 * Pepo 截图「智能识别」宿主端：管理 bin/pepo_snapdetect.exe（Win32 窗口枚举 + UI Automation 控件拾取）。
 * - 常驻子进程（stdin/stdout 行协议），空闲 20 分钟自退；Pepo 退出时 kill；stdin 关闭时 helper 自退，不会残留。
 * - 所有坐标：helper 返回物理像素虚拟屏坐标；这里换算成「各显示器截图图像的像素坐标」（= 选区层 image px）。
 * PEPO_SNIP_DETECT=0 可关闭。
 */
const path = require('path');
const fs = require('fs');
const { spawn } = require('child_process');

function create(ctx) {
  const { screen, log } = ctx;
  const enabled = process.platform === 'win32' && process.env.PEPO_SNIP_DETECT !== '0';
  const exe = path.join(__dirname, '..', 'bin', 'pepo_snapdetect.exe');

  let child = null;
  let buf = '';
  let seq = 0;
  const pending = new Map(); // id -> {resolve, timer}
  let readyP = null;
  let lastPickSent = 0; // eslint-disable-line no-unused-vars
  let helperV = 0;      // K.64: helper 协议版本(2 = 支持 cap2 每屏一个文件映射截图)

  function available() { return enabled && fs.existsSync(exe); }

  function onLine(line) {
    if (!line) return;
    let j;
    try { j = JSON.parse(line); } catch (e) { return; }
    if (j && j.ready && readyP && readyP._resolve) { helperV = Number(j.v) || 1; readyP._resolve(true); return; }
    const id = j && j.id;
    const p = pending.get(id);
    if (p) {
      pending.delete(id);
      clearTimeout(p.timer);
      p.resolve(j);
    }
  }

  function kill() {
    const c = child;
    child = null;
    readyP = null;
    buf = '';
    for (const [, p] of pending) { clearTimeout(p.timer); p.resolve(null); }
    pending.clear();
    if (c) {
      try { c.stdin.write('quit\n'); } catch (e) { /* */ }
      try { c.stdin.end(); } catch (e) { /* */ }
      const t = setTimeout(() => { try { c.kill(); } catch (e) { /* */ } }, 800);
      try { c.once('exit', () => clearTimeout(t)); } catch (e) { /* */ }
    }
  }

  function ensure() {
    if (!available()) return Promise.resolve(false);
    if (child && readyP) return readyP;
    let resolveReady;
    readyP = new Promise(r => { resolveReady = r; });
    readyP._resolve = v => { if (resolveReady) { resolveReady(v); resolveReady = null; } };
    try {
      child = spawn(exe, [], { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
    } catch (e) {
      log && log('snapdetect spawn', e && e.message);
      child = null; const rp = readyP; readyP = null; rp._resolve(false);
      return Promise.resolve(false);
    }
    const me = child;
    me.stdout.setEncoding('utf8');
    me.stdout.on('data', d => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        onLine(line);
      }
    });
    me.on('error', e => { log && log('snapdetect err', e && e.message); if (child === me) kill(); });
    me.on('exit', () => { if (child === me) { child = null; const rp = readyP; readyP = null; if (rp) rp._resolve(false); for (const [, p] of pending) { clearTimeout(p.timer); p.resolve(null); } pending.clear(); } });
    try { me.stdin.on('error', () => {}); } catch (e) { /* */ }
    const rp = readyP;
    setTimeout(() => rp._resolve(!!child), 2500);
    return rp;
  }

  function request(cmdLine, timeoutMs) {
    return new Promise(resolve => {
      if (!child) return resolve(null);
      const id = ++seq;
      const timer = setTimeout(() => { pending.delete(id); resolve(null); }, timeoutMs || 1500);
      pending.set(id, { resolve, timer });
      try { child.stdin.write(cmdLine.replace('{id}', String(id)) + '\n'); }
      catch (e) { clearTimeout(timer); pending.delete(id); resolve(null); }
    });
  }

  // ------- 坐标换算（每次截图会话） -------
  let session = null; // { maps: Map(displayId -> {px,py,sx,sy}) }

  function physBounds(d) {
    try {
      if (typeof screen.dipToScreenRect === 'function') return screen.dipToScreenRect(null, d.bounds);
    } catch (e) { /* */ }
    const f = d.scaleFactor || 1;
    return { x: Math.round(d.bounds.x * f), y: Math.round(d.bounds.y * f), width: Math.round(d.bounds.width * f), height: Math.round(d.bounds.height * f) };
  }

  let hungSuspect = 0;

  /** 截图会话开始：枚举窗口（物理像素原始结果）。须在隐藏 Pepo 之后、显示选区层之前调用。 */
  async function snapRaw(timeoutMs) {
    session = null;
    if (!available()) return null;
    const t0 = Date.now();
    if (child && hungSuspect) { kill(); }
    hungSuspect = 0;
    const ok = await ensure();
    if (!ok) return null;
    const left = Math.max(300, (timeoutMs || 1500) - (Date.now() - t0));
    const res = await request('snap {id}', left);
    if (!res || !Array.isArray(res.wins)) return null;
    res._ms = Date.now() - t0;
    return res;
  }

  /**
   * 把原始快照换算到各显示器截图的图像像素。shots: [{displayId, bounds, scaleFactor, width, height}]
   * 返回 Map(displayId -> {wins, origin, scale})；无快照返回 null（选区层退化为纯手动框选）。
   */
  function convert(res, shots) {
    session = null;
    if (!res || !Array.isArray(res.wins)) return null;
    const displays = screen.getAllDisplays();
    const maps = new Map();
    const out = new Map();
    for (const shot of shots) {
      const d = displays.find(x => x.id === shot.displayId) || { bounds: shot.bounds, scaleFactor: shot.scaleFactor };
      const pb = physBounds(d);
      const sx = shot.width / Math.max(1, pb.width);
      const sy = shot.height / Math.max(1, pb.height);
      maps.set(shot.displayId, { px: pb.x, py: pb.y, sx, sy, pw: pb.width, ph: pb.height });
      const wins = [];
      for (const w of res.wins) {
        const r = w.r;
        if (!r || r[0] >= pb.x + pb.width || r[1] >= pb.y + pb.height || r[0] + r[2] <= pb.x || r[1] + r[3] <= pb.y) continue;
        const conv = a => [(a[0] - pb.x) * sx, (a[1] - pb.y) * sy, a[2] * sx, a[3] * sy];
        const kids = [];
        if (Array.isArray(w.k)) {
          for (const kk of w.k) {
            if (kk[0] >= pb.x + pb.width || kk[1] >= pb.y + pb.height || kk[0] + kk[2] <= pb.x || kk[1] + kk[3] <= pb.y) continue;
            const c = conv(kk); c.push(kk[4]); kids.push(c);
          }
        }
        wins.push({ h: w.h, r: conv(r), t: w.t || '', c: w.c || '', tw: w.tw ? 1 : 0, k: kids });
      }
      out.set(shot.displayId, { wins, origin: [pb.x, pb.y], scale: [sx, sy] });
    }
    session = { maps };
    log && log('snapdetect snapshot', res.wins.length, 'wins', (res._ms || 0) + 'ms');
    return out;
  }

  /** 选区层拾取：x/y 为该显示器截图图像像素；返回 [{r:[x,y,w,h], ct, n}]（最深在前），坐标同为图像像素 */
  async function pick(displayId, x, y, hwnd) {
    if (!session || !child) return { chain: [] };
    const m = session.maps.get(displayId);
    if (!m) return { chain: [] };
    const gx = Math.round(m.px + x / m.sx);
    const gy = Math.round(m.py + y / m.sy);
    const h = Math.round(Number(hwnd) || 0);
    if (!h) return { chain: [] };
    lastPickSent = Date.now();
    const res = await request('pick {id} ' + gx + ' ' + gy + ' ' + h, 2500);
    if (!res) { hungSuspect = Date.now(); return { chain: [] }; }
    if (!Array.isArray(res.chain)) return { chain: [], stale: !!res.stale };
    const chain = res.chain.map(e => ({
      r: [(e.r[0] - m.px) * m.sx, (e.r[1] - m.py) * m.sy, e.r[2] * m.sx, e.r[3] * m.sy],
      ct: e.ct | 0,
      n: e.n || '',
    }));
    return { chain, ms: res.ms, stale: !!res.stale };
  }

  function endSession() { session = null; }

  /**
   * 1.5.2s 快速截屏：helper 用 GDI BitBlt 按「物理像素」截各屏，BGRA 原始像素写入 file（~30–80 ms；
   * desktopCapturer 在此机器上要 450–510 ms + PNG 编码 550 ms）。rects: [{x,y,width,height}] 物理像素。
   * 返回 {ok, ms, rects:[[w,h]..]}，失败 null（调用方回退 desktopCapturer）。
   */
  async function capture(file, rects, timeoutMs) {
    if (!available() || !rects || !rects.length) return null;
    if (child && hungSuspect) { kill(); hungSuspect = 0; }
    const ok = await ensure();
    if (!ok) return null;
    const parts = rects.map(r => [r.x, r.y, r.width, r.height].map(v => Math.round(v)).join(' ')).join(' ');
    const res = await request('cap {id} ' + encodeURIComponent(file) + ' ' + parts, timeoutMs || 1200);
    if (!res || !res.ok || !Array.isArray(res.rects) || res.rects.length !== rects.length) return null;
    return res;
  }
  /**
   * K.64 快速截屏 v2:每块屏一个文件 prefix.<i>(helper 把 DIB 建在文件映射上,BitBlt 直接写进文件缓存,零拷贝)。
   * 4K 一块屏实测 ~45–50 ms(旧 cap 两块 4K 120–150 ms:BitBlt + Marshal.Copy + 66 MB Write)。
   * 返回 {ok, ms, rects:[[w,h,bltMs,totalMs]..]};helper 旧版(v1)或失败返回 null,调用方回退 capture。
   */
  async function capture2(prefix, rects, timeoutMs) {
    if (!available() || !rects || !rects.length) return null;
    if (child && hungSuspect) { kill(); hungSuspect = 0; }
    const ok = await ensure();
    if (!ok || helperV < 2) return null;
    const parts = rects.map(r => [r.x, r.y, r.width, r.height].map(v => Math.round(v)).join(' ')).join(' ');
    const res = await request('cap2 {id} ' + encodeURIComponent(prefix) + ' ' + parts, timeoutMs || 1200);
    if (!res || !res.ok || !Array.isArray(res.rects) || res.rects.length !== rects.length) return null;
    return res;
  }
  function version() { return helperV; }
  /** 空闲时预热（启动后 / 每次截图后）：helper 常驻，第一次 F1 不再冷启动 */
  function warm() { if (!available()) return Promise.resolve(false); return ensure().then(ok => (ok ? request('ping {id}', 3000).then(r => !!r) : false)).catch(() => false); }
  function alive() { return !!child; }
  /** 1.5.2s: 设置 DWM 窗口属性（深色标题栏 / 标题文字色）。以前每次起一个 PowerShell，实测主线程卡 0.7–1.2 s */
  async function dwm(hwnd, attrs) {
    if (!available() || !hwnd || !attrs || !attrs.length) return null;
    const ok = await ensure();
    if (!ok) return null;
    const res = await request('dwm {id} ' + String(hwnd).replace(/[^0-9]/g, '') + ' ' + attrs.map(([a, v]) => (a | 0) + ' ' + Math.round(Number(v) || 0)).join(' '), 3000);
    return res && Array.isArray(res.hr) ? res : null;
  }

  return { available, snapRaw, convert, pick, endSession, stop: kill, ensure, capture, capture2, version, warm, alive, physBounds, dwm };
}

module.exports = { create };
