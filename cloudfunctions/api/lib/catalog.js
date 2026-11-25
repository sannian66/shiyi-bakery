// 商品、分类、桌台、开团 —— 顾客侧只读 + 管理侧增删改
const crypto = require('crypto');
const { C, _, bad, now, txn, cnDate, cnHM, getDoc, txGet, getAll, getSettings, str, int, cleanContentBlocks } = require('./common');
const { PAID_STATES, lineReservedAt, isOldBatch } = require('./order-model');

const PRODUCT_FIELDS = ['name', 'subtitle', 'description', 'images', 'categoryId', 'dinein', 'pickup', 'delivery', 'mail', 'onSale', 'sort', 'skus'];

/** 能不能到店自取：没单独设置过的老商品，跟着「堂食可点」走 */
const canPickup = (p) => (p.pickup == null ? !!p.dinein : !!p.pickup);
/** 能不能同城配送：没单独设置过的老商品，跟着「可邮寄」走 */
const canDeliver = (p) => (p.delivery == null ? !!p.mail : !!p.delivery);
/** 每种下单方式能买哪些商品 */
const CHANNEL = { dinein: (p) => !!p.dinein, pickup: canPickup, delivery: canDeliver, takeout: (p) => canPickup(p) || canDeliver(p) };

/** 顾客视角：去掉库存精确数字之外的内部字段 */
function publicProduct(p) {
  return {
    _id: p._id, name: p.name, subtitle: p.subtitle || '', description: p.description || '',
    images: p.images || [], categoryId: p.categoryId || '', dinein: !!p.dinein, pickup: canPickup(p), delivery: canDeliver(p), mail: !!p.mail, sort: p.sort || 0,
    skus: (p.skus || []).filter((s) => !s.archived).map((s) => ({ id: s.id, name: s.name, price: s.price, stock: s.stock == null ? null : Math.max(0, s.stock) })),
  };
}

const byWeight = (a, b) => (b.sort || 0) - (a.sort || 0) || (a.createdAt || 0) - (b.createdAt || 0);

async function menu({ mode }) {
  const [cats, prods] = await Promise.all([
    getAll(C('categories').orderBy('_id', 'asc')),
    getAll(C('products').where({ onSale: true }).orderBy('_id', 'asc')),
  ]);
  const pick = mode === 'mail' ? CHANNEL.takeout : CHANNEL[mode] || CHANNEL.dinein;
  const list = prods.filter((p) => !p.archived && pick(p)).sort(byWeight).map(publicProduct);
  const used = new Set(list.map((p) => p.categoryId));
  const categories = cats.sort(byWeight).filter((c) => used.has(c._id));
  if (list.some((p) => !p.categoryId || !cats.find((c) => c._id === p.categoryId))) categories.push({ _id: '', name: '其他' });
  return { categories, products: list };
}

