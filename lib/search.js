'use strict';
// 全库搜索 / 筛选 / 排序 / 内置视图(全部、未分类、未标签、最近使用、随机、回收站)/ 智能文件夹求值
const U = require('./util');
const C = require('./color');
const Q = require('./query');
const L = require('./library');
const { Library, ITEMS, FOLDERS, SMART } = L;
const P = Library.prototype;
const arr = v => (v == null ? [] : Array.isArray(v) ? v : [v]);

P._searchCtx = function () {
  const lib = this; const descCache = new Map(); let fnames = null;
  return {
    now: this._now(),
    folderDesc(id, recursive) { const k = id + (recursive === false ? '!' : ''); let r = descCache.get(k); if (!r) { r = recursive === false ? [id] : lib.folderDescendants(id); descCache.set(k, r); } return r; },
    folderNameMatch(it, v) { if (!fnames) { fnames = new Map(); for (const f of lib.store.values(FOLDERS)) fnames.set(f.id, Q.fold(f.name)); } return (it.folders || []).some(f => (fnames.get(f) || '').includes(v)); },
  };
};
const rangeOk = (v, r) => !r || ((r.min == null || v >= r.min) && (r.max == null || v <= r.max));
function parseRatio(r) { if (typeof r === 'number') return r; const m = /^(\d+(?:\.\d+)?)\s*[:/xX]\s*(\d+(?:\.\d+)?)$/.exec(String(r)); return m ? m[1] / m[2] : NaN; }

