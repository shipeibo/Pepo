'use strict';
// 导入(复制/引用、批量、文件夹递归、去重)、缩略图/分析、重新分析、链接检查
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const U = require('./util');
const C = require('./color');
const H = require('./phash');
const imaging = require('./imaging');
const L = require('./library');
const { Library, ITEMS, FOLDERS } = L;
const P = Library.prototype;
const arr = v => (v == null ? [] : Array.isArray(v) ? v : [v]);

const KIND = {};
for (const e of 'jpg jpeg jpe jfif png webp gif avif tif tiff bmp svg ico heic heif jxl exr hdr tga dds'.split(' ')) KIND[e] = 'image';
for (const e of ['psd', 'psb']) KIND[e] = 'psd'; for (const e of ['bip', 'ksp']) KIND[e] = 'keyshot';
for (const e of 'mp4 mov webm mkv avi m4v wmv flv ts mts m2ts 3gp asf f4v mpg mpeg m2v vob 3g2 divx'.split(' ')) KIND[e] = 'video';   // K71
for (const e of 'mp3 wav ogg m4a aac flac wma'.split(' ')) KIND[e] = 'audio';
for (const e of 'ttf otf woff woff2 ttc'.split(' ')) KIND[e] = 'font';
for (const e of 'glb gltf obj fbx stl c4d blend 3dm max ma mb 3ds dae'.split(' ')) KIND[e] = '3d';
for (const e of 'pdf ai eps doc docx xls xlsx ppt pptx txt md'.split(' ')) KIND[e] = 'doc';
const kindOf = ext => KIND[ext] || 'file';
const TEMPFILE = /^(~\$|\.~lock\.|.*\.(tmp|part|crdownload|download|swp)$)/i;

function hashFile(file) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha1'); const s = fs.createReadStream(file, { highWaterMark: 1 << 20 });
    s.on('data', d => h.update(d)); s.on('error', reject); s.on('end', () => resolve(h.digest('hex')));
  });
}
P._hashFile = hashFile;

// ---- 遍历:返回要导入的文件清单(不改库)
P.planImport = async function (paths, o) {
  o = Object.assign({ recursive: true, skipHidden: true, maxDepth: 40, limit: 1e7, all: true, extensions: null }, o || {});
  const files = [], skipped = [], errors = []; const seenDirs = new Set(); const own = this.dir + path.sep;
  const extSet = o.extensions ? new Set(o.extensions.map(e => String(e).toLowerCase().replace(/^\./, ''))) : null;
  const wantFile = (name, full) => {
    if (U.isJunkName(name) || TEMPFILE.test(name)) { skipped.push({ path: full, reason: 'junk' }); return false; }
    if (o.skipHidden && name.startsWith('.')) { skipped.push({ path: full, reason: 'hidden' }); return false; }
    const ext = path.extname(name).slice(1).toLowerCase();
    if (extSet && !extSet.has(ext)) { skipped.push({ path: full, reason: 'unsupported' }); return false; }
    if (!o.all && !(ext in KIND)) { skipped.push({ path: full, reason: 'unsupported' }); return false; }
    return true;
  };
  const walk = async (dir, rootName, rel, depth) => {
    let real; try { real = await fs.promises.realpath(dir); } catch (e) { errors.push({ path: dir, error: e.message }); return; }
    if (seenDirs.has(real)) return; seenDirs.add(real);
    if ((real + path.sep).startsWith(own)) { skipped.push({ path: dir, reason: 'inside-library' }); return; }
    let ents; try { ents = await fs.promises.readdir(dir, { withFileTypes: true }); } catch (e) { errors.push({ path: dir, error: e.message }); return; }
    ents.sort((a, b) => (a.name < b.name ? -1 : 1));
    for (const e of ents) {
      if (files.length >= o.limit) return;
      const full = path.join(dir, e.name);
      let isDir = e.isDirectory(), isFile = e.isFile();
      if (e.isSymbolicLink()) { try { const st = await fs.promises.stat(full); isDir = st.isDirectory(); isFile = st.isFile(); } catch (x) { errors.push({ path: full, error: '无效的符号链接' }); continue; } }
      if (isDir) { if (o.recursive && depth < o.maxDepth && !(o.skipHidden && e.name.startsWith('.'))) await walk(full, rootName, rel.concat(e.name), depth + 1); }
      else if (isFile) {
        if (!wantFile(e.name, full)) continue;
        try { const st = await fs.promises.stat(full); files.push({ path: full, size: st.size, mtimeMs: st.mtimeMs, birthMs: st.birthtimeMs || st.mtimeMs, rel: rel.slice() }); } catch (x) { errors.push({ path: full, error: x.message }); }
      }
    }
  };
  for (const p0 of arr(paths)) {
    const p = path.resolve(String(p0)); let st;
    try { st = await fs.promises.stat(p); } catch (e) { errors.push({ path: p, error: e.code === 'ENOENT' ? '文件不存在' : e.message }); continue; }
    if (st.isDirectory()) await walk(p, path.basename(p), [path.basename(p)], 0);
    else if (st.isFile()) { if (wantFile(path.basename(p), p)) files.push({ path: p, size: st.size, mtimeMs: st.mtimeMs, birthMs: st.birthtimeMs || st.mtimeMs, rel: [] }); }
  }
  // 去重提示(预扫描):与库内已有的同大小文件比对 hash
  const dups = [];
  if (o.checkDuplicates) {
    const bySize = new Map(); for (const it of this.store.values(ITEMS)) if (!it.deleted) { let a = bySize.get(it.size); if (!a) bySize.set(it.size, a = []); a.push(it); }
    for (const f of files) { const cands = bySize.get(f.size); if (!cands) continue; const h = await hashFile(f.path).catch(() => null); if (!h) continue; const hit = cands.find(c => c.hash === h); if (hit) dups.push({ path: f.path, existingId: hit.id, existingName: hit.name }); }
  }
  return { files, skipped, errors, duplicates: dups };
};

