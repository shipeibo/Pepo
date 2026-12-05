'use strict';
/* Pepo 智能搜索 · 第 2/3 层引擎:Chinese-CLIP(ViT-B/16, 512 维)文字搜图 + 以图搜图
 * 运行在独立子进程 smart_search_worker.js 里(onnxruntime 原生库崩了不带走主程序),也可在进程内直接用(测试)。
 *  - 文本塔: 永远 CPU(一次 ~10-30ms,不和显卡抢显存)
 *  - 图像塔: Windows 先试 DirectML(独显,RTX 5080 上每批 8 张 ~10ms 级),失败自动回退 CPU
 *  - 向量库: 每个素材库一个目录 <storeRoot>/<libId>/  meta.json(id/key 列表) + vec.f32(N×512,L2 归一化)
 *    key = 内容指纹(hash|size|mtime|thumb),变了才重算;删掉的素材在下次 sync 时剔除
 * 预处理与 cn_clip 官方一致: RGB,直接拉伸到 224×224(不裁切,bicubic),按 CLIP mean/std 归一化;透明图先铺白底 */
const fs = require('fs');
const path = require('path');
const U = require('./util');
const { Tokenizer } = require('./smart_search_tok');

const DIM = 512;
function readCfg(dir) { try { return JSON.parse(fs.readFileSync(path.join(dir, 'model_config.json'), 'utf8')); } catch (e) { return null; } }
function modelOk(dir) { return !!dir && fs.existsSync(path.join(dir, 'text.onnx')) && fs.existsSync(path.join(dir, 'visual.onnx')) && fs.existsSync(path.join(dir, 'vocab.txt')); }
function findModelDir(extra) {
  const c = [process.env.PEPO_CNCLIP].concat(extra || []);
  if (process.resourcesPath) c.push(path.join(process.resourcesPath, 'aimodels', 'cnclip'));
  c.push(path.join(__dirname, '..', 'aimodels', 'cnclip'), path.join(__dirname, '..', '..', 'aimodels', 'cnclip'));
  for (const d of c) if (d && modelOk(d)) return d;
  return null;
}
let ort = null, ortErr = null;
function loadOrt() {
  if (ort || ortErr) return ort;
  try { ort = require('onnxruntime-node'); } catch (e) { try { ort = U.dep('onnxruntime-node'); } catch (e2) { ortErr = e; } }
  return ort;
}
let sharp = null, sharpTried = false;
function getSharp() { if (!sharpTried) { sharpTried = true; try { sharp = U.dep('sharp', true); if (sharp) sharp.cache(false); } catch (e) { sharp = null; } } return sharp; }

