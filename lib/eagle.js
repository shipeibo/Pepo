'use strict';
// Eagle 资源库(.library)导入器(L04 / 迁移用)。只读取 Eagle 库,**从不修改它**。
// 依据公开可见的目录结构:<name>.library/{metadata.json, tags.json, images/<ID>.info/{metadata.json, 原文件, *_thumbnail.png}}
// 注意:按文档化的格式编写并用合成库测试,**没有用真实 Eagle 库验证过**;读不懂的字段一律跳过并写进 warnings,不会让导入失败。
const fs = require('fs');
const path = require('path');
const U = require('./util');
const L = require('./library');
const { Library } = L;
const P = Library.prototype;
const arr = v => (v == null ? [] : Array.isArray(v) ? v : [v]);
const readJ = f => { try { return JSON.parse(fs.readFileSync(f, 'utf8').replace(/^\uFEFF/, '')); } catch (e) { return null; } };

function isEagleLibrary(dir) { try { return fs.statSync(path.join(dir, 'images')).isDirectory() && fs.existsSync(path.join(dir, 'metadata.json')); } catch (e) { return false; } }

// 找到 .info 目录里的原文件(不是 metadata.json、不是 *_thumbnail.*)
function findOriginal(infoDir, meta) {
  let names; try { names = fs.readdirSync(infoDir); } catch (e) { return null; }
  const isThumb = n => /_thumbnail\.[a-z0-9]+$/i.test(n); const cand = names.filter(n => n !== 'metadata.json' && !isThumb(n) && !n.startsWith('.'));
  const want = meta && meta.name != null && meta.ext ? meta.name + '.' + meta.ext : null;
  let hit = want && cand.find(n => n === want); if (!hit && want) hit = cand.find(n => n.toLowerCase() === want.toLowerCase());
  if (!hit) hit = cand.filter(n => { try { return fs.statSync(path.join(infoDir, n)).isFile(); } catch (e) { return false; } }).sort((a, b) => fs.statSync(path.join(infoDir, b)).size - fs.statSync(path.join(infoDir, a)).size)[0];
  return hit ? path.join(infoDir, hit) : null;
}
function findThumb(infoDir) { try { const t = fs.readdirSync(infoDir).find(n => /_thumbnail\.(png|jpg|jpeg|webp)$/i.test(n)); return t ? path.join(infoDir, t) : null; } catch (e) { return null; } }

// 快速检查(不导入):素材/文件夹/标签数量
function inspectEagle(dir) {
  if (!isEagleLibrary(dir)) throw U.err('ENOTLIB', '这不是 Eagle 资源库(缺少 metadata.json 或 images 目录)');
  const meta = readJ(path.join(dir, 'metadata.json')) || {}; let items = 0, deleted = 0;
  for (const n of fs.readdirSync(path.join(dir, 'images'))) { if (!n.endsWith('.info')) continue; items++; const m = readJ(path.join(dir, 'images', n, 'metadata.json')); if (m && m.isDeleted) deleted++; }
  let folders = 0; const walk = a => { for (const f of arr(a)) { folders++; walk(f.children); } }; walk(meta.folders);
  return { version: meta.applicationVersion || null, items, deleted, folders, smartFolders: arr(meta.smartFolders).length, tagGroups: arr(meta.tagsGroups).length };
}

// Eagle 智能文件夹条件 → Pepo 规则(尽力而为;转换不了的返回 null)
const M_STR = { contain: 'contains', contains: 'contains', notcontain: 'notContains', equal: 'is', equals: 'is', notequal: 'isNot', startwith: 'startsWith', endwith: 'endsWith', empty: 'empty', notempty: 'notEmpty', regex: 'regex' };
const M_NUM = { equal: '=', equals: '=', notequal: '!=', greater: '>', greaterthan: '>', gte: '>=', less: '<', lessthan: '<', lte: '<=', '=': '=', '>': '>', '<': '<', '>=': '>=', '<=': '<=' };
function convRule(r, fmap) {
  if (!r || !r.property) return null; const p = String(r.property).toLowerCase(), m = String(r.method || '').toLowerCase().replace(/[_\s-]/g, ''), v = r.value;
  if (['name', 'ext', 'url', 'annotation', 'note'].includes(p) || p === 'comments') { const op = M_STR[m]; return op ? { field: p === 'comments' ? 'note' : p, op, value: v } : null; }
  if (p === 'tags' || p === 'tag') { const vals = arr(v).filter(x => x != null && x !== ''); if (m === 'empty' || m === 'untagged') return { field: 'tag', op: 'empty' }; if (m === 'notempty') return { field: 'tag', op: 'notEmpty' }; if (!vals.length) return null; if (/not|exclude/.test(m)) return { field: 'tag', op: 'notHas', value: vals }; return { field: 'tag', op: /any|or|union/.test(m) ? 'hasAny' : 'has', value: vals }; }
  if (p === 'folders' || p === 'folder') { const ids = arr(v).map(x => fmap.get(x)).filter(Boolean); if (m === 'empty' || m === 'uncategorized') return { field: 'uncategorized', op: 'is', value: true }; return ids.length ? { field: 'folder', op: /not/.test(m) ? 'notHas' : 'hasAny', value: ids } : null; }
  if (['width', 'height', 'size', 'star', 'rating'].includes(p)) { const op = M_NUM[m]; if (m === 'between' && Array.isArray(v)) return { field: p === 'rating' ? 'star' : p, op: 'between', value: v }; return op ? { field: p === 'rating' ? 'star' : p, op, value: Number(v) } : null; }
  if (['btime', 'mtime', 'modificationtime', 'lastmodified', 'addedat'].includes(p)) { const f = p === 'btime' ? 'btime' : p === 'mtime' ? 'mtime' : 'addedAt'; if (m === 'before' || m === 'less' || m === 'lessthan') return { field: f, op: 'before', value: v }; if (m === 'after' || m === 'greater' || m === 'greaterthan') return { field: f, op: 'after', value: v }; if (m === 'between' && Array.isArray(v)) return { field: f, op: 'between', value: v }; return null; }
  return null;
}

