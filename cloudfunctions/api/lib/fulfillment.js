const crypto = require('crypto');
const { cloud, C, _, bad, txn, now, getDoc, txGet, str, int, logError, logFail } = require('./common');
const notify = require('./notify');
const kuaidi = require('./integrations/kuaidi100');
const dada = require('./integrations/dada');
const http = require('./integrations/http');
const shop = require('../shop.config');
const {
  fulfillmentOf,
  sourceOf,
  remaining,
  hasFinancialLock,
  isMockOrder,
  isInStore,
  isDelivery,
  withTxRetry,
} = require('./order-model');

const clone = (x) => JSON.parse(JSON.stringify(x));
const hash = (x) => crypto.createHash('sha256').update(String(x)).digest('hex');
const idOf = (prefix, value) => prefix + hash(value).slice(0, 28);
const text = (x) => str(x, 500).normalize('NFKC').replace(/\s+/g, '');
// 来源/履约方式、剩余行、资金锁、模拟单判断统一在 order-model（RC5）；此前这里的资金锁少了两个兼容字段。
// 运单租约须长于单个运单最坏耗时（快递100取号＋打印＋订阅三次请求）；worker 单轮在 60 秒云函数时限内留余量。
const WORST_SHIPMENT_MS = 3 * http.TIMEOUT_MS + 6000;
const LEASE_MS = 60000;
const WORKER_BUDGET_MS = 45000;
const COURIER_POLL_MS = 2 * 60e3,
  COURIER_POLL_MAX_MS = 30 * 60e3;
const DADA_RETURNING = 9,
  RETURNING_POLL_MS = 10 * 60e3; // 达达返回中：退避加大继续轮询
const DADA_NOT_FOUND_MS = 10 * 60e3;
const CALLBACK_QUERY_GAP_MS = 30e3;
const WORK_STATES = ['queued', 'processing', 'reconcile', 'waybill_created'];
const STATUS_TEXT = {
  queued: '待处理',
  processing: '处理中',
  reconcile: '待查单',
  waybill_created: '已取号',
  printing: '正在打印',
  print_failed: '打印失败',
  awaiting_pickup: '待揽收',
  courier_waiting: '等待骑手',
  in_transit: '配送中',
  completed: '已完成',
  cancelled: '已取消',
  exception: '异常',
  failed: '失败',
  cancellation_check: '取消待确认',
  returned: '已退回（运单作废）',
};

// 店员/店主判断统一在 lib/auth.js（评审2 P2-8）。
const { requireAdmin, requireOwner, isAdmin } = require('./auth');
// 事务内读文档统一走 common.txGet：只有「不存在」当 null，网络等异常让事务失败（C12）。
const txDoc = txGet;
function assertPaid(o) {
  if (!o || !['paid', 'shipped'].includes(o.status) || !remaining(o).length) bad('订单未付款、已结束或商品已全部退款');
  if (isMockOrder(o) && !require('./pay').isMock()) bad('模拟付款订单不能用于正式制作、核销或配送');
  if (hasFinancialLock(o)) bad('订单正在改单或退款，请处理完成后再履约');
}
function assertDeliveryPayment(o, config, kind) {
  // 快递100面单没有本项目可用的沙箱；模拟付款只能进入达达明确的测试商户环境。
  if (isMockOrder(o) && (kind === 'express' || config.environment !== 'sandbox' || !require('./pay').isMock()))
    bad('模拟付款订单不能创建正式运单；请使用真实付款订单或跑腿测试环境');
}
function mockDeliveryInfo(kind, config) {
  const allowed = kind === 'courier' && config.environment === 'sandbox' && require('./pay').isMock();
  return {
    mockOrderReady: allowed,
    mockReason: allowed
      ? '当前为跑腿测试商户环境，模拟订单可用于接口测试'
      : kind === 'express'
        ? '快递100会创建正式运单，模拟付款订单不能取号或打印'
        : '正式跑腿商户不能派送模拟付款订单',
  };
}

/** 不做模糊地址匹配；收件人、电话、规范地址和履约方式全部一致才合包。 */
function buildMergeGroups(orders) {
  const map = new Map();
  for (const o of orders) {
    const f = fulfillmentOf(o),
      a = o.address || {},
      items = remaining(o);
    if (!items.length) continue;
    const canMerge =
      sourceOf(o) === 'group' && !!o.groupId && ['courier', 'express'].includes(f) && a.name && a.phone && a.detail;
    // 已分配包裹的订单只在该包裹内汇总；已交寄的历史单不能并入新订单。
    const deliveryKey =
      o.shipmentId ||
      (o.shippedAt || ['shipped', 'completed'].includes(o.status) ? 'sent:' + (o._id || o.orderNo) : 'unassigned');
    const key = canMerge
      ? JSON.stringify([
          o.openid,
          o.groupId,
          f,
          text(a.name),
          text(a.phone),
          text(a.province),
          text(a.city),
          text(a.district),
          text(a.detail),
          deliveryKey,
          isMockOrder(o),
        ])
      : 'single:' + (o._id || o.orderNo);
    let g = map.get(key);
    if (!g) {
      g = {
        id: idOf('M', key),
        key,
        source: sourceOf(o),
        groupId: o.groupId || '',
        groupTitle: o.groupTitle || '',
        fulfillment: f,
        receiver: clone(a),
        orderIds: [],
        orders: [],
        count: 0,
        items: [],
        totalShipping: 0,
        total: 0,
      };
      map.set(key, g);
    }
    g.orderIds.push(o._id || o.orderNo);
    g.orders.push(o);
    g.count++;
    g.totalShipping += Math.max(0, int(o.shippingFee) - int(o.shippingRefundedAmount, int(o.shippingRefundAmount)));
    g.total += Math.max(0, int(o.paidAmount, o.total) - int(o.refundAmount));
    for (const i of items) {
      const found = g.items.find(
        (x) => x.productId === i.productId && x.skuId === i.skuId && x.name === i.name && x.skuName === i.skuName,
      );
      if (found) found.qty += i.qty;
      else
        g.items.push({
          productId: i.productId || '',
          skuId: i.skuId || '',
          name: i.name || '',
          skuName: i.skuName || '',
          qty: i.qty,
        });
    }
  }
  return [...map.values()].map((g) => ({
    ...g,
    label: g.count > 1 ? `同一顾客 · 同一团 · 同一地址 · 共${g.count}单` : '单独履约',
  }));
}

async function rawSettings() {
  return (await getDoc('settings', 'integrations')) || { kuaidi100: {}, dada: {} };
}
function configReady(kind, all) {
  const c = kind === 'courier' ? all.dada || {} : all.kuaidi100 || {};
  if (!c.enabled)
    return {
      ready: false,
      reason: kind === 'courier' ? '跑腿接口尚未启用，请联系店铺或选择自取' : '快递面单接口尚未启用',
    };
  const okUrl = (x) => {
    try {
      return new URL(x).protocol === 'https:';
    } catch (_) {
      return false;
    }
  };
  if (kind === 'courier') {
    if (
      !c.appKey ||
      !c.appSecret ||
      !c.sourceId ||
      !c.shopNo ||
      !['production', 'sandbox'].includes(c.environment) ||
      !okUrl(c.callbackUrl) ||
      !(Number(c.defaultWeightKg) > 0)
    )
      return { ready: false, reason: '跑腿商家、门店、回调或重量配置不完整' };
  } else if (
    !c.key ||
    !c.secret ||
    !c.printerId ||
    !okUrl(c.callbackUrl) ||
    !c.sender ||
    !c.sender.name ||
    !c.sender.phone ||
    !c.sender.address ||
    !(Number(c.defaultWeightKg) > 0) ||
    !(c.carriers || []).some((x) => x.code && x.partnerId && x.tempId)
  ) {
    return { ready: false, reason: '快递授权、寄件人、云打印机、模板或重量配置不完整' };
  }
  return { ready: true, reason: '' };
}
async function providerReady(kind) {
  return configReady(kind, await rawSettings());
}
async function availability() {
  const c = await rawSettings();
  return {
    courier: { ...configReady('courier', c), ...mockDeliveryInfo('courier', c.dada || {}) },
    express: { ...configReady('express', c), ...mockDeliveryInfo('express', c.kuaidi100 || {}) },
  };
}
async function fulfillmentOptions(openid) {
  await requireAdmin(openid);
  const c = await rawSettings();
  return {
    carriers: ((c.kuaidi100 && c.kuaidi100.carriers) || [])
      .filter((x) => x.code && x.partnerId && x.tempId)
      .map((x) => ({ code: x.code, name: x.name || x.code })),
    availability: await availability(),
  };
}
async function integrationSettings(openid) {
  await requireOwner(openid);
  const c = clone(await rawSettings());
  for (const [provider, keys] of [
    ['kuaidi100', ['key', 'secret', 'trackingKey']],
    ['dada', ['appKey', 'appSecret']],
  ]) {
    c[provider] ||= {};
    for (const k of keys) {
      c[provider][k + 'Configured'] = !!c[provider][k];
      c[provider][k] = '';
    }
  }
  for (const carrier of c.kuaidi100.carriers || [])
    for (const k of ['partnerId', 'partnerKey', 'partnerSecret']) {
      carrier[k + 'Configured'] = !!carrier[k];
      carrier[k] = '';
    }
  delete c._id;
  return { settings: c, availability: await availability() };
}
function cleanConfig(old, data) {
  const out = { kuaidi100: { ...(old.kuaidi100 || {}) }, dada: { ...(old.dada || {}) } };
  const fields = {
    kuaidi100: ['key', 'secret', 'trackingKey', 'printerId', 'callbackUrl'],
    dada: ['appKey', 'appSecret', 'sourceId', 'shopNo', 'callbackUrl', 'environment'],
  };
  for (const [p, list] of Object.entries(fields)) {
    const patch = data[p] || {};
    for (const k of list) if (patch[k] !== undefined && str(patch[k], 500)) out[p][k] = str(patch[k], 500);
    if ('enabled' in patch) out[p].enabled = !!patch.enabled;
    if ('defaultWeightKg' in patch) out[p].defaultWeightKg = Math.max(0, Number(patch.defaultWeightKg) || 0);
    if (p === 'dada' && 'cargoType' in patch) out[p].cargoType = Math.max(0, int(patch.cargoType));
    if (p === 'kuaidi100') {
      if ('trackingEnabled' in patch) out[p].trackingEnabled = !!patch.trackingEnabled;
      if (patch.sender)
        out[p].sender = {
          name: str(patch.sender.name, 40),
          phone: str(patch.sender.phone, 30),
          address: str(patch.sender.address, 300),
        };
      if (Array.isArray(patch.carriers))
        out[p].carriers = patch.carriers.slice(0, 20).map((c) => {
          const previous = (out[p].carriers || []).find((x) => x.code === c.code) || {};
          const x = { ...previous, code: str(c.code, 40).toLowerCase(), name: str(c.name, 30) };
          if (!/^[a-z0-9]+$/.test(x.code)) bad('快递公司代码格式不正确');
          for (const k of [
            'partnerId',
            'partnerKey',
            'partnerSecret',
            'partnerName',
            'net',
            'code',
            'checkMan',
            'payType',
            'expType',
            'tempId',
            'childTempId',
            'backTempId',
          ])
            if (c[k] !== undefined && str(c[k], 200)) x[k] = str(c[k], 200);
          return x;
        });
    }
  }
  out.dada.environment ||= 'production';
  return out;
}
async function saveIntegrationSettings(openid, { settings }) {
  await requireOwner(openid);
  const c = cleanConfig(await rawSettings(), settings || {});
  for (const kind of ['courier', 'express'])
    if ((kind === 'courier' ? c.dada : c.kuaidi100).enabled) {
      const r = configReady(kind, c);
      if (!r.ready) bad(r.reason);
    }
  c.version = 'iv' + crypto.randomBytes(10).toString('hex');
  c.updatedAt = now();
  c.updatedBy = openid;
  await C('settings').doc(c.version).set({ data: c });
  await C('settings').doc('integrations').set({ data: c });
  return integrationSettings(openid);
}
async function configFor(s) {
  if (!s.integrationVersion) return rawSettings();
  const c = await getDoc('settings', s.integrationVersion);
  if (!c) throw Object.assign(new Error('原配送账号配置版本缺失，请店主核对，不能换账号重试原单'), { manual: true });
  return c;
}

