'use strict';
// 重复 / 相似图:完全相同(内容 hash)、感知相似(dHash / pHash + 汉明距离)、以图搜图(本地)、合并
const U = require('./util');
const C = require('./color');
const H = require('./phash');
const imaging = require('./imaging');
const L = require('./library');
const { Library, ITEMS } = L;
const P = Library.prototype;
const arr = v => (v == null ? [] : Array.isArray(v) ? v : [v]);

function groupsFromPairs(n, pairs) {
  const parent = Int32Array.from({ length: n }, (_, i) => i); const find = x => { while (parent[x] !== x) { parent[x] = parent[parent[x]]; x = parent[x]; } return x; };
  for (const [a, b] of pairs) { const ra = find(a), rb = find(b); if (ra !== rb) parent[ra] = rb; }
  const m = new Map(); for (let i = 0; i < n; i++) { const r = find(i); let a = m.get(r); if (!a) m.set(r, a = []); a.push(i); }
  return [...m.values()].filter(g => g.length > 1);
}
// o: mode 'exact'|'similar'; algo 'dhash'|'phash'|'both'; threshold(汉明距离,默认 dHash 6 / pHash 8); ids 范围; folder 范围; colorGate
P.findDuplicates = async function (o) {
  o = Object.assign({ mode: 'similar', algo: 'both', threshold: null }, o || {});
  const scopeIds = o.ids || o.folder != null ? this.search(Object.assign({ allIds: true, limit: 0 }, o.folder != null ? { folder: o.folder } : { ids: o.ids })).allIds : null;
  const lk = this._lockedFolderSet ? this._lockedFolderSet() : null;
  const items = (scopeIds ? scopeIds.map(i => this.store.get(ITEMS, i)) : [...this.store.values(ITEMS)]).filter(i => i && !i.deleted && !(lk && this._itemLocked(i, lk)));
  if (o.mode === 'exact') {
    const by = new Map(); for (const it of items) if (it.hash) { let a = by.get(it.hash); if (!a) by.set(it.hash, a = []); a.push(it); }
    const groups = [...by.values()].filter(g => g.length > 1).map(g => { const ids = g.sort((a, b) => a.addedAt - b.addedAt).map(i => i.id); return { type: 'exact', distance: 0, ids, keep: ids[0] }; });
    return { groups, scanned: items.length };
  }
  const cand = items.filter(i => i.phash && i.dhash);
  // pHash 对压缩/缩放/亮度很稳(实测变体 ≤6),dHash 在平滑渐变图上会抖到 12~14:both 模式用 pHash≤8 为主、dHash≤14 兜底;单用 dHash 时默认 6
  const thP = o.threshold != null ? o.threshold : 8, thD = o.threshold != null ? o.threshold : (o.algo === 'dhash' || o.algo === 'any' ? 6 : 14);
  const gate = (a, b) => {
    if (a.flat || b.flat) { if (!(a.flat && b.flat)) return false; return C.hexDelta(a.dominant, b.dominant) < 12; }
    if (o.colorGate) return C.hexDelta(a.dominant, b.dominant) <= o.colorGate;
    return true;
  };
  // 候选对:用其中一种哈希做快速分桶/比较,再按 algo 规则复核另一种
  const pairsRaw = o.algo === 'dhash' ? H.similarPairs(cand.map(c => c.dhash), thD) : H.similarPairs(cand.map(c => c.phash), thP);
  await U.tick();
  let list = [];
  const pairSet = new Map();
  const consider = (i, j) => {
    const k = i * cand.length + j; if (pairSet.has(k)) return; const a = cand[i], b = cand[j];
    const dd = H.hamming(a.dhash, b.dhash), dp = H.hamming(a.phash, b.phash);
    let ok, d;
    if (o.algo === 'dhash') { ok = dd <= thD; d = dd; } else if (o.algo === 'phash') { ok = dp <= thP; d = dp; }
    else if (o.algo === 'any') { ok = dd <= thD || dp <= thP; d = Math.min(dd, dp); }
    else { ok = dd <= thD && dp <= thP; d = Math.max(dd, dp); }
    pairSet.set(k, 1); if (ok && gate(a, b)) list.push({ i, j, d });
  };
  for (const [i, j] of pairsRaw) consider(i, j);
  if (o.algo === 'any') for (const [i, j] of H.similarPairs(cand.map(c => c.dhash), thD)) consider(i, j);
  const gs = groupsFromPairs(cand.length, list.map(p => [p.i, p.j]));
  const minD = new Map(); for (const p of list) { minD.set(p.i, Math.min(minD.get(p.i) ?? 99, p.d)); minD.set(p.j, Math.min(minD.get(p.j) ?? 99, p.d)); }
  const groups = gs.map(g => { const its = g.map(i => cand[i]).sort((a, b) => (b.width * b.height) - (a.width * a.height) || a.addedAt - b.addedAt); const exact = its.every(x => x.hash && x.hash === its[0].hash); return { type: exact ? 'exact' : 'similar', distance: Math.max(...g.map(i => minD.get(i) || 0)), ids: its.map(i => i.id), keep: its[0].id }; });
  groups.sort((a, b) => b.ids.length - a.ids.length || a.distance - b.distance);
  return { groups, scanned: cand.length, withoutHash: items.length - cand.length };
};
// 以图搜图:input 是文件路径或库内素材 id;返回按相似度排序的素材(distance 越小越像)
P.searchByImage = async function (input, o) {
  o = Object.assign({ threshold: 14, limit: 50, algo: 'both' }, o || {});
  let dh, ph, selfId = null;
  const it0 = typeof input === 'string' ? this.store.get(ITEMS, input) : null;
  if (it0) { dh = it0.dhash; ph = it0.phash; selfId = it0.id; }
  else {
    if (typeof input !== 'string' || !input) throw U.err('ENOENT', '素材不存在或没有给出图片路径');
    const ext = require('path').extname(input).slice(1).toLowerCase(); const a = await imaging.analyze(input, { ext, thumb: true, thumbSize: 256, smallSize: 128 });
    if (!a.small) throw U.err('EBADIMG', '无法读取这张图片'); const h = H.hashes(a.small.data, a.small.w, a.small.h); dh = h.dhash; ph = h.phash;
  }
  if (!dh) throw U.err('EBADIMG', '这张图没有可用的感知哈希');
  const res = []; const lk2 = this._lockedFolderSet ? this._lockedFolderSet() : null;
  for (const it of this.store.values(ITEMS)) {
    if (it.deleted || !it.dhash || it.id === selfId || (lk2 && this._itemLocked(it, lk2))) continue;
    const dd = H.hamming(dh, it.dhash), dp = H.hamming(ph, it.phash);
    const d = o.algo === 'dhash' ? dd : o.algo === 'phash' ? dp : Math.min(dd, dp) * 0.5 + Math.max(dd, dp) * 0.5 * 0.6 + 0;   // 综合距离
    if ((o.algo === 'dhash' ? dd : o.algo === 'phash' ? dp : Math.min(dd, dp)) <= o.threshold) res.push({ id: it.id, distance: Math.round(d * 10) / 10, dhash: dd, phash: dp });
  }
  res.sort((a, b) => a.distance - b.distance); const top = res.slice(0, o.limit);
  return top.map(r => Object.assign(r, { item: this.get(r.id) }));
};
// 合并一组重复:keep 保留,其余并集标签/文件夹/备注后移入回收站(默认)
P.mergeDuplicates = function (keepId, otherIds, o) {
  o = Object.assign({ trash: true }, o || {}); const keep = this.store.get(ITEMS, keepId); if (!keep) throw U.err('ENOENT', '保留的素材不存在');
  const tx = this._tx(); const tags = [...keep.tags]; const folders = new Set(keep.folders); let note = keep.note, url = keep.url, star = keep.star || 0; const now = this._now();
  for (const id of arr(otherIds)) { if (id === keepId) continue; const it = tx.item(id); if (!it) continue; for (const t of it.tags) tags.push(t); for (const f of it.folders) folders.add(f); if (!note && it.note) note = it.note; if (!url && it.url) url = it.url; star = Math.max(star, it.star || 0);
    if (o.trash) tx.patch(id, { deleted: now, deletedFrom: it.folders.slice(), folders: [] }); }
  tx.patch(keepId, { tags: this._mergeTagList([], tags, tx), folders: [...folders], note, url, star });
  tx.commit('合并重复素材'); this._emit('merge', [keepId].concat(arr(otherIds))); return this.get(keepId);
};
module.exports = {};
