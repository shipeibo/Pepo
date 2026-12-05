'use strict';
/**
 * Pepo 浏览器扩展接收服务(collector)
 * ------------------------------------------------------------
 * 纯 Node(只用内置模块,无第三方依赖),监听 127.0.0.1 固定端口(默认 41600,被占用时顺延)。
 * 浏览器扩展(Chrome/Edge MV3)通过它把网页图片/截图/书签交给 Pepo。
 * 本模块不依赖素材库:收到素材后调用宿主注入的 importHandler(item) 回调。
 *
 * 用法:
 *   const { createCollector } = require('./lib/collector');
 *   const c = createCollector({
 *     token: store.get('collectorToken'),            // 不传则随机生成,宿主自行持久化 c.token
 *     importHandler: async (item) => ({ id: '素材ID' }),
 *     listFolders: async () => [{ id, name, parentId }],
 *     listTags: async () => ['标签A', { name: '标签B', count: 3 }],
 *     getContext: async () => ({ currentFolderId: '正在浏览的文件夹ID', recentFolderIds: [] }),  // 可选
 *   });
 *   await c.start();   // → { port, host }
 *   c.pairingCode      // 展示给用户,在扩展里输入完成配对
 *   await c.stop();
 *
 * 安全模型(详见 viewer/COLLECTOR_API.md):
 *   1) 只绑定 127.0.0.1;校验 Host 头,防 DNS 重绑定。
 *   2) 带 Origin 头的请求只接受 chrome-extension://<允许的扩展ID>;任何网页来源(含 Origin: null)一律 403,
 *      且网页没有 CORS 授权,读不到响应。
 *   3) 除 /ping 与 /api/pair 外,所有接口必须带 X-Pepo-Token(随机令牌,常数时间比较)。
 *      自定义头 + application/json 会让网页发起的跨域请求必须先过预检,而预检只对扩展来源放行。
 *   4) 配对码(8 位,限时、一次性、错误 5 次锁定 60 秒并作废)用于把令牌交给扩展,无需用户手抄 32 位令牌。
 */
const http = require('http');
const https = require('https');
const crypto = require('crypto');
const { EventEmitter } = require('events');

const API_VERSION = 1;
const DEFAULT_PORT = 41600;
/** 随扩展 manifest.json 里的 key 固定下来的扩展 ID(Chrome 与 Edge 加载解压目录时都一致) */
const PINNED_EXTENSION_ID = 'kmfekjengmhnfmckkncacchimaikgbmd';

const LIMITS = {
  maxBodyBytes: 256 * 1024 * 1024,
  maxImageBytes: 200 * 1024 * 1024,
  maxBatch: 500,
  maxTags: 50,
  maxTagLen: 64,
  maxUrlLen: 8192,
  maxTitleLen: 1000,
  maxNoteLen: 5000,
};

// ───────────────────────── 工具函数 ─────────────────────────

class HttpError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}
const bad = (msg, code = 'bad_request') => new HttpError(400, code, msg);

function randomToken(bytes = 24) { return crypto.randomBytes(bytes).toString('hex'); }

const PAIR_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
function generatePairingCode() {
  let s = '';
  const buf = crypto.randomBytes(8);
  for (let i = 0; i < 8; i++) s += PAIR_ALPHABET[buf[i] % PAIR_ALPHABET.length];
  return s.slice(0, 4) + '-' + s.slice(4);
}
function normalizePairing(s) { return String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, ''); }

function safeEqual(a, b) {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb) && String(a).length === String(b).length;
}

