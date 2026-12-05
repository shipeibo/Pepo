'use strict';
/**
 * 1.5.2t 默认看图程序（Windows，HKCU，无需管理员）
 * - 注册：ProgID Pepo.Image / Pepo.PSD（DefaultIcon + shell\open\command "Pepo.exe" "%1"）、
 *   Applications\Pepo.exe（FriendlyAppName / SupportedTypes）、各扩展名 OpenWithProgids（出现在「打开方式」里）、
 *   Software\Pepo\Capabilities（ApplicationName=Pepo + FileAssociations，按用户选的类型：图片 / PSD）
 *   + RegisteredApplications「Pepo」，然后 SHChangeNotify(SHCNE_ASSOCCHANGED)。
 * - Windows 10/11 的 UserChoice 有哈希保护，程序不能（也不应）静默改默认程序：
 *   「设为默认看图程序」= 重新写注册 → 打开 ms-settings:defaultapps?registeredAppUser=Pepo
 *   （Win11 2023-04 累积更新起直达 Pepo 页面，列出 Capabilities 里的类型；非浏览器应用通常要逐个类型点 → Pepo → 设为默认值，
 *    微软目前只给浏览器显示顶部一键「设为默认值」；Win10 / 旧系统退回 ms-settings:defaultapps）。
 * - 兼容旧安装包的 ImageViewer.Image（用户 UserChoice 可能指向它）：只更新路径，不删除；
 *   在本模块覆盖的扩展名上把 OpenWithProgids 里的 ImageViewer.Image 换成 Pepo.*（避免「打开方式」出现两个 Pepo），
 *   删除旧的 RegisteredApplications「ImageViewer」（避免「默认应用」里出现两个 Pepo，且旧条目含 pdf/obj 等不该抢的类型）。
 * - 写注册表：生成 UTF-16 .reg → reg.exe import（一次进程，~100 ms，异步不阻塞主线程）。
 * - 设置：%APPDATA%\ImageViewer\file_assoc.json { types:{images,psd}, auto, exe, schema }。
 * - 启动时（安装版）后台核对一次，缺失 / 路径变了才重写（PEPO_ASSOC=0 关闭）；用户 --pepo-assoc=unregister 后不再自动加回。
 * - K59 资源管理器 PSD/PSB 缩略图：bin\pepothumb.dll（IThumbnailProvider + IInitializeWithStream，在系统缩略图隔离进程里只读解码）。
 *   复制成 %LOCALAPPDATA%\Pepo\thumb\pepothumb-<md5>.dll 再注册（被 dllhost 占用时不妨碍升级 / 卸载 resources\app），
 *   只写 HKCU：CLSID + .psd/.psb\ShellEx\{e357fccd-…}（HKCU 在合并视图里优先于 HKLM，不动 HKLM 里 WPS 等的注册）。
 *   不设 DisableProcessIsolation（始终在系统缩略图隔离进程里运行）；file_assoc.json.thumbs=false 时注销（只删指向我们的值）。
 */
const path = require('path');
const fs = require('fs');
const os = require('os');
const { execFile, spawn } = require('child_process');

const SCHEMA = 3;   // K54: 加视频类型; K59: 加 PSD 缩略图,启动核对时补写一次
const THUMB_CLSID = '{E99E6D4D-F1BB-4862-877D-0B8484B84907}';
const THUMB_IF = '{e357fccd-a995-4576-b01f-234630154e96}';   // IThumbnailProvider 处理程序键
const THUMB_EXTS = ['psd', 'psb'];
const REG_APP = 'Pepo';                         // RegisteredApplications 值名（= registeredAppUser 参数）
const CAP_KEY = 'Software\\Pepo\\Capabilities';
const LEGACY_PROGID = 'ImageViewer.Image';      // 1.4–1.5.2 安装包用的 ProgID
const LEGACY_REGAPP = 'ImageViewer';            // 新版 inst152 草稿里的 RegisteredApplications 名（Software\ImageViewer\Capabilities）
const GROUPS = {
  images: {
    progId: 'Pepo.Image', label: '图片', desc: 'Pepo 图片',
    exts: ['jpg', 'jpeg', 'jpe', 'jfif', 'png', 'apng', 'webp', 'gif', 'bmp', 'tif', 'tiff', 'avif', 'heic', 'heif', 'hif', 'jxl', 'svg', 'ico', 'tga', 'dds', 'exr', 'hdr'],
  },
  psd: { progId: 'Pepo.PSD', label: '设计文件（PSD / PSB）', desc: 'Photoshop 文档', exts: ['psd', 'psb'] },
  video: { progId: 'Pepo.Video', label: '视频', desc: 'Pepo 视频', exts: ['mp4', 'mov', 'webm', 'mkv', 'avi', 'm4v', 'wmv', 'asf', 'flv', 'f4v', 'mpg', 'mpeg', 'm2v', 'vob', '3gp', '3g2', 'ts', 'mts', 'm2ts', 'divx'] },   // K71   // K54
};
const PEPO_IDS = new Set(['pepo.image', 'pepo.psd', 'pepo.video', LEGACY_PROGID.toLowerCase(), 'applications\\pepo.exe']);
const DEFAULT_TYPES = { images: true, psd: true, video: true };