// ---------- 预处理 ----------
function toTensorCHW(rgb, ch, cfg, out, off) {          // rgb: 224*224*ch 字节(行优先) -> out[off..] (3×224×224)
  const S = 224 * 224, mean = cfg.mean, std = cfg.std;
  for (let i = 0; i < S; i++) {
    const p = i * ch;
    out[off + i] = (rgb[p] / 255 - mean[0]) / std[0];
    out[off + S + i] = (rgb[p + 1] / 255 - mean[1]) / std[1];
    out[off + 2 * S + i] = (rgb[p + 2] / 255 - mean[2]) / std[2];
  }
}
// 纯 JS 回退:铺白底 + 面积平均缩放到 224×224(放大时双线性)
function jsFill224(rgba, w, h) {
  const T = 224, out = Buffer.alloc(T * T * 3);
  const px = (x, y, c) => { const i = (y * w + x) * 4, a = rgba[i + 3] / 255; return rgba[i + c] * a + 255 * (1 - a); };
  for (let ty = 0; ty < T; ty++) for (let tx = 0; tx < T; tx++) {
    const d = (ty * T + tx) * 3;
    if (w >= T && h >= T) {
      const x0 = Math.floor(tx * w / T), x1 = Math.max(x0 + 1, Math.floor((tx + 1) * w / T)), y0 = Math.floor(ty * h / T), y1 = Math.max(y0 + 1, Math.floor((ty + 1) * h / T));
      let r = 0, g = 0, b = 0, n = 0;
      for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) { r += px(x, y, 0); g += px(x, y, 1); b += px(x, y, 2); n++; }
      out[d] = r / n; out[d + 1] = g / n; out[d + 2] = b / n;
    } else {
      const fx = Math.min(w - 1, Math.max(0, (tx + 0.5) * w / T - 0.5)), fy = Math.min(h - 1, Math.max(0, (ty + 0.5) * h / T - 0.5));
      const x0 = Math.floor(fx), y0 = Math.floor(fy), x1 = Math.min(w - 1, x0 + 1), y1 = Math.min(h - 1, y0 + 1), ax = fx - x0, ay = fy - y0;
      for (let c = 0; c < 3; c++) out[d + c] = (px(x0, y0, c) * (1 - ax) + px(x1, y0, c) * ax) * (1 - ay) + (px(x0, y1, c) * (1 - ax) + px(x1, y1, c) * ax) * ay;
    }
  }
  return out;
}
async function load224(file) {
  const s = getSharp();
  if (s) {
    try {
      const buf = await s(file, { failOn: 'none', limitInputPixels: false }).rotate().flatten({ background: { r: 255, g: 255, b: 255 } })
        .resize(224, 224, { fit: 'fill', kernel: 'cubic' }).removeAlpha().raw().toBuffer({ resolveWithObject: true });
      return { rgb: buf.data, ch: buf.info.channels };
    } catch (e) { if (!/\.(jpe?g|png|bmp|tiff?)$/i.test(file)) throw e; }
  }
  const im = require('./imaging');
  const r = im.jsDecode(fs.readFileSync(file), path.extname(file).slice(1).toLowerCase());
  return { rgb: jsFill224(r.data, r.w, r.h), ch: 3 };
}
function l2norm(v, off, n) { let s = 0; for (let i = 0; i < n; i++) s += v[off + i] * v[off + i]; s = Math.sqrt(s) || 1; for (let i = 0; i < n; i++) v[off + i] /= s; return v; }

