// 商品、分类、桌台、开团 —— 顾客侧只读 + 管理侧增删改
const {
  C,
  _,
  bad,
  now,
  txn,
  cnDate,
  cnHM,
  getDoc,
  getAll,
  getSettings,
  str,
  int,
  cleanContentBlocks,
} = require('./common');

const PRODUCT_FIELDS = [
  'name',
  'subtitle',
  'description',
  'images',
  'categoryId',
  'dinein',
  'pickup',
  'delivery',
  'mail',
  'onSale',
  'sort',
  'skus',
];

/** 能不能到店自取：没单独设置过的老商品，跟着「堂食可点」走 */
const canPickup = (p) => (p.pickup == null ? !!p.dinein : !!p.pickup);
/** 能不能同城配送：没单独设置过的老商品，跟着「可邮寄」走 */
const canDeliver = (p) => (p.delivery == null ? !!p.mail : !!p.delivery);
/** 每种下单方式能买哪些商品 */
const CHANNEL = {
  dinein: (p) => !!p.dinein,
  pickup: canPickup,
  delivery: canDeliver,
  takeout: (p) => canPickup(p) || canDeliver(p),
};

/** 顾客视角：去掉库存精确数字之外的内部字段 */
function publicProduct(p) {
  return {
    _id: p._id,
    name: p.name,
    subtitle: p.subtitle || '',
    description: p.description || '',
    images: p.images || [],
    categoryId: p.categoryId || '',
    dinein: !!p.dinein,
    pickup: canPickup(p),
    delivery: canDeliver(p),
    mail: !!p.mail,
    sort: p.sort || 0,
    skus: (p.skus || [])
      .filter((s) => !s.archived)
      .map((s) => ({ id: s.id, name: s.name, price: s.price, stock: s.stock == null ? null : Math.max(0, s.stock) })),
  };
}

const byWeight = (a, b) => (b.sort || 0) - (a.sort || 0) || (a.createdAt || 0) - (b.createdAt || 0);

async function menu({ mode }) {
  const [cats, prods] = await Promise.all([getAll(C('categories')), getAll(C('products').where({ onSale: true }))]);
  const pick = mode === 'mail' ? CHANNEL.takeout : CHANNEL[mode] || CHANNEL.dinein;
  const list = prods
    .filter((p) => !p.archived && pick(p))
    .sort(byWeight)
    .map(publicProduct);
  const used = new Set(list.map((p) => p.categoryId));
  const categories = cats.sort(byWeight).filter((c) => used.has(c._id));
  if (list.some((p) => !p.categoryId || !cats.find((c) => c._id === p.categoryId)))
    categories.push({ _id: '', name: '其他' });
  return { categories, products: list };
}

async function home() {
  const t = now();
  const [prods, groups] = await Promise.all([
    C('products')
      .where({ onSale: true, archived: _.neq(true) })
      .orderBy('sort', 'desc')
      .limit(6)
      .get(),
    C('groups')
      .where({ closed: false, endAt: _.gt(t) })
      .orderBy('endAt', 'asc')
      .limit(5)
      .get(),
  ]);
  const settings = await getSettings();
  const featured = prods.data.filter((p) => !p.archived).map(publicProduct);
  const ids =
    settings.heroProductIds && settings.heroProductIds.length
      ? settings.heroProductIds
      : settings.heroProductId
        ? [settings.heroProductId]
        : [];
  const chosen = await Promise.all(ids.map((id) => getDoc('products', id)));
  const selected = chosen.filter((p) => p && p.onSale && !p.archived).map(publicProduct);
  const heroProducts = selected.length ? selected : featured;
  return {
    featured,
    heroProducts,
    heroProduct: heroProducts[0] || null,
    groups: groups.data.filter((g) => g.startAt <= t).map(publicGroup),
  };
}