function create(ctx) {
  const { app, shell, log } = ctx;
  const L = (...a) => { try { log && log('defapp', ...a); } catch (e) { /* */ } };
  const supported = () => process.platform === 'win32';
  const sysDir = () => path.join(process.env.SystemRoot || process.env.windir || 'C:\\Windows', 'System32');
  const REG = () => path.join(sysDir(), 'reg.exe');
  const cfgFile = () => path.join(app.getPath('userData'), 'file_assoc.json');
  const readCfg = () => { try { return JSON.parse(fs.readFileSync(cfgFile(), 'utf8')) || {}; } catch (e) { return {}; } };
  const writeCfg = c => { try { fs.mkdirSync(path.dirname(cfgFile()), { recursive: true }); fs.writeFileSync(cfgFile(), JSON.stringify(c, null, 2), 'utf8'); } catch (e) { L('cfg', e && e.message); } };
  const normTypes = t => { const o = Object.assign({}, DEFAULT_TYPES, readCfg().types || {}, t || {}); return { images: !!o.images, psd: !!o.psd, video: !!o.video }; };
  const exe = () => process.execPath;
  const icon = () => { const p = path.join(path.dirname(exe()), 'pepo_logo.ico'); return fs.existsSync(p) ? p : exe() + ',0'; };
  const winBuild = () => { try { return +String(os.release()).split('.')[2] || 0; } catch (e) { return 0; } };
  const settingsUrl = () => (winBuild() >= 22000 ? 'ms-settings:defaultapps?registeredAppUser=' + REG_APP : 'ms-settings:defaultapps');
  // ---- K59 PSD/PSB 缩略图 ----
  const thumbSrc = () => path.join(__dirname, '..', 'bin', 'pepothumb.dll');
  const thumbDir = () => path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'Pepo', 'thumb');
  const thumbsOn = () => readCfg().thumbs !== false;
  function thumbDll() {
    const src = thumbSrc(); if (!fs.existsSync(src)) return null;
    const buf = fs.readFileSync(src); const h = require('crypto').createHash('md5').update(buf).digest('hex').slice(0, 10);
    const dir = thumbDir(); const dst = path.join(dir, 'pepothumb-' + h + '.dll');
    fs.mkdirSync(dir, { recursive: true });
    if (!fs.existsSync(dst) || fs.statSync(dst).size !== buf.length) { const tmp = dst + '.tmp-' + process.pid; fs.writeFileSync(tmp, buf); fs.renameSync(tmp, dst); }
    return dst;
  }
  function cleanThumbDlls(keep) {   // 旧版本 DLL:没被占用就删,被 dllhost 占用就下次再删
    try { for (const n of fs.readdirSync(thumbDir())) { const f = path.join(thumbDir(), n); if (/^pepothumb-.*\.dll(\.tmp-\d+)?$/i.test(n) && (!keep || f.toLowerCase() !== keep.toLowerCase())) { try { fs.unlinkSync(f); } catch (e) { /* busy */ } } } } catch (e) { /* */ }
  }
  function buildThumbReg(dll) {
    const HC = 'HKEY_CURRENT_USER\\Software\\Classes\\';
    const out = ['Windows Registry Editor Version 5.00', '', '[' + HC + 'CLSID\\' + THUMB_CLSID + ']', '@=' + q('Pepo PSD Thumbnail Provider'),
      '', '[' + HC + 'CLSID\\' + THUMB_CLSID + '\\InprocServer32]', '@=' + q(dll), q('ThreadingModel') + '=' + q('Apartment')];
    for (const e of THUMB_EXTS) out.push('', '[' + HC + '.' + e + '\\ShellEx\\' + THUMB_IF + ']', '@=' + q(THUMB_CLSID));
    return out.join('\r\n') + '\r\n';
  }
  const regDefault = async key => { const r = await run(['query', key, '/ve']); const m = r.code === 0 && r.out.match(/REG_(?:EXPAND_)?SZ\s+(.*)$/m); return m ? m[1].trim() : null; };
  async function thumbState() {
    const st = { on: thumbsOn(), available: fs.existsSync(thumbSrc()), clsid: THUMB_CLSID, exts: {} };
    if (!supported()) return st;
    st.dll = await regDefault('HKCU\\Software\\Classes\\CLSID\\' + THUMB_CLSID + '\\InprocServer32');
    for (const e of THUMB_EXTS) {
      const cu = await regDefault('HKCU\\Software\\Classes\\.' + e + '\\ShellEx\\' + THUMB_IF), lm = await regDefault('HKLM\\SOFTWARE\\Classes\\.' + e + '\\ShellEx\\' + THUMB_IF);
      st.exts[e] = { hkcu: cu, hklm: lm, mine: !!cu && cu.toUpperCase() === THUMB_CLSID };
    }
    st.registered = !!st.dll && fs.existsSync(st.dll) && THUMB_EXTS.every(e => st.exts[e].mine);
    return st;
  }
  async function registerThumbs(why) {
    const dll = thumbDll(); if (!dll) throw new Error('缺少 pepothumb.dll');
    await importReg(buildThumbReg(dll), 'thumb');
    cleanThumbDlls(dll); L('thumbs registered', why || '', dll); return dll;
  }
  async function unregisterThumbs(why) {
    for (const e of THUMB_EXTS) {   // 只删指向我们的值;别人(WPS 等)的不动
      const k = 'HKCU\\Software\\Classes\\.' + e + '\\ShellEx\\' + THUMB_IF; const v = await regDefault(k);
      if (v && v.toUpperCase() === THUMB_CLSID) await run(['delete', k, '/f']);
    }
    await run(['delete', 'HKCU\\Software\\Classes\\CLSID\\' + THUMB_CLSID, '/f']);
    cleanThumbDlls(null); L('thumbs unregistered', why || ''); return true;
  }
  async function syncThumbs(why) {   // 按设置注册 / 注销;返回是否改动
    if (!supported()) return false;
    const st = await thumbState(); const want = st.on && st.available;
    if (want) { const dll = thumbDll(); if (st.registered && st.dll && st.dll.toLowerCase() === String(dll).toLowerCase()) return false; await registerThumbs(why); return true; }
    if (st.dll || THUMB_EXTS.some(e => st.exts[e].mine)) { await unregisterThumbs(why); return true; }
    return false;
  }
  async function setThumbs(on) {
    const c = readCfg(); c.thumbs = !!on; writeCfg(c);
    const changed = await syncThumbs(on ? 'toggle-on' : 'toggle-off');
    if (changed) await Promise.race([notifyShell(), new Promise(res => setTimeout(res, 3000))]);
    return thumbState();
  }

  function run(args, timeout) {
    return new Promise(resolve => {
      execFile(REG(), args, { windowsHide: true, timeout: timeout || 15000, encoding: 'latin1', maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
        resolve({ code: err ? (typeof err.code === 'number' ? err.code : -1) : 0, out: String(stdout || ''), err: String(stderr || (err && err.message) || '') });
      });
    });
  }
  // ---- .reg 生成 ----
  const q = s => '"' + String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"';
  function buildReg(types, opts) {
    const o = opts || {};
    const X = o.exe || exe(), I = o.icon || icon();
    const cmd = '"' + X + '" "%1"';
    const out = ['Windows Registry Editor Version 5.00'];
    const K = k => out.push('', '[' + k + ']');
    const V = (n, v) => out.push((n === '@' ? '@' : q(n)) + '=' + q(v));
    const D = n => out.push(q(n) + '=-');
    const HC = 'HKEY_CURRENT_USER\\Software\\Classes\\';
    const progId = (id, desc) => {
      K(HC + id); if (desc) V('@', desc);
      K(HC + id + '\\DefaultIcon'); V('@', I);
      K(HC + id + '\\shell'); V('@', 'open');
      K(HC + id + '\\shell\\open'); V('FriendlyAppName', 'Pepo');
      K(HC + id + '\\shell\\open\\command'); V('@', cmd);
    };
    const all = [];
    for (const g of Object.values(GROUPS)) { progId(g.progId, g.desc); all.push(...g.exts.map(e => [e, g])); }
    // 旧 ProgID：只更新路径（.psd 等的 UserChoice 可能指向它）
    K(HC + LEGACY_PROGID + '\\DefaultIcon'); V('@', I);
    K(HC + LEGACY_PROGID + '\\shell\\open\\command'); V('@', cmd);
    // Applications\Pepo.exe（「打开方式 → 选择其他应用」）
    K(HC + 'Applications\\Pepo.exe'); V('FriendlyAppName', 'Pepo');
    K(HC + 'Applications\\Pepo.exe\\DefaultIcon'); V('@', I);
    K(HC + 'Applications\\Pepo.exe\\shell\\open\\command'); V('@', cmd);
    K(HC + 'Applications\\Pepo.exe\\SupportedTypes'); for (const [e] of all) V('.' + e, '');
    // OpenWithProgids：两类都写（「打开方式」里一直有 Pepo）；类型勾选只影响「默认应用」页面列出的类型
    for (const [e, g] of all) { K(HC + '.' + e + '\\OpenWithProgids'); V(g.progId, ''); D(LEGACY_PROGID); }
    // Capabilities + RegisteredApplications
    const C = 'HKEY_CURRENT_USER\\' + CAP_KEY;
    K(C); V('ApplicationName', 'Pepo'); V('ApplicationDescription', 'Pepo 看图：图片 / PSD / 视频快速查看'); V('ApplicationIcon', /,\d+$/.test(I) ? I : I + ',0');
    K(C + '\\FileAssociations');
    for (const [id, g] of Object.entries(GROUPS)) for (const e of g.exts) { if (types[id]) V('.' + e, g.progId); else D('.' + e); }
    K('HKEY_CURRENT_USER\\Software\\RegisteredApplications'); V(REG_APP, CAP_KEY); D(LEGACY_REGAPP);
    out.push('', '[-HKEY_CURRENT_USER\\Software\\' + LEGACY_REGAPP + '\\Capabilities]');
    return out.join('\r\n') + '\r\n';
  }
  function buildUnreg() {
    const out = ['Windows Registry Editor Version 5.00'];
    const HC = 'HKEY_CURRENT_USER\\Software\\Classes\\';
    for (const g of Object.values(GROUPS)) {
      out.push('', '[-' + HC + g.progId + ']');
      for (const e of g.exts) out.push('', '[' + HC + '.' + e + '\\OpenWithProgids]', q(g.progId) + '=-');
    }
    out.push('', '[-HKEY_CURRENT_USER\\' + CAP_KEY + ']', '', '[HKEY_CURRENT_USER\\Software\\RegisteredApplications]', q(REG_APP) + '=-');
    return out.join('\r\n') + '\r\n';
  }
  async function importReg(text, tag) {
    const f = path.join(os.tmpdir(), 'pepo_assoc_' + process.pid + '_' + Date.now() + '_' + tag + '.reg');
    fs.writeFileSync(f, Buffer.concat([Buffer.from([0xFF, 0xFE]), Buffer.from(text, 'utf16le')]));
    try {
      const r = await run(['import', f]);
      if (r.code !== 0) throw new Error('写入注册表失败（reg import ' + r.code + '）');
      return true;
    } finally { try { fs.unlinkSync(f); } catch (e) { /* */ } }
  }
  // SHChangeNotify(SHCNE_ASSOCCHANGED)：让资源管理器 / 打开方式立即刷新（异步，失败无妨）
  function notifyShell() {
    return new Promise(resolve => {
      try {
        const ps = path.join(sysDir(), 'WindowsPowerShell', 'v1.0', 'powershell.exe');
        const script = "Add-Type -Namespace PepoAssoc -Name N -MemberDefinition '[DllImport(\"shell32.dll\")] public static extern void SHChangeNotify(int e, uint f, System.IntPtr a, System.IntPtr b);'; [PepoAssoc.N]::SHChangeNotify(0x08000000, 0x1000, [System.IntPtr]::Zero, [System.IntPtr]::Zero)";
        const ch = spawn(ps, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], { windowsHide: true, stdio: 'ignore' });
        const t = setTimeout(() => { try { ch.kill(); } catch (e) { /* */ } resolve(false); }, 20000);
        ch.on('error', () => { clearTimeout(t); resolve(false); });
        ch.on('exit', c => { clearTimeout(t); resolve(c === 0); });
      } catch (e) { resolve(false); }
    });
  }
  async function register(types, why) {
    if (!supported()) throw new Error('仅 Windows 支持');
    types = normTypes(types);
    if (!types.images && !types.psd && !types.video) throw new Error('请至少选择一类文件');
    const t0 = Date.now();
    await importReg(buildReg(types), 'reg');
    try { await syncThumbs(why); } catch (e) { L('thumbs', e && e.message); }   // K59
    const c = readCfg(); c.types = types; c.auto = true; c.exe = exe(); c.schema = SCHEMA; c.at = new Date().toISOString(); writeCfg(c);
    L('registered', why || '', JSON.stringify(types), (Date.now() - t0) + 'ms');
    const n = notifyShell().then(ok => { L('SHChangeNotify', ok); return ok; });
    return { types, notify: n };
  }
  async function unregister() {
    if (!supported()) throw new Error('仅 Windows 支持');
    await importReg(buildUnreg(), 'unreg');
    try { await unregisterThumbs('unregister'); } catch (e) { L('thumbs', e && e.message); }   // K59
    const c = readCfg(); c.auto = false; c.at = new Date().toISOString(); writeCfg(c);
    L('unregistered');
    await notifyShell();
    return true;
  }
  async function openSettings() {
    const url = settingsUrl();
    try { await shell.openExternal(url); L('open', url); return url; }
    catch (e) { L('open failed', url, e && e.message); await shell.openExternal('ms-settings:defaultapps'); return 'ms-settings:defaultapps'; }
  }
  // 「设为默认看图程序」：重写注册 → 打开系统「默认应用」页面
  async function apply(types, o) {
    const r = await register(types, 'apply');
    await Promise.race([r.notify, new Promise(res => setTimeout(res, 1500))]);
    const url = (o && o.open === false) ? null : await openSettings();
    return { ok: true, types: r.types, url, win11: winBuild() >= 22000 };
  }
  // 当前各扩展名的默认程序（UserChoice / UserChoiceLatest 的 ProgId）
  async function defaults() {
    const r = await run(['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\FileExts', '/s', '/v', 'ProgId']);
    const map = {}, latest = {};
    let cur = null, isLatest = false;
    for (const line of r.out.split(/\r?\n/)) {
      if (/^HKEY_/i.test(line)) {
        const m = line.match(/\\FileExts\\(\.[^\\]+)\\(UserChoice|UserChoiceLatest)(\\ProgId)?\s*$/i);
        cur = m ? m[1].toLowerCase() : null; isLatest = !!(m && /latest/i.test(m[2]));
        continue;
      }
      const v = cur && line.match(/^\s+ProgId\s+REG_SZ\s+(.*)$/i);
      if (v) { if (isLatest) latest[cur] = v[1].trim(); else map[cur] = v[1].trim(); }
    }
    return Object.assign(map, latest);
  }
  async function state() {
    const types = normTypes();
    const st = { supported: supported(), types, win11: winBuild() >= 22000, build: winBuild(), url: settingsUrl(), groups: [] };
    if (!supported()) return st;
    let d = {};
    try { d = await defaults(); } catch (e) { /* */ }
    const reg = await run(['query', 'HKCU\\Software\\RegisteredApplications', '/v', REG_APP]);
    st.registered = reg.code === 0;
    try { st.thumbs = await thumbState(); } catch (e) { /* */ }
    for (const [id, g] of Object.entries(GROUPS)) {
      const mine = g.exts.filter(e => PEPO_IDS.has(String(d['.' + e] || '').toLowerCase()));
      st.groups.push({ id, label: g.label, exts: g.exts.slice(), total: g.exts.length, pepo: mine.length, on: !!types[id], sample: Object.fromEntries(g.exts.slice(0, 4).map(e => [e, d['.' + e] || ''])) });
    }
    return st;
  }
  // 启动时核对（安装版）：缺 Pepo.Image / RegisteredApplications，或程序路径 / 版本变了 → 重写
  async function startupSync() {
    if (!supported()) return null;
    const c = readCfg();
    if (c.auto === false) return { skipped: 'user-off' };
    const a = await run(['query', 'HKCU\\Software\\Classes\\Pepo.Image\\shell\\open\\command', '/ve']);
    const b = await run(['query', 'HKCU\\Software\\RegisteredApplications']);
    const names = new Set(b.out.split(/\r?\n/).map(l => (l.match(/^\s{4}(\S+)\s+REG_/) || [])[1]).filter(Boolean).map(s => s.toLowerCase()));
    const need = a.code !== 0 || !names.has(REG_APP.toLowerCase()) || names.has(LEGACY_REGAPP.toLowerCase()) || String(c.exe || '').toLowerCase() !== exe().toLowerCase() || c.schema !== SCHEMA;
    if (!need) { let t = false; try { t = await syncThumbs('startup'); if (t) await notifyShell(); } catch (e) { L('thumbs startup', e && e.message); } return { ok: true, changed: false, thumbs: t }; }
    try { await register(null, 'startup'); return { ok: true, changed: true }; } catch (e) { L('startup sync failed', e && e.message); return { ok: false, error: e && e.message }; }
  }
  function setupIpc(ipcMain) {
    const ok = fn => async (_e, ...a) => { try { return { ok: true, data: await fn(...a) }; } catch (e) { return { ok: false, error: e && e.message || String(e) }; } };
    ipcMain.handle('defapp:get', ok(() => state()));
    ipcMain.handle('defapp:setTypes', ok(async t => { const types = normTypes(t); if (!types.images && !types.psd && !types.video) throw new Error('请至少选择一类文件'); const c = readCfg(); c.types = types; writeCfg(c); if (c.auto !== false) await register(types, 'types'); return state(); }));
    ipcMain.handle('defapp:apply', ok(async t => { const r = await apply(t); return Object.assign(await state(), { applied: r }); }));
    ipcMain.handle('defapp:setThumbs', ok(async on => { await setThumbs(!!on); return state(); }));   // K59
  }
  return { GROUPS, SCHEMA, buildReg, buildUnreg, register, unregister, apply, openSettings, state, defaults, startupSync, setupIpc, settingsUrl, normTypes, readCfg, thumbState, setThumbs, syncThumbs, buildThumbReg, registerThumbs, unregisterThumbs };
}

