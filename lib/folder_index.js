'use strict';
/* Pepo · 选盘/共享盘旁路索引（不入库）
 * - 扫文件夹 / UNC 根 → 内存条目；可选 JSON 缓存
 * - 查询复用 smart_search_query（Everything 语法子集对盘文件生效）
 * - 无 Electron 依赖，可单测
 * 方案: /workspace/viewer/SHARE_DRIVE_SEARCH.md
 */
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const ESQ = require('./smart_search_query');

let isJunkName = () => false;
try { isJunkName = require('./util').isJunkName || isJunkName; } catch (e) { /* 单测可不带 util */ }

const IMG_EXT = new Set([
  'jpg', 'jpeg', 'jpe', 'jfif', 'png', 'gif', 'bmp', 'webp', 'tif', 'tiff',
  'heic', 'heif', 'avif', 'jxl', 'tga', 'psd', 'psb', 'exr', 'hdr', 'svg', 'ico',
]);
const CLIP_EXT = new Set(['jpg', 'jpeg', 'jpe', 'jfif', 'png', 'webp', 'gif', 'bmp', 'tif', 'tiff', 'heic', 'heif', 'avif']);

function isUnc(p) {
  const s = String(p || '');
  return /^\\\\[^\\\/]+[\\\/]/.test(s) || /^\/\/[^\\\/]+\//.test(s);
}
/** 规范化根路径：UNC 保留 \\server\share\...；其它走 path.normalize */
function normPath(p) {
  let s = String(p || '').trim();
  if (!s) return '';
  if (isUnc(s)) {
    s = s.replace(/\//g, '\\').replace(/\\+$/, '');
    // //server/share → \\server\share
    if (s.startsWith('\\\\')) return s;
    return '\\\\' + s.replace(/^\\+/, '');
  }
  try { s = path.resolve(s); } catch (e) { /* keep */ }
  return s.replace(/[\\\/]+$/, '') || s;
}
function pathId(p) {
  return crypto.createHash('sha1').update(String(p)).digest('hex').slice(0, 16);
}
function splitName(file) {
  const base = path.basename(file);
  const i = base.lastIndexOf('.');
  if (i <= 0) return { name: base, ext: '' };
  return { name: base.slice(0, i), ext: base.slice(i + 1).toLowerCase() };
}
function joinUnc(root, parts) {
  // path.join 在 Linux 上会弄坏 UNC；手工拼
  if (!isUnc(root)) return path.join(root, ...parts);
  const sep = '\\';
  return root.replace(/\\+$/, '') + sep + parts.join(sep).replace(/\\+/g, sep);
}

function makeEntry(abs, rootId, rootPath, st, depth) {
  const { name, ext } = splitName(abs);
  let rel = abs;
  if (isUnc(rootPath) || isUnc(abs)) {
    const r = rootPath.replace(/\\+$/, '').toLowerCase();
    const a = abs.toLowerCase();
    rel = a.startsWith(r) ? abs.slice(rootPath.length).replace(/^[\\\/]+/, '') : path.basename(abs);
  } else {
    rel = path.relative(rootPath, abs);
  }
  return {
    id: 'f_' + pathId(abs),
    rootId,
    path: abs,
    rel: String(rel).replace(/\\/g, '/'),
    name,
    ext,
    size: st && st.size || 0,
    mtime: st && st.mtimeMs ? Math.round(st.mtimeMs) : (st && st.mtime ? +st.mtime : 0),
    btime: st && st.birthtimeMs ? Math.round(st.birthtimeMs) : 0,
    depth: depth || 0,
    kind: ext === 'psd' || ext === 'psb' ? 'psd' : 'image',
  };
}

/**
 * 递归扫描一个根目录。
 * @returns {{ entries: object[], errors: string[], ms: number, unreachable: boolean }}
 */
function scanRoot(rootPath, o) {
  o = o || {};
  const maxDepth = o.maxDepth == null ? 12 : o.maxDepth;
  const t0 = Date.now();
  const root = normPath(rootPath);
  const rootId = o.rootId || pathId(root);
  const entries = [];
  const errors = [];
  let unreachable = false;
  const skipDir = name => {
    if (!name || name === '.' || name === '..') return true;
    if (isJunkName(name)) return true;
    if (/^\./.test(name) && name !== '.') return true; // 隐藏目录
    if (/^(node_modules|\.git|\.svn|\$RECYCLE\.BIN|System Volume Information)$/i.test(name)) return true;
    return false;
  };
  function walk(dir, depth) {
    if (depth > maxDepth) return;
    let list;
    try { list = fs.readdirSync(dir, { withFileTypes: true }); }
    catch (e) {
      if (depth === 0) unreachable = true;
      errors.push(dir + ': ' + (e && e.message || e));
      return;
    }
    for (const d of list) {
      const name = d.name;
      if (d.isDirectory()) {
        if (skipDir(name)) continue;
        walk(isUnc(dir) ? joinUnc(dir, [name]) : path.join(dir, name), depth + 1);
        continue;
      }
      if (!d.isFile()) continue;
      if (isJunkName(name)) continue;
      const { ext } = splitName(name);
      if (!IMG_EXT.has(ext)) continue;
      const abs = isUnc(dir) ? joinUnc(dir, [name]) : path.join(dir, name);
      let st = null;
      try { st = fs.statSync(abs); } catch (e) { errors.push(abs + ': ' + (e && e.message || e)); continue; }
      if (o.skipTiny && st.size < 1024 && CLIP_EXT.has(ext)) continue;
      entries.push(makeEntry(abs, rootId, root, st, depth));
    }
  }
  try {
    const st = fs.statSync(root);
    if (!st.isDirectory()) { unreachable = true; errors.push('不是文件夹: ' + root); }
    else walk(root, 0);
  } catch (e) {
    unreachable = true;
    errors.push(root + ': ' + (e && e.message || e));
  }
  return { entries, errors, ms: Date.now() - t0, unreachable, root, rootId };
}

/** 多根内存索引 */
class FolderIndex {
  constructor() {
    this.roots = new Map();   // id -> { id, path, label, addedAt, lastScan, fileCount, offline, error }
    this.byRoot = new Map();  // id -> entries[]
    this.byId = new Map();    // entry.id -> entry
  }
  listRoots() { return Array.from(this.roots.values()).map(r => Object.assign({}, r)); }
  getRoot(id) { return this.roots.get(id) || null; }
  addRootMeta(meta) {
    const path0 = normPath(meta.path);
    if (!path0) throw Object.assign(new Error('路径为空'), { code: 'EBADPATH' });
    const id = meta.id || pathId(path0);
    const label = meta.label || (isUnc(path0) ? path0 : path.basename(path0) || path0);
    const row = {
      id, path: path0, label, unc: isUnc(path0),
      addedAt: meta.addedAt || Date.now(),
      lastScan: meta.lastScan || 0,
      fileCount: meta.fileCount || 0,
      offline: !!meta.offline,
      error: meta.error || '',
    };
    this.roots.set(id, row);
    if (!this.byRoot.has(id)) this.byRoot.set(id, []);
    return row;
  }
  removeRoot(id, o) {
    this.roots.delete(id);
    const ents = this.byRoot.get(id) || [];
    for (const e of ents) this.byId.delete(e.id);
    this.byRoot.delete(id);
    return { removed: id, had: ents.length };
  }
  setEntries(rootId, entries) {
    const old = this.byRoot.get(rootId) || [];
    for (const e of old) this.byId.delete(e.id);
    this.byRoot.set(rootId, entries);
    for (const e of entries) this.byId.set(e.id, e);
    const r = this.roots.get(rootId);
    if (r) { r.fileCount = entries.length; r.lastScan = Date.now(); }
  }
  /** 扫描并替换该根条目 */
  scan(rootId, o) {
    const r = this.roots.get(rootId);
    if (!r) throw Object.assign(new Error('根不存在'), { code: 'ENOROOT' });
    const res = scanRoot(r.path, Object.assign({}, o, { rootId }));
    if (res.unreachable && (this.byRoot.get(rootId) || []).length) {
      // 离线：保留旧条目
      r.offline = true;
      r.error = (res.errors[0] || '不可达').slice(0, 200);
      return { root: Object.assign({}, r), kept: true, errors: res.errors, ms: res.ms, count: r.fileCount };
    }
    this.setEntries(rootId, res.entries);
    r.offline = !!res.unreachable;
    r.error = res.unreachable ? (res.errors[0] || '不可达').slice(0, 200) : '';
    r.path = res.root || r.path;
    return { root: Object.assign({}, r), kept: false, errors: res.errors, ms: res.ms, count: res.entries.length };
  }
  allEntries(rootIds) {
    if (!rootIds || !rootIds.length) {
      const out = [];
      for (const arr of this.byRoot.values()) for (const e of arr) out.push(e);
      return out;
    }
    const out = [];
    for (const id of rootIds) {
      const arr = this.byRoot.get(id);
      if (arr) for (const e of arr) out.push(e);
    }
    return out;
  }
  /**
   * Everything 式文件名秒搜
   * @returns {{ items, total, ms, es }}
   */
  search(q, o) {
    o = o || {};
    const t0 = Date.now();
    const items0 = this.allEntries(o.rootIds);
    const limit = o.limit == null ? 500 : o.limit;
    const c = ESQ.compile(String(q || ''), o.opts || {});
    const ctx = {
      diskPath: it => it.path || '',
      folderPaths: () => [],
      folderNames: () => [],
      all: () => items0,
    };
    const hit = [];
    for (const it of items0) {
      try { if (c.pred(it, ctx)) hit.push(it); } catch (e) { /* 单条谓词异常跳过 */ }
      if (limit > 0 && hit.length >= limit && !c.count) { /* 先收齐再截断 */ }
    }
    let items = hit;
    if (c.count > 0) items = items.slice(0, c.count);
    else if (limit > 0) items = items.slice(0, limit);
    return {
      items,
      total: hit.length,
      ms: Date.now() - t0,
      es: { matched: hit.length, errors: c.errors, unsupported: c.unsupported, kinds: c.kinds, terms: c.terms, count: c.count },
    };
  }
  clipCandidates(rootIds) {
    return this.allEntries(rootIds).filter(e => CLIP_EXT.has(e.ext)).map(e => ({
      id: e.id,
      file: e.path,
      key: [e.size || 0, e.mtime || 0].join('|'),
    }));
  }
  toJSON() {
    return {
      roots: this.listRoots(),
      // 条目太大时由宿主决定是否落盘缓存；这里只序列化元数据
    };
  }
  static fromJSON(j) {
    const ix = new FolderIndex();
    for (const r of (j && j.roots) || []) ix.addRootMeta(r);
    return ix;
  }
}

module.exports = {
  FolderIndex, scanRoot, normPath, isUnc, pathId, makeEntry, IMG_EXT, CLIP_EXT, version: 1,
};