// 过滤对象字段见 LIBRARY_API.md;返回 {total, items, ids}
P._searchList = function (f) {   // K.70:过滤 + 排序,返回完整有序数组(分页在 P.search 里,结果按过滤条件缓存)
  const ctx = this._searchCtx(); const preds = []; let cand = null;
  const lockedSet = this._lockedFolderSet ? this._lockedFolderSet() : null;      // 文件夹密码:被锁文件夹里的素材不出现在任何搜索结果里
  if (lockedSet) { for (const fid of arr(f.folder)) if (lockedSet.has(fid)) throw U.err('EFOLDERLOCKED', '这个文件夹已锁定,请先输入密码'); preds.push(it => !this._itemLocked(it, lockedSet)); }
  let sort = f.sort, order = f.order;
  // ---- 内置视图
  const view = f.view;
  if (view === 'uncategorized') f.uncategorized = true; else if (view === 'untagged') f.untagged = true;
  else if (view === 'recent') { preds.push(it => it.lastUsed > 0); sort = sort || 'lastUsed'; order = order || 'desc'; }
  else if (view === 'random') { sort = 'random'; } else if (view === 'trash') f.trash = 'only';
  // ---- 回收站范围
  const trashMode = f.trash === 'only' ? 'only' : f.trash === 'all' ? 'all' : 'none';
  // ---- 智能文件夹(含祖先规则)
  if (f.smart) {
    const chain = []; let s = this.store.get(SMART, f.smart); if (!s) throw U.err('ENOENT', '智能文件夹不存在'); let g = 0;
    while (s && g++ < 50) { chain.push(s); s = s.parent ? this.store.get(SMART, s.parent) : null; }
    for (const sf of chain) preds.push(Q.compileGroup(sf, ctx));
  }
  if (f.rules && f.rules.length) preds.push(Q.compileGroup({ match: f.match === 'any' ? 'any' : 'all', rules: f.rules }, ctx));
  // ---- 文件夹
  if (f.folder != null) {
    const fids = arr(f.folder); const set = new Set(); for (const fid of fids) for (const x of ctx.folderDesc(fid, f.recursive)) set.add(x);
    const c = new Set(); for (const fid of set) for (const id of (this.folderIdx.get(fid) || [])) c.add(id);
    if (f.folderMode === 'exact' && fids.length) preds.push(it => (it.folders || []).length === fids.length && fids.every(x => it.folders.includes(x)));
    cand = c;
  }
  if (f.uncategorized) preds.push(it => !(it.folders && it.folders.length));
  if (f.untagged) preds.push(it => !(it.tags && it.tags.length));
  // ---- 文本
  const tp = Q.textPred(f.text, ctx, { fuzzy: f.fuzzy, scope: f.scope }); if (tp) preds.push(tp);
  // ---- 标签
  if (f.tags && f.tags.length) {
    const want = f.tags.map(t => L.tkey(t)); const mode = f.tagsMode || 'all';
    if (mode === 'all' || mode === 'exact') { const sets = want.map(k => this.tagIdx.get(k)); if (sets.some(s => !s)) cand = new Set(); else { const smallest = sets.reduce((a, b) => (a.ids.size <= b.ids.size ? a : b)); const c = new Set(smallest.ids); for (const s of sets) for (const id of [...c]) if (!s.ids.has(id)) c.delete(id); cand = cand ? new Set([...cand].filter(x => c.has(x))) : c; } }
    else if (mode === 'any') { const c = new Set(); for (const k of want) { const e = this.tagIdx.get(k); if (e) for (const id of e.ids) c.add(id); } cand = cand ? new Set([...cand].filter(x => c.has(x))) : c; }
    if (mode === 'exact') preds.push(it => (it.tags || []).length === want.length);
  }
  if (f.excludeTags && f.excludeTags.length) { const ex = f.excludeTags.map(t => L.tkey(t)); preds.push(it => !(it.tags || []).some(t => ex.includes(L.tkey(t)))); }
  // AI 智能标签(Pixcall 式零样本结果，存在 item.aiTags)
  if (f.aiTagged === true) preds.push(it => !!(it.aiTags && it.aiTags.length));
  if (f.aiTagged === false) preds.push(it => !(it.aiTags && it.aiTags.length));
  if (f.aiTags && f.aiTags.length) {
    const want = f.aiTags.map(t => L.tkey(t)); const mode = f.aiTagsMode || 'any';
    if (mode === 'all') preds.push(it => want.every(k => (it.aiTags || []).some(t => L.tkey(t) === k)));
    else preds.push(it => want.some(k => (it.aiTags || []).some(t => L.tkey(t) === k)));
  }

  if (f.excludeFolders && f.excludeFolders.length) { const ex = new Set(); for (const x of f.excludeFolders) for (const y of ctx.folderDesc(x)) ex.add(y); preds.push(it => !(it.folders || []).some(x => ex.has(x))); }
  // ---- 格式 / 星级 / 标记
  if (f.formats && f.formats.length) { const s = new Set(f.formats.map(x => String(x).toLowerCase().replace(/^\./, '').replace('jpeg', 'jpg'))); preds.push(it => s.has(it.ext === 'jpeg' ? 'jpg' : it.ext)); }
  if (f.excludeFormats && f.excludeFormats.length) { const s = new Set(f.excludeFormats.map(x => String(x).toLowerCase().replace(/^\./, '').replace('jpeg', 'jpg'))); preds.push(it => !s.has(it.ext === 'jpeg' ? 'jpg' : it.ext)); }
  if (f.star != null) {
    if (f.star === 'none') preds.push(it => !it.star);
    else if (Array.isArray(f.star)) preds.push(it => (it.star || 0) >= f.star[0] && (it.star || 0) <= f.star[1]);
    else if (typeof f.star === 'object') preds.push(it => rangeOk(it.star || 0, f.star));
    else preds.push(it => (it.star || 0) === Number(f.star));
  }
  if (f.label) preds.push(f.label === 'none' ? (it => !it.label) : (it => it.label === f.label));
  // ---- 颜色
  if (f.colors && f.colors.length || f.colorFamily) {
    if (f.colors && f.colors.length) preds.push(Q.compileRule({ field: 'color', op: 'near', value: f.colors, tolerance: f.colorTol, minRatio: f.minRatio, ignoreWhite: f.ignoreWhite }, ctx));
    if (f.colorFamily) preds.push(Q.compileRule({ field: 'color', op: 'family', value: f.colorFamily, minRatio: f.minRatio }, ctx));
  }
  // ---- 尺寸 / 形状 / 比例 / 大小
  if (f.width) preds.push(it => rangeOk(it.width, f.width)); if (f.height) preds.push(it => rangeOk(it.height, f.height));
  if (f.size) preds.push(it => rangeOk(it.size, f.size)); if (f.pixels) preds.push(it => rangeOk(it.width * it.height, f.pixels));
  if (f.shape) preds.push(it => { if (!it.width || !it.height) return false; const r = it.width / it.height; return f.shape === 'square' ? Math.abs(r - 1) <= 0.05 : f.shape === 'landscape' ? r > 1.05 : f.shape === 'portrait' ? r < 0.95 : f.shape === 'panorama' ? r >= 2.5 || r <= 0.4 : true; });
  if (f.ratio != null) {
    const want = typeof f.ratio === 'object' && !Array.isArray(f.ratio) ? f.ratio : { value: f.ratio }; const rv = parseRatio(want.value); const tol = want.tol != null ? want.tol : 0.03;
    if (isNaN(rv)) throw U.err('EARG', '宽高比格式应为 16:9 或数字');
    preds.push(it => { if (!it.width || !it.height) return false; const r = it.width / it.height; return Math.abs(r - rv) / rv <= tol || (want.orientation !== false && Math.abs(1 / r - rv) / rv <= tol && want.either === true); });
  }
  // ---- 日期
  if (f.dateField || f.dateFrom != null || f.dateTo != null) {
    const fld = f.dateField || 'addedAt'; const lo = f.dateFrom != null ? (typeof f.dateFrom === 'number' ? f.dateFrom : Date.parse(f.dateFrom)) : -Infinity; const hi = f.dateTo != null ? (typeof f.dateTo === 'number' ? f.dateTo : Date.parse(f.dateTo)) : Infinity;
    preds.push(it => { const v = it[fld] || 0; return v >= lo && v <= hi; });
  }
  if (f.dateWithinDays != null) { const lim = ctx.now - f.dateWithinDays * 86400000; const fld = f.dateField || 'addedAt'; preds.push(it => (it[fld] || 0) >= lim); }
  // ---- 有无
  const hasPred = (key, v) => preds.push(it => !!(it[key] && String(it[key]).length) === !!v);
  if (f.hasNote != null) hasPred('note', f.hasNote); if (f.hasUrl != null) hasPred('url', f.hasUrl); if (f.hasAnnotation != null) hasPred('annotation', f.hasAnnotation);
  if (f.urlContains) { const u = Q.fold(f.urlContains); preds.push(it => Q.fold(it.url).includes(u)); }
  if (f.state) preds.push(it => it.state === f.state); if (f.kind) preds.push(it => it.kind === f.kind); if (f.storage) preds.push(it => it.storage === f.storage);
  if (f.ids) { const s = new Set(arr(f.ids)); cand = cand ? new Set([...cand].filter(x => s.has(x))) : s; }
  // ---- 遍历
  const out = [];
  const consider = it => {
    if (!it) return;
    if (trashMode === 'none' ? it.deleted : trashMode === 'only' ? !it.deleted : false) return;
    for (let i = 0; i < preds.length; i++) if (!preds[i](it)) return;
    out.push(it);
  };
  if (trashMode === 'only' && !cand) for (const id of this.trashIds) consider(this.store.get(ITEMS, id));
  else if (cand) for (const id of cand) consider(this.store.get(ITEMS, id));
  else for (const it of this.store.values(ITEMS)) consider(it);
  // ---- 排序
  sort = sort || (f.folder != null && f.manual !== false && this._hasManual(f.folder) ? 'manual' : 'addedAt'); order = order || (sort === 'name' || sort === 'ext' ? 'asc' : 'desc');
  if (sort === 'manual') {
    const fo = this.store.get(FOLDERS, arr(f.folder)[0]); const pos = new Map(((fo && fo.itemOrder) || []).map((id, i) => [id, i]));
    out.sort((a, b) => (pos.has(a.id) ? pos.get(a.id) : 1e9) - (pos.has(b.id) ? pos.get(b.id) : 1e9) || b.addedAt - a.addedAt);
  } else Q.sortItems(out, sort, order, f.seed);
  return out;
};
// K.70 搜索结果缓存:滚动翻页(只有 offset/limit 不同)不再每页都重新过滤 + 排序整个库。
// 任何写入(store._rawSet / col)都会让 gen 变化 → 缓存失效;另有 15 秒上限兜底(日期类条件、原地修改)。
{ const S = require('./store').Store.prototype; if (!S.__k70gen) { S.__k70gen = true; const rs = S._rawSet, co = S.col; S._rawSet = function (c, k, v) { this.gen = (this.gen || 0) + 1; return rs.call(this, c, k, v); }; S.col = function (c) { this.gen = (this.gen || 0) + 1; return co.call(this, c); }; } }
const SKIP = new Set(['offset', 'limit', 'fields', 'allIds']);
P.search = function (f) {
  f = Object.assign({}, f || {});
  let key = null;
  if (!((f.sort === 'random' || f.view === 'random') && f.seed == null) && process.env.PEPO_SEARCH_CACHE !== '0') {
    const k = {}; for (const x of Object.keys(f).sort()) if (!SKIP.has(x) && f[x] !== undefined) k[x] = f[x];
    const ls = this._lockedFolderSet ? this._lockedFolderSet() : null;
    try { key = JSON.stringify(k) + '|' + (ls ? [...ls].sort().join(',') : ''); } catch (e) { key = null; }
  }
  const sc = this._sc; const gen = this.store.gen || 0; let out;
  if (key && sc && sc.key === key && sc.gen === gen && Date.now() - sc.t < 15000) out = sc.out;
  else { out = this._searchList(f); if (key && out.length >= 500) this._sc = { key, gen, t: Date.now(), out }; else if (sc && sc.gen !== gen) this._sc = null; }
  const total = out.length; const off = Math.max(0, f.offset || 0);
  const page = f.limit === 0 ? [] : out.slice(off, f.limit ? off + f.limit : undefined);
  const res = { total, ids: page.map(i => i.id) };
  res.items = f.fields === 'ids' ? undefined : page.map(i => this.view(i));
  if (f.allIds) res.allIds = out.map(i => i.id);
  return res;
};
P._hasManual = function (folder) { const fo = this.store.get(FOLDERS, arr(folder)[0]); return !!(fo && fo.itemOrder && fo.itemOrder.length); };
P.count = function (f) { return this.search(Object.assign({}, f, { limit: 0 })).total; };
P.randomItems = function (n, f) { return this.search(Object.assign({}, f, { sort: 'random', seed: Math.random(), limit: n || 1 })).items; };
// 当前结果集的分面统计(格式/星级/颜色族/标记/形状),用来画筛选器面板
P.facets = function (f) {
  const r = this.search(Object.assign({}, f, { allIds: true, limit: 0, offset: 0 })); const out = { total: r.total, formats: {}, stars: { 0: 0, 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 }, colors: {}, labels: {}, shapes: { landscape: 0, portrait: 0, square: 0 }, withNote: 0, withUrl: 0 };
  for (const id of r.allIds) {
    const it = this.store.get(ITEMS, id); out.formats[it.ext] = (out.formats[it.ext] || 0) + 1; out.stars[it.star || 0]++;
    if (it.label) out.labels[it.label] = (out.labels[it.label] || 0) + 1;
    const fam = new Set((it.palette || []).filter(p => p.ratio >= 0.05).map(p => C.family(p.hex))); for (const x of fam) out.colors[x] = (out.colors[x] || 0) + 1;
    if (it.width && it.height) { const ra = it.width / it.height; out.shapes[Math.abs(ra - 1) <= 0.05 ? 'square' : ra > 1 ? 'landscape' : 'portrait']++; }
    if (it.note) out.withNote++; if (it.url) out.withUrl++;
  }
  return out;
};
module.exports = {};
