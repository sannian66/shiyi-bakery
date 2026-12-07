// 十一的面包 · 业务云函数入口
// 小程序端统一调用：wx.cloud.callFunction({ name: 'api', data: { action, ...params } })
const {
  cloud,
  C,
  now,
  txn,
  getDoc,
  ensureCollections,
  BizError,
  getSettings,
  budget,
  signCloudUrls,
  signUrlMap,
  restoreCloudUrls,
} = require('./lib/common');
const catalog = require('./lib/catalog');
const orders = require('./lib/orders');
const admin = require('./lib/admin');
const finance = () => require('./lib/finance');
const changes = () => require('./lib/changes');
const fulfillment = () => require('./lib/fulfillment');
const labelPrinting = () => require('./lib/label-printing');

// 顾客可调用（无需管理员）
const PUBLIC = {
  login: (p, u) => admin.login(u),
  joinAdmin: (p, u) => admin.joinAdmin(u, p),
  settings: () => getSettings(),
  home: () => catalog.home(),
  menu: (p) => catalog.menu(p),
  groups: () => catalog.groupList(),
  group: (p) => catalog.groupDetail(p),
  table: (p) => catalog.tableInfo(p),
  createOrder: (p, u) => orders.createOrder(u, p),
  deliveryQuote: (p, u) => orders.quoteSend(u, p),
  checkoutQuote: (p, u) => orders.checkoutQuote(u, p),
  payOrder: (p, u, ctx) => orders.payOrder(u, p, ctx),
  confirmPay: (p, u) => orders.confirmPay(u, p),
  cancelOrder: (p, u) => orders.cancelOrder(u, p),
  confirmReceive: (p, u) => orders.confirmReceive(u, p),
  myOrders: (p, u) => orders.myOrders(u, p),
  order: (p, u) => orders.orderDetail(u, p),
  wallet: (p, u) => finance().wallet(u, p),
  createTopup: (p, u) => finance().createTopup(u, p),
  payTopup: (p, u, ctx) => finance().payTopup(u, p, ctx),
  confirmTopup: (p, u) => finance().confirmTopup(u, p),
  payChange: (p, u, ctx) => changes().payChange(u, p, ctx),
  confirmChange: (p, u) => changes().confirmChange(u, p),
  verificationQrcode: (p, u) => fulfillment().verificationQrcode(u, p),
};

