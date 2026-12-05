'use strict';
/* K.65 复制为文件:Windows 上同时写 CF_HDROP(文件列表)+ Preferred DropEffect=复制 + PNG + 位图。
 * Electron 44 已删除 clipboard.writeBuffer,旧的 'FileNameW' 自定义格式微信/飞书/PS/资源管理器都不认,所以改由隐藏的 PowerShell(STA)写 .NET DataObject。 */
const path = require('path'), fs = require('fs'), os = require('os'), cp = require('child_process');
const PS = `param([string]$j)
$ErrorActionPreference='Stop'
Add-Type -AssemblyName System.Windows.Forms,System.Drawing
$o = Get-Content -LiteralPath $j -Raw -Encoding UTF8 | ConvertFrom-Json
$d = New-Object System.Windows.Forms.DataObject
$sc = New-Object System.Collections.Specialized.StringCollection
foreach($p in @($o.paths)){ if($p -and (Test-Path -LiteralPath $p -PathType Leaf)){ [void]$sc.Add([string]$p) } }
if($sc.Count -gt 0){ $d.SetFileDropList($sc); $d.SetData('Preferred DropEffect', (New-Object IO.MemoryStream(,[byte[]](1,0,0,0)))) }
if($o.png -and (Test-Path -LiteralPath $o.png)){
  $b=[IO.File]::ReadAllBytes($o.png); $d.SetData('PNG',(New-Object IO.MemoryStream(,$b)))
  $im=[System.Drawing.Image]::FromStream((New-Object IO.MemoryStream(,$b))); $d.SetImage((New-Object System.Drawing.Bitmap($im)))
}
if($sc.Count -eq 0 -and -not $o.png){ throw 'nothing' }
[System.Windows.Forms.Clipboard]::SetDataObject($d,$true,10,100)
'OK ' + $sc.Count
`;
function create({ clipboard, nativeImage, log }) {
  const dir = path.join(os.tmpdir(), 'pepo_clip');
  const L = (...a) => { try { log && log(...a); } catch (e) { /* */ } };
  function prep() { fs.mkdirSync(dir, { recursive: true }); try { for (const f of fs.readdirSync(dir)) { const q = path.join(dir, f); try { if (Date.now() - fs.statSync(q).mtimeMs > 600e3) fs.unlinkSync(q); } catch (x) { /* */ } } } catch (x) { /* */ } }
  /** 位图来源:pngBuf(界面画好的)> 文件本身(png/jpg/bmp/gif)> 缩略图 */
  function pngFor(o) {
    if (o.pngBuf && o.pngBuf.length) return o.pngBuf;
    for (const p of [o.paths && o.paths[0], o.thumb].filter(Boolean)) {
      try { if (!/\.(png|jpe?g|bmp|gif)$/i.test(p) || fs.statSync(p).size > 60e6) continue; let im = nativeImage.createFromPath(p); if (im.isEmpty()) continue; const z = im.getSize(); if (z.width * z.height > 40e6) im = im.resize({ width: Math.round(z.width * Math.sqrt(40e6 / (z.width * z.height))) }); return im.toPNG(); } catch (x) { /* */ }
    }
    return null;
  }
  async function write(o) {
    o = o || {}; const paths = [].concat(o.paths || []).filter(p => typeof p === 'string' && path.isAbsolute(p)).filter(p => { try { return fs.statSync(p).isFile(); } catch (x) { return false; } }).slice(0, 500);
    if (!paths.length && !(o.pngBuf && o.pngBuf.length)) throw Object.assign(new Error('没有可复制的文件'), { code: 'ENOENT' });
    if (process.platform !== 'win32') { await clipboard.writeText(paths.join('\n')); return { files: paths.length, image: false }; }
    prep(); const id = Date.now() + '_' + Math.random().toString(36).slice(2, 8);
    const ps1 = path.join(dir, 'c_' + id + '.ps1'), js = path.join(dir, 'c_' + id + '.json');
    let png = null; const buf = o.image === false ? null : pngFor(Object.assign({}, o, { paths }));
    if (buf) { png = path.join(dir, 'c_' + id + '.png'); fs.writeFileSync(png, buf); }
    fs.writeFileSync(ps1, '\ufeff' + PS, 'utf8'); fs.writeFileSync(js, JSON.stringify({ paths, png }), 'utf8');
    const out = await new Promise((res, rej) => cp.execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-STA', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', ps1, js], { windowsHide: true, timeout: 20000 }, (err, so, se) => err ? rej(new Error(String(se || err.message).trim().slice(0, 300))) : res(String(so).trim())));
    for (const f of [ps1, js]) { try { fs.unlinkSync(f); } catch (x) { /* */ } }
    L('clip files', paths.length, !!png, out);
    return { files: paths.length, image: !!png };
  }
  return { write };
}
module.exports = { create };
