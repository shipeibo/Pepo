'use strict';
/**
 * Electron 44 剪贴板兼容层（1.5.2s）
 * Electron 44 删除了 clipboard.readImage / writeImage / readBuffer / writeBuffer，readText / writeText 改为返回 Promise
 * （见 electron breaking-changes「clipboard module aligned with the W3C Clipboard API」）。
 * 旧代码直接调 clipboard.readImage() → "clipboard.readImage is not a function"（F3 贴图、截图「复制」都失效）。
 * 这里统一成 async 接口：老 Electron 走旧 API，新 Electron 走 clipboard.read()/write() + ClipboardItem。
 */
function create(electron) {
  electron = electron || require('electron');
  const { clipboard, nativeImage } = electron;
  const CI = electron.ClipboardItem;
  const legacyImg = typeof clipboard.readImage === 'function';

  async function readImage() {
    if (legacyImg) return clipboard.readImage();
    let items = [];
    try { items = await clipboard.read(); } catch (e) { items = []; }
    for (const it of items || []) {
      const types = (it && it.types) || [];
      const order = types.filter(t => /^image\/png$/i.test(t)).concat(types.filter(t => /^image\//i.test(t) && !/^image\/png$/i.test(t)));
      for (const t of order) {
        try {
          const b = await it.getType(t);
          const buf = Buffer.isBuffer(b) ? b : Buffer.from(await b.arrayBuffer());
          const img = nativeImage.createFromBuffer(buf);
          if (img && !img.isEmpty()) return img;
        } catch (e) { /* 下一个 */ }
      }
    }
    return nativeImage.createEmpty();
  }
  async function readText() {
    try { const r = await clipboard.readText(); return typeof r === 'string' ? r : ''; } catch (e) { return ''; }
  }
  async function writeText(t) {
    await clipboard.writeText(String(t == null ? '' : t));
    return true;
  }
  async function writeImage(img) {
    if (!img || (img.isEmpty && img.isEmpty())) throw Object.assign(new Error('图片无效'), { code: 'EARG' });
    if (legacyImg) { clipboard.writeImage(img); return true; }
    const png = img.toPNG();
    await clipboard.write([new CI({ 'image/png': new Blob([new Uint8Array(png)], { type: 'image/png' }) })]);
    return true;
  }
  /** Windows：把文件放进剪贴板（资源管理器可粘贴）。旧 API writeBuffer('FileNameW') */
  async function writeFileName(p) {
    const data = Buffer.from(String(p) + '\0', 'ucs2');
    if (typeof clipboard.writeBuffer === 'function') { clipboard.writeBuffer('FileNameW', data); return true; }
    await clipboard.write([new CI({ 'electron application/osclipboard;format="FileNameW"': new Blob([new Uint8Array(data)]) })]);
    return true;
  }
  return { readImage, readText, writeText, writeImage, writeFileName, legacy: legacyImg };
}
module.exports = { create };
