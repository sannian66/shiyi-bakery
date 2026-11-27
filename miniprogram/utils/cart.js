// 购物车：按场景分开存（dinein / takeout / group:<团ID>），本地持久化
const KEY = 'cart_v1';
let carts = null;

function load() {
  if (!carts) carts = wx.getStorageSync(KEY) || {};
  return carts;
}
function save() {
  wx.setStorageSync(KEY, carts);
}

function lines(scope) {
  return (load()[scope] || []).filter((l) => l.qty > 0);
}

/** 增减数量；line 需含 productId/skuId/name/skuName/price/image，max 为可买上限（null 不限） */
function change(scope, line, delta) {
  const list = load()[scope] || (carts[scope] = []);
  let l = list.find((x) => x.productId === line.productId && x.skuId === line.skuId);
  if (!l) {
    l = { ...line, qty: 0 };
    list.push(l);
  }
  Object.assign(l, { price: line.price, name: line.name, skuName: line.skuName, image: line.image, max: line.max });
  const next = l.qty + delta;
  if (delta > 0 && l.max != null && next > l.max) {
    // 评审5-UI P3-1：提示扣掉托盘里已有的份数，说的是“还能再加几份”
    const room = l.max - l.qty;
    const title = l.max <= 0 ? '卖完啦' : room > 0 ? `最多还能再加 ${room} 份` : '托盘里已是全部库存';
    if (!l.qty) carts[scope] = list.filter((x) => x.qty > 0);
    wx.showToast({ title, icon: 'none' });
    return false;
  }
  l.qty = Math.max(0, next);
  carts[scope] = list.filter((x) => x.qty > 0);
  save();
  return true;
}

function clear(scope) {
  load();
  delete carts[scope];
  save();
}

function summary(scope) {
  const ls = lines(scope);
  const byProduct = {};
  const bySku = {};
  let count = 0,
    total = 0;
  ls.forEach((l) => {
    byProduct[l.productId] = (byProduct[l.productId] || 0) + l.qty;
    bySku[l.productId + '|' + l.skuId] = l.qty;
    count += l.qty;
    total += l.qty * l.price;
  });
  return { lines: ls, count, total, byProduct, bySku };
}

/**
 * 菜单刷新后，去掉已下架/不存在/售罄的规格，数量压到当前库存，同步最新价格。
 * 返回变更摘要，页面据此告诉顾客托盘变了（评审2-UI #18）：{ removed: [名称], reduced: [{ name, qty }] }
 */
function sync(scope, products) {
  const changes = { removed: [], reduced: [] };
  const list = load()[scope];
  if (!list) return changes;
  const map = {};
  products.forEach((p) => p.skus.forEach((s) => (map[p._id + '|' + s.id] = { p, s })));
  const label = (l) => l.name + (l.skuName && l.skuName !== '默认' ? '（' + l.skuName + '）' : '');
  carts[scope] = list
    .filter((l) => l.qty > 0)
    .map((l) => {
      const hit = map[l.productId + '|' + l.skuId];
      if (!hit) {
        changes.removed.push(label(l));
        return null;
      }
      const { p, s } = hit;
      const qty = s.stock != null ? Math.min(l.qty, s.stock) : l.qty;
      const next = { ...l, price: s.price, name: p.name, skuName: s.name, max: s.stock, qty };
      if (qty <= 0) changes.removed.push(label(next));
      else if (qty < l.qty) changes.reduced.push({ name: label(next), qty });
      return next;
    })
    .filter((l) => l && l.qty > 0);
  save();
  return changes;
}

/**
 * 结算报价带回各行当前单价（评审6-UI P3-1）：按 productId+skuId 回写托盘价格，只改价格、不动数量与其他字段。
 * 返回是否有价格变化。
 */
function reprice(scope, items) {
  const list = load()[scope];
  if (!list || !Array.isArray(items)) return false;
  const price = {};
  items.forEach((it) => {
    if (it && it.price != null) price[it.productId + '|' + it.skuId] = it.price;
  });
  let changed = false;
  list.forEach((l) => {
    const p = price[l.productId + '|' + l.skuId];
    if (p != null && p !== l.price) {
      l.price = p;
      changed = true;
    }
  });
  if (changed) save();
  return changed;
}

/** 托盘变更摘要的提示文案；没有变化返回空串 */
function syncNotice(changes) {
  if (!changes) return '';
  const parts = [];
  if (changes.removed.length)
    parts.push(
      changes.removed.slice(0, 2).join('、') + (changes.removed.length > 2 ? '等' : '') + ' 已售罄或下架，已从托盘移除',
    );
  changes.reduced
    .slice(0, 2)
    .forEach((r) => parts.push(r.name + ' 只剩 ' + r.qty + ' 份，托盘已改为 ' + r.qty + ' 份'));
  return parts.join('；');
}

/** 托盘被同步修改时告诉顾客（弹窗而非 toast：文案可能较长，toast 会被截断） */
function notifyChange(text) {
  if (text) wx.showModal({ title: '托盘有变化', content: text, showCancel: false, confirmText: '知道了' });
}

/** 底栏托盘角标：当前点单模式托盘里的件数，各 tab 页 onShow 同步（评审2-UI #24） */
function trayCount(mode) {
  return summary(['pickup', 'delivery', 'mail', 'takeout'].includes(mode) ? 'takeout' : 'dinein').count;
}

/** 某规格托盘里已有的份数 */
function qtyOf(scope, productId, skuId) {
  const l = lines(scope).find((x) => x.productId === productId && x.skuId === skuId);
  return l ? l.qty : 0;
}

module.exports = { lines, qtyOf, change, clear, summary, sync, reprice, syncNotice, notifyChange, trayCount };
