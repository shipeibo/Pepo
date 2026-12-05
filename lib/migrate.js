'use strict';
/* K.70 旧素材库迁移:Eagle(.library)/ Pixcall 资源库 / 普通文件夹 → 当前 Pepo 素材库。
 * 只读取来源,**从不写来源**:不在来源里建文件、不改名、不删;Pixcall 数据库先复制到临时目录再以只读方式打开。
 * 流程:detect(识别)→ preview(预览:数量 / 大小 / 格式 / 文件夹 / 标签 / 重复)→ run(带进度、可取消)→ 报告。 */
const fs = require('fs'), path = require('path'), os = require('os'), crypto = require('crypto');
const arr = v => (v == null ? [] : Array.isArray(v) ? v : [v]);
const readJ = f => { try { return JSON.parse(fs.readFileSync(f, 'utf8').replace(/^\uFEFF/, '')); } catch (e) { return null; } };
function isEagle(dir) { try { return fs.statSync(path.join(dir, 'images')).isDirectory() && fs.existsSync(path.join(dir, 'metadata.json')); } catch (e) { return false; } }
function isPixcall(dir) { try { return fs.statSync(path.join(dir, '.pixcall')).isDirectory(); } catch (e) { return false; } }
function detect(dir) {
  dir = path.resolve(String(dir || '')); let st; try { st = fs.statSync(dir); } catch (e) { throw Object.assign(new Error('文件夹不存在'), { code: 'ENOENT' }); }
  if (!st.isDirectory()) throw Object.assign(new Error('请选择一个文件夹'), { code: 'EARG' });
  if (isEagle(dir)) return { kind: 'eagle', dir, name: path.basename(dir).replace(/\.library$/i, '') };
  if (isPixcall(dir)) return { kind: 'pixcall', dir, name: path.basename(dir) };
  if (/\.pepolib$/i.test(dir)) throw Object.assign(new Error('这是 Pepo 素材库,请用「打开素材库文件夹…」'), { code: 'EARG' });
  return { kind: 'folder', dir, name: path.basename(dir) };
}
/* ---- Pixcall 元数据(尽力而为):main.db 是 SQLite;表结构没有公开文档,这里按列名猜测(路径 / 标签 / 描述 / 链接 / 评分)。
 *      复制 main.db(+ -wal / -shm)到临时目录后只读打开,来源目录一个字节都不碰。读不懂就只迁移文件和文件夹。 */
