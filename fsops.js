'use strict';
// 文件系统相关 IPC:列目录、批量重命名(两阶段,处理互换/大小写)、保存文件、选择文件夹
const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');
const U = require('./lib/util');

const norm = p => (process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p));
const BAD = /[<>:"/\\|?*\u0000-\u001f]/;

function listImages(dir, isImg, recursive, maxDepth, limit) {
  const out = [];
  const walk = (d, depth) => {
    if (out.length >= limit) return;
    let ents = [];
    try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch (e) { return; }
    for (const e of ents) {
      if (out.length >= limit) return;
      const p = path.join(d, e.name);
      if (e.isDirectory()) { if (recursive && depth < maxDepth && !e.name.startsWith('.')) walk(p, depth + 1); }
      else if (e.isFile() && isImg(e.name) && !U.isJunkName(e.name)) {
        let st = null; try { st = fs.statSync(p); } catch (e2) { continue; }
        if (U.isTinySuspectImage(e.name, st.size)) continue; // 软启发:极小疑似假图
        out.push({ path: p, name: e.name, dir: d, size: st.size, mtimeMs: st.mtimeMs, birthMs: st.birthtimeMs, url: pathToFileURL(p).href });
      }
    }
  };
  walk(dir, 0);
  return out;
}

function renameBatch(ops) {
  const res = ops.map(o => ({ from: o.from, to: o.to, ok: false, error: '' }));
  const live = [];
  const srcSet = new Set(ops.map(o => norm(o.from)));
  const targets = new Set();
  res.forEach((r, i) => {
    if (!r.from || !r.to) { r.error = '参数无效'; return; }
    if (norm(r.from) === norm(r.to) && r.from === r.to) { r.ok = true; r.same = true; return; }
    const name = path.basename(r.to);
    if (!name || BAD.test(name) || /[. ]$/.test(name)) { r.error = '新文件名含有非法字符'; return; }
    if (!fs.existsSync(r.from)) { r.error = '原文件不存在(可能已被移动或删除)'; return; }
    const tk = norm(r.to);
    if (targets.has(tk)) { r.error = '与本批其他文件的新名字重复'; return; }
    if (fs.existsSync(r.to) && !srcSet.has(tk) && norm(r.from) !== tk) { r.error = '目标文件名已存在'; return; }
    targets.add(tk);
    live.push(i);
  });
  const tmp = {};
  const rnd = Math.random().toString(36).slice(2, 8);
  live.forEach((i, k) => {
    const r = res[i];
    const t = path.join(path.dirname(r.from), '.pepo_' + rnd + '_' + k + '.tmp');
    try { fs.renameSync(r.from, t); tmp[i] = t; } catch (e) { r.error = '重命名失败:' + (e.code === 'EBUSY' || e.code === 'EPERM' || e.code === 'EACCES' ? '文件被占用或没有权限' : e.message); }
  });
  live.forEach(i => {
    const r = res[i]; const t = tmp[i];
    if (!t) return;
    try { fs.renameSync(t, r.to); r.ok = true; r.url = pathToFileURL(r.to).href; }
    catch (e) {
      r.error = '重命名失败:' + (e.message || e);
      try { fs.renameSync(t, r.from); } catch (e2) { r.error += '(且无法还原,文件暂存为 ' + t + ')'; }
    }
  });
  return res;
}

function uniquePath(dir, name) {
  const ext = path.extname(name), base = name.slice(0, name.length - ext.length);
  let p = path.join(dir, name), n = 0;
  while (fs.existsSync(p) && n < 9999) { n++; p = path.join(dir, base + '_' + n + ext); }
  return p;
}

function setup(ipcMain, ctx) {
  const { dialog, getWin, log, isImg } = ctx;
  ipcMain.handle('fs:list', (e, o) => {
    try { return { ok: true, files: listImages(String(o.dir), isImg, !!o.recursive, 10, 20000) }; }
    catch (err) { return { ok: false, message: String(err && err.message || err), files: [] }; }
  });
  ipcMain.handle('fs:stat', (e, paths) => (paths || []).map(p => {
    try { const s = fs.statSync(p); return { path: p, isDir: s.isDirectory(), size: s.size, mtimeMs: s.mtimeMs, birthMs: s.birthtimeMs }; }
    catch (err) { return { path: p, missing: true }; }
  }));
  ipcMain.handle('fs:exists', (e, paths) => (paths || []).map(p => { try { return fs.existsSync(p); } catch (err) { return false; } }));
  ipcMain.handle('fs:rename', (e, ops) => {
    try { const r = renameBatch((ops || []).slice(0, 20000)); log('fs rename', r.filter(x => x.ok && !x.same).length, 'ok', r.filter(x => !x.ok).length, 'fail'); return r; }
    catch (err) { log('fs rename error', err); return []; }
  });
  ipcMain.handle('fs:save', (e, o) => {
    try {
      if (!o || !o.dir || !o.name || !o.bytes) return { ok: false, message: '缺少参数' };
      const name = String(o.name).replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_');
      try { fs.mkdirSync(o.dir, { recursive: true }); } catch (err) { return { ok: false, message: '无法创建文件夹:' + o.dir }; }
      try { fs.accessSync(o.dir, fs.constants.W_OK); } catch (err) { return { ok: false, message: '没有写入权限:' + o.dir }; }
      let p = path.join(o.dir, name);
      const mode = o.mode || 'unique';
      if (fs.existsSync(p)) {
        if (mode === 'unique') p = uniquePath(o.dir, name);
        else if (mode === 'skip') return { ok: true, skipped: true, path: p };
      }
      fs.writeFileSync(p, Buffer.from(o.bytes));
      return { ok: true, path: p, name: path.basename(p), size: fs.statSync(p).size, url: pathToFileURL(p).href };
    } catch (err) { log('fs save error', err); return { ok: false, message: '保存失败:' + (err && err.message || err) }; }
  });
  ipcMain.handle('fs:pickDir', async (e, o) => {
    try {
      const r = await dialog.showOpenDialog(getWin(), { title: (o && o.title) || '选择文件夹', defaultPath: (o && o.defaultPath) || undefined, properties: ['openDirectory', 'createDirectory'] });
      return r.canceled || !r.filePaths.length ? null : r.filePaths[0];
    } catch (err) { log('pickDir error', err); return null; }
  });
  ipcMain.handle('app:asset', (e, name) => {
    try { return fs.readFileSync(path.join(__dirname, 'assets', path.basename(String(name)))); } catch (err) { log('asset read failed', name, err && err.message); return null; }
  });
  ipcMain.handle('fs:dirname', (e, p) => path.dirname(String(p)));
}
module.exports = { setup, renameBatch, listImages, uniquePath };
