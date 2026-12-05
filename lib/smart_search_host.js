'use strict';
/* 智能搜图主进程宿主(第 2/3 层):管理 smart_search_worker 子进程、为当前库自动建/增量更新 CLIP 向量、提供 ss:* IPC。
 * libhost.js 调用 init(ctx);任何异常只记日志,不影响素材库/文件名搜索。
 * 渲染端进度事件走 lib:event,type='progress' op='smartIndex'(不会触发素材库 onChange 刷新)。 */
const path = require('path');
const fs = require('fs');
const { fork } = require('child_process');
const { pathToFileURL } = require('url');
const AIC = require('./ai_classify');

const INDEXABLE = new Set(['image', 'psd', 'keyshot']);
const RAW_OK = /\.(jpe?g|png|webp|gif|avif|tiff?|bmp|heic|heif)$/i;
function itemKey(it) { return [it.hash || '', it.size || 0, it.mtime || 0, it.thumb || '', it.customThumb || ''].join('|'); }
// 当前库里可建索引的素材:优先缩略图(小、快,PSD/KeyShot 也有),没有缩略图才读原图
function indexItems(lib) {
  const { ITEMS } = require('./library'); const out = [];
  for (const it of lib.store.values(ITEMS)) {
    if (it.deleted || (it.kind && !INDEXABLE.has(it.kind))) continue;
    let file = null; try { file = lib.thumbPath(it); } catch (e) { /* */ }
    if (!file) { const p = lib.filePath(it); if (p && RAW_OK.test(p)) file = p; }
    if (file) out.push({ id: it.id, file, key: itemKey(it) });
  }
  return out;
}
function decorate(it, score) {
  return Object.assign(it, { score: Math.round(score * 1e4) / 1e4, thumbUrl: it.thumbPath ? pathToFileURL(it.thumbPath).href : null, fileUrl: it.path ? pathToFileURL(it.path).href : null });
}
// 相关性阈值(Chinese-CLIP ViT-B/16,实测见 EVERYTHING_SEARCH_PLAN.md §5.4):
//  文字→图(双模板): 命中 0.42~0.50,无关 0.26~0.40;图→图: 同图/改角度 0.9+,同类 0.79~0.84,同风格无关 0.60~0.74
//  先用"绝对下限 + 距第一名的落差"两道闸,后续按用户库(手机壳图风格接近)再校准
function cutHits(hits, kind) {
  if (!hits.length) return hits;
  const top = hits[0].score;
  const floor = kind === 'image' ? 0.72 : 0.33, drop = kind === 'image' ? 0.22 : 0.075;
  return hits.filter(h => h.score >= floor && h.score >= top - drop);
}

