'use strict';
// 搜索 / 筛选 / 智能文件夹规则 / 排序。全部是对内存里的 item 做纯函数判断。
const C = require('./color');
const U = require('./util');

const fold = s => String(s == null ? '' : s).normalize('NFKC').toLowerCase();
const hayCache = new WeakMap();      // item 是不可变对象,缓存安全
function haystack(it) {
  let h = hayCache.get(it);
  if (!h) {
    h = { name: fold(it.name), ext: it.ext, note: fold(it.note), url: fold(it.url), anno: fold(it.annotation), tags: (it.tags || []).map(fold) };
    
    hayCache.set(it, h);
  }
  return h;
}
// 查询语法:空格=AND;OR / || ;括号;"短语";-排除;name:/tag:/ext:/note:/url:/anno:/folder: 前缀
function tokenize(q) {
  const toks = []; const re = /\s*(?:(\()|(\))|(\|\|)|(-?)(?:(name|tag|ext|note|url|anno|format|folder):)?(?:"([^"]*)"|([^\s()"]+)))/giy;
  let m, last = 0; q = String(q || '');
  while (last < q.length && (m = re.exec(q))) {
    last = re.lastIndex;
    if (m[1]) toks.push({ t: '(' }); else if (m[2]) toks.push({ t: ')' }); else if (m[3]) toks.push({ t: 'OR' });
    else { const v = m[6] != null ? m[6] : m[7]; if (v === undefined) continue; if (!m[4] && !m[5] && m[6] == null && v === 'OR') toks.push({ t: 'OR' }); else toks.push({ t: 'term', neg: !!m[4], f: m[5] ? (m[5].toLowerCase() === 'format' ? 'ext' : m[5].toLowerCase()) : null, v: fold(v) }); }
    if (!m[0]) break;
  }
  return toks;
}
function parseQuery(q) {
  const toks = tokenize(q); let i = 0;
  const orExpr = () => { const parts = [andExpr()]; while (toks[i] && toks[i].t === 'OR') { i++; parts.push(andExpr()); } return parts.length === 1 ? parts[0] : { op: 'or', a: parts }; };
  const andExpr = () => { const parts = []; while (i < toks.length && toks[i].t !== 'OR' && toks[i].t !== ')') { if (toks[i].t === '(') { i++; const e = orExpr(); if (toks[i] && toks[i].t === ')') i++; parts.push(e); } else { parts.push(toks[i]); i++; } } return { op: 'and', a: parts }; };
  const ast = orExpr(); while (i < toks.length) { i++; }   // 多余的 ")" 忽略
  return ast;
}
const ALL_SCOPE = ['name', 'ext', 'tags', 'note', 'url', 'annotation', 'folder'];
function fuzzyHas(hay, term) { if (hay.includes(term)) return true; if (term.length < 2) return false; let j = 0; for (let i = 0; i < hay.length && j < term.length; i++) if (hay[i] === term[j]) j++; return j === term.length && term.length >= 2; }
function textPred(q, ctx, o) {
  o = o || {}; if (!q || !String(q).trim()) return null;
  const ast = parseQuery(q); const scope = new Set(o.scope && o.scope.length ? o.scope : ALL_SCOPE); const fuzzy = !!o.fuzzy;
  const has = fuzzy ? fuzzyHas : (h, t) => h.includes(t);
  const termOk = (it, h, t) => {
    if (t.f) {
      let ok;
      switch (t.f) {
        case 'name': ok = h.name.includes(t.v); break; case 'tag': ok = h.tags.some(x => x.includes(t.v)); break; case 'ext': ok = h.ext === t.v.replace(/^\./, ''); break;
        case 'note': ok = h.note.includes(t.v); break; case 'url': ok = h.url.includes(t.v); break; case 'anno': ok = h.anno.includes(t.v); break;
        case 'folder': ok = !!(ctx && ctx.folderNameMatch && ctx.folderNameMatch(it, t.v)); break; default: ok = false;
      }
      return t.neg ? !ok : ok;
    }
    let ok = false;
    if (scope.has('name') && has(h.name, t.v)) ok = true;
    else if (scope.has('ext') && h.ext === t.v.replace(/^\./, '')) ok = true;
    else if (scope.has('tags') && h.tags.some(x => has(x, t.v))) ok = true;
    else if (scope.has('note') && has(h.note, t.v)) ok = true;
    else if (scope.has('url') && has(h.url, t.v)) ok = true;
    else if (scope.has('annotation') && has(h.anno, t.v)) ok = true;
    else if (scope.has('folder') && ctx && ctx.folderNameMatch && ctx.folderNameMatch(it, t.v)) ok = true;
    return t.neg ? !ok : ok;
  };
  const ev = (n, it, h) => n.op === 'or' ? n.a.some(x => ev(x, it, h)) : n.op === 'and' ? n.a.every(x => ev(x, it, h)) : termOk(it, h, n);
  if (ast.op === 'and' && !ast.a.length) return null;
  return it => ev(ast, it, haystack(it));
}
function parseText(q) { return parseQuery(q); }

