'use strict';
/**
 * Pepo 项目画板 · 第四期（20261204-p4）宿主侧：
 *  - 思维导图导入 / 导出：XMind（新版 content.json / 旧版 content.xml）、Markdown、OPML（幕布等）、FreeMind .mm、Word .docx、纯文本
 *  - 画板库：库目录扫描 / 最近打开 / 缩略图 / 重命名 / 复制 / 删除到回收站 / 新建文件夹
 *  - 自定义模板：存为模板 / 列表 / 删除
 *  - 导出 PNG / 复制为图片（截取画布区域）、Ctrl+拖出到其它软件
 * 只参考灵感画布的交互思路，代码为自写。
 */
const path = require('path');
const fs = require('fs');
const zlib = require('zlib');
const crypto = require('crypto');
const { pathToFileURL } = require('url');

/* ---------------- ZIP（读 / 写，够用即可） ---------------- */
const CRC_T = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
function crc32(buf) { let c = 0xFFFFFFFF; for (let i = 0; i < buf.length; i++) c = CRC_T[(c ^ buf[i]) & 0xFF] ^ (c >>> 8); return (c ^ 0xFFFFFFFF) >>> 0; }
function zipRead(buf) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 66000); i--) if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) throw Object.assign(new Error('不是有效的 zip 文件'), { code: 'EBAD' });
  const n = buf.readUInt16LE(eocd + 10); let p = buf.readUInt32LE(eocd + 16);
  const out = {};
  for (let k = 0; k < n; k++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) break;
    const method = buf.readUInt16LE(p + 10), csize = buf.readUInt32LE(p + 20);
    const nl = buf.readUInt16LE(p + 28), el = buf.readUInt16LE(p + 30), cl = buf.readUInt16LE(p + 32), lo = buf.readUInt32LE(p + 42);
    const name = buf.slice(p + 46, p + 46 + nl).toString('utf8');
    p += 46 + nl + el + cl;
    const ds = lo + 30 + buf.readUInt16LE(lo + 26) + buf.readUInt16LE(lo + 28);
    const raw = buf.slice(ds, ds + csize);
    try { out[name] = method === 8 ? zlib.inflateRawSync(raw) : raw; } catch (e) { /* 跳过坏条目 */ }
  }
  return out;
}
function zipWrite(files) {   // files: [[name, Buffer|string]]
  const locals = [], centrals = []; let off = 0;
  for (const [name, data0] of files) {
    const data = Buffer.isBuffer(data0) ? data0 : Buffer.from(String(data0), 'utf8');
    const nm = Buffer.from(name, 'utf8'), comp = zlib.deflateRawSync(data), crc = crc32(data);
    const lh = Buffer.alloc(30); lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(0x0800, 6); lh.writeUInt16LE(8, 8);
    lh.writeUInt32LE(0, 10); lh.writeUInt32LE(crc, 14); lh.writeUInt32LE(comp.length, 18); lh.writeUInt32LE(data.length, 22); lh.writeUInt16LE(nm.length, 26); lh.writeUInt16LE(0, 28);
    const ch = Buffer.alloc(46); ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(0x0800, 8); ch.writeUInt16LE(8, 10);
    ch.writeUInt32LE(0, 12); ch.writeUInt32LE(crc, 16); ch.writeUInt32LE(comp.length, 20); ch.writeUInt32LE(data.length, 24); ch.writeUInt16LE(nm.length, 28); ch.writeUInt32LE(off, 42);
    locals.push(lh, nm, comp); centrals.push(ch, nm);
    off += 30 + nm.length + comp.length;
  }
  const cd = Buffer.concat(centrals);
  const e = Buffer.alloc(22); e.writeUInt32LE(0x06054b50, 0); e.writeUInt16LE(files.length, 8); e.writeUInt16LE(files.length, 10); e.writeUInt32LE(cd.length, 12); e.writeUInt32LE(off, 16);
  return Buffer.concat(locals.concat([cd, e]));
}