// 顾客侧需要把 cloud:// 换成临时 HTTPS 链接的只读接口（免费体验版云存储未公开读时顾客也能看图）
const SIGNED_PUBLIC_ACTIONS = new Set([
  'login',
  'settings',
  'home',
  'menu',
  'groups',
  'group',
  'myOrders',
  'order',
  'verificationQrcode',
]);
// 后台写入图片配置的接口：若意外收到临时 HTTPS 链接，先还原为原始永久 cloud:// ID
const RESTORE_CLOUD_URL_ACTIONS = new Set(['saveSettings', 'saveProduct', 'saveGroup']);
const ADMIN = {
  createLabelPrinterPair: (p, u) => labelPrinting().createLabelPrinterPair(u, p),
  labelPrinterSettings: (p, u) => labelPrinting().labelPrintJobs(u, p),
  labelPrintJobs: (p, u) => labelPrinting().labelPrintJobs(u, p),
  createLabelPrintJob: (p, u) => labelPrinting().createLabelPrintJob(u, p),
  cancelLabelPrintJob: (p, u) => labelPrinting().cancelLabelPrintJob(u, p),
  revokeLabelPrinter: (p, u) => labelPrinting().revokeLabelPrinter(u, p),
  dashboard: () => admin.dashboard(),
  stats: (p) => admin.stats(p),
  products: () => catalog.adminProducts(),
  saveProduct: (p) => catalog.saveProduct(p),
  deleteProduct: (p) => catalog.deleteProduct(p),
  restock: () => catalog.restock(),
  saveCategory: (p) => catalog.saveCategory(p),
  deleteCategory: (p) => catalog.deleteCategory(p),
  tables: () => catalog.tables(),
  // 开发版/体验版测试用选桌：仅店员可用，防止正式版顾客不在店内也能拿到桌号下堂食单
  tableList: () => catalog.tables().then((l) => l.map((t) => ({ _id: t._id, name: t.name }))),
  saveTable: (p) => catalog.saveTable(p),
  deleteTable: (p) => catalog.deleteTable(p),
  tableQrcode: (p) => admin.tableQrcode(p),
  adminGroups: () => catalog.adminGroups(),
  saveGroup: (p) => catalog.saveGroup(p),
  closeGroup: (p) => catalog.closeGroup(p),
  groupSummary: (p) => admin.groupSummary(p),
  adminOrders: (p) => admin.adminOrders(p),
  adminOrder: (p) => admin.adminOrder(p),
  serveOrder: (p, u) => admin.serveOrder(p, u),
  readyOrder: (p, u) => fulfillment().readyOrder(u, p),
  shipOrder: (p) => admin.shipOrder(p),
  completeOrder: (p, u) => admin.completeOrder(p, u),
  refundOrder: (p, u) => finance().refundOrder(u, p),
  deleteOrder: (p) => admin.deleteOrder(p),
  restoreOrder: (p) => admin.restoreOrder(p),
  saveSettings: (p, u) => admin.saveSettings(p, u),
  previewOrderChange: (p, u) => changes().previewOrderChange(u, p),
  createOrderChange: (p, u) => changes().createOrderChange(u, p),
  cancelOrderChange: (p, u) => changes().cancelOrderChange(u, p),
  returnRefundStock: (p, u) => finance().returnRefundStock(u, p),
  confirmManualRefund: (p, u) => finance().confirmManualRefund(u, p),
  financeAlerts: (p, u) => finance().financeAlerts(u),
  resolvePaymentAlerts: (p, u) => finance().resolvePaymentAlerts(u, p),
  refundMergedShipping: (p, u) => finance().refundMergedShipping(u, p),
  shippingRefundBatch: (p, u) => finance().shippingRefundBatch(u, p),
  financeLedger: (p, u) => finance().financeLedger(u, p),
  memberAccounts: (p, u) => finance().memberAccounts(u, p),
  signUrls: (p) => signUrlMap(Array.isArray(p.fileIds) ? p.fileIds.slice(0, 100) : []),
  refundTopup: (p, u) => finance().refundTopup(u, p),
  adjustBalance: (p, u) => finance().adjustBalance(u, p),
  walletReconcile: (p, u) => finance().walletReconcile(u, p),
  startPreparation: (p, u) => fulfillment().startPreparation(u, p),
  verifyOrder: (p, u) => fulfillment().verifyOrder(u, p),
  verificationPreview: (p, u) => fulfillment().verificationPreview(u, p),
  extendPickup: (p, u) => fulfillment().extendPickup(u, p),
  fulfillmentOrders: (p, u) => fulfillment().fulfillmentOrders(u, p),
  fulfillmentOptions: (p, u) => fulfillment().fulfillmentOptions(u, p),
  createShipmentBatch: (p, u) => fulfillment().createShipmentBatch(u, p),
  shipmentBatch: (p, u) => fulfillment().shipmentBatch(u, p),
  runShipmentBatch: (p, u) => fulfillment().runShipmentBatch(u, p),
  retryShipmentBatch: (p, u) => fulfillment().retryShipmentBatch(u, p),
  reprintShipment: (p, u) => fulfillment().reprintShipment(u, p),
  cancelShipment: (p, u) => fulfillment().cancelShipment(u, p),
  markShipmentHandover: (p, u) => fulfillment().markShipmentHandover(u, p),
  acknowledgeShipmentCancel: (p, u) => fulfillment().acknowledgeShipmentCancel(u, p),
  resolvePlatformCancelException: (p, u) => fulfillment().resolvePlatformCancelException(u, p),
  confirmShipmentCancellation: (p, u) => fulfillment().confirmShipmentCancellation(u, p),
  integrationSettings: (p, u) => fulfillment().integrationSettings(u),
  saveIntegrationSettings: (p, u) => fulfillment().saveIntegrationSettings(u, p),
  checkIntegration: async (p, u) => {
    await require('./lib/auth').requireOwner(u);
    return fulfillment().availability();
  },
  staff: (p, u) => admin.staff(u),
  removeStaff: (p, u) => admin.removeStaff(u, p),
  renameStaff: (p, u) => admin.renameStaff(u, p),
  // 下面三个只有店主能用（函数里面会再检查一次）
  transferOwner: (p, u) => admin.transferOwner(u, p),
  inviteInfo: (p, u) => admin.inviteInfo(u),
  setInviteCode: (p, u) => admin.setInviteCode(u, p),
};