async function startPreparation(openid, { id }) {
  await requireAdmin(openid);
  const o = await txn(async (tx) => {
    const o = await txDoc(tx, 'orders', id);
    assertPaid(o);
    if (o.status !== 'paid') bad('已交寄的订单不能开始制作');
    if (sourceOf(o) === 'group' && fulfillmentOf(o) === 'dinein' && !o.verificationAt)
      bad('团购堂食请先在顾客到店时核销');
    if (o.preparingAt) return o;
    const data = { preparationStatus: 'preparing', preparingAt: now(), preparingBy: openid };
    await tx.collection('orders').doc(id).update({ data });
    return { ...o, ...data };
  });
  return { ok: true, order: o };
}
async function readyOrder(openid, { id }) {
  await requireAdmin(openid);
  let changed = false;
  const o = await txn(async (tx) => {
    const o = await txDoc(tx, 'orders', id);
    assertPaid(o);
    if (o.status !== 'paid') bad('已交寄的订单不能标记备好');
    if (sourceOf(o) === 'group' && fulfillmentOf(o) === 'dinein' && !o.verificationAt) bad('团购堂食请先核销');
    if (o.readyAt) return o;
    const data = { preparationStatus: 'ready', preparingAt: o.preparingAt || now(), readyAt: now(), readyBy: openid };
    await tx.collection('orders').doc(id).update({ data });
    changed = true;
    return { ...o, ...data };
  });
  return { ok: true, order: o, notified: changed ? await notify.send('ready', o) : false };
}
async function orderForCode(code) {
  const c = str(code, 28);
  if (!/^[A-Za-z0-9_-]{8,28}$/.test(c)) bad('核销码格式不正确');
  const r = await C('orders').where({ verificationCode: c }).limit(2).get();
  if (r.data.length !== 1) bad('核销码不存在或无法唯一识别');
  return r.data[0];
}
/** O4-P2：有效领取截止 = 订单（随改团同步）截止与店员单独延长的较晚者；旧单没有快照时用团上的。 */
const pickupDeadline = (o, group) =>
  Math.max(int(o.pickupExtendedUntil), int(o.pickupEndAt || (group && group.pickupEndAt)));
async function verificationCheck(o, group) {
  if (group === undefined) group = o.groupId ? await getDoc('groups', o.groupId) : null;
  const f = fulfillmentOf(o);
  const startAt = int(o.pickupStartAt || (group && group.pickupStartAt)),
    endAt = pickupDeadline(o, group);
  let reason = '';
  if (o.status !== 'paid' || !remaining(o).length) reason = '订单未付款、已退款或已结束';
  else if (isMockOrder(o) && !require('./pay').isMock()) reason = '模拟付款订单不能在正式环境核销';
  else if (!['dinein', 'pickup'].includes(f)) reason = '配送订单不能按到店取货核销';
  else if (o.verificationAt) reason = '这单已经核销过';
  else if (hasFinancialLock(o)) reason = '订单正在改单或退款';
  else if (startAt && now() < startAt) reason = '还没到约定的到店时间';
  else if (endAt && now() > endAt) reason = '已经超过约定时间，请联系店铺处理';
  else if (f !== 'dinein' || sourceOf(o) !== 'group') {
    if (!o.readyAt && o.preparationStatus !== 'ready') reason = '商品还没备好';
  }
  return { order: o, canVerify: !reason, reason, window: { startAt, endAt } };
}
async function verificationPreview(openid, { code }) {
  await requireAdmin(openid);
  return verificationCheck(await orderForCode(code));
}
async function verifyOrder(openid, { code }) {
  await requireAdmin(openid);
  code = str(code, 28);
  const old = await orderForCode(code);
  // 并发冲突（如店员同时点核销）按同一核销码重试；第二次会看到已核销并拒绝，不会重复。
  return withTxRetry(
    () =>
      txn(async (tx) => {
        const o = await txDoc(tx, 'orders', old._id || old.orderNo);
        assertPaid(o);
        if (o.verificationCode !== code || o.verificationAt) bad('这单已经核销过或核销码已失效');
        const check = await verificationCheck(o, o.groupId ? await txDoc(tx, 'groups', o.groupId) : null);
        if (!check.canVerify) bad(check.reason);
        const groupDinein = sourceOf(o) === 'group' && fulfillmentOf(o) === 'dinein';
        if (!groupDinein && !o.readyAt && o.preparationStatus !== 'ready') bad('商品还没备好');
        const t = now(),
          v = {
            orderId: o._id || o.orderNo,
            code,
            verifiedAt: t,
            verifiedBy: openid,
            via: 'scan',
            items: remaining(o).map((i) => ({
              lineId: i.lineId || '',
              productId: i.productId,
              skuId: i.skuId,
              qty: i.qty,
            })),
          };
        const data = {
          verificationAt: t,
          verificationBy: openid,
          ...(groupDinein
            ? { preparationStatus: 'preparing', preparingAt: o.preparingAt || t, preparingBy: openid }
            : { status: 'completed', finishedAt: t }),
        };
        await tx
          .collection('verifications')
          .doc(o._id || o.orderNo)
          .set({ data: v });
        await tx
          .collection('orders')
          .doc(o._id || o.orderNo)
          .update({ data });
        return { ok: true, order: { ...o, ...data }, verification: v };
      }),
    { message: '核销的人有点多，请稍后再点一次确认（不会重复核销）' },
  );
}
async function verificationQrcode(openid, { id }) {
  const old = await getDoc('orders', id);
  // 评审5 P3-4：别人的订单与不存在统一提示“订单不存在”，不能拿来探测订单号
  if (!old || (old.openid !== openid && !(await isAdmin(openid)))) bad('订单不存在');
  if (!['paid', 'completed'].includes(old.status) || !['dinein', 'pickup'].includes(fulfillmentOf(old)))
    bad('只有已付款的到店订单有核销码');
  let code = old.verificationCode;
  if (!code) {
    code = await txn(async (tx) => {
      const o = await txDoc(tx, 'orders', id);
      if (o.verificationCode) return o.verificationCode;
      const c = crypto.randomBytes(10).toString('hex');
      await tx
        .collection('orders')
        .doc(id)
        .update({ data: { verificationCode: c } });
      return c;
    });
  }
  if (String(code).length > 28) bad('核销码过长，请联系店铺');
  // 评审2 P3-5/P3-6：同一核销码、同一版本（正式/体验/开发）只生成一次，之后复用，不能被反复调用刷配额。
  // 评审4 P3-4：核销码图片是取货凭证，不再放进公开可读的云存储；PNG 存在客户端不可读的 verification_qrcodes 集合，
  // 每次由云函数核对归属后以 data URL 返回。旧版放在 qrcodes/verify-* 的文件顺手删除并清掉订单上的文件号。
  const qrEnv = shop.QRCODE_ENV || '';
  if (old.verificationQrFileId) await dropLegacyQr(id, old.verificationQrFileId);
  const saved = await getDoc('verification_qrcodes', id);
  if (saved && saved.code === code && (saved.env || '') === qrEnv && saved.png)
    return { image: QR_PREFIX + saved.png, code, orderId: id };
  const r = await cloud.openapi.wxacode.getUnlimited({
    scene: 'v=' + code,
    page: 'pages/order/order',
    checkPath: false,
    envVersion: shop.QRCODE_ENV,
    width: 600,
    lineColor: { r: 47, g: 42, b: 38 },
  });
  if (!r.buffer || !r.buffer.length) bad('生成核销码失败，请确认小程序已发布');
  if (r.buffer.length > QR_MAX_BYTES) bad('生成核销码失败，请稍后再试');
  const png = Buffer.from(r.buffer).toString('base64');
  // 文档号就是订单号：并发两次请求覆盖同一份，不会越存越多；核销码一经生成不再变化。
  await C('verification_qrcodes')
    .doc(id)
    .set({ data: { orderId: id, code, env: qrEnv, png, createdAt: now() } });
  return { image: QR_PREFIX + png, code, orderId: id };
}
const QR_PREFIX = 'data:image/png;base64,';
const QR_MAX_BYTES = 512 * 1024;
/** 旧版公开存储里的核销码图片：删文件（失败记 errors、不影响这次取码），再清订单字段，下次不再尝试。 */
async function dropLegacyQr(id, fileID) {
  try {
    await cloud.deleteFile({ fileList: [fileID] });
  } catch (e) {
    await logError('verify-qr-cleanup', id, e);
    return;
  }
  await C('orders')
    .doc(id)
    .update({
      data: { verificationQrFileId: _.remove(), verificationQrCode: _.remove(), verificationQrEnv: _.remove() },
    });
}
async function extendPickup(openid, { id, until }) {
  await requireAdmin(openid);
  const end = int(until);
  if (end <= now()) bad('延长时间必须晚于现在');
  const o = await txn(async (tx) => {
    const o = await txDoc(tx, 'orders', id);
    assertPaid(o);
    if (!['pickup', 'dinein'].includes(fulfillmentOf(o)) || o.verificationAt) bad('这单不能延长核销时间');
    const group = o.groupId ? await txDoc(tx, 'groups', o.groupId) : null;
    if (end <= pickupDeadline(o, group)) bad('请选择晚于原领取截止时间的日期和时间');
    const data = { pickupExtendedUntil: end, pickupExtendedBy: openid, pickupExtendedAt: now() };
    await tx.collection('orders').doc(id).update({ data });
    return { ...o, ...data };
  });
  return { ok: true, order: o };
}

function publicShipment(s) {
  if (!s) return null;
  const { callbackSalt, integrationVersion, leaseToken, ...out } = s;
  return { ...out, stateText: STATUS_TEXT[s.state] || s.state };
}
// 合包分组里只带列表状态需要的订单字段，完整订单走 adminOrder 详情。
const ORDER_REF_FIELDS = [
  '_id',
  'orderNo',
  'status',
  'source',
  'type',
  'fulfillment',
  'groupId',
  'preparationStatus',
  'readyAt',
  'paidAt',
  'total',
  'logisticsStatus',
  'pendingRefundId',
  'pendingChangeId',
  'financialLock',
  'mock',
  'courierCancelledAt',
  'logisticsExceptionAt',
  'awaitingReshipAt',
  'reshipCount',
];
const pick = (o, fields) =>
  Object.fromEntries(fields.filter((k) => o[k] !== undefined && o[k] !== '').map((k) => [k, o[k]]));
const orderRef = (o) => pick(o, ORDER_REF_FIELDS);
// RO1：列表行只带发货/核销页需要的字段（不含 openid、价格快照、配送报价、付款流水等），详情走 adminOrder。
const LIST_FIELDS = [
  ...ORDER_REF_FIELDS,
  'mode',
  'groupTitle',
  'tableName',
  'pickupNo',
  'pickupTime',
  'pickupAt',
  'pickupPhone',
  'pickupStartAt',
  'pickupEndAt',
  'pickupExtendedUntil',
  'preparingAt',
  'verificationAt',
  'verificationCode',
  'shipmentId',
  'shippedAt',
  'createdAt',
  'remark',
  'transactionId',
];
const LIST_ITEM_FIELDS = ['lineId', 'productId', 'skuId', 'name', 'skuName', 'qty', 'refundedQty'];
const LIST_ADDRESS_FIELDS = ['name', 'phone', 'province', 'city', 'district', 'detail'];
function listOrder(o) {
  const row = pick(o, LIST_FIELDS);
  row._id = o._id || o.orderNo;
  row.source = sourceOf(o);
  row.fulfillment = fulfillmentOf(o);
  row.mock = isMockOrder(o);
  delete row.transactionId;
  row.items = (o.items || []).map((i) => pick(i, LIST_ITEM_FIELDS));
  if (o.address) row.address = pick(o.address, LIST_ADDRESS_FIELDS);
  return row;
}
const SHIPMENT_LIST_FIELDS = [
  '_id',
  'batchId',
  'groupId',
  'fulfillment',
  'carrier',
  'carrierName',
  'orderIds',
  'state',
  'waybill',
  'taskId',
  'riderName',
  'riderPhone',
  'actualFee',
  'quotedFee',
  'totalShipping',
  'feeDifference',
  'error',
  'monitoringError',
  'printedAt',
  'printRequestedAt',
  'submittedAt',
  'handedOverAt',
  'createdAt',
  'updatedAt',
  'leaseUntil',
  'cancellationFee',
  'cancellationFeeKnown',
  'platformCancelledAt',
  'providerStatus',
  'returnedAt',
  'returnReason',
];
const PRINT_CALLBACK_WAIT_MS = 30 * 60e3,
  PICKUP_WAIT_MS = 24 * 3600e3;
