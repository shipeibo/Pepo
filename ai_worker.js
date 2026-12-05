'use strict';
// AI 推理放在独立的 Node 子进程里(ELECTRON_RUN_AS_NODE): onnxruntime 的原生库出问题时不会把看图主程序一起带崩
const ai = require('./ai');
const send = m => { try { process.send(m); } catch (e) {} };
process.on('message', async m => {
  const { id, op } = m;
  try {
    let r;
    if (op === 'status') r = ai.status();
    else if (op === 'probe') r = await ai.probeDevices((...a) => send({ log: a.map(x => String(x && x.stack || x)).join(' ') }), !!m.refresh);
    else if (op === 'run') {
      const inputs = {};
      for (const k of Object.keys(m.inputs)) inputs[k] = { data: new Float32Array(m.inputs[k].data), dims: m.inputs[k].dims };
      const x = await ai.runModel(m.kind, inputs, m.pref, (...a) => send({ log: a.map(y => String(y && y.stack || y)).join(' ') }));
      r = { data: new Float32Array(x.data), dims: Array.from(x.dims), provider: x.provider, ms: x.ms, fallbackReason: x.fallbackReason, tried: x.tried };
    }
    send({ id, ok: true, r });
  } catch (e) { send({ id, ok: false, err: String(e && e.message || e) }); }
});
send({ ready: true });
process.on('disconnect', () => process.exit(0));
