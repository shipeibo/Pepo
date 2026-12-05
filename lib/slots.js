'use strict';
/**
 * P0-3 手机壳槽位搜索骨架:机型 / 款式 / 材质(+颜色/图类型)。
 * 纯数据 + 解析,不依赖 UI。后续接 pl_search Token 条与素材字段。
 */
const SLOTS = {
  model: {
    label: '机型',
    aliases: { 'iphone': 'iPhone', 'ip': 'iPhone', '安卓': 'Android', '三星': 'Samsung', '华为': 'Huawei', '小米': 'Xiaomi', '荣耀': 'Honor', 'oppo': 'OPPO', 'vivo': 'vivo', '一加': 'OnePlus' },
    values: ['iPhone 16 Pro Max', 'iPhone 16 Pro', 'iPhone 16', 'iPhone 15 Pro Max', 'iPhone 15 Pro', 'iPhone 15', 'iPhone 14 Pro', 'Samsung S25 Ultra', 'Samsung S24 Ultra', 'Mate 70', 'Mate 60', 'Xiaomi 15', '通用']
  },
  style: {
    label: '款式',
    aliases: { '支架': '支架壳', '磁吸': 'MagSafe', '透明': '透明壳', '磨砂': '磨砂壳', '镜面': '镜面壳', '液态': '液态硅胶' },
    values: ['透明壳', '磨砂壳', '液态硅胶', '硬壳', '软壳', '支架壳', '环支架', '卡包壳', 'MagSafe', '防摔壳', '超薄']
  },
  material: {
    label: '材质',
    aliases: { 'tpu': 'TPU', 'pc': 'PC', '硅胶': '硅胶', '皮革': '皮革', '碳纤维': '碳纤维', '玻璃': '玻璃' },
    values: ['TPU', 'PC', 'TPU+PC', '硅胶', '皮革', '金属', '玻璃', '碳纤维', '织物', '木质']
  },
  color: {
    label: '颜色',
    aliases: { '黑': '黑色', '白': '白色', '透明': '透明', '金': '金色', '银': '银色' },
    values: ['黑色', '白色', '透明', '金色', '银色', '蓝色', '粉色', '绿色', '紫色', '橙色', '红色']
  },
  shot: {
    label: '图类型',
    aliases: { '白底': '白底图', '主图': '主图', '详情': '详情页', '场景': '场景图', '抠图': '抠图' },
    values: ['白底图', '主图', '详情页', '场景图', '抠图', '渲染原图', '三视图', '细节特写']
  }
};

function norm(s) { return String(s || '').trim().toLowerCase().replace(/\s+/g, ' '); }

/** 把自由文本切成槽位建议 Token:[{slot,value,raw}] */
function suggestTokens(text, limit) {
  limit = limit || 12;
  const q = norm(text); if (!q) return [];
  const out = [], seen = new Set();
  for (const [slot, def] of Object.entries(SLOTS)) {
    for (const [ali, canon] of Object.entries(def.aliases || {})) {
      if (q.includes(norm(ali)) || q.includes(norm(canon))) {
        const k = slot + ':' + canon; if (seen.has(k)) continue; seen.add(k);
        out.push({ slot, value: canon, label: def.label, raw: ali });
        if (out.length >= limit) return out;
      }
    }
    for (const v of def.values) {
      if (norm(v).includes(q) || q.includes(norm(v))) {
        const k = slot + ':' + v; if (seen.has(k)) continue; seen.add(k);
        out.push({ slot, value: v, label: def.label, raw: v });
        if (out.length >= limit) return out;
      }
    }
  }
  return out;
}

/** 解析 `机型:iPhone 16 材质:TPU` 或 `model:iPhone 16 material:TPU` → {model,style,...} */
function parseSlotQuery(text) {
  const r = {};
  const re = /(?:机型|model|款式|style|材质|material|颜色|color|图类型|shot)\s*[:：]\s*([^\s]+(?:\s+[^\s:：]+)?)/gi;
  const map = { '机型': 'model', model: 'model', '款式': 'style', style: 'style', '材质': 'material', material: 'material', '颜色': 'color', color: 'color', '图类型': 'shot', shot: 'shot' };
  let m;
  const s = String(text || '');
  while ((m = re.exec(s))) {
    const keyRaw = m[0].split(/[:：]/)[0].trim().toLowerCase();
    const slot = map[keyRaw] || map[keyRaw.replace(/\s/g, '')];
    if (slot) r[slot] = m[1].trim();
  }
  return r;
}

/** 素材是否匹配槽位(读 item.slots 或 tags 兜底) */
function matchItem(item, slots) {
  if (!slots || !Object.keys(slots).length) return true;
  const bag = Object.assign({}, (item && item.slots) || {});
  const tags = new Set((item && item.tags || []).map(norm));
  for (const [k, v] of Object.entries(slots)) {
    const want = norm(v); if (!want) continue;
    const got = norm(bag[k]);
    if (got && (got === want || got.includes(want) || want.includes(got))) continue;
    if ([...tags].some(t => t === want || t.includes(want))) continue;
    return false;
  }
  return true;
}

module.exports = { SLOTS, suggestTokens, parseSlotQuery, matchItem, norm };