/**
 * 顺手做一次后台维护：取消超时未付款的订单、到点自动补货（各做各的，一个出错不连累另一个）。
 * 触发器在跑时用不着它（有 10 分钟内的心跳就跳过）；触发器没上传时，店主/店员打开管理页就顺带做一次，
 * 这样不传触发器也能自动补货、释放超时订单的库存。2 分钟最多做一次，不影响速度。
 */
async function lazyMaintenance() {
  const [beat, last] = await Promise.all([getDoc('counters', 'timer'), getDoc('counters', 'maintenance')]);
  if (beat && beat.at > now() - 25 * 60e3) return; // 定时触发器在跑（每10分钟一次，25分钟内都算正常），交给它
  if (last && last.at > now() - 2 * 60e3) return; // 刚做过
  // 事务内抢占：多个店员同时打开后台时只有一个请求执行维护
  const claimed = await txn(async (tx) => {
    const cur = (
      await tx
        .collection('counters')
        .doc('maintenance')
        .get()
        .catch(() => ({}))
    ).data;
    if (cur && cur.at > now() - 2 * 60e3) return false;
    await tx
      .collection('counters')
      .doc('maintenance')
      .set({ data: { at: now() } });
    return true;
  }).catch(() => false);
  if (!claimed) return;
  // 兜底维护排在店员请求之前同步执行，只给少量时间，避免拖慢或拖垮后台操作
  const hasTime = budget(8e3);
  try {
    await changes().maintenance(hasTime);
  } catch (e) {
    console.error('lazy changes', e.message);
  }
  try {
    if (hasTime()) await orders.expireJob(hasTime);
  } catch (e) {
    console.error('lazy expire', e);
  }
  try {
    if (hasTime()) await catalog.autoRestock();
  } catch (e) {
    console.error('lazy restock', e);
  }
  try {
    if (hasTime()) await finance().maintenance(hasTime);
  } catch (e) {
    console.error('lazy finance', e.message);
  }
}

/** 定时任务（每 2 分钟一次）：取消超时未付款的订单、到点自动补货。各做各的，一个出错不连累另一个 */
async function timerJob({ source = '', eventType = '' } = {}) {
  const out = { cancelled: 0, autoCompleted: 0, restocked: null };
  // 心跳最先写（就一次写）：店铺管理首页靠它判断定时任务有没有在运行。
  // 云函数默认只给 3 秒，建表检查之类的慢活儿放到后面，别耽误心跳
  try {
    await C('counters')
      .doc('timer')
      .set({
        data: {
          at: now(),
          source: typeof source === 'string' ? source.slice(0, 128) : '',
          eventType: typeof eventType === 'string' ? eventType.slice(0, 64) : '',
        },
      });
  } catch (e) {
    console.error('timer heartbeat', e);
  }
  // 云函数最长60秒：整轮按时间预算执行，到点停手，剩余的下一轮（2分钟后）接着做；
  // 改单撤销有15分钟时限且开销小，放在最前面，避免被慢任务挤掉。
  const hasTime = budget(45e3);
  try {
    out.changes = await changes().maintenance(hasTime);
  } catch (e) {
    console.error('changes maintenance', e.message);
  }
  try {
    if (hasTime()) Object.assign(out, await orders.expireJob(hasTime));
  } catch (e) {
    console.error('expireJob', e);
  }
  try {
    if (hasTime()) out.restocked = await catalog.autoRestock();
  } catch (e) {
    console.error('autoRestock', e);
  }
  try {
    if (hasTime()) out.finance = await finance().maintenance(hasTime);
  } catch (e) {
    console.error('finance maintenance', e.message);
  }
  out.timeLeft = hasTime();
  return out;
}

async function recordTimerDiagnostic(event, ctx) {
  const source = typeof ctx.SOURCE === 'string' ? ctx.SOURCE.slice(0, 128) : '';
  // SOURCE 来自平台上下文；不能仅凭顾客传入 Type=Timer 就写诊断记录。
  if (ctx.OPENID && source.split(',')[0] !== 'wx_trigger') return;
  // 打印轮询和支付/物流回调不写定时诊断，避免每分钟白写库并覆盖定时诊断记录
  if (event && ['__labelPrinterBridge', '__payNotify', '__logisticsNotify'].includes(event.action)) return;
  try {
    const objectEvent = event !== null && typeof event === 'object';
    const type = objectEvent ? event.Type : undefined;
    const eventType = typeof type === 'string' ? type.slice(0, 64) : type === undefined ? '' : typeof type;
    const eventKeys = objectEvent
      ? ['Type', 'type', 'TriggerName', 'Time', 'Message', 'action', 'data', 'body', 'event', 'payload'].filter((key) =>
          Object.prototype.hasOwnProperty.call(event, key),
        )
      : [];
    await C('counters')
      .doc('timer-diagnostic-api')
      .set({
        data: {
          at: now(),
          source,
          eventType,
          eventKind: event === null ? 'null' : Array.isArray(event) ? 'array' : typeof event,
          hasOpenid: !!ctx.OPENID,
          eventKeys,
        },
      });
  } catch (_) {
    console.error('timer diagnostic api write failed');
  }
}

