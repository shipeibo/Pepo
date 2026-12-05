'use strict';
// 智能搜图子进程(ELECTRON_RUN_AS_NODE):Chinese-CLIP 推理 + 向量库。崩溃只影响 AI 层,文件名搜索照常。
// 协议: 主进程 -> {id, op, ...};子进程 -> {id, ok, r|err} / {ev:'progress', p} / {log} / {ready}
const { Engine } = require('./smart_search_ai');
const send = m => { try { process.send(m); } catch (e) { /* 主进程已退出 */ } };
const log = (...a) => send({ log: a.map(x => String(x && x.stack || x)).join(' ') });
let E = null;
const prog = p => send({ ev: 'progress', p });
const ops = {
  init: m => { if (E) E.flush(); E = new Engine({ modelDir: m.modelDir || null, modelDirs: m.modelDirs || [], storeRoot: m.storeRoot, device: m.device || 'auto', log }); return E.status(); },
  status: () => E.status(),
  warm: async m => { if (m.text !== false) await E.textSession(); if (m.image) await E.visualSession(); return E.status(); },
  sync: m => E.sync(m.libId, m.items || [], prog),
  pause: m => E.pause(m.on),
  text: async m => { const t0 = Date.now(); const r = await E.searchText(m.libId, m.q, { k: m.k, min: m.min, cand: m.cand ? new Set(m.cand) : null }); return { hits: r, ms: Date.now() - t0, indexed: E.store(m.libId).n }; },
  image: async m => { const t0 = Date.now(); const r = await E.searchImage(m.libId, m.src || {}, { k: m.k, min: m.min, cand: m.cand ? new Set(m.cand) : null }); return { hits: r, ms: Date.now() - t0, indexed: E.store(m.libId).n }; },
  flush: () => { E.flush(); return true; },
  classify: async m => {
    const t0 = Date.now();
    const r = await E.classify(m.libId, m.ids || [], m.labels || [], m.o || {});
    return Object.assign(r, { ms: Date.now() - t0 });
  },
  probe: async m => { const t0 = Date.now(); const r = await E.probeFile(m.libId, m.file, m.labels || [], { k: m.k }); return Object.assign(r, { ms: Date.now() - t0 }); },   // 20261204-p1C
  labelsWarm: async m => { await E.ensureLabelVecs(m.labels || []); return { n: (m.labels || []).length }; },
  unload: () => { try { if (E) { E.flush(); if (typeof E.dispose === 'function') E.dispose(); } } catch (e) { /* */ } E = null; if (global.gc) try { global.gc(); } catch (e) { /* */ } return true; },
};
process.on('message', async m => {
  const { id, op } = m || {};
  try {
    if (!E && op !== 'init') throw new Error('智能搜图引擎未初始化');
    const fn = ops[op]; if (!fn) throw new Error('未知操作 ' + op);
    send({ id, ok: true, r: await fn(m) });
  } catch (e) { send({ id, ok: false, err: String(e && e.message || e), code: e && e.code || 'EFAIL' }); }
});
process.on('disconnect', () => { try { E && E.flush(); } catch (e) { /* */ } process.exit(0); });
send({ ready: true });
