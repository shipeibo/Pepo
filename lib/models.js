'use strict';
/* K.72 (1.5.16) AI 模型按需下载
 * 精简安装包不带大模型;第一次用到某个功能时从「模型源」下载对应文件(进度条、sha256 校验、断点续传、自动重试)。
 * 已经装着模型的电脑(老的完整安装)直接用现有文件,不会重复下载。
 * 模型源(设置 → AI 模型 可改,和更新源一样):
 *   - 共享文件夹 / 本地路径,默认 %USERPROFILE%\Pepo_update\models
 *   - 可选 HTTP(S) 网址(目录结构相同,支持 Range 续传);网址连不上会再试共享文件夹
 * 模型源目录结构(由盒子上的 publish_models.py 生成):
 *   models.json                         {"version":1,"files":[{"p":"aimodels/cnclip/text.onnx","size":..,"sha256":".."}..]}
 *   aimodels/... realesrgan/models/...  文件本体(p 相对 Pepo 安装目录下的 resources\)
 * 下载到 安装目录\resources\<p>(和完整安装的位置一样);先写 <p>.part,校验通过再改名。 */
const fs = require('fs'), fsp = fs.promises, path = require('path'), os = require('os'), crypto = require('crypto'), http = require('http'), https = require('https');

const DEFAULT_SRC = path.join(os.homedir(), 'Pepo_update', 'models');
// 功能 → 需要下载的文件(小文件 vocab / config / .param 仍随安装包)
const GROUPS = {
  cnclip:     { label: '智能搜图 / AI 分类(Chinese-CLIP)', files: ['aimodels/cnclip/text.onnx', 'aimodels/cnclip/visual.onnx'], mb: 718 },
  cut:        { label: '抠图(IS-Net)', files: ['aimodels/isnet-general-use.onnx'], mb: 170 },
  cut_hq:     { label: '高精度抠图(BiRefNet)', files: ['aimodels/birefnet-lite.onnx'], mb: 214 },
  inpaint:    { label: '去除产品(LaMa)', files: ['aimodels/lama_static.onnx'], mb: 196 },
  up_x4plus:  { label: 'AI 放大 · 通用写实 x4plus', files: ['realesrgan/models/realesrgan-x4plus.bin'], mb: 32 },
  up_anime:   { label: 'AI 放大 · 插画 / 动漫', files: ['realesrgan/models/realesrgan-x4plus-anime.bin'], mb: 8.5 },
};
const KIND_GROUP = { segment: 'cut', segment_hq: 'cut_hq', inpaint: 'inpaint' };
const UP_GROUP = { 'realesrgan-x4plus': 'up_x4plus', 'realesrgan-x4plus-anime': 'up_anime' };

function sha256File(f) { return new Promise((res, rej) => { const h = crypto.createHash('sha256'); const s = fs.createReadStream(f, { highWaterMark: 4 << 20 }); s.on('error', rej); s.on('data', d => h.update(d)); s.on('end', () => res(h.digest('hex'))); }); }
const sleep = ms => new Promise(r => setTimeout(r, ms));
const withTimeout = (p, ms, what) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(Object.assign(new Error(what + '超时'), { code: 'ETIMEDOUT' })), ms))]);
const fmtMB = n => (n / 1048576).toFixed(n < 10485760 ? 1 : 0) + ' MB';

