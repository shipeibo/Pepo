'use strict';
// 离线 AI(去除产品 / 抠图)主进程部分: onnxruntime-node,Windows 走 DirectML(独显),失败回退 CPU
const path = require('path');
const fs = require('fs');
const { spawn } = require('child_process');

let ort = null, ortErr = null;
function loadOrt() {
  if (ort || ortErr) return ort;
  try { ort = require('onnxruntime-node'); } catch (e) { ortErr = e; }
  return ort;
}
function modelDir() {
  const c = [];
  if (process.env.PEPO_AIMODELS) c.push(process.env.PEPO_AIMODELS);
  if (process.resourcesPath) c.push(path.join(process.resourcesPath, 'aimodels'));
  c.push(path.join(__dirname, '..', 'aimodels'), path.join(__dirname, 'aimodels'));
  for (const d of c) if (fs.existsSync(path.join(d, 'isnet-general-use.onnx'))) return d;
  // 1.5.16 精简安装: 模型按需下载到 resources\aimodels(目录本身随安装包,内有 bench.onnx)
  for (const d of c) if (fs.existsSync(path.join(d, 'bench.onnx')) || fs.existsSync(path.join(d, 'birefnet-lite.onnx')) || fs.existsSync(path.join(d, 'lama_static.onnx'))) return d;
  return null;
}
// inpaint: 静态形状(batch=1)且把 Einsum 换成等价 MatMul 的 LaMa,DirectML 对动态形状/Einsum 支持差;旧文件名作为备选
const MODELS = { segment: 'isnet-general-use.onnx', inpaint: 'lama_static.onnx', bench: 'bench.onnx', segment_hq: 'birefnet-general.onnx' };
// segment_hq: BiRefNet(MIT)高精度分割,1024 输入。PEPO_CUT_HQ=0 关闭(回到 IS-Net)。会话用完 90 秒后释放(占内存大)
const HQ_FILES = [['birefnet-general.onnx', 1024], ['birefnet-lite.onnx', 1024]];
let hqRelTimer = null;
function scheduleHqRelease(file) { clearTimeout(hqRelTimer); hqRelTimer = setTimeout(() => { try { dropSessions(file + '|'); } catch (e) {} }, 90000); if (hqRelTimer.unref) hqRelTimer.unref(); }
const MODEL_ALT = { inpaint: 'lama_fp32.onnx' };
function modelFile(dir, kind) {
  if (kind === 'segment_hq') { if (process.env.PEPO_CUT_HQ === '0') return null; for (const [f] of HQ_FILES) if (fs.existsSync(path.join(dir, f))) return path.join(dir, f); return null; }
  const f = path.join(dir, MODELS[kind]);
  if (fs.existsSync(f)) return f;
  if (MODEL_ALT[kind] && fs.existsSync(path.join(dir, MODEL_ALT[kind]))) return path.join(dir, MODEL_ALT[kind]);
  return null;
}

// ---- 纯函数(可在 Linux 上单测) ----
// 从测速结果里选设备。bench: [{id, ms}] ms 越小越快; pref: 'auto' | 'cpu' | 数字 id
function chooseDevice(bench, pref) {
  const ok = (bench || []).filter(b => b && isFinite(b.ms));
  if (pref === 'cpu') return { kind: 'cpu' };
  if (pref !== 'auto' && pref != null && ok.some(b => String(b.id) === String(pref))) return { kind: 'dml', id: +pref };
  if (!ok.length) return { kind: 'cpu' };
  const best = ok.slice().sort((a, b) => a.ms - b.ms || a.id - b.id)[0];
  return { kind: 'dml', id: best.id };
}
// 把设备选择变成按顺序尝试的 provider 配置列表,最后一定是 cpu。
// 同一块显卡先用完整图优化,失败再用较保守的设置;自动模式下再依次试其它 DirectML 设备(按测速快慢)
function providerPlan(dev, platform, others) {
  const plan = [];
  const add = id => {
    plan.push({ key: 'dml' + id + 'a', label: 'DirectML 设备 ' + id, ep: [{ name: 'dml', deviceId: id }], dml: true, level: 'all' });
    plan.push({ key: 'dml' + id + 'b', label: 'DirectML 设备 ' + id + '(保守模式)', ep: [{ name: 'dml', deviceId: id }], dml: true, level: 'basic' });
  };
  if (dev && dev.kind === 'dml' && platform === 'win32') {
    add(dev.id);
    for (const o of (others || [])) if (o !== dev.id) add(o);
  }
  plan.push({ key: 'cpu', label: 'CPU', ep: ['cpu'], dml: false, level: 'all' });
  return plan;
}