function init(ctx) {
  const { ipcMain, mgr, send, userData, log } = ctx;
  const L = (...a) => { try { log('[smart]', ...a); } catch (e) { /* */ } };
  const prefFile = path.join(userData, 'smart_search.json');
  let prefs = { enabled: true, autoIndex: true, device: 'auto' };
  try { Object.assign(prefs, JSON.parse(fs.readFileSync(prefFile, 'utf8'))); } catch (e) { /* 默认 */ }
  const savePrefs = () => { try { fs.writeFileSync(prefFile, JSON.stringify(prefs, null, 1)); } catch (e) { L('save prefs', e.message); } };
  let child = null, ready = null, seq = 0, crashes = 0, lastErr = '', engine = null, progress = null, syncedLib = null, syncTimer = null, busyUntil = 0;
  const pend = new Map();
  /* K52LOW 低配电脑:模型进程只在用到时加载;自动建索引等电脑空闲 60 s(且启动 90 s 后)再做;空闲 3 分钟卸载 */
  const LOW = () => process.env.PEPO_LOWSPEC_ON === '1'; const T0 = Date.now(); let lastUse = Date.now();
  /* K.74 / 1.5.18:所有机器空闲 3 分钟都卸载 smart_search_worker(~900 MB),下次搜索/建索引再懒加载 */
  const IDLE_MS = +(process.env.PEPO_SMART_IDLE_MS || 180000);
  const idleT = setInterval(() => {
    try {
      if (!child || pend.size || Date.now() - lastUse < IDLE_MS) return;
      const c = child; child = null; ready = null; engine = null;   // syncedLib 保留:否则 20 s 兜底 tick 会立刻把模型又拉起来
      c.removeAllListeners('exit'); c.removeAllListeners('error');
      const done = () => { try { c.kill(); } catch (e) { /* */ } };
      try { const id = ++seq; pend.set(id, { res: done, rej: done }); c.send({ id, op: 'unload' }); setTimeout(done, 1500); } catch (e) { done(); }
      L('空闲 ' + Math.round(IDLE_MS / 1000) + ' 秒,已卸载智能搜图模型进程(约 900 MB,下次使用时再加载)');
    } catch (e) { /* */ }
  }, 30000);
  if (idleT.unref) idleT.unref();
  const emit = p => { try { send({ type: 'progress', op: 'smartIndex', libId: p && p.libId, progress: p }); } catch (e) { /* */ } };

  function spawn() {
    const env = Object.assign({}, process.env, { ELECTRON_RUN_AS_NODE: '1' });
    const c = fork(path.join(__dirname, 'smart_search_worker.js'), [], { env, serialization: 'advanced', stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
    child = c;
    try { const os = require('os'); os.setPriority(c.pid, os.constants.priority.PRIORITY_BELOW_NORMAL); } catch (e) { /* 拿不到权限就算了 */ }   // 后台建索引不抢前台
    ready = new Promise((res, rej) => {
      const to = setTimeout(() => rej(new Error('智能搜图进程启动超时')), 20000);
      c.on('message', m => {
        if (m && m.ready) { clearTimeout(to); res(); return; }
        if (m && m.log) return L(m.log);
        if (m && m.ev === 'progress') { progress = m.p; emit(m.p); return; }
        const p = m && pend.get(m.id); if (!p) return; pend.delete(m.id);
        m.ok ? p.res(m.r) : p.rej(Object.assign(new Error(m.err), { code: m.code }));
      });
    }).then(() => raw({ op: 'init', modelDirs, storeRoot: path.join(userData, 'smartsearch'), device: prefs.device }))
      .then(st => { engine = st; L('engine', JSON.stringify({ model: st.model, modelOk: st.modelOk, ort: st.ort, sharp: st.sharp, dir: st.modelDir })); return st; });
    ready.catch(e => { lastErr = String(e.message || e); L('worker start failed', lastErr); });
    const dead = why => {
      if (child === c) { child = null; ready = null; syncedLib = null; }
      lastErr = '智能搜图进程退出(' + why + ')'; L(lastErr);
      for (const [id, p] of pend) { pend.delete(id); p.rej(new Error(lastErr)); }
      if (++crashes <= 3 && prefs.enabled) setTimeout(() => scheduleSync(0), 2000 * crashes);
    };
    c.on('exit', (code, sig) => dead(sig || code)); c.on('error', e => dead(e.message));
  }
  function raw(msg) { const id = ++seq; return new Promise((res, rej) => { pend.set(id, { res, rej }); try { child.send(Object.assign({ id }, msg)); } catch (e) { pend.delete(id); rej(e); } }); }
  async function call(msg) {
    if (!prefs.enabled) throw Object.assign(new Error('智能搜图已关闭'), { code: 'EOFF' });
    if (!child && !haveModel()) {
      // K.72 1.5.16 精简安装:以图搜图 / AI 分类(用户主动点的)第一次用时下载模型;打字搜索只提示,由用户点「下载」
      const M = dlr();
      if (!M || !DL_OPS.has(msg.op)) throw noModel();
      const r = await M.ensure('cnclip', 'smart:' + msg.op);
      if (!r.ok) throw Object.assign(new Error(r.err), { code: r.cancelled ? 'EDLCANCEL' : 'EDL' });
      if (!haveModel()) throw noModel();
      lastErr = ''; crashes = 0; scheduleSync(5000);
    }
    lastUse = Date.now(); if (!child) spawn();
    await ready; try { return await raw(msg); } finally { lastUse = Date.now(); }
  }
  const curLib = () => { const l = mgr.current(); if (!l) throw Object.assign(new Error('没有打开的素材库'), { code: 'ENOLIB' }); return l; };

  // 没有模型就不启动子进程(只在状态里报“未安装”);模型放进去后下一次同步/查询自动生效
  const modelDirs = [path.join(userData, 'models', 'cnclip')];
  const haveModel = () => { try { return !!require('./smart_search_ai').findModelDir(modelDirs); } catch (e) { return false; } };
  const dlr = () => { try { const M = require('./models').get(); return M && M.missing('cnclip').length ? M : null; } catch (e) { return null; } };
  const DL_OPS = new Set(['image', 'classify']);
  const noModel = () => Object.assign(new Error(dlr() ? '智能搜图模型还没下载(首次使用需下载约 718 MB)' : '智能搜图模型未安装(Chinese-CLIP)'), { code: 'ENOMODEL', downloadable: !!dlr() });
  async function syncNow() {
    if (!prefs.enabled || !prefs.autoIndex) return null;
    if (LOW() && !child) { let idle = 999; try { idle = require('electron').powerMonitor.getSystemIdleTime(); } catch (e) { /* */ } if (Date.now() - T0 < 90000 || idle < 60) { scheduleSync(30000); return null; } }
    if (Date.now() < busyUntil) { scheduleSync(busyUntil - Date.now() + 500); return null; }
    const lib = mgr.current(); if (!lib) return null;
    if (!child && !haveModel()) { lastErr = noModel().message; return null; }
    const items = indexItems(lib);
    const r = await call({ op: 'sync', libId: lib.id, items });
    syncedLib = lib.id; return r;
  }
  function scheduleSync(ms) {
    clearTimeout(syncTimer);
    syncTimer = setTimeout(() => { syncNow().catch(e => { lastErr = String(e.message || e); if (e.code !== 'ENOMODEL') L('sync', lastErr); }); }, ms == null ? 3000 : ms);
  }
  // 素材库事件(导入/删除/改缩略图/切库)→ 3 秒后增量同步;进度事件本身不算
  // 导入进行中(importFiles 进度事件不断)→ 一直往后推,导入安静 5 秒后再建向量,不和导入抢 CPU/磁盘
  function onLibEvent(ev) {
    if (!ev || /^collector-/.test(ev.type || '') || !prefs.enabled || !prefs.autoIndex) return;
    if (ev.type === 'progress') { if (ev.op !== 'smartIndex') { busyUntil = Date.now() + 5000; if (syncTimer) scheduleSync(5000); } return; }
    scheduleSync(Math.max(3000, busyUntil - Date.now()));
  }
  // 兜底: 每 20 秒看一眼当前库是否换了
  const tick = setInterval(() => { try { const l = mgr.current(); if (l && l.id !== syncedLib && prefs.enabled && prefs.autoIndex) scheduleSync(0); } catch (e) { /* */ } }, 20000);
  if (tick.unref) tick.unref();
  if (prefs.enabled && prefs.autoIndex) scheduleSync(8000);     // 启动后 8 秒再开工,不跟首屏抢资源

  // 搜索范围: 渲染端传当前过滤器(视图/文件夹/筛选,不含文字) → 允许的 id 集合;null = 全库
  function candidates(lib, filter) {
    if (!filter) return null;
    const f = Object.assign({}, filter); delete f.es; delete f.esOpts; delete f.text; delete f.q;
    f.allIds = true; f.limit = 0; f.offset = 0;
    try { return lib.search(f).allIds || null; } catch (e) { return null; }
  }
  function hydrate(lib, res, kind, o) {
    const hits = o && o.raw ? res.hits : cutHits(res.hits, kind);
    const items = lib.getMany(hits.map(h => h.id)); const sc = new Map(hits.map(h => [h.id, h.score]));
    return { items: items.map(it => decorate(it, sc.get(it.id))), total: items.length, ms: res.ms, indexed: res.indexed, top: res.hits.length ? res.hits[0].score : 0, progress };
  }
  const ok = fn => async (_e, ...a) => { try { return { ok: true, data: await fn(...a) }; } catch (e) { return { ok: false, error: e && e.message || String(e), code: e && e.code || 'EFAIL' }; } };
  ipcMain.handle('ss:status', ok(async () => {
    let st = engine;
    if (prefs.enabled && !child && !haveModel()) { st = { modelOk: false, downloadable: !!dlr(), mb: 718 }; lastErr = noModel().message; }
    else if (prefs.enabled && !child) { st = engine || { modelOk: haveModel(), lazy: true }; }   // K.74:查状态不为此加载模型
    else if (prefs.enabled) { try { const lu = lastUse; st = await call({ op: 'status' }); lastUse = lu; engine = st; } catch (e) { lastErr = String(e.message || e); } }   // 查状态不算“使用”,不推迟空闲卸载
    const lib = mgr.current();
    return { prefs, engine: st, progress, lastError: lastErr, childAlive: !!child, idleMs: IDLE_MS, libId: lib ? lib.id : null, libCount: lib ? lib.counts().all : 0 };
  }));
  ipcMain.handle('ss:text', ok(async (q, filter, o) => {
    o = o || {}; const lib = curLib(); if (syncedLib !== lib.id) scheduleSync(0);
    const cand = candidates(lib, filter);
    const rawQ = String(q || '');
    const qq = o.rewrite === false ? rawQ : AIC.rewriteQuery(rawQ);
    const r = await call({ op: 'text', libId: lib.id, q: qq, k: o.k || 200, cand });
    const out = hydrate(lib, r, 'text', o);
    out.q = rawQ; out.rewritten = qq !== rawQ ? qq : null; out.hints = AIC.extractAiHints(rawQ);
    return out;
  }));
  ipcMain.handle('ss:image', ok(async (src, filter, o) => {
    o = o || {}; const lib = curLib(); src = src || {};
    let s = {};
    if (src.id) { const it = lib.get(src.id); if (!it) throw new Error('素材不存在'); s = { id: it.id, file: it.thumbPath || (RAW_OK.test(it.path || '') ? it.path : null) }; }
    else if (src.path) { if (!fs.existsSync(src.path)) throw new Error('文件不存在'); s = { file: src.path }; }
    else throw new Error('缺少参考图');
    const cand = candidates(lib, filter);
    const r = await call({ op: 'image', libId: lib.id, src: s, k: o.k || 200, cand });
    return hydrate(lib, r, 'image', o);
  }));
  ipcMain.handle('ss:index', ok(async cmd => {
    if (cmd === 'pause' || cmd === 'resume') return call({ op: 'pause', on: cmd === 'pause' });
    if (cmd === 'warm') { if (!child && !haveModel()) return null; return call({ op: 'warm', text: true }); }
    if (cmd === 'download') { const M = dlr(); if (!M) return { ok: true, already: haveModel() }; const r = await M.ensure('cnclip', 'smart:button'); if (r.ok) { lastErr = ''; crashes = 0; scheduleSync(2000); } return r; }
    return syncNow();
  }));
  ipcMain.handle('ss:vocab', ok(async () => AIC.vocabSummary()));
  ipcMain.handle('ss:classify', ok(async (ids, o) => {
    o = o || {}; const lib = curLib(); if (syncedLib !== lib.id) { try { await syncNow(); } catch (e) { /* */ } }
    const want = Array.isArray(ids) && ids.length ? ids.map(String) : null;
    let list = want;
    if (!list) {
      const { ITEMS } = require('./library');
      list = [];
      for (const it of lib.store.values(ITEMS)) {
        if (it.deleted) continue;
        if (o.onlyUntagged && ((it.aiTags && it.aiTags.length) || (it.tags && it.tags.length))) continue;
        if (o.onlyNoAi && it.aiTags && it.aiTags.length) continue;
        list.push(it.id);
        if (o.limit && list.length >= o.limit) break;
      }
    }
    // 尚未建向量的先触发同步，再分类已有向量的
    const labels = AIC.flatLabels().map(x => ({ name: x.name, prompts: x.prompts }));
    const r = await call({ op: 'classify', libId: lib.id, ids: list, labels });
    const items = [];
    for (const row of r.items || []) {
      const tags = row.missing ? [] : AIC.pickTags(row.scores, { floor: o.floor });
      items.push({ id: row.id, missing: !!row.missing, tags, scores: row.scores || {} });
    }
    return { items, ms: r.ms, indexed: r.indexed, total: items.length, missing: items.filter(i => i.missing).length };
  }));
  ipcMain.handle('ss:autoTag', ok(async (ids, o) => {
    o = o || {}; const lib = curLib();
    const cls = await (async () => {
      // 复用 classify 逻辑
      const labels = AIC.flatLabels().map(x => ({ name: x.name, prompts: x.prompts }));
      const want = Array.isArray(ids) && ids.length ? ids.map(String) : null;
      let list = want;
      if (!list) {
        const { ITEMS } = require('./library'); list = [];
        for (const it of lib.store.values(ITEMS)) {
          if (it.deleted) continue;
          if (o.onlyNoAi && it.aiTags && it.aiTags.length) continue;
          list.push(it.id);
          if (o.limit && list.length >= o.limit) break;
        }
      }
      if (syncedLib !== lib.id) { try { await syncNow(); } catch (e) { /* */ } }
      const r = await call({ op: 'classify', libId: lib.id, ids: list, labels });
      return { r, list };
    })();
    const applyUserTags = o.applyTags !== false; // 默认同时写入普通标签，便于 tag: 搜索
    let tagged = 0, skipped = 0, missing = 0;
    const details = [];
    for (const row of cls.r.items || []) {
      if (row.missing) { missing++; details.push({ id: row.id, missing: true, tags: [] }); continue; }
      const picked = AIC.pickTags(row.scores, { floor: o.floor });
      const names = picked.map(t => t.name);
      if (!names.length) { skipped++; details.push({ id: row.id, tags: [], scores: row.scores }); continue; }
      try {
        if (typeof lib.setAiTags === 'function') lib.setAiTags([row.id], names);
        else {
          // 兜底：直接 patch
          const tx = lib._tx(); const it = tx.item(row.id); if (it) { tx.patch(row.id, { aiTags: names.slice() }); tx.commit('AI 智能标签'); }
        }
        if (applyUserTags && typeof lib.addTags === 'function') lib.addTags([row.id], names);
        tagged++;
        details.push({ id: row.id, tags: picked });
      } catch (e) { details.push({ id: row.id, error: e.message || String(e) }); }
    }
    return { tagged, skipped, missing, total: (cls.r.items || []).length, ms: cls.r.ms, items: details };
  }));
  ipcMain.handle('ss:clearAiTags', ok(async ids => {
    const lib = curLib();
    if (typeof lib.clearAiTags === 'function') return lib.clearAiTags(ids);
    const tx = lib._tx(); let n = 0;
    for (const id of (Array.isArray(ids) ? ids : [])) { const it = tx.item(id); if (it && it.aiTags && it.aiTags.length) { tx.patch(id, { aiTags: [] }); n++; } }
    if (n) tx.commit('清除 AI 标签');
    return n;
  }));
    ipcMain.handle('ss:setPrefs', ok(async p => {
    p = p || {}; for (const k of ['enabled', 'autoIndex', 'device']) if (k in p) prefs[k] = p[k];
    savePrefs();
    if (!prefs.enabled && child) { try { await raw({ op: 'flush' }); } catch (e) { /* */ } try { child.kill(); } catch (e) { /* */ } child = null; }
    else if (prefs.enabled && prefs.autoIndex) scheduleSync(500);
    return prefs;
  }));
  function unloadNow() {
    lastUse = 0;
    if (!child) return false;
    const c = child; child = null; ready = null; engine = null;
    try { c.removeAllListeners('exit'); c.removeAllListeners('error'); } catch (e) { /* */ }
    const finish = () => { try { c.kill(); } catch (e) { /* */ } };
    try {
      if (!pend.size) {
        const id = ++seq; pend.set(id, { res: () => { pend.delete(id); finish(); }, rej: () => { pend.delete(id); finish(); } });
        c.send({ id, op: 'unload' }); setTimeout(finish, 1500);
      } else finish();
    } catch (e) { finish(); }
    L('已卸载智能搜图模型进程');
    return true;
  }
  ipcMain.handle('ss:unload', ok(async () => { const was = !!child; unloadNow(); await new Promise(r => setTimeout(r, 400)); return { unloaded: was, childAlive: !!child }; }));
  function stop() { clearInterval(tick); clearTimeout(syncTimer); try { clearInterval(idleT); } catch (e) { /* */ } if (child) { try { child.disconnect(); } catch (e) { /* */ } } }
  // run: 供 folder_index_host 复用同一 CLIP worker（libId=folder_<id>）；无模型时 call 会抛 ENOMODEL
  // 20261204-p1C：截图「存入素材库」面板用——查库里相似图 + AI 建议标签。不在 DL_OPS 里：没模型只报 ENOMODEL，不会自动下载 718 MB
  async function probeFile(file, o) {
    o = o || {}; const lib = curLib(); if (syncedLib !== lib.id) scheduleSync(0);
    if (!file || !fs.existsSync(file)) throw new Error('截图文件不存在');
    const labels = AIC.flatLabels().map(x => ({ name: x.name, prompts: x.prompts }));
    const r = await call({ op: 'probe', libId: lib.id, file, labels, k: o.k || 6 });
    const sc = new Map((r.hits || []).map(h => [h.id, h.score]));
    const items = lib.getMany((r.hits || []).map(h => h.id)).filter(it => !it.deleted);
    const similar = items.map(it => ({ id: it.id, name: it.name || '', path: it.path || '', thumbFile: it.thumbPath || it.path || '', score: Math.round((sc.get(it.id) || 0) * 1e4) / 1e4 })).sort((a, b) => b.score - a.score);
    const tags = AIC.pickTags(r.scores || {}, { floor: o.floor }).map(t => ({ name: t.name, group: t.group, groupLabel: t.groupLabel, score: Math.round(t.score * 1e3) / 1e3 }));
    return { similar, tags, indexed: r.indexed || 0, ms: r.ms };
  }
  return { onLibEvent, stop, syncNow, scheduleSync, run: call, haveModel, unloadNow, childAlive: () => !!child, probeFile };
}
module.exports = { init, indexItems, itemKey, cutHits };