// ---------- 开团 ----------
function groupState(g, t = now()) {
  if (g.closed || t >= g.endAt) return 'ended';
  if (t < g.startAt) return 'upcoming';
  return 'active';
}
function publicGroup(g) {
  return {
    _id: g._id,
    title: g.title,
    description: g.description || '',
    cover: g.cover || '',
    descriptionBlocks:
      g.descriptionBlocks && g.descriptionBlocks.length
        ? g.descriptionBlocks
        : g.description
          ? [{ id: 'legacy-description', type: 'paragraph', text: g.description, bold: false }]
          : [],
    allowedFulfillments: g.allowedFulfillments || ['express'],
    pickupStartAt: g.pickupStartAt || 0,
    pickupEndAt: g.pickupEndAt || 0,
    shipAt: g.shipAt || 0,
    defaultCarrier: g.defaultCarrier || '',
    startAt: g.startAt,
    endAt: g.endAt,
    shipNote: g.shipNote || '',
    freeShipping: !!g.freeShipping,
    state: groupState(g),
    joined: g.joined || 0,
    items: (g.items || []).map((i) => ({
      skuId: i.skuId,
      productId: i.productId,
      name: i.name,
      skuName: i.skuName,
      image: i.image || '',
      categoryId: i.categoryId || '',
      categoryName: i.categoryName || '其他',
      price: i.price,
      originPrice: i.originPrice || 0,
      stock: i.stock == null ? null : i.stock,
      sold: i.sold || 0,
    })),
  };
}
async function groupList() {
  const t = now();
  const r = await C('groups')
    .where(_.or([{ closed: false, endAt: _.gt(t) }, { endAt: _.gt(t - 3 * 24 * 3600e3) }]))
    .orderBy('endAt', 'asc')
    .limit(30)
    .get();
  const list = r.data.map(publicGroup);
  const rank = { active: 0, upcoming: 1, ended: 2 };
  return list.sort((a, b) => rank[a.state] - rank[b.state]);
}
async function groupDetail({ id }) {
  const g = await getDoc('groups', id);
  if (!g) bad('这个团找不到了');
  return publicGroup(g);
}

async function tableInfo({ id }) {
  const t = await getDoc('tables', id);
  if (!t || t.deleted) bad('桌号无效，请找店员帮忙');
  return { _id: t._id, name: t.name };
}

// ================= 管理侧 =================
function cleanSkus(skus) {
  if (!Array.isArray(skus) || !skus.length) bad('至少要有一个规格和价格');
  if (skus.length > 20) bad('规格太多了');
  const seen = new Set();
  return skus.map((s, i) => {
    const id = str(s.id, 32) || `s${now().toString(36)}${i}`;
    if (seen.has(id)) bad('规格 ID 重复');
    seen.add(id);
    const price = int(s.price, -1);
    if (price < 1) bad(`「${s.name || '默认'}」价格要大于 0`);
    const stock = s.stock === '' || s.stock == null ? null : Math.max(0, int(s.stock));
    // 每日数量：每天出炉几个。填了的规格，点「一键补货」时库存会恢复成这个数；null = 不参与补货
    const dailyStock = s.dailyStock === '' || s.dailyStock == null ? null : Math.max(0, int(s.dailyStock));
    const out = { id, name: str(s.name, 20) || '默认', price, stock, dailyStock };
    // stockBase：编辑页打开时看到的库存；有它时保存按差值调整（不在库存字段落库）
    if (s.stockBase === null || Number.isSafeInteger(s.stockBase))
      Object.defineProperty(out, 'stockBase', { value: s.stockBase, enumerable: false });
    // physicalStock：店员快速改库存时填的“店里实有数量”，保存时扣掉未付款占用
    if (Number.isSafeInteger(s.physicalStock) && s.physicalStock >= 0)
      Object.defineProperty(out, 'physicalStock', { value: s.physicalStock, enumerable: false });
    return out;
  });
}