/** RO22：打印/揽收回调迟迟不到（常见于未开通HTTP回调）时，在列表上提示店员核对并手动确认交寄。 */
function attentionOf(s, t = now()) {
  if (s.fulfillment !== 'express' || !s.waybill) return '';
  if (s.state === 'printing' && s.printRequestedAt && t - s.printRequestedAt > PRINT_CALLBACK_WAIT_MS)
    return '超过30分钟未收到打印结果：请看打印机是否出纸，出纸后交给快递并点“已交给快递”，未出纸请复打';
  if (s.state === 'awaiting_pickup' && t - (s.printedAt || s.printRequestedAt || s.updatedAt || t) > PICKUP_WAIT_MS)
    return '面单打印超过24小时仍未收到揽收：交给快递后请点“已交给快递”，顾客才会看到已发货';
  return '';
}
const listShipment = (s) => ({
  ...pick(s, SHIPMENT_LIST_FIELDS),
  receiver: pick(s.receiver || {}, ['name', 'phone']),
  stateText: STATUS_TEXT[s.state] || s.state,
  attention: attentionOf(s),
});
const listBatch = (b) => ({
  _id: b._id,
  state: b.state,
  createdAt: b.createdAt,
  orderCount: (b.orderIds || []).length,
  shipmentCount: (b.shipmentIds || []).length,
});

const PENDING_MAX = 2000,
  READ_PAGE = 500;
const PAGE = { orders: [50, 100], groups: [100, 200] }; // [默认, 上限]
const PAYLOAD_BUDGET = 800 * 1024; // 云函数回包上限 1MB，留余量
const pageSize = (v, [def, max]) => Math.min(max, Math.max(1, int(v, def) || def));
/** 待处理订单（已付款未交付），按付款先后+_id 稳定排序；每次读 500 条，减少往返。 */
async function pendingOrders(where) {
  const out = [];
  for (let skip = 0; skip <= PENDING_MAX; skip += READ_PAGE) {
    const r = await C('orders')
      .where(where)
      .orderBy('paidAt', 'asc')
      .orderBy('_id', 'asc')
      .skip(skip)
      .limit(READ_PAGE)
      .get();
    out.push(...r.data);
    if (r.data.length < READ_PAGE) break;
  }
  return out;
}
const cursorOf = (o) => `${int(o.paidAt)}:${o._id || o.orderNo}`;
function afterCursor(list, cursor) {
  const m = /^(\d+):(.+)$/.exec(str(cursor, 120));
  if (!m) return list;
  const t = Number(m[1]),
    id = m[2];
  return list.filter((o) => int(o.paidAt) > t || (int(o.paidAt) === t && String(o._id || o.orderNo) > id));
}
/**
 * P3-10：订单翻页（带 cursor、不翻合包分组）时只从数据库按游标往后读，读够一页即停，不再每页重读全部待处理单。
 * 合包分组需要全部待处理单才能算，只在首页（不带 cursor）或翻分组（groupCursor）时计算。
 */
async function pendingPage(where, cursor, want, keep) {
  const m = /^(\d+):(.+)$/.exec(str(cursor, 120)),
    t = m ? Number(m[1]) : 0;
  const base = t > 0 ? { ...where, paidAt: _.gte(t) } : where,
    rows = [];
  let scanned = 0;
  for (let skip = 0; skip <= PENDING_MAX; skip += READ_PAGE) {
    const r = await C('orders')
      .where(base)
      .orderBy('paidAt', 'asc')
      .orderBy('_id', 'asc')
      .skip(skip)
      .limit(READ_PAGE)
      .get();
    scanned += r.data.length;
    rows.push(...afterCursor(r.data, cursor).filter(keep));
    if (rows.length > want || r.data.length < READ_PAGE) return { rows, truncated: false };
  }
  return { rows, truncated: scanned > PENDING_MAX };
}
/** 回包超过预算时减半页数（游标保证翻页不丢不重）。 */
function fitPayload(build, sizes) {
  let out = build(sizes);
  while (Buffer.byteLength(JSON.stringify(out)) > PAYLOAD_BUDGET && (sizes.orders > 1 || sizes.groups > 1)) {
    sizes = { orders: Math.max(1, Math.floor(sizes.orders / 2)), groups: Math.max(1, Math.floor(sizes.groups / 2)) };
    out = build(sizes);
  }
  return out;
}
/** RO21：履约 worker 心跳与积压，发货页提示“自动发货没在跑”。 */
async function workerHealth() {
  const beat = await getDoc('counters', 'fulfillment-worker').catch((e) => {
    console.error('worker heartbeat read', e && e.message);
    return null;
  });
  const stale = await C('shipments')
    .where({ state: _.in(['queued', 'reconcile']), updatedAt: _.lt(now() - 10 * 60e3) })
    .count()
    .then((r) => r.total)
    .catch((e) => {
      console.error('stale shipments count', e && e.message);
      return 0;
    });
  const ok = !!beat && beat.at > now() - 10 * 60e3;
  return {
    ok,
    lastAt: (beat && beat.at) || 0,
    staleQueued: stale,
    warning:
      ok && !stale
        ? ''
        : !ok
          ? '自动发货任务超过10分钟没有运行，请检查 fulfillmentWorker 定时触发器'
          : `有${stale}个运单排队超过10分钟，请检查接口配置或手动处理`,
  };
}
/**
 * 发货/核销页（RO1）：只查待处理（已付款未交付）订单，按付款先后稳定排序，旧的待发货单不会被已完成单挤掉。
 * scope=delivery 只返回跑腿和快递，scope=instore 只返回堂食和自取；awaiting=verification 只要未核销的到店单。
 * 订单列表按 cursor（上页 nextCursor）分页、只带精简字段；合包分组按 groupCursor 分页；整体回包控制在 800KB 内。
 */