/** 通过文件头判断图片类型;不是图片返回 null。 */
/** 视频文件头:mp4/mov(ftyp)、webm/mkv(EBML)。仅 /api/save-video 使用 */
function sniffVideo(buf) {
  if (!buf || buf.length < 12) return null;
  if (buf.slice(4, 8).toString('latin1') === 'ftyp') {
    const brand = buf.slice(8, 12).toString('latin1');
    if (brand === 'avif' || brand === 'avis' || /^(heic|heix|hevc|hevx|mif1|msf1)$/.test(brand)) return null;
    if (brand === 'qt  ') return { mime: 'video/quicktime', ext: 'mov' };
    return { mime: 'video/mp4', ext: 'mp4' };
  }
  if (buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) return { mime: 'video/webm', ext: 'webm' };
  return null;
}
function sniffImage(buf) {
  if (!buf || buf.length < 4) return null;
  const b = buf;
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return { mime: 'image/png', ext: 'png' };
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return { mime: 'image/jpeg', ext: 'jpg' };
  if (b.slice(0, 4).toString('latin1') === 'GIF8') return { mime: 'image/gif', ext: 'gif' };
  if (b.length >= 12 && b.slice(0, 4).toString('latin1') === 'RIFF' && b.slice(8, 12).toString('latin1') === 'WEBP') return { mime: 'image/webp', ext: 'webp' };
  if (b[0] === 0x42 && b[1] === 0x4d && b.length > 26) return { mime: 'image/bmp', ext: 'bmp' };
  if (b[0] === 0 && b[1] === 0 && b[2] === 1 && b[3] === 0) return { mime: 'image/x-icon', ext: 'ico' };
  if ((b[0] === 0x49 && b[1] === 0x49 && b[2] === 0x2a && b[3] === 0) || (b[0] === 0x4d && b[1] === 0x4d && b[2] === 0 && b[3] === 0x2a)) return { mime: 'image/tiff', ext: 'tif' };
  if (b[0] === 0xff && b[1] === 0x0a) return { mime: 'image/jxl', ext: 'jxl' };
  if (b.length >= 12 && b.slice(4, 8).toString('latin1') === 'ftyp') {
    const brand = b.slice(8, 12).toString('latin1');
    if (brand === 'avif' || brand === 'avis') return { mime: 'image/avif', ext: 'avif' };
    if (/^(heic|heix|hevc|hevx|mif1|msf1)$/.test(brand)) return { mime: 'image/heic', ext: 'heic' };
  }
  if (b.length >= 12 && b.slice(4, 8).toString('latin1') === 'JXL ') return { mime: 'image/jxl', ext: 'jxl' };
  // SVG:文本里要有 <svg 根元素
  const head = b.slice(0, Math.min(b.length, 2048)).toString('utf8').replace(/^\uFEFF/, '').trimStart();
  if (/^(<\?xml[^>]*>\s*)?(<!--[\s\S]*?-->\s*)*(<!DOCTYPE[^>]*>\s*)?<svg[\s>]/i.test(head)) return { mime: 'image/svg+xml', ext: 'svg' };
  return null;
}

/** 解析 data: URL → { mime, data:Buffer };格式非法抛 HttpError。 */
function parseDataURL(str, maxBytes = LIMITS.maxImageBytes) {
  if (typeof str !== 'string') throw bad('dataURL 必须是字符串', 'bad_data_url');
  const m = /^data:([^,]*?),/i.exec(str.length > 2048 ? str.slice(0, 2048) : str);
  if (!m) throw bad('不是合法的 data: URL', 'bad_data_url');
  const meta = m[1];
  const parts = meta.split(';').map(s => s.trim());
  const isB64 = parts.slice(1).some(p => p.toLowerCase() === 'base64');
  const mime = (parts[0] || 'text/plain').toLowerCase();
  const payload = str.slice(m[0].length);
  let data;
  if (isB64) {
    const clean = payload.replace(/\s+/g, '');
    if (clean.length % 4 === 1) throw bad('base64 长度非法', 'bad_data_url');
    if (Math.floor(clean.length * 3 / 4) > maxBytes) throw new HttpError(413, 'too_large', '图片超过大小上限');
    if (!/^[A-Za-z0-9+/_-]*={0,2}$/.test(clean.length > 4096 ? clean.slice(0, 4096) + clean.slice(-4) : clean)) throw bad('base64 含非法字符', 'bad_data_url');
    data = Buffer.from(clean, 'base64');
  } else {
    if (payload.length > maxBytes * 3) throw new HttpError(413, 'too_large', '图片超过大小上限');
    try { data = Buffer.from(decodeURIComponent(payload), 'utf8'); } catch (e) { throw bad('data: URL 百分号编码非法', 'bad_data_url'); }
  }
  if (data.length > maxBytes) throw new HttpError(413, 'too_large', '图片超过大小上限');
  return { mime, data };
}

function cleanStr(v, max, field) {
  if (v == null) return '';
  if (typeof v !== 'string') throw bad(field + ' 必须是字符串');
  // eslint-disable-next-line no-control-regex
  let s = v.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '');
  if (s.length > max) s = s.slice(0, max);
  return s;
}
function cleanHttpUrl(v, field, { required = false, allowData = false } = {}) {
  if (v == null || v === '') { if (required) throw bad(field + ' 不能为空'); return ''; }
  if (typeof v !== 'string') throw bad(field + ' 必须是字符串');
  if (v.length > LIMITS.maxUrlLen && !(allowData && /^data:/i.test(v))) throw bad(field + ' 太长');
  if (allowData && /^data:/i.test(v)) return v;
  let u;
  try { u = new URL(v); } catch (e) { throw bad(field + ' 不是合法网址'); }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw bad(field + ' 只支持 http/https 网址');
  return u.href;
}
function cleanTags(v) {
  if (v == null) return [];
  if (!Array.isArray(v)) throw bad('tags 必须是数组');
  if (v.length > LIMITS.maxTags) throw bad('标签最多 ' + LIMITS.maxTags + ' 个');
  const out = []; const seen = new Set();
  for (const t of v) {
    if (typeof t !== 'string') throw bad('标签必须是字符串');
    const s = cleanStr(t, LIMITS.maxTagLen, 'tag').trim().replace(/\s+/g, ' ');
    if (!s || seen.has(s.toLowerCase())) continue;
    seen.add(s.toLowerCase()); out.push(s);
  }
  return out;
}
function cleanFolderId(v) {
  if (v == null || v === '') return null;
  if (typeof v !== 'string' && typeof v !== 'number') throw bad('folderId 必须是字符串');
  const s = String(v);
  if (s.length > 128) throw bad('folderId 太长');
  return s;
}
function cleanDim(v, field) {
  if (v == null || v === '') return 0;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0 || n > 1e6) throw bad(field + ' 非法');
  return Math.round(n);
}
function cleanVia(v) {
  if (v == null || v === '') return 'extension';
  if (typeof v !== 'string' || !/^[\w.-]{1,32}$/.test(v)) throw bad('via 非法');
  return v;
}