async function adminProducts() {
  const [cats, prods] = await Promise.all([getAll(C('categories')), getAll(C('products'))]);
  const { autoRestockTime } = await getSettings();
  return {
    categories: cats.sort(byWeight),
    products: prods
      .filter((p) => !p.archived)
      .sort(byWeight)
      .map((p) => ({
        ...p,
        skus: (p.skus || []).filter((s) => !s.archived),
        pickup: canPickup(p),
        delivery: canDeliver(p),
      })),
    autoRestockTime,
  };
}

/** 未付款订单及改单待补款占着的普通商品数量（它们取消时会返库） */
async function countReserved() {
  const reserved = new Map();
  const unpaid = await getAll(C('orders').where({ status: 'unpaid' }), 2000);
  for (const o of unpaid) {
    if (o.stockReturned || (o.source || (o.type === 'group' ? 'group' : 'menu')) === 'group') continue;
    for (const l of o.items || []) {
      const k = l.productId + '|' + l.skuId;
      reserved.set(k, (reserved.get(k) || 0) + Math.max(0, (l.qty || 0) - (l.refundedQty || 0)));
    }
  }
  const pendingChanges = await getAll(C('order_changes').where({ status: 'awaiting_payment' }), 500);
  for (const c of pendingChanges)
    for (const l of c.reservedItems || []) {
      if (l.inventorySource === 'group') continue;
      const k = l.productId + '|' + l.skuId;
      reserved.set(k, (reserved.get(k) || 0) + Math.max(0, l.qty || 0));
    }
  return reserved;
}

/** 一键补货：把填了「每日数量」的规格，库存恢复成每日数量（每天出炉后点一下） */
async function restock() {
  const prods = (await getAll(C('products'))).filter(
    (p) => !p.archived && (p.skus || []).some((s) => !s.archived && s.dailyStock != null),
  );
  // 未付款订单及改单待补款占着的数量：它们超时取消时会返库，补货时先扣掉，避免返库后超过每日数量
  // 先记库存快照再统计占用；事务内库存与快照不同说明期间有下单/取消，重新统计后再补，避免并发多卖
  const firstReserved = prods.length ? await countReserved() : new Map(); // prods 已在统计前读取，作为第一次快照
  const one = async (p) => {
    for (let attempt = 0; attempt < 3; attempt++) {
      const snap = attempt
        ? (
            await C('products')
              .doc(p._id)
              .get()
              .catch(() => ({}))
          ).data
        : p;
      if (!snap) return 0;
      const reserved = attempt ? await countReserved() : firstReserved;
      const r = await txn(async (tx) => {
        const cur = (
          await tx
            .collection('products')
            .doc(p._id)
            .get()
            .catch(() => ({}))
        ).data;
        if (!cur) return 0;
        if (JSON.stringify(cur.skus.map((s) => s.stock)) !== JSON.stringify(snap.skus.map((s) => s.stock))) return -1;
        const next = cur.skus.map((s) =>
          !s.archived && s.dailyStock != null
            ? { ...s, stock: Math.max(0, s.dailyStock - (reserved.get(p._id + '|' + s.id) || 0)) }
            : s,
        );
        // restockedAt：退款返库以此判断——补货前下的单退款时不再把库存加回当天
        const stamped = next.map((s) => (!s.archived && s.dailyStock != null ? { ...s, restockedAt: now() } : s));
        await tx
          .collection('products')
          .doc(p._id)
          .update({ data: { skus: stamped, updatedAt: now() } });
        return next.filter((s) => !s.archived && s.dailyStock != null).length;
      });
      if (r !== -1) return r;
    }
    return 0; // 连续变化：本次跳过，下次补货或店员手动补货时再处理
  };
  // 云函数有运行时长限制，所以同时处理，每批 10 个
  let products = 0,
    skus = 0;
  for (let i = 0; i < prods.length; i += 10) {
    for (const n of await Promise.all(prods.slice(i, i + 10).map(one)))
      if (n) {
        products++;
        skus += n;
      }
  }
  return { products, skus };
}

