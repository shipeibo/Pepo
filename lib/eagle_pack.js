'use strict';
// Eagle .eaglepack 导出包 → 只读影子库。
// 真实格式: zip 根目录 pack.json + 各 <id>.info/{原文件, *_thumbnail.*, metadata.json}
// （没有 .library 的 images/ 与根 metadata.json）。
// 做法:把需要的内容解到 Pepo 数据目录下的 virtual.library,再复用 openEagle 只读影子库。
// 绝不修改 .eaglepack;写回永久关闭。
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const U = require('./util');
const L = require('./library');
const { Library } = L;

const arr = v => (v == null ? [] : Array.isArray(v) ? v : [v]);
const keyOf = p => crypto.createHash('sha1').update(process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p)).digest('hex').slice(0, 12);
const yieldLoop = () => new Promise(r => setImmediate(r));

function isEaglePackPath(p) {
  try {
    return !!(p && /\.eaglepack$/i.test(p) && fs.existsSync(p) && fs.statSync(p).isFile());
  } catch (e) { return false; }
}

function packsRoot(shadowParent) {
  return path.join(path.dirname(shadowParent), 'eagle-packs');
}

function openYauzl(zipPath) {
  const yauzl = U.dep('yauzl');
  return new Promise((res, rej) => yauzl.open(zipPath, {
    lazyEntries: true, autoClose: false, validateEntrySizes: true, strictFileNames: false,
  }, (e, z) => e ? rej(U.err('EZIP', '无法打开 Eagle 素材包:' + e.message)) : res(z)));
}

function safeRel(name) {
  const n = String(name || '').replace(/\\/g, '/');
  if (/^\/|^[a-zA-Z]:|(^|\/)\.\.(\/|$)/.test(n) || n.includes('\0')) throw U.err('EZIP', '素材包含有不安全的路径:' + n);
  return n;
}

function readZipEntryBuffer(zipPath, entryName) {
  const want = String(entryName).replace(/\\/g, '/');
  return new Promise(async (resolve, reject) => {
    let zf;
    try { zf = await openYauzl(zipPath); } catch (e) { return reject(e); }
    let found = false;
    const fail = e => { try { zf.close(); } catch (_) {} reject(e); };
    zf.on('error', fail);
    zf.on('end', () => { try { zf.close(); } catch (_) {} if (!found) reject(U.err('ENOENT', '素材包内找不到:' + want)); });
    zf.on('entry', entry => {
      const name = String(entry.fileName || '').replace(/\\/g, '/');
      if (name !== want) return zf.readEntry();
      found = true;
      zf.openReadStream(entry, (e, rs) => {
        if (e) return fail(e);
        const chunks = [];
        rs.on('data', d => chunks.push(d));
        rs.on('error', fail);
        rs.on('end', () => { try { zf.close(); } catch (_) {} resolve(Buffer.concat(chunks)); });
      });
    });
    zf.readEntry();
  });
}

async function readPackJson(zipPath) {
  const buf = await readZipEntryBuffer(zipPath, 'pack.json');
  try { return JSON.parse(buf.toString('utf8').replace(/^\uFEFF/, '')); }
  catch (e) { throw U.err('ECORRUPT', '素材包 pack.json 无法解析:' + e.message); }
}

function folderTreeFromPack(pack) {
  if (pack.folder && typeof pack.folder === 'object' && !Array.isArray(pack.folder)) return [pack.folder];
  return arr(pack.folders).filter(f => f && typeof f === 'object');
}

function synthesizeMetadata(pack, packName) {
  return {
    applicationVersion: pack.applicationVersion || 'eaglepack',
    name: packName,
    folders: folderTreeFromPack(pack),
    smartFolders: arr(pack.smartFolders),
    tagsGroups: arr(pack.tagsGroups || pack.tagGroups),
    quickAccess: arr(pack.quickAccess),
    modificationTime: Date.now(),
  };
}

function extractOne(zf, entry, target) {
  return new Promise((resolve, reject) => {
    U.mkdirp(path.dirname(target));
    zf.openReadStream(entry, (e, rs) => {
      if (e) return reject(e);
      const ws = fs.createWriteStream(target);
      let crc = 0;
      rs.on('data', d => { crc = U.crc32(d, crc); });
      rs.on('error', reject);
      ws.on('error', reject);
      ws.on('finish', () => {
        if (entry.crc32 != null && crc !== (entry.crc32 >>> 0)) {
          return reject(U.err('EZIP', '校验失败(CRC):' + entry.fileName));
        }
        resolve();
      });
      rs.pipe(ws);
    });
  });
}

