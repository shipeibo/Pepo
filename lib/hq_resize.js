'use strict';
/* motion-K53 高质量缩小(主进程,sharp/libvips,全部异步不卡主线程)
 * Lanczos3(清晰)或区域平均(柔和,线性核按缩放比例展开)+ 可选轻度锐化;保留 ICC / 透明通道 / EXIF(方向已摆正);
 * 结果另存为新文件(<原名>_<宽>x<高>.<扩展名>,同名自动加序号),绝不覆盖原图。 */
const fs = require('fs');
const path = require('path');
const INNER = /[\\/][^\\/]+\.pepolib[\\/]|[\\/][^\\/]+\.library[\\/]images[\\/]/i;   // 素材库内部文件夹:不往里写
const SAME = { jpg: 'jpg', jpeg: 'jpg', jpe: 'jpg', jfif: 'jpg', png: 'png', webp: 'webp', tif: 'tif', tiff: 'tif', avif: 'avif' };
function setup(ipcMain, ctx) {
  const { dialog, getWin, log, fileEntry } = ctx;
  const U = require('./util');
  const L = (...a) => { try { log('[hqresize]', ...a); } catch (e) { /* */ } };
  const sharpOf = () => { const s = U.dep('sharp', true); if (s) { s.cache(false); } return s; };
  const input = o => (o.bytes ? Buffer.from(o.bytes) : o.src);
  async function probe(o) {
    const sharp = sharpOf(); if (!sharp) return { ok: false, sharp: false };
    try {
      const m = await sharp(input(o), { limitInputPixels: false, failOn: 'none' }).metadata();
      const rot = m.orientation >= 5 && m.orientation <= 8;
      return { ok: true, sharp: true, w: rot ? m.height : m.width, h: rot ? m.width : m.height, format: m.format, alpha: !!m.hasAlpha, icc: !!m.icc, depth: m.depth, space: m.space, pages: m.pages || 1 };
    } catch (e) { return { ok: false, sharp: true, error: String(e && e.message || e) }; }
  }
  ipcMain.handle('hqresize:probe', (e, o) => probe(o || {}));
  ipcMain.handle('hqresize:pickDir', async () => { const r = await dialog.showOpenDialog(getWin(), { title: '选择缩小后图片的保存位置', properties: ['openDirectory', 'createDirectory'] }); return r.canceled ? null : r.filePaths[0]; });
  ipcMain.handle('hqresize:run', async (e, o) => {
    const t0 = Date.now();
    try {
      o = o || {};
      const sharp = sharpOf(); if (!sharp) return { ok: false, message: '缺少图像组件(sharp),无法高质量缩小。' };
      if (!o.src || !path.isAbsolute(o.src)) return { ok: false, message: '只有磁盘上的图片才能缩小。' };
      const pr = await probe(o); if (!pr.ok) return { ok: false, message: '无法读取这张图片:' + (pr.error || '') };
      let tw, th;
      if (o.mode === 'edge') { const k = Math.min(1, (+o.value || 0) / Math.max(pr.w, pr.h)); tw = Math.round(pr.w * k); th = Math.round(pr.h * k); }
      else { const k = Math.min(1, (+o.value || 0) / 100); tw = Math.round(pr.w * k); th = Math.round(pr.h * k); }
      tw = Math.max(1, tw); th = Math.max(1, th);
      if (tw >= pr.w && th >= pr.h) return { ok: false, message: '目标尺寸不小于原图(' + pr.w + '×' + pr.h + '),不需要缩小。' };
      // 保存位置:默认原图旁边;素材库内部 / 无写权限 → 让界面请用户选文件夹
      let dir = o.dir || path.dirname(o.src);
      if (!o.dir && INNER.test(o.src)) return { ok: false, needDir: true, message: '原图在素材库内部文件夹里,请选择保存位置。' };
      try { fs.accessSync(dir, fs.constants.W_OK); } catch (e2) { return { ok: false, needDir: true, message: '没有写入权限:' + dir + '\n请选择其他保存位置。' }; }
      const srcExt = path.extname(o.src).slice(1).toLowerCase();
      let fmt = o.fmt && o.fmt !== 'same' ? o.fmt : (SAME[srcExt] || 'png');
      if (fmt === 'jpg' && pr.alpha && o.fmt === 'same') fmt = 'png';
      const base = path.basename(o.src, path.extname(o.src)).replace(/[\\/:*?"<>|]/g, '_');
      let n = 0, out;
      do { out = path.join(dir, base + '_' + tw + 'x' + th + (n ? '_' + (n + 1) : '') + '.' + fmt); n++; } while (fs.existsSync(out) && n < 999);
      if (path.resolve(out).toLowerCase() === path.resolve(o.src).toLowerCase()) return { ok: false, message: '输出文件名与原图相同,已停止(不会覆盖原图)。' };
      let p = sharp(input(o), { limitInputPixels: false, failOn: 'none' }).rotate()
        .resize(tw, th, { kernel: o.kernel === 'area' ? 'linear' : 'lanczos3', fit: 'fill', fastShrinkOnLoad: false });
      if (o.sharpen) p = p.sharpen({ sigma: 0.5, m1: 0.5, m2: 1.2 });
      try { p = p.keepIccProfile(); } catch (e3) { try { p = p.withMetadata(); } catch (e4) { /* */ } }
      try { p = p.keepExif(); } catch (e3) { /* */ }
      if (fmt === 'jpg') p = p.jpeg({ quality: +o.quality || 95, chromaSubsampling: '4:4:4', optimiseCoding: true });
      else if (fmt === 'webp') p = p.webp({ quality: +o.quality || 95, alphaQuality: 100, smartSubsample: true, effort: 4 });
      else if (fmt === 'tif') p = p.tiff({ compression: 'lzw' });
      else if (fmt === 'avif') p = p.avif({ quality: 80 });
      else p = p.png({ compressionLevel: 6, adaptiveFiltering: true });
      const tmp = path.join(dir, '.' + path.basename(out) + '.pepotmp');
      try { await p.toFile(tmp); fs.renameSync(tmp, out); } catch (e5) { try { fs.unlinkSync(tmp); } catch (x) { /* */ } throw e5; }
      const entry = fileEntry ? fileEntry(out) : { path: out, name: path.basename(out), size: fs.statSync(out).size };
      L('done', o.src, '->', out, tw + 'x' + th, o.kernel || 'lanczos3', o.sharpen ? 'sharpen' : '', (Date.now() - t0) + 'ms');
      return { ok: true, entry, w: tw, h: th, srcW: pr.w, srcH: pr.h, icc: pr.icc, alpha: pr.alpha, fmt, ms: Date.now() - t0 };
    } catch (err) { L('error', err && err.stack || err); return { ok: false, message: '缩小失败:' + (err && err.message || err) }; }
  });
}
module.exports = { setup, INNER };