/**
 * 每天自动补货（定时任务每 2 分钟来问一次）：店铺设置里填了时间、现在已经到点、今天还没补过，就补一次。
 * 「今天补过了」记在 counters/auto-restock 里，先记再补：宁可漏一次（店主可以手动点），
 * 也不要因为出错每 2 分钟重复补、把刚卖掉的库存又加回去。
 */
async function autoRestock() {
  const { autoRestockTime } = await getSettings();
  if (!autoRestockTime || cnHM() < autoRestockTime) return null;
  const today = cnDate();
  const pre = await getDoc('counters', 'auto-restock');
  if (pre && pre.date === today) return null;
  const first = await txn(async (tx) => {
    const ref = tx.collection('counters').doc('auto-restock');
    const c = (await ref.get().catch(() => ({}))).data;
    if (c && c.date === today) return false;
    await ref.set({ data: { date: today, at: now() } });
    return true;
  });
  return first ? restock() : null;
}

async function saveProduct({ product }) {
  const p = product || {};
  const data = {};
  for (const k of PRODUCT_FIELDS) if (k in p) data[k] = p[k];
  if ('name' in data) {
    data.name = str(data.name, 40);
    if (!data.name) bad('请填写商品名称');
  }
  if ('subtitle' in data) data.subtitle = str(data.subtitle, 60);
  if ('description' in data) data.description = str(data.description, 1000);
  if ('images' in data)
    data.images = (Array.isArray(data.images) ? data.images : []).slice(0, 9).map((x) => str(x, 300));
  if ('categoryId' in data) data.categoryId = str(data.categoryId, 64);
  for (const k of ['dinein', 'pickup', 'delivery', 'mail', 'onSale']) if (k in data) data[k] = !!data[k];
  if ('sort' in data) data.sort = int(data.sort);
  if ('skus' in data) data.skus = cleanSkus(data.skus);
  data.updatedAt = now();

  if (p._id) {
    const reserved =
      data.skus && data.skus.some((s) => s.physicalStock !== undefined) ? await countReserved() : new Map();
    // 事务内读最新库存再合并：店员编辑期间顾客下单扣掉的库存不会被表单里的旧数覆盖
    await txn(async (tx) => {
      const old = (
        await tx
          .collection('products')
          .doc(String(p._id))
          .get()
          .catch(() => ({}))
      ).data;
      if (!old || old.archived) bad('商品不存在');
      if (data.skus) {
        const current = new Map((old.skus || []).map((s) => [s.id, s]));
        data.skus = data.skus.map((s) => {
          const cur = current.get(s.id);
          const keep = cur && cur.restockedAt ? { restockedAt: cur.restockedAt } : {}; // 保留补货标记，退款返库判断依赖它
          if (cur && s.physicalStock !== undefined)
            return { ...s, ...keep, stock: Math.max(0, s.physicalStock - (reserved.get(p._id + '|' + s.id) || 0)) };
          if (!cur || s.stockBase === undefined) return { ...s, ...keep };
          const base = s.stockBase;
          if (s.stock === base) return { ...s, ...keep, stock: cur.stock }; // 没改库存：保留最新值
          if (s.stock != null && base != null && cur.stock != null)
            return { ...s, ...keep, stock: Math.max(0, cur.stock + (s.stock - base)) }; // 改了：按差值
          return { ...s, ...keep };
        });
        const active = new Set(data.skus.map((s) => s.id));
        data.skus.push(...(old.skus || []).filter((s) => !active.has(s.id)).map((s) => ({ ...s, archived: true })));
      }
      await tx.collection('products').doc(String(p._id)).update({ data });
    });
    return { _id: p._id };
  }
  if (!data.name || !data.skus) bad('请填写商品名称和价格');
  const doc = {
    subtitle: '',
    description: '',
    images: [],
    categoryId: '',
    dinein: true,
    mail: false,
    onSale: true,
    sort: 0,
    ...data,
    createdAt: now(),
  };
  const r = await C('products').add({ data: doc });
  return { _id: r._id };
}

