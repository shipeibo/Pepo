'use strict';
// Chinese-CLIP 文本分词: BERT WordPiece(与 cn_clip.clip.bert_tokenizer.FullTokenizer(do_lower_case=True) 等价)
// 纯 JS,无依赖;输出 input_ids / attention_mask / token_type_ids(BigInt64Array,形状 [n, ctx])
const fs = require('fs');

function isCJK(c) {
  return (c >= 0x4E00 && c <= 0x9FFF) || (c >= 0x3400 && c <= 0x4DBF) || (c >= 0x20000 && c <= 0x2A6DF) || (c >= 0x2A700 && c <= 0x2B73F) ||
    (c >= 0x2B740 && c <= 0x2B81F) || (c >= 0x2B820 && c <= 0x2CEAF) || (c >= 0xF900 && c <= 0xFAFF) || (c >= 0x2F800 && c <= 0x2FA1F);
}
function isPunct(ch, c) {
  if ((c >= 33 && c <= 47) || (c >= 58 && c <= 64) || (c >= 91 && c <= 96) || (c >= 123 && c <= 126)) return true;
  return /\p{P}/u.test(ch);
}
function isWS(ch) { return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || /\p{Zs}/u.test(ch); }
function isCtrl(ch) { if (ch === '\t' || ch === '\n' || ch === '\r') return false; return /\p{Cc}|\p{Cf}/u.test(ch); }

class Tokenizer {
  constructor(vocabFile, o) {
    o = o || {};
    const lines = fs.readFileSync(vocabFile, 'utf8').split(/\r?\n/);
    if (lines.length && lines[lines.length - 1] === '') lines.pop();
    this.vocab = new Map(); lines.forEach((w, i) => { if (!this.vocab.has(w)) this.vocab.set(w, i); });
    this.ctx = o.contextLength || 52;
    this.unk = this.vocab.get('[UNK]'); this.cls = this.vocab.get('[CLS]'); this.sep = this.vocab.get('[SEP]'); this.pad = this.vocab.get('[PAD]') || 0;
  }
  basic(text) {
    let out = '';
    for (const ch of String(text || '')) {
      const c = ch.codePointAt(0);
      if (c === 0 || c === 0xFFFD || isCtrl(ch)) continue;
      if (isWS(ch)) { out += ' '; continue; }
      out += isCJK(c) ? ' ' + ch + ' ' : ch;
    }
    const toks = [];
    for (let w of out.trim().split(/\s+/)) {
      if (!w) continue;
      w = w.toLowerCase().normalize('NFD').replace(/\p{Mn}/gu, '');
      let cur = '';
      for (const ch of w) { if (isPunct(ch, ch.codePointAt(0))) { if (cur) toks.push(cur); toks.push(ch); cur = ''; } else cur += ch; }
      if (cur) toks.push(cur);
    }
    return toks;
  }
  wordpiece(tok) {
    const chars = Array.from(tok);
    if (chars.length > 200) return [this.unk];
    const ids = []; let s = 0;
    while (s < chars.length) {
      let e = chars.length, hit = null;
      while (s < e) { let sub = chars.slice(s, e).join(''); if (s > 0) sub = '##' + sub; if (this.vocab.has(sub)) { hit = this.vocab.get(sub); break; } e--; }
      if (hit == null) return [this.unk];
      ids.push(hit); s = e;
    }
    return ids;
  }
  ids(text) { const r = []; for (const t of this.basic(text)) r.push(...this.wordpiece(t)); return r; }
  // 与 cn_clip.clip.tokenize 一致: [CLS] + ids[:ctx-2] + [SEP],右侧补 0
  encode(texts) {
    texts = [].concat(texts); const n = texts.length, L = this.ctx;
    const ids = new BigInt64Array(n * L), mask = new BigInt64Array(n * L), tt = new BigInt64Array(n * L);
    texts.forEach((t, i) => {
      const a = [this.cls, ...this.ids(t).slice(0, L - 2), this.sep];
      a.forEach((v, j) => { ids[i * L + j] = BigInt(v); mask[i * L + j] = 1n; });
    });
    return { input_ids: ids, attention_mask: mask, token_type_ids: tt, dims: [n, L] };
  }
}
module.exports = { Tokenizer };