async function home() {
  const t = now();
  const [prods, groups, settings] = await Promise.all([
    C('products').where({ onSale: true, archived: _.neq(true) }).orderBy('sort', 'desc').orderBy('_id', 'asc').limit(6).get(),
    C('groups').where({ closed: false, endAt: _.gt(t) }).orderBy('endAt', 'asc').limit(5).get(),
    getSettings(),
  ]);
  const featured = prods.data.filter((p) => !p.archived).map(publicProduct);
  const ids = settings.heroProductIds && settings.heroProductIds.length ? settings.heroProductIds : settings.heroProductId ? [settings.heroProductId] : [];
  const chosen = await Promise.all(ids.map((id) => getDoc('products', id)));
  const selected = chosen.filter((p) => p && p.onSale && !p.archived).map(publicProduct);
  const heroProducts = selected.length ? selected : featured;
  return {
    featured, heroProducts, heroProduct: heroProducts[0] || null,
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
    _id: g._id, title: g.title, description: g.description || '', cover: g.cover || '',
    descriptionBlocks: g.descriptionBlocks && g.descriptionBlocks.length ? g.descriptionBlocks
      : g.description ? [{ id: 'legacy-description', type: 'paragraph', text: g.description, bold: false }] : [],
    allowedFulfillments: g.allowedFulfillments || ['express'],
    pickupStartAt: g.pickupStartAt || 0, pickupEndAt: g.pickupEndAt || 0, shipAt: g.shipAt || 0,
    defaultCarrier: g.defaultCarrier || '',
    startAt: g.startAt, endAt: g.endAt, shipNote: g.shipNote || '', freeShipping: !!g.freeShipping,
    state: groupState(g), joined: g.joined || 0,
    items: (g.items || []).map((i) => ({
      skuId: i.skuId, productId: i.productId, name: i.name, skuName: i.skuName, image: i.image || '',
      categoryId: i.categoryId || '', categoryName: i.categoryName || '其他',
      price: i.price, originPrice: i.originPrice || 0, stock: i.stock == null ? null : i.stock, sold: i.sold || 0,
    })),
  };
}
async function groupList() {
  const t = now();
  const r = await C('groups').where(_.or([{ closed: false, endAt: _.gt(t) }, { endAt: _.gt(t - 3 * 24 * 3600e3) }])).orderBy('endAt', 'asc').limit(30).get();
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
    // stockBase：编辑页打开时读到的库存。带了才把「输入值 - 打开时的值」作为增减量；没带就不改已有规格的库存
    const hasBase = s && Object.prototype.hasOwnProperty.call(s, 'stockBase');
    const stockBase = !hasBase || s.stockBase === '' || s.stockBase == null ? null : Math.max(0, int(s.stockBase));
    return { id, name: str(s.name, 20) || '默认', price, stock, dailyStock, hasBase, stockBase };
  });
}
const stockOf = (s) => (s && s.stock != null ? s.stock : null);
/** 资料与库存分开：已有规格的库存以数据库当前值为准，只叠加店员在编辑页的改动量。 */
function mergeSkus(currentSkus, cleaned) {
  const current = new Map((currentSkus || []).map((s) => [s.id, s]));
  const next = cleaned.map(({ hasBase, stockBase, ...sku }) => {
    const old = current.get(sku.id);
    if (!old) return sku;
    const { archived, ...kept } = old; const was = stockOf(old);
    let stock = was;
    if (hasBase) {
      if (sku.stock === null) stock = null;
      else if (stockBase === null || was === null) stock = sku.stock;
      else stock = Math.max(0, was + sku.stock - stockBase);
    }
    return { ...kept, ...sku, stock };
  });
  const active = new Set(next.map((s) => s.id));
  next.push(...(currentSkus || []).filter((s) => !active.has(s.id)).map((s) => ({ ...s, archived: true })));
  return next;
}
/** 每个商品保留最近几次编辑请求号，用于识别重复保存 */
const EDIT_REQUEST_KEEP = 10;
const requestDocId = (prefix, requestId) => prefix + crypto.createHash('sha256').update(prefix + ':' + str(requestId, 100)).digest('hex').slice(0, 28);

async function adminProducts() {
  const [cats, prods] = await Promise.all([getAll(C('categories').orderBy('_id', 'asc')), getAll(C('products').orderBy('_id', 'asc'))]);
  const [{ autoRestockTime }, restockState] = await Promise.all([getSettings(), getDoc('counters', 'auto-restock')]);
  const restockFailed = restockState && restockState.date === cnDate() && Array.isArray(restockState.failed) ? restockState.failed.length : 0;
  return { restockFailed, restockWarning: restockFailed ? `今天有${restockFailed}个商品自动补货未成功，请点「一键补货」` : '', categories: cats.sort(byWeight), products: prods.filter((p) => !p.archived).sort(byWeight).map((p) => ({ ...p, skus: (p.skus || []).filter((s) => !s.archived), pickup: canPickup(p), delivery: canDeliver(p) })), autoRestockTime };
}

