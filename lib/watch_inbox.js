'use strict';
/**
 * P0-7 监视渲染输出目录 → 「待审」骨架。
 * 纯 Node:轮询 mtime(后续可换 chokidar/USN)。不自动改盘上文件;
 * 回调 onNew(files) 由宿主决定导入到智能文件夹「待审」或打标签。
 */
const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');

const IMG_EXT = new Set(['.png', '.jpg', '.jpeg', '.webp', '.tif', '.tiff', '.exr', '.bmp', '.psd', '.psb']);

function isImg(name) {
  const e = path.extname(name || '').toLowerCase();
  return IMG_EXT.has(e) && !/^\._/.test(path.basename(name || ''));
}

class WatchInbox extends EventEmitter {
  constructor(opts) {
    super();
    this.opts = Object.assign({ intervalMs: 2500, stabilizeMs: 800 }, opts || {});
    this.roots = new Map(); // id -> {path,label,seen:Map<path,{size,mtime}>, timer}
    this._timer = null;
  }
  addRoot(dir, label) {
    dir = path.resolve(dir);
    if (!fs.existsSync(dir)) throw Object.assign(new Error('目录不存在:' + dir), { code: 'ENOENT' });
    const id = 'w_' + Buffer.from(dir).toString('base64url').slice(0, 16);
    if (this.roots.has(id)) return id;
    this.roots.set(id, { id, path: dir, label: label || path.basename(dir), seen: new Map(), folderHint: '待审' });
    this._scan(id, true);
    this._arm();
    return id;
  }
  removeRoot(id) { this.roots.delete(id); if (!this.roots.size) this.stop(); }
  list() { return [...this.roots.values()].map(r => ({ id: r.id, path: r.path, label: r.label, count: r.seen.size, folderHint: r.folderHint })); }
  stop() { if (this._timer) { clearInterval(this._timer); this._timer = null; } }
  _arm() {
    if (this._timer) return;
    this._timer = setInterval(() => { for (const id of this.roots.keys()) this._scan(id, false); }, this.opts.intervalMs);
    if (this._timer.unref) this._timer.unref();
  }
  _scan(id, bootstrap) {
    const r = this.roots.get(id); if (!r) return;
    let entries = [];
    try { entries = fs.readdirSync(r.path, { withFileTypes: true }); } catch (e) { this.emit('error', { id, error: String(e.message || e) }); return; }
    const now = Date.now();
    const fresh = [];
    for (const d of entries) {
      if (!d.isFile() || !isImg(d.name)) continue;
      const fp = path.join(r.path, d.name);
      let st; try { st = fs.statSync(fp); } catch (e) { continue; }
      const prev = r.seen.get(fp);
      const rec = { size: st.size, mtime: +st.mtime };
      if (!prev) {
        r.seen.set(fp, rec);
        if (!bootstrap && (now - rec.mtime) < 3600e3) fresh.push({ path: fp, name: d.name, size: rec.size, mtime: rec.mtime });
      } else if (prev.size !== rec.size || prev.mtime !== rec.mtime) {
        r.seen.set(fp, rec);
        if (!bootstrap) fresh.push({ path: fp, name: d.name, size: rec.size, mtime: rec.mtime });
      }
    }
    if (fresh.length) this.emit('new', { id, root: r.path, folderHint: r.folderHint, files: fresh });
  }
}

module.exports = { WatchInbox, isImg, IMG_EXT };
