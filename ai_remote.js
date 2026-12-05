'use strict';
// 主进程侧: 把 ai.js 的接口转给 ai_worker.js 子进程
const path = require('path');
const { fork } = require('child_process');
const ai = require('./ai');
let child = null, seq = 0; const pend = new Map(); let logf = () => {}; let everReady = false, useLocal = false;
function spawn() {
  const env = Object.assign({}, process.env, { ELECTRON_RUN_AS_NODE: '1' });
  const d = ai.modelDir(); if (d) env.PEPO_AIMODELS = d;
  const c = fork(path.join(__dirname, 'ai_worker.js'), [], { env, serialization: 'advanced', stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
  c.on('message', m => {
    if (m.ready) { everReady = true; return; }
    if (m.log) return logf('[ai]', m.log);
    const p = pend.get(m.id); if (!p) return; pend.delete(m.id);
    m.ok ? p.res(m.r) : p.rej(new Error(m.err));
  });
  const dead = why => { if (child === c) child = null; if (!everReady) { useLocal = true; logf('[ai] worker never started (' + why + '), falling back to in-process'); } for (const [id, p] of pend) { pend.delete(id); const e = new Error('AI 子进程已退出(' + why + '),请重试'); e.unavailable = !everReady; p.rej(e); } };
  c.on('exit', (code, sig) => dead(sig || code)); c.on('error', e => dead(e.message));
  return c;
}
async function call(msg) {
  if (useLocal) return local(msg);
  try { return await call0(msg); } catch (e) { if (e && e.unavailable) return local(msg); throw e; }
}
async function local(msg) {
  if (msg.op === 'status') return ai.status();
  if (msg.op === 'probe') return ai.probeDevices(logf, !!msg.refresh);
  const inputs = {}; for (const k of Object.keys(msg.inputs)) inputs[k] = { data: new Float32Array(msg.inputs[k].data), dims: msg.inputs[k].dims };
  return ai.runModel(msg.kind, inputs, msg.pref, logf);
}
/* K.74 / 1.5.18:AI 模型子进程(ORT 会话常驻几百 MB)空闲 3 分钟就退出,下次用时再起 */
const IDLE_MS = +(process.env.PEPO_AI_IDLE_MS || 180000); let lastUse = 0, idleT = null;
function armIdle() {
  if (idleT) return;
  idleT = setInterval(() => {
    if (!child) { clearInterval(idleT); idleT = null; return; }
    if (pend.size || Date.now() - lastUse < IDLE_MS) return;
    const c = child; child = null; c.removeAllListeners('exit'); c.removeAllListeners('error');
    try { c.kill(); } catch (e) { /* */ }
    clearInterval(idleT); idleT = null; logf('[ai] 空闲 ' + Math.round(IDLE_MS / 1000) + ' 秒,已退出 AI 模型进程');
  }, Math.min(30000, Math.max(1000, IDLE_MS / 4)));
  if (idleT.unref) idleT.unref();
}
function call0(msg) {
  if (!child) child = spawn();
  lastUse = Date.now(); armIdle();
  const id = ++seq;
  return new Promise((res, rej) => { pend.set(id, { res: r => { lastUse = Date.now(); res(r); }, rej: e => { lastUse = Date.now(); rej(e); } }); try { child.send(Object.assign({ id }, msg)); } catch (e) { pend.delete(id); rej(e); } });
}
module.exports = {
  status: () => call({ op: 'status' }),
  probeDevices: (log, refresh) => { logf = log || logf; return call({ op: 'probe', refresh: !!refresh }); },
  runModel: async (kind, inputs, pref, log) => {
    logf = log || logf;
    const o = {}; for (const k of Object.keys(inputs)) o[k] = { data: inputs[k].data, dims: inputs[k].dims };
    return call({ op: 'run', kind, inputs: o, pref });
  },
  kill: () => { try { child && child.kill(); } catch (e) {} child = null; }
};
