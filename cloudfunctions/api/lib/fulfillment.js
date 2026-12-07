const crypto = require('crypto');
const { cloud, C, _, bad, BizError, txn, now, getDoc, getAll, str, int } = require('./common');
const notify = require('./notify');
const kuaidi = require('./integrations/kuaidi100');
const dada = require('./integrations/dada');
const shop = require('../shop.config');

const clone = (x) => JSON.parse(JSON.stringify(x));
const hash = (x) => crypto.createHash('sha256').update(String(x)).digest('hex');
const idOf = (prefix, value) => prefix + hash(value).slice(0, 28);
const text = (x) => str(x, 500).normalize('NFKC').replace(/\s+/g, '');
const fulfillmentOf = (o) => require('./orders').orderShape(o).fulfillment; // 统一以 orders.orderShape 为准
const ordersLib = { stripOrder: (o) => require('./orders').stripOrder(o) };
const sourceOf = (o) => o.source || (o.type === 'group' ? 'group' : 'menu');
const remaining = (o) =>
  (o.items || []).map((i) => ({ ...i, qty: Math.max(0, int(i.qty) - int(i.refundedQty)) })).filter((i) => i.qty > 0);
const hasFinancialLock = (o) =>
  !!(o.financialLock || o.pendingChangeId || o.pendingRefundId || o.changeLock || o.refundLock);
const isMockOrder = (o) => !!(o.mock || o.transactionId === 'MOCK');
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
};

