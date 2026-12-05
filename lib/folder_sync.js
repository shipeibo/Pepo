'use strict';
/**
 * Pepo L14 · 外部文件夹变化检测（增/删/改）
 * 纯 Node：轮询 mtime+size（可选 fs.watch 加速），不依赖 P0 / Codex。
 * 回调由 folder_sync_host 决定入库 / 更新 / 标缺失。
 */
const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');

// 与 importer.KIND 对齐的常见素材扩展（监视侧白名单，可配）
const DEFAULT_EXT = new Set([
  '.png', '.jpg', '.jpeg', '.jpe', '.jfif', '.webp', '.gif', '.avif', '.tif', '.tiff',
  '.bmp', '.svg', '.ico', '.heic', '.heif', '.jxl', '.exr', '.hdr', '.tga', '.dds',
  '.psd', '.psb', '.bip', '.ksp',
  '.mp4', '.mov', '.webm', '.mkv', '.avi', '.m4v',
  '.glb', '.gltf', '.obj', '.fbx', '.stl', '.c4d', '.blend', '.3dm',
  '.pdf', '.ai', '.eps',
]);
const TEMPFILE = /^(~\$|\.~lock\.|.*\.(tmp|part|crdownload|download|swp)$)/i;
const JUNK = /^\._|^Thumbs\.db$|^\.DS_Store$/i;

function norm(p) {
  try { return path.resolve(String(p || '')); } catch (e) { return ''; }
}
function under(root, fp) {
  const r = norm(root), f = norm(fp);
  if (!r || !f) return false;
  return f === r || f.startsWith(r + path.sep);
}
function isWanted(name, extSet) {
  if (!name || JUNK.test(name) || TEMPFILE.test(name) || name.startsWith('.')) return false;
  const e = path.extname(name).toLowerCase();
  return !extSet || extSet.has(e);
}

class FolderSyncWatcher extends EventEmitter {
  constructor(opts) {
    super();
    this.opts = Object.assign({
      intervalMs: 2800,
      stabilizeMs: 900,
      maxDepth: 24,
      useFsWatch: true,
      extensions: null, // null = DEFAULT_EXT
    }, opts || {});
    this.roots = new Map(); // id -> root
    this._timer = null;
    this._ext = this.opts.extensions
      ? new Set([...this.opts.extensions].map(e => (String(e).startsWith('.') ? String(e) : '.' + e).toLowerCase()))
      : DEFAULT_EXT;
  }

  static rootId(dir) {
    return 'fs_' + Buffer.from(norm(dir)).toString('base64url').slice(0, 18);
  }

