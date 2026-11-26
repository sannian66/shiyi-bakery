// 订单共享判断（RC4/RC5）：资金锁、来源/履约方式归一化、剩余商品、锁后补状态、库存占用时间、事务冲突重试。
// 只依赖 common（不依赖任何业务模块），orders / fulfillment / catalog / label-printing 都从这里取，避免循环 require 和多份实现不一致。
const { BizError } = require('./common');

const now = () => Date.now();
const PAID_STATES = ['paid', 'shipped', 'completed'];
const FULFILLMENTS = ['dinein', 'pickup', 'courier', 'express'];
const LABELS = { dinein: '堂食', pickup: '到店自取', courier: '跑腿配送', express: '快递邮寄' };

/**
 * 资金锁字段：前三个是现行写入字段（改单、退款、合并邮费退款）；后四个全仓库无写入，仅为兼容更早的历史数据而读取。
 * 任何入口判断“订单是否被资金流程锁住”都用 hasFinancialLock，不要再各写一份。
 */
const LOCK_FIELDS = ['financialLock', 'pendingChangeId', 'pendingRefundId'];
const LEGACY_LOCK_FIELDS = ['changeLock', 'refundLock', 'activeChangeId', 'activeRefundId'];
const hasFinancialLock = (o) => !!o && [...LOCK_FIELDS, ...LEGACY_LOCK_FIELDS].some((k) => !!o[k]);

// 旧 type / 别名 → 现行履约方式。
const LEGACY_FULFILLMENT = { delivery: 'courier', local: 'courier', mail: 'express', group: 'express' };
const normalizeFulfillment = (v) => LEGACY_FULFILLMENT[v] || v || '';
/** 来源：新单存 source；旧单 type=group 或带 groupId 的都是团购。 */
const sourceOf = (o) =>
  o.source === 'menu' || o.source === 'group' ? o.source : o.type === 'group' || o.groupId ? 'group' : 'menu';
/** 履约方式：新单存 fulfillment；旧单按 type 换算（delivery→courier，mail/group→express）。 */
function fulfillmentOf(o) {
  const f = normalizeFulfillment(o.fulfillment || o.type);
  if (FULFILLMENTS.includes(f)) return f;
  return o.mode === 'takeout' ? 'pickup' : f || 'dinein';
}
const modeOf = (o) =>
  o.mode === 'dinein' || o.mode === 'takeout' ? o.mode : fulfillmentOf(o) === 'dinein' ? 'dinein' : 'takeout';
/** 统一读出 source/mode/fulfillment，保留其余字段。 */
const orderShape = (o) => ({ ...o, source: sourceOf(o), mode: modeOf(o), fulfillment: fulfillmentOf(o) });
const isInStore = (o) => ['dinein', 'pickup'].includes(fulfillmentOf(o));
const isDelivery = (o) => ['courier', 'express'].includes(fulfillmentOf(o));
const isMockOrder = (o) => !!o && !!(o.mock || o.transactionId === 'MOCK');
/** 未退款的剩余商品行。 */
const whole = (v) => Math.round(Number(v) || 0);
const remaining = (o) =>
  (o.items || [])
    .map((i) => ({ ...i, qty: Math.max(0, whole(i.qty) - whole(i.refundedQty)) }))
    .filter((i) => i.qty > 0);

/**
 * O13：资金锁期间运单交寄或签收，履约只写 shippedAt/logisticsStatus，不改订单状态。
 * 解锁的同一事务里调用：按解锁后的订单补齐 shipped/completed。仍有其他锁、已退款/取消/完成的单不动。
 */
function statusAfterUnlock(o, data = {}) {
  const next = { ...o, ...data };
  if (next.status !== 'paid' || hasFinancialLock(next) || !next.shippedAt) return {};
  if (next.logisticsStatus === 'completed') return { status: 'completed', finishedAt: next.finishedAt || now() };
  return { status: 'shipped' };
}

/**
 * RO7：这一行的数量是何时从商品库存占用的。
 * 新单每行写 reservedAt（=下单时间）；改单新增行在报价时写当时时间；补货顺延（catalog.restock）会改成补货时间。
 * 旧数据没有 reservedAt 时回退到订单 createdAt。
 */
function lineReservedAt(order, line) {
  if (line && line.reservedAt) return line.reservedAt;
  const same = (x) =>
    line.lineId ? x.lineId === line.lineId : x.productId === line.productId && x.skuId === line.skuId;
  const own = line ? ((order && order.items) || []).find(same) : null;
  return (own && own.reservedAt) || (order && order.createdAt) || 0;
}
/** 每日补货后返还：补货前占用的数量属于旧批次，不再加回今天。 */
const isOldBatch = (sku, reservedAt) =>
  sku.dailyStock != null && !!sku.restockedAt && !!reservedAt && reservedAt < sku.restockedAt;