function pixcallMeta(dir, log) {
  const out = { ok: false, reason: '', tables: [], byRel: new Map(), mapped: null };
  const db0 = path.join(dir, '.pixcall', 'database', 'main.db');
  if (!fs.existsSync(db0)) { out.reason = '没有找到 .pixcall/database/main.db'; return out; }
  let sqlite; try { sqlite = require('node:sqlite'); } catch (e) { out.reason = '当前运行环境没有 SQLite 支持'; return out; }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pepo_pixcall_'));
  try {
    for (const s of ['', '-wal', '-shm']) { const f = db0 + s; if (fs.existsSync(f)) fs.copyFileSync(f, path.join(tmp, 'main.db' + s)); }
    let db; try { db = new sqlite.DatabaseSync(path.join(tmp, 'main.db'), { readOnly: false }); } catch (e) { out.reason = '数据库打不开(可能已加密):' + e.message; return out; }
    try {
      const tabs = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(r => r.name);
      const cols = {}; for (const t of tabs) { try { cols[t] = db.prepare('PRAGMA table_info("' + t.replace(/"/g, '') + '")').all().map(c => c.name); } catch (e) { cols[t] = []; } }
      out.tables = tabs.map(t => t + '(' + cols[t].join(',') + ')').slice(0, 40);
      const pick = (cs, re) => cs.find(c => re.test(c));
      // 文件表:含路径列
      let best = null;
      for (const t of tabs) { const cs = cols[t]; const pc = pick(cs, /^(rel(ative)?_?path|path|file_?path|full_?path|uri)$/i) || pick(cs, /path/i); if (!pc) continue; let n = 0; try { n = db.prepare('SELECT COUNT(*) AS n FROM "' + t + '"').get().n; } catch (e) { /* */ }
        const score = n + (pick(cs, /tag/i) ? 1e6 : 0) + (pick(cs, /desc|note|comment|remark|annotation/i) ? 1e6 : 0); if (!best || score > best.score) best = { t, cs, pc, score, n }; }
      if (!best) { out.reason = '没有识别出文件表(表:' + tabs.slice(0, 12).join(', ') + ')'; return out; }
      const m = { table: best.t, path: best.pc, tags: pick(best.cs, /^tags?$/i) || pick(best.cs, /tag/i), note: pick(best.cs, /desc|note|comment|remark|annotation/i), url: pick(best.cs, /^(url|link|source|source_?url|origin)$/i) || pick(best.cs, /url|link/i), star: pick(best.cs, /rating|rate|star|score/i), id: pick(best.cs, /^(id|file_?id|uid)$/i) };
      // 独立的标签表(tag + 关联表)
      let tagJoin = null;
      if (!m.tags) {
        const tagT = tabs.find(t => /^tags?$/i.test(t) && pick(cols[t], /^name$|^title$|^tag$/i)); const linkT = tabs.find(t => /tag/i.test(t) && t !== tagT && pick(cols[t], /file/i) && pick(cols[t], /tag/i));
        if (tagT && linkT && m.id) tagJoin = { tagT, tagName: pick(cols[tagT], /^name$|^title$|^tag$/i), tagId: pick(cols[tagT], /^id$/i) || 'id', linkT, lf: pick(cols[linkT], /file/i), lt: pick(cols[linkT], /tag/i) };
      }
      out.mapped = Object.assign({}, m, tagJoin ? { tagJoin: tagJoin.tagT + '+' + tagJoin.linkT } : {});
      const tagsById = new Map();
      if (tagJoin) { try { const names = new Map(db.prepare(`SELECT "${tagJoin.tagId}" AS i, "${tagJoin.tagName}" AS n FROM "${tagJoin.tagT}"`).all().map(r => [r.i, r.n])); for (const r of db.prepare(`SELECT "${tagJoin.lf}" AS f, "${tagJoin.lt}" AS t FROM "${tagJoin.linkT}"`).all()) { const n = names.get(r.t); if (n == null) continue; let a = tagsById.get(r.f); if (!a) tagsById.set(r.f, a = []); a.push(String(n)); } } catch (e) { log && log('pixcall tags', e.message); } }
      const sel = [m.path, m.tags, m.note, m.url, m.star, m.id].filter(Boolean).map(c => '"' + c + '"').join(',');
      for (const r of db.prepare(`SELECT ${sel} FROM "${m.table}"`).all()) {
        let p = String(r[m.path] || ''); if (!p) continue; p = p.replace(/^file:\/\//i, '');
        let rel = path.isAbsolute(p) ? path.relative(dir, p) : p; rel = rel.replace(/\\/g, '/').replace(/^\/+/, ''); if (rel.startsWith('..')) continue;
        let tags = []; if (m.tags) { const v = r[m.tags]; if (typeof v === 'string' && v) { try { const j = JSON.parse(v); tags = arr(j).map(x => typeof x === 'string' ? x : (x && (x.name || x.title)) || '').filter(Boolean); } catch (e) { tags = v.split(/[,，;；|]/).map(s => s.trim()).filter(Boolean); } } }
        if (tagJoin && r[m.id] != null) tags = tags.concat(tagsById.get(r[m.id]) || []);
        const star = m.star ? Math.max(0, Math.min(5, Math.round(Number(r[m.star]) || 0))) : 0;
        out.byRel.set(rel.toLowerCase(), { tags: [...new Set(tags)], note: m.note ? String(r[m.note] || '') : '', url: m.url ? String(r[m.url] || '') : '', star });
      }
      out.ok = out.byRel.size > 0; if (!out.ok) out.reason = '文件表是空的';
    } finally { try { db.close(); } catch (e) { /* */ } }
  } catch (e) { out.reason = '读取失败:' + e.message; }
  finally { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) { /* */ } }
  return out;
}
/* ---- Eagle 来源扫描(只读) */
function eagleScan(dir) {
  const meta = readJ(path.join(dir, 'metadata.json')) || {}; const files = []; let folders = 0, deleted = 0; const tags = new Set();
  (function cnt(l) { for (const f of arr(l)) { if (f && f.name) { folders++; cnt(f.children); } } })(meta.folders);
  const base = path.join(dir, 'images');
  for (const n of fs.readdirSync(base)) {
    if (!n.endsWith('.info')) continue; const m = readJ(path.join(base, n, 'metadata.json')); if (!m) continue;
    if (m.isDeleted) deleted++; for (const t of arr(m.tags)) tags.add(String(t));
    const want = m.name != null && m.ext ? m.name + '.' + m.ext : null; const f = want ? path.join(base, n, want) : null;
    let size = m.size || 0; if (f) { try { size = fs.statSync(f).size; } catch (e) { /* */ } }
    files.push({ path: f || path.join(base, n), size, ext: String(m.ext || '').toLowerCase(), name: (m.name || n) + (m.ext ? '.' + m.ext : ''), rel: [], star: m.star || 0, hasNote: !!m.annotation, hasUrl: !!m.url });
  }
  return { files, folders, deleted, tags: tags.size, withStar: files.filter(f => f.star).length, withNote: files.filter(f => f.hasNote).length, withUrl: files.filter(f => f.hasUrl).length, ver: meta.applicationVersion || '' };
}
const quickHash = f => new Promise(res => { try { const h = crypto.createHash('sha1'); const fd = fs.openSync(f, 'r'); const st = fs.fstatSync(fd); const b = Buffer.alloc(Math.min(65536, st.size)); fs.readSync(fd, b, 0, b.length, 0); h.update(b); if (st.size > 131072) { fs.readSync(fd, b, 0, b.length, st.size - b.length); h.update(b); } fs.closeSync(fd); h.update(String(st.size)); res(h.digest('hex')); } catch (e) { res(null); } });

function setup({ ipcMain, getLib, log }) {
  const L = (...a) => { try { log('[migrate]', ...a); } catch (e) { /* */ } };
  const jobs = new Map(); let seq = 0;
  async function preview(dir, o) {
    o = o || {}; const d = detect(dir); const lib = getLib(); const t0 = Date.now();
    let files, extra = {};
    if (d.kind === 'eagle') { const s = eagleScan(d.dir); files = s.files; extra = { folders: s.folders, tags: s.tags, trashed: s.deleted, withStar: s.withStar, withNote: s.withNote, withUrl: s.withUrl, eagleVersion: s.ver }; }
    else {
      const plan = await lib.planImport([d.dir], { skipHidden: true, all: !!o.allTypes }); files = plan.files.map(f => Object.assign({}, f, { ext: path.extname(f.path).slice(1).toLowerCase(), name: path.basename(f.path) }));
      const dirs = new Set(files.map(f => f.rel.join('/'))); extra = { folders: dirs.size, skippedUnsupported: plan.skipped.filter(s => s.reason === 'unsupported').length, errors: plan.errors.length };
      if (d.kind === 'pixcall') { const pm = pixcallMeta(d.dir, L); extra.pixcall = { ok: pm.ok, reason: pm.reason, matched: pm.ok ? files.filter(f => pm.byRel.has(path.relative(d.dir, f.path).replace(/\\/g, '/').toLowerCase())).length : 0, mapped: pm.mapped, tables: pm.tables.slice(0, 8) }; }
    }
    const byExt = {}; let bytes = 0; for (const f of files) { byExt[f.ext || '?'] = (byExt[f.ext || '?'] || 0) + 1; bytes += f.size || 0; }
    // 重复:来源内部(大小 + 头尾哈希)、与当前库(大小相同的再比完整 hash,上限 4000 个候选,避免预览太慢)
    const bySize = new Map(); for (const f of files) { let a = bySize.get(f.size); if (!a) bySize.set(f.size, a = []); a.push(f); }
    let srcDup = 0; for (const [, a] of bySize) if (a.length > 1) { const seen = new Set(); for (const f of a) { const h = await quickHash(f.path); if (!h) continue; if (seen.has(h)) srcDup++; else seen.add(h); } }
    const libSize = new Map(); for (const it of lib.store.values('items')) if (!it.deleted) { let a = libSize.get(it.size); if (!a) libSize.set(it.size, a = []); a.push(it); }
    let libDup = 0, checked = 0; const hashFile = lib._hashFile || null;
    for (const f of files) { const c = libSize.get(f.size); if (!c) continue; if (++checked > 4000) break; let h = null; try { h = hashFile ? await hashFile(f.path) : null; } catch (e) { h = null; } if (h && c.some(x => x.hash === h)) libDup++; }
    const sample = files.slice(0, 12).map(f => (f.rel && f.rel.length ? f.rel.join('/') + '/' : '') + f.name);
    return Object.assign({ kind: d.kind, name: d.name, dir: d.dir, files: files.length, bytes, byExt: Object.entries(byExt).sort((a, b) => b[1] - a[1]).slice(0, 10), srcDup, libDup, libDupChecked: Math.min(checked, 4000), sample, ms: Date.now() - t0, library: lib.name }, extra);
  }
  async function run(dir, o, emit) {
    o = Object.assign({ mode: 'copy', duplicate: 'skip', folderTags: false, target: '' }, o || {}); const d = detect(dir); const lib = getLib();
    if (o.mode !== 'copy' && o.mode !== 'link') throw new Error('mode');
    const ac = new AbortController(); const id = ++seq; jobs.set(id, ac); const t0 = Date.now();
    const onProgress = p => emit({ id, phase: 'import', done: p.done, total: p.total, added: p.added, skipped: p.skipped, failed: p.failed });
    try {
      let fid = null; const tname = (o.target || ('迁移 · ' + d.name)).slice(0, 80);
      if (tname) { try { fid = lib.createFolder(tname, null, { exact: false }).id; } catch (e) { fid = null; } }
      let rep;
      emit({ id, phase: 'scan' });
      if (d.kind === 'eagle') rep = await lib.importEagle(d.dir, { mode: o.mode, duplicate: o.duplicate, skipTrash: o.skipTrash !== false, folder: fid || undefined, onProgress, signal: ac.signal, useEagleThumbs: true });
      else {
        const plan = await lib.planImport([d.dir], { skipHidden: true, all: !!o.allTypes });
        for (const f of plan.files) f.rel = f.rel.slice(1);   // 去掉来源根目录名:直接放在目标文件夹下
        let pm = null; if (d.kind === 'pixcall') { pm = pixcallMeta(d.dir, L); emit({ id, phase: 'meta', pixcall: { ok: pm.ok, reason: pm.reason, n: pm.byRel.size } }); }
        const meta = f => { const m = {}; if (pm && pm.ok) { const x = pm.byRel.get(path.relative(d.dir, f.path).replace(/\\/g, '/').toLowerCase()); if (x) { if (x.tags.length) m.tags = x.tags; if (x.note) m.note = x.note; if (x.url) m.url = x.url; if (x.star) m.star = x.star; } }
          if (o.folderTags && f.rel.length) m.tags = (m.tags || []).concat(f.rel.map(String)); return Object.keys(m).length ? m : null; };
        const ir = await lib.importFiles([], { plan, mode: o.mode, duplicate: o.duplicate, mirrorFolders: true, folder: fid || undefined, meta, onProgress, signal: ac.signal, batchSize: 200 });
        rep = { items: ir.added.length, failed: ir.failed, skipped: ir.skipped.filter(s => s.reason === 'duplicate'), merged: ir.merged, cancelled: ir.cancelled, pixcallMeta: pm ? { ok: pm.ok, reason: pm.reason, n: pm.byRel.size } : undefined };
      }
      const out = { id, kind: d.kind, added: rep.items, duplicates: (rep.skipped || []).filter(s => s.reason !== 'trash').length, trashSkipped: (rep.skipped || []).filter(s => s.reason === 'trash').length, merged: (rep.merged || []).length, failed: (rep.failed || []).length, failedSample: (rep.failed || []).slice(0, 8).map(x => ({ name: path.basename(String(x.path || '')), error: String(x.error || '').slice(0, 120) })), cancelled: !!rep.cancelled, warnings: (rep.warnings || []).slice(0, 10), folders: rep.folders, tagGroups: rep.tagGroups, smartFolders: rep.smartFolders, pixcallMeta: rep.pixcallMeta, targetFolder: fid, ms: Date.now() - t0 };
      L('done', d.kind, JSON.stringify({ added: out.added, dup: out.duplicates, failed: out.failed, ms: out.ms }));
      emit(Object.assign({ phase: 'done' }, out)); return out;
    } finally { jobs.delete(id); }
  }
  const wrap = fn => async (...a) => { try { return { ok: true, data: await fn(...a) }; } catch (e) { L('error', e && e.message); return { ok: false, code: e && e.code, message: e && e.message || String(e) }; } };
  ipcMain.handle('mig:detect', wrap((e, dir) => detect(dir)));
  ipcMain.handle('mig:preview', wrap((e, dir, o) => preview(dir, o)));
  ipcMain.handle('mig:run', wrap((e, dir, o) => run(dir, o, ev => { try { if (!e.sender.isDestroyed()) e.sender.send('mig:progress', ev); } catch (x) { /* */ } })));
  ipcMain.handle('mig:cancel', (e, id) => { const ac = id ? jobs.get(id) : [...jobs.values()].pop(); if (ac) { ac.abort(); return true; } return false; });
  return { detect, preview, run };
}
module.exports = { setup, detect, pixcallMeta, eagleScan };
