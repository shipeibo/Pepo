'use strict';
/**
 * Pepo · Pixcall 式 AI 智能分类词表 + 自然语言改写
 * 基于 Chinese-CLIP 零样本：每组互斥取最高分（过阈值），多组可并存。
 * 不依赖 P0/Codex。
 */
const GROUPS = [
  {
    id: 'shot', label: '图类型', exclusive: true,
    items: [
      { name: '白底图', prompts: ['一张白底产品图', '纯白背景的产品摄影'] },
      { name: '场景图', prompts: ['一张场景氛围图', '生活场景中的产品摆拍'] },
      { name: '抠图', prompts: ['一张透明背景抠图', '带透明通道的产品抠图'] },
      { name: '细节特写', prompts: ['一张产品细节特写', '局部放大特写镜头'] },
      { name: '三视图', prompts: ['一张三视图产品图', '正面侧面背面组合图'] },
      { name: '包装图', prompts: ['一张产品包装盒图', '包装盒与产品合影'] },
      { name: '上手图', prompts: ['一张人手持产品图', '真人上手展示图'] },
    ],
  },
  {
    id: 'angle', label: '视角', exclusive: true,
    items: [
      { name: '正面', prompts: ['产品正面视角', '正面平视产品图'] },
      { name: '背面', prompts: ['产品背面视角', '手机壳背面镜头模组特写'] },
      { name: '侧面', prompts: ['产品侧面视角', '侧视产品图'] },
      { name: '斜45度', prompts: ['产品四十五度斜视角', '斜侧面产品渲染图'] },
      { name: '俯视', prompts: ['产品俯视图', '从上往下看的产品图'] },
    ],
  },
  {
    id: 'material', label: '材质', exclusive: true,
    items: [
      { name: '透明', prompts: ['透明材质的手机壳', '全透明保护壳产品图'] },
      { name: '磨砂', prompts: ['磨砂材质的手机壳', '雾面磨砂保护壳'] },
      { name: '硅胶', prompts: ['液态硅胶手机壳', '软硅胶保护套'] },
      { name: '皮革', prompts: ['皮革材质手机壳', '真皮或仿皮保护壳'] },
      { name: '硬壳', prompts: ['硬质PC塑料手机壳', '硬壳保护套'] },
      { name: '碳纤维', prompts: ['碳纤维纹路手机壳', '碳纤维材质保护壳'] },
      { name: '玻璃', prompts: ['玻璃材质手机壳', '钢化玻璃背板保护壳'] },
    ],
  },
  {
    id: 'style', label: '款式', exclusive: false,
    items: [
      { name: '磁吸', prompts: ['带MagSafe磁吸的手机壳', '磁吸环手机壳产品图'] },
      { name: '支架', prompts: ['带支架的手机壳', '可折叠支架保护壳'] },
      { name: '卡包', prompts: ['带卡包的手机壳', '插卡式保护壳'] },
      { name: '防摔', prompts: ['防摔加厚手机壳', '气囊防摔保护壳'] },
      { name: '超薄', prompts: ['超薄手机壳', '轻薄贴合保护壳'] },
      { name: '全包', prompts: ['全包边手机壳', '镜头全包保护壳'] },
    ],
  },
  {
    id: 'color', label: '颜色', exclusive: true,
    items: [
      { name: '黑色', prompts: ['黑色产品图', '黑色手机壳'] },
      { name: '白色', prompts: ['白色产品图', '白色手机壳'] },
      { name: '透明色', prompts: ['无色透明产品', '清透无色外壳'] },
      { name: '金色', prompts: ['金色产品图', '金色手机壳'] },
      { name: '银色', prompts: ['银色产品图', '银色手机壳'] },
      { name: '蓝色', prompts: ['蓝色产品图', '蓝色手机壳'] },
      { name: '粉色', prompts: ['粉色产品图', '粉色手机壳'] },
      { name: '绿色', prompts: ['绿色产品图', '绿色手机壳'] },
      { name: '紫色', prompts: ['紫色产品图', '紫色手机壳'] },
      { name: '红色', prompts: ['红色产品图', '红色手机壳'] },
      { name: '橙色', prompts: ['橙色产品图', '橙色手机壳'] },
    ],
  },
  {
    id: 'content', label: '内容', exclusive: false,
    items: [
      { name: '人物', prompts: ['一张有人物的照片', '人物肖像或人像摄影'] },
      { name: '风景', prompts: ['一张风景照片', '自然风光摄影'] },
      { name: '建筑', prompts: ['一张建筑照片', '室内外建筑空间'] },
      { name: '静物', prompts: ['一张静物产品摄影', '桌面静物摆拍'] },
      { name: '插画', prompts: ['一张插画或手绘', '平面插画作品'] },
      { name: 'UI界面', prompts: ['一张手机App界面截图', '软件UI设计稿'] },
      { name: '纹理材质', prompts: ['一张材质纹理贴图', '无缝纹理表面'] },
      { name: 'Logo标识', prompts: ['一张Logo或品牌标识', '标志图形设计'] },
    ],
  },
];