/* ---------------- 极简 XML ---------------- */
const ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0' };
function xdec(s) { return String(s || '').replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (m, k) => k[0] === '#' ? String.fromCodePoint(k[1] === 'x' || k[1] === 'X' ? parseInt(k.slice(2), 16) : +k.slice(1)) : (ENT[k] != null ? ENT[k] : m)); }
function xenc(s) { return String(s == null ? '' : s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, ''); }
function xparse(src) {
  const root = { name: '#root', attrs: {}, kids: [], text: '' }; const st = [root];
  const re = /<!--[\s\S]*?-->|<!\[CDATA\[([\s\S]*?)\]\]>|<\?[\s\S]*?\?>|<!DOCTYPE[^>]*>|<(\/?)([^\s>\/]+)([^>]*?)(\/?)>|([^<]+)/gi;
  let m;
  while ((m = re.exec(src))) {
    const top = st[st.length - 1];
    if (m[1] != null) { top.text += m[1]; continue; }
    if (m[6] != null) { top.text += xdec(m[6]); continue; }
    if (!m[3]) continue;
    if (m[2] === '/') { for (let i = st.length - 1; i > 0; i--) if (st[i].name === m[3]) { st.length = i; break; } continue; }
    const node = { name: m[3], attrs: {}, kids: [], text: '' };
    m[4].replace(/([^\s=]+)\s*=\s*("([^"]*)"|'([^']*)')/g, (_, k, __, a, b) => { node.attrs[k] = xdec(a != null ? a : b); return ''; });
    top.kids.push(node);
    if (!m[5]) st.push(node);
  }
  return root;
}
const xkids = (n, name) => (n ? n.kids.filter(k => k.name === name || k.name.split(':').pop() === name) : []);
const xfind = (n, name) => { if (!n) return null; for (const k of n.kids) { if (k.name === name || k.name.split(':').pop() === name) return k; const r = xfind(k, name); if (r) return r; } return null; };
const xall = (n, name, out) => { out = out || []; if (!n) return out; for (const k of n.kids) { if (k.name === name || k.name.split(':').pop() === name) out.push(k); xall(k, name, out); } return out; };
const xtext = n => (n ? n.text + n.kids.map(xtext).join('') : '');

