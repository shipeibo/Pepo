'use strict';
// 崩溃安全的键值存储(快照 + 预写日志 WAL):
//  - 每次提交 = 日志里一行 "crc32 json\n"(一个事务一行,要么整行有效要么被丢弃)
//  - 检查点 = 写 snapshot.tmp(逐行带 crc + 结束标记)→ fsync → 轮换 snapshot.json/.bak → 轮换 journal.log/.old
//  - 打开时:选序号最大且完整的快照,按序号连续地重放 journal.old + journal.log,遇到撕裂/损坏行就截断
//  - 单写者:LOCK 文件(pid + 主机名),进程已死则接管;只读模式不加锁
const fs = require('fs');
const path = require('path');
const os = require('os');
const { EventEmitter } = require('events');
const U = require('./util');

const SNAP = 'snapshot.json', SNAP_BAK = 'snapshot.bak', SNAP_TMP = 'snapshot.tmp', J = 'journal.log', J_OLD = 'journal.old', LOCK = 'LOCK';

function encLine(obj) { const j = JSON.stringify(obj); return U.hex8(U.crc32(j)) + ' ' + j + '\n'; }
// 解析 buf 中的行;返回 {recs:[{obj,end}], validEnd, bad:boolean}
function parseLines(buf, onLine) {
  let pos = 0, validEnd = 0, bad = false;
  while (pos < buf.length) {
    const nl = buf.indexOf(10, pos);
    if (nl < 0) { bad = true; break; }            // 末行没有换行 = 撕裂的写入
    const line = buf.subarray(pos, nl);
    if (line.length < 10 || line[8] !== 32) { bad = true; break; }
    const crc = parseInt(line.toString('latin1', 0, 8), 16);
    const body = line.subarray(9);
    if (U.crc32(body) !== crc) { bad = true; break; }
    let obj; try { obj = JSON.parse(body.toString('utf8')); } catch (e) { bad = true; break; }
    if (onLine(obj, nl + 1) === false) { return { validEnd, bad: false, stopped: true }; }
    pos = nl + 1; validEnd = pos;
  }
  return { validEnd, bad, stopped: false };
}

const held = new Set();
function pidAlive(pid) { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } }

class Store extends EventEmitter {
  constructor(dir, o) {
    super();
    o = o || {};
    this.dir = dir;
    this.readOnly = !!o.readOnly;
    this.durable = o.durable !== false;           // 每次提交 fsync
    this.checkpointBytes = o.checkpointBytes || 16 * 1024 * 1024;
    this.checkpointRecords = o.checkpointRecords || 50000;
    this.maxUndo = o.maxUndo || 100;
    this.maxUndoRecs = o.maxUndoRecs || 400000;
    this.data = new Map();                        // collection -> Map(key -> value)
    this.seq = 0; this.snapSeq = 0;
    this.jfd = null; this.jbytes = 0; this.jrecs = 0;
    this.hooks = [];
    this.undoStack = []; this.redoStack = []; this.undoRecs = 0;
    this.recovery = { snapshot: null, replayed: 0, truncatedBytes: 0, gap: false, notes: [] };
    this.lockToken = null; this.closed = false; this.dirty = false;
  }
  // ---------------- 打开 / 恢复
  open() {
    U.mkdirp(this.dir);
    if (!this.readOnly) this._lock();
    try {
      this._recover();
      if (!this.readOnly) this._openJournal();
    } catch (e) { this._unlock(); throw e; }
    return this;
  }
  _lock() {
    const f = path.join(this.dir, LOCK);
    const token = process.pid + ':' + Date.now() + ':' + Math.random().toString(36).slice(2);
    const body = JSON.stringify({ pid: process.pid, host: os.hostname(), token, ts: Date.now() });
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        const fd = fs.openSync(f, 'wx'); fs.writeSync(fd, body); fs.closeSync(fd);
        this.lockToken = token; held.add(token); return;
      } catch (e) {
        if (e.code !== 'EEXIST') throw e;
        const cur = U.readJSON(f, null);
        const sameHost = cur && cur.host === os.hostname();
        let stale = false;
        if (!cur) { try { stale = Date.now() - fs.statSync(f).mtimeMs > 3000; } catch (e2) { stale = true; } }   // 刚创建还没写完的锁给 3 秒
        else if (sameHost && cur.pid === process.pid) stale = !held.has(cur.token);   // 本进程:仍被某个打开的实例持有就不是陈旧锁
        else if (sameHost && !pidAlive(cur.pid)) stale = true;
        if (!stale) throw U.err('ELOCKED', '素材库正被另一个进程(pid ' + (cur && cur.pid) + ')使用', { holder: cur });
        // 接管:rename 到唯一名字再删,减少两个接管者互相误删的窗口
        const gone = f + '.stale-' + process.pid + '-' + attempt;
        try { fs.renameSync(f, gone); fs.unlinkSync(gone); } catch (e2) { /* 别人先接管了,重试 */ }
      }
    }
    throw U.err('ELOCKED', '无法获得素材库锁');
  }
  _unlock() {
    if (!this.lockToken) return;
    held.delete(this.lockToken);
    const f = path.join(this.dir, LOCK);
    const cur = U.readJSON(f, null);
    if (cur && cur.token === this.lockToken) { try { fs.unlinkSync(f); } catch (e) { /* ignore */ } }
    this.lockToken = null;
  }
  _readSnapshot(file) {
    let buf; try { buf = fs.readFileSync(file); } catch (e) { return null; }
    let header = null, n = 0, ended = false, endN = -1, okAll = true;
    const recs = [];
    const r = parseLines(buf, (obj) => {
      if (!header) { if (!obj || obj.fmt !== 'pepolib-snap') { okAll = false; return false; } header = obj; return true; }
      if (obj && obj.end) { ended = true; endN = obj.n; return false; }
      recs.push(obj); n++; return true;
    });
    if (!header || !okAll || !ended || endN !== n) return null;
    return { seq: header.seq, recs, header };
  }
  _readJournal(file, fromSeq, state, apply) {
    let buf; try { buf = fs.readFileSync(file); } catch (e) { return { size: 0, validEnd: 0 }; }
    let lastEnd = 0;
    const r = parseLines(buf, (obj, end) => {
      if (!obj || typeof obj.s !== 'number' || !Array.isArray(obj.r)) { state.stop = true; return false; }
      if (obj.s <= fromSeq) { lastEnd = end; return true; }
      if (state.stop) return false;
      if (obj.s !== state.seq + 1) { state.gap = true; state.stop = true; return false; }
      apply(obj); state.seq = obj.s; lastEnd = end; return true;
    });
    return { size: buf.length, validEnd: r.stopped ? lastEnd : r.validEnd, bad: r.bad, stopped: r.stopped };
  }
  _recover() {
    const d = this.dir;
    const cands = [];
    for (const n of [SNAP, SNAP_TMP, SNAP_BAK]) {
      const p = path.join(d, n);
      if (!fs.existsSync(p)) continue;
      const s = this._readSnapshot(p);
      if (s) cands.push({ name: n, snap: s }); else this.recovery.notes.push('快照 ' + n + ' 不完整或已损坏,已忽略');
    }
    cands.sort((a, b) => b.snap.seq - a.snap.seq);
    const best = cands[0];
    if (best) {
      for (const [c, k, v] of best.snap.recs) this._rawSet(c, k, v);
      this.seq = this.snapSeq = best.snap.seq;
      this.recovery.snapshot = best.name;
      if (best.name !== SNAP) this.recovery.notes.push('使用 ' + best.name + ' 恢复');
    } else if (fs.existsSync(path.join(d, SNAP)) || fs.existsSync(path.join(d, SNAP_BAK))) {
      this.recovery.snapshot = null; this.recovery.notes.push('所有快照都无法读取,仅从日志恢复');
    }
    const state = { seq: this.seq, gap: false, stop: false };
    let replayed = 0;
    const apply = obj => { for (const [c, k, v] of obj.r) this._rawSet(c, k, v === null ? undefined : v); replayed++; };
    this._readJournal(path.join(d, J_OLD), this.snapSeq, state, apply);
    const jr = this._readJournal(path.join(d, J), this.snapSeq, state, apply);
    this.seq = state.seq; this.recovery.replayed = replayed; this.recovery.gap = state.gap;
    if (state.gap) this.recovery.notes.push('日志序号不连续,后面的记录被丢弃');
    const trunc = jr.size - jr.validEnd;
    if (trunc > 0) {
      this.recovery.truncatedBytes = trunc;
      this.recovery.notes.push('日志末尾有 ' + trunc + ' 字节未写完/损坏的记录,已丢弃');
      if (!this.readOnly) { try { fs.truncateSync(path.join(d, J), jr.validEnd); } catch (e) { /* ignore */ } }
    }
    this.jbytes = jr.validEnd; this.jrecs = replayed;
    // 清理上次崩溃遗留的临时文件
    if (!this.readOnly) { try { for (const f of fs.readdirSync(d)) if (/\.tmp-\d+-/.test(f) || /\.stale-/.test(f)) U.rmrf(path.join(d, f)); } catch (e) { /* ignore */ } }
  }
  _openJournal() {
    this.jfd = fs.openSync(path.join(this.dir, J), 'a');
  }
  // ---------------- 内存数据
  _col(c, create) { let m = this.data.get(c); if (!m && create) { m = new Map(); this.data.set(c, m); } return m; }
  _rawSet(c, k, v) {
    if (v === undefined) { const m = this.data.get(c); if (m) m.delete(k); }
    else this._col(c, true).set(k, v);
  }
  get(c, k) { const m = this.data.get(c); return m ? m.get(k) : undefined; }
  has(c, k) { const m = this.data.get(c); return !!m && m.has(k); }
  size(c) { const m = this.data.get(c); return m ? m.size : 0; }
  col(c) { return this._col(c, true); }
  values(c) { const m = this.data.get(c); return m ? m.values() : [][Symbol.iterator](); }
  // ---------------- 提交
  onApply(fn) { this.hooks.push(fn); }
  // changes: [[collection,key,value|undefined]];opts:{label, fx:{undo,redo}, undoable:true, quiet}
  commit(changes, opts) {
    if (this.readOnly) throw U.err('EREADONLY', '素材库以只读方式打开');
    if (this.closed) throw U.err('ECLOSED', '素材库已关闭');
    if (!changes.length) return this.seq;
    opts = opts || {};
    // 合并同一个 key 的多次写入,保留最后一次;同时记录"之前"的值
    const merged = new Map();
    for (const ch of changes) { const id = ch[0] + '\u0000' + ch[1]; const prev = merged.get(id); merged.set(id, prev ? [ch[0], ch[1], ch[2], prev[3]] : [ch[0], ch[1], ch[2], this.get(ch[0], ch[1])]); }
    const recs = [...merged.values()];
    const seq = this.seq + 1;
    const line = encLine({ s: seq, r: recs.map(r => [r[0], r[1], r[2] === undefined ? null : r[2]]) });
    const buf = Buffer.from(line, 'utf8');
    // 先写日志(成功才算数),再改内存。写失败(磁盘满)时内存不变,调用方得到异常。
    try {
      fs.writeSync(this.jfd, buf, 0, buf.length);
      if (this.durable) fs.fsyncSync(this.jfd);
    } catch (e) {
      // 可能写了一半:截回写前长度,保持日志干净
      try { fs.ftruncateSync(this.jfd, this.jbytes); } catch (e2) { /* ignore */ }
      throw e;
    }
    this.seq = seq; this.jbytes += buf.length; this.jrecs++; this.dirty = true;
    for (const [c, k, v, old] of recs) {
      this._rawSet(c, k, v);
      for (const h of this.hooks) h(c, k, old, v);
    }
    if (opts.undoable !== false && !opts.isUndo) {
      this.undoStack.push({ label: opts.label || '操作', ts: Date.now(), recs: recs.map(r => [r[0], r[1], r[3], r[2]]), fx: opts.fx || null, seq });
      this.undoRecs += recs.length;
      this.redoStack.length = 0;
      this._trimUndo();
    } else if (opts.noRedoClear !== true && !opts.isUndo && opts.undoable === false && opts.clearsUndoFor) { /* 预留 */ }
    if (!opts.quiet) this.emit('commit', { seq, label: opts.label, recs });
    if (this.jbytes > this.checkpointBytes || this.jrecs > this.checkpointRecords) { try { this.checkpoint(); } catch (e) { this.emit('error-soft', e); } }
    return seq;
  }
  _trimUndo() {
    while (this.undoStack.length > this.maxUndo || (this.undoRecs > this.maxUndoRecs && this.undoStack.length > 1)) { const e = this.undoStack.shift(); this.undoRecs -= e.recs.length; if (e.fx && e.fx.dispose) { try { e.fx.dispose(); } catch (x) { /* ignore */ } } }
  }
  // 丢弃涉及某些 key 的撤销记录(例如永久删除素材之后,相关撤销不再安全)
  dropUndoWhere(pred) {
    const keep = e => !e.recs.some(r => pred(r[0], r[1]));
    this.undoStack = this.undoStack.filter(keep); this.redoStack = this.redoStack.filter(keep);
    this.undoRecs = this.undoStack.reduce((a, e) => a + e.recs.length, 0);
  }
  clearUndo() { this.undoStack = []; this.redoStack = []; this.undoRecs = 0; }
  undo() {
    const e = this.undoStack.pop(); if (!e) return null;
    this.undoRecs -= e.recs.length;
    try {
      if (e.fx && e.fx.undo) e.fx.undo();
      this.commit(e.recs.map(r => [r[0], r[1], r[2]]), { isUndo: true, label: '撤销:' + e.label });
    } catch (x) { this.undoStack.push(e); this.undoRecs += e.recs.length; throw x; }
    if (!(e.fx && e.fx.noRedo)) this.redoStack.push(e);
    return { label: e.label, ts: e.ts, count: e.recs.length };
  }
  redo() {
    const e = this.redoStack.pop(); if (!e) return null;
    try {
      if (e.fx && e.fx.redo) e.fx.redo();
      this.commit((e.merged ? e.recs.slice().reverse() : e.recs).map(r => [r[0], r[1], r[3]]), { isUndo: true, label: '重做:' + e.label });   // 合并条目的 recs 是新→旧排列,重做要旧→新
    } catch (x) { this.redoStack.push(e); throw x; }
    this.undoStack.push(e); this.undoRecs += e.recs.length;
    return { label: e.label, ts: e.ts, count: e.recs.length };
  }
  undoList() { return this.undoStack.map(e => ({ label: e.label, ts: e.ts, count: e.recs.length })).reverse(); }
  redoList() { return this.redoStack.map(e => ({ label: e.label, ts: e.ts, count: e.recs.length })).reverse(); }
  // ---------------- 检查点
  checkpoint() {
    if (this.readOnly || this.closed) return;
    const d = this.dir, tmp = path.join(d, SNAP_TMP);
    const fd = fs.openSync(tmp, 'w');
    try {
      fs.writeSync(fd, encLine({ fmt: 'pepolib-snap', v: 1, seq: this.seq, ts: Date.now() }));
      let n = 0, chunk = [], size = 0;
      const flush = () => { if (chunk.length) { fs.writeSync(fd, chunk.join('')); chunk = []; size = 0; } };
      for (const [c, m] of this.data) for (const [k, v] of m) { const l = encLine([c, k, v]); chunk.push(l); size += l.length; n++; if (size > 4 * 1024 * 1024) flush(); }
      chunk.push(encLine({ end: 1, n })); flush();
      fs.fsyncSync(fd);
    } catch (e) { try { fs.closeSync(fd); } catch (_) {} try { fs.unlinkSync(tmp); } catch (_) {} throw e; }
    fs.closeSync(fd);
    const snap = path.join(d, SNAP), bak = path.join(d, SNAP_BAK);
    if (fs.existsSync(snap)) fs.renameSync(snap, bak);
    fs.renameSync(tmp, snap);
    U.fsyncDir(d);
    // 轮换日志:先关,再 rename,再开新的
    try { fs.closeSync(this.jfd); } catch (e) { /* ignore */ }
    const j = path.join(d, J);
    try { if (fs.existsSync(j)) fs.renameSync(j, path.join(d, J_OLD)); } catch (e) { /* ignore */ }
    this.jfd = fs.openSync(j, 'a');
    U.fsyncDir(d);
    this.snapSeq = this.seq; this.jbytes = 0; this.jrecs = 0; this.dirty = false;
    this.emit('checkpoint', { seq: this.seq });
  }
  close() {
    if (this.closed) return;
    try { if (!this.readOnly && this.dirty) this.checkpoint(); } finally {
      this.closed = true;
      if (this.jfd != null) { try { fs.closeSync(this.jfd); } catch (e) { /* ignore */ } this.jfd = null; }
      this._unlock();
    }
  }
  // 测试用:模拟进程被杀(不做检查点、不删锁)
  _crashForTest() { this.closed = true; if (this.lockToken) { held.delete(this.lockToken); this.lockToken = null; } if (this.jfd != null) { try { fs.closeSync(this.jfd); } catch (e) { /* ignore */ } this.jfd = null; } }
}

// 把任意 Map 数据写成快照文件(备份用)
function writeSnapshotFile(file, data, seq, transform) {
  const fd = fs.openSync(file, 'w');
  try {
    fs.writeSync(fd, encLine({ fmt: 'pepolib-snap', v: 1, seq, ts: Date.now() }));
    let n = 0, chunk = [], size = 0;
    const flush = () => { if (chunk.length) { fs.writeSync(fd, chunk.join('')); chunk = []; size = 0; } };
    for (const [c, m] of data) for (const [k, v0] of m) { const v = transform ? transform(c, k, v0) : v0; if (v === undefined) continue; const l = encLine([c, k, v]); chunk.push(l); size += l.length; n++; if (size > 4 * 1024 * 1024) flush(); }
    chunk.push(encLine({ end: 1, n })); flush(); fs.fsyncSync(fd);
  } finally { fs.closeSync(fd); }
}
module.exports = { writeSnapshotFile, Store, encLine, parseLines, SNAP, SNAP_BAK, SNAP_TMP, J, J_OLD, LOCK };