const FLOOR = { shot: 0.22, angle: 0.22, material: 0.24, style: 0.23, color: 0.22, content: 0.22 };
const DROP = 0.04; // 组内距第一名落差超过此值则不要第二名（非互斥组）

function flatLabels() {
  const out = [];
  for (const g of GROUPS) for (const it of g.items) out.push({ group: g.id, groupLabel: g.label, exclusive: !!g.exclusive, name: it.name, prompts: it.prompts.slice() });
  return out;
}

/** 把自然语言里的领域词扩成更稳的 CLIP 提示（短词 → 产品图描述） */
function rewriteQuery(q) {
  q = String(q || '').trim();
  if (!q) return q;
  const hits = [];
  const low = q.toLowerCase();
  for (const g of GROUPS) {
    for (const it of g.items) {
      if (q.includes(it.name) || low.includes(it.name.toLowerCase())) hits.push(it.name);
      for (const p of it.prompts) {
        const key = it.name;
        if (q.includes(key)) { hits.push(key); break; }
      }
    }
  }
  // 常见口语同义
  const syn = [
    [/磁吸|magsafe/i, '磁吸'], [/透明壳|全透/, '透明'], [/磨砂壳|雾面/, '磨砂'],
    [/白底|纯白背景/, '白底图'], [/背面|后盖|镜头模组/, '背面'], [/侧面|侧视/, '侧面'],
    [/支架壳|带支架/, '支架'], [/防摔壳|气囊/, '防摔'],
  ];
  for (const [re, name] of syn) if (re.test(q)) hits.push(name);
  const uniq = [...new Set(hits)];
  if (!uniq.length) {
    // 无命中词表时仍加一层产品图模板，利于短中文查询
    if (/[\u3400-\u9fff]/.test(q) && q.length <= 24) return q + ' 产品图';
    return q;
  }
  return q + '，' + uniq.join('、') + ' 风格的产品图';
}

/** 从查询抽出可用作结构化过滤的 AI 标签名 */
function extractAiHints(q) {
  q = String(q || '');
  const names = [];
  for (const g of GROUPS) for (const it of g.items) {
    if (q.includes(it.name)) names.push(it.name);
  }
  const syn = { '透明壳': '透明', '磨砂壳': '磨砂', '白底': '白底图', '磁吸壳': '磁吸', 'MagSafe': '磁吸', 'magsafe': '磁吸' };
  for (const [k, v] of Object.entries(syn)) if (q.includes(k) && !names.includes(v)) names.push(v);
  return [...new Set(names)];
}

/**
 * 根据 {labelName → score} 与词表，产出每组推荐标签
 * scores: Map|Object name→number
 */
function pickTags(scores, o) {
  o = o || {};
  const minFloor = o.floor || null;
  const byGroup = new Map();
  for (const g of GROUPS) {
    const rows = g.items.map(it => ({ name: it.name, group: g.id, groupLabel: g.label, score: +((scores[it.name] != null ? scores[it.name] : scores.get && scores.get(it.name)) || 0) }))
      .sort((a, b) => b.score - a.score);
    const floor = minFloor != null ? minFloor : (FLOOR[g.id] != null ? FLOOR[g.id] : 0.22);
    if (!rows.length || rows[0].score < floor) continue;
    if (g.exclusive) {
      byGroup.set(g.id, [rows[0]]);
    } else {
      const top = rows[0].score;
      byGroup.set(g.id, rows.filter(r => r.score >= floor && r.score >= top - DROP).slice(0, 3));
    }
  }
  const tags = [];
  for (const rows of byGroup.values()) for (const r of rows) tags.push(r);
  tags.sort((a, b) => b.score - a.score);
  return tags;
}

function vocabSummary() {
  return GROUPS.map(g => ({ id: g.id, label: g.label, exclusive: g.exclusive, names: g.items.map(i => i.name) }));
}

module.exports = { GROUPS, FLOOR, flatLabels, rewriteQuery, extractAiHints, pickTags, vocabSummary };