/* ---------------- 导图树 {text, children[]} ---------------- */
const T = (text, children) => ({ text: String(text == null ? '' : text).trim() || '（空）', children: children || [] });
function countTree(t) { return 1 + (t.children || []).reduce((a, c) => a + countTree(c), 0); }
function fromIndented(lines, rootName) {
  // lines: [{lv, text}]
  const items = lines.filter(l => l.text && l.text.trim());
  if (!items.length) return T(rootName || '导图');
  let root, rest;
  const minLv = Math.min(...items.map(l => l.lv));
  const tops = items.filter(l => l.lv === minLv);
  if (tops.length === 1 && items[0].lv === minLv) { root = T(items[0].text); rest = items.slice(1); }
  else { root = T(rootName || '导图'); rest = items; }
  const stack = [{ lv: (tops.length === 1 && items[0].lv === minLv) ? minLv : minLv - 1, node: root }];
  for (const l of rest) {
    while (stack.length > 1 && stack[stack.length - 1].lv >= l.lv) stack.pop();
    const n = T(l.text); stack[stack.length - 1].node.children.push(n); stack.push({ lv: l.lv, node: n });
  }
  return root;
}
function parseMarkdown(src, rootName) {
  const lines = []; let hLv = 0, inCode = false;
  for (const raw of String(src).split(/\r?\n/)) {
    if (/^\s*```/.test(raw)) { inCode = !inCode; continue; }
    if (inCode || !raw.trim()) continue;
    let m = raw.match(/^(#{1,6})\s+(.*)$/);
    if (m) { hLv = m[1].length; lines.push({ lv: hLv * 100, text: clean(m[2]) }); continue; }
    m = raw.match(/^(\s*)([-*+]|\d+[.)])\s+(.*)$/);
    const ind = (raw.match(/^\s*/)[0].replace(/\t/g, '    ').length);
    if (m) { lines.push({ lv: hLv * 100 + 10 + Math.floor(ind / 2), text: clean(m[3]) }); continue; }
    lines.push({ lv: hLv * 100 + 10 + Math.floor(ind / 2), text: clean(raw) });
  }
  return fromIndented(lines, rootName);
  function clean(s) { return String(s).replace(/!\[[^\]]*\]\([^)]*\)/g, '').replace(/\[([^\]]+)\]\([^)]*\)/g, '$1').replace(/[*_`~]+/g, '').replace(/^\[[ xX]\]\s*/, '').trim(); }
}
function parseText(src, rootName) {
  return fromIndented(String(src).split(/\r?\n/).map(l => ({ lv: Math.floor(l.match(/^\s*/)[0].replace(/\t/g, '    ').length / 2), text: l.replace(/^\s*([-*+•·]|\d+[.)、])?\s*/, '') })), rootName);
}
function parseOPML(src, rootName) {
  const x = xparse(src); const body = xfind(x, 'body'); const title = xtext(xfind(x, 'title')).trim();
  const conv = n => T(n.attrs.text || n.attrs.title || n.attrs._note || '', xkids(n, 'outline').map(conv));
  const outs = xkids(body, 'outline').map(conv);
  if (outs.length === 1) return outs[0];
  return T(title || rootName || '导图', outs);
}
function parseFreeMind(src, rootName) {
  const x = xparse(src); const map = xfind(x, 'map'); const top = xkids(map, 'node');
  const conv = n => { let t = n.attrs.TEXT || n.attrs.text || ''; if (!t) { const rc = xfind(n, 'richcontent'); t = rc ? xtext(rc).replace(/\s+/g, ' ').trim() : ''; } return T(t, xkids(n, 'node').map(conv)); };
  if (top.length === 1) return conv(top[0]);
  return T(rootName || '导图', top.map(conv));
}
function parseXMind(buf, rootName) {
  const z = zipRead(buf);
  if (z['content.json']) {
    const sheets = JSON.parse(z['content.json'].toString('utf8'));
    const conv = t => { const ch = (t.children && (t.children.attached || [])) || []; const det = (t.children && t.children.detached) || []; return T(t.title || '', ch.concat(det).map(conv)); };
    const trees = (Array.isArray(sheets) ? sheets : [sheets]).filter(s => s && s.rootTopic).map(s => conv(s.rootTopic));
    if (!trees.length) throw Object.assign(new Error('XMind 文件里没有导图'), { code: 'EBAD' });
    return trees;
  }
  if (z['content.xml']) {
    const x = xparse(z['content.xml'].toString('utf8'));
    const conv = t => { const title = xtext(xkids(t, 'title')[0]).trim(); const ch = []; xkids(t, 'children').forEach(c => xkids(c, 'topics').forEach(ts => xkids(ts, 'topic').forEach(k => ch.push(conv(k))))); return T(title, ch); };
    const trees = xall(x, 'sheet').map(s => xkids(s, 'topic')[0]).filter(Boolean).map(conv);
    if (!trees.length) throw Object.assign(new Error('XMind 文件里没有导图'), { code: 'EBAD' });
    return trees;
  }
  throw Object.assign(new Error('无法识别的 XMind 文件（缺少 content.json / content.xml）'), { code: 'EBAD' });
}
function parseDocx(buf, rootName) {
  const z = zipRead(buf); const doc = z['word/document.xml'];
  if (!doc) throw Object.assign(new Error('不是有效的 Word 文档（.docx）'), { code: 'EBAD' });
  // 样式名 → 标题级别（中文 Word 的样式 id 常是数字）
  const lvOf = {};
  if (z['word/styles.xml']) {
    xall(xparse(z['word/styles.xml'].toString('utf8')), 'style').forEach(s => {
      const id = s.attrs['w:styleId']; const nm = ((xkids(s, 'name')[0] || {}).attrs || {})['w:val'] || '';
      const ol = xfind(s, 'outlineLvl');
      let lv = null; const m = nm.match(/heading\s*(\d)/i) || nm.match(/标题\s*(\d)/);
      if (/^title$/i.test(nm) || nm === '标题') lv = 0; else if (m) lv = +m[1]; else if (ol) lv = +ol.attrs['w:val'] + 1;
      if (id && lv != null) lvOf[id] = lv;
    });
  }
  const lines = []; let lastH = 0;
  xall(xparse(doc.toString('utf8')), 'p').forEach(p => {
    const text = xall(p, 't').map(xtext).join('').trim(); if (!text) return;
    const ppr = xkids(p, 'pPr')[0]; const sid = ppr && xkids(ppr, 'pStyle')[0] && xkids(ppr, 'pStyle')[0].attrs['w:val'];
    let lv = sid != null ? (lvOf[sid] != null ? lvOf[sid] : (/^heading(\d)$/i.test(sid) ? +sid.slice(7) : (/^\d$/.test(sid) ? +sid : (/^title$/i.test(sid) ? 0 : null)))) : null;
    const ol = ppr && xfind(ppr, 'outlineLvl'); if (lv == null && ol) lv = +ol.attrs['w:val'] + 1;
    if (lv != null) { lastH = lv; lines.push({ lv: lv * 100, text: text.slice(0, 200) }); return; }
    const numPr = ppr && xfind(ppr, 'numPr'); const il = numPr && xfind(numPr, 'ilvl');
    lines.push({ lv: lastH * 100 + 10 + (il ? +il.attrs['w:val'] : 0), text: text.slice(0, 200), body: !numPr });
  });
  // 有标题时：标题 + 列表进导图，普通正文段落不进（否则整篇正文都变节点）；全文没有标题才按段落 / 列表生成
  const hasH = lines.some(l => l.lv % 100 === 0 && l.body === undefined);
  return fromIndented(hasH ? lines.filter(l => !l.body) : lines, rootName);
}
function importFile(file) {
  const ext = path.extname(file).toLowerCase(); const base = path.basename(file, ext);
  let trees;
  if (ext === '.xmind') trees = parseXMind(fs.readFileSync(file), base);
  else if (ext === '.docx') trees = [parseDocx(fs.readFileSync(file), base)];
  else {
    let s = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
    if (ext === '.opml' || /<opml[\s>]/i.test(s.slice(0, 500))) trees = [parseOPML(s, base)];
    else if (ext === '.mm') trees = [parseFreeMind(s, base)];
    else if (ext === '.md' || ext === '.markdown') trees = [parseMarkdown(s, base)];
    else trees = [parseText(s, base)];
  }
  return { name: base, format: ext.slice(1), trees, nodes: trees.reduce((a, t) => a + countTree(t), 0) };
}

