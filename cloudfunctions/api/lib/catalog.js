// 商品、分类、桌台、开团 —— 顾客侧只读 + 管理侧增删改
const crypto = require('crypto');
const {
  C,
  _,
  bad,
  now,
  txn,
  cnDate,
  cnHM,
  getDoc,
  txGet,
  getAll,
  getSettings,
  str,
  int,
  cleanContentBlocks,
  cleanImageUrl,
  storedImages,
  logError,
  logFail,
} = require('./common');
const { PAID_STATES, lineReservedAt, isOldBatch, lineBatches, takeBatches, liveBatches } = require('./order-model');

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
  const [cats, prods] = await Promise.all([
    getAll(C('categories').orderBy('_id', 'asc')),
    getAll(C('products').where({ onSale: true }).orderBy('_id', 'asc')),
  ]);
  // 评审5 P3-6：只认 CHANNEL 自己的键，toString / __proto__ 等原型链键一律按堂食
  const own = typeof mode === 'string' && Object.prototype.hasOwnProperty.call(CHANNEL, mode);
  const pick = mode === 'mail' ? CHANNEL.takeout : own ? CHANNEL[mode] : CHANNEL.dinein;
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
  const [prods, groups, settings] = await Promise.all([
    C('products')
      .where({ onSale: true, archived: _.neq(true) })
      .orderBy('sort', 'desc')
      .orderBy('_id', 'asc')
      .limit(6)
      .get(),
    C('groups')
      .where({ closed: false, endAt: _.gt(t) })
      .orderBy('endAt', 'asc')
      .limit(5)
      .get(),
    getSettings(),
  ]);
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
    // stockBase：编辑页打开时读到的库存。带了才把「输入值 - 打开时的值」作为增减量；没带就不改已有规格的库存
    const hasBase = s && Object.prototype.hasOwnProperty.call(s, 'stockBase');
    const stockBase = !hasBase || s.stockBase === '' || s.stockBase == null ? null : Math.max(0, int(s.stockBase));
    // P1-1：每单最多买几份（0 = 用 shop.config 的 MAX_QTY_PER_SKU）；没传就沿用原值
    const cap = s.maxPerOrder === undefined ? {} : { maxPerOrder: Math.max(0, int(s.maxPerOrder)) };
    return { id, name: str(s.name, 20) || '默认', price, stock, dailyStock, hasBase, stockBase, ...cap };
  });
}
const stockOf = (s) => (s && s.stock != null ? s.stock : null);
/** 资料与库存分开：已有规格的库存以数据库当前值为准，只叠加店员在编辑页的改动量。 */
function mergeSkus(currentSkus, cleaned) {
  const current = new Map((currentSkus || []).map((s) => [s.id, s]));
  const next = cleaned.map(({ hasBase, stockBase, ...sku }) => {
    const old = current.get(sku.id);
    if (!old) return sku;
    const { archived, ...kept } = old;
    const was = stockOf(old);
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
const requestDocId = (prefix, requestId) =>
  prefix +
  crypto
    .createHash('sha256')
    .update(prefix + ':' + str(requestId, 100))
    .digest('hex')
    .slice(0, 28);

async function adminProducts() {
  const [cats, prods] = await Promise.all([
    getAll(C('categories').orderBy('_id', 'asc')),
    getAll(C('products').orderBy('_id', 'asc')),
  ]);
  const [{ autoRestockTime }, restockState] = await Promise.all([getSettings(), getDoc('counters', 'auto-restock')]);
  const restockFailed =
    restockState && restockState.date === cnDate() && Array.isArray(restockState.failed)
      ? restockState.failed.length
      : 0;
  return {
    restockFailed,
    restockWarning: restockFailed ? `今天有${restockFailed}个商品自动补货未成功，请点「一键补货」` : '',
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

/**
 * 一键补货：把填了「每日数量」的规格，库存恢复成每日数量（每天出炉后点一下），并记下 restockedAt。
 * 补货前已付款的占用属于旧批次，之后退款时按 restockedAt 判断不再叠加到今天。
 * RO3：补货时仍未付款（或补货后才付款）的单、待补款改单的暂占，之后付款仍会从“今天这一炉”出货，
 * 所以补货后立刻把这些占用顺延到新批次：从今天库存扣除，并把行的占用批次改为补货时间（取消时照常返还）。
 * P2-1：restockedAt 在每个商品的补货事务内取：先于补货事务提交的订单一定早于它，会被顺延，不会被覆盖后又返还。
 * @param {string[]} [onlyIds] 只补这些商品（自动补货失败项重试用）
 */
async function restock(onlyIds, { deadline } = {}) {
  const ids = onlyIds || (await dailyProductIds());
  // O4-P2：手动补货也受时间预算约束（云函数 60 秒）；没补完的商品和没顺延完的占用记在 counters/manual-restock，由维护续跑。
  const end = deadline || now() + MANUAL_RESTOCK_BUDGET_MS;
  const plan = await claimManualRestock(ids);
  const r = await runManualRestock(plan, end);
  if (r.allFailed) throw r.firstError; // 全部失败（如数据库不可用）：整体报错，库存未改
  return r.result;
}
const MANUAL_RESTOCK_BUDGET_MS = 40e3;
const MANUAL_RESTOCK_DOC = 'manual-restock';
/** 开始一次手动补货：上一轮仍持有租约时拒绝；上一轮没顺延完的补货时间保留（同一商品以本轮为准），顺延游标从头开始（逐单幂等）。 */
function claimManualRestock(ids) {
  return txn(async (tx) => {
    const c = await txGet(tx, 'counters', MANUAL_RESTOCK_DOC);
    if (c && c.done === false && c.leaseUntil > now()) bad('上一次补货还在处理中，请稍后再点', 'RESTOCK_BUSY');
    const plan = {
      kind: 'manual-restock',
      runId: 'm' + now() + crypto.randomBytes(4).toString('hex'),
      pending: ids,
      failed: [],
      times: c && c.done === false ? c.times || {} : {},
      carryCursor: null,
      done: false,
      leaseUntil: now() + RESTOCK_LEASE_MS,
      startedAt: now(),
      at: now(),
    };
    await tx.collection('counters').doc(MANUAL_RESTOCK_DOC).set({ data: plan });
    return plan;
  });
}
/** 维护续跑没完成的手动补货（补货剩余商品→顺延剩余占用），由定时任务在自动补货之后调用。 */
async function continueManualRestock({ deadline } = {}) {
  if (deadline && now() >= deadline) return null;
  const plan = await txn(async (tx) => {
    const c = await txGet(tx, 'counters', MANUAL_RESTOCK_DOC);
    if (!c || c.done !== false || c.leaseUntil > now()) return null;
    const lease = { leaseUntil: now() + RESTOCK_LEASE_MS, at: now() };
    await tx.collection('counters').doc(MANUAL_RESTOCK_DOC).update({ data: lease });
    return { ...c, ...lease };
  });
  return plan ? (await runManualRestock(plan, deadline || now() + MANUAL_RESTOCK_BUDGET_MS)).result : null;
}
async function runManualRestock(plan, deadline) {
  const ref = C('counters').doc(MANUAL_RESTOCK_DOC);
  let pending = Array.isArray(plan.pending) ? plan.pending : [];
  const failed = Array.isArray(plan.failed) ? [...plan.failed] : [],
    times = { ...(plan.times || {}) };
  const r = await restockProducts(pending, {
    runId: plan.runId,
    deadline,
    onBatch: async (b) => {
      pending = pending.filter((id) => !b.processed.includes(id));
      failed.push(...b.failed);
      Object.assign(times, b.times);
      await ref.update({ data: { pending, failed, times, at: now() } }); // 每批记进度：被杀后续跑不会把已补过的商品再补一次
    },
  });
  const base = { products: r.products, skus: r.skus, ...(failed.length ? { failed } : {}) };
  const allFailed = !!(r.failed.length && !r.done.length && !r.rest.length && !Object.keys(plan.times || {}).length);
  if (r.rest.length) {
    await ref.update({ data: { leaseUntil: 0 } });
    return { result: { ...base, restockPending: r.rest.length, carryPending: true } };
  }
  const timeMap = new Map(Object.entries(times));
  const carry = timeMap.size
    ? await carryReservations(timeMap, { deadline, cursor: plan.carryCursor })
    : { moved: 0, failed: 0, done: true, cursor: null };
  const carried = carry.moved ? { carried: carry.moved } : {};
  if (!carry.done) {
    await ref.update({
      data: { carryCursor: carry.cursor, leaseUntil: 0, carriedSoFar: int(plan.carriedSoFar) + carry.moved },
    });
    return { result: { ...base, ...carried, carryPending: true } };
  }
  await ref.update({
    data: {
      done: true,
      pending: [],
      times: {},
      carryCursor: null,
      leaseUntil: 0,
      finishedAt: now(),
      carryFailed: carry.failed,
    },
  });
  return { allFailed, firstError: r.firstError, result: { ...base, ...carried } };
}
async function dailyProductIds() {
  const daily = (p) => !p.archived && (p.skus || []).some((s) => !s.archived && s.dailyStock != null);
  return (await getAll(C('products').orderBy('_id', 'asc'))).filter(daily).map((p) => p._id);
}
/** 补一个商品（事务内重读）。autoDate：自动补货当天已补过的商品不再重补（中断后续跑、并发轮次都不会把卖掉的加回去）。 */
function restockOne(id, autoDate, runId) {
  return txn(async (tx) => {
    const cur = await txGet(tx, 'products', id);
    if (!cur || cur.archived) return null;
    const daily = (s) => !s.archived && s.dailyStock != null;
    // O4-P2：同一轮手动补货续跑时，已补过的商品不再重置库存（否则补货后卖掉的又被加回去）。
    if ((autoDate && cur.autoRestockDate === autoDate) || (runId && cur.restockRunId === runId)) {
      const at = Math.max(0, ...(cur.skus || []).filter(daily).map((s) => s.restockedAt || 0));
      return at ? { skus: 0, at, skipped: true } : null;
    }
    const t = now();
    const next = (cur.skus || []).map((s) => (daily(s) ? { ...s, stock: s.dailyStock, restockedAt: t } : s));
    const count = next.filter(daily).length;
    if (!count) return null;
    await tx
      .collection('products')
      .doc(id)
      .update({
        data: {
          skus: next,
          updatedAt: t,
          ...(autoDate ? { autoRestockDate: autoDate } : {}),
          ...(runId ? { restockRunId: runId } : {}),
        },
      });
    return { skus: count, at: t };
  });
}
/** 每批 10 个同时补；单个商品失败不影响其他商品（RO16）。deadline 到了就停，剩下的原样返回 rest。 */
async function restockProducts(ids, { autoDate, runId, deadline, onBatch } = {}) {
  const out = { products: 0, skus: 0, failed: [], done: [], times: new Map(), rest: [], firstError: null };
  for (let i = 0; i < ids.length; i += 10) {
    if (deadline && now() >= deadline) {
      out.rest = ids.slice(i);
      break;
    }
    const batch = ids.slice(i, i + 10),
      results = await Promise.allSettled(batch.map((id) => restockOne(id, autoDate, runId)));
    const failed = [],
      times = {};
    results.forEach((r, k) => {
      if (r.status === 'rejected') {
        failed.push(batch[k]);
        out.firstError ||= r.reason;
      } else if (r.value) {
        if (!r.value.skipped) {
          out.products++;
          out.skus += r.value.skus;
        }
        out.done.push(batch[k]);
        out.times.set(batch[k], r.value.at);
        times[batch[k]] = r.value.at;
      }
    });
    out.failed.push(...failed);
    for (const id of failed) await logRestockFail('product', id, out.firstError);
    if (onBatch) await onBatch({ processed: batch, failed, times });
  }
  return out;
}

/** 该行要顺延到这一批的份数：商品库存、该规格按每日数量补过（restockedAt 与本次一致）、批次早于补货。 */
function carryLines(lines, order, product, restockedAt, isChange) {
  const out = [];
  for (const [i, l] of (lines || []).entries()) {
    if (l.productId !== product._id || l.inventorySource === 'group') continue;
    const sku = (product.skus || []).find((x) => x.id === l.skuId);
    if (!sku || sku.restockedAt !== restockedAt) continue;
    const live =
      isChange && Array.isArray(l.batches) && l.batches.length
        ? l.batches.map((b) => ({ qty: int(b.qty), at: b.at || 0 }))
        : isChange
          ? [{ qty: Math.max(0, int(l.qty)), at: lineReservedAt(order, l) }]
          : liveBatches(order, l);
    const old = live.filter((b) => isOldBatch(sku, b.at)),
      qty = old.reduce((n, b) => n + b.qty, 0);
    if (qty) out.push({ i, sku, qty, kept: live.filter((b) => !isOldBatch(sku, b.at)) });
  }
  return out;
}
/**
 * O4-P3：还没生效、仍暂占库存的改单状态（待补款、已补款待生效、无差价待生效、退差价处理中/已到账待生效）。
 * 原来只顺延 awaiting_payment/paid：退差价或无差价改单若在补货后才生效，暂占会按旧批次处理，今天的库存多算。
 */
const PENDING_CHANGE_STATES = ['awaiting_payment', 'paid', 'ready', 'refunding', 'refunded'];
/** 顺延一张订单（未付款或补货后才付款）或一笔待补款改单的暂占。每单一个事务，重读后判断，重复执行不重复扣。 */
async function carryOne(kind, id, times) {
  return txn(async (tx) => {
    const doc = await txGet(tx, kind === 'order' ? 'orders' : 'order_changes', id);
    if (!doc) return 0;
    if (kind === 'order' && !(doc.status === 'unpaid' || PAID_STATES.includes(doc.status))) return 0;
    if (kind === 'change' && !PENDING_CHANGE_STATES.includes(doc.status)) return 0;
    const order = kind === 'order' ? doc : { createdAt: doc.reservedAt || doc.createdAt, items: [] };
    const lines = (kind === 'order' ? doc.items : doc.reservedItems).map((l) => ({ ...l }));
    let moved = 0;
    const movedKeys = new Map();
    for (const [pid, restockedAt] of times) {
      // 已付款的单只在补货后才付款时顺延（补货前已付款的属于旧批次）。
      if (kind === 'order' && doc.status !== 'unpaid' && !(doc.paidAt > restockedAt)) continue;
      const product = await txGet(tx, 'products', pid);
      if (!product) continue;
      const hits = carryLines(lines, order, product, restockedAt, kind === 'change');
      if (!hits.length) continue;
      const skus = product.skus.map((x) => ({ ...x }));
      for (const h of hits) {
        skus.find((x) => x.id === h.sku.id).stock -= h.qty; // 可能为负：表示今天已承诺超过日产，后续下单会被拦住
        const l = lines[h.i],
          batches = [...h.kept, { qty: h.qty, at: restockedAt }];
        l.reservedAt = restockedAt;
        moved += h.qty;
        movedKeys.set(l.productId + '|' + l.skuId, restockedAt);
        if (kind === 'change') l.batches = batches;
        else
          l.reservations = [...takeBatches(lineBatches(order, l), 0, int(l.refundedQty)), ...batches].sort(
            (a, b) => a.at - b.at,
          );
      }
      await tx.collection('products').doc(pid).update({ data: { skus } });
    }
    if (!moved) return 0;
    if (kind === 'order')
      await tx
        .collection('orders')
        .doc(id)
        .update({ data: { items: lines } });
    else {
      // 改单生效后的行：最后一批就是这次改单新增的份数，跟着顺延。
      const items = (doc.nextBill.items || []).map((l) => {
        const at = movedKeys.get(l.productId + '|' + l.skuId);
        if (!at) return l;
        const list = Array.isArray(l.reservations) && l.reservations.length ? l.reservations : null;
        const reservations = list ? [...list.slice(0, -1), { ...list[list.length - 1], at }] : null;
        return { ...l, reservedAt: at, ...(reservations ? { reservations } : {}) };
      });
      const reservedAt = Math.max(...movedKeys.values());
      await tx
        .collection('order_changes')
        .doc(id)
        .update({ data: { reservedItems: lines, reservedAt, 'nextBill.items': items } });
    }
    return moved;
  });
}
/**
 * 顺延查询分页读全（P3-4：不再有 500/200 条的静默上限）；cursor 记在哪一类、读到哪一条，超时中断后下一轮从那里续。
 * 每单都在事务内重读判断，重复处理同一单不会重复扣。
 */
const CARRY_PAGE = 100;
const CARRY_STAGES = ['unpaid', 'paidLate', 'changes'];
function carryQuery(stage, minT, maxT, cursor) {
  const field = stage === 'paidLate' ? 'paidAt' : 'createdAt';
  const after =
    cursor && cursor.stage === stage
      ? [_.or([{ [field]: _.gt(cursor.at) }, { [field]: cursor.at, _id: _.gt(cursor.id) }])]
      : [];
  const base =
    stage === 'unpaid'
      ? { status: 'unpaid', createdAt: _.lt(maxT) }
      : stage === 'paidLate'
        ? { status: _.in(PAID_STATES), paidAt: _.gt(minT), createdAt: _.lt(maxT) }
        : { status: _.in(PENDING_CHANGE_STATES), createdAt: _.lt(maxT) };
  return C(stage === 'changes' ? 'order_changes' : 'orders')
    .where(after.length ? _.and([base, ...after]) : base)
    .orderBy(field, 'asc')
    .orderBy('_id', 'asc')
    .limit(CARRY_PAGE);
}
async function carryReservations(times, { deadline, cursor } = {}) {
  const values = [...times.values()];
  const minT = Math.min(...values),
    maxT = Math.max(...values);
  const productIds = new Set(times.keys());
  const touches = (lines) => (lines || []).some((l) => productIds.has(l.productId) && l.inventorySource !== 'group');
  let moved = 0,
    failed = 0,
    cur = cursor || null;
  for (let s = cur ? Math.max(0, CARRY_STAGES.indexOf(cur.stage)) : 0; s < CARRY_STAGES.length; s++) {
    const stage = CARRY_STAGES[s];
    for (;;) {
      if (deadline && now() >= deadline) return { moved, failed, done: false, cursor: cur };
      const page = (await carryQuery(stage, minT, maxT, cur).get()).data;
      for (const d of page) {
        // O4-P2：一页最多 100 单、每单一个事务，逐单检查预算；停下时游标指向最后处理完的一单，下一轮从它之后接着读。
        if (deadline && now() >= deadline) return { moved, failed, done: false, cursor: cur };
        if (touches(stage === 'changes' ? d.reservedItems : d.items)) {
          try {
            moved += await carryOne(stage === 'changes' ? 'change' : 'order', d._id, times);
          } catch (e) {
            failed++;
            await logRestockFail('carry', d._id, e);
          }
        }
        cur = { stage, at: stage === 'paidLate' ? d.paidAt : d.createdAt, id: d._id };
      }
      if (page.length < CARRY_PAGE) break;
    }
    cur = null;
  }
  return { moved, failed, done: true, cursor: null };
}
/** P3-3：补货/顺延失败写入 errors 集合（common.logError），店主能查到，不只打日志。 */
const logRestockFail = (scope, id, e) => logError('restock-' + scope, id, e);

/**
 * 每天自动补货（定时任务每 2 分钟来问一次）：店铺设置里填了时间、现在已经到点、今天还没补完，就接着补。
 * P2-3：counters/auto-restock 记 pending（还没补的商品）、times（已补商品的补货时间）、carryCursor（顺延读到哪）。
 * 每补完一批就写回进度；受定时预算 deadline 约束，到时停下由下一轮续补；最后才标记 done（已补完）。
 * 每个商品当天只自动补一次（商品上记 autoRestockDate），被杀后续跑或两轮重叠都不会把卖掉的库存又加回去。
 * RO16：失败的商品记 failed，当天补完后再重试这些商品，最多 3 次；店员在商品页能看到未补成功的数量。
 */
const RESTOCK_RETRIES = 3;
const RESTOCK_LEASE_MS = 70e3;
async function claimAutoRestock(today) {
  return txn(async (tx) => {
    const ref = tx.collection('counters').doc('auto-restock');
    const c = await txGet(tx, 'counters', 'auto-restock');
    const lease = { leaseUntil: now() + RESTOCK_LEASE_MS, at: now() };
    if (!c || c.date !== today) {
      const fresh = {
        date: today,
        failed: [],
        retries: 0,
        pending: null,
        times: {},
        carryCursor: null,
        done: false,
        ...lease,
      };
      await ref.set({ data: fresh });
      return fresh;
    }
    if (c.leaseUntil > now()) return null; // 上一轮还在补
    const failed = Array.isArray(c.failed) ? c.failed : [];
    if (c.done !== false) {
      if (!failed.length || int(c.retries) >= RESTOCK_RETRIES) return null;
      const retry = {
        ...c,
        pending: failed,
        failed: [],
        retries: int(c.retries) + 1,
        times: {},
        carryCursor: null,
        done: false,
        ...lease,
      };
      await ref.update({
        data: {
          pending: retry.pending,
          failed: [],
          retries: retry.retries,
          times: {},
          carryCursor: null,
          done: false,
          ...lease,
        },
      });
      return retry;
    }
    await ref.update({ data: lease });
    return { ...c, ...lease };
  });
}
async function autoRestock({ deadline } = {}) {
  const { autoRestockTime } = await getSettings();
  if (!autoRestockTime || cnHM() < autoRestockTime) return null;
  const today = cnDate();
  const plan = await claimAutoRestock(today);
  if (!plan) return null;
  const ref = C('counters').doc('auto-restock');
  let pending = Array.isArray(plan.pending) ? plan.pending : await dailyProductIds();
  const failed = Array.isArray(plan.failed) ? [...plan.failed] : [];
  const times = { ...(plan.times || {}) };
  if (!Array.isArray(plan.pending)) await ref.update({ data: { pending } });
  const r = await restockProducts(pending, {
    autoDate: today,
    deadline,
    onBatch: async (b) => {
      pending = pending.filter((id) => !b.processed.includes(id));
      failed.push(...b.failed);
      Object.assign(times, b.times);
      await ref.update({ data: { pending, failed, times, at: now() } }); // 补完一批就记进度，被杀后下一轮从剩下的接着补
    },
  });
  const result = { products: r.products, skus: r.skus, ...(failed.length ? { failed } : {}) };
  if (r.rest.length) {
    await ref.update({ data: { leaseUntil: 0 } });
    return { ...result, partial: true, pending: r.rest.length };
  }
  const timeMap = new Map(Object.entries(times));
  const carry = timeMap.size
    ? await carryReservations(timeMap, { deadline, cursor: plan.carryCursor })
    : { moved: 0, failed: 0, done: true };
  if (!carry.done) {
    await ref.update({ data: { carryCursor: carry.cursor, leaseUntil: 0 } });
    return { ...result, carried: carry.moved, partial: true };
  }
  // 补货与顺延都完成才标记“今天已补完”。
  await ref.update({
    data: {
      done: true,
      pending: [],
      carryCursor: null,
      failed,
      finishedAt: now(),
      leaseUntil: 0,
      carryFailed: carry.failed,
    },
  });
  return { ...result, ...(carry.moved ? { carried: carry.moved } : {}) };
}

// ---------- 商品操作留痕（评审3 P2-3） ----------
// 改价、改库存、下架归档写 product_logs：谁（operator）、什么时候（at）、哪个规格、改前改后。
// 事务内只用 doc 接口：用随机 id set，不用 add / where。
const productLogId = () => 'PL' + now().toString(36) + crypto.randomBytes(5).toString('hex');
async function productLog(tx, row) {
  await tx
    .collection('product_logs')
    .doc(productLogId())
    .set({ data: { ...row, operator: String(row.operator || ''), at: now() } });
}
/** 编辑保存前后逐个规格比对：价格变了记 price，库存变了记 stock（含被顾客同时买走后合并的结果）。 */
async function logSkuChanges(tx, productId, oldSkus, nextSkus, operator, requestId) {
  const before = new Map((oldSkus || []).map((x) => [x.id, x]));
  for (const sku of nextSkus || []) {
    const old = before.get(sku.id);
    if (!old) {
      await productLog(tx, {
        kind: 'sku-add',
        productId,
        skuId: sku.id,
        after: { price: sku.price, stock: stockOf(sku) },
        operator,
        requestId,
      });
      continue;
    }
    if (old.price !== sku.price)
      await productLog(tx, {
        kind: 'price',
        productId,
        skuId: sku.id,
        before: old.price,
        after: sku.price,
        operator,
        requestId,
      });
    if (stockOf(old) !== stockOf(sku))
      await productLog(tx, {
        kind: 'stock',
        productId,
        skuId: sku.id,
        before: stockOf(old),
        after: stockOf(sku),
        via: 'saveProduct',
        operator,
        requestId,
      });
  }
}

/** 评审3 P3-6：商品图只认当前环境 cloud:// 与包内图；编辑时这件商品原来已存的图原样提交不拦。 */
async function cleanProductImages(id, images) {
  const list = (Array.isArray(images) ? images : []).slice(0, 9);
  const keep =
    id && list.some((x) => typeof x === 'string' && /^https?:|^cloud:/.test(x))
      ? storedImages(((await getDoc('products', String(id))) || {}).images)
      : [];
  return list.map((x) => cleanImageUrl(x, 300, keep)).filter(Boolean);
}
async function saveProduct({ product, requestId }, operator = '') {
  const p = product || {};
  const data = {};
  for (const k of PRODUCT_FIELDS) if (k in p) data[k] = p[k];
  if ('name' in data) {
    data.name = str(data.name, 40);
    if (!data.name) bad('请填写商品名称');
  }
  if ('subtitle' in data) data.subtitle = str(data.subtitle, 60);
  if ('description' in data) data.description = str(data.description, 1000);
  if ('images' in data) data.images = await cleanProductImages(p._id, data.images);
  if ('categoryId' in data) data.categoryId = str(data.categoryId, 64);
  for (const k of ['dinein', 'pickup', 'delivery', 'mail', 'onSale']) if (k in data) data[k] = !!data[k];
  if ('sort' in data) data.sort = int(data.sort);
  const skus = 'skus' in data ? cleanSkus(data.skus) : null;
  delete data.skus;
  data.updatedAt = now();
  data.updatedBy = String(operator || '');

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
      if (patch.skus) await logSkuChanges(tx, p._id, old.skus, patch.skus, operator, rid);
      return { _id: p._id };
    });
  }
  if (!data.name || !skus) bad('请填写商品名称和价格');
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
    skus: skus.map(({ hasBase, stockBase, ...s }) => s),
    createdAt: now(),
    createdBy: String(operator || ''),
  };
  if (!str(requestId, 100)) {
    const r = await C('products').add({ data: doc });
    return { _id: r._id };
  }
  // 新建带请求号：网络超时后重试返回同一个商品，不重复上架。
  const id = requestDocId('P', requestId);
  return txn(async (tx) => {
    if (await txGet(tx, 'products', id)) return { _id: id, duplicate: true };
    await tx
      .collection('products')
      .doc(id)
      .set({ data: { ...doc, requestId: str(requestId, 100) } });
    return { _id: id };
  });
}

/**
 * 单独调整库存（不改商品资料）：delta 为增减量；或 stock + expectedStock 设定绝对值，
 * 当前库存与 expectedStock 不一致时返回 STOCK_CHANGED，由店员刷新后再改。stock 为 '' / null 表示不限量。
 */
async function adjustProductStock({ id, skuId, delta, stock, expectedStock }, operator = '') {
  const sid = str(skuId, 32);
  if (!id || !sid) bad('请选择要改库存的规格');
  const useDelta = delta !== undefined && delta !== null && delta !== '';
  if (useDelta && !Number.isInteger(Number(delta))) bad('库存增减量必须是整数');
  if (!useDelta && expectedStock === undefined) bad('请刷新后再改库存');
  return txn(async (tx) => {
    const p = await txGet(tx, 'products', id);
    if (!p || p.archived) bad('商品不存在');
    const skus = (p.skus || []).map((s) => ({ ...s }));
    const s = skus.find((x) => x.id === sid && !x.archived);
    if (!s) bad('规格不存在');
    const was = stockOf(s);
    if (useDelta) {
      if (was === null) bad('不限量规格请先设定库存数量');
      s.stock = Math.max(0, was + Number(delta));
    } else {
      const expected = expectedStock === '' || expectedStock == null ? null : int(expectedStock);
      if (expected !== was)
        bad('库存已经变化（现在是' + (was === null ? '不限量' : was) + '），请刷新后再改', 'STOCK_CHANGED');
      s.stock = stock === '' || stock == null ? null : Math.max(0, int(stock));
    }
    await tx
      .collection('products')
      .doc(p._id)
      .update({ data: { skus, updatedAt: now(), updatedBy: String(operator || '') } });
    await productLog(tx, {
      kind: 'stock',
      productId: p._id,
      skuId: sid,
      before: was,
      after: s.stock,
      ...(useDelta ? { delta: Number(delta) } : {}),
      via: 'adjustProductStock',
      operator,
    });
    return { _id: p._id, skuId: sid, stock: s.stock };
  });
}

async function deleteProduct({ id }, operator = '') {
  const pid = str(id, 64);
  if (!pid) bad('商品不存在');
  await txn(async (tx) => {
    const p = await txGet(tx, 'products', pid);
    if (!p) bad('商品不存在');
    await tx
      .collection('products')
      .doc(pid)
      .update({ data: { archived: true, onSale: false, archivedAt: now(), archivedBy: String(operator || '') } });
    await productLog(tx, { kind: 'archive', productId: pid, operator });
  });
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
  // 没有 id 时 where({ categoryId: undefined }) 可能匹配全部商品：先校验（P2-7 权限矩阵逐条调用时发现）
  id = str(id, 64);
  if (!id || !(await getDoc('categories', id))) bad('分类不存在');
  await C('categories').doc(id).remove();
  await C('products')
    .where({ categoryId: id })
    .update({ data: { categoryId: '' } });
  return { ok: true };
}

// ---------- 桌台 ----------
async function tables() {
  const list = await getAll(
    C('tables')
      .where({ deleted: _.neq(true) })
      .orderBy('_id', 'asc'),
  );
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
  // 桌码 scene 最长 32 字符，所以桌台用自己生成的短 ID；桌码即堂食凭证，用密码学随机数避免被猜到
  const abc = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
  // crypto.randomInt 均匀取字符，没有 byte % 31 的取模偏差；与邀请码同一写法（评审2 P3-8）
  const id = 'T' + Array.from({ length: 10 }, () => abc[crypto.randomInt(abc.length)]).join('');
  await C('tables')
    .doc(id)
    .set({ data: { name, sort: int(table.sort), deleted: false, createdAt: now() } });
  return { _id: id };
}
async function deleteTable({ id }) {
  id = str(id, 64);
  if (!id || !(await getDoc('tables', id))) bad('桌台不存在');
  await C('tables')
    .doc(id)
    .update({ data: { deleted: true } });
  return { ok: true };
}

// ---------- 开团（管理） ----------
async function adminGroups({ page = 0 } = {}) {
  const r = await C('groups')
    .orderBy('createdAt', 'desc')
    .orderBy('_id', 'desc')
    .skip(Math.max(0, int(page)) * 50)
    .limit(50)
    .get();
  return r.data.map((g) => ({ ...publicGroup(g), closed: !!g.closed }));
}

const groupImages = (old) => (old ? storedImages(old.cover, old.descriptionBlocks) : []);
const groupKey = (i) => i.productId + '|' + i.skuId;
/** 读团里涉及的商品；团里原有的条目即使商品后来被归档也照常保留，只拦新加入的归档品（O19）。 */
async function groupProducts(g, oldItems) {
  const productIds = [...new Set(g.items.map((i) => str(i.productId, 64)))];
  const products = new Map();
  const kept = (i) => oldItems.has(str(i.productId, 64) + '|' + i.skuId);
  for (const id of productIds) {
    const p = await getDoc('products', id);
    if ((!p || p.archived) && !g.items.every((i) => str(i.productId, 64) !== id || kept(i)))
      bad('有商品已被归档，请重新选择');
    products.set(id, p && !p.archived ? p : null);
  }
  return products;
}
/** 一条团购商品的快照（纯函数）：已归档的原条目沿用团内快照（名称、图片、品类、原价），只允许改团购价、限量和单笔上限。 */
function groupItemOf(i, { oldItems, products, cats }) {
  const prev = oldItems.get(str(i.productId, 64) + '|' + i.skuId);
  const live = products.get(str(i.productId, 64));
  const liveSku = live && (live.skus || []).find((s) => s.id === i.skuId && !s.archived);
  if (!liveSku && !prev) bad(live ? `「${live.name}」的规格已变动，请重新选择` : '有商品已被归档，请重新选择');
  const p = liveSku
    ? live
    : { _id: prev.productId, name: prev.name, images: prev.image ? [prev.image] : [], categoryId: prev.categoryId };
  const sku = liveSku || { id: prev.skuId, name: prev.skuName, price: prev.originPrice };
  const price = int(i.price, -1);
  if (price < 1) bad(`「${p.name}」团购价要大于 0`);
  const sold = prev ? prev.sold || 0 : 0;
  const stock = i.stock === '' || i.stock == null ? null : Math.max(sold, int(i.stock));
  return {
    productId: p._id,
    skuId: sku.id,
    name: p.name,
    skuName: sku.name,
    image: (p.images || [])[0] || '',
    categoryId: p.categoryId || '',
    categoryName: cats.get(p.categoryId) || (prev && prev.categoryName) || '',
    price,
    originPrice: sku.price,
    stock,
    sold,
    maxPerOrder: i.maxPerOrder === undefined ? (prev && prev.maxPerOrder) || 0 : Math.max(0, int(i.maxPerOrder)),
  };
}
/** 交付方式与到店领取时间（纯函数）：没传沿用原值，堂食/自取必须有有效的领取时间。 */
function groupFulfillmentOf(g, old) {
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
  return { allowedFulfillments: allowed, pickupStartAt, pickupEndAt };
}
/** 团文档要写入的字段（纯函数，P3-7：没传的沿用原值）。 */
function groupDataOf(g, old, base) {
  const fulfillment = groupFulfillmentOf(g, old); // 先校验交付方式与领取时间（与拆分前的报错先后一致）
  const oldImages = groupImages(old); // 评审3 P3-6：已存图片原样提交不拦
  return {
    title: base.title,
    description: str(g.description, 1000),
    cover: cleanImageUrl(g.cover, 300, oldImages),
    startAt: base.startAt,
    endAt: base.endAt,
    shipNote: str(g.shipNote, 60),
    freeShipping: !!g.freeShipping,
    descriptionBlocks:
      g.descriptionBlocks === undefined
        ? (old && old.descriptionBlocks) || []
        : cleanContentBlocks(g.descriptionBlocks, oldImages),
    ...fulfillment,
    shipAt: int(g.shipAt == null ? old && old.shipAt : g.shipAt),
    defaultCarrier: str(g.defaultCarrier == null ? old && old.defaultCarrier : g.defaultCarrier, 40),
    items: base.items,
    closed: g.closed === undefined ? !!(old && old.closed) : !!g.closed,
    updatedAt: now(),
    schemaVersion: 3,
  };
}
/** 改已有的团：事务内按当前已售重算库存下限、保留并发的截团开关，时间变了记“待同步”（P2-3）。 */
async function updateGroupIn(tx, g, data, chosenKeys) {
  const current = await txGet(tx, 'groups', g._id);
  if (!current) bad('团购不存在或已删除，请刷新');
  if ((current.items || []).some((i) => i.sold > 0 && !chosenKeys.has(groupKey(i)))) bad('已有订单的团购商品不能移除');
  const currentItems = new Map((current.items || []).map((i) => [groupKey(i), i]));
  const next = data.items.map((i) => {
    const sold = (currentItems.get(groupKey(i)) || {}).sold || 0;
    return { ...i, sold, stock: i.stock == null ? null : Math.max(i.stock, sold) };
  });
  // 截团开关没传时以事务内的当前值为准（与列表上的截团/开团操作并发时不回滚对方）。
  const closed = g.closed === undefined ? !!current.closed : data.closed;
  // P2-3：时间变了在同一事务里记“待同步”（与上次没同步完的字段合并），同步成功后才清；失败由再次保存或定时维护补做。
  const changed = GROUP_TIME_FIELDS.filter((k) => int(current[k]) !== int(data[k]));
  const pending = current.timesSyncPendingAt > 0 ? current.timesSyncFields || [] : [];
  const fields = GROUP_TIME_FIELDS.filter((k) => changed.includes(k) || pending.includes(k));
  const mark = changed.length
    ? { timesSyncPendingAt: now(), timesSyncFields: fields, timesSyncToken: syncToken() }
    : {};
  await tx
    .collection('groups')
    .doc(g._id)
    .update({ data: { ...data, closed, items: next, ...mark } });
}
async function saveGroup({ group, requestId }) {
  const g = group || {};
  const title = str(g.title, 40);
  if (!title) bad('请填写团名');
  const startAt = int(g.startAt),
    endAt = int(g.endAt);
  if (!startAt || !endAt || endAt <= startAt) bad('截团时间要晚于开团时间');
  if (!Array.isArray(g.items) || !g.items.length) bad('请至少选一个商品');

  const old = g._id ? await getDoc('groups', g._id) : null;
  if (g._id && !old) bad('团不存在');
  const oldItems = new Map(((old && old.items) || []).map((i) => [groupKey(i), i]));
  const chosenKeys = new Set(g.items.map(groupKey));
  if (chosenKeys.size !== g.items.length) bad('同一商品规格不能重复加入团购');
  if (((old && old.items) || []).some((i) => i.sold > 0 && !chosenKeys.has(groupKey(i))))
    bad('已有订单的团购商品不能移除');

  const products = await groupProducts(g, oldItems);
  // 品类快照：截团后按品类汇总要用
  const cats = new Map((await getAll(C('categories').orderBy('_id', 'asc'))).map((c) => [c._id, c.name]));
  const items = g.items.map((i) => groupItemOf(i, { oldItems, products, cats }));
  const data = groupDataOf(g, old, { title, startAt, endAt, items });
  if (old) {
    await txn((tx) => updateGroupIn(tx, g, data, chosenKeys));
    return { _id: g._id, ...(await syncGroupOrderTimes(g._id)) };
  }
  if (!str(requestId, 100)) {
    const r = await C('groups').add({ data: { ...data, joined: 0, createdAt: now() } });
    return { _id: r._id };
  }
  const id = requestDocId('G', requestId);
  return txn(async (tx) => {
    if (await txGet(tx, 'groups', id)) return { _id: id, duplicate: true };
    await tx
      .collection('groups')
      .doc(id)
      .set({ data: { ...data, joined: 0, createdAt: now(), requestId: str(requestId, 100) } });
    return { _id: id };
  });
}

/**
 * O4-P2：改团时领取时间或发货时间变了，把新时间同步到该团未付款/已付款未完成的订单（订单下单时存的是快照），
 * 并记 groupTimesChangedAt 供顾客订单页提示；店员单独延长过的领取截止（pickupExtendedUntil）不受影响，
 * 有效截止取两者较晚者。订阅消息需要单独模板与顾客授权，这里不发，由前端提示店员通知顾客。
 */
const GROUP_TIME_FIELDS = ['pickupStartAt', 'pickupEndAt', 'shipAt'];
const syncToken = () => now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
/**
 * P2-3：按团上的“待同步”标记把团的当前时间写到订单（批量更新本身幂等，可重复执行）。
 * 成功后在事务内只清掉同一个 token 的标记：同步期间又有新的修改（新 token）时保留，交给下一次。
 * 失败不抛给店员（团已保存），记 errors 与失败次数，返回 syncPending 让前端提示稍后自动补做。
 */
async function syncGroupOrderTimes(groupId) {
  const g = await getDoc('groups', groupId);
  const fields =
    g && g.timesSyncPendingAt > 0 ? GROUP_TIME_FIELDS.filter((k) => (g.timesSyncFields || []).includes(k)) : [];
  if (!fields.length) return { timesChanged: [], syncedOrders: 0 };
  const patch = { groupTimesChangedAt: g.timesSyncPendingAt, groupTimesChanged: fields };
  for (const k of fields) patch[k] = int(g[k]);
  let r;
  try {
    r = await C('orders')
      .where({ groupId, status: _.in(['unpaid', 'paid']) })
      .update({ data: patch });
  } catch (e) {
    await logError('group-times', groupId, e);
    await C('groups')
      .doc(groupId)
      .update({ data: { timesSyncFails: int(g.timesSyncFails) + 1, timesSyncError: str(e && e.message, 200) } })
      .catch(logFail('group-times-mark', groupId));
    return { timesChanged: fields, syncedOrders: 0, syncPending: true };
  }
  await txn(async (tx) => {
    const cur = await txGet(tx, 'groups', groupId);
    if (cur && cur.timesSyncToken === g.timesSyncToken)
      await tx
        .collection('groups')
        .doc(groupId)
        .update({ data: { timesSyncPendingAt: 0, timesSyncFields: [], timesSyncFails: 0, timesSyncError: '' } });
  });
  return { timesChanged: fields, syncedOrders: int(r && r.stats && r.stats.updated) };
}
/** 定时维护：补做改团后没同步完的订单时间（每轮最多 20 个团，受预算限制）。没有待同步时返回 null。 */
async function syncPendingGroupTimes({ deadline } = {}) {
  const list = await C('groups')
    .where({ timesSyncPendingAt: _.gt(0) })
    .orderBy('timesSyncPendingAt', 'asc')
    .limit(20)
    .get();
  if (!list.data.length) return null;
  let groups = 0,
    orders = 0,
    failed = 0;
  for (const g of list.data) {
    if (deadline && deadline - now() < 3e3) break;
    const r = await syncGroupOrderTimes(g._id);
    if (r.syncPending) failed++;
    else {
      groups++;
      orders += r.syncedOrders;
    }
  }
  return { groups, orders, failed };
}

async function closeGroup({ id, closed }) {
  id = str(id, 64);
  if (!id || !(await getDoc('groups', id))) bad('团不存在');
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
  canPickup,
  canDeliver,
  adminProducts,
  saveProduct,
  adjustProductStock,
  deleteProduct,
  restock,
  autoRestock,
  continueManualRestock,
  saveCategory,
  deleteCategory,
  tables,
  saveTable,
  deleteTable,
  adminGroups,
  saveGroup,
  closeGroup,
  syncPendingGroupTimes,
};