// CLI：Pepo.exe --pepo-assoc=register|unregister|query|apply [--pepo-assoc-types=images,psd]（部署 / 安装包用；不抢单实例锁、不建窗口）
async function cli(ctx, mode, argv) {
  const m = create(ctx);
  const ta = (argv.find(a => /^--pepo-assoc-types=/.test(a)) || '').split('=')[1];
  const types = ta != null ? { images: /images/.test(ta), psd: /psd/.test(ta), video: /video/.test(ta) } : null;
  const out = { mode };
  const th = (argv.find(a => /^--pepo-thumbs=(on|off|1|0)$/.test(a)) || '').split('=')[1];   // K59: 可选,改「资源管理器 PSD 缩略图」设置
  if (th) { const c = m.readCfg(); c.thumbs = th === 'on' || th === '1'; try { fs.mkdirSync(path.dirname(path.join(ctx.app.getPath('userData'), 'file_assoc.json')), { recursive: true }); fs.writeFileSync(path.join(ctx.app.getPath('userData'), 'file_assoc.json'), JSON.stringify(c, null, 2), 'utf8'); } catch (e) { /* */ } }
  if (mode === 'register') { const r = await m.register(types, 'cli'); out.types = r.types; out.notified = await r.notify; }
  else if (mode === 'unregister') out.done = await m.unregister();
  else if (mode === 'apply') out.result = await m.apply(types);
  out.state = await m.state();
  out.reg = mode === 'query' ? m.buildReg(m.normTypes(types)) : undefined;
  return out;
}

module.exports = { create, cli, GROUPS, LEGACY_PROGID };