// ---- 分析:尺寸、缩略图、色板、哈希。写缩略图到 dir。永不抛(失败记录在 state)
P._analyzeFile = async function (file, ext, dir) {
  const s = this.settings; const r = { state: 'ok', err: '', width: 0, height: 0, thumb: null, tw: 0, th: 0, palette: [], dominant: null, dhash: null, phash: null, flat: false, format: ext };
  if (!imaging.PREVIEWABLE.has(ext) && !imaging.JS_EXT.has(ext)) { r.state = 'nopreview'; return r; }
  try {
    const a = await imaging.analyze(file, { ext, thumbSize: s.thumbSize, quality: s.thumbQuality });
    r.width = a.width; r.height = a.height; r.format = a.format || ext; if (a.damaged) { r.state = 'damaged'; r.err = '文件不完整,缩略图可能只有一部分'; }
    if (a.thumb) {
      const tn = '_thumbnail.' + a.thumb.ext; fs.writeFileSync(path.join(dir, tn), a.thumb.buffer); r.thumb = tn; r.tw = a.thumb.width; r.th = a.thumb.height;
      for (const other of ['_thumbnail.jpg', '_thumbnail.png']) if (other !== tn) { try { fs.unlinkSync(path.join(dir, other)); } catch (e) { /* 没有 */ } }
    }
    if (a.small) {
      r.palette = C.extractPalette(a.small.data, a.small.w, a.small.h, { count: s.paletteCount }).map(p => ({ hex: p.hex, ratio: p.ratio }));
      r.dominant = r.palette.length ? r.palette[0].hex : null;
      const h = H.hashes(a.small.data, a.small.w, a.small.h); r.dhash = h.dhash; r.phash = h.phash; r.flat = h.flat;
    }
  } catch (e) {
    if (e.code === 'ENOPREVIEW') { r.state = 'nopreview'; r.err = e.message; } else { r.state = 'broken'; r.err = String(e.message || e).slice(0, 200); }
  }
  return r;
};
const ANALYSIS_KEYS = ['state', 'err', 'width', 'height', 'thumb', 'tw', 'th', 'palette', 'dominant', 'dhash', 'phash', 'flat'];

