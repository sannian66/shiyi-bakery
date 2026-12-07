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
    wx.showToast({ title: l.max > 0 ? `最多还能买 ${l.max} 份` : '卖完啦', icon: 'none' });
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

/** 菜单刷新后，去掉已下架/不存在的规格，同步最新价格 */
function sync(scope, products) {
  const list = load()[scope];
  if (!list) return;
  const map = {};
  products.forEach((p) => p.skus.forEach((s) => (map[p._id + '|' + s.id] = { p, s })));
  carts[scope] = list
    .filter((l) => map[l.productId + '|' + l.skuId])
    .map((l) => {
      const { p, s } = map[l.productId + '|' + l.skuId];
      return {
        ...l,
        price: s.price,
        name: p.name,
        skuName: s.name,
        image: (p.images && p.images[0]) || s.image || l.image,
        max: s.stock,
        qty: s.stock != null ? Math.min(l.qty, s.stock) : l.qty,
      };
    })
    .filter((l) => l.qty > 0);
  save();
}

module.exports = { lines, change, clear, summary, sync };