function init({ app, ipcMain, log, BrowserWindow, resRoot, cfgDir }) {
  const L = (...a) => { try { log && log('[models]', ...a); } catch (e) { /* */ } };
  const RES = resRoot || process.resourcesPath;
  const CD = cfgDir || path.join(app.getPath('userData'), 'update');
  const cfgF = path.join(CD, 'models.json');
  const readJ = (f, d) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { return d; } };
  const cfg = () => Object.assign({ source: '', url: '' }, readJ(cfgF, {}));
  const saveCfg = c => { try { fs.mkdirSync(CD, { recursive: true }); const t = cfgF + '.tmp'; fs.writeFileSync(t, JSON.stringify(c, null, 1)); fs.renameSync(t, cfgF); } catch (e) { L('save cfg', e.message); } };
  const dest = p => path.join(RES, ...p.split('/'));
  const present = p => { try { return fs.statSync(dest(p)).size > 0; } catch (e) { return false; } };
  const missing = gid => (GROUPS[gid] ? GROUPS[gid].files : []).filter(p => !present(p));
  const sources = () => { const c = cfg(), s = []; if (c.url) s.push({ kind: 'http', base: c.url.replace(/\/+$/, '') + '/' }); s.push({ kind: 'fs', base: c.source || DEFAULT_SRC }); return s; };
  const srcName = s => s.kind === 'http' ? s.base : s.base;

  function bcast(ev) { try { for (const w of BrowserWindow.getAllWindows()) { try { if (!w.isDestroyed()) w.webContents.send('models:progress', ev); } catch (e) { /* */ } } } catch (e) { /* */ } }

  // ---------- 读源 ----------
  function httpReq(url, headers, onRes, timeout) {
    return new Promise((res, rej) => {
      const m = url.startsWith('https:') ? https : http;
      const rq = m.get(url, { headers: headers || {}, timeout: timeout || 20000 }, r => {
        if (r.statusCode >= 300 && r.statusCode < 400 && r.headers.location) { r.resume(); return httpReq(new URL(r.headers.location, url).href, headers, onRes, timeout).then(res, rej); }
        onRes(r, rq).then(res, rej);
      });
      rq.on('timeout', () => rq.destroy(Object.assign(new Error('网络超时'), { code: 'ETIMEDOUT' }))); rq.on('error', rej);
    });
  }
  async function readManifest(s) {
    if (s.kind === 'http') return httpReq(s.base + 'models.json', {}, r => new Promise((res, rej) => { if (r.statusCode !== 200) { r.resume(); return rej(new Error('HTTP ' + r.statusCode)); } const b = []; r.on('data', d => b.push(d)); r.on('end', () => { try { res(JSON.parse(Buffer.concat(b).toString('utf8'))); } catch (e) { rej(new Error('models.json 格式不对')); } }); r.on('error', rej); }), 15000);
    const buf = await withTimeout(fsp.readFile(path.join(s.base, 'models.json')), 15000, '连接模型源');
    return JSON.parse(buf.toString('utf8').replace(/^\uFEFF/, ''));
  }
  let manCache = null;
  async function manifest() {
    if (manCache && Date.now() - manCache.at < 600000) return manCache;
    const errs = [];
    for (const s of sources()) {
      try { const m = await readManifest(s); if (!m || !Array.isArray(m.files)) throw new Error('models.json 格式不对'); manCache = { at: Date.now(), s, files: new Map(m.files.map(f => [String(f.p), f])) }; return manCache; }
      catch (e) { errs.push(srcName(s) + ':' + explain(e)); }
    }
    throw Object.assign(new Error('无法连接 AI 模型源。\n' + errs.join('\n') + '\n请确认共享文件夹 / 网络可以访问,或在 设置 → AI 模型 里修改模型源后重试。'), { code: 'ENOSRC' });
  }
  function explain(e) {
    const c = e && e.code;
    if (c === 'ENOENT') return '找不到(路径不存在或没有 models.json)';
    if (c === 'EACCES' || c === 'EPERM') return '没有访问权限';
    if (c === 'ETIMEDOUT') return '连接超时';
    if (c === 'ENOTFOUND' || c === 'ECONNREFUSED' || c === 'EHOSTUNREACH' || c === 'ENETUNREACH' || c === 'ECONNRESET') return '网络连不上(' + c + ')';
    if (c === 'EBADNAME' || c === 'ENOTCONN' || c === 'EIO') return '共享文件夹不可用(' + c + ')';
    return (e && e.message) || String(e);
  }

  // 拷一个文件到 .part(续传),返回写完后的大小
  function copyPart(s, f, part, startAt, job, onBytes) {
    return new Promise((res, rej) => {
      let ws = null, rs = null, done = false;
      const fin = (err, v) => { if (done) return; done = true; job.abort = null; const close = () => err ? rej(err) : res(v); if (ws) ws.end(close); else close(); };
      const pipe = (stream, append) => {
        rs = stream; ws = fs.createWriteStream(part, { flags: append ? 'a' : 'w' });
        ws.on('error', e => { try { rs.destroy(); } catch (x) { /* */ } fin(e); });
        let n = append ? startAt : 0, lastData = Date.now();
        const stall = setInterval(() => { if (Date.now() - lastData > 60000) { clearInterval(stall); try { rs.destroy(Object.assign(new Error('传输停顿超过 60 秒'), { code: 'ETIMEDOUT' })); } catch (x) { /* */ } } }, 5000);
        rs.on('data', d => { lastData = Date.now(); n += d.length; onBytes(n); if (!ws.write(d)) { rs.pause(); ws.once('drain', () => rs.resume()); } });
        rs.on('error', e => { clearInterval(stall); fin(e); });
        rs.on('end', () => { clearInterval(stall); fin(null, n); });
        job.abort = () => { clearInterval(stall); try { rs.destroy(); } catch (x) { /* */ } fin(Object.assign(new Error('已取消'), { code: 'ECANCEL' })); };
      };
      if (s.kind === 'fs') {
        try { pipe(fs.createReadStream(path.join(s.base, ...f.p.split('/')), { start: startAt, highWaterMark: 4 << 20 }), startAt > 0); } catch (e) { fin(e); }
      } else {
        const url = s.base + f.p.split('/').map(encodeURIComponent).join('/');
        httpReq(url, startAt > 0 ? { Range: 'bytes=' + startAt + '-' } : {}, r => {
          if (r.statusCode === 206 && startAt > 0) { pipe(r, true); return Promise.resolve(); }
          if (r.statusCode === 200) { pipe(r, false); return Promise.resolve(); }
          r.resume(); return Promise.reject(new Error('HTTP ' + r.statusCode));
        }, 30000).catch(fin);
      }
    });
  }

  // ---------- 下载一个功能需要的文件 ----------
  const jobs = new Map();
  function ensure(gid, why) {
    if (!GROUPS[gid]) return Promise.resolve({ ok: false, err: '未知模型:' + gid });
    if (!missing(gid).length) return Promise.resolve({ ok: true, already: true });
    if (jobs.has(gid)) return jobs.get(gid).p;
    const G = GROUPS[gid], job = { cancelled: false, abort: null };
    const ev = o => bcast(Object.assign({ gid, label: G.label }, o));
    job.p = (async () => {
      const t0 = Date.now();
      try {
        ev({ state: 'connecting' });
        let man;
        for (let i = 0; ; i++) { try { man = await manifest(); break; } catch (e) { if (i >= 1 || job.cancelled) throw e; await sleep(1500); } }
        const need = missing(gid).map(p => { const f = man.files.get(p); if (!f || !/^[0-9a-f]{64}$/.test(f.sha256 || '') || !(f.size > 0)) throw new Error('模型源 ' + srcName(man.s) + ' 里没有 ' + p + '(或 models.json 缺少校验值)'); return f; });
        const total = need.reduce((a, f) => a + f.size, 0); let base = 0;
        try { const st = await fsp.statfs(RES); const free = st.bavail * st.bsize; if (free < total + 200e6) throw Object.assign(new Error('磁盘空间不足:需要约 ' + fmtMB(total) + ',' + RES + ' 所在磁盘只剩 ' + fmtMB(free)), { code: 'ENOSPC' }); } catch (e) { if (e.code === 'ENOSPC') throw e; }
        L('download', gid, why || '', need.length, 'files', total, 'bytes from', srcName(man.s));
        let lastEv = 0, spd = { t: Date.now(), b: 0, v: 0 };
        for (const f of need) {
          const d = dest(f.p), part = d + '.part';
          fs.mkdirSync(path.dirname(d), { recursive: true });
          for (let attempt = 1; ; attempt++) {
            if (job.cancelled) throw Object.assign(new Error('已取消'), { code: 'ECANCEL' });
            let have = 0; try { have = fs.statSync(part).size; } catch (e) { /* */ }
            if (have > f.size) { try { fs.unlinkSync(part); } catch (e) { /* */ } have = 0; }
            try {
              if (have < f.size) {
                if (have) L('resume', f.p, 'at', have);
                await copyPart(man.s, f, part, have, job, n => {
                  const now = Date.now(), got = base + n;
                  if (now - spd.t >= 1000) { spd.v = (got - spd.b) / ((now - spd.t) / 1000); spd.t = now; spd.b = got; }
                  if (now - lastEv >= 250) { lastEv = now; ev({ state: 'downloading', file: path.basename(f.p), got, total, speed: Math.round(spd.v) }); }
                });
              }
              const sz = fs.statSync(part).size;
              if (sz !== f.size) throw Object.assign(new Error('大小不对(' + sz + ' / ' + f.size + ')'), { code: 'ESHORT' });
              ev({ state: 'verifying', file: path.basename(f.p), got: base + f.size, total });
              const h = await sha256File(part);
              if (h !== f.sha256) { try { fs.unlinkSync(part); } catch (e) { /* */ } throw Object.assign(new Error('sha256 校验失败,已删除重下'), { code: 'EHASH' }); }
              try { fs.unlinkSync(d); } catch (e) { /* */ }
              fs.renameSync(part, d);
              break;
            } catch (e) {
              if (e.code === 'ECANCEL' || job.cancelled) throw Object.assign(new Error('已取消'), { code: 'ECANCEL' });
              if (e.code === 'ENOSPC') throw Object.assign(new Error('磁盘空间不足'), { code: 'ENOSPC' });
              L('attempt', attempt, f.p, e.code || '', e.message);
              if (attempt >= 4) throw new Error('下载 ' + path.basename(f.p) + ' 失败(已重试 3 次):' + explain(e));
              ev({ state: 'retry', file: path.basename(f.p), got: base, total, attempt, err: explain(e) });
              await sleep([0, 1000, 3000, 6000][attempt]);
              if (e.code === 'ENOENT' || e.code === 'ETIMEDOUT' || /HTTP 5/.test(e.message)) manCache = null;
            }
          }
          base += f.size;
        }
        ev({ state: 'done', got: total, total, ms: Date.now() - t0 });
        L('done', gid, total, 'bytes', (Date.now() - t0) + 'ms');
        return { ok: true, bytes: total, ms: Date.now() - t0 };
      } catch (e) {
        const cancelled = e.code === 'ECANCEL';
        const msg = cancelled ? '已取消下载 ' + G.label + ' 模型(下次使用时会从断点继续)' : '下载 ' + G.label + ' 模型失败:' + e.message;
        L(cancelled ? 'cancelled' : 'failed', gid, e.message);
        ev({ state: cancelled ? 'cancelled' : 'error', err: msg });
        return { ok: false, err: msg, code: e.code || 'EFAIL', cancelled };
      } finally { jobs.delete(gid); }
    })();
    jobs.set(gid, job);
    return job.p;
  }
  function cancel(gid) { for (const [k, j] of jobs) if (!gid || k === gid) { j.cancelled = true; try { j.abort && j.abort(); } catch (e) { /* */ } } return true; }
  function status() {
    const c = cfg();
    return { source: c.source, url: c.url, defaultSource: DEFAULT_SRC, dir: RES,
      groups: Object.keys(GROUPS).map(id => { const m = missing(id); return { id, label: GROUPS[id].label, installed: !m.length, missing: m.length, mb: GROUPS[id].mb, busy: jobs.has(id) }; }) };
  }

  ipcMain.handle('models:status', () => status());
  ipcMain.handle('models:ensure', (e, gid) => ensure(String(gid || ''), 'user'));
  ipcMain.handle('models:cancel', (e, gid) => cancel(gid ? String(gid) : null));
  ipcMain.handle('models:setCfg', (e, o) => {
    const c = cfg(); o = o || {};
    if (typeof o.source === 'string') c.source = o.source.trim().slice(0, 500);
    if (typeof o.url === 'string') { const u = o.url.trim(); if (!u || /^https?:\/\//i.test(u)) c.url = u.slice(0, 500); }
    saveCfg(c); manCache = null; return status();
  });
  ipcMain.handle('models:test', async () => { manCache = null; try { const m = await manifest(); return { ok: true, source: srcName(m.s), files: m.files.size }; } catch (e) { return { ok: false, err: e.message }; } });
  const api = { ensure, cancel, status, missing, present, GROUPS, KIND_GROUP, UP_GROUP };
  INST = api;
  L('init', 'res=' + RES, 'src=' + (cfg().url || cfg().source || DEFAULT_SRC), 'missing=' + (Object.keys(GROUPS).filter(g => missing(g).length).join(',') || 'none'));
  return api;
}
let INST = null;
module.exports = { init, get: () => INST, GROUPS, KIND_GROUP, UP_GROUP, DEFAULT_SRC };