P.importFiles = async function (paths, o) {
  this._rw();
  o = Object.assign({ mode: this.settings.importMode, duplicate: 'skip', recursive: true, concurrency: process.env.PEPO_LOWSPEC_ON === '1' ? (imaging.getBackend().name === 'sharp' ? 2 : 1) : (imaging.getBackend().name === 'sharp' ? 4 : 2), batchSize: 200, mirrorFolders: false, all: true }, o || {});
  if (o.mode !== 'copy' && o.mode !== 'link') throw U.err('EARG', 'mode 必须是 copy 或 link');
  if (o.folder && !this.store.has(FOLDERS, o.folder)) throw U.err('ENOENT', '目标文件夹不存在');
  const plan = o.plan || await this.planImport(paths, o);
  const rep = { added: [], skipped: plan.skipped.map(s => Object.assign({}, s)), failed: plan.errors.map(e => ({ path: e.path, error: e.error })), duplicates: [], merged: [], cancelled: false, total: plan.files.length, ms: 0 };
  const t0 = Date.now(); const signal = o.signal; const files = plan.files;
  let done = 0, pending = []; const batches = []; const undoNeed = []; const tags = this.parseTagText(o.tags || []);
  const folderCache = new Map();
  const folderFor = f => {
    if (!o.mirrorFolders || !f.rel.length) return o.folder || null;
    const key = f.rel.join('\u0001'); if (folderCache.has(key)) return folderCache.get(key);
    const id = this.ensureFolderPath(f.rel, o.folder || null); folderCache.set(key, id); return id;
  };
  const progress = (cur) => { if (o.onProgress) { try { o.onProgress({ done, total: files.length, added: rep.added.length + pending.length, skipped: rep.skipped.length, failed: rep.failed.length, current: cur }); } catch (e) { /* 回调错误不影响导入 */ } } };
  const flush = () => {
    if (!pending.length) return;
    const tx = this._tx(); const add = [];
    for (const rec of pending) {
      // 提交时再次查重(并发导入同内容文件)
      if (rec.item.hash && o.duplicate !== 'import') { const other = [...(this.hashIdx.get(rec.item.hash) || [])].map(i => this.store.get(ITEMS, i)).find(x => x && !x.deleted) || add.find(x => x.hash === rec.item.hash); if (other) { rep.skipped.push({ path: rec.src, reason: 'duplicate', existingId: other.id }); rep.duplicates.push({ path: rec.src, existingId: other.id }); U.rmrf(this.itemDir(rec.item.id)); continue; } }
      tx.setItem(rec.item); add.push(rec.item);
    }
    if (add.length) {
      // 自动标签:目标文件夹的 autoTags
      const fids = new Set(); for (const it of add) for (const f of it.folders) fids.add(f);
      const auto = []; for (const f of fids) for (const t of (this.store.get(FOLDERS, f).autoTags || [])) auto.push([f, t]);
      const mt = new Map(pending.map(r => [r.item.id, r.tags || []]));
      if (tags.length || auto.length || [...mt.values()].some(x => x.length)) for (const it of add) { const extra = tags.concat(auto.filter(a => it.folders.includes(a[0])).map(a => a[1]), mt.get(it.id) || []); if (extra.length) tx.setItem(Object.assign({}, it, { tags: this._mergeTagList(it.tags, extra, tx) })); }
      const ids = add.map(i => i.id); const mk = (from, to) => ids.forEach(id => { const a = path.join(this.dir, 'images', id + from), b = path.join(this.dir, 'images', id + to); if (fs.existsSync(a)) { try { fs.renameSync(a, b); } catch (e) { /* 忽略 */ } } });
      tx.commit('导入 ' + add.length + ' 个素材', { undo: () => mk('.info', '.undone'), redo: () => mk('.undone', '.info'), dispose: () => ids.forEach(id => U.rmrf(path.join(this.dir, 'images', id + '.undone'))) });
      batches.push(add.length); for (const it of add) rep.added.push(it.id);
    }
    pending = [];
  };
  const one = async (f) => {
    if (signal && signal.aborted) return;
    const name = path.basename(f.path); const { name: base, ext } = U.splitName(name);
    let item = null, dir = null;
    try {
      const hash = await hashFile(f.path);
      if (o.duplicate !== 'import') {
        const hit = [...(this.hashIdx.get(hash) || [])].map(i => this.store.get(ITEMS, i)).find(x => x && !x.deleted);
        if (hit) {
          let dec = o.duplicate; if (typeof dec === 'function') dec = await dec({ path: f.path, existing: this.view(hit) });
          if (dec === 'merge') { const tx = this._tx(); const fid = folderFor(f); tx.patch(hit.id, { tags: this._mergeTagList(hit.tags, tags, tx), folders: fid && !hit.folders.includes(fid) ? hit.folders.concat(fid) : hit.folders }); tx.commit('合并重复素材'); rep.merged.push({ path: f.path, existingId: hit.id }); }
          if (dec !== 'import') { rep.skipped.push({ path: f.path, reason: 'duplicate', existingId: hit.id }); rep.duplicates.push({ path: f.path, existingId: hit.id, name: hit.name }); return; }
        }
      }
      const id = U.genId(); dir = this.itemDir(id); U.mkdirp(dir);
      const diskFile = this._diskName(base, ext);
      if (o.mode === 'copy') await U.copyFileAtomic(f.path, path.join(dir, diskFile));
      const an = await this._analyzeFile(o.mode === 'copy' ? path.join(dir, diskFile) : f.path, ext, dir);
      if (an.state === 'broken' && o.skipBroken) { U.rmrf(dir); rep.skipped.push({ path: f.path, reason: 'broken', error: an.err }); return; }
      const fid = folderFor(f); const now = this._now();
      item = Object.assign({
        id, name: U.nfc(base), ext, file: o.mode === 'copy' ? diskFile : null, storage: o.mode, src: o.mode === 'link' ? path.resolve(f.path) : null, origin: path.resolve(f.path),
        size: f.size, mtime: Math.round(f.mtimeMs), btime: Math.round(f.birthMs), addedAt: now, modifiedAt: now, kind: kindOf(ext),
        tags: [], folders: fid ? [fid] : [], star: o.star || 0, label: o.label || null, note: o.note || '', url: o.url || '', annotation: '', hash,
        lastUsed: 0, uses: 0, deleted: 0, deletedFrom: [], missing: false,
      }, pickAnalysis(an));
      let mtags = null;
      if (o.meta) {     // 外部导入器(如 Eagle)用:按文件给出要带入的元数据
        const m = o.meta(f) || null;
        if (m) {
          for (const k of ['star', 'label', 'note', 'url', 'annotation', 'btime', 'mtime', 'addedAt', 'folders']) if (m[k] !== undefined && m[k] !== null) item[k] = m[k];
          if (m.name) item.name = U.nfc(String(m.name)); if (m.tags && m.tags.length) mtags = m.tags;
          if (m.deleted) { item.deleted = typeof m.deleted === 'number' ? m.deleted : now; item.deletedFrom = item.folders.slice(); item.folders = []; }
        }
      }
      U.writeFileAtomic(path.join(dir, 'pepo-item.json'), JSON.stringify(item), { fsync: false });
      pending.push({ item, src: f.path, tags: mtags });
      if (pending.length >= o.batchSize) flush();
    } catch (e) {
      if (dir) U.rmrf(dir);
      rep.failed.push({ path: f.path, error: e.code === 'ENOENT' ? '文件不存在或已被移走' : (e.message || String(e)) });
    } finally { done++; progress(f.path); }
  };
  try { await U.mapPool(files, o.concurrency, one, signal); } finally { flush(); }
  if (signal && signal.aborted) rep.cancelled = true;
  if (batches.length > 1) this._mergeUndo(batches.length, '导入 ' + rep.added.length + ' 个素材');
  rep.ms = Date.now() - t0; this._emit('import', rep.added); return rep;
};
function pickAnalysis(an) { const o = {}; for (const k of ANALYSIS_KEYS) o[k] = an[k]; return o; }

