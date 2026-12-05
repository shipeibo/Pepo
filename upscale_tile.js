'use strict';
/* motion-K53 分块高清放大(子进程,ELECTRON_RUN_AS_NODE)。
 * 为什么: 以前整张图交给 realesrgan(输出整图在内存里)、2× 还要先生成 4× 中间图再在主进程用 JS 缩小(主线程卡几秒),
 * 所以设了 150/120 百万像素的硬上限,稍大的图直接被拒。现在:
 *   输入按块(带重叠)切开 → 每块跑一次 realesrgan(-s 4,块内仍用 ncnn 的 -t 分块控制显存)→ 2× 时每块用 Lanczos3 缩小
 *   → 裁掉重叠 → 按行拼成条带 → 流式写 PNG(只占一条带的内存)。任意尺寸都能做,主进程不卡。
 * 协议: 父进程 send({op:'run', ...}) → 子进程 {ev:'progress', pct, i, n, note} / {ev:'done', w, h, tiles, secs} / {ev:'error', msg, mem}
 */
const fs = require('fs'), path = require('path'), zlib = require('zlib'), { spawn } = require('child_process');
const send = m => { try { process.send(m); } catch (e) { /* */ } };
let child = null, cancelled = false;
process.on('message', m => { if (m && m.op === 'run') run(m).catch(e => send({ ev: 'error', msg: String(e && e.message || e) })); if (m && m.op === 'cancel') { cancelled = true; try { child && child.kill(); } catch (e) { /* */ } } });
process.on('disconnect', () => { try { child && child.kill(); } catch (e) { /* */ } process.exit(0); });

function crc32Table() { const t = new Int32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c; } return t; }
const CRC = crc32Table();
function crc(bufs) { let c = -1; for (const b of bufs) for (let i = 0; i < b.length; i++) c = CRC[(c ^ b[i]) & 255] ^ (c >>> 8); return (c ^ -1) >>> 0; }
function chunk(type, data) { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const t = Buffer.from(type, 'latin1'); const c = Buffer.alloc(4); c.writeUInt32BE(crc([t, data])); return Buffer.concat([len, t, data, c]); }
// 流式 PNG 写入:逐行 Paeth 过滤 → deflate → 每 1 MB 一个 IDAT
class PngWriter {
  constructor(file, w, h, ch) {
    this.fd = fs.openSync(file, 'w'); this.w = w; this.h = h; this.ch = ch; this.rows = 0; this.prev = Buffer.alloc(w * ch); this.pend = [];
    const ih = Buffer.alloc(13); ih.writeUInt32BE(w, 0); ih.writeUInt32BE(h, 4); ih[8] = 8; ih[9] = ch === 4 ? 6 : 2; ih[10] = 0; ih[11] = 0; ih[12] = 0;
    fs.writeSync(this.fd, Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])); fs.writeSync(this.fd, chunk('IHDR', ih));
    fs.writeSync(this.fd, chunk('sRGB', Buffer.from([0])));
    this.z = zlib.createDeflate({ level: 6, memLevel: 9, chunkSize: 1 << 20 });
    this.z.on('data', d => fs.writeSync(this.fd, chunk('IDAT', d)));
    this.done = new Promise((res, rej) => { this.z.on('end', res); this.z.on('error', rej); });
  }
  // rows: Buffer,行数 n,每行 w*ch 字节
  async write(buf, n) {
    const L = this.w * this.ch, bpp = this.ch, out = Buffer.alloc((L + 1) * n);
    let prev = this.prev;
    for (let r = 0; r < n; r++) {
      const o = r * (L + 1), s = r * L; out[o] = 4;
      for (let i = 0; i < L; i++) {
        const x = buf[s + i], a = i >= bpp ? buf[s + i - bpp] : 0, b = prev[i], c = i >= bpp ? prev[i - bpp] : 0;
        const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
        out[o + 1 + i] = (x - (pa <= pb && pa <= pc ? a : pb <= pc ? b : c)) & 255;
      }
      prev = buf.subarray(s, s + L);
    }
    this.prev = Buffer.from(prev); this.rows += n;
    if (!this.z.write(out)) await new Promise(r => this.z.once('drain', r));
  }
  async end() { this.z.end(); await this.done; fs.writeSync(this.fd, chunk('IEND', Buffer.alloc(0))); fs.closeSync(this.fd); }
}

function runNcnn(m, args, onPct) {
  return new Promise(resolve => {
    let err = '';
    try { child = spawn(m.exe, args, { cwd: m.dir, windowsHide: true }); } catch (e) { return resolve({ code: -1, err: String(e.message) }); }
    const on = d => { const t = d.toString(); err = (err + t).slice(-4000); const mm = t.match(/(\d+(?:\.\d+)?)%/g); if (mm) onPct(parseFloat(mm[mm.length - 1])); };
    child.stdout.on('data', on); child.stderr.on('data', on);
    child.on('error', e => resolve({ code: -1, err: err + String(e.message) }));
    child.on('close', c => { child = null; resolve({ code: c, err }); });
  });
}
const MEM_RE = /vkAllocateMemory failed|vkCreateBuffer failed|out of (device )?memory|alloc.*fail|bad_alloc/i;
const DEV_RE = /vkCreateInstance failed|invalid gpu device|no vulkan|failed to load vulkan|vkEnumeratePhysicalDevices failed/i;
const LADDER = [512, 400, 256, 200, 128, 100, 64];

