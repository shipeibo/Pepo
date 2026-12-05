'use strict';
/* Pepo 智能搜索 · 第 1 层「文件名秒出」(Everything 式)主进程接线
 * 不改 lib/search.js:包装 Library.prototype.search —— 过滤对象带 es(Everything 语法字符串)时,
 * 先用 smart_search_query 在内存里扫一遍当前库得到命中 id,再交给原 search() 做视图/文件夹/筛选/排序/分页(ids 交集)。
 * 返回值额外带 es:{ms, matched, errors, unsupported, kinds, terms, count}。
 * 第 2 层(AI 语义/以图搜图)将由 smart_search_ai.js 提供,见 /workspace/viewer/EVERYTHING_SEARCH_PLAN.md。 */
const ESQ = require('./smart_search_query');
const L = require('./library');
const { Library, ITEMS, FOLDERS } = L;
const P = Library.prototype;
const arr = v => (v == null ? [] : Array.isArray(v) ? v : [v]);

// 每次搜索一个上下文:库文件夹路径("手机壳/iPhone 16/透明")按需计算并缓存
function makeCtx(lib) {
  let folders = null; const fp = new Map();
  const F = () => { if (!folders) { folders = new Map(); for (const f of lib.store.values(FOLDERS)) folders.set(f.id, f); } return folders; };
  const pathOf = id => {
    if (fp.has(id)) return fp.get(id);
    const m = F(); let f = m.get(id); const chain = []; let g = 0;
    while (f && g++ < 64) { chain.unshift(f.name); f = f.parent ? m.get(f.parent) : null; }
    const p = chain.join('/'); fp.set(id, p); return p;
  };
  return {
    // 复制模式的素材在库目录里,用户记得的是"原来的位置",所以用 origin;引用模式 / Eagle 影子库用真实文件 src
    diskPath: it => (it.storage === 'link' ? it.src : it.origin) || it.src || '',
    folderPaths: it => (it.folders || []).map(pathOf).filter(Boolean),
    folderNames: it => (it.folders || []).map(id => (F().get(id) || {}).name).filter(Boolean),
    all: () => lib.store.values(ITEMS),
  };
}

function esSearch(lib, orig, f) {
  const t0 = process.hrtime.bigint();
  const c = ESQ.compile(String(f.es), f.esOpts || {});
  const g = Object.assign({}, f); delete g.es; delete g.esOpts;
  let matched = null;
  if (c.pred) {
    const ctx = makeCtx(lib); const ids = [];
    const want = f.ids ? new Set(arr(f.ids)) : null;
    for (const it of lib.store.values(ITEMS)) { if (want && !want.has(it.id)) continue; if (c.pred(it, ctx)) ids.push(it.id); }
    g.ids = ids; matched = ids.length;
  }
  let r;
  if (c.count) {                       // count:N —— 只取排序后的前 N 个,再分页
    const off = Math.max(0, f.offset || 0), lim = f.limit;
    const full = orig.call(lib, Object.assign({}, g, { offset: 0, limit: c.count, allIds: false }));
    const total = Math.min(full.total, c.count);
    const end = lim === 0 ? off : lim ? off + lim : undefined;
    r = { total, ids: full.ids.slice(off, end) }; if (full.items) r.items = full.items.slice(off, end); if (f.allIds) r.allIds = full.ids.slice(0, total);
  } else r = orig.call(lib, g);
  r.es = { ms: Number(process.hrtime.bigint() - t0) / 1e6, matched, errors: c.errors, unsupported: c.unsupported, kinds: c.kinds, terms: c.terms, count: c.count };
  return r;
}

if (!P.search.__es) {
  const orig = P.search;
  P.search = function (f) {
    if (!f || f.es == null || !String(f.es).trim()) return orig.call(this, f);
    return esSearch(this, orig, f);
  };
  P.search.__es = true;
}
// 解析说明(给界面做提示/测试用,不需要打开库)
P.esExplain = function (q, o) { const c = ESQ.compile(String(q || ''), o || {}); return { ok: !c.errors.length, errors: c.errors, unsupported: c.unsupported, kinds: c.kinds, count: c.count }; };

module.exports = { ESQ, makeCtx };
