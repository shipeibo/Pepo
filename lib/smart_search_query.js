'use strict';
/* Pepo · Everything 式搜索语法(纯函数,无依赖)
 * 主进程(lib/smart_search.js 包装 Library.search)与渲染进程(<script> 直接引入,全局 PepoESQ)共用。
 * 语法对齐 voidtools Everything 1.4「搜索」文档:空格=与、|=或(优先级高于空格)、!=非、< >=分组、"短语"、* ? 通配符(匹配完整文件名)、
 * 修饰符 case:/nocase:/ww:/wfn:/path:/regex:/wildcards:/diacritics:/file:/folder:、函数 ext:/size:/dm:/dc:/dr:/width:/height:/dimension:/orientation:/
 * len:/startwith:/endwith:/parent:/infolder:/depth:/type:/count:/dupe: 系列、宏 pic:/video:/audio:/doc:/zip:/exe: 与 quot:/apos:/amp:/lt:/gt:/#n:/#xh:。
 * Pepo 扩展:tag:/note:/url:/anno:/name:/star:/added:/folder:<名称>(库文件夹,带值时)、psd:/raw:/keyshot:/3d:/design:/font: 宏、hashdupe:、中文日期(今天/本周/最近7天/2026年9月)。
 * 用法:const c = compile(q, opts); c.pred(item, ctx) → bool;c.count / c.errors / c.unsupported / c.terms
 * item 字段:name(不含扩展名)ext size mtime btime addedAt modifiedAt lastUsed uses width height tags note url annotation star hash folders src origin storage deleted
 * ctx(可选):diskPath(it) folderPaths(it) folderNames(it) all() */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.PepoESQ = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {

  // ---------------- 常量 ----------------
  const MODS = {
    case: ['case', true], nocase: ['case', false],
    diacritics: ['dia', true], nodiacritics: ['dia', false],
    path: ['path', true], nopath: ['path', false],
    regex: ['regex', true], noregex: ['regex', false],
    wfn: ['wfn', true], wholefilename: ['wfn', true], nowfn: ['wfn', false], nowholefilename: ['wfn', false],
    ww: ['ww', true], wholeword: ['ww', true], noww: ['ww', false], nowholeword: ['ww', false],
    wildcards: ['wild', true], nowildcards: ['wild', false],
    ascii: [null], utf8: [null], noascii: [null],               // 只影响 Everything 内部比较速度,这里无意义
    file: ['only', 'file'], files: ['only', 'file'], nofileonly: ['only', null],
    folders: ['only', 'folder'], nofolderonly: ['only', null],  // folder: 见下(有值时是 Pepo 库文件夹)
  };
  const CAT = {
    pic: 'jpg jpeg jpe jfif png gif bmp webp tif tiff heic heif avif svg ico psd psb tga exr hdr jxl ani pcx wmf dng cr2 cr3 nef arw orf rw2 raf srw pef',
    video: 'mp4 mov avi mkv webm wmv flv m4v mpg mpeg 3gp ts mts m2ts',
    audio: 'mp3 wav flac aac ogg m4a wma ape opus aiff aif mid midi',
    doc: 'pdf doc docx xls xlsx ppt pptx txt md rtf csv odt ods odp wps et dps html htm xml json',
    zip: 'zip rar 7z tar gz bz2 xz tgz iso cab zst lz arj',
    exe: 'exe msi bat cmd com ps1 lnk appx msix scr',
    psd: 'psd psb', raw: 'dng cr2 cr3 nef arw orf rw2 raf srw pef 3fr iiq',
    keyshot: 'bip ksp', ks: 'bip ksp',
    '3d': 'obj fbx stl 3dm blend c4d max ma mb gltf glb usd usdz usda skp step stp iges igs 3ds dae ply',
    design: 'psd psb ai eps sketch fig xd afdesign afphoto cdr indd svg',
    font: 'ttf otf woff woff2 ttc',
  };
  const CATSET = {}; for (const k of Object.keys(CAT)) CATSET[k] = new Set(CAT[k].split(' '));
  const TYPE_NAME = [['psd', '设计源文件 Photoshop'], ['raw', 'RAW 照片 图片'], ['keyshot', 'KeyShot 场景'], ['3d', '3D 模型'], ['pic', '图片 图像 picture image'],
    ['video', '视频 video'], ['audio', '音频 audio'], ['doc', '文档 document'], ['zip', '压缩包 压缩文件 archive'], ['exe', '程序 可执行 executable'], ['font', '字体 font'], ['design', '设计源文件 design']];
  const FUNCS = new Set(['ext', 'size', 'dm', 'datemodified', 'dc', 'datecreated', 'dr', 'daterun', 'added', 'dateadded', 'rc', 'recentchange', 'width', 'height', 'dimension', 'dimensions',
    'orientation', 'len', 'startwith', 'endwith', 'parent', 'infolder', 'nosubfolders', 'depth', 'parents', 'type', 'count', 'runcount', 'tag', 'tags', 'ai', 'aitag', 'aitags', 'note', 'url', 'anno', 'name', 'star', 'rating', 'folder',
    'dupe', 'namepartdupe', 'sizedupe', 'dmdupe', 'dcdupe', 'hashdupe', 'attribdupe', 'dadupe', 'empty', 'child', 'childcount', 'childfilecount', 'childfoldercount', 'root',
    'attrib', 'attributes', 'content', 'ansicontent', 'utf8content', 'utf16content', 'utf16becontent', 'da', 'dateaccessed', 'bitdepth', 'frn', 'fsi', 'filelist', 'filelistfilename', 'shell',
    'album', 'artist', 'comment', 'genre', 'title', 'track', 'year']);
  const UNSUP = { attrib: '文件属性', attributes: '文件属性', attribdupe: '文件属性', content: '文件内容', ansicontent: '文件内容', utf8content: '文件内容', utf16content: '文件内容', utf16becontent: '文件内容',
    da: '访问时间', dateaccessed: '访问时间', dadupe: '访问时间', bitdepth: '位深', frn: '文件索引号', fsi: '盘符索引', filelist: '文件列表', filelistfilename: '文件列表', shell: 'Shell 文件夹',
    album: '音频标签', artist: '音频标签', comment: '音频标签', genre: '音频标签', title: '音频标签', track: '音频标签', year: '音频标签' };
  const FOLDER_ONLY = new Set(['empty', 'child', 'childcount', 'childfilecount', 'childfoldercount', 'root']);   // 素材库结果都是文件 → 永远不匹配
  const KB = 1024, MB = KB * 1024, GB = MB * 1024, TB = GB * 1024;
  const DAY = 86400000;

  // ---------------- 文本规整 ----------------
  const DIA = /[\u0300-\u036f]/g;
  // 规整结果缓存(同一文件名每次按键都会被比较,缓存避免重复 normalize;超过上限整体清空)
  const FC = new Map(); const FC_MAX = 400000;
  function fold(s, caseSens, keepDia) {
    s = String(s == null ? '' : s); if (!s) return s; const key = (caseSens ? 'c' : 'i') + (keepDia ? 'd' : 'n') + s; const hit = FC.get(key); if (hit !== undefined) return hit;
    const r = fold0(s, caseSens, keepDia); if (FC.size > FC_MAX) FC.clear(); FC.set(key, r); return r;
  }
  function fold0(s, caseSens, keepDia) {
    s = s.normalize('NFKC');
    if (!keepDia) s = s.normalize('NFD').replace(DIA, '').normalize('NFC');
    return caseSens ? s : s.toLowerCase();
  }
  const slash = s => String(s || '').replace(/\\/g, '/');
  // 文件名按素材对象缓存(库里的 item 是不可变对象,改动会换新对象,WeakMap 安全)
  const NC = new WeakMap();
  const fileNameOf = it => { if (typeof it !== 'object' || !it) return ''; let c = NC.get(it); if (!c) { c = { fn: (it.name || '') + (it.ext ? '.' + it.ext : '') }; NC.set(it, c); } return c.fn; };
  function foldName(it, cs, kd) { fileNameOf(it); const c = NC.get(it); const k = (cs ? 'c' : 'i') + (kd ? 'd' : 'n'); let v = c[k]; if (v === undefined) v = c[k] = fold0(c.fn, cs, kd); return v; }
  const reEsc = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  function macroText(s) {
    return s.replace(/quot:/gi, '"').replace(/apos:/gi, "'").replace(/amp:/gi, '&').replace(/lt:/gi, '<').replace(/gt:/gi, '>')
      .replace(/#x([0-9a-f]+):/gi, (m, x) => String.fromCodePoint(parseInt(x, 16))).replace(/#(\d+):/g, (m, d) => String.fromCodePoint(+d));
  }

  // ---------------- 词法 ----------------
  // 产出:{t:'term', v, quoted} | {t:'|'} | {t:'!'} | {t:'<'} | {t:'>'}
  function tokenize(q) {
    const out = []; let i = 0; const n = q.length;
    while (i < n) {
      const c = q[i];
      if (c === ' ' || c === '\t' || c === '\u3000' || c === '\n') { i++; continue; }
      if (c === '|') { out.push({ t: '|' }); i++; continue; }
      if (c === '<') { out.push({ t: '<' }); i++; continue; }
      if (c === '>') { out.push({ t: '>' }); i++; continue; }
      if (c === '!') { out.push({ t: '!' }); i++; continue; }
      // 读一个词:引号内原样;: 后紧跟的 < > = 属于函数比较符
      let v = '', quoted = false, prev = '';
      while (i < n) {
        const d = q[i];
        if (d === '"') { const j = q.indexOf('"', i + 1); const end = j < 0 ? n : j; v += q.slice(i + 1, end); quoted = true; i = end + 1; prev = 'q'; continue; }
        if (d === ' ' || d === '\t' || d === '\u3000' || d === '\n' || d === '|') break;
        if ((d === '<' || d === '>') && !(prev === ':' || prev === '<' || prev === '>' || prev === '=')) break;
        v += d; prev = d; i++;
      }
      if (!quoted && (v === 'OR' || v === '||')) out.push({ t: '|' });      // Pepo 兼容:OR
      else if (!quoted && v === 'AND') { /* 与是默认 */ }
      else if (!quoted && v === 'NOT') out.push({ t: '!' });
      else if (!quoted && /^-[a-z]+:/i.test(v) && FUNCS.has(v.slice(1, v.indexOf(':')).toLowerCase())) { out.push({ t: '!' }); out.push({ t: 'term', v: v.slice(1), quoted }); } // Pepo 兼容:-tag:x
      else out.push({ t: 'term', v, quoted });
    }
    return out;
  }
  // 语法:and := or+ ;or := unary ('|' unary)* ;unary := '!'* prim ;prim := term | '<' and '>'
  function parse(q) {
    const toks = tokenize(String(q || '')); let i = 0;
    const andE = (inGroup) => { const parts = []; while (i < toks.length) { const t = toks[i]; if (t.t === '>') { if (inGroup) break; i++; continue; } if (t.t === '|') { i++; continue; } const e = orE(inGroup); if (e) parts.push(e); } return parts.length === 1 ? parts[0] : { op: 'and', a: parts }; };
    const orE = (inGroup) => { const parts = [unary(inGroup)]; while (toks[i] && toks[i].t === '|') { i++; if (i >= toks.length || toks[i].t === '>') break; parts.push(unary(inGroup)); } const p = parts.filter(Boolean); return p.length === 1 ? p[0] : p.length ? { op: 'or', a: p } : null; };
    const unary = (inGroup) => { let neg = false; while (toks[i] && toks[i].t === '!') { neg = !neg; i++; } const p = prim(inGroup); return p && neg ? { op: 'not', a: p } : p; };
    const prim = () => { const t = toks[i]; if (!t) return null; if (t.t === '<') { i++; const e = andE(true); if (toks[i] && toks[i].t === '>') i++; return e; } if (t.t === 'term') { i++; return { op: 'term', v: t.v, quoted: t.quoted }; } i++; return null; };
    const ast = andE(false);
    return ast && ast.op === 'and' && !ast.a.length ? null : ast;
  }

  // ---------------- 值解析 ----------------
  function parseSizeVal(s) {
    s = s.trim().toLowerCase(); const C = { empty: [0, 1], tiny: [1, 10 * KB + 1], small: [10 * KB + 1, 100 * KB + 1], medium: [100 * KB + 1, MB + 1], large: [MB + 1, 16 * MB + 1], huge: [16 * MB + 1, 128 * MB + 1], gigantic: [128 * MB + 1, Infinity] };
    if (C[s]) return { lo: C[s][0], hi: C[s][1], c: true };
    const m = /^(\d+(?:\.\d+)?)\s*(b|bytes?|k|kb|kib|m|mb|mib|g|gb|gib|t|tb|tib)?$/.exec(s); if (!m) return null;
    const u = (m[2] || 'b')[0]; const mul = u === 'k' ? KB : u === 'm' ? MB : u === 'g' ? GB : u === 't' ? TB : 1; const v = Math.round(+m[1] * mul);
    return { lo: v, hi: v + 1, unit: mul };
  }
  function parseNumVal(s) { s = s.trim(); if (!/^-?\d+(?:\.\d+)?$/.test(s)) return null; const v = +s; return { lo: v, hi: v + 1e-9 }; }
  const MON = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
  const WD = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
  function startOf(unit, t) {
    const d = new Date(t); d.setHours(0, 0, 0, 0);
    if (unit === 'week') { const wd = (d.getDay() + 6) % 7; d.setDate(d.getDate() - wd); }      // 中文习惯:周一为一周开始
    else if (unit === 'month') d.setDate(1); else if (unit === 'year') { d.setMonth(0, 1); }
    return d.getTime();
  }
  function addUnit(t, unit, k) { const d = new Date(t); if (unit === 'day') d.setDate(d.getDate() + k); else if (unit === 'week') d.setDate(d.getDate() + 7 * k); else if (unit === 'month') d.setMonth(d.getMonth() + k); else if (unit === 'year') d.setFullYear(d.getFullYear() + k); else if (unit === 'hour') return t + k * 3600000; else if (unit === 'minute') return t + k * 60000; else if (unit === 'second') return t + k * 1000; return d.getTime(); }
  const UNIT = { year: 'year', years: 'year', yr: 'year', month: 'month', months: 'month', week: 'week', weeks: 'week', day: 'day', days: 'day', hour: 'hour', hours: 'hour', minute: 'minute', minutes: 'minute', min: 'minute', mins: 'minute', second: 'second', seconds: 'second', sec: 'second', secs: 'second',
    '年': 'year', '个月': 'month', '月': 'month', '周': 'week', '星期': 'week', '天': 'day', '日': 'day', '小时': 'hour', '分钟': 'minute', '秒': 'second' };
  function parseDateVal(s, now) {
    s = s.trim().toLowerCase().replace(/\s+/g, ''); if (!s) return null;
    const day0 = startOf('day', now);
    const iv = (lo, hi) => ({ lo, hi });
    const ZH = { '今天': 'today', '昨天': 'yesterday', '明天': 'tomorrow', '本周': 'thisweek', '这周': 'thisweek', '上周': 'lastweek', '下周': 'nextweek', '本月': 'thismonth', '这个月': 'thismonth', '上月': 'lastmonth', '上个月': 'lastmonth', '下个月': 'nextmonth', '今年': 'thisyear', '去年': 'lastyear', '明年': 'nextyear', '前年': 'yearbeforelast' };
    if (ZH[s]) s = ZH[s];
    if (s === 'today') return iv(day0, addUnit(day0, 'day', 1));
    if (s === 'yesterday') return iv(addUnit(day0, 'day', -1), day0);
    if (s === 'tomorrow') return iv(addUnit(day0, 'day', 1), addUnit(day0, 'day', 2));
    if (s === 'yearbeforelast') { const y = startOf('year', now); return iv(addUnit(y, 'year', -2), addUnit(y, 'year', -1)); }
    if (s === 'unknown') return { unknown: true };
    let m = /^(this|current|last|prev|previous|next|coming|past)(year|month|week|day)$/.exec(s);
    if (m) {
      const u = m[2]; const st = startOf(u, now);
      if (m[1] === 'this' || m[1] === 'current') return iv(st, addUnit(st, u, 1));
      if (m[1] === 'last' || m[1] === 'prev' || m[1] === 'previous') return iv(addUnit(st, u, -1), st);
      if (m[1] === 'next' || m[1] === 'coming') return iv(addUnit(st, u, 1), addUnit(st, u, 2));
      if (m[1] === 'past') return iv(addUnit(now, u, -1), now + 1);
    }
    m = /^(last|past|prev|next|coming)(\d+)([a-z]+)$/.exec(s);                         // last3days / past2weeks(滚动区间)
    if (m && UNIT[m[3]]) { const k = +m[2], u = UNIT[m[3]]; return /next|coming/.test(m[1]) ? iv(now, addUnit(now, u, k)) : iv(addUnit(now, u, -k), now + 1); }
    m = /^(?:最近|近|过去)?(\d+)(年|个月|月|周|星期|天|日|小时|分钟|秒)(?:内|以内|之内)?$/.exec(s);       // 最近7天 / 3个月内
    if (m && (/^(最近|近|过去)/.test(s) || /内$/.test(s))) { const u = UNIT[m[2]]; return iv(addUnit(now, u, -+m[1]), now + 1); }
    const mi = MON.findIndex(x => s === x || (s.length > 3 && x === s.slice(0, 3) && 'january february march april may june july august september october november december'.split(' ').includes(s)));
    if (mi >= 0) { const d = new Date(now); const a = new Date(d.getFullYear(), mi, 1).getTime(); return iv(a, new Date(d.getFullYear(), mi + 1, 1).getTime()); }
    const wi = WD.findIndex(x => s === x || (s.startsWith(x) && /day$/.test(s)));
    if (wi >= 0) { const back = (new Date(now).getDay() - wi + 7) % 7; const a = addUnit(day0, 'day', -back); return iv(a, addUnit(a, 'day', 1)); }
    // 中文:2026年9月1日 / 2026年9月 / 2026年 / 9月1日 / 9月
    m = /^(?:(\d{4})年)?(?:(\d{1,2})月)?(?:(\d{1,2})[日号])?$/.exec(s);
    if (m && (m[1] || m[2])) { const y = m[1] ? +m[1] : new Date(now).getFullYear(); if (m[3] && m[2]) { const a = new Date(y, m[2] - 1, +m[3]).getTime(); return iv(a, addUnit(a, 'day', 1)); } if (m[2]) { const a = new Date(y, m[2] - 1, 1).getTime(); return iv(a, addUnit(a, 'month', 1)); } const a = new Date(y, 0, 1).getTime(); return iv(a, addUnit(a, 'year', 1)); }
    // ISO / 数字:YYYY, YYYY-MM, YYYY-MM-DD[Thh[:mm[:ss]]], YYYY/MM/DD, YYYY.MM.DD, YYYYMM, YYYYMMDD
    m = /^(\d{4})(?:[-/.]?(\d{1,2})(?:[-/.]?(\d{1,2})(?:t(\d{1,2})(?::?(\d{2})(?::?(\d{2}))?)?)?)?)?$/.exec(s);
    if (m) {
      const y = +m[1]; if (y < 1970 || y > 2200) return null;
      if (!m[2]) { const a = new Date(y, 0, 1).getTime(); return iv(a, addUnit(a, 'year', 1)); }
      if (!m[3]) { const a = new Date(y, m[2] - 1, 1).getTime(); return iv(a, addUnit(a, 'month', 1)); }
      if (m[4] == null) { const a = new Date(y, m[2] - 1, +m[3]).getTime(); return iv(a, addUnit(a, 'day', 1)); }
      if (m[5] == null) { const a = new Date(y, m[2] - 1, +m[3], +m[4]).getTime(); return iv(a, a + 3600000); }
      if (m[6] == null) { const a = new Date(y, m[2] - 1, +m[3], +m[4], +m[5]).getTime(); return iv(a, a + 60000); }
      const a = new Date(y, m[2] - 1, +m[3], +m[4], +m[5], +m[6]).getTime(); return iv(a, a + 1000);
    }
    // 日/月/年(Everything 跟随区域设置;中文区域按 年/月/日 已在上面处理,这里兼容 d/m/yyyy 与 m/d/yyyy 中无歧义的写法)
    m = /^(\d{1,2})[/.](\d{1,2})[/.](\d{4})$/.exec(s);
    if (m) { let d = +m[1], mo = +m[2]; if (mo > 12 && d <= 12) { const t = d; d = mo; mo = t; } const a = new Date(+m[3], mo - 1, d).getTime(); return iv(a, addUnit(a, 'day', 1)); }
    return null;
  }
  // 比较:=v <v <=v >v >=v a..b a-b;值解析为半开区间 [lo,hi)
  function parseCmp(raw, pv) {
    const m = /^(<=|>=|<|>|=)?([\s\S]*)$/.exec(String(raw).trim()); const op = m[1] || '='; const rest = m[2].trim();
    if (op === '=') {
      let parts = null;
      if (rest.includes('..')) parts = rest.split('..');
      else if (!pv(rest) && rest.indexOf('-') > 0) { for (let k = rest.indexOf('-'); k > 0; k = rest.indexOf('-', k + 1)) { const a = pv(rest.slice(0, k)), b = pv(rest.slice(k + 1)); if (a && b) { parts = [rest.slice(0, k), rest.slice(k + 1)]; break; } } }
      if (parts && parts.length === 2) { const a = parts[0] ? pv(parts[0]) : { lo: -Infinity, hi: -Infinity }, b = parts[1] ? pv(parts[1]) : { lo: Infinity, hi: Infinity }; if (!a || !b) return null; return { test: x => x >= a.lo && x < b.hi }; }
    }
    const v = pv(rest); if (!v) return null;
    if (v.unknown) return { test: x => !x, unknown: true };
    switch (op) {
      case '>': return { test: x => x >= v.hi }; case '>=': return { test: x => x >= v.lo };
      case '<': return { test: x => x < v.lo }; case '<=': return { test: x => x < v.hi };
      default: if (v.unit && v.unit > 1) return { test: x => Math.abs(x - v.lo) < v.unit / 2 }; return { test: x => x >= v.lo && x < v.hi };
    }
  }

  // ---------------- 编译 ----------------
  function compile(q, opts, nowMs) {
    opts = opts || {}; const now = nowMs || Date.now();
    const info = { count: null, errors: [], unsupported: [], terms: [], kinds: new Set() };
    const base = { case: !!opts.case, dia: !!opts.diacritics, path: !!opts.path, regex: !!opts.regex, wfn: !!opts.wfn, ww: !!opts.ww, wild: opts.wildcards !== false, nameOnly: !!opts.nameOnly };
    let ast = null; try { ast = parse(q); } catch (e) { info.errors.push('无法解析:' + e.message); }
    if (!ast) return finish(null);
    // 正则选项全局开启时,整句视为一个正则(与 Everything 一致:正则模式下运算符/函数不生效)
    if (base.regex && !/^\s*$/.test(q)) { const p = textTerm(String(q).trim(), Object.assign({}, base), info); return finish(p); }
    const pred = build(ast, base);
    return finish(pred);
    function finish(p) { return { pred: p, count: info.count, errors: info.errors, unsupported: [...new Set(info.unsupported)], terms: info.terms, kinds: [...info.kinds] }; }
    function build(n, o) {
      if (!n) return null;
      if (n.op === 'and') { const ps = n.a.map(x => build(x, o)).filter(Boolean); if (!ps.length) return null; if (ps.length === 1) return ps[0]; return (it, c) => { for (let i = 0; i < ps.length; i++) if (!ps[i](it, c)) return false; return true; }; }
      if (n.op === 'or') { const ps = n.a.map(x => build(x, o)).filter(Boolean); if (!ps.length) return null; if (ps.length === 1) return ps[0]; return (it, c) => { for (let i = 0; i < ps.length; i++) if (ps[i](it, c)) return true; return false; }; }
      if (n.op === 'not') { const p = build(n.a, o); if (!p) return null; return (it, c) => !p(it, c); }
      if (n.op === 'term') return termPred(n.v, n.quoted, o);
      return null;
    }
    function termPred(raw, quoted, o0) {
      let s = raw; const o = Object.assign({}, o0); let only = null;
      // 剥离修饰符(可叠加:case:regex:^A)
      for (let g = 0; g < 8; g++) {
        const m = /^([a-z]+):/i.exec(s); if (!m) break; const k = m[1].toLowerCase();
        if (k === 'folder' || k === 'file' || k === 'files' || k === 'folders') {
          const rest = s.slice(m[0].length);
          if (k === 'folder' && rest) break;                           // folder:<名称> → Pepo 库文件夹函数
          only = MODS[k] ? MODS[k][1] : 'folder'; if (k === 'folder') only = 'folder'; s = rest; info.kinds.add('modifier'); continue;
        }
        if (!MODS[k]) break; const [key, val] = MODS[k]; if (key === 'only') only = val; else if (key) o[key] = val; s = s.slice(m[0].length); info.kinds.add('modifier');
      }
      if (only === 'folder') return () => false;                        // 库里只有文件
      if (!s) return only === 'file' ? (() => true) : null;
      // 函数 / 宏
      const fm = !quoted || /^[a-z]+:/i.test(raw) ? /^([a-z0-9#]+):([\s\S]*)$/i.exec(s) : null;
      if (fm && !/^[a-z]$/i.test(fm[1])) {
        const fn = fm[1].toLowerCase(), val = fm[2];
        if (CATSET[fn] && !val) { info.kinds.add('macro'); const set = CATSET[fn]; return it => set.has(String(it.ext || '').toLowerCase()); }
        if (CATSET[fn] && val) { info.kinds.add('macro'); const set = CATSET[fn]; const tp = textTerm(val, o, info); return (it, c) => set.has(String(it.ext || '').toLowerCase()) && (!tp || tp(it, c)); }
        if (FUNCS.has(fn)) { info.kinds.add('function'); return funcPred(fn, val, o); }
      }
      return textTerm(s, o, info);
    }
    function funcPred(fn, val, o) {
      const v = val.trim();
      if (UNSUP[fn]) { info.unsupported.push(fn + ':(' + UNSUP[fn] + ')'); return null; }
      if (FOLDER_ONLY.has(fn)) return () => false;
      const num = (get, pv) => { const c = parseCmp(v, pv || parseNumVal); if (!c) { info.errors.push(fn + ': 的值看不懂:' + v); return () => false; } return it => c.test(get(it)); };
      const date = get => { const c = parseCmp(v, s => parseDateVal(s, now)); if (!c) { info.errors.push(fn + ': 的日期看不懂:' + v); return () => false; } return it => c.test(get(it) || 0); };
      const txt = (get) => { const t = textMatcher(macroText(v), o, info); if (!t) return () => false; return (it, c) => { const xs = get(it, c); return Array.isArray(xs) ? xs.some(x => t(x)) : t(xs); }; };
      switch (fn) {
        case 'ext': { if (!v) return it => !it.ext; const set = new Set(v.toLowerCase().split(/[;,]/).map(x => x.trim().replace(/^\*?\./, '')).filter(Boolean)); if (set.has('jpg') || set.has('jpeg')) { set.add('jpg'); set.add('jpeg'); } return it => set.has(String(it.ext || '').toLowerCase()); }
        case 'size': return num(it => it.size || 0, parseSizeVal);
        case 'dm': case 'datemodified': return date(it => it.mtime);
        case 'dc': case 'datecreated': return date(it => it.btime);
        case 'dr': case 'daterun': return date(it => it.lastUsed);
        case 'added': case 'dateadded': return date(it => it.addedAt);
        case 'rc': case 'recentchange': return date(it => it.modifiedAt);
        case 'runcount': return num(it => it.uses || 0);
        case 'width': return num(it => it.width || 0);
        case 'height': return num(it => it.height || 0);
        case 'star': case 'rating': return num(it => it.star || 0);
        case 'len': return num(it => [...fileNameOf(it)].length);
        case 'depth': case 'parents': return num((it, c) => { const p = slash(c && c.diskPath ? c.diskPath(it) : (it.src || it.origin || '')); return p ? p.split('/').filter(Boolean).length - 1 : 0; });
        case 'dimension': case 'dimensions': {
          const pd = s => { const m = /^(\d+)\s*[x×*]\s*(\d+)$/i.exec(s.trim()); return m ? { w: +m[1], h: +m[2] } : null; };
          const mm = /^(<=|>=|<|>|=)?(.*)$/.exec(v); const op = mm[1] || '='; const rest = mm[2];
          if (rest.includes('..')) { const [a, b] = rest.split('..').map(pd); if (!a || !b) { info.errors.push('dimension: 的值看不懂:' + v); return () => false; } return it => it.width >= a.w && it.width <= b.w && it.height >= a.h && it.height <= b.h; }
          const d = pd(rest); if (!d) { info.errors.push('dimension: 的值看不懂:' + v); return () => false; }
          const cmp = { '=': (x, y) => x === y, '>': (x, y) => x > y, '>=': (x, y) => x >= y, '<': (x, y) => x < y, '<=': (x, y) => x <= y }[op];
          return it => cmp(it.width || 0, d.w) && cmp(it.height || 0, d.h);
        }
        case 'orientation': {
          const k = v.toLowerCase(); const want = /^(landscape|horizontal|水平|横|横图|横向)$/.test(k) ? 'l' : /^(portrait|vertical|竖直|竖|竖图|纵向)$/.test(k) ? 'p' : /^(square|方|方图|正方形)$/.test(k) ? 's' : null;
          if (!want) { info.errors.push('orientation: 只能是 横/竖/方(landscape/portrait/square)'); return () => false; }
          return it => { if (!it.width || !it.height) return false; const r = it.width / it.height; return want === 's' ? Math.abs(r - 1) <= 0.02 : want === 'l' ? r > 1.02 : r < 0.98; };
        }
        case 'startwith': { const t = fold(macroText(v), o.case, o.dia); return it => foldName(it, o.case, o.dia).startsWith(t); }
        case 'endwith': { const t = fold(macroText(v), o.case, o.dia); return it => foldName(it, o.case, o.dia).endsWith(t); }
        case 'parent': case 'infolder': case 'nosubfolders': {
          const t = fold(slash(macroText(v)).replace(/\/+$/, ''), o.case, o.dia);
          return (it, c) => { const dp = fold(slash(c && c.diskPath ? c.diskPath(it) : (it.src || it.origin || '')), o.case, o.dia); const dir = dp.slice(0, dp.lastIndexOf('/')); if (dir === t) return true; const fps = c && c.folderPaths ? c.folderPaths(it) : []; return fps.some(p => { const f = fold(p, o.case, o.dia); return f === t || f.split('/').pop() === t; }); };
        }
        case 'type': { const k = v.toLowerCase(); const cats = TYPE_NAME.filter(([, nm]) => nm.toLowerCase().includes(k)).map(([c]) => CATSET[c]); return it => { const e = String(it.ext || '').toLowerCase(); return e === k.replace(/^\./, '') || cats.some(s => s.has(e)); }; }
        case 'count': { const n = parseInt(v, 10); if (n > 0) info.count = n; else info.errors.push('count: 需要正整数'); return null; }
        case 'tag': case 'tags': if (!v) return it => !!(it.tags && it.tags.length); return txt(it => it.tags || []);
        case 'ai': case 'aitag': case 'aitags': if (!v) return it => !!(it.aiTags && it.aiTags.length); return txt(it => it.aiTags || []);
        case 'note': if (!v) return it => !!it.note; return txt(it => it.note || '');
        case 'url': if (!v) return it => !!it.url; return txt(it => it.url || '');
        case 'anno': if (!v) return it => !!it.annotation; return txt(it => it.annotation || '');
        case 'name': return txt(it => fileNameOf(it));
        case 'folder': return txt((it, c) => c && c.folderNames ? c.folderNames(it) : []);
        case 'dupe': return dupe(it => fold(fileNameOf(it)));
        case 'namepartdupe': return dupe(it => fold(it.name || ''));
        case 'sizedupe': return dupe(it => it.size || 0);
        case 'dmdupe': return dupe(it => it.mtime || 0);
        case 'dcdupe': return dupe(it => it.btime || 0);
        case 'hashdupe': return dupe(it => it.hash || null);
        default: return null;
      }
      function dupe(key) {
        info.kinds.add('dupe'); let cnt = null; const tp = v ? textTerm(v, o, info) : null;
        return (it, c) => {
          if (!cnt) { cnt = new Map(); const all = c && c.all ? c.all() : []; for (const x of all) { if (!x || x.deleted) continue; const k = key(x); if (k == null || k === '') continue; cnt.set(k, (cnt.get(k) || 0) + 1); } }
          const k = key(it); return k != null && k !== '' && (cnt.get(k) || 0) > 1 && (!tp || tp(it, c));
        };
      }
    }
    function textTerm(s, o, inf) {
      s = macroText(s);
      const isPath = o.path || (!o.regex && (/[\\/]/.test(s) || /^[a-z]:/i.test(s)));      // 正则模式下 \ 是转义符,不当路径
      if (!o.regex) inf.terms.push(s);
      const m = textMatcher(isPath ? slash(s) : s, o, inf); if (!m) return () => false;
      if (o.regex) inf.kinds.add('regex'); else if (o.wild && /[*?]/.test(s)) inf.kinds.add('wildcard'); else inf.kinds.add(isPath ? 'path' : 'text');
      if (isPath) {
        return (it, c) => {
          const fn = fileNameOf(it); const dp = slash(c && c.diskPath ? c.diskPath(it) : (it.src || it.origin || ''));
          if (dp && m(dp)) return true;
          const fps = c && c.folderPaths ? c.folderPaths(it) : []; for (const p of fps) if (m(p + '/' + fn)) return true;
          return !dp && !fps.length && m(fn);
        };
      }
      const plain = !o.regex && !(o.wild && /[*?]/.test(s)) && !o.wfn && !o.nameOnly;
      // 默认(与旧版 Pepo 搜索一致):文件名之外也匹配 标签/备注/注释/来源/库文件夹名;"仅文件名"选项 = Everything 原样
      return (it, c) => {
        if (m(fileNameOf(it), o.regex ? undefined : foldName(it, o.case, o.dia))) return true; if (!plain) return false;
        if (it.tags && it.tags.length) { for (const t of it.tags) if (m(t)) return true; }
        if (it.aiTags && it.aiTags.length) { for (const t of it.aiTags) if (m(t)) return true; }
        if ((it.note && m(it.note)) || (it.annotation && m(it.annotation)) || (it.url && m(it.url))) return true;
        if (c && c.folderNames && it.folders && it.folders.length) { for (const n of c.folderNames(it)) if (m(n)) return true; }
        return false;
      };
    }
  }
  // 单个文本匹配器:返回 str => bool;正则错误记入 info.errors
  function textMatcher(text, o, info) {
    if (o.regex) {
      let re = null; try { re = new RegExp(text, o.case ? 'u' : 'iu'); } catch (e) { try { re = new RegExp(text, o.case ? '' : 'i'); } catch (e2) { info.errors.push('正则表达式有误:' + e2.message); return null; } }
      return str => re.test(String(str || '').normalize('NFC'));
    }
    const t = fold(text, o.case, o.dia); if (!t) return () => true;
    if (o.wild && /[*?]/.test(t)) {
      // 常见形状走快速路径:*.png / ip16* / *磁吸*
      const core = t.replace(/^\*+|\*+$/g, '');
      if (!/[*?]/.test(core) && core) {
        const L = t.startsWith('*'), R = t.endsWith('*'); const get = (str, f) => (f !== undefined ? f : fold(str, o.case, o.dia));
        if (L && R) return (str, f) => get(str, f).includes(core);
        if (L) return (str, f) => get(str, f).endsWith(core);
        if (R) return (str, f) => get(str, f).startsWith(core);
      }
      const re = new RegExp('^' + t.split('').map(ch => ch === '*' ? '[\\s\\S]*' : ch === '?' ? '[\\s\\S]' : reEsc(ch)).join('') + '$', 'u');
      return (str, f) => re.test(f !== undefined ? f : fold(str, o.case, o.dia));
    }
    if (o.wfn) return (str, f0) => { const f = f0 !== undefined ? f0 : fold(str, o.case, o.dia); return f === t || f.slice(f.lastIndexOf('/') + 1) === t; };
    if (o.ww) { const re = new RegExp('(?<![\\p{L}\\p{N}])' + reEsc(t) + '(?![\\p{L}\\p{N}])', 'u'); return (str, f) => re.test(f !== undefined ? f : fold(str, o.case, o.dia)); }
    return (str, f) => (f !== undefined ? f : fold(str, o.case, o.dia)).includes(t);
  }
  return { compile, parse, tokenize, parseDateVal, parseSizeVal, parseCmp, fold, CAT, version: 1 };
});