const { requireAdmin, requireOwner } = require('./auth');
async function txDoc(tx, coll, id) {
  try {
    return (await tx.collection(coll).doc(String(id)).get()).data || null;
  } catch (_) {
    return null;
  }
}
function assertPaid(o) {
  if (!o || !['paid', 'shipped'].includes(o.status) || !remaining(o).length) bad('订单未付款、已结束或商品已全部退款');
  if (isMockOrder(o) && !require('./pay').isMock()) bad('模拟付款订单不能用于正式制作、核销或配送');
  if (hasFinancialLock(o)) bad('订单正在改单或退款，请处理完成后再履约');
}
function assertRefundableShipment(o) {
  if (o.shipmentId && !o.shippedAt && !['shipped', 'completed'].includes(o.status)) bad('请先取消配送任务，再退款商品');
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
  const all = await rawSettings();
  const c = kind === 'courier' ? all.dada || {} : all.kuaidi100 || {};
  // 未启用自动打单/自动叫骑手接口时，允许走手动发货/自配送模式；一旦启用则校验完整配置
  if (!c.enabled) return { ready: true, manual: true, reason: '' };
  return configReady(kind, all);
}
function availabilityFrom(c) {
  return {
    courier: { ...configReady('courier', c), ...mockDeliveryInfo('courier', c.dada || {}) },
    express: { ...configReady('express', c), ...mockDeliveryInfo('express', c.kuaidi100 || {}) },
  };
}
async function availability() {
  return availabilityFrom(await rawSettings());
}
async function fulfillmentOptions(openid) {
  await requireAdmin(openid);
  const c = await rawSettings();
  return {
    carriers: ((c.kuaidi100 && c.kuaidi100.carriers) || [])
      .filter((x) => x.code && x.partnerId && x.tempId)
      .map((x) => ({ code: x.code, name: x.name || x.code })),
    availability: availabilityFrom(c),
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
  return { ok: true, order: ordersLib.stripOrder(o) };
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
  return { ok: true, order: ordersLib.stripOrder(o), notified: changed ? await notify.send('ready', o) : false };
}
async function orderForCode(code) {
  const c = str(code, 28);
  if (!/^[A-Za-z0-9_-]{8,28}$/.test(c)) bad('核销码格式不正确');
  const r = await C('orders').where({ verificationCode: c }).limit(2).get();
  if (r.data.length !== 1) bad('核销码不存在或无法唯一识别');
  return r.data[0];
}
async function verificationCheck(o, group) {
  if (group === undefined) group = o.groupId ? await getDoc('groups', o.groupId) : null;
  const f = fulfillmentOf(o);
  const startAt = int(o.pickupStartAt || (group && group.pickupStartAt)),
    endAt = int(o.pickupExtendedUntil || o.pickupEndAt || (group && group.pickupEndAt));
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
  return { order: ordersLib.stripOrder(o), canVerify: !reason, reason, window: { startAt, endAt } };
}
async function verificationPreview(openid, { code }) {
  await requireAdmin(openid);
  return verificationCheck(await orderForCode(code));
}
async function verifyOrder(openid, { code }) {
  await requireAdmin(openid);
  code = str(code, 28);
  const old = await orderForCode(code);
  return txn(async (tx) => {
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
    return { ok: true, order: ordersLib.stripOrder({ ...o, ...data }), verification: v };
  });
}
async function verificationQrcode(openid, { id }) {
  const old = await getDoc('orders', id);
  if (!old) bad('订单不存在');
  if (old.openid !== openid) await requireAdmin(openid);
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
  // 同一核销码只生成一次小程序码并缓存，避免反复请求消耗接口配额和云存储
  const latest = await getDoc('orders', id);
  if (latest && latest.verificationQrFile && latest.verificationQrFor === code)
    return { fileID: latest.verificationQrFile, code, orderId: id };
  const r = await cloud.openapi.wxacode.getUnlimited({
    scene: 'v=' + code,
    page: 'pages/order/order',
    checkPath: false,
    envVersion: shop.QRCODE_ENV,
    width: 600,
    lineColor: { r: 47, g: 42, b: 38 },
  });
  if (!r.buffer) bad('生成核销码失败，请确认小程序已发布');
  const tag = crypto.createHash('sha256').update(String(code)).digest('hex').slice(0, 12);
  const up = await cloud.uploadFile({ cloudPath: 'qrcodes/verify-' + id + '-' + tag + '.png', fileContent: r.buffer });
  await C('orders')
    .doc(id)
    .update({ data: { verificationQrFile: up.fileID, verificationQrFor: code } });
  return { fileID: up.fileID, code, orderId: id };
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
    if (end <= int(o.pickupExtendedUntil || o.pickupEndAt || (group && group.pickupEndAt)))
      bad('请选择晚于原领取截止时间的日期和时间');
    const data = { pickupExtendedUntil: end, pickupExtendedBy: openid, pickupExtendedAt: now() };
    await tx.collection('orders').doc(id).update({ data });
    return { ...o, ...data };
  });
  return { ok: true, order: ordersLib.stripOrder(o) };
}