exports.main = async (event, context) => {
  const ctx = cloud.getWXContext();
  await recordTimerDiagnostic(event, ctx);
  const openid = ctx.OPENID;
  if (event && event.action === '__labelPrinterBridge') {
    if (openid) return { ok: false, code: 403, msg: '仅允许已配对的打印电脑' };
    try {
      await ensureCollections();
      return { ok: true, data: await labelPrinting().bridge(event.request || {}, event.clientIp) };
    } catch (e) {
      return { ok: false, code: e.code || 500, msg: e.code ? e.message : '打印服务暂时不可用' };
    }
  }
  const trustedTimerSource = typeof ctx.SOURCE === 'string' && ctx.SOURCE.split(',')[0] === 'wx_trigger';
  if (event && (event.Type === 'Timer' || (event.Type === 'timer' && trustedTimerSource))) {
    if (openid) return { ok: false, code: 403, msg: '定时维护只能由云端触发' };
    return timerJob({ source: ctx.SOURCE, eventType: event.Type });
  }

  // 支付回调转发（来自 payNotify 云函数，云函数互调时没有 OPENID）
  if (event && event.action === '__payNotify') {
    if (openid) return { ok: false, msg: 'forbidden' };
    const orderNo = String(event.orderNo || '').slice(0, 64);
    try {
      const r = await orders.verifyAndMarkPaid(orderNo);
      if (r && r.ok)
        await C('payment_alerts')
          .doc('A' + orderNo)
          .update({ data: { resolved: true, resolvedAt: now() } })
          .catch(() => {});
      return r;
    } catch (e) {
      // 金额/付款人不一致或入账失败：留档供店主在后台首页看到，同时让微信重试
      console.error('payNotify', orderNo, e && e.message);
      try {
        await ensureCollections();
        await C('payment_alerts')
          .doc('A' + orderNo)
          .set({
            data: { paymentNo: orderNo, msg: String((e && e.message) || e).slice(0, 200), at: now(), resolved: false },
          });
      } catch (_) {}
      return { ok: false, msg: 'retry' };
    }
  }
  if (event && ['__logisticsNotify', '__fulfillmentWorker'].includes(event.action)) {
    if (openid) return { ok: false, code: 403, msg: '仅允许云端回调' };
    try {
      await ensureCollections();
      const data =
        event.action === '__logisticsNotify'
          ? await fulfillment().handleCallback(event)
          : await fulfillment().maintenance();
      return { ok: true, data };
    } catch (e) {
      return { ok: false, code: e.code || 500, msg: e.code ? e.message : '履约任务处理失败' };
    }
  }
  const { action, ...params } = event || {};
  try {
    if (!openid) throw new BizError('请在小程序内访问', 401);
    await ensureCollections();
    let fn = PUBLIC[action];
    if (!fn && ADMIN[action]) {
      if (!(await require('./lib/auth').isAdmin(openid))) throw new BizError('没有管理权限', 403);
      fn = ADMIN[action];
      await lazyMaintenance(); // 店员打开管理页时顺带处理（触发器没上传时的兜底）
    }
    if (!fn) throw new BizError('未知操作：' + action, 404);
    const input = RESTORE_CLOUD_URL_ACTIONS.has(action) ? restoreCloudUrls(params) : params;
    let data = await fn(input, openid, ctx);
    if ((SIGNED_PUBLIC_ACTIONS.has(action) && !(action === 'settings' && params.raw)) || action === 'saveSettings') {
      data = await signCloudUrls(data);
    }
    return { ok: true, data };
  } catch (e) {
    if (e instanceof BizError || e.code === 400 || e.code === 401 || e.code === 403 || e.code === 404) {
      return { ok: false, code: e.code || 400, msg: e.message };
    }
    console.error(action, e);
    return { ok: false, code: 500, msg: '服务开小差了，请稍后再试' };
  }
};
