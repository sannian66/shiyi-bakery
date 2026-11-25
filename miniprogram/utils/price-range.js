// “起”价（评审2-UI #5）：取可售规格（或团购商品）的最低价；全部售罄时退回全部规格的最低价。
// 菜单、团列表、首页票根与货架共用。
const soldOut = (x) => {
  if (!x || x.archived) return true;
  if (x.stock == null) return false;
  return x.stock - (x.sold || 0) <= 0;
};

/** @returns {{ price: number, origin: number|undefined, varies: boolean }} varies：价格不止一种，需要标“起” */
function lowest(list) {
  const all = (list || []).filter((x) => x && !x.archived && Number.isFinite(Number(x.price)));
  if (!all.length) return { price: 0, origin: undefined, varies: false };
  const pool = all.filter((x) => !soldOut(x));
  const use = pool.length ? pool : all;
  const best = use.reduce((a, b) => (Number(b.price) < Number(a.price) ? b : a));
  const varies = new Set(use.map((x) => Number(x.price))).size > 1;
  return { price: Number(best.price), origin: best.originPrice, varies };
}

module.exports = { lowest, soldOut };