// ---------- 数值/日期/字符串比较
function numCmp(op, a, v) {
  switch (op) {
    case '=': case 'eq': case 'is': return a === Number(v);
    case '!=': case 'ne': case 'isNot': return a !== Number(v);
    case '>': case 'gt': return a > Number(v);
    case '>=': case 'gte': return a >= Number(v);
    case '<': case 'lt': return a < Number(v);
    case '<=': case 'lte': return a <= Number(v);
    case 'between': return Array.isArray(v) && a >= Number(v[0]) && a <= Number(v[1]);
    default: throw U.err('EBADRULE', '未知数值运算符 ' + op);
  }
}
const toMs = v => (typeof v === 'number' ? v : Date.parse(v));
function dayRange(ms) { const d = new Date(ms); const s = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime(); return [s, s + 86400000 - 1]; }
function dateCmp(op, a, v, now) {
  if (!a) return op === 'empty';
  switch (op) {
    case 'empty': return !a;
    case 'notEmpty': return !!a;
    case 'before': return a < toMs(v);
    case 'after': return a > toMs(v);
    case 'on': { const r = dayRange(toMs(v)); return a >= r[0] && a <= r[1]; }
    case 'between': { const x = toMs(v[0]), y = toMs(v[1]); return a >= Math.min(x, y) && a <= Math.max(x, y); }
    case 'within': return a >= now - Number(v) * 86400000;          // 最近 N 天
    case 'notWithin': return a < now - Number(v) * 86400000;
    default: throw U.err('EBADRULE', '未知日期运算符 ' + op);
  }
}
function strCmp(op, s, v) {
  const a = fold(s);
  switch (op) {
    case 'contains': return a.includes(fold(v));
    case 'notContains': return !a.includes(fold(v));
    case 'is': case 'equals': return a === fold(v);
    case 'isNot': return a !== fold(v);
    case 'startsWith': return a.startsWith(fold(v));
    case 'endsWith': return a.endsWith(fold(v));
    case 'regex': try { return new RegExp(v, 'i').test(String(s || '')); } catch (e) { throw U.err('EBADRULE', '正则无效:' + v); }
    case 'empty': return !a;
    case 'notEmpty': return !!a;
    case 'in': return (Array.isArray(v) ? v : [v]).map(fold).includes(a);
    case 'notIn': return !(Array.isArray(v) ? v : [v]).map(fold).includes(a);
    default: throw U.err('EBADRULE', '未知文本运算符 ' + op);
  }
}
const asArr = v => (Array.isArray(v) ? v : [v]);
const NUM_FIELDS = { width: it => it.width || 0, height: it => it.height || 0, size: it => it.size || 0, pixels: it => (it.width || 0) * (it.height || 0), ratio: it => (it.height ? it.width / it.height : 0), tagCount: it => (it.tags || []).length, star: it => it.star || 0, uses: it => it.uses || 0 };
const DATE_FIELDS = { addedAt: it => it.addedAt, modifiedAt: it => it.modifiedAt, mtime: it => it.mtime, btime: it => it.btime, lastUsed: it => it.lastUsed, deletedAt: it => it.deleted || 0 };
const STR_FIELDS = { name: it => it.name, ext: it => it.ext, format: it => it.ext, note: it => it.note, url: it => it.url, annotation: it => it.annotation, label: it => it.label || '', kind: it => it.kind, state: it => it.state, source: it => it.url };
const SMART_FIELDS = ['tag', 'color', 'label', 'star', 'format', 'ext', 'width', 'height', 'size', 'pixels', 'ratio', 'tagCount', 'uses', 'addedAt', 'modifiedAt', 'mtime', 'btime', 'lastUsed', 'name', 'note', 'url', 'source', 'annotation', 'folder', 'kind', 'state', 'uncategorized', 'untagged'];