// 导入 Eagle 库到当前库。o: folder(挂到某个文件夹下)、duplicate('import'默认:保持与 Eagle 一一对应|'skip')、skipTrash(不导入回收站素材)、
//   mode('copy'|'link')、useEagleThumbs(无法生成缩略图的格式用 Eagle 自带缩略图,默认 true)、signal、onProgress
P.importEagle = async function (eagleDir, o) {
  o = Object.assign({ duplicate: 'import', mode: 'copy', useEagleThumbs: true, skipTrash: false }, o || {}); this._rw();
  const info = inspectEagle(eagleDir); const meta = readJ(path.join(eagleDir, 'metadata.json')) || {}; const warnings = []; const rep = { warnings, folders: 0, smartFolders: 0, tagGroups: 0, items: 0, trashed: 0, failed: [], skipped: [], eagleVersion: info.version };
  if (o.folder && !this.store.has(L.FOLDERS, o.folder)) throw U.err('ENOENT', '目标文件夹不存在');
  // ---- 文件夹树
  const fmap = new Map(); const autos = [];
  const walk = (list, parent) => { for (const f of arr(list)) { if (!f || !f.name) continue; try { const nf = this.createFolder(String(f.name), parent, { exact: false, desc: f.description || '', color: f.iconColor || f.color || null, icon: f.icon || null }); fmap.set(f.id, nf.id); rep.folders++; if (arr(f.tags).length) autos.push([nf.id, arr(f.tags)]); if (f.password) warnings.push('文件夹「' + f.name + '」在 Eagle 里设置了密码;Pepo 不导入密码,内容已变为无保护'); walk(f.children, nf.id); } catch (e) { warnings.push('文件夹「' + f.name + '」未导入:' + e.message); } } };
  walk(meta.folders, o.folder || null);
  // ---- 素材
  const base = path.join(eagleDir, 'images'); const files = []; const metaByPath = new Map(); const infoByPath = new Map();
  for (const n of fs.readdirSync(base)) {
    if (!n.endsWith('.info')) continue; const dir = path.join(base, n); const m = readJ(path.join(dir, 'metadata.json'));
    if (!m) { rep.failed.push({ path: dir, error: 'metadata.json 缺失或损坏' }); continue; }
    if (m.isDeleted && o.skipTrash) { rep.skipped.push({ path: dir, reason: 'trash' }); continue; }
    const file = findOriginal(dir, m); if (!file) { rep.failed.push({ path: dir, error: '找不到原文件(' + (m.name || n) + ')' }); continue; }
    let st; try { st = fs.statSync(file); } catch (e) { rep.failed.push({ path: dir, error: e.message }); continue; }
    files.push({ path: file, rel: [], size: st.size, mtimeMs: m.mtime || m.lastModified || st.mtimeMs, birthMs: m.btime || st.birthtimeMs || st.mtimeMs });
    metaByPath.set(file, m); infoByPath.set(file, dir);
  }
  const ms = v => (typeof v === 'number' && v > 0 ? v : null);
  const hook = f => {
    const m = metaByPath.get(f.path); if (!m) return null; const fol = arr(m.folders).map(x => fmap.get(x)).filter(Boolean);
    if (!fol.length && o.folder) fol.push(o.folder);
    return { name: m.name, tags: arr(m.tags).map(String), folders: fol, star: Math.max(0, Math.min(5, Number(m.star) || 0)), note: typeof m.annotation === 'string' ? m.annotation : '', url: m.url || '', annotation: '', btime: ms(m.btime), mtime: ms(m.mtime), addedAt: ms(m.modificationTime) || undefined, deleted: m.isDeleted ? (ms(m.deletedTime) || true) : false };
  };
  const ir = await this.importFiles([], { plan: { files, skipped: [], errors: [] }, mode: o.mode, duplicate: o.duplicate, meta: hook, signal: o.signal, onProgress: o.onProgress, batchSize: 200 });
  rep.items = ir.added.length; rep.failed.push(...ir.failed); rep.skipped.push(...ir.skipped.filter(s => s.reason === 'duplicate')); rep.cancelled = ir.cancelled;
  // 来源路径 → 新 id(用 origin 字段对应)
  const idByOrigin = new Map(); for (const id of ir.added) { const it = this.store.get(L.ITEMS, id); if (it) idByOrigin.set(it.origin, id); }
  let useThumbs = 0;
  for (const [file, id] of idByOrigin) {
    const it = this.store.get(L.ITEMS, id); const m = metaByPath.get(file); if (!it || !m) continue; if (it.deleted) rep.trashed++;
    if (o.useEagleThumbs && (it.state === 'nopreview' || it.state === 'broken' || !it.thumb)) { const t = findThumb(infoByPath.get(file)); if (t) { try { await this.setCustomThumb(id, t); useThumbs++; } catch (e) { /* 忽略 */ } } }
    if (Array.isArray(m.comments) && m.comments.length) { try { this.setInfo([id], { annotation: m.comments.map(c => c && c.annotation).filter(Boolean).join('\n') }); } catch (e) { /* ignore */ } }
  }
  rep.eagleThumbsUsed = useThumbs;
  // Eagle 的 palettes → 如果我们没提取到色板才使用
  for (const [file, id] of idByOrigin) { const it = this.store.get(L.ITEMS, id); const m = metaByPath.get(file); if (!it || !m || (it.palette && it.palette.length) || !Array.isArray(m.palettes)) continue; const pal = m.palettes.filter(p => p && Array.isArray(p.color)).map(p => ({ hex: '#' + p.color.slice(0, 3).map(c => (c | 0).toString(16).padStart(2, '0')).join(''), ratio: (p.ratio || 0) / 100 })); if (pal.length) { const tx = this._tx(); tx.patch(id, { palette: pal, dominant: pal[0].hex }); tx.commit('Eagle 色板', { quiet: true, undoable: false }); } }
  // ---- 标签组 / 常用标签
  for (const g of arr(meta.tagsGroups)) { if (!g || !g.name) continue; try { const ng = this.createTagGroup(String(g.name), { color: g.color || null }); if (arr(g.tags).length) this.addTagsToGroup(ng.id, arr(g.tags).map(String)); rep.tagGroups++; } catch (e) { warnings.push('标签组「' + g.name + '」未导入:' + e.message); } }
  const tj = readJ(path.join(eagleDir, 'tags.json')); if (tj) for (const t of arr(tj.starredTags)) { try { this.setTagStar(String(t), true); } catch (e) { /* ignore */ } }
  // ---- 文件夹自动标签(最后设置,避免导入时给素材重复加标签)
  for (const [fid, tags] of autos) { try { this.updateFolder(fid, { autoTags: tags.map(String) }); } catch (e) { /* ignore */ } }
  // ---- 智能文件夹
  const sm = new Map(); const addSmart = (list, parent) => { for (const s of arr(list)) { if (!s || !s.name) continue; const rules = []; let match = 'all', bad = 0;
    for (const c of arr(s.conditions)) { if (String(c.match || 'AND').toUpperCase() === 'OR') match = 'any'; for (const r of arr(c.rules)) { const x = convRule(r, fmap); if (x) rules.push(x); else bad++; } }
    try { const ns = this.createSmartFolder(String(s.name), { match, rules, parent: parent || undefined }); sm.set(s.id, ns.id); rep.smartFolders++; if (bad) warnings.push('智能文件夹「' + s.name + '」有 ' + bad + ' 条条件无法转换,已忽略(请检查规则)'); } catch (e) { warnings.push('智能文件夹「' + s.name + '」未导入:' + e.message); continue; }
    addSmart(s.children, sm.get(s.id)); } };
  addSmart(meta.smartFolders, null);
  // ---- 快速访问
  const qa = arr(meta.quickAccess).map(q => ({ type: q.type === 'smartFolder' || q.type === 'smart' ? 'smart' : 'folder', id: q.type === 'smartFolder' || q.type === 'smart' ? sm.get(q.id) : fmap.get(q.id) })).filter(q => q.id);
  if (qa.length) this.setQuickAccess(qa);
  return rep;
};

// 新建一个 Pepo 库并导入 Eagle 库
Library.importEagleAsNew = async function (eagleDir, parentDir, name, o) {
  if (!isEagleLibrary(eagleDir)) throw U.err('ENOTLIB', '这不是 Eagle 资源库');
  const lib = Library.create(parentDir, name || path.basename(eagleDir).replace(/\.library$/i, ''), o && o.libOptions);
  try { const rep = await lib.importEagle(eagleDir, o); return { lib, report: rep }; } catch (e) { try { lib.close(); } catch (_) {} throw e; }
};
Library.isEagleLibrary = isEagleLibrary; Library.inspectEagle = inspectEagle;
module.exports = { isEagleLibrary, inspectEagle };