async function run(m) {
  const t0 = Date.now();
  const sharp = m.sharpPath ? require(m.sharpPath) : require(require('path').join(__dirname, 'lib', 'util')).dep('sharp');
  sharp.cache(false); try { sharp.concurrency(Math.max(1, Math.min(m.lowSpec ? 2 : 4, require('os').cpus().length))); } catch (e) { /* */ }
  const { data: src, info } = await sharp(m.input, { limitInputPixels: false, failOn: 'none' }).rotate().toColourspace('srgb').raw({ depth: 'uchar' }).toBuffer({ resolveWithObject: true });   // EXIF 方向摆正、CMYK/16 位/灰度统一成 8 位 sRGB
  const W = info.width, H = info.height, C = info.channels >= 4 ? 4 : 3, S = m.scale === 2 ? 2 : 4;
  let raw = src;
  if (info.channels !== C) { raw = await sharp(src, { raw: { width: W, height: H, channels: info.channels } }).toColourspace('srgb')[C === 4 ? 'ensureAlpha' : 'removeAlpha']().raw().toBuffer(); }
  const B = m.block || 1024, O = m.overlap || 16;
  const OW = W * S, OH = H * S;
  const BH = Math.max(32, Math.min(B, Math.floor((m.lowSpec ? 160e6 : 420e6) / (OW * S * C))));   // 行条带内存上限(超宽图自动减小块高)
  const nx = Math.ceil(W / B), ny = Math.ceil(H / BH), n = nx * ny;
  const pw = new PngWriter(m.output, OW, OH, C);
  let devI = 0, tile = m.tile || 0, k = 0; const tried = [];
  const tmpIn = path.join(m.tmp, 'blk.png'), tmpOut = path.join(m.tmp, 'blk_o.png');
  for (let by = 0; by < ny; by++) {
    const y0 = by * BH, y1 = Math.min(H, y0 + BH), ey0 = Math.max(0, y0 - O), ey1 = Math.min(H, y1 + O);
    const stripH = (y1 - y0) * S, strip = Buffer.alloc(OW * stripH * C);
    for (let bx = 0; bx < nx; bx++, k++) {
      if (cancelled) throw new Error('cancelled');
      const x0 = bx * B, x1 = Math.min(W, x0 + B), ex0 = Math.max(0, x0 - O), ex1 = Math.min(W, x1 + O);
      await sharp(raw, { raw: { width: W, height: H, channels: C } }).extract({ left: ex0, top: ey0, width: ex1 - ex0, height: ey1 - ey0 }).png({ compressionLevel: 1 }).toFile(tmpIn);
      let r;
      for (;;) {
        const dev = m.devs && m.devs.length ? m.devs[Math.min(devI, m.devs.length - 1)] : null;
        const args = ['-i', tmpIn, '-o', tmpOut, '-n', m.model, '-s', '4', '-m', m.models, '-f', 'png', '-v'];
        if (dev != null) args.push('-g', String(dev)); if (tile) args.push('-t', String(tile));
        r = await runNcnn(m, args, p => send({ ev: 'progress', pct: (k + p / 100) / n * 100, i: k + 1, n }));
        if (cancelled) throw new Error('cancelled');
        if (r.code === 0 && fs.existsSync(tmpOut)) break;
        tried.push('dev ' + dev + ' tile ' + (tile || 'auto') + ' -> ' + r.code);
        if (MEM_RE.test(r.err) || r.code !== 0 && !DEV_RE.test(r.err)) { const nt = tile ? LADDER.find(x => x < tile) : 200; if (nt) { tile = nt; send({ ev: 'progress', pct: k / n * 100, i: k + 1, n, note: '显存不足,改用分块 ' + tile + ' 重试' }); continue; } }
        if (m.devs && devI < m.devs.length - 1) { devI++; tile = m.tile || 0; send({ ev: 'progress', pct: k / n * 100, i: k + 1, n, note: '换一块显卡重试' }); continue; }
        const e = new Error((DEV_RE.test(r.err) ? 'NODEV ' : MEM_RE.test(r.err) ? 'NOMEM ' : 'FAIL ') + r.code + ' ' + r.err.slice(-300)); e.tried = tried; throw e;
      }
      let im = sharp(tmpOut, { limitInputPixels: false });
      if (S === 2) im = im.resize((ex1 - ex0) * 2, (ey1 - ey0) * 2, { kernel: 'lanczos3', fit: 'fill' });
      const bw = (x1 - x0) * S, bh = (y1 - y0) * S;
      im = im.extract({ left: (x0 - ex0) * S, top: (y0 - ey0) * S, width: bw, height: bh });
      const blk = await (C === 4 ? im.ensureAlpha() : im.removeAlpha()).raw().toBuffer();
      for (let r2 = 0; r2 < bh; r2++) blk.copy(strip, (r2 * OW + x0 * S) * C, r2 * bw * C, (r2 + 1) * bw * C);
      send({ ev: 'progress', pct: (k + 1) / n * 100, i: k + 1, n });
    }
    await pw.write(strip, stripH);
  }
  await pw.end();
  try { fs.unlinkSync(tmpIn); fs.unlinkSync(tmpOut); } catch (e) { /* */ }
  send({ ev: 'done', w: OW, h: OH, tiles: n, block: B, tile, dev: m.devs && m.devs.length ? m.devs[Math.min(devI, m.devs.length - 1)] : null, tried, secs: (Date.now() - t0) / 1000 });
}
