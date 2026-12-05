'use strict';
/**
 * 20261204-p2 截图文字翻译（无需注册账号 / 无需密钥）
 * 1) Google 翻译网页接口（translate.googleapis.com，client=gtx）——快、质量好
 * 2) 备用：MyMemory 公共接口（api.mymemory.translated.net）——匿名每天约 5000 字
 * 只有用户在「文字识别」窗口点「翻译」时才会把文字发到上述服务；不点不联网。
 * 走 Electron net.fetch（跟随系统代理）；不可用时退回 Node fetch。
 */
let electronNet = null;
try { electronNet = require('electron').net; } catch (e) { electronNet = null; }

function doFetch(url, opts, ms) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), ms || 9000);
  const f = (electronNet && typeof electronNet.fetch === 'function') ? electronNet.fetch.bind(electronNet) : fetch;
  return f(url, Object.assign({ signal: ctl.signal }, opts || {})).finally(() => clearTimeout(t));
}

function cjkRatio(s) {
  const t = String(s || '').replace(/[\s\d\p{P}\p{S}]/gu, '');
  if (!t.length) return 0;
  const m = t.match(/[\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff\uac00-\ud7af]/g);
  return (m ? m.length : 0) / t.length;
}
function autoTarget(text) { return cjkRatio(text) > 0.3 ? 'en' : 'zh-CN'; }

function chunks(text, max) {
  const out = []; let cur = '';
  for (const line of String(text).split('\n')) {
    let l = line;
    while (l.length > max) { if (cur) { out.push(cur); cur = ''; } out.push(l.slice(0, max)); l = l.slice(max); }
    if ((cur ? cur.length + 1 : 0) + l.length > max) { out.push(cur); cur = l; } else cur = cur ? cur + '\n' + l : l;
  }
  if (cur || !out.length) out.push(cur);
  return out;
}

async function viaGoogle(text, to) {
  const parts = chunks(text, 1800); const res = []; let src = '';
  for (const q of parts) {
    if (!q.trim()) { res.push(q); continue; }
    const url = 'https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=' + encodeURIComponent(to) + '&dt=t';
    const r = await doFetch(url, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8' }, body: 'q=' + encodeURIComponent(q) });
    if (!r.ok) throw new Error('Google 翻译 HTTP ' + r.status);
    const j = await r.json();
    if (!Array.isArray(j) || !Array.isArray(j[0])) throw new Error('Google 翻译返回格式异常');
    res.push(j[0].map(x => (x && x[0]) || '').join(''));
    if (!src && j[2]) src = j[2];
  }
  return { text: res.join('\n'), from: src || 'auto', provider: 'Google 翻译' };
}

async function viaMyMemory(text, to) {
  const from = cjkRatio(text) > 0.3 ? (/[\u3040-\u30ff]/.test(text) ? 'ja' : /[\uac00-\ud7af]/.test(text) ? 'ko' : 'zh-CN') : 'en';
  if (from === to || (from.startsWith('zh') && to.startsWith('zh'))) return { text, from, provider: 'MyMemory（原文与目标语言相同）' };
  const parts = chunks(text, 450); const res = [];
  for (const q of parts) {
    if (!q.trim()) { res.push(q); continue; }
    const url = 'https://api.mymemory.translated.net/get?q=' + encodeURIComponent(q) + '&langpair=' + encodeURIComponent(from + '|' + to);
    const r = await doFetch(url, {});
    if (!r.ok) throw new Error('MyMemory HTTP ' + r.status);
    const j = await r.json();
    if (j.quotaFinished) throw new Error('MyMemory 今日免费额度已用完');
    if (+j.responseStatus !== 200 || !j.responseData) throw new Error('MyMemory：' + (j.responseDetails || '翻译失败'));
    res.push(String(j.responseData.translatedText || ''));
  }
  return { text: res.join('\n'), from, provider: 'MyMemory' };
}

async function translate(text, o) {
  o = o || {};
  text = String(text || '').replace(/\r\n/g, '\n').trim();
  if (!text) throw Object.assign(new Error('没有可翻译的文字'), { code: 'EEMPTY' });
  if (text.length > 8000) text = text.slice(0, 8000);
  const to = !o.to || o.to === 'auto' ? autoTarget(text) : o.to;
  const t0 = Date.now(); const errs = [];
  const order = o.provider === 'mymemory' ? [viaMyMemory, viaGoogle] : [viaGoogle, viaMyMemory];
  for (const fn of order) {
    try { const r = await fn(text, to); return Object.assign(r, { to, ms: Date.now() - t0, chars: text.length }); }
    catch (e) { errs.push((e && e.name === 'AbortError') ? (fn === viaGoogle ? 'Google 翻译超时' : 'MyMemory 超时') : (e && e.message) || String(e)); }
  }
  throw Object.assign(new Error('翻译失败（' + errs.join('；') + '）。可能是网络不通，可检查网络后重试。'), { code: 'ENET' });
}

module.exports = { translate, autoTarget, cjkRatio, chunks };