function publicShipment(s) {
  if (!s) return null;
  const { callbackSalt, integrationVersion, leaseToken, ...out } = s;
  return { ...out, stateText: STATUS_TEXT[s.state] || s.state };
}
async function fulfillmentOrders(openid, { status, groupId } = {}) {
  await requireAdmin(openid);
  const query = { status: _.in(['paid', 'shipped', 'completed']) };
  if (groupId) query.groupId = String(groupId);
  const orders = (await getAll(C('orders').where(query).orderBy('paidAt', 'desc'), 2000)).filter((o) => !o.archived);
  const shipmentQuery = groupId ? C('shipments').where({ groupId: String(groupId) }) : C('shipments');
  const recent = await getAll(shipmentQuery.orderBy('createdAt', 'desc'), 500);
  // 未确认的平台取消单不受最近500条限制，保证店员一定能看到并确认
  const unacked = await getAll(C('shipments').where({ platformCancelled: true, cancelAcknowledged: false }), 200);
  const seen = new Set(recent.map((x) => x._id));
  const shipments = [
    ...unacked.filter((x) => !seen.has(x._id) && (!groupId || x.groupId === String(groupId))),
    ...recent,
  ];
  const batchIds = new Set(shipments.map((s) => s.batchId));
  const batches = (await getAll(C('shipment_batches').orderBy('createdAt', 'desc'), 100)).filter(
    (b) => !groupId || batchIds.has(b._id),
  );
  const list = status ? shipments.filter((s) => s.state === status) : shipments;
  const rawCfg = await rawSettings();
  const a = availabilityFrom(rawCfg);
  const carriers = ((rawCfg.kuaidi100 && rawCfg.kuaidi100.carriers) || [])
    .filter((x) => x.code && x.partnerId && x.tempId)
    .map((x) => ({ code: x.code, name: x.name || x.code }));
  const groups = buildMergeGroups(
    orders.filter((o) => o.status === 'paid' && !o.shipmentId && !hasFinancialLock(o)),
  ).map((g) => ({
    ...g,
    blockedReason:
      g.orders.some(isMockOrder) && !a[g.fulfillment]?.mockOrderReady
        ? a[g.fulfillment]?.mockReason || '模拟订单不能用于正式配送'
        : '',
  }));
  return {
    orders: orders.map(ordersLib.stripOrder),
    groups,
    shipments: list.map(publicShipment),
    batches,
    availability: a,
    carriers,
  };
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
    // 旧配置文档带只读 _id，写入新版本文档前必须剥掉，否则云数据库拒绝写入
    const { _id, ...versionData } = c;
    await C('settings').doc(c.version).set({ data: versionData });
  }
  const orders = await Promise.all(ids.map((id) => getDoc('orders', id)));
  for (const o of orders) {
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
  const groups = buildMergeGroups(orders),
    groupDocs = new Map();
  for (const g of groups)
    if (g.groupId && !groupDocs.has(g.groupId)) groupDocs.set(g.groupId, await getDoc('groups', g.groupId));
  const shipments = groups.map((g) => {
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
  });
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
      for (const id of s.orderIds)
        await tx
          .collection('orders')
          .doc(id)
          .update({
            data: { shipmentId: _id, shipmentBatchId: batchId, fulfillmentLocked: true, logisticsStatus: 'queued' },
          });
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
    if (
      ['in_transit', 'completed', 'cancelled'].includes(s.state) &&
      data.state &&
      !['in_transit', 'completed', 'cancelled', 'exception'].includes(data.state)
    )
      delete data.state;
    if (s.printedAt && data.state === 'printing') data.state = 'awaiting_pickup';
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
      .update({ data: { leaseToken, leaseUntil: now() + 60000, state: 'processing', updatedAt: now() } });
    return { ...s, leaseToken, leaseUntil: now() + 60000 };
  });
}
async function processShipment(id) {
  let s = await claimShipment(id);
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
    if (s.fulfillment === 'express') {
      if (!s.waybill) {
        if (s.submittedAt && now() - s.submittedAt >= 48 * 3600e3)
          throw Object.assign(new Error('超过平台48小时去重窗口，须先向平台核对原单，不能自动重新取号'), {
            manual: true,
          });
        s = await patchShipment(
          id,
          { submittedAt: s.submittedAt || now(), attempts: s.attempts + 1, phase: 'taking_number' },
          lease,
        );
        const result = await kuaidi.create(c, s);
        s = await patchShipment(id, { ...result, state: 'waybill_created', phase: '', error: '' }, lease);
        for (const orderId of s.orderIds)
          await C('orders')
            .doc(orderId)
            .update({
              data: {
                expressNo: s.waybill,
                expressCompany: s.carrierName || s.carrier,
                expressCarrier: s.carrier,
                logisticsStatus: 'waybill_created',
              },
            });
      }
      if (!s.printRequestedAt) {
        s = await patchShipment(
          id,
          { state: 'printing', printRequestedAt: now(), printAttempts: s.printAttempts + 1, phase: 'printing' },
          lease,
        );
        await kuaidi.print(c, s);
        s = await patchShipment(id, { phase: '', error: '', leaseUntil: 0, leaseToken: '' }, lease);
      } else
        s = await patchShipment(
          id,
          { state: s.printedAt ? 'awaiting_pickup' : 'printing', leaseUntil: 0, leaseToken: '' },
          lease,
        );
      if (c.trackingEnabled && !s.subscribedAt) {
        try {
          await kuaidi.subscribe(c, s);
          await patchShipment(id, { subscribedAt: now(), monitoringError: '' });
        } catch (e) {
          await patchShipment(id, { monitoringError: e.message });
        }
      }
    } else {
      if (s.submittedAt) {
        const result = await dada.query(c, s);
        if (!result.exists) {
          await patchShipment(
            id,
            {
              state: 'reconcile',
              error: '前次发单结果未确认，查单暂未找到；继续查证，不重复创建',
              nextCheckAt: now() + 60000,
              leaseUntil: 0,
              leaseToken: '',
            },
            lease,
          );
          return true;
        }
        await applyDadaResult(s, result, now());
        await patchShipment(id, { leaseUntil: 0, leaseToken: '', error: '' }, lease);
        return true;
      }
      if (!s.quoteId || s.quoteExpiresAt <= now()) {
        const q = await dada.quote(c, s);
        s = await patchShipment(id, { quoteId: q.quoteId, quotedFee: q.fee, quoteExpiresAt: q.expiresAt }, lease);
      }
      s = await patchShipment(id, { submittedAt: now(), attempts: s.attempts + 1, phase: 'courier_submit' }, lease);
      await dada.create(c, s);
      await patchShipment(
        id,
        {
          state: 'courier_waiting',
          phase: '',
          courierSubmittedAt: now(),
          actualFee: s.quotedFee,
          feeDifference: s.quotedFee - s.totalShipping,
          error: '',
          leaseUntil: 0,
          leaseToken: '',
        },
        lease,
      );
      for (const orderId of s.orderIds)
        await C('orders')
          .doc(orderId)
          .update({
            data: { logisticsStatus: 'courier_waiting', deliveryCostIncurred: true, deliveryFeeIncurred: true },
          });
    }
    return true;
  } catch (e) {
    const current = await getDoc('shipments', id),
      duringPrint = current && current.phase === 'printing';
    // 平台明确拒绝（有错误码且非“结果不确定”）：不再每分钟自动重试，转失败由店员核对信息后重试
    const definite = e.providerCode !== undefined && !e.uncertain;
    const state = e.manual
      ? 'exception'
      : duringPrint
        ? e.uncertain
          ? 'printing'
          : 'print_failed'
        : current && current.submittedAt && !definite
          ? 'reconcile'
          : 'failed';
    // 跑腿平台明确未受理：重试时重新下单而不是无限查单
    const extra = definite && current && current.phase === 'courier_submit' ? { submittedAt: 0, phase: '' } : {};
    await patchShipment(
      id,
      {
        state,
        error: str(e.message, 200),
        nextCheckAt: state === 'reconcile' ? now() + 60000 : 0,
        leaseUntil: 0,
        leaseToken: '',
        ...extra,
      },
      lease,
    );
    return true;
  }
}
async function runShipmentBatch(openid, { id }) {
  await requireAdmin(openid);
  const b = await getDoc('shipment_batches', id);
  if (!b) bad('发货批次不存在');
  // 店员点“立即处理”时在时间预算内尽量处理整批，而不是每点一次只推进一单。
  const started = now();
  let done = 0;
  for (const sid of b.shipmentIds.slice(0, 100)) {
    if (now() - started >= 25e3 || done >= 10) break;
    if (await processShipment(sid)) done++;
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
    if (!s || s.fulfillment !== 'express' || !s.taskId || s.state === 'cancelled') bad('这张面单不能复打');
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

async function releaseCancelledShipment(id, fee = null, by = '', { platform = false } = {}) {
  return txn(async (tx) => {
    const s = await txDoc(tx, 'shipments', id);
    if (!s) bad('配送任务不存在');
    if (s.state === 'cancelled') return s;
    if (s.handedOverAt || ['in_transit', 'completed'].includes(s.state))
      throw Object.assign(new BizError('配送期间状态已改变，商品已交付，请联系平台处理售后'), { delivered: true });
    const linkedOrders = await Promise.all(s.orderIds.map((oid) => txDoc(tx, 'orders', oid)));
    for (const o of linkedOrders)
      if (o && o.shipmentId === id) {
        if (o.shippedAt || ['shipped', 'completed'].includes(o.status))
          throw Object.assign(new BizError('商品已交寄，请联系平台处理售后'), { delivered: true });
        if (hasFinancialLock(o)) bad('订单正在改单或退款，请稍后处理');
      }
    const feeKnown = fee !== null && Number.isSafeInteger(fee) && fee >= 0;
    if (fee !== null && !feeKnown) bad('取消费用格式不正确');
    const data = {
      state: 'cancelled',
      cancelledAt: now(),
      cancelledBy: by,
      // 平台主动取消（不是店里取消的）：需要店员看到并重新安排配送，确认前一直在后台首页提醒
      platformCancelled: !!platform,
      cancelAcknowledged: !platform,
      cancellationFee: feeKnown ? fee : null,
      cancellationFeeKnown: feeKnown,
      leaseUntil: 0,
      leaseToken: '',
      error: '',
    };
    await tx.collection('shipments').doc(id).update({ data });
    for (const oid of s.orderIds) {
      const o = await txDoc(tx, 'orders', oid);
      if (o && o.shipmentId === id && !o.shippedAt) {
        const incurred = feeKnown ? fee > 0 : !!(s.submittedAt || o.deliveryCostIncurred || o.deliveryFeeIncurred);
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
            },
          });
      }
    }
    return { ...s, ...data };
  });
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
      if (q.status !== 5) fee = (await dada.cancel(config.dada, s)).fee;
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
async function updateTransport(id, next, fields = {}, eventAt = now()) {
  let notifications = [];
  await txn(async (tx) => {
    notifications = []; // 事务冲突重试会整体重跑，先清空，避免同一条发货通知发两次
    const s = await txDoc(tx, 'shipments', id);
    if (!s) return;
    if (s.state === 'completed' && next !== 'completed') return;
    if (s.state === 'cancelled' && next !== 'cancelled') return;
    if (s.lastTransportAt && eventAt < s.lastTransportAt && next !== 'completed') return;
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
      const p = {
        logisticsStatus: next,
        ...(s.fulfillment === 'express'
          ? { expressNo: s.waybill, expressCompany: s.carrierName || s.carrier, expressCarrier: s.carrier }
          : {}),
        deliveryCostIncurred: true,
        deliveryFeeIncurred: true,
      };
      if (['in_transit', 'completed'].includes(next)) {
        p.shippedAt = o.shippedAt || now();
        if (!['refunded', 'cancelled', 'completed'].includes(o.status) && !hasFinancialLock(o))
          p.status = next === 'completed' ? 'completed' : 'shipped';
        if (next === 'completed') p.finishedAt = o.finishedAt || now();
        if (!o.shippedAt && s.fulfillment === 'express') notifications.push({ ...o, ...p });
      }
      await tx.collection('orders').doc(oid).update({ data: p });
    }
  });
  await Promise.all(notifications.map((o) => notify.send('shipped', o)));
}
/**
 * 店主结案：平台在骑手取货后取消（商品已交付，无法自动解锁）。店主与平台核对处理后填写说明结案：
 * 原单视为已交寄（转“已发货”），之后按售后走退款；提醒消除。
 */