async function fulfillmentOrders(
  openid,
  { status, groupId, scope, awaiting, cursor, limit, groupCursor, groupLimit } = {},
) {
  await requireAdmin(openid);
  const query = { status: 'paid', archived: _.neq(true) };
  if (groupId) query.groupId = String(groupId);
  const wanted = (o) =>
    (scope === 'delivery' ? isDelivery(o) : scope === 'instore' ? isInStore(o) : true) &&
    (awaiting !== 'verification' || (isInStore(o) && !o.verificationAt));
  const ordersOnly = !!str(cursor, 120) && groupCursor === undefined; // P3-10：订单翻页只读游标之后的一页
  const paged = ordersOnly ? await pendingPage(query, cursor, pageSize(limit, PAGE.orders), wanted) : null;
  const pending = ordersOnly ? [] : await pendingOrders(query);
  const truncated = ordersOnly ? paged.truncated : pending.length > PENDING_MAX;
  if (!ordersOnly && truncated) pending.length = PENDING_MAX;
  const shipmentWhere = {
    ...(groupId ? { groupId: String(groupId) } : {}),
    ...(status ? { state: String(status) } : {}),
  };
  const [shipments, batchRows, c, worker] = await Promise.all([
    C('shipments')
      .where(shipmentWhere)
      .orderBy('createdAt', 'desc')
      .orderBy('_id', 'desc')
      .limit(100)
      .get()
      .then((r) => r.data),
    C('shipment_batches')
      .orderBy('createdAt', 'desc')
      .orderBy('_id', 'desc')
      .limit(30)
      .get()
      .then((r) => r.data),
    rawSettings(),
    workerHealth(),
  ]);
  const batchIds = new Set(shipments.map((s) => s.batchId));
  const batches = batchRows.filter((b) => !groupId || batchIds.has(b._id)).map(listBatch);
  const a = {
    courier: { ...configReady('courier', c), ...mockDeliveryInfo('courier', c.dada || {}) },
    express: { ...configReady('express', c), ...mockDeliveryInfo('express', c.kuaidi100 || {}) },
  };
  const allGroups =
    scope === 'instore'
      ? []
      : buildMergeGroups(pending.filter((o) => isDelivery(o) && !o.shipmentId && !hasFinancialLock(o))).map(
          ({ key, orders: list, receiver, ...g }) => ({
            ...g,
            receiver: pick(receiver || {}, LIST_ADDRESS_FIELDS),
            orders: list.map(orderRef),
            blockedReason:
              list.some(isMockOrder) && !a[g.fulfillment]?.mockOrderReady
                ? a[g.fulfillment]?.mockReason || '模拟订单不能用于正式配送'
                : '',
          }),
        );
  const visible = ordersOnly ? paged.rows : afterCursor(pending.filter(wanted), cursor);
  const groupStart = Math.max(0, int(groupCursor));
  const carriers = ((c.kuaidi100 && c.kuaidi100.carriers) || [])
    .filter((x) => x.code && x.partnerId && x.tempId)
    .map((x) => ({ code: x.code, name: x.name || x.code }));
  const listedShipments = shipments.map(listShipment);
  return fitPayload(
    (sizes) => {
      const rows = visible.slice(0, sizes.orders),
        groups = allGroups.slice(groupStart, groupStart + sizes.groups);
      return {
        orders: rows.map(listOrder),
        nextCursor: visible.length > rows.length ? cursorOf(rows[rows.length - 1]) : '',
        groups,
        groupTotal: allGroups.length,
        nextGroupCursor: groupStart + groups.length < allGroups.length ? String(groupStart + groups.length) : '',
        shipments: listedShipments,
        batches,
        availability: a,
        truncated,
        worker,
        carriers,
        ...(ordersOnly ? { groupsOmitted: true } : {}),
      };
    },
    { orders: pageSize(limit, PAGE.orders), groups: pageSize(groupLimit, PAGE.groups) },
  );
}
function revision(o) {
  return hash(
    JSON.stringify({
      items: o.items,
      address: o.address,
      status: o.status,
      total: o.total,
      fulfillment: fulfillmentOf(o),
      groupId: o.groupId,
      readyAt: o.readyAt || 0,
      preparingAt: o.preparingAt || 0,
      shipmentId: o.shipmentId || '',
      lock: hasFinancialLock(o),
    }),
  );
}
/** 批量安排配送前逐单校验（纯函数）：已付款未安排、同一配送类型、接口已配置、配送费已付、跑腿已备好、收货信息完整。 */
function assertBatchable(o, kind, c) {
  assertPaid(o);
  if (o.status !== 'paid' || o.shipmentId || o.fulfillmentLocked) bad('请选择尚未安排配送的已付款订单');
  const f = fulfillmentOf(o);
  if (!['courier', 'express'].includes(f) || (kind && kind !== f)) bad('请选择同一配送类型的订单');
  const r = configReady(f, c);
  if (!r.ready) bad(r.reason);
  assertDeliveryPayment(o, f === 'express' ? c.kuaidi100 : c.dada, f);
  if (f === 'courier' && !o.readyAt && o.preparationStatus !== 'ready') bad('跑腿订单请先标记商品已备好');
  if (!o.address || !o.address.name || !o.address.phone || !o.address.detail) bad('订单收货信息不完整');
}
/** 一个合包组对应的运单文档（纯函数，callbackSalt 为随机串）：快递须用已授权的快递公司，跑腿走达达。 */
function newShipment(g, { c, carrier, groupDocs, batchId, openid }) {
  const config = g.fulfillment === 'express' ? c.kuaidi100 : c.dada;
  const selected = str(carrier, 40).toLowerCase() || groupDocs.get(g.groupId)?.defaultCarrier || '';
  if (
    g.fulfillment === 'express' &&
    !(config.carriers || []).some((x) => x.code === selected && x.partnerId && x.tempId)
  )
    bad('请为每团或本批次选择已授权的快递公司');
  const id = idOf('S', batchId + ':' + g.id),
    t = now();
  return {
    _id: id,
    batchId,
    businessId: id,
    source: g.source,
    groupId: g.groupId,
    fulfillment: g.fulfillment,
    carrier: g.fulfillment === 'express' ? selected : 'dada',
    carrierName:
      g.fulfillment === 'express' ? config.carriers.find((x) => x.code === selected).name || selected : '京东秒送',
    orderIds: g.orderIds,
    items: g.items,
    receiver: g.receiver,
    totalShipping: g.totalShipping,
    goodsAmount: g.orders.reduce((n, o) => n + remaining(o).reduce((s, i) => s + int(i.price) * i.qty, 0), 0),
    weightKg: Number(config.defaultWeightKg),
    label: g.label,
    state: 'queued',
    attempts: 0,
    printAttempts: 0,
    integrationVersion: c.version,
    callbackSalt: crypto.randomBytes(20).toString('hex'),
    createdAt: t,
    createdBy: openid,
    updatedAt: t,
  };
}
async function createShipmentBatch(openid, { orderIds, carrier, requestId, kind } = {}) {
  await requireAdmin(openid);
  const token = str(requestId, 100);
  if (!token) bad('缺少批量任务编号，请重新操作');
  const ids = [...new Set(Array.isArray(orderIds) ? orderIds.map((x) => str(x, 64)).filter(Boolean) : [])];
  if (!ids.length || ids.length > 100) bad('每次请选择1到100笔订单');
  const batchId = idOf('B', openid + ':' + token),
    old = await getDoc('shipment_batches', batchId);
  if (old) return shipmentBatch(openid, { id: batchId });
  const c = await rawSettings();
  if (!c.version) {
    c.version = 'iv' + hash(JSON.stringify(c)).slice(0, 28);
    await C('settings').doc(c.version).set({ data: c });
  }
  const orders = await Promise.all(ids.map((id) => getDoc('orders', id)));
  for (const o of orders) assertBatchable(o, kind, c);
  const groups = buildMergeGroups(orders),
    groupDocs = new Map();
  for (const g of groups)
    if (g.groupId && !groupDocs.has(g.groupId)) groupDocs.set(g.groupId, await getDoc('groups', g.groupId));
  const shipments = groups.map((g) => newShipment(g, { c, carrier, groupDocs, batchId, openid }));
  await txn(async (tx) => {
    if (await txDoc(tx, 'shipment_batches', batchId)) return;
    for (const oldOrder of orders) {
      const id = oldOrder._id || oldOrder.orderNo,
        current = await txDoc(tx, 'orders', id);
      assertPaid(current);
      if (revision(current) !== revision(oldOrder)) bad('订单刚被更新，请刷新后重新发货');
    }
    for (const s of shipments) {
      const { _id, ...data } = s;
      await tx.collection('shipments').doc(_id).set({ data });
      for (const id of s.orderIds) {
        await tx
          .collection('orders')
          .doc(id)
          .update({
            data: {
              shipmentId: _id,
              shipmentBatchId: batchId,
              fulfillmentLocked: true,
              logisticsStatus: 'queued',
              courierCancelledAt: 0,
              logisticsExceptionAt: 0,
              awaitingReshipAt: 0,
            },
          });
      }
    }
    await tx
      .collection('shipment_batches')
      .doc(batchId)
      .set({
        data: {
          orderIds: ids,
          shipmentIds: shipments.map((s) => s._id),
          createdAt: now(),
          createdBy: openid,
          state: 'queued',
          requestId: token,
        },
      });
  });
  return shipmentBatch(openid, { id: batchId });
}
async function shipmentBatch(openid, { id }) {
  await requireAdmin(openid);
  const b = await getDoc('shipment_batches', id);
  if (!b) bad('发货批次不存在');
  const shipments = await Promise.all(b.shipmentIds.map((id) => getDoc('shipments', id)));
  const active = shipments.filter(Boolean);
  const done = active.filter((s) =>
    ['awaiting_pickup', 'courier_waiting', 'in_transit', 'completed'].includes(s.state),
  ).length;
  const failed = active.filter((s) =>
    ['exception', 'failed', 'print_failed', 'cancellation_check', 'cancelled'].includes(s.state),
  ).length;
  return {
    ...b,
    shipments: active.map(publicShipment),
    total: active.length,
    done,
    failed,
    state:
      done === active.length
        ? 'completed'
        : failed && done + failed === active.length
          ? 'partial_failed'
          : 'processing',
  };
}
async function patchShipment(id, patch, lease) {
  return txn(async (tx) => {
    const s = await txDoc(tx, 'shipments', id);
    if (!s || (lease && s.leaseToken !== lease)) return null;
    const data = { ...patch, updatedAt: now() };
    // RO9：持租约的每次写入顺带续租（外部调用前都会先写一次），慢响应期间不被他人接手。
    if (lease && !('leaseUntil' in patch)) data.leaseUntil = now() + LEASE_MS;
    if (
      ['in_transit', 'completed', 'cancelled'].includes(s.state) &&
      data.state &&
      !['in_transit', 'completed', 'cancelled', 'exception'].includes(data.state)
    )
      delete data.state;
    // P3-1：取消核对中/异常的运单，迟到的打印等回调只记 printedAt、error，不把状态改回待揽收（避免对可能已取消的面单点交寄）。
    const HELD = ['cancellation_check', 'exception'],
      FINAL = ['in_transit', 'completed', 'cancelled', 'exception', 'cancellation_check'];
    if (HELD.includes(s.state) && data.state && !FINAL.includes(data.state)) {
      delete data.state;
      if (data.error === '') delete data.error;
    }
    if (s.printedAt && data.state === 'printing') data.state = 'awaiting_pickup';
    if (s.state === 'returned') delete data.state; // 评审4 P2-2：已退回作废的运单不再被迟到的回调改状态
    await tx.collection('shipments').doc(id).update({ data });
    return { ...s, ...data };
  });
}
async function claimShipment(id) {
  return txn(async (tx) => {
    const s = await txDoc(tx, 'shipments', id);
    if (
      !s ||
      !['queued', 'processing', 'reconcile', 'waybill_created'].includes(s.state) ||
      s.leaseUntil > now() ||
      s.nextCheckAt > now()
    )
      return null;
    const leaseToken = crypto.randomBytes(10).toString('hex');
    await tx
      .collection('shipments')
      .doc(id)
      .update({ data: { leaseToken, leaseUntil: now() + LEASE_MS, state: 'processing', updatedAt: now() } });
    return { ...s, leaseToken, leaseUntil: now() + LEASE_MS };
  });
}
const RELEASE = { leaseUntil: 0, leaseToken: '' };
/** 快递：取号（结果不确定不重下，RO4）→ 打印 → 订阅。 */
async function expressStep(id, s, c, lease) {
  if (!s.waybill) {
    if (s.submittedAt && now() - s.submittedAt >= 48 * 3600e3)
      throw Object.assign(new Error('超过平台48小时去重窗口，须先向平台核对原单，不能自动重新取号'), { manual: true });
    // RO4：上一次取号结果不确定（超时/平台未返回单号）时不再用同一业务号自动重下，转人工到快递100后台核对。
    if (s.phase === 'taking_number' && s.submittedAt)
      throw Object.assign(new Error(KD_UNCERTAIN_MESSAGE), { manual: true });
    s = await patchShipment(
      id,
      { submittedAt: s.submittedAt || now(), attempts: s.attempts + 1, phase: 'taking_number' },
      lease,
    );
    if (!s) return; // 租约已被接手
    s = await saveWaybill(id, await kuaidi.create(c, s), lease);
    await markOrdersWaybill(id, s);
    // 评审6-订单 P2-3：开了物流订阅的单号先登记“待订阅”并排进订阅重试队列（下面立即试一次；打印失败等
    // 走不到订阅这一步时由 worker 按 subscribeRetryAt 补订阅）。订阅成功前不自动确认收货（orders.autoCompleteJob）。
    if (c.trackingEnabled && !s.subscribedAt)
      s = (await patchShipment(id, { subscribePendingAt: now(), subscribeRetryAt: now() + SUBSCRIBE_RETRY_MS })) || s;
  }
  if (!s.printRequestedAt) {
    s = await patchShipment(
      id,
      { state: 'printing', printRequestedAt: now(), printAttempts: s.printAttempts + 1, phase: 'printing' },
      lease,
    );
    await kuaidi.print(c, s);
    s = await patchShipment(id, { phase: '', error: '', ...RELEASE }, lease);
  } else s = await patchShipment(id, { state: s.printedAt ? 'awaiting_pickup' : 'printing', ...RELEASE }, lease);
  if (s && c.trackingEnabled && !s.subscribedAt) await subscribeTracking(id, c);
}
/**
 * 评审6-订单 P2-3：快递100物流订阅（轨迹推送）。失败不影响取号/打印，按 subscribeRetryAt 指数退避（2 分钟起、最长 6 小时）
 * 由 worker 的独立小队列继续重试，直到成功或运单结束（取消/退回/完成）、店主关掉物流订阅；连续失败 ≥3 次进后台首页
 * “运单需处理”。订阅成功前（subscribePendingAt 且无 subscribedAt）不自动确认收货。
 */
const SUBSCRIBE_RETRY_MS = 2 * 60e3,
  SUBSCRIBE_RETRY_MAX_MS = 6 * 3600e3,
  SUBSCRIBE_ALERT_FAILS = 3;
const SUBSCRIBE_DONE_STATES = ['cancelled', 'completed', 'returned'];
async function subscribeTracking(id, c) {
  const s = await getDoc('shipments', id);
  if (!s || s.subscribedAt) return false;
  if (!c || !c.trackingEnabled || !s.waybill || SUBSCRIBE_DONE_STATES.includes(s.state)) {
    if (s.subscribeRetryAt) await patchShipment(id, { subscribeRetryAt: 0 });
    return false;
  }
  try {
    await kuaidi.subscribe(c, s);
    await patchShipment(id, { subscribedAt: now(), monitoringError: '', subscribeRetryAt: 0, subscribeFails: 0 });
    return true;
  } catch (e) {
    const fails = int(s.subscribeFails) + 1;
    await patchShipment(id, {
      monitoringError: str((e && e.message) || '物流订阅失败', 200),
      subscribeFails: fails,
      subscribePendingAt: s.subscribePendingAt || now(),
      subscribeRetryAt: now() + Math.min(SUBSCRIBE_RETRY_MAX_MS, SUBSCRIBE_RETRY_MS * 2 ** Math.min(fails - 1, 10)),
    });
    if (fails === SUBSCRIBE_ALERT_FAILS) await logError('kuaidi-subscribe', id, e);
    return false;
  }
}
/** 跑腿：已发过单只认证查单；未发单则询价→发单。 */
async function courierStep(id, s, c, lease) {
  if (s.submittedAt) {
    const result = await dada.query(c, s);
    if (!result.exists) {
      // 平台持续查无此单：确认未建单，转为可由店员重新询价发单（沿用原 origin_id，平台按业务号去重）。
      if (now() - s.submittedAt >= DADA_NOT_FOUND_MS) {
        await patchShipment(
          id,
          {
            state: 'failed',
            submittedAt: 0,
            quoteId: '',
            quoteExpiresAt: 0,
            phase: '',
            error: '平台持续查无此单，确认未发出；可重试重新发单或取消配送',
            nextCheckAt: 0,
            ...RELEASE,
          },
          lease,
        );
        return;
      }
      await patchShipment(
        id,
        {
          state: 'reconcile',
          error: '前次发单结果未确认，查单暂未找到；继续查证，不重复创建',
          nextCheckAt: now() + 60000,
          ...RELEASE,
        },
        lease,
      );
      return;
    }
    const applied = await applyDadaResult(s, result, now());
    await patchShipment(id, { ...RELEASE, ...(applied === 'not_created' ? {} : { error: '' }) }, lease);
    return;
  }
  if (!s.quoteId || s.quoteExpiresAt <= now()) {
    const q = await dada.quote(c, s);
    s = await patchShipment(id, { quoteId: q.quoteId, quotedFee: q.fee, quoteExpiresAt: q.expiresAt }, lease);
  }
  s = await patchShipment(id, { submittedAt: now(), attempts: s.attempts + 1, phase: 'courier_submit' }, lease);
  await dada.create(c, s);
  const fees = { actualFee: s.quotedFee, feeDifference: s.quotedFee - s.totalShipping };
  await patchShipment(
    id,
    { state: 'courier_waiting', phase: '', courierSubmittedAt: now(), ...fees, error: '', ...RELEASE },
    lease,
  );
  await markOrdersSubmitted(id, s.orderIds);
}
/**
 * O4-P3：发单成功后把订单标为“等待骑手”。事务内重读：只更新仍关联本运单、还没被回调/查单推进到配送中或已完成的订单，
 * 不把先到的“已取货”回调覆盖回等待骑手。
 */
