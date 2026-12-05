'use strict';
/* 1.5.24 从链接下载视频(参考 Downbit 的思路,引擎用开源 yt-dlp,Unlicense)
 * - 解析:yt-dlp -J;抖音 / 小红书 / yt-dlp 不认的网页 → 隐藏的离屏浏览器窗口(不显示、静音、不解码视频、不占显卡)读页面数据
 * - 下载:yt-dlp(带进度,可取消),音视频合并用自带的 bin/pepo_ffmpeg.exe(只走 CPU)
 * - 入库:复制进当前素材库(当前文件夹),写入来源网址和标题,封面图直接做缩略图
 * - 下载只写本机临时目录(%TEMP%\pepo-urldl)和素材库;素材库在共享盘(Z:/W:/X:/UNC/网络驱动器)时拒绝
 * PEPO_URLDL=0 关闭。 */
const fs = require('fs'), path = require('path'), os = require('os'), crypto = require('crypto');
const { spawn, execFile } = require('child_process');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';
const UA_MOBILE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Mobile/15E148 Safari/604.1';   // 小红书 App 分享链接要用手机 UA 打开
const PART = 'persist:pepo-urldl';
const SHARED_LETTERS = /^[ZWX]:/i;

/* ---------------- 工具 ---------------- */
const err = (code, msg) => Object.assign(new Error(msg), { code });
const rid = () => crypto.randomBytes(6).toString('hex');
const safeName = s => String(s || '').replace(/[\\/:*?"<>|\x00-\x1f]/g, ' ').replace(/[#@]\S+/g, m => m.length > 24 ? '' : m).replace(/\s+/g, ' ').trim().replace(/[. ]+$/, '').slice(0, 80) || '视频';
const fmtSize = b => !(b > 0) ? '' : b >= 1073741824 ? (b / 1073741824).toFixed(1) + ' GB' : b >= 1048576 ? (b / 1048576).toFixed(b >= 104857600 ? 0 : 1) + ' MB' : Math.max(1, Math.round(b / 1024)) + ' KB';
function extractUrl(text) {
  const s = String(text || '').trim(); if (!s) return null;
  const m = s.match(/https?:\/\/[^\s"'<>，。；！、（）【】]+/i);
  let u = m ? m[0] : (/^[\w-]+(\.[\w-]+)+\/\S*$/.test(s) ? 'https://' + s : null);
  if (!u) return null; u = u.replace(/[)\]】」>,.;!?]+$/, '');
  try { const x = new URL(u); if (!/^https?:$/.test(x.protocol)) return null; return x.href; } catch (e) { return null; }
}
function siteOf(u) {
  let h = ''; try { h = new URL(u).hostname.toLowerCase(); } catch (e) { /* */ }
  const is = d => h === d || h.endsWith('.' + d);
  if (is('douyin.com') || is('iesdouyin.com')) return 'douyin';
  if (is('xiaohongshu.com') || is('xhslink.com') || is('xhslink.cn') || is('rednote.com')) return 'xhs';
  if (is('bilibili.com') || is('b23.tv')) return 'bilibili';
  if (is('weibo.com') || is('weibo.cn')) return 'weibo';
  if (is('youtube.com') || is('youtu.be')) return 'youtube';
  if (is('x.com') || is('twitter.com')) return 'x';
  if (is('instagram.com')) return 'instagram';
  if (is('pinterest.com') || is('pin.it') || /(^|\.)pinterest\.[a-z.]+$/.test(h)) return 'pinterest';
  if (is('vimeo.com')) return 'vimeo';
  if (is('kuaishou.com')) return 'kuaishou';
  return 'web';
}
const SITE_NAME = { douyin: '抖音', xhs: '小红书', bilibili: 'B 站', weibo: '微博', youtube: 'YouTube', x: 'X(Twitter)', instagram: 'Instagram', pinterest: 'Pinterest', vimeo: 'Vimeo', kuaishou: '快手', web: '网页' };
const LOGIN_HOME = { douyin: 'https://www.douyin.com/', xhs: 'https://www.xiaohongshu.com/explore', bilibili: 'https://passport.bilibili.com/login', weibo: 'https://weibo.com/', youtube: 'https://accounts.google.com/ServiceLogin?service=youtube', x: 'https://x.com/i/flow/login', instagram: 'https://www.instagram.com/accounts/login/', pinterest: 'https://www.pinterest.com/login/', vimeo: 'https://vimeo.com/log_in', kuaishou: 'https://www.kuaishou.com/' };

/* yt-dlp / 网络报错 → 中文 */
function zhError(raw, site) {
  const s = String(raw || ''); const n = SITE_NAME[site] || '该网站';
  const R = [
    [/ffmpeg (is )?not (found|installed)|Postprocessing|\[Merger\].*(error|fail)|Conversion failed/i, '音视频合并失败'],
    [/Unsupported URL|is not a valid URL|no suitable extractor/i, '这个链接不是可识别的视频页面。请复制视频详情页的链接(或 App 里的「分享 → 复制链接」)'],
    [/Private video|This video is private|私密/i, '这是私密视频,需要有权限的账号登录后才能下载'],
    [/(Sign in|log ?in|login|cookies?).{0,60}(required|needed|confirm)|requires? (authentication|login)|for the authentication|age.?restrict|confirm your age|NSFW|need to (log|sign)|Fresh cookies|only works when logged.?in|Use --cookies|--cookies-from-browser|account is required|members.?only/i, n + '要求登录后才能获取这个视频。点「站点登录」用自己的账号登录一次再试'],
    [/HTTP Error 404|\bnot found\b|does not exist|has been removed|deleted|不存在|已删除|video unavailable|This video is unavailable|no longer available/i, '视频不存在、已删除或已设为不公开'],
    [/geo.?restrict|not available in your country|in your region|地区/i, '这个视频在当前网络所在地区不可观看'],
    [/HTTP Error 403|Forbidden/i, n + '拒绝了访问(403)。可能需要登录,或链接已过期,请重新复制链接'],
    [/HTTP Error 412|Precondition Failed|风控|risk control/i, n + '暂时拒绝了请求(风控)。过几分钟再试,或点「站点登录」登录后再试'],
    [/HTTP Error 429|Too Many Requests|rate.?limit/i, n + '访问太频繁,被暂时限制了。过几分钟再试'],
    [/HTTP Error 5\d\d/i, n + '服务器出错了,稍后再试'],
    [/timed? ?out|ETIMEDOUT|ERR_TIMED_OUT/i, '网络超时。请检查网络(海外网站需要能访问外网)后重试'],
    [/getaddrinfo|Name or service not known|Failed to resolve|ENOTFOUND|Temporary failure in name resolution|No address associated|ERR_NAME_NOT_RESOLVED/i, '连不上网站(域名解析失败)。请检查网络,海外网站需要能访问外网'],
    [/Connection refused|ECONNREFUSED|ECONNRESET|Connection reset|Remote end closed|SSL|certificate|Unable to connect|Network is unreachable|ERR_CONNECTION|ERR_PROXY|ERR_INTERNET_DISCONNECTED/i, '网络连接失败。请检查网络或代理后重试'],
    [/No video could be found|no video in this|No media found|does not contain (any )?(video|media)|There is no video/i, '这条内容里没有视频(可能是纯文字或图片)'],
    [/No video formats found|Requested format is not available|no formats/i, '没找到可下载的视频(这条内容可能是图片 / 图文,或需要登录)'],
    [/is (currently )?live\b|livestream|live event/i, '暂不支持下载直播'],
    [/\bDRM\b/i, '这个视频有版权保护(DRM),无法下载'],
    [/No space left|ENOSPC|磁盘已满/i, '本机磁盘空间不足'],
  ];
  for (const [re, m] of R) if (re.test(s)) return m;
  const line = s.split(/\r?\n/).map(x => x.trim()).filter(x => /^ERROR:/.test(x)).pop();
  return '出错了' + (line ? ':' + line.replace(/^ERROR:\s*(\[[^\]]+\]\s*)?/, '').replace(/; please report this issue.*$/i, '').slice(0, 160) : '');
}

function setup(ctx) {
  const { ipcMain, app, log, getWin, getLib, send } = ctx;
  const elec = require('electron');
  const BrowserWindow = ctx.BrowserWindow || elec.BrowserWindow, session = ctx.session || elec.session, clipboard = ctx.clipboard || elec.clipboard, shell = ctx.shell || elec.shell;
  const win32 = process.platform === 'win32';
  const binDir = path.join(app.getAppPath(), 'bin');
  const YTDLP = process.env.PEPO_YTDLP || path.join(binDir, win32 ? 'yt-dlp.exe' : 'yt-dlp');
  const FFMPEG = process.env.PEPO_FFMPEG || path.join(binDir, win32 ? 'pepo_ffmpeg.exe' : 'pepo_ffmpeg');
  const userData = app.getPath('userData');
  const stateDir = path.join(userData, 'urldl'); try { fs.mkdirSync(stateDir, { recursive: true }); } catch (e) { /* */ }
  const looksShared = p => /^\\\\|^\/\/|172\.16\.16\.9/.test(String(p || '')) || SHARED_LETTERS.test(String(p || ''));
  const envTmp = process.env.PEPO_URLDL_TMP;   // 临时目录绝不放共享盘:环境变量指过去就忽略,回到本机临时目录
  const tmpRoot = (envTmp && !looksShared(envTmp)) ? envTmp : path.join(os.tmpdir(), 'pepo-urldl');
  const L = (...a) => { try { log('[urldl]', ...a); } catch (e) { /* */ } };
  const parsed = new Map();   // token → 解析结果(含下载需要的私有字段)
  const jobs = new Map();     // jobId → { proc, cancelled, dir, sniff }
  const emit = ev => { const w = getWin && getWin(); if (w && !w.isDestroyed()) { try { w.webContents.send('urldl:event', ev); } catch (e) { /* */ } } };

  // 启动时清掉上次遗留的临时目录(超过 1 天)
  setTimeout(() => { try { for (const d of fs.readdirSync(tmpRoot)) { const p = path.join(tmpRoot, d); try { if (Date.now() - fs.statSync(p).mtimeMs > 86400000) fs.rmSync(p, { recursive: true, force: true }); } catch (e) { /* */ } } } catch (e) { /* */ } }, 15000).unref();

  /* ---------- 共享盘保护 ---------- */
  let netDrives = null;
  const loadNetDrives = () => new Promise(res => {
    if (!win32) return res(new Set());
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', '(Get-CimInstance Win32_LogicalDisk -Filter "DriveType=4").DeviceID -join ","'], { windowsHide: true, timeout: 8000 }, (e, out) => res(new Set(String(out || '').trim().split(',').filter(Boolean).map(x => x.toUpperCase()))));
  });
  async function isShared(p) {
    if (!p) return false; const s = path.resolve(String(p));
    if (/^\\\\/.test(s) || /^\/\//.test(s) || SHARED_LETTERS.test(s) || /172\.16\.16\.9/.test(s)) return true;
    if (!netDrives) netDrives = await loadNetDrives();
    return netDrives.has(s.slice(0, 2).toUpperCase());
  }
  async function checkLib(lib) {
    if (!lib) throw err('ENOLIB', '没有打开素材库');
    if (lib.readOnly) throw err('EREADONLY', '当前素材库是只读的,不能存入视频');
    if (await isShared(lib.dir)) throw err('ESHARED', '当前素材库在共享盘上。为了不写共享盘,请先切换到本机素材库再下载');
    if (lib.eagle) {
      if (await isShared(lib.eagle.dir)) throw err('ESHARED', '当前是共享盘上的 Eagle 资源库。为了不写共享盘,请先切换到本机素材库再下载');
      if (!lib.eagle.write && !lib.eagle.local) throw err('EEAGLERO', '当前是 Eagle 资源库的只读视图,不能存入新视频。请切换到 Pepo 素材库,或在库设置里打开「写回 Eagle」');
    }
    if (await isShared(tmpRoot)) throw err('ESHARED', '临时目录指向了共享盘,已停止');
  }

  /* ---------- Cookie(站点登录后才有;只在本机 userData 里) ---------- */
  const ses = () => session.fromPartition(PART);
  async function cookieFile(url, dir) {
    let host = ''; try { host = new URL(url).hostname; } catch (e) { return null; }
    const site = siteOf(url); const base = host.split('.').slice(-2).join('.');
    const doms = new Set([base]); if (site === 'youtube') doms.add('google.com').add('youtube.com'); if (site === 'x') doms.add('x.com').add('twitter.com'); if (site === 'bilibili') doms.add('bilibili.com'); if (site === 'xhs') doms.add('xiaohongshu.com');
    let list = []; try { list = (await ses().cookies.get({})).filter(c => [...doms].some(d => c.domain.replace(/^\./, '') === d || c.domain.endsWith('.' + d))); } catch (e) { return null; }
    if (!list.length) return null;
    const lines = ['# Netscape HTTP Cookie File'];
    for (const c of list) { const dom = c.hostOnly ? c.domain : (c.domain.startsWith('.') ? c.domain : '.' + c.domain); lines.push([dom, dom.startsWith('.') ? 'TRUE' : 'FALSE', c.path || '/', c.secure ? 'TRUE' : 'FALSE', Math.round(c.expirationDate || (Date.now() / 1000 + 86400 * 30)), c.name, String(c.value).replace(/[\t\r\n]/g, '')].join('\t')); }
    const f = path.join(dir, 'cookies.txt'); fs.writeFileSync(f, lines.join('\n') + '\n'); return f;
  }
  async function loggedIn(site) {
    const d = { bilibili: ['bilibili.com', 'SESSDATA'], douyin: ['douyin.com', 'sessionid'], xhs: ['xiaohongshu.com', 'web_session'], weibo: ['weibo.com', 'SUB'], youtube: ['youtube.com', 'SID'], x: ['x.com', 'auth_token'], instagram: ['instagram.com', 'sessionid'], pinterest: ['pinterest.com', '_pinterest_sess'] }[site];
    if (!d) return false; try { return (await ses().cookies.get({ name: d[1] })).some(c => c.domain.replace(/^\./, '').endsWith(d[0])); } catch (e) { return false; }
  }

  /* ---------- yt-dlp 进程 ---------- */
  const NOLOGIN = /^(ENOYTDLP|ESPAWN|ECANCEL|ELIVE|EDISK|ENOSPC|EREADONLY|EEAGLERO|EIMPORT|EURL|ENOLIB|ESHARED|EEXPIRED|ENOTFOUND)$/;   // 这些错误和登录无关,不显示「站点登录」
  const haveYt = () => { try { return fs.statSync(YTDLP).size > (process.env.PEPO_YTDLP ? 0 : 1e6); } catch (e) { return false; } };
  const ytEnv = () => Object.assign({}, process.env, { PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' });
  const baseArgs = () => ['--ignore-config', '--no-playlist', '--no-warnings', '--encoding', 'utf-8', '--socket-timeout', '20', '--cache-dir', path.join(stateDir, 'cache'), '--user-agent', UA];
  function killTree(p) {
    if (!p || p.exitCode !== null) return;
    if (win32) { try { execFile('taskkill', ['/PID', String(p.pid), '/T', '/F'], { windowsHide: true }, () => {}); } catch (e) { /* */ } }
    else { try { process.kill(-p.pid, 'SIGKILL'); } catch (e) { try { p.kill('SIGKILL'); } catch (x) { /* */ } } }
  }
  function runYt(args, o) {
    o = o || {};
    return new Promise((resolve, reject) => {
      if (!haveYt()) return reject(err('ENOYTDLP', '缺少下载组件 bin\\yt-dlp.exe,请重新安装 / 更新 Pepo'));
      const p = spawn(YTDLP, args, { windowsHide: true, detached: !win32, env: ytEnv(), cwd: o.cwd || os.tmpdir(), stdio: ['ignore', 'pipe', 'pipe'] });   // 非 Windows 单独进程组,取消时整组结束
      if (o.job) o.job.proc = p;
      let out = '', er = '', buf = '';
      const to = o.timeout ? setTimeout(() => { er += '\nERROR: timed out'; killTree(p); }, o.timeout) : null;
      p.stdout.on('data', d => { const s = d.toString('utf8'); if (o.onLine) { buf += s; let i; while ((i = buf.indexOf('\n')) >= 0) { const ln = buf.slice(0, i).replace(/\r$/, ''); buf = buf.slice(i + 1); try { o.onLine(ln); } catch (e) { /* */ } } } else out += s; });
      p.stderr.on('data', d => { er += d.toString('utf8'); if (er.length > 200000) er = er.slice(-100000); });
      p.on('error', e => { if (to) clearTimeout(to); reject(err('ESPAWN', '无法启动下载组件:' + e.message)); });
      let fin = false; const done = code => { if (fin) return; fin = true; if (to) clearTimeout(to); if (buf && o.onLine) { try { o.onLine(buf); } catch (e) { /* */ } } resolve({ code, out, err: er }); };
      p.on('exit', code => { setTimeout(() => done(code), 3000); });   // 子进程残留占着管道时也别卡在「正在取消」
      p.on('close', code => { if (fin) return; fin = true; if (to) clearTimeout(to); if (buf && o.onLine) { try { o.onLine(buf); } catch (e) { /* */ } } resolve({ code, out, err: er }); });
    });
  }

  /* ---------- 隐藏浏览器嗅探(抖音 / 小红书 / 通用网页) ---------- */
  const sniffWins = new Set();
  let hooked = false;
  function hookSession() {
    if (hooked) return; hooked = true;
    ses().webRequest.onBeforeRequest((d, cb) => {
      const w = d.webContentsId; const sw = [...sniffWins].find(x => x.id === w);
      if (!sw) return cb({});
      const u = d.url; const t = d.resourceType;
      if (/verifycenter|verify\.zijieapi\.com\/captcha|\/captcha\/(get|verify)|website-captcha|web-login\/captcha/i.test(u)) sw.verify = true;   // 站点弹了人机验证
      const media = t === 'media' || /\.(mp4|m3u8|m4s|flv|webm|mov)(\?|$)/i.test(u) || /douyinvod\.com|\/video\/tos\/|sns-video|xhscdn\.com\/(stream|video)|video\.weibocdn|v\d+\.pinimg\.com\/videos/i.test(u);
      if (media && !/uuu_\d+\.mp4|\/obj\/douyin-pc-web\//i.test(u)) { sw.media.push({ url: u, type: t }); }
      if (t === 'media' || t === 'image' || t === 'font' || (media && t !== 'xhr' && t !== 'fetch')) return cb({ cancel: true });
      cb({});
    });
  }
  function sniff(url, o) {
    o = o || {}; hookSession();
    return new Promise(resolve => {
      const w = new BrowserWindow({ show: false, width: 1280, height: 860, paintWhenInitiallyHidden: false, webPreferences: { partition: PART, offscreen: true, sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false, images: false, webgl: false, spellcheck: false } });
      const wc = w.webContents; const rec = { id: wc.id, media: [], json: [] }; sniffWins.add(rec);
      try { wc.setAudioMuted(true); wc.setUserAgent(o.ua || UA); wc.setWindowOpenHandler(() => ({ action: 'deny' })); } catch (e) { /* */ }
      try { w.webContents.setFrameRate && w.webContents.setFrameRate(1); } catch (e) { /* */ }
      let done = false; const t0 = Date.now();
      const finish = async (why) => {
        if (done) return; done = true; clearInterval(iv); clearTimeout(to);
        let page = {}; try { page = await Promise.race([wc.executeJavaScript(PAGE_JS, true), new Promise(r => setTimeout(() => r({}), 3000))]) || {}; } catch (e) { /* */ }
        const res = { why, finalUrl: (() => { try { return wc.getURL(); } catch (e) { return ''; } })(), media: rec.media.slice(), json: rec.json.slice(), page, verify: !!rec.verify };
        sniffWins.delete(rec); try { wc.debugger.detach(); } catch (e) { /* */ } try { w.destroy(); } catch (e) { /* */ }
        L('sniff', why, Date.now() - t0 + 'ms', res.finalUrl.slice(0, 120), 'media', res.media.length, 'json', res.json.length);
        resolve(res);
      };
      if (o.job) o.job.sniff = () => finish('cancel');
      const want = /aweme\/v1\/web\/aweme\/detail|\/api\/sns\/web\/v1\/feed/;
      try {
        const dbg = wc.debugger; dbg.attach('1.3'); dbg.sendCommand('Network.enable').catch(() => {});
        const ids = new Map();
        dbg.on('message', async (_e, m, p) => {
          if (m === 'Network.responseReceived' && want.test(p.response.url)) ids.set(p.requestId, p.response.url);
          if (m === 'Network.loadingFinished' && ids.has(p.requestId)) {
            try { const b = await dbg.sendCommand('Network.getResponseBody', { requestId: p.requestId }); rec.json.push({ url: ids.get(p.requestId), body: b.base64Encoded ? Buffer.from(b.body, 'base64').toString('utf8') : b.body }); } catch (e) { /* */ }
          }
        });
      } catch (e) { L('debugger', e.message); }
      const to = setTimeout(() => finish('timeout'), o.timeout || 22000);
      const iv = setInterval(async () => {
        if (done) return;
        if (o.ready) { try { if (await o.ready(rec, wc)) finish('ok'); } catch (e) { /* */ } }
        if (!done && rec.verify) { if (!rec.verifyAt) rec.verifyAt = Date.now(); else if (Date.now() - rec.verifyAt > 6000) finish('verify'); }   // 弹了人机验证:再等 6 s 没拿到数据就别干等
      }, 600);
      if (o.idle) wc.on('did-finish-load', () => { setTimeout(() => { if (!done && !rec.media.length && !rec.json.length) finish('idle'); }, o.idle); });   // 普通网页加载完几秒还没有视频,就别干等到超时
      wc.on('did-fail-load', (_e, code, desc, u, main) => { if (main && code !== -3) { rec.loadErr = desc; setTimeout(() => finish('fail:' + desc), 300); } });
      wc.loadURL(url, { userAgent: UA }).catch(() => {});
    });
  }
  const PAGE_JS = `(() => { const q = s => { const e = document.querySelector(s); return e ? (e.content || e.getAttribute('content') || '') : ''; };
    const vids = [...document.querySelectorAll('video, video source')].map(v => v.currentSrc || v.src).filter(s => s && !s.startsWith('blob:'));
    let xhs = null; try { const st = window.__INITIAL_STATE__; const m = st && st.note && st.note.noteDetailMap; if (m) { for (const k in m) { const n = m[k] && m[k].note; if (n && (n.noteId || n.title || n.desc)) { xhs = JSON.parse(JSON.stringify({ id: n.noteId || k, type: n.type, title: n.title, desc: n.desc, user: n.user && n.user.nickname, cover: n.imageList && n.imageList[0] && (n.imageList[0].urlDefault || n.imageList[0].url), video: n.video })); break; } } } if (!xhs && st && st.noteData && st.noteData.data && st.noteData.data.noteData) { const n = st.noteData.data.noteData; xhs = JSON.parse(JSON.stringify({ id: n.noteId, type: n.type, title: n.title, desc: n.desc, user: n.user && (n.user.nickName || n.user.nickname), cover: n.imageList && n.imageList[0] && (n.imageList[0].url || n.imageList[0].urlDefault), video: n.video })); } } catch (e) {}
    return { title: document.title, ogTitle: q('meta[property="og:title"]') || q('meta[name="og:title"]'), ogImage: q('meta[property="og:image"]') || q('meta[name="og:image"]'), ogVideo: q('meta[property="og:video"]') || q('meta[property="og:video:url"]') || q('meta[name="og:video"]'), desc: q('meta[name="description"]'), vids, xhs, href: location.href }; })()`;

  /* ---------- 各站点解析 ---------- */
  function dyIdOf(u) { const m = String(u || '').match(/(?:\/video\/|\/note\/|modal_id=|aweme_id=|\/share\/video\/)(\d{15,21})/); return m ? m[1] : null; }
  async function parseDouyin(url, job) {
    const want0 = dyIdOf(url);
    const findDetail = rec => { for (const j of rec.json) { try { const a = JSON.parse(j.body).aweme_detail; if (a && a.aweme_id) return a; } catch (e) { /* */ } } return null; };
    const r = await sniff(url, { job, timeout: 25000, ready: rec => !!findDetail(rec) });
    if (r.why === 'cancel') throw err('ECANCEL', '已取消');
    const a = findDetail(r);
    const want = want0 || dyIdOf(r.finalUrl);
    if (!a) { if (/login|passport/.test(r.finalUrl)) throw err('ELOGIN', '抖音要求登录。点「站点登录」登录一次再试'); if (r.verify) throw err('EVERIFY', '抖音要求先做人机验证。点「站点登录」,在弹出的抖音页面里完成验证(或登录)后再试'); if (r.why.startsWith('fail')) throw err('ENET', zhError(r.why, 'douyin')); throw err('ENOVIDEO', '没读到这个抖音视频的信息。视频可能已删除 / 仅自己可见,或需要登录(点「站点登录」)'); }
    if (want && a.aweme_id !== want) throw err('ENOTFOUND', '这个抖音视频打不开(可能已删除、设为私密或仅粉丝可见)');
    if (a.images && a.images.length && !(a.video && a.video.play_addr && a.video.duration > 0)) throw err('ENOVIDEO', '这是抖音图文作品,不是视频');
    const v = a.video || {}; const opts = []; const seen = new Set();
    const brs = (v.bit_rate || []).slice().sort((x, y) => (y.play_addr.height || 0) - (x.play_addr.height || 0) || (x.is_h265 - y.is_h265) || (y.bit_rate - x.bit_rate));
    for (const b of brs) {
      const pa = b.play_addr || {}; const hgt = Math.min(pa.width || 0, pa.height || 0) || pa.height || 0; const codec = b.is_h265 ? 'H.265' : 'H.264'; const key = hgt + codec;
      if (!pa.url_list || !pa.url_list.length || seen.has(key)) continue; seen.add(key);
      opts.push({ id: 'o' + opts.length, label: (hgt ? hgt + 'p' : '原画') + ' · ' + codec + (pa.data_size ? ' · 约 ' + fmtSize(pa.data_size) : ''), height: hgt, codec, size: pa.data_size || 0, _direct: pa.url_list, _referer: 'https://www.douyin.com/' });
    }
    if (!opts.length && v.play_addr && v.play_addr.url_list) opts.push({ id: 'o0', label: '默认画质', height: v.height || 0, _direct: v.play_addr.url_list, _referer: 'https://www.douyin.com/' });
    if (!opts.length) throw err('ENOVIDEO', '没找到可下载的视频地址');
    // H.264 放前面(Pepo 里直接能播),H.265 排后
    opts.sort((x, y) => (x.codec === 'H.265') - (y.codec === 'H.265') || y.height - x.height); opts.forEach((o, i) => o.id = 'o' + i);
    const cover = (v.origin_cover && v.origin_cover.url_list && v.origin_cover.url_list[0]) || (v.cover && v.cover.url_list && v.cover.url_list[0]) || '';
    return { site: 'douyin', via: 'browser', title: (a.desc || '').trim() || ('抖音视频 ' + a.aweme_id), uploader: a.author && a.author.nickname, duration: (v.duration || 0) / 1000, thumbnail: cover, webpage: 'https://www.douyin.com/video/' + a.aweme_id, options: opts };
  }
  async function parseXhs(url, job, mobile) {
    const ok = x => x && x.video && x.video.media && x.video.media.stream;
    const r = await sniff(url, { job, ua: mobile ? UA_MOBILE : UA, timeout: 22000, ready: async (rec, wc) => { const p = await wc.executeJavaScript(PAGE_JS, true).catch(() => null); if (p && p.xhs) { rec.xhs = p.xhs; return true; } if (p && /\/404|website-login|\/login/.test(p.href)) { rec.xhs = { _blocked: p.href }; return true; } return false; } });
    if (r.why === 'cancel') throw err('ECANCEL', '已取消');
    const n = (r.page && r.page.xhs) || null;
    // App 分享出来的链接(xsec_source=app_share 等)用电脑 UA 打开会被跳到 404 / 「暂时无法查看」,换手机 UA 再试一次
    if (!n && !mobile && !r.verify && /\/404|undertake_note_error|error_code=|\/explore\/?(\?|$)/.test(r.finalUrl || '')) { L('xhs retry mobile', (r.finalUrl || '').slice(0, 120)); return parseXhs(url, job, true); }
    if (!n) {
      if (/undertake_note_error|\/explore\/?(\?|$)/.test(r.finalUrl || '')) throw err('ELOGIN', '小红书提示这条笔记暂时无法查看(可能要登录,也可能笔记被删或链接过期)。请先点「站点登录」登录小红书再试,或在 App 里重新「分享 → 复制链接」');
      if (/\/404/.test(r.finalUrl)) throw err('ELOGIN', '小红书没让打开这条笔记(没登录时网页版经常这样)。请先点「站点登录」登录小红书再试;还不行就在 App 里重新「分享 → 复制链接」');
      if (/login/.test(r.finalUrl)) throw err('ELOGIN', '小红书要求登录。点「站点登录」登录一次再试');
      if (r.verify) throw err('EVERIFY', '小红书要求先做人机验证。点「站点登录」,在弹出的小红书页面里完成验证(或登录)后再试');
      throw err('ENOVIDEO', '没读到这条小红书笔记,链接可能已失效。请重新复制完整链接');
    }
    if (n.type && n.type !== 'video') throw err('ENOVIDEO', '这条小红书笔记是图文,不是视频');
    const st = ok(n) ? n.video.media.stream : {}; const opts = []; const seen = new Set();
    const all = [].concat((st.h264 || []).map(x => Object.assign({ _c: 'H.264' }, x)), (st.h265 || []).map(x => Object.assign({ _c: 'H.265' }, x)), (st.av1 || []).map(x => Object.assign({ _c: 'AV1' }, x)));
    all.sort((x, y) => (x._c !== 'H.264') - (y._c !== 'H.264') || Math.min(y.width, y.height) - Math.min(x.width, x.height));
    for (const s of all) { const hgt = Math.min(s.width || 0, s.height || 0); const key = hgt + s._c; const urls = [s.masterUrl].concat(s.backupUrls || []).filter(Boolean); if (!urls.length || seen.has(key)) continue; seen.add(key); opts.push({ id: 'o' + opts.length, label: (hgt ? hgt + 'p' : '原画') + ' · ' + s._c + (s.size ? ' · 约 ' + fmtSize(s.size) : ''), height: hgt, codec: s._c, size: s.size || 0, _direct: urls, _referer: 'https://www.xiaohongshu.com/' }); }
    if (!opts.length) { const m = r.media.find(x => /\.mp4|sns-video|xhscdn/.test(x.url)); if (m) opts.push({ id: 'o0', label: '默认画质', height: 0, _direct: [m.url], _referer: 'https://www.xiaohongshu.com/' }); }
    if (!opts.length) throw err('ENOVIDEO', '没找到这条笔记的视频地址(可能需要登录,点「站点登录」)');
    return { site: 'xhs', via: 'browser', title: (n.title || n.desc || '').trim().slice(0, 200) || '小红书视频', uploader: n.user, duration: (n.video && n.video.capa && n.video.capa.duration) || 0, thumbnail: n.cover || (r.page && r.page.ogImage) || '', webpage: r.finalUrl || url, options: opts };
  }
  async function parseGenericPage(url, job) {
    const r = await sniff(url, { job, timeout: 18000, idle: 5000, ready: rec => rec.media.some(m => /\.m3u8|\.mp4/i.test(m.url)) });
    if (r.why === 'cancel') throw err('ECANCEL', '已取消');
    const p = r.page || {};
    const cands = [].concat(p.ogVideo ? [p.ogVideo] : [], p.vids || [], r.media.map(m => m.url)).filter(u => /^https?:/.test(u) && !/\.m4s(\?|$)/i.test(u));
    const uniq = [...new Set(cands)];
    const pick = uniq.find(u => /\.m3u8/i.test(u)) || uniq.find(u => /\.mp4/i.test(u)) || uniq[0];
    if (!pick) throw err('ENOVIDEO', r.why.startsWith('fail') ? zhError(r.why, 'web') : '这个网页里没找到可下载的视频');
    return { site: siteOf(url), via: 'browser', title: (p.ogTitle || p.title || '').trim() || '网页视频', thumbnail: p.ogImage || '', webpage: r.finalUrl || url, options: [{ id: 'o0', label: /\.m3u8/i.test(pick) ? '默认画质 · HLS' : '默认画质', height: 0, _direct: [pick], _referer: r.finalUrl || url, _hls: /\.m3u8/i.test(pick) }] };
  }
  function optionsFromYt(j) {
    const fm = (j.formats || []).filter(f => f.vcodec && f.vcodec !== 'none' && !/storyboard|mhtml/.test(f.format_note || f.ext || '') && f.protocol !== 'mhtml');
    const audio = (j.formats || []).filter(f => (!f.vcodec || f.vcodec === 'none') && f.acodec && f.acodec !== 'none');
    const aSort = audio.slice().sort((a, b) => ((b.ext === 'm4a') - (a.ext === 'm4a')) || ((/drc/.test(a.format_id || '')) - (/drc/.test(b.format_id || ''))) || ((b.abr || b.tbr || 0) - (a.abr || a.tbr || 0))); const aSize = aSort[0] || {}; const aBytes = aSize.filesize || aSize.filesize_approx || 0;
    const hs = [...new Set(fm.map(f => Math.min(f.height || 0, f.width || f.height || 0) || f.height || 0))].filter(Boolean).sort((a, b) => b - a);
    const opts = [];
    const sizeOf = sel => { const s = sel.reduce((t, f) => t + (f.filesize || f.filesize_approx || 0), 0); return s; };
    if (!hs.length) { opts.push({ id: 'o0', label: '最佳画质', height: 0, _fmt: 'bv*+ba/b' }); return opts; }
    for (const H of hs.slice(0, 7)) {
      const atH = fm.filter(f => (Math.min(f.height || 0, f.width || f.height || 0) || f.height) === H);
      const avc = atH.filter(f => /^(avc|h264)/i.test(f.vcodec || '')); const prot = f => /m3u8|dash|f4m|ism/.test(f.protocol || '') ? 0 : 1; const best = (avc.length ? avc : atH).sort((a, b) => (prot(b) - prot(a)) || ((!!(b.filesize || b.filesize_approx)) - (!!(a.filesize || a.filesize_approx))) || ((b.tbr || 0) - (a.tbr || 0)))[0];
      const merged = best.acodec && best.acodec !== 'none'; const bytes = (best.filesize || best.filesize_approx || 0) + (merged ? 0 : aBytes);
      const codec = /^(avc|h264)/i.test(best.vcodec) ? 'H.264' : /^(hev|hvc|h265)/i.test(best.vcodec) ? 'H.265' : /^av01/i.test(best.vcodec) ? 'AV1' : /^vp0?9/i.test(best.vcodec) ? 'VP9' : (best.vcodec || '').split('.')[0];
      const side = (best.height || 0) <= (best.width || 0) ? 'height' : 'width';
      const exact = best.format_id ? (merged ? best.format_id : aSort[0] && aSort[0].format_id ? best.format_id + '+' + aSort[0].format_id : '') : '';   // 先用解析时挑中的那一路,标签和实际下载一致
      const sel = (exact ? exact + '/' : '') + `bv*[${side}=${side === 'height' ? best.height : best.width}][vcodec^=avc1]+ba[ext=m4a]/bv*[${side}=${side === 'height' ? best.height : best.width}]+ba/b[${side}=${side === 'height' ? best.height : best.width}]/bv*+ba/b`;
      opts.push({ id: 'o' + opts.length, label: H + 'p · ' + codec + (bytes ? ' · 约 ' + fmtSize(bytes) : ''), height: H, codec, size: bytes, _fmt: sel });
      void sizeOf;
    }
    return opts;
  }
  async function parseYt(url, job, dir) {
    const args = baseArgs().concat(['-J']); const ck = await cookieFile(url, dir); if (ck) args.push('--cookies', ck);
    args.push('--', url);
    const r = await runYt(args, { job, timeout: 60000 });
    if (job && job.cancelled) throw err('ECANCEL', '已取消');
    let j = null; try { j = JSON.parse(r.out.slice(r.out.indexOf('{'))); } catch (e) { /* */ }
    if (!j) throw Object.assign(err('EYTDLP', zhError(r.err, siteOf(url))), { raw: r.err });
    if (j._type === 'playlist' && j.entries && j.entries.length) j = j.entries.find(Boolean) || j;
    if (j.is_live) throw err('ELIVE', '暂不支持下载直播');
    const opts = optionsFromYt(j);
    const thumbs = (j.thumbnails || []).filter(t => t.url).sort((a, b) => (b.preference || 0) - (a.preference || 0) || (b.width || 0) - (a.width || 0));
    return { site: siteOf(url), via: 'yt-dlp', title: String(j.title || j.fulltitle || '').trim() || '视频', uploader: j.uploader || j.channel || '', duration: j.duration || 0, thumbnail: j.thumbnail || (thumbs[0] && thumbs[0].url) || '', webpage: j.webpage_url || url, options: opts, _cookie: !!ck };
  }

  async function parse(text, o) {
    const url = extractUrl(text); if (!url) throw err('EURL', '没识别到链接。请粘贴视频页面的网址(或 App 里「分享 → 复制链接」的整段文字)');
    const site = siteOf(url); const job = { id: 'p' + rid(), cancelled: false }; jobs.set(job.id, job);
    const dir = path.join(tmpRoot, job.id); fs.mkdirSync(dir, { recursive: true });
    if (o && o.onJob) o.onJob(job.id);
    try {
      let r = null, e1 = null;
      if (site === 'douyin') r = await parseDouyin(url, job);
      else if (site === 'xhs') r = await parseXhs(url, job);
      else {
        try { r = await parseYt(url, job, dir); } catch (e) { e1 = e; if (job.cancelled || e.code === 'ECANCEL' || e.code === 'ENOYTDLP' || e.code === 'ELIVE') throw e; }
        if (!r && site === 'web' && /Unsupported URL|No video formats|Fresh cookies|Unable to extract/i.test(e1 && e1.raw || '')) { L('yt-dlp 不支持,改用网页嗅探', url); r = await parseGenericPage(url, job).catch(e2 => { throw e1.raw && /Unsupported/.test(e1.raw) ? e2 : e1; }); }
        if (!r) throw e1;
      }
      const token = 't' + rid(); r.url = url; r.token = token;
      // 封面先取下来(本机临时目录),对话框里显示,入库时直接做缩略图
      let coverData = '';
      try {
        try { for (const d of fs.readdirSync(tmpRoot)) if (/^c-/.test(d)) { const q = path.join(tmpRoot, d); try { if (Date.now() - fs.statSync(q).mtimeMs > 7200000) fs.rmSync(q, { recursive: true, force: true }); } catch (e) { /* */ } } } catch (e) { /* */ }   // 用不上的封面缓存 2 小时后清掉
        const cdir = path.join(tmpRoot, 'c-' + token); fs.mkdirSync(cdir, { recursive: true });
        const ref = (r.options[0] && r.options[0]._referer) || r.webpage || url;
        r._coverFile = await Promise.race([fetchCover(r.thumbnail, ref, cdir), new Promise(res => setTimeout(() => res(null), 10000))]); r._coverDir = cdir;
        if (r._coverFile) { try { const sharp = require('sharp'); coverData = 'data:image/jpeg;base64,' + (await sharp(r._coverFile).resize(480, 480, { fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 82 }).toBuffer()).toString('base64'); } catch (e) { const b = fs.readFileSync(r._coverFile); if (b.length < 3e6) coverData = 'data:image/' + (/\.png$/.test(r._coverFile) ? 'png' : 'jpeg') + ';base64,' + b.toString('base64'); } }
      } catch (e) { L('cover', e.message); } r.siteName = SITE_NAME[r.site] || '网页'; r.loggedIn = await loggedIn(r.site); r.canLogin = !!LOGIN_HOME[r.site];
      parsed.set(token, Object.assign({ at: Date.now() }, r)); if (parsed.size > 50) parsed.delete(parsed.keys().next().value);
      L('parse ok', r.site, r.via, r.options.length, url.slice(0, 120));
      return { token, url, site: r.site, siteName: r.siteName, via: r.via, title: r.title, uploader: r.uploader || '', duration: r.duration || 0, thumbnail: r.thumbnail || '', coverData, options: r.options.map(x => ({ id: x.id, label: x.label, height: x.height, size: x.size || 0 })), loggedIn: r.loggedIn, canLogin: r.canLogin };
    } catch (e) {
      if (job.cancelled) throw err('ECANCEL', '已取消');
      L('parse fail', site, url.slice(0, 120), (e.raw || e.message || '').slice(-400));
      e.site = site; e.canLogin = !!LOGIN_HOME[site] && !NOLOGIN.test(e.code || '') && !/不存在|已删除|没找到可下载|没有找到链接|直播/.test(e.message || ''); throw e;
    } finally { jobs.delete(job.id); try { fs.rmSync(dir, { recursive: true, force: true }); } catch (x) { /* */ } }
  }

  /* ---------- 封面 / 缩略图(只用 CPU) ---------- */
  // Chromium 网络栈(走系统代理,能带 Referer;session.fetch 不允许自设 Referer)
  function httpGet(u, referer, ms, max) {
    return new Promise(res => {
      let done = false; const fin = x => { if (!done) { done = true; clearTimeout(t); res(x); } };
      let rq; try { rq = elec.net.request({ url: u, session: ses(), referrerPolicy: 'unsafe-url' }); rq.setHeader('User-Agent', UA); if (referer) rq.setHeader('Referer', referer); } catch (e) { return res({ ok: false, status: e.message }); }
      const t = setTimeout(() => { try { rq.abort(); } catch (e) { /* */ } fin({ ok: false, status: 'timeout' }); }, ms || 15000);
      rq.on('response', r => { const bufs = []; let n = 0; r.on('data', d => { n += d.length; if (n > (max || 2e7)) { try { rq.abort(); } catch (e) { /* */ } return fin({ ok: false, status: 'too big' }); } bufs.push(d); }); r.on('end', () => { const ty = r.headers['content-type']; fin({ ok: r.statusCode >= 200 && r.statusCode < 300, status: r.statusCode, type: Array.isArray(ty) ? ty[0] : (ty || ''), body: Buffer.concat(bufs) }); }); r.on('error', e => fin({ ok: false, status: e.message })); });
      rq.on('error', e => fin({ ok: false, status: e.message })); rq.end();
    });
  }
  async function fetchCover(u, referer, dir) {
    if (!u || !/^https?:/.test(u)) return null;
    try {
      const r = await httpGet(u, referer, 15000, 20 * 1048576);
      if (!r.ok) { L('cover http', r.status, u.slice(0, 120)); return null; } const b = r.body; if (b.length < 500) return null;
      const ct = r.type || ''; const ext = /png/.test(ct) ? 'png' : /webp/.test(ct) || (b.slice(8, 12).toString() === 'WEBP') ? 'webp' : /avif/.test(ct) ? 'avif' : 'jpg';
      const f = path.join(dir, 'cover.' + ext); fs.writeFileSync(f, b);
      if (ext === 'jpg' || ext === 'png') return f;
      try { const sharp = require('sharp'); const g = path.join(dir, 'cover.jpg'); await sharp(f).jpeg({ quality: 90 }).toFile(g); return g; } catch (e) { return f; }
    } catch (e) { L('cover', e.message); return null; }
  }
  function probeVideo(file) {
    return new Promise(res => {
      if (!fs.existsSync(FFMPEG)) return res(null);
      const p = spawn(FFMPEG, ['-hide_banner', '-nostdin', '-i', file], { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] }); let e = '';
      p.stderr.on('data', d => { e += d; if (e.length > 2e5) e = e.slice(-1e5); }); const t = setTimeout(() => { try { p.kill(); } catch (x) { /* */ } }, 15000);
      p.on('error', () => { clearTimeout(t); res(null); });
      p.on('close', () => { clearTimeout(t); const m = /Stream #[^\n]*Video:[^\n]*?\b(\d{2,5})x(\d{2,5})\b/.exec(e); const d = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(e); let w = m ? +m[1] : 0, hh = m ? +m[2] : 0; if (/rotate\s*:\s*-?(90|270)|rotation of -?(90|270)/.test(e)) [w, hh] = [hh, w]; res({ width: w, height: hh, duration: d ? (+d[1]) * 3600 + (+d[2]) * 60 + (+d[3]) : 0 }); });
    });
  }
  function frameCover(video, dir, dur) {
    return new Promise(res => {
      if (!fs.existsSync(FFMPEG)) return res(null);
      const out = path.join(dir, 'frame.jpg'); const ss = dur > 4 ? Math.min(3, dur * 0.2) : 0;
      const p = spawn(FFMPEG, ['-hide_banner', '-nostdin', '-loglevel', 'error', '-hwaccel', 'none', '-threads', '2', '-ss', String(ss), '-i', video, '-frames:v', '1', '-vf', 'scale=min(1280\\,iw):-2', '-q:v', '3', '-y', out], { windowsHide: true, stdio: 'ignore' });
      const t = setTimeout(() => killTree(p), 30000);
      p.on('error', () => { clearTimeout(t); res(null); }); p.on('close', c => { clearTimeout(t); res(c === 0 && fs.existsSync(out) ? out : null); });
    });
  }

  /* ---------- 下载 + 入库 ---------- */
  async function download(token, optId, o) {
    o = o || {}; const P = parsed.get(token); if (!P) throw err('EEXPIRED', '解析结果已过期,请重新解析');
    const opt = P.options.find(x => x.id === optId) || P.options[0];
    if (o.title && String(o.title).trim()) P.title = String(o.title).trim().slice(0, 300);
    const lib = getLib(); await checkLib(lib);
    const job = { id: 'j' + rid(), cancelled: false, token }; jobs.set(job.id, job);
    const dir = job.dir = path.join(tmpRoot, job.id); fs.mkdirSync(dir, { recursive: true });
    setImmediate(() => runJob(job, P, opt, lib, o).catch(e => L('job', e && e.stack || e)));
    return { job: job.id, title: P.title };
  }
  async function runJob(job, P, opt, lib, o) {
    const ev = (type, x) => { const e = Object.assign({ job: job.id, type }, x || {}); emit(e); if (job.onEv) { try { job.onEv(e); } catch (er) { /* */ } } };
    const cleanup = () => { const rm = n => { try { fs.rmSync(job.dir, { recursive: true, force: true }); } catch (e) { if (n > 0) setTimeout(() => rm(n - 1), 1500); } }; rm(5); };
    try {
      ev('progress', { pct: 0, stage: '准备下载…' });
      const args = baseArgs().concat(['--newline', '--no-mtime', '--no-part', '--retries', '5', '--fragment-retries', '10', '--concurrent-fragments', '4', '--progress', '--progress-template', 'download:PEPO|%(progress._percent_str)s|%(progress.downloaded_bytes)s|%(progress.total_bytes)s|%(progress.total_bytes_estimate)s|%(progress.speed)s|%(progress.eta)s|%(info.vcodec)s|%(info.format_id)s', '--print', 'post_process:PEPOPP|1', '--print', 'after_move:PEPOFILE|%(filepath)s', '-o', path.join(job.dir, 'video.%(ext)s')]);
      if (fs.existsSync(FFMPEG)) args.push('--ffmpeg-location', FFMPEG);
      let target = P.webpage || P.url;
      if (opt._direct) {
        target = opt._direct[0];
        args.push('--add-header', 'Referer:' + (opt._referer || P.url), '--add-header', 'Accept:*/*', '-f', 'b/bv*+ba', '--force-generic-extractor');
        if (opt._hls) args.push('--hls-prefer-native');
      } else {
        args.push('-f', opt._fmt || 'bv*[vcodec^=avc1]+ba[ext=m4a]/b[ext=mp4]/bv*+ba/b', '--merge-output-format', 'mp4');
        const ck = await cookieFile(target, job.dir); if (ck) args.push('--cookies', ck);
      }
      args.push('--', target);
      let file = null, stream = 0, lastPct = -1, lastT = 0, merging = false; const hasTwo = !opt._direct && /\+ba/.test(opt._fmt || '+ba');
      let tries = 0; let r; let curFmt = '';
      for (;;) {
        r = await runYt(args, { job, cwd: job.dir, onLine: ln => {
          if (ln.startsWith('PEPOFILE|')) { file = ln.slice(9).trim(); return; }
          if (ln.startsWith('PEPOPP|')) { if (hasTwo) { merging = true; ev('progress', { pct: 99, stage: '合并音视频…' }); } return; }
          if (/^\[Merger\]|^\[FixupM3u8\]|^\[VideoConvertor\]/.test(ln)) { merging = true; ev('progress', { pct: 99, stage: '合并音视频…' }); return; }
          if (ln.startsWith('PEPO|')) {
            const f = ln.split('|'); if (f[8] && f[8] !== curFmt) { curFmt = f[8]; stream++; } const done = +f[2] || 0, tot = +f[3] || +f[4] || 0, sp = +f[5] || 0, eta = +f[6] || 0;
            let pct = tot ? done / tot * 100 : parseFloat(f[1]) || 0; if (!isFinite(pct)) pct = 0;
            const multi = hasTwo && stream >= 1; if (multi) pct = stream <= 1 ? pct * 0.85 : 85 + pct * 0.14;
            const now = Date.now(); if (Math.abs(pct - lastPct) < 0.5 && now - lastT < 700) return; lastPct = pct; lastT = now;
            ev('progress', { pct: Math.min(99, pct), done, total: tot, speed: sp, eta, stage: merging ? '合并音视频…' : hasTwo ? (stream <= 1 ? '下载视频…' : '下载音频…') : '下载中…' });
          }
        } });
        if (job.cancelled) break;
        if (r.code === 0 && file) break;
        if (opt._direct && opt._direct[tries + 1] && !job.cancelled) { tries++; const i = args.lastIndexOf(target); target = opt._direct[tries]; args[i] = target; stream = 0; curFmt = ''; L('换备用地址重试', tries); continue; }
        break;
      }
      if (job.cancelled) { ev('cancelled', {}); return; }
      if (!file || !fs.existsSync(file)) { const vs = fs.readdirSync(job.dir).filter(n => /^video\.(mp4|mkv|webm|mov|flv|m4v)$/i.test(n)); if (vs.length) file = path.join(job.dir, vs[0]); }
      if (r.code !== 0 || !file || !fs.existsSync(file)) { L('download fail', r.code, (r.err || '').slice(-600)); throw err('EDL', zhError(r.err || ('exit ' + r.code), P.site)); }
      if (fs.statSync(file).size < 1024) throw err('EDL', '下载到的文件是空的,链接可能已过期,请重新解析');
      // 改成标题做文件名
      const nice = path.join(job.dir, safeName(P.title) + path.extname(file).toLowerCase());
      try { fs.renameSync(file, nice); file = nice; } catch (e) { /* 保持 video.ext */ }
      ev('progress', { pct: 99.5, stage: '存入素材库…' });
      const lib2 = getLib(); if (lib2 !== lib) await checkLib(lib2);
      let folder = o.folder || undefined; try { if (folder && lib2.store && lib2.store.has && !lib2.store.has('folders', folder)) folder = undefined; } catch (e) { /* */ }
      const noteLines = [P.title.length > 80 ? P.title : '', '来源:' + (SITE_NAME[P.site] || '网页') + (P.uploader ? ' · ' + P.uploader : '')].filter(Boolean);
      let rep;
      try { rep = await lib2.importFiles([file], { mode: 'copy', folder, url: P.webpage || P.url, note: noteLines.join('\n'), duplicate: 'skip', tags: o.tags || [], meta: () => ({ name: safeName(P.title), url: P.webpage || P.url }) }); }
      catch (e) {
        if (folder && e.code === 'ENOENT') rep = await lib2.importFiles([file], { mode: 'copy', url: P.webpage || P.url, note: noteLines.join('\n'), duplicate: 'skip', meta: () => ({ name: safeName(P.title) }) });
        else if (e.code === 'EEAGLERO' || e.code === 'EREADONLY') throw err(e.code, '当前素材库是只读的,视频没能存入。请切换到可写的素材库再试');
        else throw e;
      }
      if (rep.duplicates && rep.duplicates.length) {   // 已有同一个文件:不重复导入,但把它加进当前文件夹,省得用户去找
        const eid = rep.duplicates[0].existingId; let dupIn = '';
        try { const it = lib2.get(eid); if (it && it.deleted) dupIn = 'trash'; else if (it && folder && !(it.folders || []).includes(folder)) { lib2.addToFolders([eid], [folder]); dupIn = 'added'; } } catch (e) { L('dup folder', e.message); }
        ev('done', { dup: true, dupIn, itemId: eid, name: rep.duplicates[0].name || P.title }); send && send({ type: 'change', reason: 'import', libId: lib2.id }); return;
      }
      if (!rep.added || !rep.added.length) throw err('EIMPORT', '存入素材库失败' + (rep.failed && rep.failed[0] ? ':' + rep.failed[0].error : ''));
      const id = rep.added[0];
      // 缩略图:平台封面 → 失败就用 ffmpeg(CPU)截一帧
      let thumbOk = false; const vi = await probeVideo(file); const us = lib2.store && lib2.store.undoStack; const u0 = us ? us.length : 0;
      try { if (vi && vi.width && lib2._tx) { const tx = lib2._tx(); tx.patch(id, { width: vi.width, height: vi.height, duration: vi.duration || P.duration || 0 }); tx.commit('视频信息'); } } catch (e) { L('meta', e.message); }
      const aspectOk = async c => { if (!vi || !vi.width) return true; try { const m = await require('sharp')(c).metadata(); const a = m.width / m.height, b = vi.width / vi.height; return Math.abs(a - b) / b < 0.08; } catch (e) { return true; } };
      for (const getC of [() => (P._coverFile && fs.existsSync(P._coverFile) ? P._coverFile : null), () => fetchCover(P.thumbnail, opt._referer || P.webpage || P.url, job.dir), () => frameCover((lib2.filePath && lib2.filePath(id)) || file, job.dir, P.duration), () => frameCover(file, job.dir, P.duration)]) {
        try { const c = await getC(); if (c && (/frame\.jpg$/.test(c) || await aspectOk(c))) { await lib2.setCustomThumb(id, c); thumbOk = true; break; } } catch (e) { L('thumb', e.message); }
      }
      // 导入 + 视频信息 + 封面合成一步撤销(只合并本次产生的记录)
      try { if (us && lib2._mergeUndo && u0 >= 1) { const extra = us.slice(u0); if (extra.length && extra.every(e => e && (e.label === '视频信息' || e.label === '自定义缩略图'))) { lib2._mergeUndo(extra.length + 1, '从链接下载视频'); } } } catch (e) { L('undo', e.message); }
      try { send && send({ type: 'change', reason: 'import', libId: lib2.id }); } catch (e) { /* */ }
      try { if (P._coverDir) fs.rmSync(P._coverDir, { recursive: true, force: true }); P._coverFile = null; } catch (e) { /* */ }
      ev('done', { itemId: id, name: safeName(P.title), thumb: thumbOk, size: (() => { try { return fs.statSync(file).size; } catch (e) { return 0; } })() });
      L('done', P.site, id, P.url.slice(0, 100));
    } catch (e) {
      if (job.cancelled) ev('cancelled', {}); else { L('job fail', e.code, e.message); ev('error', { error: e.message || '下载失败', code: e.code || 'EFAIL', canLogin: !!LOGIN_HOME[P.site] && !NOLOGIN.test(e.code || '') && !/不存在|已删除|磁盘|空间/.test(e.message || ''), site: P.site }); }
    } finally { jobs.delete(job.id); cleanup(); }
  }
  function cancel(id) {
    const j = jobs.get(id); if (!j) return false; j.cancelled = true;
    try { j.sniff && j.sniff(); } catch (e) { /* */ } killTree(j.proc); return true;
  }

  /* ---------- 站点登录(可见的小窗口,和解析共用同一个本机 Cookie 分区) ---------- */
  let loginWin = null;
  function login(site) {
    const u = LOGIN_HOME[site] || LOGIN_HOME.douyin;
    if (loginWin && !loginWin.isDestroyed()) { loginWin.loadURL(u); loginWin.show(); loginWin.focus(); return true; }
    const parent = getWin && getWin();
    loginWin = new BrowserWindow({ width: 1100, height: 760, title: '站点登录 - ' + (SITE_NAME[site] || '') + '(登录后关闭此窗口即可)', autoHideMenuBar: true, parent: parent && !parent.isDestroyed() ? parent : undefined, webPreferences: { partition: PART, sandbox: true, contextIsolation: true, nodeIntegration: false } });
    loginWin.webContents.setUserAgent(UA);
    loginWin.webContents.setWindowOpenHandler(({ url }) => { loginWin.loadURL(url); return { action: 'deny' }; });
    loginWin.on('page-title-updated', e => e.preventDefault());
    loginWin.on('closed', () => { loginWin = null; emit({ type: 'login-closed', site }); });
    loginWin.loadURL(u); return true;
  }
  async function logout() { try { await ses().clearStorageData(); } catch (e) { /* */ } return true; }

  /* ---------- 1.5.24 浏览器扩展「保存到 Pepo」交来的视频:页面链接(走解析)或扩展在页面里读到的真实视频地址(直连) ---------- */
  const linkJobs = new Map();   // id → 状态(只在内存,最多留 60 条)
  let linkRunning = 0; const linkWait = [];
  const linkSlot = () => new Promise(res => { if (linkRunning < 2) { linkRunning++; res(); } else linkWait.push(res); });
  const linkFree = () => { const n = linkWait.shift(); if (n) n(); else linkRunning--; };
  function startLink(m) {
    m = m || {};
    const pageUrl = String(m.pageUrl || m.url || '').trim().slice(0, 4000);
    if (!/^https?:\/\//i.test(pageUrl)) throw err('EURL', '缺少视频页面地址');
    if (!haveYt()) throw err('ENOYTDLP', '缺少下载组件 yt-dlp');
    const direct = (Array.isArray(m.direct) ? m.direct : []).map(x => String(x || '').trim()).filter(u => /^https?:\/\//i.test(u) && u.length < 4000).slice(0, 6);
    const poster = /^https?:\/\//i.test(String(m.poster || '')) ? String(m.poster).slice(0, 4000) : '';
    const title = String(m.title || '').replace(/[\x00-\x1f]/g, ' ').trim().slice(0, 300);
    const tags = (Array.isArray(m.tags) ? m.tags : []).map(t => String(t || '').trim()).filter(t => t && t.length <= 60).slice(0, 30);
    const st = { id: 'x' + rid(), state: 'running', pct: 0, stage: '排队中…', title, at: Date.now() };
    linkJobs.set(st.id, st); while (linkJobs.size > 60) linkJobs.delete(linkJobs.keys().next().value);
    L('ext link', direct.length ? 'direct' : 'parse', pageUrl.slice(0, 120));
    (async () => {
      await linkSlot();
      try {
        let P, opt;
        if (direct.length) {
          const site = siteOf(pageUrl);
          P = { site, via: 'ext', url: pageUrl, webpage: pageUrl, title: title || ((SITE_NAME[site] || '网页') + '视频'), uploader: String(m.uploader || '').slice(0, 100), duration: +m.duration || 0, thumbnail: poster, options: [] };
          opt = { id: 'direct', label: '原始', _direct: direct, _referer: /^https?:\/\//i.test(String(m.referer || '')) ? String(m.referer) : pageUrl };
        } else {
          st.stage = '解析视频…';
          const r = await parse(pageUrl); P = parsed.get(r.token); if (!P) throw err('EEXPIRED', '解析结果已过期');
          if (title && (!P.title || /^(视频|video)$/i.test(P.title))) P.title = title;
          if (!P.thumbnail && poster) P.thumbnail = poster;
          opt = P.options[0];
        }
        if (!opt) throw err('ENOFMT', '没找到可下载的视频');
        const lib = getLib(); await checkLib(lib);
        const job = { id: 'j' + rid(), cancelled: false, ext: st.id }; jobs.set(job.id, job); st.job = job.id;
        job.dir = path.join(tmpRoot, job.id); fs.mkdirSync(job.dir, { recursive: true });
        job.onEv = e => {
          if (e.type === 'progress') { st.pct = Math.round((e.pct || 0) * 10) / 10; st.stage = e.stage || st.stage; }
          else if (e.type === 'done') { Object.assign(st, { state: 'done', pct: 100, stage: '已存入素材库', itemId: e.itemId, dup: !!e.dup, name: e.name || P.title }); }
          else if (e.type === 'error') { Object.assign(st, { state: 'error', error: e.error || '下载失败', code: e.code || 'EFAIL', canLogin: !!e.canLogin }); }
          else if (e.type === 'cancelled') { Object.assign(st, { state: 'error', error: '已取消', code: 'ECANCEL' }); }
        };
        st.stage = '准备下载…';
        await runJob(job, P, opt, lib, { folder: String(m.folderId || '') || undefined, tags });
        if (st.state === 'running') Object.assign(st, { state: 'error', error: '下载没有完成', code: 'EFAIL' });
      } catch (e) {
        L('ext link fail', e && e.code, e && e.message);
        Object.assign(st, { state: 'error', error: (e && e.message) || '下载失败', code: (e && e.code) || 'EFAIL', canLogin: !!(e && e.canLogin) });
      } finally { st.doneAt = Date.now(); linkFree(); }
    })();
    return { id: st.id };
  }
  function linkStatus(id) { const st = linkJobs.get(String(id || '')); return st ? Object.assign({}, st) : null; }
  module.exports.api = { startLink, linkStatus };

  const ok = fn => async (_e, ...a) => { try { return { ok: true, data: await fn(...a) }; } catch (e) { return { ok: false, error: e && e.message || String(e), code: e && e.code || 'EFAIL', canLogin: !!(e && e.canLogin), site: e && e.site }; } };
  let lastParseJob = null;
  ipcMain.handle('urldl:parse', ok(text => parse(text, { onJob: id => { lastParseJob = id; } })));
  ipcMain.handle('urldl:cancelParse', ok(() => lastParseJob ? cancel(lastParseJob) : false));
  ipcMain.handle('urldl:download', ok((token, optId, o) => download(token, optId, o)));
  ipcMain.handle('urldl:cancel', ok(id => cancel(id)));
  // Electron 44 起 clipboard.readText 返回 Promise、availableFormats/readBuffer 已删除(见 lib/clip_compat.js),新老 API 都兼容
  async function clipFormats() {
    if (typeof clipboard.availableFormats === 'function') { try { return clipboard.availableFormats() || []; } catch (e) { return []; } }
    if (typeof clipboard.read === 'function') { try { const its = await clipboard.read(); return [].concat(...(its || []).map(i => (i && i.types) || [])); } catch (e) { return []; } }
    return [];
  }
  ipcMain.handle('urldl:clipboard', ok(async () => {
    let t = ''; try { t = await clipboard.readText(); } catch (e) { t = ''; } if (typeof t !== 'string') t = '';
    const fm = await clipFormats();
    return { url: extractUrl(t.slice(0, 4000)), hasImage: fm.some(f => /^image\//i.test(f)) || fm.includes('PNG'), hasFiles: fm.some(f => /FileNameW|text\/uri-list|x-special/i.test(f)) };
  }));
  ipcMain.handle('urldl:login', ok(site => login(site)));
  ipcMain.handle('urldl:logout', ok(() => logout()));
  ipcMain.handle('urldl:info', ok(() => ({ ytdlp: haveYt(), ffmpeg: fs.existsSync(FFMPEG), tmp: tmpRoot })));
  ipcMain.handle('urldl:openUrl', ok(u => { if (/^https?:\/\//.test(String(u))) shell.openExternal(String(u)); return true; }));
  app.on('before-quit', () => { for (const id of [...jobs.keys()]) cancel(id); });
  L('ready', haveYt() ? 'yt-dlp ok' : 'yt-dlp 缺失', YTDLP);
  return { parse, download, cancel, startLink, linkStatus, extractUrl, siteOf, zhError, _jobs: jobs };
}
module.exports = { setup, extractUrl, siteOf, zhError };
