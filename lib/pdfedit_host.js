'use strict';
/* K.78 PDF 编辑:另存为(永远不覆盖原 PDF)、可用中文字体列表。
   测试:环境变量 PEPO_PDFEDIT_OUT=<目录> 时不弹保存对话框,直接以不重名方式写到该目录。 */
const fs = require('fs');
const path = require('path');

const FONT_DIRS = () => [path.join(process.env.WINDIR || 'C:\\Windows', 'Fonts'), path.join(process.env.LOCALAPPDATA || '', 'Microsoft', 'Windows', 'Fonts')];
const FONTS = [
  { key: 'hei', name: '黑体', css: "SimHei,'黑体',sans-serif", files: ['simhei.ttf'] },
  { key: 'deng', name: '等线', css: "DengXian,'等线',sans-serif", files: ['Deng.ttf', 'deng.ttf'] },
  { key: 'kai', name: '楷体', css: "KaiTi,'楷体',serif", files: ['simkai.ttf'] },
  { key: 'fang', name: '仿宋', css: "FangSong,'仿宋',serif", files: ['simfang.ttf'] }
];

function uniquePath(dir, name) {
  const ext = path.extname(name); const stem = name.slice(0, name.length - ext.length);
  let p = path.join(dir, name); let i = 2;
  while (fs.existsSync(p)) p = path.join(dir, `${stem} (${i++})${ext}`);
  return p;
}
const same = (a, b) => { try { return path.resolve(String(a)).toLowerCase() === path.resolve(String(b)).toLowerCase(); } catch (e) { return false; } };

function setup(ipcMain, ctx) {
  const { dialog, getWin, log } = ctx;
  ipcMain.handle('pdfedit:fonts', () => {
    const out = [];
    for (const f of FONTS) {
      for (const d of FONT_DIRS()) {
        let hit = null; for (const fn of f.files) { const p = path.join(d, fn); try { if (fs.statSync(p).isFile()) { hit = p; break; } } catch (e) { /* */ } }
        if (hit) { out.push({ key: f.key, name: f.name, css: f.css, path: hit }); break; }
      }
    }
    return out;
  });
  ipcMain.handle('pdfedit:saveAs', async (e, o) => {
    try {
      if (!o || !o.bytes || !o.name) return { ok: false, message: '缺少参数' };
      const kind = o.kind === 'docx' ? 'docx' : 'pdf';
      const name = String(o.name).replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_');
      const srcDir = o.src ? path.dirname(String(o.src)) : '';
      let target = '';
      const testDir = process.env.PEPO_PDFEDIT_OUT;
      if (testDir) {
        fs.mkdirSync(testDir, { recursive: true });
        target = uniquePath(testDir, name);
      } else {
        let def = srcDir ? path.join(srcDir, name) : name;
        if (srcDir && fs.existsSync(def)) def = uniquePath(srcDir, name);
        const r = await dialog.showSaveDialog(getWin() || undefined, {
          title: kind === 'docx' ? '导出 Word(另存为新文件)' : '另存为新的 PDF(不会改动原文件)',
          defaultPath: def,
          filters: kind === 'docx' ? [{ name: 'Word 文档', extensions: ['docx'] }] : [{ name: 'PDF', extensions: ['pdf'] }]
        });
        if (r.canceled || !r.filePath) return { ok: false, canceled: true };
        target = r.filePath;
        if (!new RegExp('\\.' + kind + '$', 'i').test(target)) target += '.' + kind;
      }
      if (o.src && same(target, o.src)) return { ok: false, message: '不能覆盖原文件,请换一个文件名' };
      const tmp = target + '.pepo-tmp-' + process.pid;
      fs.writeFileSync(tmp, Buffer.from(o.bytes));
      try { fs.renameSync(tmp, target); } catch (err) { try { fs.copyFileSync(tmp, target); } finally { try { fs.unlinkSync(tmp); } catch (x) { /* */ } } }
      const size = fs.statSync(target).size;
      log && log('pdfedit saved', kind, size);
      return { ok: true, path: target, name: path.basename(target), size };
    } catch (err) { log && log('pdfedit save error', err && err.message); return { ok: false, message: '保存失败:' + (err && err.message || err) }; }
  });
}
module.exports = { setup };