/* ---------------- 导出 ---------------- */
function toMarkdown(t) {
  const out = ['# ' + t.text, ''];
  (function walk(n, d) { (n.children || []).forEach(c => { if (d <= 2) { out.push('#'.repeat(d + 1) + ' ' + c.text); } else out.push('  '.repeat(d - 3) + '- ' + c.text); walk(c, d + 1); }); })(t, 1);
  return out.join('\n') + '\n';
}
function toText(t) { const out = []; (function walk(n, d) { out.push('\t'.repeat(d) + n.text); (n.children || []).forEach(c => walk(c, d + 1)); })(t, 0); return out.join('\r\n') + '\r\n'; }
function toOPML(t) {
  const o = n => '<outline text="' + xenc(n.text) + '"' + ((n.children || []).length ? '>' + n.children.map(o).join('') + '</outline>' : '/>');
  return '<?xml version="1.0" encoding="UTF-8"?>\n<opml version="2.0"><head><title>' + xenc(t.text) + '</title></head><body>' + o(t) + '</body></opml>\n';
}
function toFreeMind(t) {
  const o = n => '<node TEXT="' + xenc(n.text) + '"' + ((n.children || []).length ? '>' + n.children.map(o).join('') + '</node>' : '/>');
  return '<map version="1.0.1">' + o(t) + '</map>\n';
}
function toXMind(t) {
  const id = () => crypto.randomBytes(12).toString('hex');
  const conv = n => { const o = { id: id(), class: 'topic', title: n.text }; if ((n.children || []).length) o.children = { attached: n.children.map(conv) }; return o; };
  const root = conv(t); root.structureClass = 'org.xmind.ui.logic.right';
  const content = [{ id: id(), class: 'sheet', title: t.text, rootTopic: root }];
  return zipWrite([
    ['content.json', JSON.stringify(content)],
    ['metadata.json', JSON.stringify({ creator: { name: 'Pepo', version: '4' } })],
    ['manifest.json', JSON.stringify({ 'file-entries': { 'content.json': {}, 'metadata.json': {} } })],
  ]);
}
function toDocx(t) {
  const P = (text, style, ind) => '<w:p><w:pPr>' + (style ? '<w:pStyle w:val="' + style + '"/>' : '') + (ind ? '<w:ind w:left="' + ind + '"/>' : '') + '</w:pPr><w:r><w:t xml:space="preserve">' + xenc(text) + '</w:t></w:r></w:p>';
  const body = [P(t.text, 'Title')];
  (function walk(n, d) { (n.children || []).forEach(c => { body.push(d <= 4 ? P(c.text, 'Heading' + d) : P('• ' + c.text, null, 360 * (d - 4))); walk(c, d + 1); }); })(t, 1);
  const H = (id, name, sz, lvl) => '<w:style w:type="paragraph" w:styleId="' + id + '"><w:name w:val="' + name + '"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/><w:pPr><w:keepNext/><w:spacing w:before="200" w:after="80"/>' + (lvl != null ? '<w:outlineLvl w:val="' + lvl + '"/>' : '') + '</w:pPr><w:rPr><w:b/><w:sz w:val="' + sz + '"/></w:rPr></w:style>';
  const styles = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Microsoft YaHei" w:eastAsia="Microsoft YaHei" w:hAnsi="Microsoft YaHei"/><w:sz w:val="22"/></w:rPr></w:rPrDefault></w:docDefaults><w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:qFormat/></w:style>'
    + H('Title', 'Title', 44, null) + H('Heading1', 'heading 1', 36, 0) + H('Heading2', 'heading 2', 30, 1) + H('Heading3', 'heading 3', 26, 2) + H('Heading4', 'heading 4', 24, 3) + '</w:styles>';
  const docXml = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>' + body.join('') + '<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="851" w:footer="992" w:gutter="0"/></w:sectPr></w:body></w:document>';
  return zipWrite([
    ['[Content_Types].xml', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/></Types>'],
    ['_rels/.rels', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>'],
    ['word/_rels/document.xml.rels', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>'],
    ['word/document.xml', docXml],
    ['word/styles.xml', styles],
  ]);
}
const EXPORTERS = { md: [toMarkdown, 'Markdown', 'md'], xmind: [toXMind, 'XMind', 'xmind'], docx: [toDocx, 'Word 文档', 'docx'], opml: [toOPML, 'OPML（幕布等）', 'opml'], mm: [toFreeMind, 'FreeMind', 'mm'], txt: [toText, '纯文本大纲', 'txt'] };
function sanitizeTree(t, depth) { depth = depth || 0; if (!t || depth > 60) return T('（空）'); return T(String(t.text || '').slice(0, 2000), (Array.isArray(t.children) ? t.children : []).slice(0, 2000).map(c => sanitizeTree(c, depth + 1))); }
function exportTree(tree, fmt, dest) {
  const ex = EXPORTERS[fmt]; if (!ex) throw Object.assign(new Error('不支持的格式 ' + fmt), { code: 'EBAD' });
  const data = ex[0](sanitizeTree(tree));
  fs.writeFileSync(dest, data);
  return { path: dest, bytes: Buffer.byteLength(data) };
}

/* ---------------- 安装到宿主 ---------------- */
function init(ctx) {
  const { ipcMain, dialog, app, log, ok, getBoardWin, fileUrl, p2Read, p2Write, shell } = ctx;
  const UD = (() => { try { return app.getPath('userData'); } catch (e) { return null; } })();
  const THUMBS = UD && path.join(UD, 'board-thumbs');
  const TPLS = UD && path.join(UD, 'board-templates');
  const parentWin = () => { const w = getBoardWin(); return w && !w.isDestroyed() ? w : undefined; };
  const thumbOf = p => THUMBS && path.join(THUMBS, crypto.createHash('sha1').update(path.resolve(String(p)).toLowerCase()).digest('hex').slice(0, 20) + '.png');
  function libDir() {
    const st = p2Read();
    if (st.libraryDir) return st.libraryDir;
    try { return path.join(app.getPath('documents'), 'Pepo画板'); } catch (e) { return UD ? path.join(UD, 'boards') : null; }
  }
  function addRecent(p) {
    if (!p) return;
    const st = p2Read(); const rec = (st.recentBoards || []).filter(x => x && x.toLowerCase() !== String(p).toLowerCase());
    rec.unshift(String(p)); p2Write({ recentBoards: rec.slice(0, 30) });
  }
  function boardInfo(p, root) {
    let st; try { st = fs.statSync(p); } catch (e) { return null; }
    let items = null, name = path.basename(p).replace(/\.pepoboard\.json$/i, '').replace(/\.json$/i, '');
    try { if (st.size < 20 * 1024 * 1024) { const d = JSON.parse(fs.readFileSync(p, 'utf8')); items = Array.isArray(d.items) ? d.items.length : null; } } catch (e) { /* */ }
    const th = thumbOf(p); let thumb = '';
    try { if (th && fs.existsSync(th)) thumb = fileUrl(th) + '?t=' + Math.round(fs.statSync(th).mtimeMs); } catch (e) { /* */ }
    return { path: p, name, folder: root ? path.relative(root, path.dirname(p)) : '', mtime: st.mtimeMs, size: st.size, items, thumb };
  }
  function scanLib(root) {
    const boards = [], folders = [];
    const walk = (d, depth) => {
      let ents; try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch (e) { return; }
      for (const e of ents) {
        const p = path.join(d, e.name);
        if (e.isDirectory()) { if (/^(assets|\.|node_modules)/i.test(e.name) || depth > 4) continue; folders.push(path.relative(root, p)); walk(p, depth + 1); }
        else if (/\.pepoboard\.json$/i.test(e.name) && boards.length < 500) { const b = boardInfo(p, root); if (b) boards.push(b); }
      }
    };
    if (root && fs.existsSync(root)) walk(root, 0);
    return { boards: boards.sort((a, b) => b.mtime - a.mtime), folders };
  }
  const guard = (p, root) => { const r = path.resolve(String(p || '')); if (!/\.pepoboard\.json$/i.test(r)) throw Object.assign(new Error('只能操作 .pepoboard.json 画板文件'), { code: 'EBAD' }); return r; };

  ipcMain.handle('board:mindImport', ok(async (filePath) => {
    let f = filePath;
    if (!f) {
      const r = await dialog.showOpenDialog(parentWin(), { title: '导入思维导图', properties: ['openFile'], filters: [
        { name: '导图 / 大纲', extensions: ['xmind', 'md', 'markdown', 'opml', 'mm', 'docx', 'txt'] },
        { name: '所有文件', extensions: ['*'] }] });
      if (r.canceled || !r.filePaths.length) return null;
      f = r.filePaths[0];
    }
    const out = importFile(f);
    log && log('board p4 mindImport', path.basename(f), out.format, out.nodes);
    return out;
  }));
  ipcMain.handle('board:mindExport', ok(async (o) => {
    o = o || {}; const fmt = String(o.format || 'md'); const ex = EXPORTERS[fmt];
    if (!ex) throw Object.assign(new Error('不支持的格式'), { code: 'EBAD' });
    let dest = o.path;
    if (!dest) {
      const nm = String((o.tree && o.tree.text) || '导图').replace(/[\\/:*?"<>|\r\n]+/g, '_').slice(0, 60);
      const r = await dialog.showSaveDialog(parentWin(), { title: '导出思维导图（' + ex[1] + '）', defaultPath: nm + '.' + ex[2], filters: [{ name: ex[1], extensions: [ex[2]] }] });
      if (r.canceled || !r.filePath) return null;
      dest = r.filePath;
    }
    return exportTree(o.tree, fmt, dest);
  }));
  ipcMain.handle('board:mindToText', ok(async (o) => { const ex = EXPORTERS[(o && o.format) || 'md']; return ex ? String(ex[0](sanitizeTree(o.tree))) : ''; }));

  /* 截取画布区域：导出 PNG / 复制为图片 / 存缩略图 */
  async function capture(rect) {
    const w = getBoardWin(); if (!w || w.isDestroyed()) throw Object.assign(new Error('画板未打开'), { code: 'ENOWIN' });
    const r = rect ? { x: Math.max(0, Math.round(rect.x)), y: Math.max(0, Math.round(rect.y)), width: Math.max(1, Math.round(rect.width)), height: Math.max(1, Math.round(rect.height)) } : undefined;
    return await w.webContents.capturePage(r);
  }
  ipcMain.handle('board:capture', ok(async (o) => {
    o = o || {};
    const img = await capture(o.rect);
    const sz = img.getSize();
    if (o.copy) { require('electron').clipboard.writeImage(img); return { copied: true, width: sz.width, height: sz.height }; }
    const r = await dialog.showSaveDialog(parentWin(), { title: '导出 PNG', defaultPath: String(o.name || '画板').replace(/[\\/:*?"<>|]+/g, '_') + '.png', filters: [{ name: 'PNG', extensions: ['png'] }] });
    if (r.canceled || !r.filePath) return null;
    fs.writeFileSync(r.filePath, img.toPNG());
    return { path: r.filePath, width: sz.width, height: sz.height };
  }));
  ipcMain.handle('board:saveThumb', ok(async (o) => {
    o = o || {}; if (!o.path || !THUMBS) return null;
    const img = await capture(o.rect);
    if (img.isEmpty && img.isEmpty()) return null;
    const sz = img.getSize(); const k = Math.min(1, 480 / Math.max(1, sz.width));
    const small = k < 1 ? img.resize({ width: Math.round(sz.width * k), quality: 'good' }) : img;
    fs.mkdirSync(THUMBS, { recursive: true });
    fs.writeFileSync(thumbOf(o.path), small.toPNG());
    return { ok: true };
  }));
  ipcMain.on('board:startDrag', (e, p) => {
    try {
      p = String(p || ''); if (!p || !path.isAbsolute(p) || !fs.existsSync(p)) return;
      const { nativeImage } = require('electron');
      let icon = nativeImage.createFromPath(p);
      if (!icon || icon.isEmpty()) icon = nativeImage.createFromPath(process.execPath);
      else icon = icon.resize({ width: 96 });
      e.sender.startDrag({ file: p, icon });
    } catch (err) { log && log('board p4 startDrag', err && err.message); }
  });

  /* 画板库 */
  ipcMain.handle('board:library', ok(async () => {
    const root = libDir();
    const lib = scanLib(root);
    const rec = (p2Read().recentBoards || []).map(p => boardInfo(p, null)).filter(Boolean).slice(0, 20);
    return { dir: root, exists: !!(root && fs.existsSync(root)), boards: lib.boards, folders: lib.folders, recent: rec };
  }));
  ipcMain.handle('board:libraryOp', ok(async (o) => {
    o = o || {}; const root = libDir();
    switch (o.op) {
      case 'setDir': {
        const r = await dialog.showOpenDialog(parentWin(), { title: '选择画板库文件夹', defaultPath: root || undefined, properties: ['openDirectory', 'createDirectory'] });
        if (r.canceled || !r.filePaths.length) return null;
        p2Write({ libraryDir: r.filePaths[0] }); return { dir: r.filePaths[0] };
      }
      case 'mkdir': {
        const nm = String(o.name || '').replace(/[\\/:*?"<>|]+/g, '_').trim(); if (!nm) throw new Error('名称为空');
        const d = path.join(root, String(o.folder || ''), nm); if (!path.resolve(d).startsWith(path.resolve(root))) throw new Error('路径无效');
        fs.mkdirSync(d, { recursive: true }); return { dir: d };
      }
      case 'rename': {
        const p = guard(o.path); const nm = String(o.name || '').replace(/[\\/:*?"<>|]+/g, '_').trim(); if (!nm) throw new Error('名称为空');
        const dest = path.join(path.dirname(p), nm + '.pepoboard.json');
        if (fs.existsSync(dest)) throw Object.assign(new Error('已有同名画板'), { code: 'EEXIST' });
        fs.renameSync(p, dest);
        try { const a = thumbOf(p), b = thumbOf(dest); if (fs.existsSync(a)) fs.renameSync(a, b); } catch (e) { /* */ }
        p2Write({ recentBoards: (p2Read().recentBoards || []).map(x => x.toLowerCase() === p.toLowerCase() ? dest : x) });
        return { path: dest };
      }
      case 'duplicate': {
        const p = guard(o.path); const base = p.replace(/\.pepoboard\.json$/i, '');
        let k = 1, dest; do { dest = base + ' 副本' + (k > 1 ? ' ' + k : '') + '.pepoboard.json'; k++; } while (fs.existsSync(dest));
        fs.copyFileSync(p, dest);
        try { const a = thumbOf(p); if (fs.existsSync(a)) fs.copyFileSync(a, thumbOf(dest)); } catch (e) { /* */ }
        return { path: dest };
      }
      case 'trash': {
        const p = guard(o.path);
        await shell.trashItem(p);   // 进系统回收站，可还原；assets 文件夹保留（可能被别的画板共用）
        p2Write({ recentBoards: (p2Read().recentBoards || []).filter(x => x.toLowerCase() !== p.toLowerCase()) });
        return { trashed: p };
      }
      case 'forgetRecent': {
        const p = String(o.path || ''); p2Write({ recentBoards: (p2Read().recentBoards || []).filter(x => x.toLowerCase() !== p.toLowerCase()) }); return true;
      }
      case 'reveal': { const p = path.resolve(String(o.path || root)); if (fs.existsSync(p)) shell.showItemInFolder(p); else if (root) { fs.mkdirSync(root, { recursive: true }); shell.openPath(root); } return true; }
      default: throw Object.assign(new Error('未知操作'), { code: 'EBAD' });
    }
  }));

  /* 自定义模板 */
  const tplFile = id => path.join(TPLS, String(id).replace(/[^\w-]/g, '') + '.json');
  ipcMain.handle('board:tplList', ok(async () => {
    if (!TPLS || !fs.existsSync(TPLS)) return { list: [] };
    const list = fs.readdirSync(TPLS).filter(f => /\.json$/.test(f)).map(f => { try { const j = JSON.parse(fs.readFileSync(path.join(TPLS, f), 'utf8')); return { id: f.replace(/\.json$/, ''), name: j.name, at: j.at, items: (j.doc && j.doc.items || []).length }; } catch (e) { return null; } }).filter(Boolean);
    return { list: list.sort((a, b) => b.at - a.at) };
  }));
  ipcMain.handle('board:tplGet', ok(async (id) => { const j = JSON.parse(fs.readFileSync(tplFile(id), 'utf8')); return j.doc; }));
  ipcMain.handle('board:tplSave', ok(async (o) => {
    o = o || {}; if (!o.doc || !Array.isArray(o.doc.items)) throw new Error('无内容');
    fs.mkdirSync(TPLS, { recursive: true });
    const id = 't' + Date.now().toString(36);
    fs.writeFileSync(tplFile(id), JSON.stringify({ name: String(o.name || '我的模板').slice(0, 60), at: Date.now(), doc: o.doc }), 'utf8');
    return { id };
  }));
  ipcMain.handle('board:tplDelete', ok(async (id) => { const f = tplFile(id); if (fs.existsSync(f)) fs.unlinkSync(f); return true; }));

  return { addRecent, libDir, thumbOf };
}

module.exports = { init, _t: { zipRead, zipWrite, xparse, importFile, exportTree, parseMarkdown, parseText, parseOPML, parseFreeMind, parseXMind, parseDocx, toMarkdown, toDocx, toXMind, toOPML, toFreeMind, toText, countTree } };