// ───────────────────────── 下载(仅当扩展只给了 URL) ─────────────────────────

/**
 * 下载图片 URL(Node 内置 http/https)。扩展优先自己用页面 Cookie 取字节;
 * 这里是兜底。限制:仅 http/https、最多 5 次重定向、超时、大小上限、必须是图片。
 */
function downloadImage(urlStr, opts = {}) {
  const { referer = '', maxBytes = LIMITS.maxImageBytes, timeoutMs = 30000, maxRedirects = 5, userAgent } = opts;
  return new Promise((resolve, reject) => {
    const fail = (msg) => reject(new HttpError(502, 'download_failed', msg));
    const go = (u, left) => {
      let url;
      try { url = new URL(u); } catch (e) { return fail('下载地址非法'); }
      if (url.protocol !== 'http:' && url.protocol !== 'https:') return fail('只支持 http/https');
      const lib = url.protocol === 'https:' ? https : http;
      const headers = { Accept: 'image/*,*/*;q=0.5', 'Accept-Encoding': 'identity', 'User-Agent': userAgent || 'Mozilla/5.0 (Pepo Collector)' };
      if (referer) headers.Referer = referer;
      const req = lib.get(url, { headers, timeout: timeoutMs }, (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          res.resume();
          if (left <= 0) return fail('重定向次数过多');
          let next; try { next = new URL(res.headers.location, url).href; } catch (e) { return fail('重定向地址非法'); }
          return go(next, left - 1);
        }
        if (res.statusCode !== 200) { res.resume(); return fail('下载失败:HTTP ' + res.statusCode); }
        const cl = Number(res.headers['content-length']);
        if (cl > maxBytes) { res.destroy(); return fail('图片超过大小上限'); }
        const chunks = []; let n = 0;
        res.on('data', (c) => { n += c.length; if (n > maxBytes) { res.destroy(); fail('图片超过大小上限'); } else chunks.push(c); });
        res.on('end', () => { if (n <= maxBytes) resolve({ data: Buffer.concat(chunks), contentType: String(res.headers['content-type'] || ''), finalUrl: url.href }); });
        res.on('error', () => fail('下载中断'));
      });
      req.on('timeout', () => { req.destroy(); fail('下载超时'); });
      req.on('error', (e) => fail('下载失败:' + (e.code || e.message)));
    };
    go(urlStr, maxRedirects);
  });
}

class Semaphore {
  constructor(n) { this.n = Math.max(1, n | 0); this.q = []; this.active = 0; this.peak = 0; }
  async run(fn) {
    if (this.active >= this.n) await new Promise(r => this.q.push(r));
    this.active++; if (this.active > this.peak) this.peak = this.active;
    try { return await fn(); } finally { this.active--; const nx = this.q.shift(); if (nx) nx(); }
  }
}

// ───────────────────────── 主体 ─────────────────────────