/**
 * 一键补货：把填了「每日数量」的规格，库存恢复成每日数量（每天出炉后点一下），并记下 restockedAt。
 * 补货前已付款的占用属于旧批次，之后退款时按 restockedAt 判断不再叠加到今天的库存。
 * RO3：补货时仍未付款（或补货后才付款）的单、待补款改单的暂占，之后付款仍会从“今天这一炉”出货，
 * 所以补货后立刻把这些占用顺延到新批次：从今天库存扣除，并把行的 reservedAt 改为补货时间（取消时照常返还）。
 * @param {string[]} [onlyIds] 只补这些商品（自动补货失败项重试用）
 */
async function restock(onlyIds) {
  const daily = (p) => !p.archived && (p.skus || []).some((s) => !s.archived && s.dailyStock != null);
  const all = (await getAll(C('products').orderBy('_id', 'asc'))).filter(daily);
  const prods = onlyIds ? all.filter((p) => onlyIds.includes(p._id)) : all;
  const t = now();
  // 放进事务里重新读一次，避免和顾客同时下单扣库存互相覆盖
  const one = (p) => txn(async (tx) => {
    const cur = await txGet(tx, 'products', p._id);
    if (!cur) return 0;
    const next = cur.skus.map((s) => (!s.archived && s.dailyStock != null ? { ...s, stock: s.dailyStock, restockedAt: t } : s));
    await tx.collection('products').doc(p._id).update({ data: { skus: next, updatedAt: t } });
    return next.filter((s) => !s.archived && s.dailyStock != null).length;
  });
  // 云函数有运行时长限制，所以同时处理，每批 10 个；单个商品失败不影响其他商品（RO16），失败的记下来。
  let products = 0, skus = 0, firstError = null; const failed = [], done = [];
  for (let i = 0; i < prods.length; i += 10) {
    const batch = prods.slice(i, i + 10), results = await Promise.allSettled(batch.map(one));
    results.forEach((r, k) => {
      if (r.status === 'rejected') { failed.push(batch[k]._id); firstError ||= r.reason; console.error('restock', batch[k]._id, r.reason && r.reason.message); }
      else if (r.value) { products++; skus += r.value; done.push(batch[k]._id); }
    });
  }
  if (failed.length && !done.length) throw firstError; // 全部失败（如数据库不可用）：整体报错，库存未改
  const carried = done.length ? await carryReservations(new Set(done), t) : 0;
  return { products, skus, ...(failed.length ? { failed } : {}), ...(carried ? { carried } : {}) };
}

