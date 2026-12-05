'use strict';
/* K.66 拖放落点探测:系统拖拽结束后看鼠标下面是哪个程序、是否以管理员权限运行。
 * Windows UIPI:普通权限程序(Pepo / 资源管理器)拖到「以管理员身份运行」的窗口(例如本机的微信 Weixin.exe)会被系统直接拦截,
 * 不是 Pepo 能绕过的;这种情况自动改为复制到剪贴板(文件 + 图片),提示 Ctrl+V。 */
const path = require('path'), fs = require('fs'), os = require('os'), cp = require('child_process');
const PS = `param([int]$x,[int]$y)
$ErrorActionPreference='Stop'
Add-Type @'
using System; using System.Runtime.InteropServices;
public class PepoDropProbe {
  [StructLayout(LayoutKind.Sequential)] public struct P { public int X; public int Y; }
  [DllImport("user32")] static extern IntPtr WindowFromPoint(P p);
  [DllImport("user32")] static extern IntPtr GetAncestor(IntPtr h, uint f);
  [DllImport("user32")] static extern uint GetWindowThreadProcessId(IntPtr h, out int pid);
  [DllImport("kernel32")] static extern IntPtr OpenProcess(int a, bool b, int p);
  [DllImport("advapi32")] static extern bool OpenProcessToken(IntPtr h, int a, out IntPtr t);
  [DllImport("advapi32")] static extern bool GetTokenInformation(IntPtr t, int c, out int v, int l, out int r);
  [DllImport("kernel32")] static extern bool CloseHandle(IntPtr h);
  public static string Probe(int x, int y) {
    P p; p.X = x; p.Y = y; IntPtr w = GetAncestor(WindowFromPoint(p), 2); int pid; GetWindowThreadProcessId(w, out pid);
    int el = 0; IntPtr h = OpenProcess(0x1000, false, pid);
    if (h == IntPtr.Zero) el = 2; else { IntPtr t; if (!OpenProcessToken(h, 8, out t)) el = 2; else { int v, r; GetTokenInformation(t, 20, out v, 4, out r); el = v != 0 ? 1 : 0; CloseHandle(t); } CloseHandle(h); }
    return pid + "|" + el;
  }
}
'@
$r = [PepoDropProbe]::Probe($x,$y).Split('|'); $n = ''; try { $n = (Get-Process -Id ([int]$r[0])).ProcessName } catch {}
'{"pid":' + $r[0] + ',"elev":' + $r[1] + ',"name":"' + $n + '"}'
`;
function probe(pt) {
  return new Promise(res => {
    if (process.platform !== 'win32' || !pt) return res(null);
    try {
      const d = path.join(os.tmpdir(), 'pepo_clip'); fs.mkdirSync(d, { recursive: true });
      const f = path.join(d, 'drop_probe_v1.ps1'); if (!fs.existsSync(f)) { const t = f + '.' + process.pid + '.tmp'; fs.writeFileSync(t, '\ufeff' + PS, 'utf8'); fs.renameSync(t, f); }
      cp.execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', f, String(Math.round(pt.x)), String(Math.round(pt.y))], { windowsHide: true, timeout: 15000 }, (err, so) => { if (err) return res(null); try { res(JSON.parse(String(so).trim().split(/\r?\n/).pop())); } catch (e) { res(null); } });
    } catch (e) { res(null); }
  });
}
/** 拖拽结束后调用:pt = 结束时的物理像素坐标;elevated 目标 → 复制到剪贴板 */
async function afterDrag({ pt, paths, thumb, pngBuf, clip, ownPid, log, notify }) {
  const r = await probe(pt); if (!r) return null;
  try { log && log('drag drop target', JSON.stringify(r)); } catch (e) { /* */ }
  if (r.elev && r.pid && r.pid !== ownPid && !/^(Pepo|ImageViewer)$/i.test(r.name || '')) {
    let ok = false; try { await clip.write({ paths, thumb, pngBuf }); ok = true; } catch (e) { try { log && log('drag fallback copy failed', e && e.message); } catch (x) { /* */ } }
    try { notify && notify({ name: r.name, copied: ok, n: paths.length }); } catch (e) { /* */ }
  }
  return r;
}
module.exports = { probe, afterDrag, PS };
