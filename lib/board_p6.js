'use strict';
/**
 * 20261205-p6 第六期（画板宿主端）
 * - 媒体：视频 / 音频 / 附件分类、大文件策略（复制 / 链接）、GIF 帧与视频封面存盘
 * - 导出：任意文件保存（PNG 倍率 / 背景由渲染端离屏绘制）、整张画板导出 Word（含图片）
 * - 字体导入（TTF / OTF / WOFF / WOFF2 ≤20 MB，存 userData\board-fonts）
 * - 屏幕取色坐标、标题栏浅色 / 深色
 * - 画板库：批量移动 / 删除 / 导出、迁移存放位置
 * - 只读 / 被占用检测（<画板>.lock 心跳）
 * - 新窗口打开画板（子窗口，与主画板窗口互不影响）
 * - 浏览器扩展采集的图片同时放进画板（可开关）
 * 只在本机读写文件，不联网。
 */
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');

const VIDEO_EXT = new Set(['.mp4', '.webm', '.mov', '.m4v', '.mkv', '.ogv', '.avi']);
const AUDIO_EXT = new Set(['.mp3', '.wav', '.ogg', '.oga', '.m4a', '.flac', '.aac', '.opus']);
const IMAGE_EXT = new Set(['.jpg', '.jpeg', '.jfif', '.png', '.webp', '.gif', '.bmp', '.tif', '.tiff', '.avif', '.svg', '.heic', '.jxl', '.psd', '.ico']);
const FONT_EXT = new Set(['.ttf', '.otf', '.woff', '.woff2']);
const LOCK_STALE_MS = 3 * 60 * 1000;