/** 该行是否需要顺延到 restockedAt 这一批：商品库存、该规格按每日数量补过、占用早于补货。 */
function carryLines(lines, order, product, restockedAt) {
  const out = [];
  for (const [i, l] of (lines || []).entries()) {
    if (l.productId !== product._id || l.inventorySource === 'group') continue;
    const sku = (product.skus || []).find((x) => x.id === l.skuId);
    const qty = Math.max(0, int(l.qty) - int(l.refundedQty));
    if (sku && qty && sku.restockedAt === restockedAt && isOldBatch(sku, lineReservedAt(order, l))) out.push({ i, sku, qty });
  }
  return out;
}
/** 顺延一张订单（未付款或补货后才付款）或一笔待补款改单的暂占。每单一个事务，重读后判断，重复执行不重复扣。 */
async function carryOne(kind, id, productIds, restockedAt) {
  return txn(async (tx) => {
    const doc = await txGet(tx, kind === 'order' ? 'orders' : 'order_changes', id); if (!doc) return 0;
    if (kind === 'order' && !(doc.status === 'unpaid' || PAID_STATES.includes(doc.status) && doc.paidAt > restockedAt)) return 0;
    if (kind === 'change' && !['awaiting_payment', 'paid'].includes(doc.status)) return 0;
    const order = kind === 'order' ? doc : { createdAt: doc.reservedAt || doc.createdAt, items: [] };
    const lines = (kind === 'order' ? doc.items : doc.reservedItems).map((l) => ({ ...l }));
    let moved = 0;
    for (const pid of productIds) {
      const product = await txGet(tx, 'products', pid); if (!product) continue;
      const hits = carryLines(lines, order, product, restockedAt); if (!hits.length) continue;
      const skus = product.skus.map((x) => ({ ...x }));
      for (const h of hits) {
        skus.find((x) => x.id === h.sku.id).stock -= h.qty; // 可能为负：表示今天已承诺超过日产，后续下单会被拦住
        lines[h.i].reservedAt = restockedAt; moved += h.qty;
      }
      await tx.collection('products').doc(pid).update({ data: { skus } });
    }
    if (!moved) return 0;
    if (kind === 'order') await tx.collection('orders').doc(id).update({ data: { items: lines } });
    else {
      const keys = new Set(lines.filter((l) => l.reservedAt === restockedAt).map((l) => l.productId + '|' + l.skuId));
      const items = (doc.nextBill.items || []).map((l) => (keys.has(l.productId + '|' + l.skuId) ? { ...l, reservedAt: restockedAt } : l));
      await tx.collection('order_changes').doc(id).update({ data: { reservedItems: lines, reservedAt: restockedAt, 'nextBill.items': items } });
    }
    return moved;
  });
}
async function carryReservations(productIds, restockedAt) {
  const [unpaid, paidLate, changes] = await Promise.all([
    getAll(C('orders').where({ status: 'unpaid', createdAt: _.lt(restockedAt) }).orderBy('createdAt', 'asc').orderBy('_id', 'asc'), 500),
    getAll(C('orders').where({ status: _.in(PAID_STATES), paidAt: _.gt(restockedAt), createdAt: _.lt(restockedAt) }).orderBy('paidAt', 'asc').orderBy('_id', 'asc'), 200),
    getAll(C('order_changes').where({ status: _.in(['awaiting_payment', 'paid']), createdAt: _.lt(restockedAt) }).orderBy('createdAt', 'asc').orderBy('_id', 'asc'), 200),
  ]);
  const touches = (lines) => (lines || []).some((l) => productIds.has(l.productId) && l.inventorySource !== 'group');
  const jobs = [...[...unpaid, ...paidLate].filter((o) => touches(o.items)).map((o) => ['order', o._id]),
    ...changes.filter((c) => touches(c.reservedItems)).map((c) => ['change', c._id])];
  let moved = 0;
  for (const [kind, id] of jobs) {
    const ids = [...productIds];
    try { moved += await carryOne(kind, id, ids, restockedAt); }
    catch (e) { console.error('restock carry', kind, id, e && e.message); }
  }
  return moved;
}

/**
 * 每天自动补货（定时任务每 2 分钟来问一次）：店铺设置里填了时间、现在已经到点、今天还没补过，就补一次。
 * 「今天补过了」记在 counters/auto-restock 里，先记再补：不会因为出错每 2 分钟重复补、把刚卖掉的库存又加回去。
 * RO16：补完把失败的商品记下来（failed），当天后续轮次只重试这些商品，最多 3 次；店员在商品页能看到未补成功的数量。
 */
const RESTOCK_RETRIES = 3;
async function autoRestock() {
  const { autoRestockTime } = await getSettings();
  if (!autoRestockTime || cnHM() < autoRestockTime) return null;
  const today = cnDate();
  const plan = await txn(async (tx) => {
    const ref = tx.collection('counters').doc('auto-restock');
    const c = await txGet(tx, 'counters', 'auto-restock');
    if (c && c.date === today) {
      const failed = Array.isArray(c.failed) ? c.failed : [];
      if (!failed.length || int(c.retries) >= RESTOCK_RETRIES) return null;
      await ref.update({ data: { retries: int(c.retries) + 1, at: now() } });
      return { ids: failed };
    }
    await ref.set({ data: { date: today, at: now(), failed: [], retries: 0 } });
    return { ids: null };
  });
  if (!plan) return null;
  const r = await restock(plan.ids || undefined);
  await C('counters').doc('auto-restock').update({ data: { failed: r.failed || [], finishedAt: now() } })
    .catch((e) => console.error('auto-restock result', e && e.message));
  return r;
}