function checkFreeSpace(virtLib, needBytes) {
  if (needBytes < 64 * 1024 * 1024) return;
  try {
    const { execFileSync } = require('child_process');
    if (process.platform !== 'win32') return;
    const drive = path.parse(virtLib).root;
    const letter = drive.replace(/:\\.*/, '').replace(':', '');
    if (!letter) return;
    const out = execFileSync('powershell.exe', ['-NoProfile', '-Command',
      "(Get-PSDrive -Name '" + letter + "').Free"], { encoding: 'utf8', windowsHide: true, timeout: 8000 });
    const free = parseInt(String(out).trim(), 10);
    if (Number.isFinite(free) && free > 0 && free < needBytes + 500 * 1024 * 1024) {
      throw U.err('ENOSPC', '磁盘剩余空间不足,无法解压此 Eagle 素材包(约需 '
        + Math.ceil(needBytes / 1048576) + ' MB,另留余量)。请清理磁盘后再试。');
    }
  } catch (e) {
    if (e && e.code === 'ENOSPC') throw e;
  }
}

/**
 * 解压 .eaglepack → virtual.library
 * mode: 'meta' 元数据+缩略图; 'all' 含原文件; 'missing-orig' 只补缺原文件
 */
async function materializePack(zipPath, virtLib, o) {
  o = o || {};
  const mode = o.mode || 'all';
  U.mkdirp(virtLib);
  const imagesDir = path.join(virtLib, 'images');
  U.mkdirp(imagesDir);

  const pack = o.pack || await readPackJson(zipPath);
  const packName = o.name || path.basename(zipPath).replace(/\.eaglepack$/i, '');
  const metaPath = path.join(virtLib, 'metadata.json');
  if (!fs.existsSync(metaPath) || o.forceMeta) {
    U.writeFileAtomic(metaPath, JSON.stringify(synthesizeMetadata(pack, packName), null, 2));
  }

  const idSet = new Set(arr(pack.images).map(im => im && im.id).filter(Boolean).map(String));

  const zf = await openYauzl(zipPath);
  const toExtract = [];
  await new Promise((resolve, reject) => {
    zf.on('error', reject);
    zf.on('end', resolve);
    zf.on('entry', entry => {
      let name;
      try { name = safeRel(entry.fileName); } catch (e) { return reject(e); }
      const m = /^([^/]+)\.info\/(.+)$/.exec(name);
      if (!m) return zf.readEntry();
      const id = m[1], leaf = m[2];
      if (idSet.size && !idSet.has(id)) return zf.readEntry();
      const isMeta = leaf === 'metadata.json';
      const isThumb = /_thumbnail\.(png|jpe?g|webp)$/i.test(leaf);
      const isOrig = !isMeta && !isThumb && !leaf.startsWith('.');
      let take = false;
      if (mode === 'meta') take = isMeta || isThumb;
      else if (mode === 'missing-orig') take = isOrig;
      else take = isMeta || isThumb || isOrig;
      if (take) {
        const target = path.join(imagesDir, id + '.info', leaf);
        if (o.force || !fs.existsSync(target)) {
          toExtract.push({ entry, target, name, size: entry.uncompressedSize || 0 });
        }
      }
      zf.readEntry();
    });
    zf.readEntry();
  });

  // 去重(同 target 只解一次)
  const seen = new Set();
  const unique = [];
  for (const it of toExtract) {
    if (seen.has(it.target)) continue;
    seen.add(it.target);
    unique.push(it);
  }

  const needBytes = unique.reduce((s, x) => s + (x.size || 0), 0);
  checkFreeSpace(virtLib, needBytes);

  let done = 0, bytes = 0;
  const total = unique.length;
  const emit = (file) => {
    if (typeof o.onProgress === 'function') {
      try { o.onProgress({ phase: mode, done, total, bytes, file, needBytes }); } catch (_) {}
    }
  };
  emit(null);

  for (const item of unique) {
    if (o.signal && o.signal.aborted) {
      try { zf.close(); } catch (_) {}
      throw U.err('ECANCEL', '已取消解压');
    }
    await extractOne(zf, item.entry, item.target);
    done++; bytes += item.size || 0;
    emit(item.name);
    if (done % 8 === 0) await yieldLoop();
  }
  try { zf.close(); } catch (_) {}

  // pack.json 有条目但 zip 缺 metadata.json 时补写
  for (const im of arr(pack.images)) {
    if (!im || !im.id) continue;
    const mf = path.join(imagesDir, String(im.id) + '.info', 'metadata.json');
    if (!fs.existsSync(mf)) {
      U.mkdirp(path.dirname(mf));
      U.writeFileAtomic(mf, JSON.stringify(im));
    }
  }
  return { pack, extracted: done, bytes, needBytes, images: arr(pack.images).length, name: packName };
}

