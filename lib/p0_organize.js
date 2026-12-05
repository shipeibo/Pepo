'use strict';
/**
 * P0-4 标签组 + 智能文件夹:便捷工厂(建「待审」等常用智能夹)。
 * 实际 CRUD 已在 library.js;这里只提供推荐种子规则。
 */
function seedSmartFolders() {
  return [
    { name: '待审', match: 'and', rules: [{ field: 'tag', op: 'any', value: ['待审'] }] },
    { name: '本周新增', match: 'and', rules: [{ field: 'dateAdded', op: 'withinDays', value: 7 }] },
    { name: '五星精选', match: 'and', rules: [{ field: 'star', op: 'gte', value: 5 }] },
    { name: '白底图', match: 'and', rules: [{ field: 'tag', op: 'any', value: ['白底图', '白底'] }] }
  ];
}
function seedTagGroups() {
  return [
    { name: '机型', tags: ['iPhone 16 Pro', 'iPhone 16', 'Samsung S25 Ultra', 'Mate 70'] },
    { name: '款式', tags: ['透明壳', '支架壳', 'MagSafe', '磨砂壳'] },
    { name: '材质', tags: ['TPU', 'PC', '硅胶', '皮革'] },
    { name: '状态', tags: ['待审', '需改', '通过', '已上架'] }
  ];
}
module.exports = { seedSmartFolders, seedTagGroups };
