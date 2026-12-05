'use strict';
// ncnn-vulkan 显卡枚举与选择(纯函数 + 一个运行器,便于在 Linux 上用假程序验证)
const { spawn } = require('child_process');

// 解析 ncnn 启动时打印的设备行: "[0 NVIDIA GeForce RTX 5080]  queueC=2[8]  queueG=0[16] ..."
function parseDevices(text) {
  const out = [], seen = new Set();
  const re = /^\[(\d+) (.+?)\]\s+queueC=/gm;
  let m;
  while ((m = re.exec(text || '')) !== null) {
    const index = parseInt(m[1], 10);
    if (seen.has(index)) continue;
    seen.add(index);
    const name = m[2].trim();
    out.push({ index, name, kind: gpuKind(name) });
  }
  return out.sort((a, b) => a.index - b.index);
}
// 名称判定: discrete 独显 / integrated 核显 / software 软件渲染 / unknown
function gpuKind(name) {
  const n = String(name || '');
  if (/llvmpipe|swiftshader|lavapipe|softpipe|software|microsoft basic|warp/i.test(n)) return 'software';
  if (/NVIDIA|GeForce|\bRTX\b|\bGTX\b|Quadro|Tesla|\bTITAN\b/i.test(n)) return 'discrete';
  if (/RX\s*Vega|Radeon\(TM\)\s*Graphics|Radeon\s+Graphics|Radeon\s+\d{3}M|\bVega\b|\bUHD\b|\bIris\b|HD Graphics|Intel\(R\)\s+Graphics|Intel.*Xe Graphics/i.test(n)) return 'integrated';
  if (/Radeon\s+RX|Radeon\s+Pro|Radeon\s+PRO|Radeon\s+VII|Radeon\s+R\d|\bArc\b|Intel.*Arc/i.test(n)) return 'discrete';
  return 'unknown';
}
const KIND_SCORE = { discrete: 100, unknown: 50, integrated: 30, software: 0 };
function scoreDevice(d) {
  let s = KIND_SCORE[d.kind] || 0;
  if (/RTX\s*(50|40|30)\d\d|RX\s*(9|7|6)\d\d\d/i.test(d.name)) s += 5;   // 新一代独显略微优先
  return s;
}
// 选最好的设备: 分数最高,同分取编号小的。没有设备返回 null
function pickDevice(devs) {
  let best = null;
  for (const d of devs || []) if (!best || scoreDevice(d) > scoreDevice(best)) best = d;
  return best;
}
// 回退顺序: 先选中的,再按分数排其余的;软件渲染(CPU 模拟)放最后且仅在没有别的设备时才用
function fallbackOrder(devs, firstIndex) {
  const rest = (devs || []).filter(d => d.index !== firstIndex).sort((a, b) => scoreDevice(b) - scoreDevice(a) || a.index - b.index);
  const first = (devs || []).find(d => d.index === firstIndex);
  const list = first ? [first].concat(rest) : rest;
  const real = list.filter(d => d.kind !== 'software');
  return real.length ? real : list;
}
// 默认分块: 独显设大(大显存);核显交给 ncnn 按显存自动选;失败时由重试阶梯逐级减小
function defaultTile(dev, inMp) {
  if (!dev) return inMp >= 4 ? 200 : 0;
  if (dev.kind === 'discrete') return /RTX\s*(50|40|30)\d\d|RX\s*(9|7)\d\d\d/i.test(dev.name) ? 512 : 400;
  if (dev.kind === 'integrated' || dev.kind === 'software') return 0;
  return 256;
}
const TILE_LADDER = [800, 512, 400, 256, 200, 128, 100, 64];
function smallerTile(t) {
  if (!t) return 100;                       // 自动失败后固定到 100
  for (const x of TILE_LADDER) if (x < t) return x;
  return 0;                                 // 已是最小
}
// 速度预估(秒/输入百万像素,x4plus 同级模型),按设备类型。仅供参考
const SEC_PER_MP = { discrete: 1.5, integrated: 20, unknown: 8, software: 500 };
const MODEL_FACTOR = { 'realesrgan-x4plus': 1, 'ultrasharp-4x': 1, '4x_NMKD-Siax_200k': 1.6, 'realesr-general-x4v3': 0.12, 'realesrgan-x4plus-anime': 0.3 };
function estimateSeconds(dev, model, inMp) {
  const k = dev ? dev.kind : 'unknown';
  return Math.max(1, (SEC_PER_MP[k] || 8) * (MODEL_FACTOR[model] || 1) * inMp);
}
// 枚举: 用 -g 99 触发 "invalid gpu device" 立即退出,同时 ncnn 已把所有 Vulkan 设备打印出来(不加载模型,很快)
function enumerate(u, log) {
  return new Promise(resolve => {
    let text = '', done = false, child, tm;
    const fin = () => {
      if (done) return; done = true; clearTimeout(tm);
      const devs = parseDevices(text);
      if (log) log('vulkan devices:', JSON.stringify(devs.map(d => d.index + ':' + d.name + '(' + d.kind + ')')), devs.length ? '' : ('raw: ' + text.slice(-400).replace(/\s+/g, ' ')));
      resolve(devs);
    };
    try { child = spawn(u.exe, ['-i', 'x.png', '-o', 'y.png', '-m', u.models, '-n', 'realesrgan-x4plus', '-g', '99'], { cwd: u.dir, windowsHide: true }); }
    catch (e) { if (log) log('enumerate spawn failed', e); return resolve([]); }
    child.stdout.on('data', d => { text += d; }); child.stderr.on('data', d => { text += d; });
    child.on('error', () => fin()); child.on('close', () => fin());
    tm = setTimeout(() => { try { child.kill(); } catch (e) {} fin(); }, 15000);
  });
}
module.exports = { SEC_PER_MP, MODEL_FACTOR, parseDevices, gpuKind, scoreDevice, pickDevice, fallbackOrder, defaultTile, smallerTile, estimateSeconds, enumerate };