function kindOf(p) {
  const e = path.extname(String(p || '')).toLowerCase();
  if (IMAGE_EXT.has(e)) return 'image';
  if (VIDEO_EXT.has(e)) return 'video';
  if (AUDIO_EXT.has(e)) return 'audio';
  return 'file';
}
const safeName = s => String(s || '未命名').replace(/[\\/:*?"<>|\r\n]+/g, '_').trim().slice(0, 80) || '未命名';
const xenc = s => String(s == null ? '' : s).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/* ---------- Word（含图片）---------- */
function buildDocx(blocks, title, zipWrite) {
  const media = []; let rid = 10;
  const P = (text, style) => '<w:p>' + (style ? '<w:pPr><w:pStyle w:val="' + style + '"/></w:pPr>' : '') + String(text || '').split('\n').map((ln, i) => (i ? '<w:r><w:br/></w:r>' : '') + '<w:r><w:t xml:space="preserve">' + xenc(ln) + '</w:t></w:r>').join('') + '</w:p>';
  const IMG = (buf, ext, w, h, name) => {
    const id = 'rId' + (++rid), n = media.length + 1, fn = 'image' + n + '.' + ext;
    media.push({ id, fn, buf, ext });
    const maxW = 6.0 * 914400, emuW0 = Math.round((w || 400) * 9525), emuH0 = Math.round((h || 300) * 9525);
    const k = Math.min(1, maxW / emuW0), cx = Math.round(emuW0 * k), cy = Math.round(emuH0 * k);
    return '<w:p><w:r><w:drawing><wp:inline distT="0" distB="0" distL="0" distR="0"><wp:extent cx="' + cx + '" cy="' + cy + '"/><wp:docPr id="' + n + '" name="' + xenc(name || fn) + '"/>'
      + '<a:graphic xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture">'
      + '<pic:nvPicPr><pic:cNvPr id="' + n + '" name="' + fn + '"/><pic:cNvPicPr/></pic:nvPicPr><pic:blipFill><a:blip r:embed="' + id + '"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill>'
      + '<pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="' + cx + '" cy="' + cy + '"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>';
  };
  const body = [P(title || '画板', 'Title')];
  for (const b of blocks) {
    if (!b) continue;
    if (b.buf) body.push(IMG(b.buf, b.ext, b.w, b.h, b.name));   // 图片块也带 h（高度），必须先判断
    else if (b.h) body.push(P(b.h, 'Heading' + Math.max(1, Math.min(4, b.level || 1))));
    else if (b.p != null) body.push(P(b.p, b.style || null));
  }
  const H = (id, name, sz) => '<w:style w:type="paragraph" w:styleId="' + id + '"><w:name w:val="' + name + '"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/><w:pPr><w:keepNext/><w:spacing w:before="200" w:after="80"/></w:pPr><w:rPr><w:b/><w:sz w:val="' + sz + '"/></w:rPr></w:style>';
  const styles = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Microsoft YaHei" w:eastAsia="Microsoft YaHei" w:hAnsi="Microsoft YaHei"/><w:sz w:val="21"/></w:rPr></w:rPrDefault></w:docDefaults>'
    + '<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:pPr><w:spacing w:after="80"/></w:pPr></w:style>'
    + H('Title', 'Title', 44) + H('Heading1', 'heading 1', 34) + H('Heading2', 'heading 2', 28) + H('Heading3', 'heading 3', 24) + H('Heading4', 'heading 4', 22)
    + '<w:style w:type="paragraph" w:styleId="Caption"><w:name w:val="caption"/><w:basedOn w:val="Normal"/><w:rPr><w:color w:val="808080"/><w:sz w:val="18"/></w:rPr></w:style></w:styles>';
  const docXml = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing"><w:body>'
    + body.join('') + '<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1200" w:right="1100" w:bottom="1200" w:left="1100" w:header="600" w:footer="600" w:gutter="0"/></w:sectPr></w:body></w:document>';
  const rels = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>'
    + media.map(m => '<Relationship Id="' + m.id + '" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/' + m.fn + '"/>').join('') + '</Relationships>';
  const files = [
    ['[Content_Types].xml', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Default Extension="png" ContentType="image/png"/><Default Extension="jpeg" ContentType="image/jpeg"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/></Types>'],
    ['_rels/.rels', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>'],
    ['word/_rels/document.xml.rels', rels],
    ['word/document.xml', docXml],
    ['word/styles.xml', styles],
  ];
  media.forEach(m => files.push(['word/media/' + m.fn, m.buf]));
  return { buf: zipWrite(files), images: media.length };
}

function init(ctx) {
  const { ipcMain, app, log, ok, shell, dialog, fileUrl, getBoardWin, BrowserWindow, p2Read, p2Write, mgr, deliver, itemFromPath, setChrome, boardHtml, preload, resolveItemSrc, zipWrite } = ctx;
  const UD = (() => { try { return app.getPath('userData'); } catch (e) { return os.tmpdir(); } })();
  const FONTS = path.join(UD, 'board-fonts');
  const FRAMES = path.join(UD, 'board-paste', 'frames');
  const parentWin = e => { try { const w = e && e.sender && BrowserWindow && BrowserWindow.fromWebContents(e.sender); if (w && !w.isDestroyed()) return w; } catch (x) { /* */ } const w = getBoardWin && getBoardWin(); return w && !w.isDestroyed() ? w : undefined; };
  /* 带事件的 ok（子窗口操作要知道是哪个窗口发来的） */
  const okE = fn => async (e, ...a) => {
    try { return { ok: true, data: await fn(e, ...a) }; }
    catch (err) { return { ok: false, error: (err && err.message) || String(err), code: (err && err.code) || 'EFAIL' }; }
  };
  const bigMB = () => { const v = +(p2Read().p6BigMB); return v > 0 ? v : 200; };

  /** 给 addPaths 用：按扩展名分出 image / video / audio / file，大文件默认「链接原文件」 */
  function classify(p) {
    const kind = kindOf(p);
    let size = 0; try { size = fs.statSync(p).size; } catch (e) { /* */ }
    if (kind === 'image') return { type: 'image' };
    return { type: kind, x6: { size, link: size > bigMB() * 1024 * 1024, ext: path.extname(p).slice(1).toLowerCase() } };
  }

  /* ---------- 通用：保存文件（PNG / SVG / JSON …）---------- */
  ipcMain.handle('board:p6SaveFile', okE(async (e, o) => {
    o = o || {};
    const filters = (Array.isArray(o.filters) ? o.filters : []).map(f => ({ name: String(f.name || '文件').slice(0, 40), extensions: (f.extensions || []).map(x => String(x).replace(/[^\w]/g, '')).filter(Boolean).slice(0, 6) })).filter(f => f.extensions.length);
    let dest = o.path;
    if (!dest) {
      const r = await dialog.showSaveDialog(parentWin(e), { title: String(o.title || '保存'), defaultPath: safeName(o.name), filters: filters.length ? filters : undefined });
      if (r.canceled || !r.filePath) return null;
      dest = r.filePath;
    }
    const buf = o.base64 != null ? Buffer.from(String(o.base64).replace(/^data:[^,]*,/, ''), 'base64') : Buffer.from(String(o.text || ''), 'utf8');
    fs.writeFileSync(dest, buf);
    return { path: dest, bytes: buf.length };
  }));

  /* ---------- GIF 帧 / 视频封面 → PNG 文件（放进画板用）---------- */
  ipcMain.handle('board:p6SaveFrame', ok(async (o) => {
    o = o || {};
    const m = /^data:image\/(png|jpeg|webp);base64,/.exec(String(o.dataURL || ''));
    if (!m) throw Object.assign(new Error('图片数据无效'), { code: 'EBAD' });
    fs.mkdirSync(FRAMES, { recursive: true });
    const ext = m[1] === 'jpeg' ? 'jpg' : m[1];
    const nm = safeName(o.name || 'frame').replace(/\.[a-z0-9]+$/i, '') + '_' + Date.now().toString(36) + '.' + ext;
    const p = path.join(FRAMES, nm);
    fs.writeFileSync(p, Buffer.from(String(o.dataURL).slice(m[0].length), 'base64'));
    return { path: p, url: fileUrl(p), name: nm };
  }));
  ipcMain.handle('board:p6FileInfo', ok(async (p) => {
    p = String(p || ''); if (!path.isAbsolute(p)) return { exists: false };
    try { const st = fs.statSync(p); return { exists: true, size: st.size, mtime: st.mtimeMs, kind: kindOf(p) }; } catch (e) { return { exists: false }; }
  }));
  ipcMain.handle('board:p6BigMB', ok(async (v) => { if (v != null) p2Write({ p6BigMB: Math.max(1, Math.min(100000, +v || 200)) }); return bigMB(); }));
  ipcMain.handle('board:p6OpenPath', ok(async (p) => { p = String(p || ''); if (!path.isAbsolute(p) || !fs.existsSync(p)) throw Object.assign(new Error('文件不存在'), { code: 'ENOENT' }); const r = await shell.openPath(p); if (r) throw new Error(r); return true; }));
  ipcMain.handle('board:p6CopyFile', okE(async (e, p) => {
    p = String(p || ''); if (!path.isAbsolute(p) || !fs.existsSync(p)) throw Object.assign(new Error('文件不存在'), { code: 'ENOENT' });
    const r = await dialog.showSaveDialog(parentWin(e), { title: '另存附件', defaultPath: path.basename(p) });
    if (r.canceled || !r.filePath) return null;
    fs.copyFileSync(p, r.filePath); return { path: r.filePath };
  }));

  /* ---------- 整张画板导出 Word ---------- */
  ipcMain.handle('board:p6Docx', okE(async (e, o) => {
    o = o || {};
    const { nativeImage } = require('electron');
    const blocks = [];
    let skipped = 0;
    for (const b of (Array.isArray(o.blocks) ? o.blocks : []).slice(0, 5000)) {
      if (!b) continue;
      if (b.img || b.dataURL) {
        let img = null;
        try {
          if (b.dataURL) img = nativeImage.createFromDataURL(String(b.dataURL));
          else if (path.isAbsolute(String(b.img)) && fs.existsSync(b.img)) img = nativeImage.createFromPath(String(b.img));
        } catch (x) { img = null; }
        if (!img || img.isEmpty()) { skipped++; if (b.name) blocks.push({ p: '［图片无法读取：' + b.name + '］', style: 'Caption' }); continue; }
        const sz = img.getSize(); const mx = Math.max(sz.width, sz.height);
        if (mx > 2400) img = img.resize(sz.width >= sz.height ? { width: 2400, quality: 'good' } : { height: 2400, quality: 'good' });
        const s2 = img.getSize();
        const ext = /\.(jpe?g)$/i.test(String(b.img || '')) ? 'jpeg' : 'png';
        blocks.push({ buf: ext === 'jpeg' ? img.toJPEG(88) : img.toPNG(), ext, w: b.w || s2.width, h: b.h || (b.w ? Math.round(b.w * s2.height / s2.width) : s2.height), name: b.name });
        if (b.name) blocks.push({ p: b.name, style: 'Caption' });
      } else if (b.h) blocks.push({ h: String(b.h).slice(0, 500), level: b.level });
      else if (b.p != null) blocks.push({ p: String(b.p).slice(0, 20000) });
    }
    const r = await dialog.showSaveDialog(parentWin(e), { title: '导出 Word', defaultPath: safeName(o.title || '画板') + '.docx', filters: [{ name: 'Word 文档', extensions: ['docx'] }] });
    if (r.canceled || !r.filePath) return null;
    const out = buildDocx(blocks, o.title, zipWrite);
    fs.writeFileSync(r.filePath, out.buf);
    return { path: r.filePath, images: out.images, skipped };
  }));

  /* ---------- 字体导入 ---------- */
  function fontList(withData) {
    if (!fs.existsSync(FONTS)) return [];
    return fs.readdirSync(FONTS).filter(f => FONT_EXT.has(path.extname(f).toLowerCase())).slice(0, 60).map(f => {
      const p = path.join(FONTS, f), fam = 'PepoFont-' + f.replace(/\.[^.]+$/, '');
      const o = { family: fam, label: f.replace(/\.[^.]+$/, ''), file: f, size: fs.statSync(p).size };
      if (withData) o.base64 = fs.readFileSync(p).toString('base64');
      return o;
    });
  }
  ipcMain.handle('board:p6Fonts', ok(async () => fontList(true)));
  ipcMain.handle('board:p6FontImport', okE(async (e) => {
    const r = await dialog.showOpenDialog(parentWin(e), { title: '导入字体', properties: ['openFile', 'multiSelections'], filters: [{ name: '字体（TTF / OTF / WOFF / WOFF2）', extensions: ['ttf', 'otf', 'woff', 'woff2'] }] });
    if (r.canceled || !r.filePaths.length) return null;
    fs.mkdirSync(FONTS, { recursive: true });
    const added = [], bad = [];
    for (const f of r.filePaths) {
      const ext = path.extname(f).toLowerCase();
      let st; try { st = fs.statSync(f); } catch (x) { bad.push(path.basename(f)); continue; }
      if (!FONT_EXT.has(ext) || st.size > 20 * 1024 * 1024 || st.size < 100) { bad.push(path.basename(f)); continue; }
      const nm = path.basename(f).replace(/[^\w\u4e00-\u9fa5.\- ]+/g, '_');
      fs.copyFileSync(f, path.join(FONTS, nm)); added.push(nm);
    }
    return { added, bad, fonts: fontList(true) };
  }));
  ipcMain.handle('board:p6FontRemove', ok(async (file) => { const p = path.join(FONTS, path.basename(String(file || ''))); if (fs.existsSync(p)) fs.unlinkSync(p); return fontList(false); }));

  /* ---------- 屏幕取色坐标 / 标题栏颜色 ---------- */
  ipcMain.handle('board:p6Bytes', ok(async (p) => {   // GIF 逐帧分析用：只读图片 / 视频原始字节（≤ 80 MB）
    p = String(p || ''); if (!path.isAbsolute(p) || !fs.existsSync(p)) throw Object.assign(new Error('文件不存在'), { code: 'ENOENT' });
    if (!/\.(gif|webp|png|apng)$/i.test(p)) throw Object.assign(new Error('只支持 GIF / WebP / APNG'), { code: 'EBAD' });
    const st = fs.statSync(p); if (st.size > 80 * 1024 * 1024) throw Object.assign(new Error('文件太大（> 80 MB）'), { code: 'EBIG' });
    return fs.readFileSync(p).toString('base64');
  }));
  ipcMain.handle('board:p6Capture', okE(async (e, R) => {   // 截发起窗口（主窗口或新窗口）的一块区域，供分块高倍率导出
    const wc = e.sender; const r = R ? { x: Math.max(0, Math.round(R.x)), y: Math.max(0, Math.round(R.y)), width: Math.max(1, Math.round(R.width)), height: Math.max(1, Math.round(R.height)) } : undefined;
    const img = await wc.capturePage(r); const sz = img.getSize();
    return { dataURL: img.toDataURL(), width: sz.width, height: sz.height };
  }));
  ipcMain.handle('board:p6Cursor', okE(async (e) => {
    const { screen } = require('electron');
    const pt = screen.getCursorScreenPoint();
    const w = parentWin(e); let win = null;
    try { if (w) { const b = w.getContentBounds(); win = { x: pt.x - b.x, y: pt.y - b.y }; } } catch (x) { /* */ }
    const d = screen.getDisplayNearestPoint(pt);
    return { x: pt.x, y: pt.y, win, scale: d ? d.scaleFactor : 1 };
  }));
  ipcMain.handle('board:p6Chrome', okE(async (e, theme) => {
    const light = theme === 'light';
    const pair = light ? ['#f5f5f7', '#1d1d1f'] : ['#1e1e1e', '#f5f5f7'];
    p2Write({ p6Chrome: pair });
    const w = parentWin(e);
    if (setChrome && w) setChrome(w, pair[0], pair[1]);
    return pair;
  }));

  /* ---------- 只读 / 被占用检测（<画板>.lock）---------- */
  const me = { pid: process.pid, host: os.hostname(), user: (() => { try { return os.userInfo().username; } catch (e) { return ''; } })() };
  const lockOf = p => String(p) + '.lock';
  const okBoard = p => { p = String(p || ''); if (!path.isAbsolute(p) || !/\.json$/i.test(p)) throw Object.assign(new Error('画板路径无效'), { code: 'EBAD' }); return p; };
  ipcMain.handle('board:p6Lock', ok(async (o) => {
    o = o || {}; const p = okBoard(o.path), lf = lockOf(p);
    let cur = null; try { cur = JSON.parse(fs.readFileSync(lf, 'utf8')); } catch (e) { cur = null; }
    const fresh = cur && Date.now() - (+cur.at || 0) < LOCK_STALE_MS;
    const mine = !!(cur && cur.host === me.host && cur.pid === me.pid && cur.token === o.token);
    let writable = true; try { fs.accessSync(p, fs.constants.W_OK); } catch (e) { writable = !fs.existsSync(p); }
    try { fs.accessSync(path.dirname(p), fs.constants.W_OK); } catch (e) { writable = false; }
    if (o.op === 'check') return { locked: !!(fresh && !mine), sameHost: !!(cur && cur.host === me.host), host: cur && cur.host, user: cur && cur.user, at: cur && cur.at, writable };
    if (o.op === 'take') {
      if (fresh && !mine && !o.force) return { taken: false, host: cur.host, user: cur.user, at: cur.at };
      try { fs.writeFileSync(lf, JSON.stringify(Object.assign({}, me, { at: Date.now(), token: String(o.token || '') }))); } catch (e) { return { taken: false, writable: false }; }
      return { taken: true };
    }
    if (o.op === 'release') { if (mine || !fresh) { try { fs.unlinkSync(lf); } catch (e) { /* */ } } return { released: true }; }
    throw Object.assign(new Error('未知操作'), { code: 'EBAD' });
  }));

  /* ---------- 画板库：批量 / 迁移 ---------- */
  const libDir = () => (ctx.libDir && ctx.libDir()) || null;
  const thumbOf = p => ctx.thumbOf ? ctx.thumbOf(p) : null;
  const guard = p => { const r = path.resolve(String(p || '')); if (!/\.pepoboard\.json$/i.test(r)) throw Object.assign(new Error('只能操作 .pepoboard.json 画板文件'), { code: 'EBAD' }); return r; };
  function assetsOf(p) {   // 画板引用的相对路径素材（assets/…）
    try {
      const d = JSON.parse(fs.readFileSync(p, 'utf8')); const out = new Set();
      for (const it of d.items || []) { const s = it && it.src; if (s && typeof s === 'string' && !path.isAbsolute(s) && !/^[a-z]+:/i.test(s) && !s.includes('..')) out.add(s.replace(/\\/g, '/')); }
      return [...out];
    } catch (e) { return []; }
  }
  ipcMain.handle('board:p6LibBatch', okE(async (e, o) => {
    o = o || {}; const root = libDir(); const paths = (Array.isArray(o.paths) ? o.paths : []).map(guard);
    if (!paths.length) throw Object.assign(new Error('没有选中画板'), { code: 'EBAD' });
    const done = [], failed = [];
    if (o.op === 'move') {
      if (!root) throw new Error('画板库位置未知');
      const dir = path.resolve(root, String(o.folder || ''));
      if (!dir.toLowerCase().startsWith(path.resolve(root).toLowerCase())) throw Object.assign(new Error('目标文件夹无效'), { code: 'EBAD' });
      fs.mkdirSync(dir, { recursive: true });
      for (const p of paths) {
        try {
          if (path.dirname(p).toLowerCase() === dir.toLowerCase()) { done.push(p); continue; }
          const dest = path.join(dir, path.basename(p));
          if (fs.existsSync(dest)) throw new Error('目标已有同名画板');
          for (const a of assetsOf(p)) { const s = path.join(path.dirname(p), a), t = path.join(dir, a); if (fs.existsSync(s) && !fs.existsSync(t)) { fs.mkdirSync(path.dirname(t), { recursive: true }); fs.copyFileSync(s, t); } }
          fs.renameSync(p, dest);
          try { const a = thumbOf(p), b = thumbOf(dest); if (a && fs.existsSync(a)) fs.renameSync(a, b); } catch (x) { /* */ }
          p2Write({ recentBoards: (p2Read().recentBoards || []).map(x => x.toLowerCase() === p.toLowerCase() ? dest : x) });
          done.push(dest);
        } catch (x) { failed.push(path.basename(p) + '：' + x.message); }
      }
      return { op: 'move', done, failed };
    }
    if (o.op === 'trash') {
      for (const p of paths) { try { await shell.trashItem(p); done.push(p); } catch (x) { failed.push(path.basename(p) + '：' + x.message); } }
      const set = new Set(done.map(x => x.toLowerCase()));
      p2Write({ recentBoards: (p2Read().recentBoards || []).filter(x => !set.has(x.toLowerCase())) });
      return { op: 'trash', done, failed };
    }
    if (o.op === 'export') {
      const r = await dialog.showOpenDialog(parentWin(e), { title: '导出到文件夹', properties: ['openDirectory', 'createDirectory'] });
      if (r.canceled || !r.filePaths.length) return null;
      const out = r.filePaths[0];
      for (const p of paths) {
        try {
          const sub = path.join(out, path.basename(p).replace(/\.pepoboard\.json$/i, ''));
          fs.mkdirSync(sub, { recursive: true });
          fs.copyFileSync(p, path.join(sub, path.basename(p)));
          for (const a of assetsOf(p)) { const s = path.join(path.dirname(p), a), t = path.join(sub, a); if (fs.existsSync(s)) { fs.mkdirSync(path.dirname(t), { recursive: true }); fs.copyFileSync(s, t); } }
          done.push(sub);
        } catch (x) { failed.push(path.basename(p) + '：' + x.message); }
      }
      return { op: 'export', dir: out, done, failed };
    }
    throw Object.assign(new Error('未知操作'), { code: 'EBAD' });
  }));
  ipcMain.handle('board:p6LibMigrate', okE(async (e, o) => {
    o = o || {}; const old = libDir();
    if (o.op === 'deleteOld') {
      const p = path.resolve(String(o.dir || ''));
      if (!o.dir || !fs.existsSync(p) || (old && p.toLowerCase() === path.resolve(old).toLowerCase())) throw Object.assign(new Error('旧目录无效'), { code: 'EBAD' });
      await shell.trashItem(p); return { trashed: p };
    }
    const r = o.dir && (o.mode === 'merge' || o.mode === 'use') ? { canceled: false, filePaths: [path.resolve(String(o.dir))] } : await dialog.showOpenDialog(parentWin(e), { title: '选择新的画板库位置（建议空文件夹）', defaultPath: old || undefined, properties: ['openDirectory', 'createDirectory'] });
    if (r.canceled || !r.filePaths.length) return null;
    const dest = r.filePaths[0];
    if (old && path.resolve(dest).toLowerCase() === path.resolve(old).toLowerCase()) return { dir: dest, same: true };
    if (old && path.resolve(dest).toLowerCase().startsWith(path.resolve(old).toLowerCase() + path.sep)) throw Object.assign(new Error('新位置不能在旧画板库里面'), { code: 'EBAD' });
    const has = (() => { try { return fs.readdirSync(dest).some(f => /\.pepoboard\.json$/i.test(f) || fs.statSync(path.join(dest, f)).isDirectory()); } catch (x) { return false; } })();
    if (has && o.mode !== 'merge' && o.mode !== 'use') return { dir: dest, existing: true, old };
    let copied = 0;
    if (o.mode !== 'use' && old && fs.existsSync(old)) {
      const walk = (s, t) => {
        for (const ent of fs.readdirSync(s, { withFileTypes: true })) {
          const a = path.join(s, ent.name), b = path.join(t, ent.name);
          if (ent.isDirectory()) { fs.mkdirSync(b, { recursive: true }); walk(a, b); }
          else if (ent.isFile() && !fs.existsSync(b)) { fs.copyFileSync(a, b); copied++; }
        }
      };
      fs.mkdirSync(dest, { recursive: true }); walk(old, dest);
      const mapP = x => (x && x.toLowerCase().startsWith(path.resolve(old).toLowerCase() + path.sep)) ? path.join(dest, x.slice(path.resolve(old).length + 1)) : x;
      p2Write({ recentBoards: (p2Read().recentBoards || []).map(mapP) });
    }
    p2Write({ libraryDir: dest });
    log && log('board p6 migrate', JSON.stringify({ copied, mode: o.mode || 'copy' }));
    return { dir: dest, old, copied };
  }));

  /* ---------- 新窗口打开画板（子窗口） ---------- */
  const subs = new Set();
  ipcMain.handle('board:p6NewWindow', ok(async (o) => {
    o = o || {}; const p = o.path ? path.resolve(String(o.path)) : '';
    if (p && !fs.existsSync(p)) throw Object.assign(new Error('画板文件不存在'), { code: 'ENOENT' });
    const main = getBoardWin && getBoardWin(); let b = null; try { b = main && !main.isDestroyed() ? main.getBounds() : null; } catch (e) { /* */ }
    const pair = p2Read().p6Chrome || ['#1e1e1e', '#f5f5f7'];
    const w = new BrowserWindow({ width: b ? Math.max(800, b.width - 80) : 1100, height: b ? Math.max(560, b.height - 60) : 740, x: b ? b.x + 40 : undefined, y: b ? b.y + 40 : undefined, minWidth: 640, minHeight: 420, title: 'Pepo · 画板（新窗口）', backgroundColor: pair[0], autoHideMenuBar: true, show: false,
      webPreferences: { preload, contextIsolation: true, nodeIntegration: false, sandbox: false, webSecurity: false } });
    w.removeMenu();
    subs.add(w);
    let canClose = false;
    w.on('close', ev => {
      if (canClose) return; ev.preventDefault();
      w.webContents.executeJavaScript('window.__p6sub && window.__p6sub.dirty()', true).then(async dirty => {
        if (!dirty) { canClose = true; w.close(); return; }
        const r = await dialog.showMessageBox(w, { type: 'question', buttons: ['保存', '不保存', '取消'], defaultId: 0, cancelId: 2, noLink: true, title: '未保存的画板', message: '这个窗口里的画板有未保存的更改，要保存吗？' });
        if (r.response === 2) return;
        if (r.response === 0) { const okSave = await w.webContents.executeJavaScript('window.__p6sub.save()', true).catch(() => false); if (!okSave) return; }
        canClose = true; w.close();
      }).catch(() => { canClose = true; w.close(); });
    });
    w.on('closed', () => subs.delete(w));
    w.once('ready-to-show', () => { try { if (setChrome) setChrome(w, pair[0], pair[1]); } catch (e) { /* */ } w.show(); });
    await w.loadFile(boardHtml(), { query: { p6sub: '1', path: p } });
    log && log('board p6 window', JSON.stringify({ subs: subs.size, hasPath: !!p }));
    return { windows: subs.size };
  }));
  ipcMain.handle('board:p6ReadDoc', ok(async (p) => {
    p = path.resolve(String(p || '')); const doc = JSON.parse(fs.readFileSync(p, 'utf8'));
    if (!doc || typeof doc !== 'object') throw Object.assign(new Error('画板文件无效'), { code: 'EBAD' });
    const items = (doc.items || []).map(it => resolveItemSrc(it, path.dirname(p)));
    return { path: p, name: doc.name || path.basename(p), camera: doc.camera || { x: 0, y: 0, zoom: 1 }, canvasGrayscale: !!doc.canvasGrayscale, items, links: Array.isArray(doc.links) ? doc.links : [], p6: doc.p6 && typeof doc.p6 === 'object' ? doc.p6 : null };
  }));
  ipcMain.handle('board:p6SubWin', okE(async (e, op, v) => {
    const w = BrowserWindow.fromWebContents(e.sender); if (!w || w.isDestroyed() || !subs.has(w)) throw Object.assign(new Error('不是子窗口'), { code: 'EBAD' });
    if (op === 'top') { w.setAlwaysOnTop(!!v, 'floating'); return !!v; }
    if (op === 'title') { w.setTitle('Pepo · ' + String(v || '画板') + '（新窗口）'); return true; }
    if (op === 'close') { w.close(); return true; }
    return false;
  }));

  /* ---------- 浏览器扩展采集 → 同时放进画板 ---------- */
  const collectOn = () => !!p2Read().p6CollectToBoard;
  ipcMain.handle('board:p6Collect', ok(async (v) => { if (v != null) p2Write({ p6CollectToBoard: !!v }); return collectOn(); }));
  global.__pepoBoardCollect = (item, result) => {
    try {
      if (!collectOn() || !item || !result || !result.id || !/^(image|screenshot)$/.test(item.kind || '')) return;
      const lib = mgr && mgr.current && mgr.current(); if (!lib || !lib.getMany) return;
      const row = (lib.getMany([result.id]) || [])[0]; const p = row && row.path; if (!p || !fs.existsSync(p) || kindOf(p) !== 'image') return;
      const it = itemFromPath(p, { from: 'extension', app: '浏览器扩展', title: item.title || item.pageTitle || '', url: item.pageUrl || item.url || '' });
      deliver({ requestId: 'ext_' + Date.now().toString(36) + crypto.randomBytes(3).toString('hex'), purpose: 'send', focus: false, target: { type: 'active' }, skipped: [], items: [it], toast: '浏览器扩展：已放入画板' });
      log && log('board p6 collect', result.duplicate ? 'dup' : 'new');
    } catch (e) { log && log('board p6 collect', e && e.message); }
  };

  return { classify, kindOf, bigMB };
}

module.exports = { init, _t: { kindOf, buildDocx, VIDEO_EXT, AUDIO_EXT } };