async function saveProduct({ product, requestId }) {
  const p = product || {};
  const data = {};
  for (const k of PRODUCT_FIELDS) if (k in p) data[k] = p[k];
  if ('name' in data) { data.name = str(data.name, 40); if (!data.name) bad('请填写商品名称'); }
  if ('subtitle' in data) data.subtitle = str(data.subtitle, 60);
  if ('description' in data) data.description = str(data.description, 1000);
  if ('images' in data) data.images = (Array.isArray(data.images) ? data.images : []).slice(0, 9).map((x) => str(x, 300));
  if ('categoryId' in data) data.categoryId = str(data.categoryId, 64);
  for (const k of ['dinein', 'pickup', 'delivery', 'mail', 'onSale']) if (k in data) data[k] = !!data[k];
  if ('sort' in data) data.sort = int(data.sort);
  const skus = 'skus' in data ? cleanSkus(data.skus) : null;
  delete data.skus;
  data.updatedAt = now();

  if (p._id) {
    // 事务内读当前库存再合并，打开编辑页到保存之间顾客买走的数量不会被加回去。
    // 编辑带 requestId：同一次保存（连点、超时重试）只合并一次库存增减量，重复请求直接返回（评审2-UI #1）。
    const rid = str(requestId, 100);
    return txn(async (tx) => {
      const old = await txGet(tx, 'products', p._id);
      if (!old || old.archived) bad('商品不存在');
      const seen = Array.isArray(old.editRequestIds) ? old.editRequestIds : [];
      if (rid && seen.includes(rid)) return { _id: p._id, duplicate: true };
      const patch = skus ? { ...data, skus: mergeSkus(old.skus, skus) } : { ...data };
      if (rid) patch.editRequestIds = seen.concat(rid).slice(-EDIT_REQUEST_KEEP);
      await tx.collection('products').doc(p._id).update({ data: patch });
      return { _id: p._id };
    });
  }
  if (!data.name || !skus) bad('请填写商品名称和价格');
  const doc = { subtitle: '', description: '', images: [], categoryId: '', dinein: true, mail: false, onSale: true, sort: 0, ...data,
    skus: skus.map(({ hasBase, stockBase, ...s }) => s), createdAt: now() };
  if (!str(requestId, 100)) { const r = await C('products').add({ data: doc }); return { _id: r._id }; }
  // 新建带请求号：网络超时后重试返回同一个商品，不重复上架。
  const id = requestDocId('P', requestId);
  return txn(async (tx) => {
    if (await txGet(tx, 'products', id)) return { _id: id, duplicate: true };
    await tx.collection('products').doc(id).set({ data: { ...doc, requestId: str(requestId, 100) } });
    return { _id: id };
  });
}

/**
 * 单独调整库存（不改商品资料）：delta 为增减量；或 stock + expectedStock 设定绝对值，
 * 当前库存与 expectedStock 不一致时返回 STOCK_CHANGED，由店员刷新后再改。stock 为 '' / null 表示不限量。
 */
async function adjustProductStock({ id, skuId, delta, stock, expectedStock }) {
  const sid = str(skuId, 32); if (!id || !sid) bad('请选择要改库存的规格');
  const useDelta = delta !== undefined && delta !== null && delta !== '';
  if (useDelta && !Number.isInteger(Number(delta))) bad('库存增减量必须是整数');
  if (!useDelta && expectedStock === undefined) bad('请刷新后再改库存');
  return txn(async (tx) => {
    const p = await txGet(tx, 'products', id);
    if (!p || p.archived) bad('商品不存在');
    const skus = (p.skus || []).map((s) => ({ ...s }));
    const s = skus.find((x) => x.id === sid && !x.archived); if (!s) bad('规格不存在');
    const was = stockOf(s);
    if (useDelta) {
      if (was === null) bad('不限量规格请先设定库存数量');
      s.stock = Math.max(0, was + Number(delta));
    } else {
      const expected = expectedStock === '' || expectedStock == null ? null : int(expectedStock);
      if (expected !== was) bad('库存已经变化（现在是' + (was === null ? '不限量' : was) + '），请刷新后再改', 'STOCK_CHANGED');
      s.stock = stock === '' || stock == null ? null : Math.max(0, int(stock));
    }
    await tx.collection('products').doc(p._id).update({ data: { skus, updatedAt: now() } });
    return { _id: p._id, skuId: sid, stock: s.stock };
  });
}