function compileRule(rule, ctx) {
  if (rule && Array.isArray(rule.rules)) return compileGroup(rule, ctx);          // 嵌套组
  if (!rule || !rule.field) throw U.err('EBADRULE', '规则缺少 field');
  const f = rule.field, op = rule.op, v = rule.value;
  if (f === 'uncategorized') return it => !(it.folders && it.folders.length);
  if (f === 'untagged') return it => !(it.tags && it.tags.length);
  if (f === 'tag') {
    const want = asArr(v == null ? [] : v).map(fold).filter(Boolean);
    const has = it => haystack(it).tags;
    switch (op) {
      case 'has': case 'hasAll': return it => { const t = has(it); return want.every(w => t.includes(w)); };
      case 'hasAny': return it => { const t = has(it); return want.some(w => t.includes(w)); };
      case 'notHas': case 'hasNone': return it => { const t = has(it); return !want.some(w => t.includes(w)); };
      case 'contains': return it => has(it).some(t => want.some(w => t.includes(w)));
      case 'empty': return it => !has(it).length;
      case 'notEmpty': return it => has(it).length > 0;
      default: throw U.err('EBADRULE', '未知标签运算符 ' + op);
    }
  }
  if (f === 'color') {
    const tol = rule.tolerance != null ? rule.tolerance : 18, minR = rule.minRatio != null ? rule.minRatio : 0.05;
    if (op === 'family') return it => (it.palette || []).some(p => p.ratio >= minR && C.family(p.hex) === v);
    if (op === 'empty') return it => !(it.palette && it.palette.length);
    if (op === 'notEmpty') return it => !!(it.palette && it.palette.length);
    const targets = asArr(v).map(C.normHex).filter(Boolean);
    if (!targets.length) throw U.err('EBADRULE', '颜色值无效');
    const labs = targets.map(h => { const c = C.parseHex(h); return C.rgb2lab(c[0], c[1], c[2]); });
    const near = it => (it.palette || []).some(p => p.ratio >= minR && !(rule.ignoreWhite && C.isNearWhite(p.hex)) && labs.some(l => { const c = C.parseHex(p.hex); return C.deltaE(C.rgb2lab(c[0], c[1], c[2]), l) <= tol; }));
    if (op === 'near' || op === 'is' || op === 'hasAny') return near;
    if (op === 'notNear' || op === 'isNot') return it => !near(it);
    throw U.err('EBADRULE', '未知颜色运算符 ' + op);
  }
  if (f === 'folder') {
    if (op === 'empty') return it => !(it.folders && it.folders.length);
    if (op === 'notEmpty') return it => !!(it.folders && it.folders.length);
    const ids = asArr(v); const set = new Set(); for (const id of ids) for (const x of ctx.folderDesc(id, rule.recursive !== false)) set.add(x);
    const inF = it => (it.folders || []).some(x => set.has(x));
    if (op === 'in' || op === 'is') return inF;
    if (op === 'notIn' || op === 'isNot') return it => !inF(it);
    throw U.err('EBADRULE', '未知文件夹运算符 ' + op);
  }
  if (NUM_FIELDS[f]) { const g = NUM_FIELDS[f]; return it => numCmp(op, g(it), v); }
  if (DATE_FIELDS[f]) { const g = DATE_FIELDS[f]; return it => dateCmp(op, g(it), v, ctx.now); }
  if (STR_FIELDS[f]) {
    const g = STR_FIELDS[f];
    if (f === 'source' && op === 'domain') return it => { try { return new URL(it.url).hostname.toLowerCase().replace(/^www\./, '') === fold(v).replace(/^www\./, ''); } catch (e) { return false; } };
    return it => strCmp(op, g(it), v);
  }
  throw U.err('EBADRULE', '未知字段 ' + f);
}
function compileGroup(g, ctx) {
  const preds = (g.rules || []).map(r => compileRule(r, ctx));
  if (!preds.length) return () => true;
  const any = g.match === 'any' || g.match === 'or';
  return any ? it => { for (const p of preds) if (p(it)) return true; return false; } : it => { for (const p of preds) if (!p(it)) return false; return true; };
}