  addRoot(dir, meta) {
    dir = norm(dir);
    if (!dir) throw Object.assign(new Error('路径为空'), { code: 'EBADPATH' });
    if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
      throw Object.assign(new Error('目录不存在:' + dir), { code: 'ENOENT' });
    }
    const id = FolderSyncWatcher.rootId(dir);
    if (this.roots.has(id)) return id;
    const r = {
      id,
      path: dir,
      label: (meta && meta.label) || path.basename(dir),
      folderId: meta && meta.folderId || null,
      mode: (meta && meta.mode) || 'link',
      mirrorFolders: !!(meta && meta.mirrorFolders),
      recursive: meta && meta.recursive === false ? false : true,
      enabled: meta && meta.enabled === false ? false : true,
      seen: new Map(),          // absPath -> {size,mtime}
      pending: new Map(),       // absPath -> {size,mtime,since,kind}
      watcher: null,
      lastScan: 0,
      lastError: '',
    };
    this.roots.set(id, r);
    this._scan(id, true);
    if (r.enabled) this._armWatch(r);
    this._arm();
    return id;
  }

  updateRoot(id, patch) {
    const r = this.roots.get(id); if (!r) return null;
    patch = patch || {};
    if (patch.label != null) r.label = String(patch.label);
    if (patch.folderId !== undefined) r.folderId = patch.folderId || null;
    if (patch.mode === 'copy' || patch.mode === 'link') r.mode = patch.mode;
    if (patch.mirrorFolders != null) r.mirrorFolders = !!patch.mirrorFolders;
    if (patch.recursive != null) r.recursive = !!patch.recursive;
    if (patch.enabled != null) {
      r.enabled = !!patch.enabled;
      if (r.enabled) this._armWatch(r); else this._disarmWatch(r);
    }
    this._arm();
    return this._pub(r);
  }

  removeRoot(id) {
    const r = this.roots.get(id);
    if (r) { this._disarmWatch(r); this.roots.delete(id); }
    if (!this.roots.size) this.stop();
    return true;
  }

  list() { return [...this.roots.values()].map(r => this._pub(r)); }
  get(id) { const r = this.roots.get(id); return r ? this._pub(r) : null; }

  stop() {
    if (this._timer) { clearInterval(this._timer); this._timer = null; }
    for (const r of this.roots.values()) this._disarmWatch(r);
  }

  /** 立即扫一遍（不 bootstrap），返回本轮事件摘要 */
  scanNow(id) {
    const ids = id ? [id] : [...this.roots.keys()];
    const out = [];
    for (const i of ids) {
      const ev = this._scan(i, false);
      if (ev) out.push(ev);
    }
    return out;
  }

  _pub(r) {
    return {
      id: r.id, path: r.path, label: r.label, folderId: r.folderId,
      mode: r.mode, mirrorFolders: r.mirrorFolders, recursive: r.recursive,
      enabled: r.enabled, count: r.seen.size, lastScan: r.lastScan, lastError: r.lastError,
    };
  }

  _arm() {
    if (this._timer) return;
    const tick = () => {
      for (const [id, r] of this.roots) {
        if (!r.enabled) continue;
        this._scan(id, false);
        this._flushPending(id);
      }
    };
    this._timer = setInterval(tick, this.opts.intervalMs);
    if (this._timer.unref) this._timer.unref();
  }

  _armWatch(r) {
    this._disarmWatch(r);
    if (!this.opts.useFsWatch || !r.enabled) return;
    try {
      let t = null;
      r.watcher = fs.watch(r.path, { recursive: !!r.recursive, persistent: false }, () => {
        clearTimeout(t);
        t = setTimeout(() => { if (this.roots.has(r.id) && r.enabled) this._scan(r.id, false); }, 400);
      });
      r.watcher.on('error', () => { this._disarmWatch(r); });
    } catch (e) {
      // Windows 部分盘不支持 recursive watch，仅靠轮询即可
      r.watcher = null;
    }
  }

  _disarmWatch(r) {
    if (r.watcher) {
      try { r.watcher.close(); } catch (e) { /* */ }
      r.watcher = null;
    }
  }

  _walk(rootPath, recursive, maxDepth) {
    const files = [];
    const walk = (dir, depth) => {
      let ents;
      try { ents = fs.readdirSync(dir, { withFileTypes: true }); }
      catch (e) { return; }
      for (const d of ents) {
        const fp = path.join(dir, d.name);
        let isDir = d.isDirectory(), isFile = d.isFile();
        if (d.isSymbolicLink()) {
          try {
            const st = fs.statSync(fp);
            isDir = st.isDirectory(); isFile = st.isFile();
          } catch (e) { continue; }
        }
        if (isDir) {
          if (recursive && depth < maxDepth && !d.name.startsWith('.')) walk(fp, depth + 1);
        } else if (isFile && isWanted(d.name, this._ext)) {
          try {
            const st = fs.statSync(fp);
            files.push({ path: fp, name: d.name, size: st.size, mtime: Math.round(st.mtimeMs) });
          } catch (e) { /* */ }
        }
      }
    };
    walk(rootPath, 0);
    return files;
  }

  _scan(id, bootstrap) {
    const r = this.roots.get(id); if (!r) return null;
    if (!r.enabled && !bootstrap) return null;
    let files = [];
    try {
      files = this._walk(r.path, r.recursive, this.opts.maxDepth);
      r.lastError = '';
    } catch (e) {
      r.lastError = String(e.message || e);
      this.emit('error', { id, root: r.path, error: r.lastError });
      return null;
    }
    r.lastScan = Date.now();
    const now = Date.now();
    const cur = new Set();
    const added = [], changed = [], removed = [];
    const stabilize = this.opts.stabilizeMs;

    for (const f of files) {
      cur.add(f.path);
      const prev = r.seen.get(f.path);
      const rec = { size: f.size, mtime: f.mtime };
      if (!prev) {
        if (bootstrap) {
          r.seen.set(f.path, rec);
        } else {
          //  Stabilization: wait until size/mtime settle
          const pend = r.pending.get(f.path);
          if (!pend || pend.size !== rec.size || pend.mtime !== rec.mtime) {
            r.pending.set(f.path, { size: rec.size, mtime: rec.mtime, since: now, kind: 'add' });
          } else if (now - pend.since >= stabilize) {
            r.pending.delete(f.path);
            r.seen.set(f.path, rec);
            added.push(f);
          }
        }
      } else if (prev.size !== rec.size || prev.mtime !== rec.mtime) {
        if (bootstrap) {
          r.seen.set(f.path, rec);
        } else {
          const pend = r.pending.get(f.path);
          if (!pend || pend.size !== rec.size || pend.mtime !== rec.mtime) {
            r.pending.set(f.path, { size: rec.size, mtime: rec.mtime, since: now, kind: 'change' });
          } else if (now - pend.since >= stabilize) {
            r.pending.delete(f.path);
            r.seen.set(f.path, rec);
            changed.push(f);
          }
        }
      }
    }

    for (const fp of [...r.seen.keys()]) {
      if (cur.has(fp)) continue;
      if (bootstrap) { r.seen.delete(fp); continue; }
      const prev = r.seen.get(fp);
      r.seen.delete(fp);
      r.pending.delete(fp);
      removed.push({ path: fp, name: path.basename(fp), size: prev && prev.size, mtime: prev && prev.mtime });
    }

    if (bootstrap) return { id, root: r.path, bootstrap: true, count: r.seen.size };

    const ev = {
      id, root: r.path, label: r.label, folderId: r.folderId,
      mode: r.mode, mirrorFolders: r.mirrorFolders,
      added, changed, removed,
    };
    if (added.length || changed.length || removed.length) {
      this.emit('change', ev);
      if (added.length) this.emit('add', Object.assign({}, ev, { files: added }));
      if (changed.length) this.emit('modify', Object.assign({}, ev, { files: changed }));
      if (removed.length) this.emit('unlink', Object.assign({}, ev, { files: removed }));
    }
    return ev;
  }

  _flushPending(id) {
    const r = this.roots.get(id); if (!r || !r.pending.size) return;
    // pending 在 _scan 里按 stabilize 推进；这里空实现占位
  }
}

module.exports = {
  FolderSyncWatcher,
  DEFAULT_EXT,
  under,
  norm,
  isWanted,
};