function createCollector(options = {}) {
  const o = Object.assign({
    host: '127.0.0.1', port: DEFAULT_PORT, portTries: 5,
    appName: 'Pepo', appVersion: '', token: null,
    importHandler: null, listFolders: null, listTags: null, getContext: null,
    allowedExtensionIds: [PINNED_EXTENSION_ID], allowOrigins: [],
    concurrency: 4, downloadUrls: true, downloadTimeoutMs: 30000,
    pairingTtlMs: 10 * 60 * 1000, logger: null,
  }, options);
  const limits = Object.assign({}, LIMITS, options.limits || {});
  if (o.token != null && (typeof o.token !== 'string' || o.token.length < 16)) throw new Error('token 至少 16 个字符');

  const ee = new EventEmitter();
  const sem = new Semaphore(o.concurrency);
  const dlSem = new Semaphore(6);
  const stats = { received: 0, saved: 0, failed: 0, rejected: 0 };
  let token = o.token || randomToken();
  let pairing = { code: generatePairingCode(), expires: Date.now() + o.pairingTtlMs };
  let pairFails = 0; let pairLockUntil = 0;
  let server = null; let boundPort = 0;
  const log = (...a) => { if (o.logger) { try { o.logger(...a); } catch (e) { /* ignore */ } } };

  const extIds = new Set((o.allowedExtensionIds || []).map(String));
  const anyExt = extIds.has('*');
  const extraOrigins = new Set(o.allowOrigins || []);

  function originAllowed(origin) {
    if (extraOrigins.has(origin)) return true;
    const m = /^chrome-extension:\/\/([a-p]{32})$/.exec(origin);
    if (!m) return false;
    return anyExt || extIds.has(m[1]);
  }

  function checkRequest(req) {
    // 1) Host 头:防 DNS 重绑定
    const host = String(req.headers.host || '').toLowerCase();
    const okHosts = [`127.0.0.1:${boundPort}`, `localhost:${boundPort}`, `[::1]:${boundPort}`];
    if (!okHosts.includes(host)) throw new HttpError(403, 'bad_host', '不允许的 Host');
    // 2) 来源
    const origin = req.headers.origin;
    let extOrigin = null;
    if (origin !== undefined) {
      if (!originAllowed(String(origin))) throw new HttpError(403, 'forbidden_origin', '不允许的来源');
      extOrigin = String(origin);
    } else {
      const sfs = String(req.headers['sec-fetch-site'] || '').toLowerCase();
      if (sfs === 'cross-site' || sfs === 'same-site' || sfs === 'same-origin') throw new HttpError(403, 'forbidden_origin', '不允许的来源');
    }
    return { extOrigin };
  }

  function tokenOf(req) {
    let t = req.headers['x-pepo-token'];
    if (!t) {
      const a = String(req.headers.authorization || '');
      const m = /^Bearer\s+(\S+)$/i.exec(a);
      if (m) t = m[1];
    }
    return typeof t === 'string' ? t : '';
  }
  const tokenOk = (req) => { const t = tokenOf(req); return !!t && safeEqual(t, token); };

  function send(res, status, body, ctx, extra) {
    const buf = Buffer.from(JSON.stringify(body));
    const h = Object.assign({
      'Content-Type': 'application/json; charset=utf-8', 'Content-Length': buf.length,
      'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
    }, extra || {});
    if (ctx && ctx.extOrigin) { h['Access-Control-Allow-Origin'] = ctx.extOrigin; h['Vary'] = 'Origin'; }
    res.writeHead(status, h); res.end(buf);
  }
  const sendErr = (res, err, ctx) => {
    if (!(err instanceof HttpError)) { log('internal', err && err.stack); err = new HttpError(500, 'internal', '内部错误'); }
    const extra = err.status === 413 || err.status === 415 ? { Connection: 'close' } : null;
    send(res, err.status, { ok: false, error: { code: err.code, message: err.message } }, ctx, extra);
  };

  function readBody(req, max) {
    return new Promise((resolve, reject) => {
      const cl = req.headers['content-length'];
      if (cl !== undefined) {
        const n = Number(cl);
        if (!Number.isFinite(n) || n < 0) return reject(bad('Content-Length 非法'));
        if (n > max) return reject(new HttpError(413, 'too_large', '请求体超过上限'));
      }
      const chunks = []; let n = 0; let done = false;
      req.on('data', (c) => {
        if (done) return;
        n += c.length;
        if (n > max) { done = true; reject(new HttpError(413, 'too_large', '请求体超过上限')); return; }
        chunks.push(c);
      });
      req.on('end', () => { if (!done) { done = true; resolve(Buffer.concat(chunks)); } });
      req.on('error', () => { if (!done) { done = true; reject(bad('连接中断')); } });
      req.on('aborted', () => { if (!done) { done = true; reject(bad('连接中断')); } });
    });
  }

  /** 解析 POST 体:JSON,或 image/* 二进制 + X-Pepo-Meta 头 */
  async function readPayload(req) {
    const ct = String(req.headers['content-type'] || '').toLowerCase().split(';')[0].trim();
    const raw = await readBody(req, limits.maxBodyBytes);
    if (ct === 'application/json') {
      if (!raw.length) throw bad('请求体为空');
      let j;
      try { j = JSON.parse(raw.toString('utf8')); } catch (e) { throw bad('JSON 解析失败', 'bad_json'); }
      if (!j || typeof j !== 'object' || Array.isArray(j)) throw bad('请求体必须是 JSON 对象', 'bad_json');
      return { meta: j, binary: null };
    }
    if (/^(image|video)\//.test(ct) || ct === 'application/octet-stream') {
      let meta = {};
      const mh = req.headers['x-pepo-meta'];
      if (mh) {
        try { meta = JSON.parse(decodeURIComponent(String(mh))); } catch (e) { throw bad('X-Pepo-Meta 解析失败', 'bad_json'); }
        if (!meta || typeof meta !== 'object' || Array.isArray(meta)) throw bad('X-Pepo-Meta 必须是 JSON 对象', 'bad_json');
      }
      if (!raw.length) throw bad('请求体为空');
      return { meta, binary: raw };
    }
    throw new HttpError(415, 'unsupported_media', '只接受 application/json 或 image/* 请求体');
  }

  // ── 构造 item ──
  function commonFields(m) {
    return {
      pageUrl: cleanHttpUrl(m.pageUrl, 'pageUrl'),
      pageTitle: cleanStr(m.pageTitle, limits.maxTitleLen, 'pageTitle').trim(),
      title: cleanStr(m.title, limits.maxTitleLen, 'title').trim(),
      note: cleanStr(m.note, limits.maxNoteLen, 'note'),
      tags: cleanTags(m.tags),
      folderId: cleanFolderId(m.folderId),
      via: cleanVia(m.via),
      width: cleanDim(m.width, 'width'), height: cleanDim(m.height, 'height'),
    };
  }

  async function buildImageItem(kind, m, binary, ctx) {
    const base = commonFields(m);
    let data = null; let url = '';
    if (binary) {
      data = binary; url = cleanHttpUrl(m.url, 'url');
    } else if (m.dataURL != null) {
      data = parseDataURL(m.dataURL, limits.maxImageBytes).data;
      url = cleanHttpUrl(m.url, 'url');
    } else {
      url = cleanHttpUrl(m.url, 'url', { required: true, allowData: true });
      if (/^data:/i.test(url)) { data = parseDataURL(url, limits.maxImageBytes).data; url = ''; }
    }
    if (data && data.length > limits.maxImageBytes) throw new HttpError(413, 'too_large', '图片超过大小上限');
    if (!data && o.downloadUrls) {
      const dl = await dlSem.run(() => downloadImage(url, { referer: base.pageUrl, maxBytes: limits.maxImageBytes, timeoutMs: kind === 'video' ? Math.max(o.downloadTimeoutMs || 0, 180000) : o.downloadTimeoutMs }));
      data = dl.data;
    }
    let mime = null; let ext = null;
    if (data) {
      const s = sniffImage(data) || (kind === 'video' ? sniffVideo(data) : null);
      if (!s) throw new HttpError(415, kind === 'video' ? 'not_a_video' : 'not_an_image', kind === 'video' ? '内容不是受支持的视频或动图' : '内容不是受支持的图片');
      mime = s.mime; ext = s.ext;
    }
    return Object.assign({
      id: crypto.randomUUID(), kind, data, mime, ext, size: data ? data.length : 0,
      url, screenshotMode: kind === 'screenshot' ? cleanVia(m.mode || m.via || 'region') : undefined,
      batch: null, receivedAt: Date.now(),
    }, base);
  }

  function buildBookmarkItem(m) {
    const base = commonFields(m);
    const url = cleanHttpUrl(m.url, 'url', { required: true });
    let thumbnail = null;
    if (m.thumbnailDataURL != null) {
      const p = parseDataURL(m.thumbnailDataURL, 20 * 1024 * 1024);
      const s = sniffImage(p.data);
      if (!s) throw new HttpError(415, 'not_an_image', '缩略图不是受支持的图片');
      thumbnail = { data: p.data, mime: s.mime, ext: s.ext };
    }
    return Object.assign({
      id: crypto.randomUUID(), kind: 'bookmark', data: null, mime: null, ext: null, size: 0,
      url, description: cleanStr(m.description, limits.maxNoteLen, 'description'),
      favicon: cleanHttpUrl(m.favicon, 'favicon', { allowData: false }),
      thumbnail, batch: null, receivedAt: Date.now(),
    }, base);
  }

  async function deliver(item) {
    if (typeof o.importHandler !== 'function') throw new HttpError(503, 'not_ready', 'Pepo 还没有准备好接收素材');
    stats.received++;
    let r;
    try {
      r = await sem.run(() => o.importHandler(item));
    } catch (e) {
      stats.failed++;
      log('importHandler error', e && e.message);
      ee.emit('failed', item, e);
      const code = e && e.code === 'duplicate' ? 'duplicate' : 'import_failed';
      throw new HttpError(500, code, String((e && e.message) || '导入失败').slice(0, 300));
    }
    stats.saved++;
    ee.emit('saved', item, r);
    r = r && typeof r === 'object' ? r : {};
    return { id: r.id != null ? String(r.id) : item.id, duplicate: !!r.duplicate, name: r.name ? String(r.name).slice(0, 300) : undefined };
  }

  // ── 路由 ──
  async function handle(req, res) {
    let ctx = null;
    try {
      ctx = checkRequest(req);
      const url = new URL(req.url, 'http://x');
      const path = url.pathname.replace(/\/+$/, '') || '/';
      const method = req.method;

      if (method === 'OPTIONS') {
        if (!ctx.extOrigin) throw new HttpError(403, 'forbidden_origin', '不允许的来源');
        res.writeHead(204, {
          'Access-Control-Allow-Origin': ctx.extOrigin, 'Vary': 'Origin',
          'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
          'Access-Control-Allow-Headers': 'content-type, x-pepo-token, x-pepo-meta, authorization',
          'Access-Control-Max-Age': '600', 'Cache-Control': 'no-store',
        });
        return res.end();
      }

      if (path === '/ping' || path === '/api/ping') {
        if (method !== 'GET') throw new HttpError(405, 'method_not_allowed', '请使用 GET');
        return send(res, 200, { ok: true, app: o.appName, version: o.appVersion, apiVersion: API_VERSION, authRequired: true, authorized: tokenOk(req) }, ctx);
      }

      if (path === '/api/pair') {
        if (method !== 'POST') throw new HttpError(405, 'method_not_allowed', '请使用 POST');
        if (!ctx.extOrigin) throw new HttpError(403, 'forbidden_origin', '配对只能由浏览器扩展发起');
        const now = Date.now();
        if (now < pairLockUntil) throw new HttpError(429, 'rate_limited', '尝试次数过多,请稍后再试');
        const { meta } = await readPayload(req);
        const given = normalizePairing(meta.code);
        const valid = pairing.code && now < pairing.expires && given.length === 8 && safeEqual(given, normalizePairing(pairing.code));
        if (!valid) {
          pairFails++; stats.rejected++;
          if (pairFails >= 5) { pairFails = 0; pairLockUntil = now + 60000; pairing = { code: generatePairingCode(), expires: now + o.pairingTtlMs }; ee.emit('pairingRotated'); }
          throw new HttpError(401, 'bad_pairing_code', '配对码不正确或已过期');
        }
        pairFails = 0; pairing = { code: null, expires: 0 };
        ee.emit('paired', ctx.extOrigin);
        return send(res, 200, { ok: true, token, port: boundPort, app: o.appName, version: o.appVersion, apiVersion: API_VERSION }, ctx);
      }

      // 以下接口都需要令牌
      if (!path.startsWith('/api/')) throw new HttpError(404, 'not_found', '没有这个接口');
      if (!tokenOk(req)) { stats.rejected++; throw new HttpError(401, 'unauthorized', '令牌缺失或不正确,请在扩展里重新配对'); }

      if (path === '/api/folders') {
        if (method !== 'GET') throw new HttpError(405, 'method_not_allowed', '请使用 GET');
        const fctx = typeof o.getContext === 'function' ? ((await o.getContext()) || {}) : {};
        return send(res, 200, {
          ok: true, folders: await getFolders(),
          currentFolderId: fctx.currentFolderId != null ? String(fctx.currentFolderId) : null,
          recentFolderIds: Array.isArray(fctx.recentFolderIds) ? fctx.recentFolderIds.slice(0, 20).map(String) : [],
        }, ctx);
      }
      if (path === '/api/tags') {
        if (method !== 'GET') throw new HttpError(405, 'method_not_allowed', '请使用 GET');
        return send(res, 200, { ok: true, tags: await getTags() }, ctx);
      }
      if (path === '/api/save-image' || path === '/api/save-screenshot') {
        if (method !== 'POST') throw new HttpError(405, 'method_not_allowed', '请使用 POST');
        const { meta, binary } = await readPayload(req);
        const kind = path === '/api/save-image' ? 'image' : 'screenshot';
        if (kind === 'screenshot' && !binary && meta.dataURL == null) throw bad('截图必须带 dataURL 或二进制图片');
        const item = await buildImageItem(kind, meta, binary, ctx);
        if (kind === 'screenshot' && !item.data) throw bad('截图缺少图片数据');
        const r = await deliver(item);
        return send(res, 200, Object.assign({ ok: true }, r), ctx);
      }
      if (path === '/api/save-video') {
        if (method !== 'POST') throw new HttpError(405, 'method_not_allowed', '请使用 POST');
        const { meta, binary } = await readPayload(req);
        const item = await buildImageItem('video', meta, binary, ctx);
        if (!item.data) throw bad('视频缺少数据或无法下载');
        const r = await deliver(item);
        return send(res, 200, Object.assign({ ok: true }, r), ctx);
      }
      // 1.5.24 视频页面/真实视频地址交给 Pepo「从链接下载视频」:立即返回任务号,扩展再轮询进度(避免长连接)
      if (path === '/api/save-video-link') {
        if (method !== 'POST') throw new HttpError(405, 'method_not_allowed', '请使用 POST');
        const { meta, binary } = await readPayload(req);
        if (binary) throw bad('请使用 JSON');
        if (typeof o.videoLinkHandler !== 'function') throw new HttpError(501, 'not_supported', '当前 Pepo 版本不支持按链接保存视频');
        const str = (v, n) => (typeof v === 'string' ? v.slice(0, n) : '');
        const m = {
          pageUrl: str(meta.pageUrl, 4000), title: str(meta.title, 300), poster: str(meta.poster, 4000), referer: str(meta.referer, 4000), uploader: str(meta.uploader, 100),
          direct: Array.isArray(meta.direct) ? meta.direct.filter(x => typeof x === 'string').slice(0, 6) : [], duration: Number(meta.duration) || 0,
          folderId: str(meta.folderId, 200), tags: Array.isArray(meta.tags) ? meta.tags.filter(x => typeof x === 'string').slice(0, 30) : [],
        };
        if (!/^https?:\/\//i.test(m.pageUrl)) throw bad('缺少视频页面地址');
        let r;
        try { r = await o.videoLinkHandler(m); } catch (e) { throw new HttpError(e && e.code === 'EURL' ? 400 : 500, 'video_link_failed', String((e && e.message) || '没能开始下载').slice(0, 300)); }
        return send(res, 200, { ok: true, job: r && r.id }, ctx);
      }
      if (path === '/api/video-link-status') {
        if (method !== 'GET') throw new HttpError(405, 'method_not_allowed', '请使用 GET');
        if (typeof o.videoLinkStatus !== 'function') throw new HttpError(501, 'not_supported', '当前 Pepo 版本不支持按链接保存视频');
        const st = await o.videoLinkStatus(String(url.searchParams.get('job') || '').slice(0, 64));
        if (!st) throw new HttpError(404, 'not_found', '没有这个下载任务(Pepo 可能重启过)');
        return send(res, 200, Object.assign({ ok: true }, st), ctx);
      }
      if (path === '/api/undo') {
        if (method !== 'POST') throw new HttpError(405, 'method_not_allowed', '请使用 POST');
        const { meta, binary } = await readPayload(req);
        if (binary) throw bad('撤销请使用 JSON');
        const ids = (Array.isArray(meta.ids) ? meta.ids : [meta.id]).filter(x => typeof x === 'string' && x && x.length <= 200 && !/[\u0000-\u001f]/.test(x)).slice(0, 500);
        if (!ids.length) throw bad('缺少要撤销的素材 id');
        if (typeof o.undoHandler !== 'function') throw new HttpError(501, 'not_supported', '当前 Pepo 版本不支持撤销');
        let n = 0;
        try { n = Number(await o.undoHandler(ids)) || 0; } catch (e) { throw new HttpError(500, 'undo_failed', String((e && e.message) || '撤销失败').slice(0, 300)); }
        ee.emit('undone', ids);
        return send(res, 200, { ok: true, undone: n }, ctx);
      }
      if (path === '/api/save-bookmark') {
        if (method !== 'POST') throw new HttpError(405, 'method_not_allowed', '请使用 POST');
        const { meta, binary } = await readPayload(req);
        if (binary) throw bad('书签请使用 JSON');
        const r = await deliver(buildBookmarkItem(meta));
        return send(res, 200, Object.assign({ ok: true }, r), ctx);
      }
      if (path === '/api/save-images') {
        if (method !== 'POST') throw new HttpError(405, 'method_not_allowed', '请使用 POST');
        const { meta, binary } = await readPayload(req);
        if (binary) throw bad('批量保存请使用 JSON');
        if (!Array.isArray(meta.images) || !meta.images.length) throw bad('images 必须是非空数组');
        if (meta.images.length > limits.maxBatch) throw bad('一次最多 ' + limits.maxBatch + ' 张');
        const shared = {
          pageUrl: meta.pageUrl, pageTitle: meta.pageTitle, tags: meta.tags, folderId: meta.folderId, via: meta.via || 'picker', note: meta.note,
        };
        // 公共字段先整体校验,避免每张都报同样的错
        commonFields(shared);
        const batchId = crypto.randomUUID(); const total = meta.images.length;
        const results = await Promise.all(meta.images.map(async (im, index) => {
          try {
            if (!im || typeof im !== 'object' || Array.isArray(im)) throw bad('images[' + index + '] 必须是对象');
            const merged = Object.assign({}, shared, im);
            // 每张图自带的 tags/folderId 优先,没有则用公共的
            if (im.tags === undefined) merged.tags = shared.tags;
            if (im.folderId === undefined) merged.folderId = shared.folderId;
            const item = await buildImageItem('image', merged, null, ctx);
            item.batch = { id: batchId, index, total };
            const r = await deliver(item);
            return Object.assign({ ok: true, index }, r);
          } catch (e) {
            const he = e instanceof HttpError ? e : new HttpError(500, 'internal', '内部错误');
            return { ok: false, index, error: { code: he.code, message: he.message } };
          }
        }));
        const okCount = results.filter(r => r.ok).length;
        return send(res, 200, { ok: okCount === total, batchId, total, savedCount: okCount, failedCount: total - okCount, results }, ctx);
      }
      throw new HttpError(404, 'not_found', '没有这个接口');
    } catch (e) {
      if (e instanceof HttpError && (e.code === 'forbidden_origin' || e.code === 'bad_host')) stats.rejected++;
      sendErr(res, e, ctx);
      if (e instanceof HttpError && (e.status === 413 || e.status === 415)) { res.once('finish', () => { try { req.socket.destroySoon(); } catch (x) { /* ignore */ } }); }
    }
  }

  async function getFolders() {
    if (typeof o.listFolders !== 'function') return [];
    const raw = (await o.listFolders()) || [];
    const arr = Array.isArray(raw) ? raw : [];
    const byId = new Map();
    const list = arr.filter(f => f && f.id != null).map(f => ({ id: String(f.id), name: String(f.name == null ? f.id : f.name).slice(0, 200), parentId: f.parentId == null || f.parentId === '' ? null : String(f.parentId) }));
    list.forEach(f => byId.set(f.id, f));
    return list.map(f => {
      const names = [f.name]; let p = f.parentId; let guard = 0;
      while (p && byId.has(p) && guard++ < 32) { names.unshift(byId.get(p).name); p = byId.get(p).parentId; }
      return Object.assign({}, f, { path: names.join(' / ') });
    });
  }
  async function getTags() {
    if (typeof o.listTags !== 'function') return [];
    const raw = (await o.listTags()) || [];
    const arr = Array.isArray(raw) ? raw : [];
    return arr.map(t => typeof t === 'string' ? { name: t, count: 0 } : (t && t.name != null ? { name: String(t.name), count: Number(t.count) || 0 } : null)).filter(Boolean).slice(0, 5000);
  }

  function start() {
    return new Promise((resolve, reject) => {
      if (server) return reject(new Error('已经启动'));
      let tries = 0;
      const attempt = (port) => {
        const s = http.createServer((req, res) => { handle(req, res); });
        s.keepAliveTimeout = 5000; s.headersTimeout = 30000; s.requestTimeout = 10 * 60 * 1000; s.maxHeadersCount = 50;
        s.on('clientError', (err, socket) => { try { socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n'); } catch (e) { /* ignore */ } });
        s.once('error', (err) => {
          if (err.code === 'EADDRINUSE' && port !== 0 && ++tries < o.portTries) return attempt(port + 1);
          reject(err);
        });
        s.listen(port, o.host, () => {
          s.removeAllListeners('error');
          s.on('error', (e) => log('server error', e.message));
          server = s; boundPort = s.address().port;
          resolve({ port: boundPort, host: o.host });
        });
      };
      attempt(o.port);
    });
  }
  function stop() {
    return new Promise((resolve) => {
      if (!server) return resolve();
      const s = server; server = null;
      s.close(() => resolve());
      if (s.closeAllConnections) s.closeAllConnections();
    });
  }

  const api = ee;
  Object.assign(api, {
    start, stop, stats,
    regenerateToken() { token = randomToken(); ee.emit('tokenChanged', token); return token; },
    newPairingCode() { pairing = { code: generatePairingCode(), expires: Date.now() + o.pairingTtlMs }; pairFails = 0; return pairing.code; },
    setHandlers(h) { if (h.importHandler) o.importHandler = h.importHandler; if (h.listFolders) o.listFolders = h.listFolders; if (h.listTags) o.listTags = h.listTags; if (h.undoHandler) o.undoHandler = h.undoHandler; },
  });
  Object.defineProperties(api, {
    port: { get: () => boundPort },
    host: { get: () => o.host },
    token: { get: () => token },
    pairingCode: { get: () => (pairing.code && Date.now() < pairing.expires ? pairing.code : null) },
    listening: { get: () => !!server },
    peakConcurrency: { get: () => sem.peak },
  });
  return api;
}

module.exports = {
  createCollector, API_VERSION, DEFAULT_PORT, PINNED_EXTENSION_ID, LIMITS,
  // 供测试与宿主复用
  sniffImage, sniffVideo, parseDataURL, downloadImage, generatePairingCode,
};