const sessions = new Map();   // key -> session ; 只保留最近 3 个,避免占用太多显存/内存
async function makeSession(file, plan, log, fails) {
  const O = loadOrt();
  if (!O) throw new Error('AI 运行库未能加载:' + (ortErr && ortErr.message));
  let lastErr = null;
  for (const p of plan) {
    const key = file + '|' + p.key;
    if (sessions.has(key)) { const s = sessions.get(key); sessions.delete(key); sessions.set(key, s); return { session: s, plan: p }; }
    try {
      const opt = { executionProviders: p.ep, graphOptimizationLevel: p.level || 'all' };
      if (p.dml) { opt.enableMemPattern = false; opt.executionMode = 'sequential'; }
      if (p.dml && /lama_fp32/.test(file)) opt.freeDimensionOverrides = { batch: 1 };   // 旧版动态形状模型: DirectML 需要固定形状
      if (/birefnet/i.test(file)) { opt.enableCpuMemArena = false; opt.enableMemPattern = false; }   // 高精度模型峰值内存大: 跑完即还给系统
      const t0 = Date.now();
      const s = await O.InferenceSession.create(file, opt);
      log && log('ai session', path.basename(file), p.label, (Date.now() - t0) + 'ms');
      sessions.set(key, s);
      while (sessions.size > 3) { const k0 = sessions.keys().next().value; const old = sessions.get(k0); sessions.delete(k0); try { old.release && old.release(); } catch (e) {} }
      return { session: s, plan: p };
    } catch (e) { lastErr = e; const msg = String(e && e.message || e).slice(0, 300); fails && fails.push(p.label + ' 创建会话失败:' + msg); log && log('ai session failed', path.basename(file), p.label, msg); }
  }
  throw lastErr || new Error('无法创建 AI 会话');
}
function dropSessions(prefix) { for (const k of Array.from(sessions.keys())) if (!prefix || k.includes(prefix)) { try { sessions.get(k).release(); } catch (e) {} sessions.delete(k); } }

let benchCache = null, benchPromise = null;
function listVideoControllers() {
  return new Promise(resolve => {
    if (process.platform !== 'win32') return resolve([]);
    let out = '', done = false;
    const fin = () => { if (done) return; done = true; try { const j = JSON.parse(out); resolve((Array.isArray(j) ? j : [j]).filter(Boolean).map(x => ({ name: x.Name, driver: x.DriverVersion }))); } catch (e) { resolve([]); } };
    try {
      const c = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', 'Get-CimInstance Win32_VideoController | Select-Object Name,DriverVersion | ConvertTo-Json -Compress'], { windowsHide: true });
      c.stdout.on('data', d => { out += d; }); c.on('error', fin); c.on('close', fin);
      setTimeout(() => { try { c.kill(); } catch (e) {} fin(); }, 8000);
    } catch (e) { resolve([]); }
  });
}
// 设备探测: Windows 上依次尝试 DirectML 设备 0..7,用小模型测速;选最快的(通常就是独显)
function probeDevices(log, refresh) {
  if (refresh) { benchCache = null; benchPromise = null; }
  if (!benchPromise) benchPromise = probeDevices0(log).catch(e => { benchPromise = null; throw e; });
  return benchPromise;
}
async function probeDevices0(log) {
  const res = { platform: process.platform, controllers: [], dml: [], ortOk: !!loadOrt(), error: ortErr ? String(ortErr.message) : '' };
  res.controllers = await listVideoControllers();
  const dir = modelDir();
  if (process.platform === 'win32' && res.ortOk && dir && fs.existsSync(path.join(dir, MODELS.bench))) {
    const O = ort, file = path.join(dir, MODELS.bench);
    const x = new O.Tensor('float32', new Float32Array(3 * 512 * 512).fill(0.5), [1, 3, 512, 512]);
    let misses = 0;
    for (let id = 0; id < 8 && misses < 2; id++) {
      try {
        const s = await O.InferenceSession.create(file, { executionProviders: [{ name: 'dml', deviceId: id }], enableMemPattern: false, executionMode: 'sequential' });
        await s.run({ x });                         // 预热
        const t0 = process.hrtime.bigint();
        for (let i = 0; i < 4; i++) await s.run({ x });
        const ms = Number(process.hrtime.bigint() - t0) / 1e6 / 4;
        try { s.release && s.release(); } catch (e) {}
        res.dml.push({ id, ms: Math.round(ms * 10) / 10 });
      } catch (e) { misses++; log && log('ai probe dml', id, 'failed:', String(e && e.message || e).slice(0, 200)); }
    }
  }
  const t0 = Date.now();
  if (res.ortOk && dir && fs.existsSync(path.join(dir, MODELS.bench))) {
    try {
      const O = ort, s = await O.InferenceSession.create(path.join(dir, MODELS.bench), { executionProviders: ['cpu'] });
      const x = new O.Tensor('float32', new Float32Array(3 * 512 * 512).fill(0.5), [1, 3, 512, 512]);
      await s.run({ x }); const t1 = process.hrtime.bigint(); await s.run({ x });
      res.cpuMs = Math.round(Number(process.hrtime.bigint() - t1) / 1e5) / 10;
      try { s.release && s.release(); } catch (e) {}
    } catch (e) { log && log('ai probe cpu failed', String(e && e.message || e).slice(0, 200)); }
  }
  res.recommended = chooseDevice(res.dml, 'auto');
  log && log('ai devices: controllers=' + JSON.stringify(res.controllers.map(c => c.name)) + ' dml=' + JSON.stringify(res.dml) + ' cpuMs=' + res.cpuMs + ' recommended=' + JSON.stringify(res.recommended) + ' (' + (Date.now() - t0) + 'ms cpu probe)');
  benchCache = res;
  return res;
}

