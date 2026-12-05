'use strict';
// K.73 / 1.5.17 截图文字识别:Windows 自带的 Windows.Media.Ocr(系统已装的 OCR 语言包,中文系统默认带 zh-Hans),
// 通过常驻的 PowerShell 助手(lib/pepo_ocr.ps1)调用 —— 不下载模型、不联网。空闲 3 分钟自动退出。
const path = require('path');
const fs = require('fs');
const os = require('os');
const { spawn } = require('child_process');

const CJK = /[\u2e80-\u9fff\uf900-\ufaff\uff00-\uffef\u3000-\u303f]/;
// Windows OCR 以「词」返回;中文每个字是一个词、英文偶尔把一个词拆成几段 → 按间距重新拼
function joinLine(words) {
  let s = '', prev = null;
  for (const w of words || []) {
    const t = String(w[0] || ''); if (!t) continue;
    if (prev) {
      const pt = String(prev[0]); const a = pt.slice(-1), b = t[0];
      const gap = w[1] - (prev[1] + prev[3]); const hh = Math.max(4, Math.max(prev[4], w[4]) || 10);
      const P = /[\u3000-\u303f\uff00-\uff0f\uff1a-\uff20\uff3b-\uff40\uff5b-\uff65]/;
      let sp;
      if (P.test(a) || P.test(b)) sp = false;                                        // 全角标点两侧不加空格
      else if (CJK.test(a) && CJK.test(b)) sp = gap > hh * 1.5;                       // 中文字之间
      else if (CJK.test(a) || CJK.test(b)) sp = gap > hh * 0.25;                      // 中英文交界
      else if (/[\d.,:%\-\/@¥$€]/.test(a) && /[\d.,:%\-\/@]/.test(b)) sp = gap > hh * 0.5;   // 数字 / 金额 / 邮箱被拆开
      else sp = gap >= hh * 0.22;
      s += sp ? ' ' : '';
    }
    s += t; prev = w;
  }
  return s;
}
function toText(lines) { return (lines || []).map(l => l.text).join('\n'); }