async function deleteProduct({ id }) {
  if (!await getDoc('products', id)) bad('商品不存在');
  await C('products').doc(id).update({ data: { archived: true, onSale: false, archivedAt: now() } });
  return { ok: true };
}

async function saveCategory({ category }) {
  const c = category || {};
  const name = str(c.name, 12);
  if (!name) bad('分类名不能为空');
  const data = { name, sort: int(c.sort) };
  if (c._id) { await C('categories').doc(c._id).update({ data }); return { _id: c._id }; }
  const r = await C('categories').add({ data: { ...data, createdAt: now() } });
  return { _id: r._id };
}
async function deleteCategory({ id }) {
  await C('categories').doc(id).remove();
  await C('products').where({ categoryId: id }).update({ data: { categoryId: '' } });
  return { ok: true };
}

// ---------- 桌台 ----------
async function tables() {
  const list = await getAll(C('tables').where({ deleted: _.neq(true) }).orderBy('_id', 'asc'));
  return list.sort((a, b) => (a.sort || 0) - (b.sort || 0) || a.createdAt - b.createdAt);
}
async function saveTable({ table }) {
  const name = str(table && table.name, 12);
  if (!name) bad('请填写桌号');
  if (table._id) { await C('tables').doc(table._id).update({ data: { name, sort: int(table.sort) } }); return { _id: table._id }; }
  // 桌码 scene 最长 32 字符，所以桌台用自己生成的短 ID；桌码即堂食凭证，用密码学随机数避免被猜到
  const abc = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
  const id = 'T' + Array.from(crypto.randomBytes(10), (b) => abc[b % abc.length]).join('');
  await C('tables').doc(id).set({ data: { name, sort: int(table.sort), deleted: false, createdAt: now() } });
  return { _id: id };
}
async function deleteTable({ id }) {
  await C('tables').doc(id).update({ data: { deleted: true } });
  return { ok: true };
}

// ---------- 开团（管理） ----------
async function adminGroups({ page = 0 } = {}) {
  const r = await C('groups').orderBy('createdAt', 'desc').orderBy('_id', 'desc').skip(Math.max(0, int(page)) * 50).limit(50).get();
  return r.data.map((g) => ({ ...publicGroup(g), closed: !!g.closed }));
}