/**
 * O5-P3-3：取号成功后把单号写到订单——事务内重读，只写仍关联本运单的订单；已在途/完成/取消/异常的不改回“已取号”。
 * （取号期间运单可能被确认取消、订单重新发单关联到新运单，事务外无条件写会把旧单号写回。）
 */
async function markOrdersWaybill(id, s) {
  await txn(async (tx) => {
    for (const oid of s.orderIds) {
      const o = await txDoc(tx, 'orders', oid);
      if (!o || o.shipmentId !== id) continue;
      const data = { expressNo: s.waybill, expressCompany: s.carrierName || s.carrier, expressCarrier: s.carrier };
      if (!['in_transit', 'completed', 'cancelled', 'exception'].includes(o.logisticsStatus))
        data.logisticsStatus = 'waybill_created';
      await tx.collection('orders').doc(oid).update({ data });
    }
  });
}
async function markOrdersSubmitted(id, orderIds) {
  await txn(async (tx) => {
    for (const oid of orderIds) {
      const o = await txDoc(tx, 'orders', oid);
      if (!o || o.shipmentId !== id) continue;
      const data = { deliveryCostIncurred: true, deliveryFeeIncurred: true };
      if (!['in_transit', 'completed', 'cancelled'].includes(o.logisticsStatus))
        data.logisticsStatus = 'courier_waiting';
      await tx.collection('orders').doc(oid).update({ data });
    }
  });
}
/** 处理出错：按阶段区分“平台明确拒绝（可重试）”“结果不确定（查单或转人工）”“打印未确认”。 */
async function shipmentFailure(id, e, lease) {
  const current = await getDoc('shipments', id),
    duringPrint = current && current.phase === 'printing';
  const sure = !e.uncertain && !e.manual;
  if (current && current.fulfillment === 'express' && current.phase === 'taking_number' && !current.waybill) {
    // 快递100明确拒绝：平台没有出单，清掉取号记录，可重试；结果不确定：转人工核对，不自动重下（RO4）。
    const rejected = {
      state: 'failed',
      submittedAt: 0,
      phase: '',
      error: str('快递100拒绝取号：' + e.message + '；可修正后重试', 200),
    };
    await patchShipment(
      id,
      { ...(sure ? rejected : { state: 'exception', error: KD_UNCERTAIN_MESSAGE }), nextCheckAt: 0, ...RELEASE },
      lease,
    );
    return;
  }
  // 达达明确拒单（非网络/500 未知结果）：平台没有建单，清掉发单记录，运单失败可重发或取消，取消时释放订单锁。
  if (current && current.fulfillment === 'courier' && current.phase === 'courier_submit' && sure) {
    const error = str('平台拒绝发单：' + e.message + '；可重试重新发单或取消配送', 200);
    await patchShipment(
      id,
      {
        state: 'failed',
        submittedAt: 0,
        quoteId: '',
        quoteExpiresAt: 0,
        phase: '',
        rejectedAt: now(),
        error,
        nextCheckAt: 0,
        ...RELEASE,
      },
      lease,
    );
    return;
  }
  const state = e.manual
    ? 'exception'
    : duringPrint
      ? e.uncertain
        ? 'printing'
        : 'print_failed'
      : current && current.submittedAt
        ? 'reconcile'
        : 'failed';
  await patchShipment(
    id,
    { state, error: str(e.message, 200), nextCheckAt: state === 'reconcile' ? now() + 60000 : 0, ...RELEASE },
    lease,
  );
}
async function processShipment(id) {
  const s = await claimShipment(id);
  if (!s) return false;
  const lease = s.leaseToken;
  try {
    const all = await configFor(s),
      c = s.fulfillment === 'express' ? all.kuaidi100 : all.dada;
    const r = configReady(s.fulfillment, all);
    if (!r.ready) throw new Error(r.reason);
    for (const orderId of s.orderIds) {
      const o = await getDoc('orders', orderId);
      assertPaid(o);
      assertDeliveryPayment(o, c, s.fulfillment);
      if (o.shipmentId !== id) throw new Error('订单配送关联已改变，请核对');
    }
    await (s.fulfillment === 'express' ? expressStep : courierStep)(id, s, c, lease);
  } catch (e) {
    await shipmentFailure(id, e, lease);
  }
  return true;
}
const KD_UNCERTAIN_MESSAGE =
  '快递100取号结果未确认：请店主在快递100后台按本运单编号核对。未出单或已作废后点“确认已取消”解锁原单再重新发货；不会自动重复取号';
/** RO9：取号结果先留痕再写运单；租约被接手时，只在运单仍无单号时补写，出现第二个单号转人工。 */
async function saveWaybill(id, result, lease) {
  await C('integration_events')
    .doc(idOf('W', id + ':' + result.waybill))
    .set({
      data: { kind: 'kuaidi_waybill', shipmentId: id, waybill: result.waybill, taskId: result.taskId, at: now() },
    });
  const done = { ...result, state: 'waybill_created', phase: '', error: '' };
  const s = await patchShipment(id, done, lease);
  if (s) return s;
  return txn(async (tx) => {
    const cur = await txDoc(tx, 'shipments', id);
    if (!cur) bad('配送任务不存在');
    if (cur.waybill && cur.waybill !== result.waybill) {
      const data = {
        state: 'exception',
        error: str(`同一包裹出现两个快递单号（${cur.waybill}、${result.waybill}），请在快递100后台作废多余单号`, 200),
        updatedAt: now(),
      };
      await tx.collection('shipments').doc(id).update({ data });
      return { ...cur, ...data };
    }
    const data = { ...done, leaseUntil: now() + LEASE_MS, leaseToken: lease, updatedAt: now() };
    await tx.collection('shipments').doc(id).update({ data });
    return { ...cur, ...data };
  });
}
async function runShipmentBatch(openid, { id }) {
  await requireAdmin(openid);
  const b = await getDoc('shipment_batches', id);
  if (!b) bad('发货批次不存在');
  for (const sid of b.shipmentIds.slice(0, 100)) {
    if (await processShipment(sid)) break;
  }
  return shipmentBatch(openid, { id });
}
async function retryShipmentBatch(openid, { id }) {
  await requireAdmin(openid);
  const b = await getDoc('shipment_batches', id);
  if (!b) bad('发货批次不存在');
  for (const sid of b.shipmentIds) {
    const s = await getDoc('shipments', sid);
    if (!s || s.leaseUntil > now() || ['cancelled', 'completed', 'exception', 'cancellation_check'].includes(s.state))
      continue;
    if (s.state === 'failed') await patchShipment(sid, { state: s.submittedAt ? 'reconcile' : 'queued' });
    if (s.state === 'reconcile') await patchShipment(sid, { nextCheckAt: 0 });
    // 已发出打印请求的失败只支持明确的“复打”，不在批次重试中重复打印。
  }
  return runShipmentBatch(openid, { id });
}
async function reprintShipment(openid, { id, requestId }) {
  await requireAdmin(openid);
  const token = str(requestId, 100);
  if (!token) bad('缺少复打任务编号');
  const eventId = idOf('P', id + ':' + token);
  const s = await txn(async (tx) => {
    const old = await txDoc(tx, 'integration_events', eventId);
    if (old) return null;
    const s = await txDoc(tx, 'shipments', id);
    // O4-P3：取消待确认/异常的面单可能已在平台作废，复打不能把它改回“正在打印”从而绕开取消核对（之后可被点交寄）。
    if (
      !s ||
      s.fulfillment !== 'express' ||
      !s.taskId ||
      ['cancelled', 'cancellation_check', 'exception'].includes(s.state)
    )
      bad('这张面单不能复打');
    if (s.leaseUntil > now()) bad('打印任务正在处理，请稍后再试');
    if (now() - s.submittedAt >= 48 * 3600e3 || s.printAttempts >= 10)
      bad('已超过平台复打有效期或次数，请联系快递100处理');
    await tx
      .collection('integration_events')
      .doc(eventId)
      .set({ data: { kind: 'reprint', shipmentId: id, createdBy: openid, createdAt: now(), state: 'processing' } });
    await tx
      .collection('shipments')
      .doc(id)
      .update({
        data: {
          state: ['in_transit', 'completed'].includes(s.state) ? s.state : 'printing',
          printAttempts: s.printAttempts + 1,
          printRequestedAt: now(),
          printedAt: 0,
          updatedAt: now(),
        },
      });
    return s;
  });
  if (!s) return { ok: true, duplicate: true, shipment: publicShipment(await getDoc('shipments', id)) };
  try {
    const c = await configFor(s);
    await kuaidi.print(c.kuaidi100, s);
    await C('integration_events')
      .doc(eventId)
      .update({ data: { state: 'accepted' } });
  } catch (e) {
    await patchShipment(id, { state: e.uncertain ? 'printing' : 'print_failed', error: e.message });
    await C('integration_events')
      .doc(eventId)
      .update({ data: { state: e.uncertain ? 'unconfirmed' : 'failed' } });
  }
  return { ok: true, shipment: publicShipment(await getDoc('shipments', id)) };
}

/**
 * 释放已取消的运单。fromPlatform：平台查单/回调报告已取消。若店里没有发起过取消（不在取消待确认、没有取消请求），
 * 就是平台侧取消（骑手久未接单、平台客服取消等）：运单与订单记 platformCancelledAt / courierCancelledAt，后台首页告警，
 * 订单回到待配送可重新发单；重新发单或店里自己取消时清掉标记（O4-P2）。
 */