// ---------- 向量库 ----------
class VecStore {
  constructor(dir) {
    this.dir = dir; this.ids = []; this.keys = []; this.row = new Map(); this.fails = {}; this.vec = new Float32Array(DIM * 256); this.dirty = false; this.model = '';
  }
  get n() { return this.ids.length; }
  load(model) {
    this.model = model;
    try {
      const m = JSON.parse(fs.readFileSync(path.join(this.dir, 'meta.json'), 'utf8'));
      if (m.model !== model || m.dim !== DIM || !Array.isArray(m.ids)) return this;
      const b = fs.readFileSync(path.join(this.dir, 'vec.f32'));
      if (b.length !== m.ids.length * DIM * 4) return this;
      this.vec = new Float32Array(Math.max(256, m.ids.length * 1.25 | 0) * DIM);
      this.vec.set(new Float32Array(b.buffer, b.byteOffset, b.length / 4));
      this.ids = m.ids; this.keys = m.keys; this.fails = m.fails || {}; m.ids.forEach((id, i) => this.row.set(id, i));
    } catch (e) { /* 没有或损坏: 从空开始 */ }
    return this;
  }
  save() {
    if (!this.dirty) return; fs.mkdirSync(this.dir, { recursive: true });
    const v = Buffer.from(this.vec.buffer, 0, this.n * DIM * 4);
    U.writeFileAtomic ? U.writeFileAtomic(path.join(this.dir, 'vec.f32'), v) : fs.writeFileSync(path.join(this.dir, 'vec.f32'), v);
    const meta = JSON.stringify({ model: this.model, dim: DIM, n: this.n, ids: this.ids, keys: this.keys, fails: this.fails, saved: Date.now() });
    U.writeFileAtomic ? U.writeFileAtomic(path.join(this.dir, 'meta.json'), meta) : fs.writeFileSync(path.join(this.dir, 'meta.json'), meta);
    this.dirty = false;
  }
  keyOf(id) { const r = this.row.get(id); return r == null ? null : this.keys[r]; }
  put(id, key, v, off) {
    let r = this.row.get(id);
    if (r == null) {
      r = this.n; if ((r + 1) * DIM > this.vec.length) { const nv = new Float32Array(this.vec.length * 2); nv.set(this.vec); this.vec = nv; }
      this.ids.push(id); this.keys.push(key); this.row.set(id, r);
    } else this.keys[r] = key;
    this.vec.set(v.subarray(off, off + DIM), r * DIM); delete this.fails[id]; this.dirty = true;
  }
  remove(id) {
    const r = this.row.get(id); if (r == null) return; const last = this.n - 1;
    if (r !== last) { this.vec.copyWithin(r * DIM, last * DIM, last * DIM + DIM); this.ids[r] = this.ids[last]; this.keys[r] = this.keys[last]; this.row.set(this.ids[r], r); }
    this.ids.pop(); this.keys.pop(); this.row.delete(id); this.dirty = true;
  }
  vector(id) { const r = this.row.get(id); return r == null ? null : this.vec.slice(r * DIM, r * DIM + DIM); }
  // 余弦相似度(向量已归一化 = 点积);cand: Set|null 限定范围;exclude: 不返回的 id
  search(q, o) {
    o = o || {}; const k = Math.max(1, o.k || 100), min = o.min == null ? -1 : o.min, cand = o.cand || null, ex = o.exclude || null;
    const V = this.vec, ids = this.ids, n = this.n;
    // 容量 k 的小顶堆(分数, 行号):10 万条 × 512 维一次 ~40-60ms(单线程),不为每行建对象
    const hs = new Float32Array(k), hr = new Int32Array(k); let hn = 0;
    const down = i => { for (;;) { const l = 2 * i + 1, r = l + 1; let m = i; if (l < hn && hs[l] < hs[m]) m = l; if (r < hn && hs[r] < hs[m]) m = r; if (m === i) return; const ts = hs[i], tr = hr[i]; hs[i] = hs[m]; hr[i] = hr[m]; hs[m] = ts; hr[m] = tr; i = m; } };
    const up = i => { while (i > 0) { const p = (i - 1) >> 1; if (hs[p] <= hs[i]) return; const ts = hs[i], tr = hr[i]; hs[i] = hs[p]; hr[i] = hr[p]; hs[p] = ts; hr[p] = tr; i = p; } };
    for (let r = 0; r < n; r++) {
      if (cand || ex) { const id = ids[r]; if (cand && !cand.has(id)) continue; if (ex && ex.has(id)) continue; }
      let s = 0; const b = r * DIM; for (let i = 0; i < DIM; i += 4) s += V[b + i] * q[i] + V[b + i + 1] * q[i + 1] + V[b + i + 2] * q[i + 2] + V[b + i + 3] * q[i + 3];
      if (s < min) continue;
      if (hn < k) { hs[hn] = s; hr[hn] = r; up(hn++); } else if (s > hs[0]) { hs[0] = s; hr[0] = r; down(0); }
    }
    const out = []; for (let i = 0; i < hn; i++) out.push({ id: ids[hr[i]], score: hs[i] });
    return out.sort((a, b) => b.score - a.score);
  }
}