async function resolvePlatformCancelException(openid, { id, note }) {
  await requireOwner(openid);
  const memo = str(note, 200);
  if (!memo) bad('请填写与平台核对处理的说明');
  await txn(async (tx) => {
    const s = await txDoc(tx, 'shipments', id);
    if (!s || !s.platformCancelled || s.state !== 'exception') bad('这单不是待结案的平台取消异常');
    await tx
      .collection('shipments')
      .doc(String(id))
      .update({
        data: { cancelAcknowledged: true, resolvedBy: openid, resolvedAt: now(), resolution: memo, updatedAt: now() },
      });
    for (const oid of s.orderIds) {
      const o = await txDoc(tx, 'orders', oid);
      if (o && o.shipmentId === id && o.status === 'paid' && !hasFinancialLock(o))
        await tx
          .collection('orders')
          .doc(oid)
          .update({ data: { status: 'shipped', shippedAt: o.shippedAt || now() } });
    }
  });
  return { ok: true };
}
/** 店员确认已看到平台取消（已重新安排配送或已联系顾客），不再在首页提醒 */
async function acknowledgeShipmentCancel(openid, { id }) {
  await requireAdmin(openid);
  const s = await getDoc('shipments', id);
  if (!s || !s.platformCancelled) bad('这单不是平台取消的配送');
  if (s.state !== 'cancelled') bad('商品已交给骑手，请先联系平台处理并由店主确认取消');
  await C('shipments')
    .doc(String(id))
    .update({ data: { cancelAcknowledged: true, cancelAcknowledgedBy: openid, cancelAcknowledgedAt: now() } });
  return { ok: true };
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
async function applyDadaResult(s, r, observedAt) {
  if (!r.exists) return;
  const states = {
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
    1000: 'exception',
  };
  const next = states[r.status];
  if (!next) throw Object.assign(new Error('骑手平台状态无法识别，请核对'), { uncertain: true });
  if (next === 'cancelled') {
    // 店里没发起取消、平台却取消了（如无骑手接单）：标记平台取消并提醒店员；
    // 若商品已交给骑手无法自动解锁，转异常让店员联系平台处理
    const byShop = s.state === 'cancellation_check' || !!s.cancellationRequestedAt;
    try {
      await releaseCancelledShipment(s._id, cancellationFeeOf(r.provider), byShop ? '' : 'platform', {
        platform: !byShop,
      });
    } catch (e) {
      // 只有“商品已交付、无法自动解锁”才转异常；事务冲突、退款/改单临时锁等留给下一轮巡检重试
      if (!e.delivered) throw e;
      await C('shipments')
        .doc(s._id)
        .update({
          data: {
            state: 'exception',
            platformCancelled: true,
            cancelAcknowledged: false,
            error: str('骑手平台已取消配送：' + e.message, 200),
            updatedAt: now(),
          },
        });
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
async function handleCallback(p) {
  const data = callbackFields(p);
  if (data.order_id && data.signature) {
    if (!dada.verifyCallback(data)) bad('骑手回调签名不正确', 403);
    const stamp = Number(data.update_time) > 1e12 ? Number(data.update_time) : Number(data.update_time) * 1000;
    if (!Number.isFinite(stamp) || stamp > now() + 5 * 60e3) bad('骑手回调时间不正确', 403);
    const s = await getDoc('shipments', String(data.order_id));
    if (!s || s.fulfillment !== 'courier') bad('骑手回调订单不存在');
    const eventId = idOf('E', 'dada:' + JSON.stringify(data));
    if (await getDoc('integration_events', eventId)) return { status: 'ok', ok: true, duplicate: true };
    // 达达回调签名没有秘钥，仅校验格式不足以证明来源；必须认证查单确认真实状态。
    const c = await configFor(s),
      r = await dada.query(c.dada, s);
    if (!r.exists) bad('平台暂未查到该订单，请稍后重试');
    await applyDadaResult(s, r, now());
    await C('integration_events')
      .doc(eventId)
      .set({ data: { kind: 'dada_callback', shipmentId: s._id, providerStatus: r.status, at: now() } });
    return { status: 'ok', ok: true };
  }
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
  const eventId = idOf('E', 'kuaidi100:' + s._id + ':' + data.param + ':' + (data.pushType || 'tracking'));
  if (await getDoc('integration_events', eventId)) return { result: true, returnCode: '200', message: '已处理' };
  if (data.taskId && data.pushType === 'printStatus') {
    if (String(payload.status) === '200')
      await patchShipment(s._id, { printedAt: now(), state: 'awaiting_pickup', error: '', phase: '' });
    else if (!s.printedAt && s.state !== 'cancelled')
      await patchShipment(s._id, {
        state: 'print_failed',
        error: str(payload.message || '打印未成功，请检查设备后复打', 200),
        phase: '',
      });
  } else if (payload.lastResult) {
    const result = payload.lastResult,
      state = String(result.state);
    if (String(result.nu) !== s.waybill || (result.com && result.com !== s.carrier)) bad('回调运单不一致', 403);
    const next =
      String(result.ischeck) === '1' || state === '3'
        ? 'completed'
        : ['0', '1', '5', '7'].includes(state)
          ? 'in_transit'
          : 'exception';
    const latest = (result.data || [])[0] || {},
      rawTime = latest.ftime || latest.time;
    const stamp = rawTime ? Date.parse(String(rawTime).replace(' ', 'T') + '+08:00') : now();
    await updateTransport(
      s._id,
      next,
      {
        tracking: (result.data || [])
          .slice(0, 20)
          .map((x) => ({ time: String(x.ftime || x.time || ''), context: str(x.context, 300) })),
        monitoringError: payload.status === 'abort' ? str(payload.message, 200) : '',
      },
      Number.isFinite(stamp) ? stamp : now(),
    );
  } else if (data.pushType === 'exception')
    await patchShipment(s._id, { monitoringError: str(payload.message || payload, 200) });
  await C('integration_events')
    .doc(eventId)
    .set({ data: { kind: 'kuaidi_callback', shipmentId: s._id, at: now() } });
  return { result: true, returnCode: '200', message: '成功' };
}
// 云函数最长60秒：单轮按时间预算处理，留足余量写回状态。
const WORK_BUDGET_MS = 35e3,
  WORK_MAX = 20;
async function maintenance() {
  const started = now();
  let processed = 0;
  const left = () => now() - started < WORK_BUDGET_MS && processed < WORK_MAX;
  // 先处理需要推进的发单任务；在途快递单只等回调，不能占住批次把新任务“饿死”。
  const work = await getAll(
    C('shipments')
      .where({ state: _.in(['queued', 'processing', 'reconcile', 'waybill_created']) })
      .orderBy('updatedAt', 'asc'),
    100,
  );
  for (const s of work) {
    if (!left()) break;
    if (s.leaseUntil > now() || (s.state === 'reconcile' && s.nextCheckAt > now())) continue;
    if (await processShipment(s._id)) processed++;
  }
  // 再用剩余预算巡检跑腿单（达达回调需认证查单，没开通回调时靠巡检推进）。
  if (left()) {
    const courier = await getAll(
      C('shipments')
        .where({ fulfillment: 'courier', state: _.in(['courier_waiting', 'in_transit', 'cancellation_check']) })
        .orderBy('updatedAt', 'asc'),
      100,
    );
    for (const s of courier) {
      if (!left()) break;
      if (s.leaseUntil > now()) continue;
      try {
        const c = await configFor(s),
          q = await dada.query(c.dada, s);
        if (q.exists) await applyDadaResult(s, q, now());
        else await patchShipment(s._id, { error: '平台暂未查到原配送任务，等待核对' });
      } catch (e) {
        await patchShipment(s._id, { error: str(e.message, 200), updatedAt: now() });
      }
      processed++;
    }
  }
  return { processed };
}

module.exports = {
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
  acknowledgeShipmentCancel,
  resolvePlatformCancelException,
  integrationSettings,
  saveIntegrationSettings,
  providerReady,
  availability,
  buildMergeGroups,
  assertRefundableShipment,
  maintenance,
  handleCallback,
};
