'use strict';
/**
 * P0-6 导出预设 + 渠道尺寸校验骨架。
 */
const PRESETS = [
  { id: 'tb_main', name: '淘宝主图 800', w: 800, h: 800, fit: 'pad', format: 'jpg', quality: 92, channel: 'taobao' },
  { id: 'tb_main_1200', name: '淘宝主图 1200', w: 1200, h: 1200, fit: 'pad', format: 'jpg', quality: 92, channel: 'taobao' },
  { id: 'tb_detail', name: '淘宝详情宽 750', w: 750, h: 0, fit: 'width', format: 'jpg', quality: 90, channel: 'taobao' },
  { id: 'tb_white', name: '白底图 800', w: 800, h: 800, fit: 'white', format: 'jpg', quality: 95, channel: 'taobao' },
  { id: 'jd_main', name: '京东主图 800', w: 800, h: 800, fit: 'pad', format: 'jpg', quality: 92, channel: 'jd' },
  { id: 'xhs_34', name: '小红书 3:4', w: 1080, h: 1440, fit: 'cover', format: 'jpg', quality: 90, channel: 'xhs' },
  { id: 'dy_cover', name: '抖音封面 3:4', w: 1080, h: 1440, fit: 'cover', format: 'jpg', quality: 90, channel: 'douyin' }
];

function listPresets() { return PRESETS.map(p => Object.assign({}, p)); }

function getPreset(id) { return PRESETS.find(p => p.id === id) || null; }

/**
 * 校验图片是否符合预设。返回 {ok, issues:[{code,msg,level}]}
 * level: error|warn
 */
function validateSize(w, h, preset) {
  const issues = [];
  if (!preset) return { ok: false, issues: [{ code: 'nopreset', msg: '未知预设', level: 'error' }] };
  const pw = preset.w | 0, ph = preset.h | 0;
  if (pw && w < pw) issues.push({ code: 'width_lt', msg: '宽度 ' + w + ' < 要求 ' + pw, level: 'error' });
  if (ph && h < ph) issues.push({ code: 'height_lt', msg: '高度 ' + h + ' < 要求 ' + ph, level: 'error' });
  if (pw && ph) {
    const r = w / h, pr = pw / ph;
    if (Math.abs(r - pr) > 0.03) issues.push({ code: 'ratio', msg: '比例 ' + r.toFixed(3) + ' 与要求 ' + pr.toFixed(3) + ' 不符', level: 'warn' });
  }
  if (pw && ph && (w !== pw || h !== ph) && preset.fit === 'pad') {
    issues.push({ code: 'not_exact', msg: '未精确 ' + pw + '×' + ph + '(可用补边导出)', level: 'warn' });
  }
  const ok = !issues.some(i => i.level === 'error');
  return { ok, issues };
}

module.exports = { PRESETS, listPresets, getPreset, validateSize };