async function deleteProduct({ id }) {
  if (!(await getDoc('products', id))) bad('商品不存在');
  await C('products')
    .doc(id)
    .update({ data: { archived: true, onSale: false, archivedAt: now() } });
  return { ok: true };
}

async function saveCategory({ category }) {
  const c = category || {};
  const name = str(c.name, 12);
  if (!name) bad('分类名不能为空');
  const data = { name, sort: int(c.sort) };
  if (c._id) {
    await C('categories').doc(c._id).update({ data });
    return { _id: c._id };
  }
  const r = await C('categories').add({ data: { ...data, createdAt: now() } });
  return { _id: r._id };
}
async function deleteCategory({ id }) {
  await C('categories').doc(id).remove();
  await C('products')
    .where({ categoryId: id })
    .update({ data: { categoryId: '' } });
  return { ok: true };
}

// ---------- 桌台 ----------
async function tables() {
  const list = await getAll(C('tables').where({ deleted: _.neq(true) }));
  return list.sort((a, b) => (a.sort || 0) - (b.sort || 0) || a.createdAt - b.createdAt);
}
async function saveTable({ table }) {
  const name = str(table && table.name, 12);
  if (!name) bad('请填写桌号');
  if (table._id) {
    await C('tables')
      .doc(table._id)
      .update({ data: { name, sort: int(table.sort) } });
    return { _id: table._id };
  }
  // 桌码 scene 最长 32 字符，所以桌台用自己生成的短 ID
  const id = 'T' + Math.random().toString(36).slice(2, 8).toUpperCase();
  await C('tables')
    .doc(id)
    .set({ data: { name, sort: int(table.sort), deleted: false, createdAt: now() } });
  return { _id: id };
}
async function deleteTable({ id }) {
  await C('tables')
    .doc(id)
    .update({ data: { deleted: true } });
  return { ok: true };
}

// ---------- 开团（管理） ----------
async function adminGroups() {
  const r = await C('groups').orderBy('createdAt', 'desc').limit(50).get();
  return r.data.map((g) => ({ ...publicGroup(g), closed: !!g.closed }));
}