function markPackLib(lib, packPath, packName) {
  lib.info = Object.assign({}, lib.info, {
    name: packName || lib.info.name,
    kind: 'eaglepack',
    eaglePack: packPath,
    eagleWrite: false,
  });
  try {
    U.writeFileAtomic(path.join(lib.dir, 'pepolib.json'), JSON.stringify(lib.info, null, 2), { fsync: false });
  } catch (_) {}
  if (lib.eagle) {
    lib.eagle.pack = true;
    lib.eagle.packPath = packPath;
    lib.eagle.write = false;
    lib.eagle.local = false;
    // 不监视 zip;virtual.library 也不需要跟 Eagle 进程同步
    try { if (lib.eagle.watcher) { lib.eagle.watcher.close(); lib.eagle.watcher = null; } } catch (_) {}
    lib._startWatch = function () {};
  }
  const prevSet = lib.eagleSetWrite && lib.eagleSetWrite.bind(lib);
  lib.eagleSetWrite = async function () {
    throw U.err('EEAGLERO', 'Eagle 素材包(.eaglepack)只读,不支持写回');
  };
  const prevStatus = lib.eagleStatus && lib.eagleStatus.bind(lib);
  lib.eagleStatus = function () {
    const s = prevStatus ? prevStatus() : (lib.eagle ? {
      dir: lib.eagle.dir, write: false, lastSync: lib.eagle.lastSync, lastPush: 0,
      warnings: (lib.eagle.warnings || []).slice(0, 50), backupDir: null,
      syncing: !!lib._syncP, analyzing: !!lib.eagle.analyzing, local: false,
    } : null);
    if (!s) return s;
    return Object.assign({}, s, { pack: true, packPath, write: false, local: false }); // dir 仍指向 virtual.library,便于「导入到 Pepo 库」
  };
  return lib;
}

/**
 * 异步打开 .eaglepack:先解压到缓存,再 openEagle(virtual.library)。
 * 返回 Library(只读影子,kind=eaglepack)。
 */
Library.openEaglePack = async function (packPath, shadowParent, o) {
  o = o || {};
  packPath = path.resolve(packPath);
  if (!isEaglePackPath(packPath)) throw U.err('ENOTPACK', '请选择 .eaglepack 文件');

  const key = keyOf(packPath);
  const root = o.cacheParent || packsRoot(shadowParent);
  const cacheDir = path.join(root, key);
  const virtLib = path.join(cacheDir, 'virtual.library');
  U.mkdirp(cacheDir);

  const packName = o.name || path.basename(packPath).replace(/\.eaglepack$/i, '');
  const emit = (t, d) => {
    if (typeof o.onProgress === 'function') {
      try { o.onProgress(Object.assign({ type: t }, d || {})); } catch (_) {}
    }
  };

  // 已有完整缓存可跳过重解(用 marker + images 目录)
  const marker = path.join(cacheDir, 'pack-source.json');
  let needExtract = true;
  if (fs.existsSync(path.join(virtLib, 'metadata.json')) && fs.existsSync(path.join(virtLib, 'images')) && fs.existsSync(marker)) {
    try {
      const m = JSON.parse(fs.readFileSync(marker, 'utf8'));
      const st = fs.statSync(packPath);
      if (m.packPath && path.resolve(m.packPath) === packPath && m.size === st.size && m.mtimeMs === st.mtimeMs && m.complete) {
        needExtract = false;
      }
    } catch (_) {}
  }

  let mat;
  if (needExtract || o.force) {
    emit('extract', { phase: 'start' });
    // 大包:先 meta+thumb 再 originals,两阶段都报进度
    const st = fs.statSync(packPath);
    const LARGE = 2 * 1024 * 1024 * 1024; // 2GB
    if (st.size >= LARGE && !o.fullExtract) {
      mat = await materializePack(packPath, virtLib, {
        mode: 'meta', name: packName, signal: o.signal,
        onProgress: p => emit('extract', p),
      });
      emit('extract', { phase: 'orig-start', images: mat.images });
      const mat2 = await materializePack(packPath, virtLib, {
        mode: 'missing-orig', pack: mat.pack, name: packName, signal: o.signal,
        onProgress: p => emit('extract', p),
      });
      mat.extracted += mat2.extracted;
      mat.bytes += mat2.bytes;
    } else {
      mat = await materializePack(packPath, virtLib, {
        mode: 'all', name: packName, signal: o.signal,
        onProgress: p => emit('extract', p),
      });
    }
    const st2 = fs.statSync(packPath);
    U.writeFileAtomic(marker, JSON.stringify({
      packPath, size: st2.size, mtimeMs: st2.mtimeMs, complete: true,
      images: mat.images, extractedAt: Date.now(),
    }, null, 2));
    emit('extract', { phase: 'done', extracted: mat.extracted, images: mat.images });
  } else {
    mat = { pack: await readPackJson(packPath), images: 0, name: packName };
    try { mat.images = arr(mat.pack.images).length; } catch (_) {}
  }

  const lib = Library.openEagle(virtLib, shadowParent, Object.assign({}, o, { name: packName }));
  markPackLib(lib, packPath, packName);
  // 关掉对 virtual.library 的 fs.watch(无意义且浪费)
  try { if (lib.eagle && lib.eagle.watcher) { lib.eagle.watcher.close(); lib.eagle.watcher = null; } } catch (_) {}
  lib._startWatch = function () {};
  return lib;
};

Library.materializeEaglePack = materializePack;
Library.isEaglePackPath = isEaglePackPath;
Library.readEaglePackJson = readPackJson;
Library.eaglePackKey = keyOf;
Library.eaglePacksRoot = packsRoot;

module.exports = {
  isEaglePackPath,
  readPackJson,
  materializePack,
  keyOf,
  packsRoot,
  markPackLib,
  synthesizeMetadata,
};