// ---------- 引擎 ----------
class Engine {
  constructor(o) {
    o = o || {}; this.log = o.log || (() => {}); this.storeRoot = o.storeRoot; this.device = o.device || 'auto';
    this.modelDir = o.modelDir || findModelDir(o.modelDirs); this.cfg = this.modelDir ? readCfg(this.modelDir) : null;
    this.model = (this.cfg && this.cfg.model_id || 'chinese-clip-vit-base-patch16') + '@' + (this.cfg && this.cfg.model_revision || '0');
    this.pre = (this.cfg && this.cfg.image && this.cfg.image.preprocess) || { mean: [0.48145466, 0.4578275, 0.40821073], std: [0.26862954, 0.26130258, 0.27577711] };
    this.tok = null; this.ts = null; this.vs = null; this.vsProvider = ''; this.dmlBroken = false; this.stores = new Map(); this.qcache = new Map();
    this.job = null; this.paused = false; this.batch = o.batch || 8;
  }
  status() {
    const O = loadOrt();
    return { model: this.model, modelDir: this.modelDir, modelOk: modelOk(this.modelDir), ort: !!O, ortError: ortErr ? String(ortErr.message) : '', sharp: !!getSharp(),
      provider: this.vsProvider, textReady: !!this.ts, imageReady: !!this.vs, paused: this.paused, job: this.job ? this.jobInfo() : null,
      stores: Array.from(this.stores.entries()).map(([id, s]) => ({ libId: id, n: s.n })) };
  }
  need() { if (!modelOk(this.modelDir)) throw Object.assign(new Error('智能搜图模型未安装(Chinese-CLIP)'), { code: 'ENOMODEL' }); if (!loadOrt()) throw Object.assign(new Error('AI 运行库未能加载:' + (ortErr && ortErr.message)), { code: 'ENOORT' }); }
  async textSession() {
    this.need(); if (this.ts) return this.ts;
    const t0 = Date.now();
    this.ts = await ort.InferenceSession.create(path.join(this.modelDir, 'text.onnx'), { executionProviders: ['cpu'], graphOptimizationLevel: 'all', intraOpNumThreads: 2 });
    this.tok = new Tokenizer(path.join(this.modelDir, 'vocab.txt'), { contextLength: (this.cfg && this.cfg.text && this.cfg.text.context_length) || 52 });
    this.log('cnclip text session', Date.now() - t0 + 'ms'); return this.ts;
  }
  async visualSession() {
    this.need(); if (this.vs) return this.vs;
    const file = path.join(this.modelDir, 'visual.onnx'); const plans = [];
    // K52:低配且没有独显时不用 DirectML(核显跑模型会和界面抢 GPU,整机卡顿),改走 CPU 少线程
    if (process.platform === 'win32' && this.device !== 'cpu' && !this.dmlBroken && !(this.device === 'auto' && process.env.PEPO_LOWSPEC_ON === '1' && process.env.PEPO_LOWSPEC_DGPU !== '1')) {
      const id = /^\d+$/.test(String(this.device)) ? +this.device : 0;
      plans.push({ label: 'DirectML ' + id, opt: { executionProviders: [{ name: 'dml', deviceId: id }], enableMemPattern: false, executionMode: 'sequential', graphOptimizationLevel: 'all' } });
    }
    // CPU 回退时只用一半核心(至少 1、至多 4):后台建索引时主进程/界面/导入仍然流畅
    const thr = process.env.PEPO_LOWSPEC_ON === '1' ? Math.max(1, Math.min(2, Math.floor(require('os').cpus().length / 4))) /* K52 低配 1~2 线程 */ : Math.max(1, Math.min(4, Math.floor(require('os').cpus().length / 2)));
    plans.push({ label: 'CPU', opt: { executionProviders: ['cpu'], graphOptimizationLevel: 'all', intraOpNumThreads: thr, interOpNumThreads: 1 } });
    let err = null;
    for (const p of plans) {
      try { const t0 = Date.now(); this.vs = await ort.InferenceSession.create(file, p.opt); this.vsProvider = p.label; this.log('cnclip visual session', p.label, Date.now() - t0 + 'ms'); return this.vs; }
      catch (e) { err = e; this.log('cnclip visual session failed', p.label, String(e && e.message || e).slice(0, 300)); }
    }
    throw err;
  }
  async encodeText(q) {
    q = String(q || '').trim(); if (!q) throw new Error('空查询');
    if (this.qcache.has(q)) return this.qcache.get(q);
    const s = await this.textSession();
    // 两种说法取平均:原词 + “一张…的图片”(CLIP 训练语料多为图片描述,短词加模板更稳)
    const texts = [q, '一张' + q + '的图片'];
    const e = this.tok.encode(texts), d = e.dims;
    const r = await s.run({ input_ids: new ort.Tensor('int64', e.input_ids, d), attention_mask: new ort.Tensor('int64', e.attention_mask, d), token_type_ids: new ort.Tensor('int64', e.token_type_ids, d) });
    const f = r[s.outputNames[0]].data; const v = new Float32Array(DIM);
    for (let t = 0; t < texts.length; t++) { l2norm(f, t * DIM, DIM); for (let i = 0; i < DIM; i++) v[i] += f[t * DIM + i]; }
    l2norm(v, 0, DIM);
    this.qcache.set(q, v); if (this.qcache.size > 200) this.qcache.delete(this.qcache.keys().next().value);
    return v;
  }
  async encodeFiles(files) {                       // -> {vec: Float32Array(n*512), ok:[bool], err:[str]}
    const n = files.length, x = new Float32Array(n * 3 * 224 * 224), ok = new Array(n).fill(false), err = new Array(n).fill('');
    await Promise.all(files.map(async (f, i) => { try { const r = await load224(f); toTensorCHW(r.rgb, r.ch, this.pre, x, i * 3 * 224 * 224); ok[i] = true; } catch (e) { err[i] = String(e && e.message || e).slice(0, 200); } }));
    const idx = ok.map((v, i) => v ? i : -1).filter(i => i >= 0); const vec = new Float32Array(n * DIM);
    if (!idx.length) return { vec, ok, err };
    const xb = idx.length === n ? x : (() => { const y = new Float32Array(idx.length * 3 * 224 * 224); idx.forEach((i, j) => y.set(x.subarray(i * 150528, (i + 1) * 150528), j * 150528)); return y; })();
    const run = async () => { const s = await this.visualSession(); const r = await s.run({ pixel_values: new ort.Tensor('float32', xb, [idx.length, 3, 224, 224]) }); return r[s.outputNames[0]].data; };
    let f;
    try { f = await run(); }
    catch (e) {                                    // DirectML 运行期出错: 换 CPU 再来一次
      if (this.vsProvider === 'CPU') throw e;
      this.log('cnclip visual run failed on', this.vsProvider, String(e && e.message || e).slice(0, 300), '-> CPU');
      this.dmlBroken = true; try { this.vs.release && this.vs.release(); } catch (x2) { /* */ } this.vs = null; f = await run();
    }
    idx.forEach((i, j) => { vec.set(f.subarray(j * DIM, (j + 1) * DIM), i * DIM); l2norm(vec, i * DIM, DIM); });
    return { vec, ok, err };
  }
  store(libId) {
    if (!libId) throw new Error('缺少素材库 id');
    let s = this.stores.get(libId); if (s) return s;
    s = new VecStore(path.join(this.storeRoot, String(libId).replace(/[^\w.-]/g, '_'))).load(this.model);
    this.stores.set(libId, s);
    while (this.stores.size > 2) { const k = this.stores.keys().next().value; if (this.job && this.job.libId === k) break; this.stores.get(k).save(); this.stores.delete(k); }
    return s;
  }
  // items: [{id, file, key}] 当前库全部可索引素材 → 剔除已删除、排队新增/变化的
  sync(libId, items, onProgress) {
    this.need();                                   // 没模型/运行库就别去读图
    const s = this.store(libId); const want = new Map(items.map(i => [i.id, i]));
    for (const id of s.ids.slice()) if (!want.has(id)) s.remove(id);
    for (const id of Object.keys(s.fails)) if (!want.has(id)) delete s.fails[id];
    const todo = items.filter(i => i.file && s.keyOf(i.id) !== i.key && s.fails[i.id] !== i.key);
    if (this.job && this.job.libId !== libId) this.job.cancel = true;
    if (this.job && this.job.libId === libId && !this.job.cancel) { this.job.todo = todo; this.job.total = this.job.done + todo.length; this.job.onProgress = onProgress || this.job.onProgress; return this.jobInfo(); }
    s.save();
    if (!todo.length) { onProgress && onProgress({ libId, done: 0, total: 0, indexed: s.n, running: false }); return { libId, total: 0, done: 0, indexed: s.n, running: false }; }
    const job = this.job = { libId, todo, done: 0, total: todo.length, failed: 0, t0: Date.now(), cancel: false, onProgress };
    this.runJob(job).catch(e => { this.log('cnclip index job error', String(e && e.stack || e)); job.error = String(e && e.message || e); job.onProgress && job.onProgress(Object.assign(this.jobInfo(job), { running: false, error: job.error })); if (this.job === job) this.job = null; });
    return this.jobInfo(job);
  }
  jobInfo(j) { j = j || this.job; if (!j) return null; const s = this.stores.get(j.libId); return { libId: j.libId, done: j.done, total: j.total, failed: j.failed, indexed: s ? s.n : 0, running: this.job === j && !j.cancel, paused: this.paused, provider: this.vsProvider, ms: Date.now() - j.t0 }; }
  async runJob(job) {
    const s = this.store(job.libId); let lastSave = Date.now(), lastProg = 0;
    while (job.todo.length && !job.cancel) {
      if (this.paused) { await new Promise(r => setTimeout(r, 300)); continue; }
      const b = job.todo.splice(0, this.batch);
      const r = await this.encodeFiles(b.map(i => i.file));
      b.forEach((it, i) => { if (r.ok[i]) s.put(it.id, it.key, r.vec, i * DIM); else { s.fails[it.id] = it.key; job.failed++; s.dirty = true; } });
      job.done += b.length;
      if (Date.now() - lastSave > 5000) { s.save(); lastSave = Date.now(); }
      if (job.onProgress && Date.now() - lastProg > 400) { lastProg = Date.now(); job.onProgress(this.jobInfo(job)); }
      await new Promise(r2 => setImmediate(r2));   // 让搜索请求插队
    }
    s.save();
    if (this.job === job) this.job = null;
    job.onProgress && job.onProgress(Object.assign(this.jobInfo(job), { running: false }));
  }
  pause(on) { this.paused = !!on; return this.status(); }
  async searchText(libId, q, o) { const v = await this.encodeText(q); return this.store(libId).search(v, o); }
  async searchImage(libId, src, o) {
    const s = this.store(libId); let v = src.id ? s.vector(src.id) : null;
    if (!v) { const f = src.file; if (!f) throw new Error('这张图还没建好智能索引'); const r = await this.encodeFiles([f]); if (!r.ok[0]) throw new Error('读不了这张图:' + r.err[0]); v = r.vec.slice(0, DIM); }
    o = Object.assign({}, o); if (src.id) o.exclude = new Set([src.id]);
    return s.search(v, o);
  }