async function runModel(kind, inputs, pref, log) {
  const dir = modelDir();
  if (!dir) throw new Error('没有找到 AI 模型文件(安装目录 resources\\aimodels 不存在),请重新安装。');
  const file = modelFile(dir, kind);
  if (!file) throw new Error('缺少模型文件:' + MODELS[kind]);
  if (kind === 'segment_hq' && process.env.PEPO_CUT_HQ_DML !== '1') pref = 'cpu';
  const probe = await probeDevices(log, false);
  const dev = chooseDevice(probe.dml, pref);
  const others = (pref === 'auto' || pref == null) ? (probe.dml || []).filter(b => b && isFinite(b.ms)).sort((a, b) => a.ms - b.ms).map(b => b.id) : [];
  const plan = providerPlan(dev, process.platform, others);
  const O = loadOrt(); if (!O) throw new Error('AI 运行库未能加载:' + (ortErr && ortErr.message));
  const feeds = {};
  for (const k of Object.keys(inputs)) feeds[k] = new O.Tensor('float32', inputs[k].data, inputs[k].dims);
  const fails = [];
  let attempt = plan.slice();
  if (pref === 'cpu') fails.push('已手动选择 CPU');
  else if (process.platform !== 'win32') fails.push('当前系统不是 Windows,不支持 DirectML');
  else if (!dev || dev.kind !== 'dml') fails.push('没有可用的 DirectML 设备' + (probe.ortOk ? '' : '(AI 运行库未加载)'));
  for (;;) {
    const { session, plan: used } = await makeSession(file, attempt, log, fails);
    try {
      const t0 = Date.now();
      const out = await session.run(feeds);
      const first = session.outputNames[0], o = out[first];
      log && log('ai run', kind, used.label, (Date.now() - t0) + 'ms', fails.length ? 'fallback: ' + fails.join(' | ') : '');
      if (kind === 'segment_hq') scheduleHqRelease(file);
      return { data: new Float32Array(o.data), dims: Array.from(o.dims), provider: used.label, ms: Date.now() - t0, fallbackReason: used.dml ? '' : fails.join(';\n'), tried: fails.slice() };
    } catch (e) {
      const msg = String(e && e.message || e).slice(0, 300);
      log && log('ai run failed', kind, used.label, msg);
      if (!used.dml && used.key === 'cpu') throw e;
      fails.push(used.label + ' 运行失败:' + msg);
      dropSessions(file + '|' + used.key);        // 该设置运行失败(驱动/不支持的算子): 换下一个再试,最后回退 CPU
      const i = attempt.findIndex(p => p.key === used.key);
      attempt = attempt.slice(i + 1);
      if (!attempt.length) throw e;
    }
  }
}
function status() { const O = loadOrt(); const d0 = modelDir(); const hq = d0 && modelFile(d0, 'segment_hq'); const hqE = hq && HQ_FILES.find(x => x[0] === path.basename(hq));
  return { ok: !!O, error: ortErr ? String(ortErr.message) : '', modelDir: d0, hqName: hq ? path.basename(hq) : '', hqSize: hqE ? hqE[1] : 0, models: Object.fromEntries(Object.keys(MODELS).map(k => { const d = modelDir(); return [k, !!(d && modelFile(d, k))]; })) }; }
module.exports = { chooseDevice, providerPlan, probeDevices, runModel, status, modelDir, dropSessions };
