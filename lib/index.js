'use strict';
// 素材库后台入口:const lib = require('./lib'); const L = lib.createLibrary(dir, name)
const L = require('./library');
require('./organize'); require('./search'); require('./importer'); require('./maintenance'); require('./dupes'); require('./backup'); require('./eagle'); require('./eagle_live'); require('./eagle_pack'); require('./extras');
try { require('./smart_search'); } catch (e) { console.error('[pepo] smart_search 未加载:', e && e.message); }   // Everything 式文件名搜索(可选,失败不影响库)
const imaging = require('./imaging');
let manager = null; try { manager = require('./manager'); } catch (e) { if (e.code !== 'MODULE_NOT_FOUND') throw e; }
module.exports = Object.assign({
  Library: L.Library, createLibrary: L.Library.create, openLibrary: L.Library.open, isLibrary: L.Library.isLibrary,
  imaging, setImagingBackend: imaging.setBackend, constants: { VERSION: L.VERSION, LABELS: L.LABELS, DEFAULTS: L.DEFAULTS },
  Store: require('./store').Store, color: require('./color'), phash: require('./phash'), query: require('./query'),
}, manager || {});