function create(o) {
  o = o || {};
  const log = o.log || (() => {});
  const script = o.script || path.join(__dirname, 'pepo_ocr.ps1');
  const tmpDir = o.tmpDir || path.join(os.tmpdir(), 'pepo_ocr');
  let proc = null, buf = '', ready = null, info = null, seq = 0, idleT = null;
  const wait = new Map();
  const available = () => process.platform === 'win32' && fs.existsSync(script);
  function stop() { clearTimeout(idleT); idleT = null; if (proc) { try { proc.stdin.end(JSON.stringify({ quit: true }) + '\n'); } catch (e) { /* */ } const p = proc; setTimeout(() => { try { p.kill(); } catch (e) { /* */ } }, 1500); } proc = null; ready = null; }
  function touch() { clearTimeout(idleT); idleT = setTimeout(() => { if (!wait.size) stop(); else touch(); }, o.idleMs || 180000); }
  function start() {
    if (ready) return ready;
    ready = new Promise((res, rej) => {
      let p;
      try {
        p = spawn(o.powershell || 'powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
      } catch (e) { ready = null; return rej(e); }
      proc = p; buf = '';
      const to = setTimeout(() => { rej(Object.assign(new Error('文字识别组件启动超时'), { code: 'EOCRSTART' })); stop(); }, 20000);
      p.stdout.on('data', d => {
        buf += d.toString('utf8'); let i;
        while ((i = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, i).replace(/^\uFEFF/, '').trim(); buf = buf.slice(i + 1); if (!line) continue;
          let m; try { m = JSON.parse(line); } catch (e) { log('ocr bad line', line.slice(0, 200)); continue; }
          if (m.ready) { clearTimeout(to); info = { langs: [].concat(m.langs || []), max: m.max || 10000 }; res(info); continue; }
          const w = wait.get(m.id); if (w) { wait.delete(m.id); w(m); }
        }
      });
      let err = ''; p.stderr.on('data', d => { err = (err + d.toString('utf8')).slice(-2000); });
      p.on('exit', code => {
        clearTimeout(to); if (proc === p) { proc = null; ready = null; }
        for (const [id, w] of wait) { wait.delete(id); w({ id, ok: false, error: '文字识别组件已退出' + (err ? ':' + err.trim().split('\n').slice(-1)[0] : '') }); }
        rej(Object.assign(new Error('文字识别组件不可用' + (err ? ':' + err.trim().split('\n').slice(-1)[0].slice(0, 200) : '')), { code: 'EOCRSTART' }));
        log('ocr helper exit', code, err.slice(-300));
      });
    });
    ready.catch(() => {});
    return ready;
  }
  // img: Electron nativeImage
  async function recognize(img, opt) {
    opt = opt || {};
    if (!available()) throw Object.assign(new Error('文字识别需要 Windows 10 及以上版本'), { code: 'EUNAVAIL' });
    const t0 = Date.now();
    const inf = await start(); touch();
    if (!inf.langs.length) throw Object.assign(new Error('系统没有安装任何 OCR 语言。请到「设置 → 时间和语言 → 语言和区域 → 中文(简体)→ 语言选项」安装「光学字符识别」'), { code: 'EOCRLANG' });
    const sz = img.getSize(); let W = sz.width, H = sz.height; if (W < 2 || H < 2) throw Object.assign(new Error('图片太小'), { code: 'EARG' });
    // 小图放大 2 倍(小字号识别率明显更高),超大图缩到 OCR 上限内;坐标再换算回原图
    let k = 1; const mx = Math.max(W, H);
    if (mx > inf.max) k = inf.max / mx; else if (H < 400 && mx * 2 <= Math.min(inf.max, 4000)) k = 2; else if (H < 700 && mx * 1.5 <= Math.min(inf.max, 4000)) k = 1.5;
    let im = img; if (k !== 1) im = img.resize({ width: Math.round(W * k), height: Math.round(H * k), quality: 'best' });
    fs.mkdirSync(tmpDir, { recursive: true });
    const id = ++seq; const file = path.join(tmpDir, 'ocr_' + process.pid + '_' + id + '.png');
    fs.writeFileSync(file, im.toPNG());
    let r;
    try {
      r = await new Promise((res, rej) => {
        const to = setTimeout(() => { wait.delete(id); rej(Object.assign(new Error('文字识别超时'), { code: 'ETIMEOUT' })); }, opt.timeout || 30000);
        wait.set(id, m => { clearTimeout(to); res(m); });
        try { proc.stdin.write(JSON.stringify({ id, path: file, lang: opt.lang || 'auto' }) + '\n'); } catch (e) { clearTimeout(to); wait.delete(id); rej(e); }
      });
    } finally { fs.unlink(file, () => {}); touch(); }
    if (!r.ok) throw Object.assign(new Error(/EOCRLANG/.test(r.error || '') ? '系统没有可用的 OCR 语言包' : '文字识别失败:' + (r.error || '')), { code: 'EOCR' });
    const lines = (r.lines || []).map(l => {
      const words = (l.w || []).map(w => [String(w[0]), w[1] / k, w[2] / k, w[3] / k, w[4] / k]);
      let x0 = 1e9, y0 = 1e9, x1 = -1e9, y1 = -1e9; for (const w of words) { x0 = Math.min(x0, w[1]); y0 = Math.min(y0, w[2]); x1 = Math.max(x1, w[1] + w[3]); y1 = Math.max(y1, w[2] + w[4]); }
      return { text: joinLine(words), words, box: words.length ? [x0, y0, x1 - x0, y1 - y0] : null };
    }).filter(l => l.text);
    return { lang: r.lang, langs: inf.langs, lines, text: toText(lines), width: W, height: H, scale: k, ocrMs: r.ms, ms: Date.now() - t0 };
  }
  return { available, recognize, start, stop, info: () => info };
}
module.exports = { create, joinLine };