  // ---------- 零样本智能分类(Pixcall 式自动打标) ----------
  async ensureLabelVecs(labels) {
    // labels: [{name, prompts:[...]}]; 返回 Map name -> Float32Array(DIM)
    const out = new Map();
    for (const lb of labels) {
      if (this._labelCache && this._labelCache.has(lb.name)) { out.set(lb.name, this._labelCache.get(lb.name)); continue; }
      const texts = (lb.prompts && lb.prompts.length) ? lb.prompts : [lb.name];
      const vecs = [];
      for (const tx of texts) vecs.push(await this.encodeText(tx));
      const v = new Float32Array(DIM);
      for (const u of vecs) for (let i = 0; i < DIM; i++) v[i] += u[i];
      l2norm(v, 0, DIM);
      if (!this._labelCache) this._labelCache = new Map();
      this._labelCache.set(lb.name, v); out.set(lb.name, v);
    }
    return out;
  }
  async classify(libId, ids, labels, o) {
    o = o || {};
    const s = this.store(libId);
    const lab = await this.ensureLabelVecs(labels);
    const names = [...lab.keys()];
    const result = [];
    for (const id of ids) {
      const v = s.vector(id);
      if (!v) { result.push({ id, scores: {}, missing: true }); continue; }
      const scores = {};
      for (const name of names) {
        const u = lab.get(name); let dot = 0;
        for (let i = 0; i < DIM; i++) dot += v[i] * u[i];
        scores[name] = Math.round(dot * 1e4) / 1e4;
      }
      result.push({ id, scores, missing: false });
    }
    return { items: result, indexed: s.n, labels: names };
  }
  // 20261204-p1C：截图入库前「查重 + AI 建议标签」——同一张图只编码一次，同时做近邻检索和零样本打分
  async probeFile(libId, file, labels, o) {
    o = o || {};
    const r = await this.encodeFiles([file]); if (!r.ok[0]) throw new Error('读不了这张图:' + r.err[0]);
    const v = r.vec.slice(0, DIM);
    const s = this.store(libId);
    const hits = s.n ? s.search(v, { k: o.k || 6 }) : [];
    const scores = {};
    if (labels && labels.length) {
      const lab = await this.ensureLabelVecs(labels);
      for (const [name, u] of lab) { let dot = 0; for (let i = 0; i < DIM; i++) dot += v[i] * u[i]; scores[name] = Math.round(dot * 1e4) / 1e4; }
    }
    return { hits, scores, indexed: s.n };
  }
  flush() { for (const s of this.stores.values()) { try { s.save(); } catch (e) { /* */ } } }

  dispose() {
    try { this.flush(); } catch (e) { /* */ }
    for (const k of ['ts', 'vs']) {
      try { const sess = this[k]; if (sess) { if (sess.release) sess.release(); else if (sess.dispose) sess.dispose(); } } catch (e) { /* */ }
      this[k] = null;
    }
    this.vsProvider = null;
  }
}
module.exports = { Engine, VecStore, findModelDir, modelOk, load224, toTensorCHW, jsFill224, DIM };