// ---------- 排序
const collator = new Intl.Collator(['zh-Hans-CN', 'en'], { numeric: true, sensitivity: 'base' });
const SORTERS = {
  name: (a, b) => collator.compare(a.name, b.name),
  tags: (a, b) => (a.tags || []).length - (b.tags || []).length || collator.compare((a.tags || [])[0] || '', (b.tags || [])[0] || ''),
  note: (a, b) => collator.compare(a.note || '', b.note || ''),
  width: (a, b) => a.width - b.width, height: (a, b) => a.height - b.height,
  pixels: (a, b) => a.width * a.height - b.width * b.height,
  size: (a, b) => a.size - b.size,
  ext: (a, b) => (a.ext < b.ext ? -1 : a.ext > b.ext ? 1 : 0), format: (a, b) => (a.ext < b.ext ? -1 : a.ext > b.ext ? 1 : 0),
  star: (a, b) => (a.star || 0) - (b.star || 0),
  addedAt: (a, b) => a.addedAt - b.addedAt, modifiedAt: (a, b) => (a.modifiedAt || 0) - (b.modifiedAt || 0),
  mtime: (a, b) => (a.mtime || 0) - (b.mtime || 0), btime: (a, b) => (a.btime || 0) - (b.btime || 0),
  lastUsed: (a, b) => (a.lastUsed || 0) - (b.lastUsed || 0), uses: (a, b) => (a.uses || 0) - (b.uses || 0),
  deletedAt: (a, b) => (a.deleted || 0) - (b.deleted || 0),
  color: (a, b) => { const ha = a.dominant ? C.rgb2hsl(...C.parseHex(a.dominant)) : [999, 0, 0], hb = b.dominant ? C.rgb2hsl(...C.parseHex(b.dominant)) : [999, 0, 0]; return ha[0] - hb[0] || ha[2] - hb[2]; },
};
function sortItems(arr, sort, order, seed) {
  sort = sort || 'addedAt'; const dir = order === 'asc' ? 1 : -1;
  if (sort === 'random') {
    const s = U.strSeedHash(String(seed == null ? Date.now() : seed));
    const key = new Map(); for (const it of arr) key.set(it, U.strSeedHash(it.id + ':' + s));
    return arr.sort((a, b) => key.get(a) - key.get(b));
  }
  const cmp = SORTERS[sort]; if (!cmp) throw U.err('EBADSORT', '未知排序字段 ' + sort);
  return arr.sort((a, b) => dir * cmp(a, b) || (a.id < b.id ? -1 : 1) * (order === 'asc' ? 1 : -1));
}
module.exports = { textPred, parseText, compileRule, compileGroup, sortItems, SORTERS, SMART_FIELDS, fold, haystack };