async function releaseCancelledShipment(id, fee = null, by = '', { fromPlatform = false } = {}) {
  return txn(async (tx) => {
    const s = await txDoc(tx, 'shipments', id);
    if (!s) bad('配送任务不存在');
    if (s.state === 'cancelled') return s;
    const platform = fromPlatform && s.state !== 'cancellation_check' && !s.cancellationRequestedAt;
    if (s.handedOverAt || ['in_transit', 'completed'].includes(s.state))
      bad('配送期间状态已改变，商品已交付，请联系平台处理售后');
    const linkedOrders = await Promise.all(s.orderIds.map((oid) => txDoc(tx, 'orders', oid)));
    for (const o of linkedOrders)
      if (o && o.shipmentId === id) {
        if (o.shippedAt || ['shipped', 'completed'].includes(o.status)) bad('商品已交寄，请联系平台处理售后');
        if (hasFinancialLock(o)) bad('订单正在改单或退款，请稍后处理');
      }
    const feeKnown = fee !== null && Number.isSafeInteger(fee) && fee >= 0;
    if (fee !== null && !feeKnown) bad('取消费用格式不正确');
    const data = {
      state: 'cancelled',
      cancelledAt: now(),
      cancelledBy: by || (platform ? 'platform' : ''),
      cancellationFee: feeKnown ? fee : null,
      cancellationFeeKnown: feeKnown,
      leaseUntil: 0,
      leaseToken: '',
      error: platform ? '配送平台已取消（店里未发起），订单已退回待配送，请重新发单或联系顾客' : '',
      ...(platform ? { platformCancelledAt: now() } : {}),
    };
    await tx.collection('shipments').doc(id).update({ data });
    await releaseOrdersOf(tx, s, feeKnown ? fee > 0 : null, platform);
    return { ...s, ...data };
  });
}
/** 运单取消后把仍关联它、未交寄的订单退回待配送（incurred 为 null 时按是否已提交平台推断是否产生配送费）。 */
async function releaseOrdersOf(tx, s, incurredKnown, platform) {
  for (const oid of s.orderIds) {
    const o = await txDoc(tx, 'orders', oid);
    if (!o || o.shipmentId !== s._id || o.shippedAt) continue;
    const incurred =
      incurredKnown === null ? !!(s.submittedAt || o.deliveryCostIncurred || o.deliveryFeeIncurred) : incurredKnown;
    await tx
      .collection('orders')
      .doc(oid)
      .update({
        data: {
          shipmentId: '',
          shipmentBatchId: '',
          fulfillmentLocked: false,
          logisticsStatus: 'cancelled',
          deliveryCostIncurred: incurred,
          deliveryFeeIncurred: incurred,
          expressNo: '',
          expressCompany: '',
          expressCarrier: '',
          courierCancelledAt: platform ? now() : 0,
          logisticsExceptionAt: 0,
        },
      });
  }
}
async function cancelShipment(openid, { id }) {
  await requireAdmin(openid);
  const s = await getDoc('shipments', id);
  if (!s) bad('配送任务不存在');
  if (s.state === 'cancelled') return { ok: true, shipment: publicShipment(s) };
  if (s.leaseUntil > now()) bad('平台请求正在处理，请等待结果后取消');
  if (['in_transit', 'completed'].includes(s.state) || s.handedOverAt) bad('已交寄或配送中的订单请联系平台处理售后');
  for (const oid of s.orderIds)
    if (hasFinancialLock((await getDoc('orders', oid)) || {})) bad('订单正在改单或退款，请稍后处理');
  if (!s.submittedAt) return { ok: true, shipment: publicShipment(await releaseCancelledShipment(id, 0, openid)) };
  if (s.fulfillment === 'express' && !s.waybill) bad('原取号结果还未确认，请先查单，不能当作已取消');
  const config = await configFor(s);
  const lease = crypto.randomBytes(10).toString('hex');
  await txn(async (tx) => {
    const current = await txDoc(tx, 'shipments', id);
    if (!current || current.state === 'cancelled') bad('配送任务已经取消，请刷新');
    if (current.leaseUntil > now()) bad('取消或查单正在处理，请稍后');
    if (current.handedOverAt || ['in_transit', 'completed'].includes(current.state)) bad('配送状态已改变，商品已交寄');
    for (const oid of current.orderIds)
      if (hasFinancialLock((await txDoc(tx, 'orders', oid)) || {})) bad('订单正在改单或退款，请稍后');
    await tx
      .collection('shipments')
      .doc(id)
      .update({
        data: {
          state: 'cancellation_check',
          leaseToken: lease,
          leaseUntil: now() + 60000,
          cancellationRequestedAt: now(),
          error: '取消正在核对，原订单保持锁定',
          updatedAt: now(),
        },
      });
  });
  try {
    let fee = 0;
    if (s.fulfillment === 'express') await kuaidi.cancel(config.kuaidi100, s);
    else {
      const q = await dada.query(config.dada, s);
      if (!q.exists) bad('原跑腿发单结果未确认，暂不能取消');
      if ([3, 4, 6, 9, 10].includes(q.status)) bad('骑手已取货或已完成，请联系平台处理售后');
      // 评审5-订单 P2-1：已过期（7）平台已作废、没有骑手接单，不再发取消请求，按无取消费释放
      if (q.status === DADA_EXPIRED) fee = cancellationFeeOf(q.provider) ?? 0;
      else if (q.status !== 5) fee = (await dada.cancel(config.dada, s)).fee;
      else fee = cancellationFeeOf(q.provider);
    }
    return { ok: true, shipment: publicShipment(await releaseCancelledShipment(id, fee, openid)) };
  } catch (e) {
    await patchShipment(
      id,
      {
        state: 'cancellation_check',
        leaseUntil: 0,
        leaseToken: '',
        error: e.uncertain ? '取消结果未确认，请先在平台核对；原订单继续锁定' : str(e.message, 200),
      },
      lease,
    );
    throw e;
  }
}
async function confirmShipmentCancellation(openid, { id, reason, cancellationFee }) {
  await requireOwner(openid);
  const s = await getDoc('shipments', id);
  if (!s || !['cancellation_check', 'exception', 'reconcile'].includes(s.state))
    bad('只有待核对的配送任务可人工确认取消');
  if (s.leaseUntil > now()) bad('查询正在进行，请稍后确认');
  if (!str(reason, 200)) bad('请填写在平台核对取消结果的说明');
  const fee =
    cancellationFee === undefined || cancellationFee === null || cancellationFee === ''
      ? null
      : Number(cancellationFee);
  const result = await releaseCancelledShipment(id, fee, openid);
  await C('integration_events')
    .doc(idOf('A', id + ':' + now()))
    .set({
      data: {
        kind: 'manual_cancel_confirmation',
        shipmentId: id,
        by: openid,
        reason: str(reason, 200),
        cancellationFee: fee,
        at: now(),
      },
    });
  return { ok: true, shipment: publicShipment(result) };
}
/**
 * 评审4 P2-2：包裹被退回 / 拒签 / 跑腿返回完成后「重新发货」的入口。
 * 只对平台已报异常的运单（快递退签/退回/拒签/疑难/清关异常/停止监控，跑腿返回完成 10）：店员核对包裹已回到店里（或与平台确认作废）后填说明，
 * 同一事务里把运单记为 returned（作废留痕，不删除），关联订单解绑运单、回到待发货（已发货→已付款，清 shippedAt），
 * 记 awaitingReshipAt 与 returnedShipments 历史；保留 logisticsExceptionAt 让首页“运单异常”继续提醒直到重新发货。
 * 之后可正常新建运单，或在订单详情手工补快递单号；新运单签收后照常完成。资金锁期间不处理；重发运费由店里承担，不向顾客追收。
 */
const RETURNABLE_COURIER = [10];
async function returnShipment(openid, { id, reason }) {
  await requireAdmin(openid);
  const note = str(reason, 200);
  if (!note) bad('请填写退回核对说明（例如：包裹已退回店里）');
  const t = now();
  const result = await txn(async (tx) => {
    const s = await txDoc(tx, 'shipments', str(id, 64));
    if (!s) bad('配送任务不存在');
    if (s.state === 'returned') return { shipment: s, orders: [], duplicate: true };
    if (s.state !== 'exception') bad('只有平台报了退回、拒签等异常的运单才能登记退回');
    if (s.fulfillment === 'courier' && !RETURNABLE_COURIER.includes(int(s.providerStatus)))
      bad('骑手还在返回途中，等平台显示返回完成后再登记');
    if (s.leaseUntil > t) bad('平台请求正在处理，请稍后');
    const linked = [];
    for (const oid of s.orderIds) {
      const o = await txDoc(tx, 'orders', oid);
      if (!o || o.shipmentId !== s._id) continue;
      if (hasFinancialLock(o)) bad('订单正在改单或退款，请处理完成后再登记退回');
      linked.push(o);
    }
    const data = {
      state: 'returned',
      stateBeforeReturn: s.state,
      returnedAt: t,
      returnedBy: openid,
      returnReason: note,
      leaseUntil: 0,
      leaseToken: '',
      nextCheckAt: 0,
      error: '包裹已退回，运单已作废；关联订单回到待发货',
      updatedAt: t,
    };
    await tx.collection('shipments').doc(s._id).update({ data });
    for (const o of linked) {
      const history = (Array.isArray(o.returnedShipments) ? o.returnedShipments : []).slice(-9);
      history.push({
        shipmentId: s._id,
        fulfillment: s.fulfillment,
        carrier: s.carrier || '',
        waybill: s.waybill || '',
        state: s.state,
        at: t,
        by: openid,
        reason: note,
      });
      const open = ['paid', 'shipped'].includes(o.status);
      await tx
        .collection('orders')
        .doc(o._id || o.orderNo)
        .update({
          data: {
            shipmentId: '',
            shipmentBatchId: '',
            fulfillmentLocked: false,
            logisticsStatus: 'returned',
            expressNo: '',
            expressCompany: '',
            expressCarrier: '',
            returnedShipments: history,
            reshipCount: int(o.reshipCount) + 1,
            ...(open
              ? {
                  status: 'paid',
                  shippedAt: 0,
                  awaitingReshipAt: t,
                  logisticsExceptionAt: o.logisticsExceptionAt || t,
                  autoCompleteCheckAt: 0,
                }
              : {}),
          },
        });
    }
    return { shipment: { ...s, ...data }, orders: linked.map((o) => o._id || o.orderNo) };
  });
  if (!result.duplicate) {
    await C('integration_events')
      .doc(idOf('R', result.shipment._id + ':' + t))
      .set({
        data: {
          kind: 'shipment_returned',
          shipmentId: result.shipment._id,
          orderIds: result.orders,
          by: openid,
          reason: note,
          at: t,
        },
      });
  }
  return { ok: true, shipment: publicShipment(result.shipment), orderIds: result.orders };
}
const IN_TRANSIT = ['in_transit', 'completed'];
/** 运单状态推进时同步到订单的字段（纯函数）：交寄/签收补齐 shippedAt 与订单状态（有资金锁时只写物流状态，解锁时补齐），异常记首页告警。 */
function transportOrderPatch(s, o, next) {
  const p = {
    logisticsStatus: next,
    ...(s.fulfillment === 'express'
      ? { expressNo: s.waybill, expressCompany: s.carrierName || s.carrier, expressCarrier: s.carrier }
      : {}),
    deliveryCostIncurred: true,
    deliveryFeeIncurred: true,
  };
  if (IN_TRANSIT.includes(next)) {
    p.shippedAt = o.shippedAt || now();
    if (!['refunded', 'cancelled', 'completed'].includes(o.status) && !hasFinancialLock(o))
      p.status = next === 'completed' ? 'completed' : 'shipped';
    if (next === 'completed') p.finishedAt = o.finishedAt || now();
    p.logisticsExceptionAt = 0;
  } else if (next === 'exception')
    p.logisticsExceptionAt = o.logisticsExceptionAt || now(); // P2-1：退签/退回/返回中等，首页告警、不自动确认收货
  else if (next === 'courier_waiting' && s.unknownStatusAt) p.logisticsExceptionAt = 0; // 评审5 P2-1：未知状态恢复成等待骑手
  return p;
}
async function updateTransport(id, next, fields = {}, eventAt = now()) {
  const notifications = [];
  await txn(async (tx) => {
    const s = await txDoc(tx, 'shipments', id);
    if (!s) return;
    if (s.state === 'completed' && next !== 'completed') return;
    if (s.state === 'cancelled' && next !== 'cancelled') return;
    if (s.state === 'returned') return; // 评审4 P2-2：已登记退回作废的旧运单，迟到的轨迹不再改订单
    if (s.lastTransportAt && eventAt < s.lastTransportAt && next !== 'completed') return;
    // RO5：取消待确认期间，轮询/回调只能把它推进到已取货/完成；仍在等骑手或异常时保持“取消待确认”，只更新平台状态。
    if (s.state === 'cancellation_check' && !['in_transit', 'completed'].includes(next)) {
      await tx
        .collection('shipments')
        .doc(id)
        .update({ data: { ...fields, updatedAt: now(), lastTransportAt: Math.max(eventAt, s.lastTransportAt || 0) } });
      return;
    }
    const data = {
      ...fields,
      state: next,
      updatedAt: now(),
      lastTransportAt: Math.max(eventAt, s.lastTransportAt || 0),
    };
    if (['in_transit', 'completed'].includes(next)) data.handedOverAt = s.handedOverAt || now();
    await tx.collection('shipments').doc(id).update({ data });
    for (const oid of s.orderIds) {
      const o = await txDoc(tx, 'orders', oid);
      if (!o || o.shipmentId !== id) continue;
      const p = transportOrderPatch(s, o, next);
      // P2-4：快递首次交寄/签收、跑腿首次骑手取货（in_transit）各通知一次；跑腿直接跳到送达不再补发“已取货”。
      if (IN_TRANSIT.includes(next) && !o.shippedAt && (s.fulfillment === 'express' || next === 'in_transit'))
        notifications.push({ ...o, ...p });
      await tx.collection('orders').doc(oid).update({ data: p });
    }
  });
  await Promise.all(notifications.map((o) => notify.send('shipped', o)));
}
async function markShipmentHandover(openid, { id }) {
  await requireAdmin(openid);
  const s = await getDoc('shipments', id);
  if (
    !s ||
    s.fulfillment !== 'express' ||
    !s.waybill ||
    ['cancelled', 'completed', 'cancellation_check', 'exception'].includes(s.state)
  )
    bad('这笔包裹不能确认交寄');
  for (const oid of s.orderIds) {
    const o = await getDoc('orders', oid);
    assertPaid(o);
    if (!o.readyAt && o.preparationStatus !== 'ready') bad('请先确认包裹商品已经备好');
  }
  await updateTransport(id, 'in_transit', { handoverBy: openid, handoverConfirmedAt: now() });
  return { ok: true, shipment: publicShipment(await getDoc('shipments', id)) };
}
/**
 * 达达查单状态 → 运单状态。
 * 1 待接单、2 待取货、8 指派单、100 骑士到店：等待骑手；3 配送中；4 已完成；5 已取消；9 返回中、10 返回完成：异常；
 * 1000 平台建单失败。6：沿用原有逻辑按“已完成”处理，但现行达达/京东秒送文档未见 6 的定义（社区资料有记为“已完成”的，
 * 来源不确定，评审5-订单 P2-1 未能核实），线上若出现 6 应到平台核对。
 * 7 = 已过期（社区 SDK 与对接资料记为 7，骑手久未接单平台自动作废）：与任意未映射状态一样不能静默等待，见 DADA_EXPIRED。
 */
