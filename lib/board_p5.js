'use strict';
/**
 * 20261204-p5 第五期：画板「截图收件箱」与素材出处
 * 思路参考灵感库 × 灵感画布的文件收件箱联动（只借鉴交互：收件 → 认领 → 校验 → 回执），代码自写。
 *  - 收件箱目录：%APPDATA%\ImageViewer\board-inbox\
 *      直接丢图片（可把 Snipaste / ShareX 等截图软件的自动保存目录设到这里）→ 当作一张截图放进当前画板
 *      或写 *.json 请求（purpose: screenshot | send | folder-board），处理结果写到 results\<requestId>.json
 *  - 同一张图（sha256 相同）再次送来时不重复添加，只在画板上定位选中
 *  - 不抢焦点：screenshot 默认不把画板窗口提到前台
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const IMG = new Set(['.jpg', '.jpeg', '.jfif', '.png', '.webp', '.gif', '.bmp', '.avif', '.svg']);
const LIMIT = { send: 200, 'folder-board': 500, screenshot: 1 };
const MAX_AGE = 120e3;
const RID = /^[A-Za-z0-9_-]{8,128}$/;


function sha256File(p) {
  try {
    const st = fs.statSync(p); if (st.size > 300 * 1024 * 1024) return '';
    return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
  } catch (e) { return ''; }
}
/** 读图片头拿尺寸（PNG / JPEG / GIF / WebP / BMP），失败返回 null */
function imageSize(p) {
  let fd = null;
  try {
    fd = fs.openSync(p, 'r');
    const b = Buffer.alloc(65536); const n = fs.readSync(fd, b, 0, b.length, 0); const s = b.subarray(0, n);
    if (s.length > 24 && s.readUInt32BE(0) === 0x89504e47) return { width: s.readUInt32BE(16), height: s.readUInt32BE(20) };
    if (s.length > 10 && s.toString('ascii', 0, 3) === 'GIF') return { width: s.readUInt16LE(6), height: s.readUInt16LE(8) };
    if (s.length > 26 && s.toString('ascii', 0, 2) === 'BM') return { width: s.readInt32LE(18), height: Math.abs(s.readInt32LE(22)) };
    if (s.length > 30 && s.toString('ascii', 0, 4) === 'RIFF' && s.toString('ascii', 8, 12) === 'WEBP') {
      const t = s.toString('ascii', 12, 16);
      if (t === 'VP8X') return { width: 1 + s.readUIntLE(24, 3), height: 1 + s.readUIntLE(27, 3) };
      if (t === 'VP8 ') return { width: s.readUInt16LE(26) & 0x3fff, height: s.readUInt16LE(28) & 0x3fff };
      if (t === 'VP8L') { const v = s.readUInt32LE(21); return { width: (v & 0x3fff) + 1, height: ((v >> 14) & 0x3fff) + 1 }; }
    }
    if (s.length > 4 && s[0] === 0xff && s[1] === 0xd8) {
      let i = 2;
      while (i + 9 < s.length) {
        if (s[i] !== 0xff) { i++; continue; }
        const m = s[i + 1];
        if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) return { width: s.readUInt16BE(i + 7), height: s.readUInt16BE(i + 5) };
        i += 2 + s.readUInt16BE(i + 2);
      }
    }
  } catch (e) { /* */ } finally { if (fd != null) try { fs.closeSync(fd); } catch (e) { /* */ } }
  return null;
}
function clean(v, n) { return String(v == null ? '' : v).replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, n || 500); }
function cleanUrl(u) { u = clean(u, 2000); return /^https?:\/\//i.test(u) ? u : ''; }
function cleanOrigin(o) {
  o = o && typeof o === 'object' ? o : {};
  const out = {
    app: clean(o.app, 80), title: clean(o.title, 300), url: cleanUrl(o.url || o.sourceUrl),
    note: clean(o.note || o.notes, 4000), tags: [].concat(o.tags || []).map(t => clean(t, 40)).filter(Boolean).slice(0, 30),
    from: clean(o.from, 30), at: +o.at || Date.now(),
  };
  Object.keys(out).forEach(k => { if (out[k] === '' || (Array.isArray(out[k]) && !out[k].length)) delete out[k]; });
  return out;
}

function init(ctx) {
  const { ipcMain, app, log, ok, shell, fileUrl, deliver, root: rootOverride } = ctx;
  const ROOT = rootOverride || path.join(app.getPath('userData'), 'board-inbox');
  const RESULTS = path.join(ROOT, 'results');
  const RECEIVED = path.join(ROOT, 'received');
  const CFG = path.join(ROOT, '.config.json');
  const recent = [];   // 最近处理记录（给收件箱面板看）
  let cfg = { enabled: true };
  try { cfg = Object.assign(cfg, JSON.parse(fs.readFileSync(CFG, 'utf8'))); } catch (e) { /* */ }
  const sizes = new Map();   // 图片稳定性检测：path -> size|mtime
  let timer = null, watcher = null, busy = false, again = false;
  const pending = new Map();   // requestId -> resolve

  function ensureDirs() {
    for (const d of [ROOT, RESULTS, RECEIVED]) fs.mkdirSync(d, { recursive: true });
    const readme = path.join(ROOT, '使用说明.txt');
    if (!fs.existsSync(readme)) {
      fs.writeFileSync(readme, '\ufeff' + [
        'Pepo 项目画板 · 截图收件箱',
        '',
        '1) 直接放图片：把截图软件（Snipaste / ShareX / Windows 截图工具 等）的「自动保存目录」设成本文件夹，',
        '   新截图会自动放进当前画板（不抢焦点；同一张图不会重复添加，会在画板上定位）。',
        '   放进来的图片会移到 received\\年-月\\ 子文件夹里保存。',
        '',
        '2) 写 JSON 请求（给脚本 / 浏览器扩展 / 其它软件用），文件名 *.json，UTF-8：',
        '   {',
        '     "requestId": "8~128 位字母数字_-（可省略）",',
        '     "createdAt": "ISO 时间（可省略；超过 120 秒的请求会被拒绝 EXPIRED）",',
        '     "purpose": "screenshot | send | folder-board",',
        '     "items": [ { "path": "D:\\\\图\\\\a.png", "sourceUrl": "https://…", "title": "网页标题", "app": "来源软件", "notes": "备注", "tags": ["标签"], "sha256": "可选，校验文件没变" } ],',
        '     "frames": [ { "title": "分组名", "paths": ["…"] } ],   // folder-board 用：每组一个画框',
        '     "target": { "type": "active | new", "title": "新画板标题" },',
        '     "focus": false',
        '   }',
        '   screenshot 只能 1 张；send 最多 200 张；folder-board 最多 500 张，总是新开一个标签。',
        '   注意：JSON 里引用的图片请放在别的文件夹（放在本文件夹根目录的图片会被当成截图直接收走）。',
        '   处理结果写到 results\\<requestId>.json：{ ok, status: done|partial|failed, code, imported, located, skipped[] }',
        '',
        '可在画板「…」菜单 →「截图收件箱…」里关闭。',
      ].join('\r\n'), 'utf8');
    }
  }
  function saveCfg() { try { ensureDirs(); fs.writeFileSync(CFG, JSON.stringify(cfg), 'utf8'); } catch (e) { /* */ } }
  function note(r) { recent.unshift(Object.assign({ at: Date.now() }, r)); if (recent.length > 30) recent.length = 30; }

  function itemFromPath(p, origin, extra) {
    p = path.resolve(String(p || ''));
    const ext = path.extname(p).toLowerCase();
    const sz = imageSize(p) || {};
    return Object.assign({
      id: 'img_' + crypto.randomBytes(6).toString('hex'), type: 'image', path: p, url: fileUrl(p), name: path.basename(p), ext: ext.slice(1),
      sha: sha256File(p), width: sz.width || 0, height: sz.height || 0, origin: cleanOrigin(origin),
    }, extra || {});
  }
  function checkPath(p) {
    if (!p || typeof p !== 'string' || !path.isAbsolute(p)) return 'bad-path';
    if (!IMG.has(path.extname(p).toLowerCase())) return 'type';
    try { if (!fs.statSync(p).isFile()) return 'missing'; } catch (e) { return 'missing'; }
    return '';
  }
  function writeResult(id, res) {
    try { fs.writeFileSync(path.join(RESULTS, id + '.json'), JSON.stringify(Object.assign({ protocol: 1, requestId: id, finishedAt: new Date().toISOString() }, res), null, 1), 'utf8'); } catch (e) { log && log('board p5 result', e && e.message); }
  }
  /** 把 JSON 请求解析成画板投递；出错抛 {code} */
  function parseRequest(j, fileBase) {
    if (!j || typeof j !== 'object') throw Object.assign(new Error('不是 JSON 对象'), { code: 'BAD_REQUEST' });
    const requestId = j.requestId == null ? fileBase : String(j.requestId);
    if (!RID.test(requestId)) throw Object.assign(new Error('requestId 不合法'), { code: 'BAD_REQUEST', requestId: RID.test(fileBase) ? fileBase : '' });
    const purpose = j.purpose == null ? 'send' : String(j.purpose);
    if (!LIMIT[purpose]) throw Object.assign(new Error('purpose 只能是 screenshot / send / folder-board'), { code: 'BAD_REQUEST', requestId });
    if (j.createdAt) { const t = Date.parse(j.createdAt); if (!isFinite(t) || Date.now() - t > MAX_AGE) throw Object.assign(new Error('请求已过期'), { code: 'EXPIRED', requestId }); }
    const skipped = [];
    const conv = raw => {
      const r = typeof raw === 'string' ? { path: raw } : (raw || {});
      const why = checkPath(r.path); if (why) { skipped.push({ name: path.basename(String(r.path || '?')), reason: why }); return null; }
      const it = itemFromPath(r.path, { app: r.app || (j.from && j.from.app), title: r.title, url: r.sourceUrl || r.url, note: r.notes || r.note, tags: r.tags, from: 'inbox' });
      if (r.sha256 && String(r.sha256).toLowerCase() !== it.sha) { skipped.push({ name: it.name, reason: 'changed' }); return null; }
      return it;
    };
    const target = j.target && j.target.type === 'new' ? { type: 'new', title: clean(j.target.title, 80) || '收件箱 ' + new Date().toLocaleString('zh-CN', { hour12: false }) } : { type: 'active' };
    const out = { requestId, purpose, focus: purpose === 'screenshot' ? false : !!j.focus, target, skipped };
    if (purpose === 'folder-board') {
      out.target = { type: 'new', title: target.title || '分组画板' };
      const groups = Array.isArray(j.frames) && j.frames.length ? j.frames : [{ title: out.target.title, paths: (j.items || []).map(x => (x && x.path) || x) }];
      let n = 0;
      out.frames = groups.map(g => ({ title: clean(g && g.title, 80) || '分组', items: [].concat((g && (g.paths || g.items)) || []).map(conv).filter(Boolean) })).filter(g => g.items.length);
      out.frames.forEach(g => { const room = LIMIT['folder-board'] - n; if (g.items.length > room) { g.items.slice(Math.max(0, room)).forEach(x => skipped.push({ name: x.name, reason: 'limit' })); g.items = g.items.slice(0, Math.max(0, room)); } n += g.items.length; });
      out.frames = out.frames.filter(g => g.items.length);
      if (!out.frames.length) throw Object.assign(new Error('没有可用的图片'), { code: 'BAD_REQUEST', requestId, skipped });
      return out;
    }
    const list = Array.isArray(j.items) ? j.items : [];
    if (purpose === 'screenshot' && list.length !== 1) throw Object.assign(new Error('screenshot 只能带 1 张图'), { code: 'BAD_REQUEST', requestId });
    if (list.length > LIMIT[purpose]) throw Object.assign(new Error('一次最多 ' + LIMIT[purpose] + ' 张'), { code: 'BAD_REQUEST', requestId });
    out.items = list.map(conv).filter(Boolean);
    if (!out.items.length) throw Object.assign(new Error('没有可用的图片'), { code: 'BAD_REQUEST', requestId, skipped });
    return out;
  }
  function deliverAndWait(d) {
    return new Promise(resolve => {
      const t = setTimeout(() => { pending.delete(d.requestId); resolve({ code: 'TIMEOUT', imported: 0, located: 0 }); }, 30e3);
      pending.set(d.requestId, r => { clearTimeout(t); pending.delete(d.requestId); resolve(r || {}); });
      try { deliver(d); } catch (e) { clearTimeout(t); pending.delete(d.requestId); resolve({ code: 'NOT_RECEIVING', imported: 0, located: 0, error: e && e.message }); }
    });
  }
  function finish(id, d, r, file) {
    const skipped = (d.skipped || []).concat(r.skipped || []);
    const imported = +r.imported || 0, located = +r.located || 0;
    const code = r.code || (imported + located ? '' : 'NOTHING');
    const status = code && !(imported + located) ? 'failed' : (skipped.length ? 'partial' : 'done');
    writeResult(id, { ok: status !== 'failed', status, code: code || undefined, imported, located, skipped, board: r.board || undefined });
    note({ file, purpose: d.purpose, status, imported, located, skipped: skipped.length, code: code || '' });
    log && log('board p5 inbox', JSON.stringify({ purpose: d.purpose, status, imported, located, skipped: skipped.length, code }));
  }
  async function handleJson(f) {
    const full = path.join(ROOT, f), base = f.replace(/\.json$/i, '');
    const claimed = full.replace(/\.json$/i, '.processing');
    try { fs.renameSync(full, claimed); } catch (e) { return; }   // 被别人认领 / 还在写
    let d = null;
    try {
      let txt = fs.readFileSync(claimed, 'utf8'); if (txt.charCodeAt(0) === 0xfeff) txt = txt.slice(1);
      d = parseRequest(JSON.parse(txt), base);
    } catch (e) {
      const id = (e && e.requestId) || (RID.test(base) ? base : 'r_' + Date.now());
      writeResult(id, { ok: false, status: 'failed', code: (e && e.code) || 'BAD_REQUEST', error: e && e.message, imported: 0, skipped: (e && e.skipped) || [] });
      note({ file: f, purpose: '?', status: 'failed', code: (e && e.code) || 'BAD_REQUEST', imported: 0 });
      try { fs.unlinkSync(claimed); } catch (x) { /* */ }
      return;
    }
    const r = await deliverAndWait(d);
    finish(d.requestId, d, r, f);
    try { fs.unlinkSync(claimed); } catch (x) { /* */ }
  }
  async function handleImage(f) {
    const full = path.join(ROOT, f);
    const now = new Date(), sub = path.join(RECEIVED, now.getFullYear() + '-' + String(now.getMonth() + 1).padStart(2, '0'));
    fs.mkdirSync(sub, { recursive: true });
    const ext = path.extname(f), stem = path.basename(f, ext);
    let dest = path.join(sub, f), i = 1;
    while (fs.existsSync(dest)) dest = path.join(sub, stem + '_' + (i++) + ext);
    try { fs.renameSync(full, dest); } catch (e) { return; }   // 还被截图软件占用：下一轮再试
    const id = 'img_' + now.getTime().toString(36) + crypto.randomBytes(3).toString('hex');
    const d = { requestId: id, purpose: 'screenshot', focus: false, target: { type: 'active' }, skipped: [], items: [itemFromPath(dest, { app: '截图收件箱', title: f, from: 'inbox' })] };
    const r = await deliverAndWait(d);
    finish(id, d, r, f);
  }
  function housekeep() {
    const now = Date.now();
    try { for (const f of fs.readdirSync(RESULTS)) { const p = path.join(RESULTS, f); try { if (now - fs.statSync(p).mtimeMs > 24 * 3600e3) fs.unlinkSync(p); } catch (e) { /* */ } } } catch (e) { /* */ }
    try { for (const f of fs.readdirSync(ROOT)) if (/\.processing$/i.test(f)) { const p = path.join(ROOT, f); try { if (now - fs.statSync(p).mtimeMs > 3600e3) fs.unlinkSync(p); } catch (e) { /* */ } } } catch (e) { /* */ }
  }
  async function scan() {
    if (!cfg.enabled) return;
    if (busy) { again = true; return; }
    busy = true;
    try {
      ensureDirs();
      const ents = fs.readdirSync(ROOT, { withFileTypes: true }).filter(e => e.isFile() && !/^[.~]/.test(e.name));
      for (const e of ents) {
        const full = path.join(ROOT, e.name), ext = path.extname(e.name).toLowerCase();
        let st; try { st = fs.statSync(full); } catch (x) { continue; }
        if (Date.now() - st.mtimeMs < 400) { again = true; continue; }   // 刚写入，等它写完
        if (ext === '.json') await handleJson(e.name);
        else if (IMG.has(ext)) {
          const sig = st.size + '|' + st.mtimeMs;   // 连续两轮大小不变才处理
          if (sizes.get(full) !== sig) { sizes.set(full, sig); again = true; continue; }
          sizes.delete(full);
          await handleImage(e.name);
        }
      }
    } catch (e) { log && log('board p5 scan', e && e.message); }
    finally {
      busy = false;
      if (again) { again = false; setTimeout(() => scan(), 700); }
    }
  }
  function start() {
    stop();
    if (!cfg.enabled) return;
    try { ensureDirs(); housekeep(); } catch (e) { log && log('board p5 dirs', e && e.message); return; }
    timer = setInterval(() => scan(), 2000);
    try { watcher = fs.watch(ROOT, () => setTimeout(() => scan(), 150)); watcher.on('error', () => { try { watcher.close(); } catch (e) { /* */ } watcher = null; }); } catch (e) { watcher = null; }
    setTimeout(() => scan(), 1500);
  }
  function stop() {
    if (timer) { clearInterval(timer); timer = null; }
    if (watcher) { try { watcher.close(); } catch (e) { /* */ } watcher = null; }
  }

  if (ipcMain) {
    ipcMain.handle('board:p5Done', ok(async (r) => { const fn = r && pending.get(r.requestId); if (fn) fn(r); return !!fn; }));
    ipcMain.handle('board:p5InboxInfo', ok(async () => ({ enabled: !!cfg.enabled, dir: ROOT, recent: recent.slice(0, 20) })));
    ipcMain.handle('board:p5InboxSet', ok(async (on) => { cfg.enabled = !!on; saveCfg(); if (cfg.enabled) start(); else stop(); return { enabled: cfg.enabled, dir: ROOT }; }));
    ipcMain.handle('board:p5InboxOpen', ok(async () => { ensureDirs(); if (shell) await shell.openPath(ROOT); return ROOT; }));
    ipcMain.handle('board:p5OpenUrl', ok(async (u) => { u = cleanUrl(u); if (!u) throw Object.assign(new Error('只能打开 http / https 网址'), { code: 'EBAD' }); if (shell) await shell.openExternal(u); return u; }));
  }

  /* ---------- 剪贴板 / PDF / 画板打包（20261204-p5） ---------- */
  const { dialog, getBoardWin, openProject, libDir } = ctx;
  const parentWin = () => { const w = getBoardWin && getBoardWin(); return w && !w.isDestroyed() ? w : undefined; };
  const PASTE = path.join(path.dirname(ROOT), 'board-paste');
  function clipRead() {
    let clipboard = null; try { clipboard = require('electron').clipboard; } catch (e) { /* */ }
    if (!clipboard) return { text: '', files: [], image: null };
    const out = { text: '', files: [], image: null };
    try { out.text = clipboard.readText() || ''; } catch (e) { /* */ }
    try {   // Windows 资源管理器复制的文件（CF_HDROP 的 FileNameW 只给第一项）
      const fmts = clipboard.availableFormats ? clipboard.availableFormats() : [];
      if (process.platform === 'win32' && typeof clipboard.readBuffer === 'function') {
        const b = clipboard.readBuffer('FileNameW');
        if (b && b.length) { const p = b.toString('ucs2').replace(/\u0000+$/g, '').split('\u0000')[0]; if (p && fs.existsSync(p)) out.files.push(p); }
      }
      out.formats = fmts;
    } catch (e) { /* */ }
    try {
      const img = clipboard.readImage();
      if (img && !img.isEmpty()) {
        fs.mkdirSync(PASTE, { recursive: true });
        const f = path.join(PASTE, '粘贴_' + new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14) + '_' + crypto.randomBytes(2).toString('hex') + '.png');
        fs.writeFileSync(f, img.toPNG());
        out.image = itemFromPath(f, { app: '剪贴板', from: 'paste' });
      }
    } catch (e) { log && log('board p5 clip', e && e.message); }
    out.files = out.files.filter(p => IMG.has(path.extname(p).toLowerCase())).map(p => itemFromPath(p, { from: 'paste' }));
    return out;
  }
  /** 把 JPEG 包成单页 PDF（页面尺寸 = 图片像素按 72dpi，长边不超过 14400pt） */
  function jpegPdf(jpg, w, h) {
    const k = Math.min(1, 14400 / Math.max(w, h)), pw = +(w * k).toFixed(2), ph = +(h * k).toFixed(2);
    const content = 'q ' + pw + ' 0 0 ' + ph + ' 0 0 cm /Im0 Do Q';
    const objs = [
      '<< /Type /Catalog /Pages 2 0 R >>',
      '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
      '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ' + pw + ' ' + ph + '] /Resources << /XObject << /Im0 4 0 R >> >> /Contents 5 0 R >>',
      null,
      '<< /Length ' + content.length + ' >>\nstream\n' + content + '\nendstream',
    ];
    const parts = [Buffer.from('%PDF-1.4\n%\xe2\xe3\xcf\xd3\n', 'latin1')]; const offs = []; let len = parts[0].length;
    objs.forEach((o, i) => {
      offs.push(len);
      const b = o != null ? Buffer.from((i + 1) + ' 0 obj\n' + o + '\nendobj\n', 'latin1')
        : Buffer.concat([Buffer.from((i + 1) + ' 0 obj\n<< /Type /XObject /Subtype /Image /Width ' + w + ' /Height ' + h + ' /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ' + jpg.length + ' >>\nstream\n', 'latin1'), jpg, Buffer.from('\nendstream\nendobj\n', 'latin1')]);
      parts.push(b); len += b.length;
    });
    const xref = 'xref\n0 ' + (objs.length + 1) + '\n0000000000 65535 f \n' + offs.map(o => String(o).padStart(10, '0') + ' 00000 n \n').join('') + 'trailer\n<< /Size ' + (objs.length + 1) + ' /Root 1 0 R >>\nstartxref\n' + len + '\n%%EOF\n';
    parts.push(Buffer.from(xref, 'latin1'));
    return Buffer.concat(parts);
  }
  function safeName(s) { return String(s || '画板').replace(/[\\/:*?"<>|]+/g, '_').replace(/\s*\*$/, '').slice(0, 80) || '画板'; }
  if (ipcMain) {
    ipcMain.handle('board:p5Clip', ok(async () => clipRead()));
    ipcMain.handle('board:p5Pdf', ok(async (o) => {
      o = o || {}; const w = getBoardWin && getBoardWin(); if (!w || w.isDestroyed()) throw Object.assign(new Error('画板未打开'), { code: 'ENOWIN' });
      const R = o.rect ? { x: Math.max(0, Math.round(o.rect.x)), y: Math.max(0, Math.round(o.rect.y)), width: Math.max(1, Math.round(o.rect.width)), height: Math.max(1, Math.round(o.rect.height)) } : undefined;
      const img = await w.webContents.capturePage(R); const sz = img.getSize();
      const r = await dialog.showSaveDialog(parentWin(), { title: '导出 PDF', defaultPath: safeName(o.name) + '.pdf', filters: [{ name: 'PDF', extensions: ['pdf'] }] });
      if (r.canceled || !r.filePath) return null;
      fs.writeFileSync(r.filePath, jpegPdf(img.toJPEG(92), sz.width, sz.height));
      return { path: r.filePath, width: sz.width, height: sz.height };
    }));
    /* 打包：画板 JSON + 用到的图片 → .pepoboard.zip（换电脑也能打开） */
    ipcMain.handle('board:p5PackExport', ok(async (o) => {
      o = o || {}; const doc = o.doc; if (!doc || !Array.isArray(doc.items)) throw Object.assign(new Error('无内容'), { code: 'EBAD' });
      const r = await dialog.showSaveDialog(parentWin(), { title: '导出画板包', defaultPath: safeName(o.name) + '.pepoboard.zip', filters: [{ name: 'Pepo 画板包', extensions: ['zip'] }] });
      if (r.canceled || !r.filePath) return null;
      const files = [], used = new Map(), missing = [];
      const items = doc.items.map(it => {
        const p = it.path; if (!p || (it.type !== 'image' && it.type !== 'mind' && !/^(video|audio|file)$/.test(it.type))) return it;   // 20261205-p6
        if (!used.has(p)) {
          let buf = null; try { buf = fs.readFileSync(p); } catch (e) { missing.push(path.basename(p)); return it; }
          let nm = path.basename(p), i = 1; const names = new Set([...used.values()]);
          while (names.has('assets/' + nm)) nm = path.basename(p, path.extname(p)) + '_' + (i++) + path.extname(p);
          used.set(p, 'assets/' + nm); files.push(['assets/' + nm, buf]);
        }
        const out = Object.assign({}, it, { packSrc: used.get(p) }); delete out.path; delete out.url; return out;
      });
      files.unshift(['board.pepoboard.json', JSON.stringify(Object.assign({}, doc, { items, packedAt: new Date().toISOString(), pepoPack: 1 }), null, 1)]);
      const zw = require('./board_p4')._t.zipWrite;
      fs.writeFileSync(r.filePath, zw(files));
      return { path: r.filePath, files: files.length - 1, missing };
    }));
    /* 保存文本文件（SVG / Markdown） */
    ipcMain.handle('board:p5SaveText', ok(async (o) => {
      o = o || {}; const text = String(o.text == null ? '' : o.text); if (text.length > 50e6) throw Object.assign(new Error('内容过大'), { code: 'EBAD' });
      const filters = Array.isArray(o.filters) ? o.filters.filter(f => f && typeof f.name === 'string' && Array.isArray(f.extensions)).map(f => ({ name: f.name.slice(0, 40), extensions: f.extensions.map(x => String(x).replace(/[^A-Za-z0-9]/g, '').slice(0, 8)).filter(Boolean) })) : [];
      const r = await dialog.showSaveDialog(parentWin(), { title: '保存', defaultPath: safeName(String(o.name || '导出.txt').replace(/\.[A-Za-z0-9]+$/, '')) + (String(o.name || '').match(/\.[A-Za-z0-9]+$/) || ['.txt'])[0], filters });
      if (r.canceled || !r.filePath) return null;
      fs.writeFileSync(r.filePath, text, 'utf8');
      return { path: r.filePath };
    }));
    ipcMain.handle('board:p5PackImport', ok(async (file) => {
      let f = file;
      if (!f) { const r = await dialog.showOpenDialog(parentWin(), { title: '导入画板包', properties: ['openFile'], filters: [{ name: 'Pepo 画板包', extensions: ['zip'] }] }); if (r.canceled || !r.filePaths.length) return null; f = r.filePaths[0]; }
      const z = require('./board_p4')._t.zipRead(fs.readFileSync(f));
      const main = z['board.pepoboard.json']; if (!main) throw Object.assign(new Error('不是 Pepo 画板包（缺 board.pepoboard.json）'), { code: 'EBAD' });
      const base = path.basename(f).replace(/\.zip$/i, '').replace(/\.pepoboard$/i, '');
      const root = (libDir && libDir()) || path.join(app.getPath('documents'), 'Pepo 画板');
      let dir = path.join(root, safeName(base)), i = 1; while (fs.existsSync(dir)) dir = path.join(root, safeName(base) + ' (' + (i++) + ')');
      fs.mkdirSync(path.join(dir, 'assets'), { recursive: true });
      let n = 0;
      for (const [name, buf] of Object.entries(z)) {
        if (!/^assets\/[^/\\]+$/.test(name) || name.includes('..')) continue;   // 只解出 assets 下的平铺文件，防目录穿越
        fs.writeFileSync(path.join(dir, name), buf); n++;
      }
      const dest = path.join(dir, safeName(base) + '.pepoboard.json');
      let doc; try { doc = JSON.parse(Buffer.isBuffer(main) ? main.toString('utf8') : String(main)); } catch (e) { throw Object.assign(new Error('画板包里的画板文件已损坏'), { code: 'EBAD' }); }
      if (!doc || !Array.isArray(doc.items)) throw Object.assign(new Error('画板包里的画板文件已损坏'), { code: 'EBAD' });
      doc.items = doc.items.map(it => {   // 包内相对路径 → 本机绝对路径
        if (!it || typeof it.packSrc !== 'string' || !/^assets\/[^/\\]+$/.test(it.packSrc) || it.packSrc.includes('..')) return it;
        const abs = path.join(dir, it.packSrc); const out = Object.assign({}, it, { path: abs, url: fileUrl ? fileUrl(abs) : 'file:///' + abs.replace(/\\/g, '/') }); delete out.packSrc; return out;
      });
      delete doc.pepoPack; delete doc.packedAt;
      fs.writeFileSync(dest, JSON.stringify(doc, null, 1));
      if (openProject) await openProject(dest);
      return { path: dest, assets: n };
    }));
  }
  return { start, stop, scan, itemFromPath, parseRequest, done: r => { const fn = r && pending.get(r.requestId); if (fn) fn(r); }, dir: ROOT, cfg: () => cfg };
}

module.exports = { init, _t: { imageSize, sha256File, cleanOrigin } };