// ---- 重新生成缩略图 / 色板 / 哈希(例如换了缩略图大小、引用文件被修改)
P.reanalyze = async function (ids, o) {
  this._rw(); o = Object.assign({ concurrency: 4, force: true }, o || {});
  const list = ids == null ? [...this.store.values(ITEMS)] : arr(ids).map(i => this.store.get(ITEMS, i)).filter(Boolean);
  const rep = { ok: 0, failed: [], skipped: 0 }; const results = [];
  await U.mapPool(list, o.concurrency, async (it) => {
    if (!o.force && it.thumb && fs.existsSync(path.join(this.itemDir(it.id), it.thumb)) && it.state !== 'broken') { rep.skipped++; return; }
    const fp = this.filePath(it);
    if (!fp || !fs.existsSync(fp)) { rep.failed.push({ id: it.id, error: '源文件不存在' }); results.push([it.id, { missing: true }]); return; }
    U.mkdirp(this.itemDir(it.id));
    const an = await this._analyzeFile(fp, it.ext, this.itemDir(it.id));
    let st = null; try { st = fs.statSync(fp); } catch (e) { /* ignore */ }
    results.push([it.id, Object.assign(pickAnalysis(an), { missing: false }, st ? { size: st.size, mtime: Math.round(st.mtimeMs) } : {})]);
    if (an.state === 'broken') rep.failed.push({ id: it.id, error: an.err }); else rep.ok++;
  });
  const tx = this._tx(); for (const [id, p] of results) tx.patch(id, p); tx.commit('重新生成缩略图'); this._emit('reanalyze', results.map(r => r[0])); return rep;
};
P.refreshPalette = P.reanalyze;
// 自定义缩略图:传入一张图片文件路径
P.setCustomThumb = async function (id, imgFile) {
  this._rw(); const it = this.store.get(ITEMS, id); if (!it) throw U.err('ENOENT', '素材不存在');
  const ext = path.extname(imgFile).slice(1).toLowerCase(); const a = await imaging.analyze(imgFile, { ext, thumbSize: this.settings.thumbSize, quality: this.settings.thumbQuality });
  const dir = this.itemDir(id); U.mkdirp(dir); const tn = '_thumbnail.' + a.thumb.ext; fs.writeFileSync(path.join(dir, tn), a.thumb.buffer);
  for (const other of ['_thumbnail.jpg', '_thumbnail.png']) if (other !== tn) { try { fs.unlinkSync(path.join(dir, other)); } catch (e) { /* ignore */ } }
  const tx = this._tx(); tx.patch(id, { thumb: tn, tw: a.thumb.width, th: a.thumb.height, customThumb: true, state: it.state === 'nopreview' || it.state === 'broken' ? 'ok' : it.state }); tx.commit('自定义缩略图'); this._emit('thumb', [id]); return this.get(id);
};
// ---- 引用模式的链接管理
P.checkLinks = function (ids) {
  const list = ids == null ? [...this.store.values(ITEMS)] : arr(ids).map(i => this.store.get(ITEMS, i)).filter(Boolean); const missing = [], changed = [];
  const tx = this._tx();
  for (const it of list) {
    if (it.storage !== 'link') continue; let st = null; try { st = fs.statSync(it.src); } catch (e) { /* 不存在 */ }
    if (!st) { missing.push(it.id); if (!it.missing) tx.patch(it.id, { missing: true }); }
    else { if (it.missing) tx.patch(it.id, { missing: false }); if (st.size !== it.size || Math.abs(st.mtimeMs - it.mtime) > 1) changed.push(it.id); }
  }
  tx.commit('检查链接'); return { missing, changed };
};
P.relink = function (id, newPath) {
  const it = this.store.get(ITEMS, id); if (!it || it.storage !== 'link') throw U.err('EARG', '只有引用模式的素材可以重新链接'); if (!fs.existsSync(newPath)) throw U.err('ENOENT', '新路径不存在');
  const tx = this._tx(); tx.patch(id, { src: path.resolve(newPath), missing: false }); tx.commit('重新链接'); return this.get(id);
};
module.exports = { hashFile, kindOf, KIND };