async function saveGroup({ group }) {
  const g = group || {};
  const title = str(g.title, 40);
  if (!title) bad('请填写团名');
  const startAt = int(g.startAt),
    endAt = int(g.endAt);
  if (!startAt || !endAt || endAt <= startAt) bad('截团时间要晚于开团时间');
  if (!Array.isArray(g.items) || !g.items.length) bad('请至少选一个商品');

  const old = g._id ? await getDoc('groups', g._id) : null;
  if (g._id && !old) bad('团不存在');
  const oldItems = new Map(((old && old.items) || []).map((i) => [i.productId + '|' + i.skuId, i]));
  const chosenKeys = new Set(g.items.map((i) => i.productId + '|' + i.skuId));
  if (chosenKeys.size !== g.items.length) bad('同一商品规格不能重复加入团购');
  if (((old && old.items) || []).some((i) => i.sold > 0 && !chosenKeys.has(i.productId + '|' + i.skuId)))
    bad('已有订单的团购商品不能移除');

  const productIds = [...new Set(g.items.map((i) => str(i.productId, 64)))];
  const products = new Map();
  for (const id of productIds) {
    const p = await getDoc('products', id);
    if (!p || p.archived) bad('有商品已被归档，请重新选择');
    products.set(id, p);
  }
  // 品类快照：截团后按品类汇总要用
  const cats = new Map((await getAll(C('categories'))).map((c) => [c._id, c.name]));
  const items = g.items.map((i) => {
    const p = products.get(i.productId);
    const sku = (p.skus || []).find((s) => s.id === i.skuId);
    if (!sku || sku.archived) bad(`「${p.name}」的规格已变动，请重新选择`);
    const price = int(i.price, -1);
    if (price < 1) bad(`「${p.name}」团购价要大于 0`);
    const prev = oldItems.get(p._id + '|' + sku.id);
    const sold = prev ? prev.sold || 0 : 0;
    const stock = i.stock === '' || i.stock == null ? null : Math.max(sold, int(i.stock));
    return {
      productId: p._id,
      skuId: sku.id,
      name: p.name,
      skuName: sku.name,
      image: (p.images || [])[0] || '',
      categoryId: p.categoryId || '',
      categoryName: cats.get(p.categoryId) || '',
      price,
      originPrice: sku.price,
      stock,
      sold,
    };
  });
  const allowed =
    g.allowedFulfillments === undefined
      ? (old && old.allowedFulfillments) || ['express']
      : [...new Set(Array.isArray(g.allowedFulfillments) ? g.allowedFulfillments : [])];
  if (!allowed.length || allowed.some((f) => !['dinein', 'pickup', 'courier', 'express'].includes(f)))
    bad('请选择有效的团购交付方式');
  const pickupStartAt = int(g.pickupStartAt == null ? old && old.pickupStartAt : g.pickupStartAt);
  const pickupEndAt = int(g.pickupEndAt == null ? old && old.pickupEndAt : g.pickupEndAt);
  if (allowed.some((f) => f === 'dinein' || f === 'pickup') && (!pickupStartAt || pickupEndAt <= pickupStartAt))
    bad('请填写有效的到店领取时间');
  const data = {
    title,
    description: str(g.description, 1000),
    cover: str(g.cover, 300),
    startAt,
    endAt,
    shipNote: str(g.shipNote, 60),
    freeShipping: !!g.freeShipping,
    descriptionBlocks:
      g.descriptionBlocks === undefined
        ? (old && old.descriptionBlocks) || []
        : cleanContentBlocks(g.descriptionBlocks),
    allowedFulfillments: allowed,
    pickupStartAt,
    pickupEndAt,
    shipAt: int(g.shipAt == null ? old && old.shipAt : g.shipAt),
    defaultCarrier: str(g.defaultCarrier == null ? old && old.defaultCarrier : g.defaultCarrier, 40),
    items,
    closed: !!g.closed,
    updatedAt: now(),
    schemaVersion: 3,
  };
  if (old) {
    await txn(async (tx) => {
      const current = (await tx.collection('groups').doc(g._id).get()).data;
      if ((current.items || []).some((i) => i.sold > 0 && !chosenKeys.has(i.productId + '|' + i.skuId)))
        bad('已有订单的团购商品不能移除');
      const currentItems = new Map((current.items || []).map((i) => [i.productId + '|' + i.skuId, i]));
      const next = data.items.map((i) => {
        const sold = (currentItems.get(i.productId + '|' + i.skuId) || {}).sold || 0;
        return { ...i, sold, stock: i.stock == null ? null : Math.max(i.stock, sold) };
      });
      await tx
        .collection('groups')
        .doc(g._id)
        .update({ data: { ...data, items: next } });
    });
    return { _id: g._id };
  }
  const r = await C('groups').add({ data: { ...data, joined: 0, createdAt: now() } });
  return { _id: r._id };
}

async function closeGroup({ id, closed }) {
  await C('groups')
    .doc(id)
    .update({ data: { closed: closed !== false, updatedAt: now() } });
  return { ok: true };
}

module.exports = {
  menu,
  home,
  groupList,
  groupDetail,
  tableInfo,
  groupState,
  publicProduct,
  canPickup,
  canDeliver,
  adminProducts,
  saveProduct,
  deleteProduct,
  restock,
  autoRestock,
  saveCategory,
  deleteCategory,
  tables,
  saveTable,
  deleteTable,
  adminGroups,
  saveGroup,
  closeGroup,
};