async function saveGroup({ group, requestId }) {
  const g = group || {};
  const title = str(g.title, 40);
  if (!title) bad('请填写团名');
  const startAt = int(g.startAt), endAt = int(g.endAt);
  if (!startAt || !endAt || endAt <= startAt) bad('截团时间要晚于开团时间');
  if (!Array.isArray(g.items) || !g.items.length) bad('请至少选一个商品');

  const old = g._id ? await getDoc('groups', g._id) : null;
  if (g._id && !old) bad('团不存在');
  const oldItems = new Map(((old && old.items) || []).map((i) => [i.productId + '|' + i.skuId, i]));
  const chosenKeys = new Set(g.items.map((i) => i.productId + '|' + i.skuId));
  if (chosenKeys.size !== g.items.length) bad('同一商品规格不能重复加入团购');
  if (((old && old.items) || []).some((i) => i.sold > 0 && !chosenKeys.has(i.productId + '|' + i.skuId))) bad('已有订单的团购商品不能移除');

  const productIds = [...new Set(g.items.map((i) => str(i.productId, 64)))];
  const products = new Map();
  for (const id of productIds) {
    const p = await getDoc('products', id);
    if (!p || p.archived) bad('有商品已被归档，请重新选择');
    products.set(id, p);
  }
  // 品类快照：截团后按品类汇总要用
  const cats = new Map((await getAll(C('categories').orderBy('_id', 'asc'))).map((c) => [c._id, c.name]));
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
      productId: p._id, skuId: sku.id, name: p.name, skuName: sku.name, image: (p.images || [])[0] || '',
      categoryId: p.categoryId || '', categoryName: cats.get(p.categoryId) || '',
      price, originPrice: sku.price, stock, sold,
    };
  });
  const allowed = g.allowedFulfillments === undefined ? (old && old.allowedFulfillments || ['express'])
    : [...new Set(Array.isArray(g.allowedFulfillments) ? g.allowedFulfillments : [])];
  if (!allowed.length || allowed.some((f) => !['dinein', 'pickup', 'courier', 'express'].includes(f))) bad('请选择有效的团购交付方式');
  const pickupStartAt = int(g.pickupStartAt == null ? old && old.pickupStartAt : g.pickupStartAt);
  const pickupEndAt = int(g.pickupEndAt == null ? old && old.pickupEndAt : g.pickupEndAt);
  if (allowed.some((f) => f === 'dinein' || f === 'pickup') && (!pickupStartAt || pickupEndAt <= pickupStartAt)) bad('请填写有效的到店领取时间');
  const data = {
    title, description: str(g.description, 1000), cover: str(g.cover, 300),
    startAt, endAt, shipNote: str(g.shipNote, 60), freeShipping: !!g.freeShipping,
    descriptionBlocks: g.descriptionBlocks === undefined ? old && old.descriptionBlocks || [] : cleanContentBlocks(g.descriptionBlocks),
    allowedFulfillments: allowed, pickupStartAt, pickupEndAt,
    shipAt: int(g.shipAt == null ? old && old.shipAt : g.shipAt),
    defaultCarrier: str(g.defaultCarrier == null ? old && old.defaultCarrier : g.defaultCarrier, 40),
    items, closed: !!g.closed, updatedAt: now(), schemaVersion: 3,
  };
  if (old) {
    await txn(async (tx) => {
      const current = await txGet(tx, 'groups', g._id);
      if (!current) bad('团购不存在或已删除，请刷新');
      if ((current.items || []).some((i) => i.sold > 0 && !chosenKeys.has(i.productId + '|' + i.skuId))) bad('已有订单的团购商品不能移除');
      const currentItems = new Map((current.items || []).map((i) => [i.productId + '|' + i.skuId, i]));
      const next = data.items.map((i) => {
        const sold = (currentItems.get(i.productId + '|' + i.skuId) || {}).sold || 0;
        return { ...i, sold, stock: i.stock == null ? null : Math.max(i.stock, sold) };
      });
      await tx.collection('groups').doc(g._id).update({ data: { ...data, items: next } });
    });
    return { _id: g._id };
  }
  if (!str(requestId, 100)) { const r = await C('groups').add({ data: { ...data, joined: 0, createdAt: now() } }); return { _id: r._id }; }
  const id = requestDocId('G', requestId);
  return txn(async (tx) => {
    if (await txGet(tx, 'groups', id)) return { _id: id, duplicate: true };
    await tx.collection('groups').doc(id).set({ data: { ...data, joined: 0, createdAt: now(), requestId: str(requestId, 100) } });
    return { _id: id };
  });
}

async function closeGroup({ id, closed }) {
  await C('groups').doc(id).update({ data: { closed: closed !== false, updatedAt: now() } });
  return { ok: true };
}

module.exports = {
  menu, home, groupList, groupDetail, tableInfo, groupState, canPickup, canDeliver,
  adminProducts, saveProduct, adjustProductStock, deleteProduct, restock, autoRestock, saveCategory, deleteCategory,
  tables, saveTable, deleteTable, adminGroups, saveGroup, closeGroup,
};
