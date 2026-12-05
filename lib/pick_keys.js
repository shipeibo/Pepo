'use strict';
/**
 * P0-5 星级/旗标快捷键映射(纯函数)。
 * 看图/素材库共用:数字键 0-5 → 星; 6-9/[/] 等 → 颜色旗(可配置)。
 */
const LABELS = ['red', 'orange', 'yellow', 'green', 'blue', 'purple', 'gray'];
const LABEL_ZH = { red: '红', orange: '橙', yellow: '黄', green: '绿', blue: '蓝', purple: '紫', gray: '灰' };

/** @returns {{type:'star',value:number}|{type:'label',value:string|null}|{type:'flagCycle'}|null} */
function mapKey(key, opts) {
  opts = opts || {};
  if (key >= '0' && key <= '5' && key.length === 1) return { type: 'star', value: +key };
  const flagMap = opts.flagMap || {
    '6': 'red', '7': 'yellow', '8': 'green', '9': 'blue',
    'r': 'red', 'o': 'orange', 'y': 'yellow', 'g': 'green', 'b': 'blue', 'p': 'purple'
  };
  const k = String(key || '');
  if (k in flagMap) return { type: 'label', value: flagMap[k] };
  if (k === '`' || k === 'Backquote') return { type: 'label', value: null }; // 清除旗标
  return null;
}

function cycleLabel(cur) {
  const i = LABELS.indexOf(cur);
  if (i < 0) return LABELS[0];
  if (i >= LABELS.length - 1) return null;
  return LABELS[i + 1];
}

module.exports = { LABELS, LABEL_ZH, mapKey, cycleLabel };
