'use strict';
/* K.79 / 1.5.23 Pepo 工具箱(主进程):视频转换 / 压缩 / 改尺寸 / 裁剪 / 剪辑 / 转 GIF / 提取音频 / 合并,结果写盘。
   - 只用自带的 bin/pepo_ffmpeg.exe(libx264 + aac)和 sharp(GIF 合成),不新增依赖
   - 结果一律另存为新文件(不重名、不覆盖、不写回源文件);源文件在 Eagle(.library)/ Pepo(.pepolib)素材库里时,
     输出改到库外的「图片\Pepo 转换」,用户手动选的输出目录也不能在素材库里 */
const fs = require('fs'), path = require('path'), os = require('os'), { spawn } = require('child_process');
function setup(ipcMain, ctx) {
  const { app, dialog, shell, getWin, log } = ctx;
  const L = (...a) => { try { log('[pepotool]', ...a); } catch (e) { /* */ } };
  const exe = process.env.PEPO_FFMPEG || path.join(app.getAppPath(), 'bin', process.platform === 'win32' ? 'pepo_ffmpeg.exe' : 'pepo_ffmpeg');
  const haveFF = () => { try { return fs.statSync(exe).isFile(); } catch (e) { return false; } };
  const jobs = new Map();   // id -> AbortController
  const win32 = process.platform === 'win32';
  const norm = p => { const r = path.resolve(String(p || '')); return win32 ? r.toLowerCase() : r; };
  /* ---------- 输出位置 ---------- */
  function libRoot(p) {   // 位于 Eagle / Pepo 素材库里 → 返回库目录
    let d = path.resolve(String(p || ''));
    for (let i = 0; i < 64; i++) {
      if (/\.(library|pepolib)$/i.test(path.basename(d))) return d;
      const up = path.dirname(d); if (up === d) break; d = up;
    }
    return null;
  }
  function defaultOut() {
    const d = process.env.PEPO_TOOL_DEFAULT_OUT || path.join((() => { try { return app.getPath('pictures'); } catch (e) { return os.homedir(); } })(), 'Pepo 转换');
    fs.mkdirSync(d, { recursive: true }); return d;
  }
  function outDirFor(src, dir) {
    if (dir) {
      dir = path.resolve(String(dir));
      if (libRoot(dir)) throw new Error('不能输出到素材库(' + path.basename(libRoot(dir)) + ')里,请换一个文件夹');
      fs.mkdirSync(dir, { recursive: true }); return { dir, redirected: false };
    }
    if (src && libRoot(src)) return { dir: defaultOut(), redirected: true, lib: path.basename(libRoot(src)) };
    if (src) return { dir: path.dirname(path.resolve(String(src))), redirected: false };
    return { dir: defaultOut(), redirected: false };
  }
  const safeName = s => String(s || '').replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').replace(/[. ]+$/, '').slice(0, 150) || 'untitled';
  function uniqueOut(dir, stem, ext, src) {
    stem = safeName(stem); ext = String(ext || '').replace(/^\./, '').toLowerCase();
    for (let i = 0; i < 10000; i++) {
      const p = path.join(dir, stem + (i ? ' (' + (i + 1) + ')' : '') + (ext ? '.' + ext : ''));
      if (src && norm(p) === norm(src)) continue;
      if (!fs.existsSync(p) && !fs.existsSync(p + '.pt-part')) return p;
    }
    throw new Error('找不到可用的文件名');
  }
  function plan(o) {   // {src, dir, stem?, suffix, ext}
    const src = o.src ? path.resolve(String(o.src)) : null;
    const od = outDirFor(src, o.dir);
    const stem = (o.stem != null ? String(o.stem) : (src ? path.basename(src, path.extname(src)) : 'Pepo')) + String(o.suffix || '');
    const out = uniqueOut(od.dir, stem, o.ext, src);
    return Object.assign({ out, tmp: out + '.pt-part' }, od);
  }
  function finish(tmp, out, srcs) {
    for (const s of [].concat(srcs || [])) if (s && norm(s) === norm(out)) throw new Error('拒绝覆盖源文件');
    if (fs.existsSync(out)) throw new Error('目标已存在');
    fs.renameSync(tmp, out); return fs.statSync(out).size;
  }
  /* ---------- ffmpeg ---------- */
  function run(args, onLine, signal) {
    return new Promise((res) => {
      const p = spawn(exe, ['-hide_banner', '-nostdin', ...args], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      let err = '', buf = '';
      p.stdout.on('data', d => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { const l = buf.slice(0, i).trim(); buf = buf.slice(i + 1); onLine && onLine(l); } });
      p.stderr.on('data', d => { err += d; if (err.length > 200000) err = err.slice(-100000); });
      const kill = () => { try { p.kill(); } catch (e) { /* */ } }; if (signal) { if (signal.aborted) kill(); else signal.addEventListener('abort', kill, { once: true }); }
      p.on('error', e => res({ code: -1, err: String(e.message) })); p.on('close', code => res({ code, err }));
    });
  }
  async function probe(f) {
    const r = await run(['-i', String(f)]); const s = r.err || '';
    const dm = /Duration: (\d+):(\d+):(\d+(?:\.\d+)?)/.exec(s); const dur = dm ? (+dm[1]) * 3600 + (+dm[2]) * 60 + (+dm[3]) : 0;
    const vm = /Stream #\d+:\d+[^:]*: Video: ([a-z0-9_]+)([^\n]*)/.exec(s); const am = /Stream #\d+:\d+[^:]*: Audio: ([a-z0-9_]+)([^\n]*)/.exec(s);
    const wh = vm && /, (\d{2,5})x(\d{2,5})/.exec(vm[2]); const fr = vm && /, ([\d.]+) fps/.exec(vm[2]);
    let rot = 0; const rm = /rotate\s*:\s*(-?\d+)/.exec(s) || /rotation of (-?[\d.]+) degrees/.exec(s); if (rm) rot = ((Math.round(+rm[1]) % 360) + 360) % 360;
    let w = wh ? +wh[1] : 0, h = wh ? +wh[2] : 0; if (rot === 90 || rot === 270) [w, h] = [h, w];
    return { dur, v: vm ? vm[1] : null, a: am ? am[1] : null, w, h, fps: fr ? +fr[1] : 0, pix: vm && /yuv420p(?![0-9])/.test(vm[2]) ? 'yuv420p' : (vm ? 'other' : null), size: (() => { try { return fs.statSync(f).size; } catch (e) { return 0; } })() };
  }
  const num = (v, lo, hi, d) => { v = +v; return Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : d; };
  const even = v => Math.max(2, Math.round(v / 2) * 2);
  // 画面处理链:裁剪 → 缩放(fit / cover / pad / long / width)→ 偶数尺寸
  function vfChain(o, pr) {
    const f = []; let W = pr.w || 0, H = pr.h || 0;
    const c = o.crop;
    if (c && c.ratio && W && H) {
      const [rw, rh] = String(c.ratio).split(':').map(Number);
      if (rw > 0 && rh > 0) { let cw = W, ch = Math.round(W * rh / rw); if (ch > H) { ch = H; cw = Math.round(H * rw / rh); } cw = even(cw); ch = even(ch); f.push(`crop=${cw}:${ch}:${Math.floor((W - cw) / 2)}:${Math.floor((H - ch) / 2)}`); W = cw; H = ch; }
    } else if (c && c.w && c.h) { const cw = even(num(c.w, 2, 16384, W)), ch = even(num(c.h, 2, 16384, H)); f.push(`crop=${cw}:${ch}:${Math.round(num(c.x, 0, 16384, 0))}:${Math.round(num(c.y, 0, 16384, 0))}`); W = cw; H = ch; }
    const s = o.scale;
    if (s && s.long && W && H) { const k = Math.min(1, num(s.long, 16, 8192, 1920) / Math.max(W, H)); if (k < 1) { W = even(W * k); H = even(H * k); f.push(`scale=${W}:${H}:flags=lanczos`); } }
    else if (s && s.maxH && W && H) { if (H > s.maxH || W > s.maxH * 16 / 9 * 1.0001) { const k = Math.min(num(s.maxH, 16, 8192, 1080) / Math.min(W, H), 1); if (k < 1) { W = even(W * k); H = even(H * k); f.push(`scale=${W}:${H}:flags=lanczos`); } } }
    else if (s && s.width && W && H) { const tw = even(num(s.width, 16, 8192, W)); const th = even(H * tw / W); f.push(`scale=${tw}:${th}:flags=lanczos`); W = tw; H = th; }
    else if (s && s.w && s.h) {
      const tw = even(num(s.w, 16, 8192, 1080)), th = even(num(s.h, 16, 8192, 1920));
      if (s.mode === 'cover') f.push(`scale=${tw}:${th}:force_original_aspect_ratio=increase:flags=lanczos`, `crop=${tw}:${th}`);
      else if (s.mode === 'stretch') f.push(`scale=${tw}:${th}:flags=lanczos`);
      else f.push(`scale=${tw}:${th}:force_original_aspect_ratio=decrease:flags=lanczos`, `pad=${tw}:${th}:(ow-iw)/2:(oh-ih)/2:color=${/^#?[0-9a-f]{6}$/i.test(s.bg || '') ? '0x' + s.bg.replace('#', '') : 'black'}`);
      W = tw; H = th;
    }
    if (!f.length || W % 2 || H % 2) f.push('scale=trunc(iw/2)*2:trunc(ih/2)*2');
    f.push('setsar=1');
    return { vf: f.join(','), W, H };
  }
  function trimArgs(o, pr) {
    const t = o.trim; if (!t) return { pre: [], dur: pr.dur };
    const st = num(t.start, 0, 1e7, 0); const en = t.end != null && t.end !== '' ? num(t.end, 0, 1e7, pr.dur) : pr.dur;
    if (en && en <= st) throw new Error('结束时间必须晚于开始时间');
    const pre = []; if (st > 0) pre.push('-ss', st.toFixed(3)); if (en && (!pr.dur || en < pr.dur - 0.01)) pre.push('-t', (en - st).toFixed(3));
    return { pre, dur: Math.max(0.1, (en || pr.dur) - st) };
  }
  function progressOf(dur, emit) {
    let last = -1;
    return l => { const m = /^out_time_(?:us|ms)=(\d+)/.exec(l); if (m && dur > 0) { const p = Math.min(0.99, +m[1] / 1e6 / dur); if (p - last >= 0.01) { last = p; emit(p); } } };
  }
  const tail = r => (r.err || '').split('\n').map(s => s.trim()).filter(Boolean).slice(-2).join(' | ');
  async function videoJob(o, emit, signal) {
    if (!haveFF()) throw new Error('缺少视频组件 pepo_ffmpeg.exe');
    const src = path.resolve(String(o.src)); if (!fs.existsSync(src)) throw new Error('源文件不存在');
    const pr = await probe(src); if (!pr.v && o.fmt !== 'm4a') throw new Error('文件里没有视频画面(或格式不支持)');
    const fmt = o.fmt === 'gif' ? 'gif' : o.fmt === 'm4a' ? 'm4a' : 'mp4';
    const pl = plan({ src, dir: o.dir, suffix: o.suffix || '', ext: fmt });
    const tr = trimArgs(o, pr); const prog = progressOf(tr.dur, p => emit({ pct: fmt === 'gif' ? p * 0.7 : p }));
    try { fs.unlinkSync(pl.tmp); } catch (e) { /* */ }
    if (fmt === 'm4a') {
      if (!pr.a) throw new Error('这个视频没有声音');
      const copy = pr.a === 'aac' && !o.trim;
      const r = await run(['-y', ...tr.pre, '-i', src, '-vn', '-sn', '-dn', '-map', '0:a:0', '-map_metadata', '-1', ...(copy ? ['-c:a', 'copy'] : ['-c:a', 'aac', '-b:a', String(num(o.abr, 32, 320, 192)) + 'k']), '-movflags', '+faststart', '-f', 'mp4', '-progress', 'pipe:1', '-nostats', pl.tmp], prog, signal);
      if (signal.aborted) throw new Error('已取消'); if (r.code !== 0) throw new Error('提取音频失败:' + tail(r));
      return { out: pl.out, size: finish(pl.tmp, pl.out, [src]), srcSize: pr.size, redirected: pl.redirected, dur: tr.dur, copy };
    }
    if (fmt === 'gif') return gifJob(src, pr, o, pl, tr, prog, emit, signal);
    const ch = vfChain(o, pr);
    const plain = !o.crop && !o.scale && !o.trim && !o.enc;
    const canCopy = (plain && pr.v === 'h264' && pr.pix === 'yuv420p' && (!pr.a || pr.a === 'aac')) || (o.strip && ['h264', 'hevc'].includes(pr.v) && (!pr.a || ['aac', 'mp3'].includes(pr.a)));
    const crf = String(Math.round(num(o.enc && o.enc.crf, 14, 40, 20)));
    const preset = ['ultrafast', 'superfast', 'veryfast', 'faster', 'fast', 'medium', 'slow'].includes(o.enc && o.enc.preset) ? o.enc.preset : 'veryfast';
    const args = ['-y', ...tr.pre, '-i', src, '-map', '0:v:0', '-map', '0:a:0?', '-sn', '-dn', '-map_metadata', '-1'];
    if (canCopy) { args.push('-c', 'copy'); if (pr.v === 'hevc') args.push('-tag:v', 'hvc1'); }
    else {
      args.push('-c:v', 'libx264', '-preset', preset, '-crf', crf, '-pix_fmt', 'yuv420p', '-vf', ch.vf);
      if (o.fps) args.push('-r', String(num(o.fps, 1, 120, 30)));
      if (pr.a) { if (o.mute) args.push('-an'); else args.push('-c:a', 'aac', '-b:a', String(num(o.enc && o.enc.abr, 32, 320, 160)) + 'k', '-ac', '2'); }
    }
    args.push('-movflags', '+faststart', '-f', 'mp4', '-progress', 'pipe:1', '-nostats', pl.tmp);
    const r = await run(args, prog, signal);
    if (signal.aborted) { try { fs.unlinkSync(pl.tmp); } catch (e) { /* */ } throw new Error('已取消'); }
    if (r.code !== 0) { try { fs.unlinkSync(pl.tmp); } catch (e) { /* */ } L('video fail', pr.v, tail(r)); throw new Error('视频处理失败:' + tail(r)); }
    const size = finish(pl.tmp, pl.out, [src]);
    if (o.dropIfBigger && size >= pr.size) { try { fs.unlinkSync(pl.out); } catch (e) { /* */ } return { out: null, notSmaller: true, size, srcSize: pr.size }; }
    return { out: pl.out, size, srcSize: pr.size, redirected: pl.redirected, w: canCopy ? pr.w : ch.W, h: canCopy ? pr.h : ch.H, dur: tr.dur, copy: canCopy };
  }
  async function gifJob(src, pr, o, pl, tr, prog, emit, signal) {
    const fps = Math.round(num(o.fps, 4, 30, 12)); const width = Math.round(num(o.gifWidth, 120, 1280, 480));
    const maxDur = 30; if (tr.dur > maxDur + 0.5) throw new Error('GIF 最长 ' + maxDur + ' 秒,请先用「剪辑」设定区间');
    const td = fs.mkdtempSync(path.join(os.tmpdir(), 'pepo-gif-'));
    try {
      let vf = vfChain(Object.assign({}, o, { scale: { width } }), pr).vf; vf = 'fps=' + fps + ',' + vf;
      const r = await run(['-y', ...tr.pre, '-i', src, '-an', '-vf', vf + ',format=yuvj420p', '-c:v', 'mjpeg', '-q:v', '2', '-f', 'image2', '-progress', 'pipe:1', '-nostats', path.join(td, 'f%05d.jpg')], prog, signal);
      if (signal.aborted) throw new Error('已取消'); if (r.code !== 0) throw new Error('取帧失败:' + tail(r));
      const frames = fs.readdirSync(td).filter(n => /\.jpg$/.test(n)).sort().map(n => path.join(td, n));
      if (!frames.length) throw new Error('没有取到画面');
      const sharp = require('./util').dep('sharp');
      emit({ pct: 0.75 });
      const bufs = frames.map(f => fs.readFileSync(f));
      await sharp(bufs, { join: { animated: true } }).gif({ delay: Math.round(1000 / fps), loop: 0, effort: 7, colours: Math.round(num(o.colours, 16, 256, 256)), dither: 0.8 }).toFile(pl.tmp);
      if (signal.aborted) throw new Error('已取消');
      return { out: pl.out, size: finish(pl.tmp, pl.out, [src]), srcSize: pr.size, redirected: pl.redirected, frames: frames.length, fps, w: width };
    } catch (e) { try { fs.unlinkSync(pl.tmp); } catch (x) { /* */ } throw e; }
    finally { try { fs.rmSync(td, { recursive: true, force: true }); } catch (e) { /* */ } }
  }
  // 合并视频:先把每段统一成同尺寸 / 30fps / 同编码参数的 mp4(临时目录),再用 mp4cat 无损头尾相接
  async function mergeVideos(o, emit, signal) {
    if (!haveFF()) throw new Error('缺少视频组件 pepo_ffmpeg.exe');
    const srcs = [].concat(o.srcs || []).map(s => path.resolve(String(s))); if (srcs.length < 2) throw new Error('至少选择两段视频');
    const prs = []; for (const s of srcs) { const p = await probe(s); if (!p.v) throw new Error(path.basename(s) + ' 没有视频画面'); prs.push(p); }
    let W = o.w ? even(num(o.w, 16, 4096, 1920)) : even(prs[0].w), H = o.h ? even(num(o.h, 16, 4096, 1080)) : even(prs[0].h);
    const k = Math.min(1, 1920 / Math.max(W, H)); if (k < 1 && !o.w) { W = even(W * k); H = even(H * k); }
    const withAudio = prs.every(p => p.a); const total = prs.reduce((a, p) => a + (p.dur || 1), 0);
    const pl = plan({ src: srcs[0], dir: o.dir, suffix: o.suffix || '_合并', ext: 'mp4' });
    const td = fs.mkdtempSync(path.join(os.tmpdir(), 'pepo-merge-')); let doneDur = 0;
    try {
      const parts = [];
      for (let i = 0; i < srcs.length; i++) {
        const outp = path.join(td, 'p' + i + '.mp4'); const d0 = doneDur, pd = prs[i].dur || 1;
        const args = ['-y', '-i', srcs[i], '-map', '0:v:0', ...(withAudio ? ['-map', '0:a:0'] : []), '-sn', '-dn', '-map_metadata', '-1',
          '-vf', `scale=${W}:${H}:force_original_aspect_ratio=decrease:flags=lanczos,pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2:color=black,setsar=1,fps=30`,
          '-c:v', 'libx264', '-preset', 'veryfast', '-crf', String(Math.round(num(o.crf, 14, 40, 20))), '-bf', '0', '-g', '60', '-pix_fmt', 'yuv420p',
          '-color_primaries', 'bt709', '-color_trc', 'bt709', '-colorspace', 'bt709', '-x264-params', 'nal-hrd=none',
          ...(withAudio ? ['-c:a', 'aac', '-ar', '44100', '-ac', '2', '-b:a', '160k'] : ['-an']), '-f', 'mp4', '-progress', 'pipe:1', '-nostats', outp];
        const r = await run(args, progressOf(pd, p => emit({ pct: (d0 + p * pd) / total * 0.92, step: i + 1 })), signal);
        if (signal.aborted) throw new Error('已取消'); if (r.code !== 0) throw new Error('第 ' + (i + 1) + ' 段转换失败:' + tail(r));
        parts.push(outp); doneDur += pd;
      }
      const res = await require('./mp4cat').concat(parts, pl.tmp, { signal, onProgress: p => emit({ pct: 0.92 + p * 0.08 }) });
      return { out: pl.out, size: finish(pl.tmp, pl.out, srcs), srcSize: prs.reduce((a, p) => a + p.size, 0), redirected: pl.redirected, w: W, h: H, dur: res.dur, audio: withAudio, n: srcs.length };
    } catch (e) { try { fs.unlinkSync(pl.tmp); } catch (x) { /* */ } throw e; }
    finally { try { fs.rmSync(td, { recursive: true, force: true }); } catch (e) { /* */ } }
  }
  /* ---------- IPC ---------- */
  const wrap = fn => async (...a) => { try { return { ok: true, data: await fn(...a) }; } catch (e) { return { ok: false, message: e && e.message || String(e) }; } };
  const job = (fn) => wrap(async (e, o) => {
    o = o || {}; const id = String(o.id || Date.now()); const ac = new AbortController(); jobs.set(id, ac);
    const emit = ev => { try { if (!e.sender.isDestroyed()) e.sender.send('pt:progress', Object.assign({ id }, ev)); } catch (x) { /* */ } };
    try { return await fn(o, emit, ac.signal); } finally { jobs.delete(id); }
  });
  ipcMain.handle('pt:info', wrap(async (e, files) => {
    const out = [];
    for (const f of [].concat(files || []).slice(0, 2000)) {
      const p = path.resolve(String(f)); let st = null; try { st = fs.statSync(p); } catch (x) { /* */ }
      out.push({ path: p, name: path.basename(p), size: st ? st.size : 0, isFile: !!(st && st.isFile()), isDir: !!(st && st.isDirectory()), lib: libRoot(p) ? path.basename(libRoot(p)) : null });
    }
    return out;
  }));
  ipcMain.handle('pt:listDir', wrap(async (e, d) => { const out = []; const walk = (x, depth) => { for (const n of fs.readdirSync(x, { withFileTypes: true })) { const p = path.join(x, n.name); if (n.isFile()) out.push(p); else if (n.isDirectory() && depth < 3 && out.length < 5000) walk(p, depth + 1); } }; walk(path.resolve(String(d)), 0); return out.slice(0, 5000); }));
  ipcMain.handle('pt:probe', wrap((e, f) => probe(path.resolve(String(f)))));
  ipcMain.handle('pt:video', job(videoJob));
  ipcMain.handle('pt:mergeVideos', job(mergeVideos));
  ipcMain.handle('pt:cancel', (e, id) => { const a = jobs.get(String(id)); if (a) { a.abort(); return true; } return false; });
  ipcMain.handle('pt:outDir', wrap((e, src, dir) => outDirFor(src, dir)));
  // 渲染进程编码好的图片 / PDF 写盘:{src, dir, stem, suffix, ext, bytes}
  ipcMain.handle('pt:write', wrap(async (e, o) => {
    const pl = plan(o || {}); const b = o.bytes; const buf = Buffer.from(b instanceof ArrayBuffer ? new Uint8Array(b) : b);
    if (!buf.length) throw new Error('没有数据');
    await fs.promises.writeFile(pl.tmp, buf);
    try { return { out: pl.out, size: finish(pl.tmp, pl.out, [o.src].concat(o.srcs || [])), redirected: pl.redirected, lib: pl.lib }; } catch (x) { try { fs.unlinkSync(pl.tmp); } catch (y) { /* */ } throw x; }
  }));
  ipcMain.handle('pt:pickDir', async () => { const r = await dialog.showOpenDialog(getWin(), { title: '选择输出文件夹', properties: ['openDirectory', 'createDirectory'] }); if (r.canceled || !r.filePaths[0]) return null; if (libRoot(r.filePaths[0])) return { error: '不能输出到素材库里,请换一个文件夹' }; return { dir: r.filePaths[0] }; });
  ipcMain.handle('pt:pickFiles', async () => { const r = await dialog.showOpenDialog(getWin(), { title: '添加文件', properties: ['openFile', 'multiSelections'] }); return r.canceled ? [] : r.filePaths; });
  ipcMain.handle('pt:reveal', (e, p) => { if (process.env.PEPO_TOOL_NO_REVEAL === '1') return 'test'; try { if (p && fs.existsSync(String(p))) { shell.showItemInFolder(path.resolve(String(p))); return true; } } catch (x) { /* */ } return false; });
  ipcMain.handle('pt:available', () => ({ ffmpeg: haveFF(), sharp: !!(() => { try { return require('./util').dep('sharp', true); } catch (e) { return null; } })() }));
  return { probe, videoJob, mergeVideos, outDirFor, libRoot };
}
module.exports = { setup };