const DADA_STATES = {
  1: 'courier_waiting',
  2: 'courier_waiting',
  8: 'courier_waiting',
  100: 'courier_waiting',
  3: 'in_transit',
  4: 'completed',
  6: 'completed',
  5: 'cancelled',
  9: 'exception',
  10: 'exception',
  1000: 'not_created',
};
const DADA_EXPIRED = 7;
/**
 * 评审5-订单 P2-1：已过期（7）与无法识别的状态码记运单异常（订单 logisticsExceptionAt，首页“运单异常”告警、不自动确认收货），
 * 运单记 unknownStatusAt 继续按 10 分钟轮询（平台恢复成已知状态时自动回到正常流程）；未知码另写 errors 便于核对。
 * 骑手未取货时店员可直接“取消任务”（已过期不再向平台发取消），订单回到待配送后重新发单。
 */
async function applyUnknownDadaStatus(s, status) {
  const expired = status === DADA_EXPIRED;
  const error = expired
    ? '配送平台显示订单已过期（状态7，骑手久未接单），请取消任务后重新发单或联系顾客'
    : '骑手平台返回无法识别的状态（' + str(status, 20) + '），请到平台核对；未取货可取消任务后重新发单';
  if (!expired && (s.state !== 'exception' || String(s.providerStatus) !== String(status)))
    await logError('dada-status', s._id, new Error('达达未知状态码 ' + str(status, 20)), { status: str(status, 20) });
  await updateTransport(s._id, 'exception', {
    providerStatus: status,
    unknownStatusAt: s.unknownStatusAt || now(),
    error,
  });
  return expired ? 'expired' : 'unknown';
}
async function applyDadaResult(s, r, observedAt) {
  if (!r.exists) return;
  const next = DADA_STATES[r.status];
  if (!next) return applyUnknownDadaStatus(s, r.status);
  // 评审4 P3-10：1000 = 平台创建运单失败，等同“确认未建单”。按 failed + submittedAt=0 处理（与持续查无此单一致），
  // 店员可直接重试发单或取消，不再走“调用正式取消接口必失败 → 店主人工确认”。已交寄/完成的运单不回退。
  if (next === 'not_created') {
    if (s.handedOverAt || ['in_transit', 'completed', 'cancelled', 'returned'].includes(s.state)) return 'ignored';
    await patchShipment(s._id, {
      state: 'failed',
      submittedAt: 0,
      quoteId: '',
      quoteExpiresAt: 0,
      phase: '',
      providerStatus: r.status,
      nextCheckAt: 0,
      error: '平台建单失败（状态1000），确认未发出；可重试重新发单或取消配送',
    });
    return 'not_created';
  }
  if (next === 'cancelled') {
    try {
      await releaseCancelledShipment(s._id, cancellationFeeOf(r.provider), '', { fromPlatform: true });
    } catch (e) {
      // 订单正在改单/退款等暂时不能释放：记下平台已取消让首页告警，下一次查单再释放。
      const message = str('配送平台已取消，但订单暂不能退回待配送：' + e.message, 200);
      await patchShipment(s._id, { platformCancelledAt: s.platformCancelledAt || now(), error: message });
      throw Object.assign(new Error(message), { cause: e });
    }
    return;
  }
  const actualFee =
    Number.isSafeInteger(r.actualFee) && r.actualFee >= 0 ? r.actualFee : (s.actualFee ?? s.quotedFee ?? 0);
  await updateTransport(
    s._id,
    next,
    {
      riderName: r.riderName || '',
      riderPhone: r.riderPhone || '',
      actualFee,
      feeDifference: actualFee - s.totalShipping,
      providerStatus: r.status,
      ...(s.unknownStatusAt ? { unknownStatusAt: 0, error: '' } : {}),
    },
    observedAt,
  );
}
function cancellationFeeOf(provider = {}) {
  const value = provider.deductFee ?? provider.deduct_fee;
  if (value === undefined || value === null || value === '') return null;
  const fee = Number(value);
  if (!Number.isFinite(fee) || fee < 0) bad('平台取消费用无法识别，请店主核对');
  return Math.round(fee * 100);
}
function callbackFields(p) {
  if (typeof p.body === 'string') {
    const body = p.isBase64Encoded ? Buffer.from(p.body, 'base64').toString('utf8') : p.body;
    if (body.length > 1024 * 1024) bad('回调内容过大');
    try {
      return JSON.parse(body);
    } catch (_) {
      return Object.fromEntries(new URLSearchParams(body));
    }
  }
  return p.body && typeof p.body === 'object' ? p.body : p;
}
// 物流回调（评审2 P2-9：按平台拆成三段，逻辑不变）。
async function handleDadaCallback(data) {
  if (!dada.verifyCallback(data)) bad('骑手回调签名不正确', 403);
  const stamp = Number(data.update_time) > 1e12 ? Number(data.update_time) : Number(data.update_time) * 1000;
  if (!Number.isFinite(stamp) || stamp > now() + 5 * 60e3) bad('骑手回调时间不正确', 403);
  const s = await getDoc('shipments', String(data.order_id));
  if (!s || s.fulfillment !== 'courier') bad('骑手回调订单不存在');
  const eventId = idOf('E', 'dada:' + JSON.stringify(data));
  if (await getDoc('integration_events', eventId)) return { ok: true, duplicate: true };
  // RO11：回调签名无密钥，可被伪造放大查单。同一运单30秒内只认证查单一次，其余交给 worker 按 nextCheckAt 尽快复查。
  if (s.lastCallbackQueryAt && now() - s.lastCallbackQueryAt < CALLBACK_QUERY_GAP_MS) {
    await patchShipment(s._id, {
      nextCheckAt: Math.min(int(s.nextCheckAt) || Infinity, s.lastCallbackQueryAt + CALLBACK_QUERY_GAP_MS),
    });
    return { ok: true, throttled: true };
  }
  await patchShipment(s._id, { lastCallbackQueryAt: now() });
  // 达达回调签名没有秘钥，仅校验格式不足以证明来源；必须认证查单确认真实状态。
  const c = await configFor(s),
    r = await dada.query(c.dada, s);
  if (!r.exists) bad('平台暂未查到该订单，请稍后重试');
  await applyDadaResult(s, r, now());
  await C('integration_events')
    .doc(eventId)
    .set({ data: { kind: 'dada_callback', shipmentId: s._id, providerStatus: r.status, at: now() } });
  return { ok: true };
}
/**
 * 快递100 轨迹状态 → 运单状态（P2-1）。只有签收（3 及 3xx 子状态）算完成；ischeck=1 只表示轨迹结束，
 * 退签（4）、退回（6）、拒签（14）、疑难（2）、清关异常（13）一律算异常。在途/揽收/派件/转投/清关（0/1/5/7/8 及子状态，含 10/11/12 待清关/清关中/已清关）算在途。
 */
function kuaidiTransportState(state) {
  const code = String(state == null ? '' : state);
  if (code === '13' || code === '14') return 'exception'; // 评审4 P3-4：13 清关异常、14 拒签不能按首位“1”算揽收/在途
  const head = code.charAt(0);
  if (head === '3') return 'completed';
  return ['0', '1', '5', '7', '8'].includes(head) ? 'in_transit' : 'exception';
}
/** 快递100 物流轨迹推送：运单号与快递公司须一致，按最新一条轨迹时间更新状态。 */
async function applyKuaidiTracking(s, payload) {
  const result = payload.lastResult,
    state = String(result.state);
  if (String(result.nu) !== s.waybill || (result.com && result.com !== s.carrier)) bad('回调运单不一致', 403);
  // 评审4 P3-4：监控中止（abort：长期无轨迹、单号错等）的在途件不再当正常在途，记异常（首页告警、不自动确认收货，可登记退回/重发）。
  const aborted = payload.status === 'abort';
  const next = aborted && kuaidiTransportState(state) === 'in_transit' ? 'exception' : kuaidiTransportState(state);
  const latest = (result.data || [])[0] || {},
    rawTime = latest.ftime || latest.time;
  const stamp = rawTime ? Date.parse(String(rawTime).replace(' ', 'T') + '+08:00') : now();
  const tracking = (result.data || [])
    .slice(0, 20)
    .map((x) => ({ time: String(x.ftime || x.time || ''), context: str(x.context, 300) }));
  await updateTransport(
    s._id,
    next,
    { tracking, monitoringError: aborted ? str(payload.message || '快递100已停止监控', 200) : '' },
    Number.isFinite(stamp) ? stamp : now(),
  );
}
async function handleKuaidiCallback(data) {
  if (typeof data.param !== 'string') bad('回调格式不正确');
  let payload;
  try {
    payload = JSON.parse(data.param);
  } catch (_) {
    bad('回调内容格式不正确');
  }
  const q = data.taskId
    ? { taskId: String(data.taskId) }
    : payload.lastResult && payload.lastResult.nu
      ? { waybill: String(payload.lastResult.nu) }
      : null;
  if (!q) bad('回调缺少任务或快递单号');
  const matches = await C('shipments').where(q).limit(2).get();
  if (matches.data.length !== 1) bad('快递回调任务不存在或无法唯一识别');
  const s = matches.data[0];
  if (s.fulfillment !== 'express' || !kuaidi.verifyCallback(data.param, data.sign, s.callbackSalt))
    bad('快递回调签名不正确', 403);
  // 评审3 P3-4：签名只覆盖 param，所以去重和分支只看 param 的内容，不看未签名的 pushType：
  // 有 lastResult 是物流轨迹；带 status 的是打印结果（只对有打印任务的运单）；其余按异常提醒记录。
  const eventId = idOf('E', 'kuaidi100:' + s._id + ':' + data.param);
  if (await getDoc('integration_events', eventId)) return { result: true, returnCode: '200', message: '已处理' };
  const abortOnly = !payload.lastResult && payload.status === 'abort'; // 评审4 P3-4：轨迹订阅中止（不是打印结果）
  if (abortOnly && s.state === 'in_transit')
    await updateTransport(s._id, 'exception', { monitoringError: str(payload.message || '快递100已停止监控', 200) });
  else if (!payload.lastResult && !abortOnly && s.taskId && payload.status !== undefined) {
    if (String(payload.status) === '200')
      await patchShipment(s._id, { printedAt: now(), state: 'awaiting_pickup', error: '', phase: '' });
    else if (!s.printedAt && s.state !== 'cancelled')
      await patchShipment(s._id, {
        state: 'print_failed',
        error: str(payload.message || '打印未成功，请检查设备后复打', 200),
        phase: '',
      });
  } else if (payload.lastResult) await applyKuaidiTracking(s, payload);
  else await patchShipment(s._id, { monitoringError: str(payload.message || payload, 200) });
  await C('integration_events')
    .doc(eventId)
    .set({ data: { kind: 'kuaidi_callback', shipmentId: s._id, at: now() } });
  return { result: true, returnCode: '200', message: '成功' };
}
async function handleCallback(p) {
  const data = callbackFields(p);
  return data.order_id && data.signature ? handleDadaCallback(data) : handleKuaidiCallback(data);
}
/** 到期待处理：nextCheckAt 缺省或已到。 */
const dueNow = () => _.or([{ nextCheckAt: _.exists(false) }, { nextCheckAt: _.lte(now()) }]);
/**
 * 履约 worker：只取需要推进的运单（取号、打印、查单），快递在途件靠回调不进队列；跑腿在途件单独按 nextCheckAt 轮询并退避。
 * 单轮按时间预算处理，剩余时间不够一个运单最坏耗时就留给下一轮。
 */