/**
 * P2-2：一行里的数量可能分几次占用（下单时、改单加量时、补货顺延时）。行上 reservations=[{qty, at}] 按时间从早到晚，
 * 合计等于行数量（含已退部分）；退款和改单减量都按“先早后晚”消耗，所以已退的是最早的那几份。
 * 没有 reservations 的行视为整行一个批次，时间取 fallbackAt 或 lineReservedAt。
 */
function lineBatches(order, line, fallbackAt) {
  const list = Array.isArray(line.reservations)
    ? line.reservations.map((b) => ({ qty: whole(b && b.qty), at: (b && b.at) || 0 })).filter((b) => b.qty > 0)
    : [];
  if (list.length) return list;
  return [{ qty: whole(line.qty), at: fallbackAt || lineReservedAt(order, line) }];
}
/** 跳过前 offset 份后取 qty 份；批次记录不足时按最早的批次计（宁可少返今天的库存，也不多返）。 */
function takeBatches(batches, offset, qty) {
  const out = [];
  let skip = Math.max(0, whole(offset)),
    need = Math.max(0, whole(qty));
  for (const b of batches) {
    if (need <= 0) break;
    const used = Math.min(skip, b.qty);
    skip -= used;
    const n = Math.min(b.qty - used, need);
    if (n > 0) {
      out.push({ qty: n, at: b.at });
      need -= n;
    }
  }
  if (need > 0) out.push({ qty: need, at: (batches[0] || {}).at || 0 });
  return out;
}
/** 行上尚未退款的批次（已退的按先早后晚消耗）。 */
const liveBatches = (order, line) =>
  takeBatches(lineBatches(order, line), whole(line.refundedQty), whole(line.qty) - whole(line.refundedQty));

/**
 * RO6：云数据库事务写冲突。平台对热点文档（团、热门商品、取餐号计数）并发写时会抛冲突，SDK 自身重试耗尽后交给业务。
 * 这里识别后按同一参数重试（下单、核销等都按请求号/状态幂等），仍冲突返回 BUSY 业务错误与可重试提示，不再落到 500。
 */
const CONFLICT_CODES = [
  -502001,
  -501007,
  -502003,
  'DATABASE_TRANSACTION_CONFLICT',
  'TRANSACTION_CONFLICT',
  'DATABASE_TRANSACTION_FAIL',
];
function isTxConflict(e) {
  if (!e || e instanceof BizError) return false;
  if (CONFLICT_CODES.includes(e.errCode) || CONFLICT_CODES.includes(e.code)) return true;
  return /transaction.*(conflict|abort)|write ?conflict|conflict.*transaction|事务.*冲突|写冲突/i.test(
    String(e.errMsg || e.message || ''),
  );
}
const BUSY_MESSAGE = '现在下单的人有点多，请稍等一下再点一次（不会重复扣款或重复下单）';
// P2-5：开团瞬间几十人同时下单时，5 次重试、线性退避加随机抖动（错开同一时刻的重试），总等待约 1 秒内。
async function withTxRetry(run, { tries = 5, message = BUSY_MESSAGE, waitMs = 60 } = {}) {
  for (let i = 1; ; i++) {
    try {
      return await run();
    } catch (e) {
      if (!isTxConflict(e)) throw e;
      if (i >= tries) throw Object.assign(new BizError(message, 'BUSY'), { retryable: true, cause: e });
      await new Promise((r) => setTimeout(r, waitMs * i + Math.floor(Math.random() * waitMs)));
    }
  }
}

/** 订单行 ID：新订单有 lineId；旧订单没有时按 productId:skuId 兜底（评审4-code P3-2，统一这一处写法）。 */
const lineIdOf = (l) => l.lineId || l.productId + ':' + l.skuId;

module.exports = {
  lineIdOf,
  PAID_STATES,
  FULFILLMENTS,
  LABELS,
  LOCK_FIELDS,
  LEGACY_LOCK_FIELDS,
  hasFinancialLock,
  normalizeFulfillment,
  sourceOf,
  fulfillmentOf,
  modeOf,
  orderShape,
  isInStore,
  isDelivery,
  isMockOrder,
  remaining,
  statusAfterUnlock,
  lineReservedAt,
  isOldBatch,
  lineBatches,
  takeBatches,
  liveBatches,
  isTxConflict,
  withTxRetry,
  BUSY_MESSAGE,
};
