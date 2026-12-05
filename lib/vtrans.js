'use strict';
/* K.71 视频兼容:浏览器内核放不了的视频(avi / wmv / flv / mpg / 3gp / ts,以及 MPEG-4 Part 2、DivX、MJPEG、ProRes、HEVC、WMV 等编码)
   用自带的 bin/pepo_ffmpeg.exe 转成 H.264/AAC 的 mp4(已经是 H.264 的只换封装,几乎瞬间),缓存在 userData/vcache,再播放。
   只读源文件;缓存按 路径+大小+修改时间 命名,超过 5 GB 删最久没用的。 */
const fs = require('fs'), path = require('path'), crypto = require('crypto'), { spawn } = require('child_process'), { pathToFileURL } = require('url');
const CAP = 5 * 1024 * 1024 * 1024;
function setup({ ipcMain, app, log }) {
  const L = (...a) => { try { log('[vtrans]', ...a); } catch (e) { /* */ } };
  const exe = process.env.PEPO_FFMPEG || path.join(app.getAppPath(), 'bin', process.platform === 'win32' ? 'pepo_ffmpeg.exe' : 'pepo_ffmpeg');
  const dir = process.env.PEPO_VCACHE || path.join(app.getPath('userData'), 'vcache');
  const have = () => { try { return fs.statSync(exe).isFile(); } catch (e) { return false; } };
  const jobs = new Map();
  /* 1.5.19 边转边播:本机 127.0.0.1 小服务把"还在增长"的碎片化 mp4 持续吐给 <video>,直到转码结束;不监听外网 */
  const live = new Map();   // token -> { file, done:boolean }
  let srv = null, srvPort = 0;
  function ensureSrv() {
    if (srv) return srvPort ? Promise.resolve(srvPort) : srv.__p;
    const http = require('http');
    srv = http.createServer((req, res) => {
      const m = /^\/vt\/([0-9a-f]{32})\.mp4/.exec(req.url || ''); const j = m && live.get(m[1]);
      if (!j) { res.writeHead(404); res.end(); return; }
      res.writeHead(200, { 'Content-Type': 'video/mp4', 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*' });
      let pos = 0, fd = null, closed = false, timer = null; const buf = Buffer.allocUnsafe(1 << 20);
      const end = () => { if (closed) return; closed = true; clearTimeout(timer); try { if (fd != null) fs.closeSync(fd); } catch (e) { /* */ } try { res.end(); } catch (e) { /* */ } };
      req.on('close', end);
      const pump = () => {
        if (closed) return;
        try {
          if (fd == null) fd = fs.openSync(j.file, 'r');
          let n = 0; do { n = fs.readSync(fd, buf, 0, buf.length, pos); if (n > 0) { pos += n; if (!res.write(Buffer.from(buf.subarray(0, n)))) { res.once('drain', pump); return; } } } while (n > 0);
        } catch (e) { if (j.done) return end(); }
        if (j.done) { try { if (fd != null && fs.fstatSync(fd).size > pos) return setImmediate(pump); } catch (e) { /* */ } return end(); }
        timer = setTimeout(pump, 120);
      };
      pump();
    });
    srv.__p = new Promise(r => srv.listen(0, '127.0.0.1', () => { srvPort = srv.address().port; r(srvPort); }));
    try { srv.unref(); } catch (e) { /* */ }
    return srv.__p;
  }
  const keyOf = (f, st) => crypto.createHash('sha1').update(path.resolve(f).toLowerCase() + '|' + st.size + '|' + Math.round(st.mtimeMs)).digest('hex').slice(0, 24);
  function run(args, onLine, signal) {
    return new Promise((res) => {
      const p = spawn(exe, ['-hide_banner', '-nostdin', ...args], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      let err = ''; let buf = '';
      p.stdout.on('data', d => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { const l = buf.slice(0, i).trim(); buf = buf.slice(i + 1); onLine && onLine(l); } });
      p.stderr.on('data', d => { err += d; if (err.length > 200000) err = err.slice(-100000); });
      const kill = () => { try { p.kill(); } catch (e) { /* */ } }; if (signal) signal.addEventListener('abort', kill, { once: true });
      p.on('error', e => res({ code: -1, err: String(e.message) })); p.on('close', code => res({ code, err }));
    });
  }
  async function probe(f) {
    const r = await run(['-i', f]); const s = r.err || '';
    const dm = /Duration: (\d+):(\d+):(\d+(?:\.\d+)?)/.exec(s); const dur = dm ? (+dm[1]) * 3600 + (+dm[2]) * 60 + (+dm[3]) : 0;
    const vm = /Stream #\d+:\d+[^:]*: Video: ([a-z0-9_]+)([^\n]*)/.exec(s); const am = /Stream #\d+:\d+[^:]*: Audio: ([a-z0-9_]+)/.exec(s);
    const wh = vm && /, (\d{2,5})x(\d{2,5})/.exec(vm[2]);
    return { dur, v: vm ? vm[1] : null, a: am ? am[1] : null, w: wh ? +wh[1] : 0, h: wh ? +wh[2] : 0, pix: vm && /yuv420p(?![0-9])/.test(vm[2]) ? 'yuv420p' : (vm ? 'other' : null) };
  }
  function prune() {
    try { const fl = fs.readdirSync(dir).filter(n => /\.(mp4|jpg)$/.test(n)).map(n => { const p = path.join(dir, n); const st = fs.statSync(p); return { p, s: st.size, t: st.atimeMs > st.mtimeMs ? st.atimeMs : st.mtimeMs }; }).sort((a, b) => b.t - a.t);
      let tot = 0; for (const f of fl) { tot += f.s; if (tot > CAP) { try { fs.unlinkSync(f.p); } catch (e) { /* */ } } } } catch (e) { /* */ }
  }
  async function prepare(f, emit) {
    if (!have()) throw new Error('缺少视频转换组件 pepo_ffmpeg.exe');
    const st = fs.statSync(f); const k = keyOf(f, st); fs.mkdirSync(dir, { recursive: true }); const out = path.join(dir, k + '.mp4');
    if (fs.existsSync(out)) { const now = new Date(); try { fs.utimesSync(out, now, now); } catch (e) { /* */ } return { file: out, url: pathToFileURL(out).href, cached: true, ms: 0 }; }
    if (jobs.has(k)) return jobs.get(k).p;
    const ac = new AbortController(); const t0 = Date.now();
    const p = (async () => {
      const pr = await probe(f); if (!pr.v) throw new Error('这个文件里没有视频画面(或已损坏)');
      const remux = pr.v === 'h264' && pr.pix === 'yuv420p'; const aCopy = pr.a === 'aac' || pr.a === 'mp3';
      // K.75 / 1.5.19:转码用碎片化 mp4,前几秒写完就能边转边播;结束后再整理成普通 faststart 进缓存
      const stream = !remux && process.env.PEPO_VT_STREAM !== '0';
      const tmp = out + (stream ? '.stream.mp4' : '.part.mp4');
      try { fs.unlinkSync(tmp); } catch (e) { /* */ }
      const args = ['-y', '-i', f, '-map', '0:v:0', '-map', '0:a:0?', '-sn', '-dn', '-map_metadata', '-1'];
      if (remux) args.push('-c:v', 'copy'); else args.push('-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-pix_fmt', 'yuv420p', '-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2,setsar=1', '-threads', '0', '-g', '48', '-keyint_min', '48', '-sc_threshold', '0');
      if (pr.a) { if (remux && aCopy) args.push('-c:a', 'copy'); else args.push('-c:a', 'aac', '-b:a', '160k', '-ac', '2'); }
      if (stream) args.push('-movflags', 'frag_keyframe+empty_moov+default_base_moof+delay_moov', '-f', 'mp4', '-progress', 'pipe:1', '-nostats', tmp);
      else args.push('-movflags', '+faststart', '-f', 'mp4', '-progress', 'pipe:1', '-nostats', tmp);
      let last = 0, readySent = false, tok = null; emit && emit({ pct: 0, remux, stream: !!stream, codec: pr.v, dur: pr.dur });
      if (stream) { tok = crypto.randomBytes(16).toString('hex'); live.set(tok, { file: tmp, done: false }); try { await ensureSrv(); } catch (e) { live.delete(tok); tok = null; } }
      const liveDone = () => { if (!tok) return; const j = live.get(tok); if (j) j.done = true; const t = tok; setTimeout(() => live.delete(t), 120000); };
      const maybeReady = () => {
        if (readySent || !stream || !emit || !tok) return;
        try {
          const sz = fs.statSync(tmp).size;
          if (sz > 256 * 1024 || (pr.dur > 0 && last >= Math.max(3, Math.min(8, Math.round(100 * 2 / Math.max(1, pr.dur)))))) {
            readySent = true;
            emit({ pct: last, remux, stream: true, ready: true, readyUrl: 'http://127.0.0.1:' + srvPort + '/vt/' + tok + '.mp4', codec: pr.v, dur: pr.dur, w: pr.w, h: pr.h });
          }
        } catch (e) { /* */ }
      };
      const r = await run(args, l => {
        const m = /^out_time_(?:us|ms)=(\d+)/.exec(l);
        if (m && pr.dur > 0) {
          const pct = Math.min(99, Math.round(+m[1] / 1e6 / pr.dur * 100));
          if (pct !== last) { last = pct; emit && emit({ pct, remux, stream: !!stream, codec: pr.v }); maybeReady(); }
        } else if (/^progress=continue/.test(l)) maybeReady();
      }, ac.signal);
      liveDone();
      if (ac.signal.aborted) { try { fs.unlinkSync(tmp); } catch (e) { /* */ } throw new Error('已取消'); }
      if (r.code !== 0) { try { fs.unlinkSync(tmp); } catch (e) { /* */ } L('fail', path.extname(f), pr.v, pr.a, (r.err || '').split('\n').filter(Boolean).slice(-3).join(' | ')); throw new Error('视频转换失败(' + pr.v + ')'); }
      if (stream) {
        const finalTmp = out + '.part.mp4';
        const rr = await run(['-y', '-i', tmp, '-c', 'copy', '-movflags', '+faststart', '-f', 'mp4', finalTmp], null, ac.signal);
        const delTmp = () => { try { fs.unlinkSync(tmp); } catch (e) { setTimeout(() => { try { fs.unlinkSync(tmp); } catch (x) { /* */ } }, 60000); } };
        if (rr.code === 0 && fs.existsSync(finalTmp)) { try { fs.renameSync(finalTmp, out); } catch (e) { fs.copyFileSync(finalTmp, out); try { fs.unlinkSync(finalTmp); } catch (x) {} } }
        else { try { if (fs.existsSync(tmp)) fs.copyFileSync(tmp, out); } catch (e) { /* */ } L('stream finalize fail', ((rr && rr.err) || '').split('\n').filter(Boolean).slice(-2).join(' | ')); }
        delTmp();
      } else fs.renameSync(tmp, out);
      prune();
      L('ok', path.extname(f), pr.v + '/' + pr.a, remux ? 'remux' : (stream ? 'stream' : 'transcode'), Date.now() - t0, 'ms', st.size, '→', fs.statSync(out).size);
      emit && emit({ pct: 100, remux, stream: !!stream, codec: pr.v });
      return { file: out, url: pathToFileURL(out).href, cached: false, remux, stream: !!stream, codec: pr.v, audio: pr.a, ms: Date.now() - t0, w: pr.w, h: pr.h, dur: pr.dur };
    })();
    jobs.set(k, { p, ac }); try { return await p; } finally { jobs.delete(k); }
  }
  async function poster(f) {
    if (!have()) throw new Error('缺少视频转换组件');
    const st = fs.statSync(f); const k = keyOf(f, st); fs.mkdirSync(dir, { recursive: true }); const out = path.join(dir, k + '.jpg');
    const pr = await probe(f);
    if (!fs.existsSync(out)) {
      const t = pr.dur > 3 ? Math.min(pr.dur * 0.1, 2) : 0;
      const tail = ['-frames:v', '1', '-vf', 'scale=480:-2,format=yuvj420p', '-q:v', '4', '-f', 'image2', '-c:v', 'mjpeg', out + '.part.jpg'];
      let r = await run(['-y', '-ss', String(t), '-i', f, ...tail]);            // 快:先按输入定位
      if (r.code !== 0 || !fs.existsSync(out + '.part.jpg')) r = await run(['-y', '-i', f, '-ss', String(t), ...tail]);   // ts / mpg 等定位落在 GOP 中间时:解码到该时间再取
      if (r.code === 0 && !fs.existsSync(out + '.part.jpg')) r.code = 1;
      if (r.code !== 0) { try { fs.unlinkSync(out + '.part.jpg'); } catch (e) { /* */ } throw new Error('取不到海报帧'); }
      fs.renameSync(out + '.part.jpg', out);
    }
    return { url: pathToFileURL(out).href, dur: pr.dur, w: pr.w, h: pr.h, codec: pr.v };
  }
  const wrap = fn => async (...a) => { try { return { ok: true, data: await fn(...a) }; } catch (e) { return { ok: false, message: e && e.message || String(e) }; } };
  ipcMain.handle('vt:available', () => have());
  ipcMain.handle('vt:prepare', wrap((e, f) => prepare(String(f), ev => { try { if (!e.sender.isDestroyed()) e.sender.send('vt:progress', Object.assign({ path: f }, ev)); } catch (x) { /* */ } })));
  ipcMain.handle('vt:poster', wrap((e, f) => poster(String(f))));
  ipcMain.handle('vt:cancel', (e, f) => { try { const st = fs.statSync(f); const j = jobs.get(keyOf(f, st)); if (j) { j.ac.abort(); return true; } } catch (x) { /* */ } return false; });
  return { prepare, poster, probe, have };
}
module.exports = { setup };