async function maintenance({ budgetMs = WORKER_BUDGET_MS } = {}) {
  const start = now();
  const [work, transport, subscribe] = await Promise.all([
    C('shipments')
      .where(_.and([{ state: _.in(WORK_STATES) }, dueNow()]))
      .orderBy('nextCheckAt', 'asc')
      .orderBy('updatedAt', 'asc')
      .limit(20)
      .get(),
    // P2-1：达达“返回中”（9）记为运单异常，仍按较长间隔轮询，直到返回完成（10）或恢复配送。
    C('shipments')
      .where(
        _.and([
          _.or([
            { fulfillment: 'courier', state: _.in(['courier_waiting', 'in_transit', 'cancellation_check']) },
            { fulfillment: 'courier', state: 'exception', providerStatus: DADA_RETURNING },
            // 评审5-订单 P2-1：已过期/未知状态的异常运单也继续轮询，平台恢复已知状态时自动回到正常流程
            { fulfillment: 'courier', state: 'exception', unknownStatusAt: _.gt(0) },
          ]),
          dueNow(),
        ]),
      )
      .orderBy('nextCheckAt', 'asc')
      .orderBy('updatedAt', 'asc')
      .limit(10)
      .get(),
    // 评审6-订单 P2-3：物流订阅重试队列（与取号/打印租约无关，只调订阅接口）
    C('shipments')
      .where(_.and([{ subscribeRetryAt: _.gt(0) }, { subscribeRetryAt: _.lte(now()) }]))
      .orderBy('subscribeRetryAt', 'asc')
      .limit(5)
      .get(),
  ]);
  let processed = 0,
    deferred = 0;
  for (const s of work.data) {
    if (now() - start + WORST_SHIPMENT_MS > budgetMs) {
      deferred++;
      continue;
    }
    if (s.leaseUntil > now()) continue;
    if (await processShipment(s._id)) processed++;
  }
  for (const s of transport.data) {
    if (now() - start + http.TIMEOUT_MS + 2000 > budgetMs) {
      deferred++;
      continue;
    }
    if (s.leaseUntil > now()) continue;
    const failures = int(s.pollFailures);
    try {
      const c = await configFor(s),
        q = await dada.query(c.dada, s);
      if (q.exists) await applyDadaResult(s, q, now());
      else await patchShipment(s._id, { error: '平台暂未查到原配送任务，等待核对' });
      await patchShipment(s._id, {
        nextCheckAt:
          now() +
          (q.exists && (q.status === DADA_RETURNING || !DADA_STATES[q.status]) ? RETURNING_POLL_MS : COURIER_POLL_MS),
        pollFailures: 0,
      });
    } catch (e) {
      await patchShipment(s._id, {
        error: str(e.message, 200),
        pollFailures: failures + 1,
        nextCheckAt: now() + Math.min(COURIER_POLL_MAX_MS, COURIER_POLL_MS * 2 ** Math.min(failures + 1, 4)),
      });
    }
    processed++;
  }
  for (const s of subscribe.data) {
    if (now() - start + http.TIMEOUT_MS + 2000 > budgetMs) {
      deferred++;
      continue;
    }
    if (s.leaseUntil > now()) continue; // 正在取号/打印的运单由 expressStep 自己订阅
    try {
      await subscribeTracking(s._id, (await configFor(s)).kuaidi100);
    } catch (e) {
      await logError('kuaidi-subscribe', s._id, e);
      await patchShipment(s._id, { subscribeRetryAt: now() + SUBSCRIBE_RETRY_MAX_MS }).catch(
        logFail('kuaidi-subscribe-defer', s._id),
      );
    }
    processed++;
  }
  return { processed, deferred };
}

/**
 * O4-P2：后台首页「配送被平台取消」告警：店里没有发起、被配送平台取消且还没重新发单的已付款订单（最多列 10 单），
 * 以及平台已取消但订单暂不能退回待配送的运单。重新发单、退款、完成后自动消失。
 */
async function courierCancelAlert() {
  const [orders, stuck] = await Promise.all([
    C('orders')
      .where({ courierCancelledAt: _.gt(0), status: 'paid' })
      .orderBy('courierCancelledAt', 'desc')
      .limit(10)
      .get(),
    C('shipments')
      .where({ platformCancelledAt: _.gt(0), state: _.neq('cancelled') })
      .count(),
  ]);
  const list = orders.data.filter((o) => !o.shipmentId);
  const courierCancelledOrders = list.map((o) => ({
    _id: o._id || o.orderNo,
    orderNo: o.orderNo,
    at: o.courierCancelledAt,
  }));
  return { courierCancelled: list.length + stuck.total, courierCancelledOrders };
}
/**
 * P2-1：后台首页「运单异常」告警：退签、退回、拒签、疑难、跑腿返回中/返回完成等，订单仍待处理（已付款/已发货）的（最多列 10 单）。
 * 店员联系顾客后重发（新运单清掉标记）、手动完成或退款后自动消失。
 */
async function transportExceptionAlert() {
  const where = { logisticsExceptionAt: _.gt(0), status: _.in(['paid', 'shipped']) };
  const [list, total] = await Promise.all([
    C('orders').where(where).orderBy('logisticsExceptionAt', 'desc').limit(10).get(),
    C('orders').where(where).count(),
  ]);
  const transportExceptionOrders = list.data.map((o) => ({
    _id: o._id || o.orderNo,
    orderNo: o.orderNo,
    fulfillment: o.fulfillment || '',
    at: o.logisticsExceptionAt,
    awaitingReship: !!o.awaitingReshipAt,
  }));
  return { transportException: total.total, transportExceptionOrders };
}
/**
 * 评审6-订单 P2-1：后台首页「运单需处理」：店员点“开始”后其余运单由 fulfillmentWorker 在后台处理，后台出的失败
 * （平台拒单 failed、取号结果未确认 exception、打印失败 print_failed、取消待确认 cancellation_check）、排队/待查单超过
 * 10 分钟没推进、快递100物流订阅连续失败 ≥3 次的运单。只列仍挂着已付款/已发货订单的；已经记了订单“运单异常”
 * （退签、退回、跑腿已过期等，logisticsExceptionAt）的由 transportExceptionAlert 提醒，这里不重复。最多列 10 条。
 */
const ATTENTION_STATES = ['failed', 'exception', 'print_failed', 'cancellation_check'];
const ATTENTION_SCAN = 30;
const STALE_WORK_MS = 10 * 60e3;
function shipmentAttentionReason(s, t) {
  if (ATTENTION_STATES.includes(s.state)) return STATUS_TEXT[s.state];
  if (s.subscribeRetryAt > 0 && int(s.subscribeFails) >= SUBSCRIBE_ALERT_FAILS) return '物流订阅失败';
  if (['queued', 'reconcile'].includes(s.state) && s.updatedAt < t - STALE_WORK_MS)
    return s.state === 'queued' ? '排队超过10分钟' : '待查单超过10分钟';
  return '';
}
async function shipmentAttentionAlert() {
  const t = now();
  const [held, stale, untracked] = await Promise.all([
    C('shipments')
      .where({ state: _.in(ATTENTION_STATES) })
      .orderBy('updatedAt', 'desc')
      .limit(ATTENTION_SCAN)
      .get(),
    C('shipments')
      .where({ state: _.in(['queued', 'reconcile']), updatedAt: _.lt(t - STALE_WORK_MS) })
      .orderBy('updatedAt', 'desc')
      .limit(ATTENTION_SCAN)
      .get(),
    C('shipments')
      .where(_.and([{ subscribeRetryAt: _.gt(0) }, { subscribeFails: _.gte(SUBSCRIBE_ALERT_FAILS) }]))
      .orderBy('subscribeRetryAt', 'asc')
      .limit(ATTENTION_SCAN)
      .get(),
  ]);
  const seen = new Map();
  for (const s of [...held.data, ...stale.data, ...untracked.data]) if (!seen.has(s._id)) seen.set(s._id, s);
  const rows = [];
  for (const s of seen.values()) {
    const reason = shipmentAttentionReason(s, t);
    if (!reason) continue;
    const live = (await Promise.all((s.orderIds || []).map((id) => getDoc('orders', id)))).filter(
      (o) => o && ['paid', 'shipped'].includes(o.status) && o.shipmentId === s._id,
    );
    // 已记“运单异常”的订单由首页运单异常告警提醒（物流订阅失败除外）
    const open = reason === '物流订阅失败' ? live : live.filter((o) => !(o.logisticsExceptionAt > 0));
    if (!open.length) continue;
    rows.push({
      _id: s._id,
      orderId: open[0]._id || open[0].orderNo,
      orderNo: open[0].orderNo || open[0]._id,
      orders: open.length,
      fulfillment: s.fulfillment || '',
      reason,
      error: str(
        s.state === 'failed' || s.state === 'exception' || reason === '物流订阅失败'
          ? s.error || s.monitoringError
          : '',
        60,
      ),
      at: s.updatedAt || 0,
    });
  }
  rows.sort((a, b) => b.at - a.at);
  const truncated = [held, stale, untracked].some((r) => r.data.length >= ATTENTION_SCAN);
  return {
    shipmentAttention: rows.length,
    shipmentAttentionTruncated: truncated,
    shipmentAttentionList: rows.slice(0, 10),
  };
}
/**
 * 评审6-订单 P2-1：fulfillmentWorker 心跳（店主首页，与 api 的 timerOk 并列）。从没跑过且没有待推进/在途的运单时
 * 不报（还没用配送），其余心跳超过 10 分钟即 false。
 */
async function fulfillmentWorkerOk() {
  const h = await workerHealth();
  if (h.ok) return true;
  if (h.lastAt || h.staleQueued) return false;
  const active = await C('shipments')
    .where({ state: _.in([...WORK_STATES, 'courier_waiting']) })
    .count();
  return !active.total;
}

module.exports = {
  shipmentAttentionAlert,
  fulfillmentWorkerOk,
  courierCancelAlert,
  transportExceptionAlert,
  startPreparation,
  readyOrder,
  verificationPreview,
  verifyOrder,
  verificationQrcode,
  extendPickup,
  fulfillmentOrders,
  fulfillmentOptions,
  createShipmentBatch,
  shipmentBatch,
  runShipmentBatch,
  retryShipmentBatch,
  reprintShipment,
  cancelShipment,
  confirmShipmentCancellation,
  markShipmentHandover,
  returnShipment,
  integrationSettings,
  saveIntegrationSettings,
  providerReady,
  availability,
  buildMergeGroups,
  maintenance,
  handleCallback,
  kuaidiTransportState,
};
