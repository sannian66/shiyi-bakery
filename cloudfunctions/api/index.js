// 十一的面包 · 业务云函数入口
// 小程序端统一调用：wx.cloud.callFunction({ name: 'api', data: { action, ...params } })
const {
  cloud,
  C,
  now,
  txn,
  getDoc,
  txGet,
  ensureCollections,
  BizError,
  getSettings,
  logError,
} = require('./lib/common');
const catalog = require('./lib/catalog');
const orders = require('./lib/orders');
const admin = require('./lib/admin');
const auth = require('./lib/auth');
const finance = () => require('./lib/finance');
const changes = () => require('./lib/changes');
const fulfillment = () => require('./lib/fulfillment');
const labelPrinting = () => require('./lib/label-printing');
const media = () => require('./lib/media');
const paymentIssues = () => require('./lib/payment-issues');
const changeResolve = () => require('./lib/change-resolve');
const fundsNotify = () => require('./lib/funds-notify');

// 分发表只认自有属性（评审3 P2-1）：无原型对象 + 冻结，constructor / toString / __proto__ 等原型链键一律当未知操作。
const routeTable = (routes) => Object.freeze(Object.assign(Object.create(null), routes));
const own = (table, key) => typeof key === 'string' && Object.prototype.hasOwnProperty.call(table, key);

// 顾客可调用（无需管理员）
const PUBLIC = routeTable({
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
  confirmChange: (p, u) => changes().confirmChange(u, p).then(orders.customerChange), // 评审4 P3-5：顾客侧白名单
  verificationQrcode: (p, u) => fulfillment().verificationQrcode(u, p),
});

// 仅管理员
const ADMIN = routeTable({
  createLabelPrinterPair: (p, u) => labelPrinting().createLabelPrinterPair(u, p),
  labelPrintJobs: (p, u) => labelPrinting().labelPrintJobs(u, p),
  createLabelPrintJob: (p, u) => labelPrinting().createLabelPrintJob(u, p),
  cancelLabelPrintJob: (p, u) => labelPrinting().cancelLabelPrintJob(u, p),
  revokeLabelPrinter: (p, u) => labelPrinting().revokeLabelPrinter(u, p),
  dashboard: (p, u) => admin.dashboard(u),
  stats: (p) => admin.stats(p),
  products: () => catalog.adminProducts(),
  uploadImage: (p, u) => media().uploadImage(u, p), // 评审3 P2-4：图片经云函数校验店员身份后代传，客户端存储不可写
  saveProduct: (p, u) => catalog.saveProduct(p, u),
  adjustProductStock: (p, u) => catalog.adjustProductStock(p, u),
  deleteProduct: (p, u) => catalog.deleteProduct(p, u),
  restock: () => catalog.restock(),
  saveCategory: (p) => catalog.saveCategory(p),
  deleteCategory: (p) => catalog.deleteCategory(p),
  tables: () => catalog.tables(),
  tableList: () => catalog.tables().then((l) => l.map((t) => ({ _id: t._id, name: t.name }))), // 测试选桌仅店员可用；顾客只能凭扫码桌码解析单桌
  saveTable: (p) => catalog.saveTable(p),
  deleteTable: (p) => catalog.deleteTable(p),
  tableQrcode: (p) => admin.tableQrcode(p),
  adminGroups: (p) => catalog.adminGroups(p),
  saveGroup: (p) => catalog.saveGroup(p),
  closeGroup: (p) => catalog.closeGroup(p),
  groupSummary: (p) => admin.groupSummary(p),
  adminOrders: (p) => admin.adminOrders(p),
  adminOrder: (p) => admin.adminOrder(p),
  serveOrder: (p, u) => admin.serveOrder(p, u),
  readyOrder: (p, u) => fulfillment().readyOrder(u, p),
  shipOrder: (p, u) => admin.shipOrder(p, u),
  completeOrder: (p, u) => admin.completeOrder(p, u),
  refundOrder: (p, u) => finance().refundOrder(u, p),
  deleteOrder: (p, u) => admin.deleteOrder(p, u),
  restoreOrder: (p, u) => admin.restoreOrder(p, u),
  saveSettings: (p, u) => admin.saveSettings(p, u),
  previewOrderChange: (p, u) => changes().previewOrderChange(u, p),
  createOrderChange: (p, u) => changes().createOrderChange(u, p),
  cancelOrderChange: (p, u) => changes().cancelOrderChange(u, p),
  returnRefundStock: (p, u) => finance().returnRefundStock(u, p),
  refundMergedShipping: (p, u) => finance().refundMergedShipping(u, p),
  shippingRefundBatch: (p, u) => finance().shippingRefundBatch(u, p),
  financeLedger: (p, u) => finance().financeLedger(u, p),
  memberAccounts: (p, u) =>
    finance()
      .financeLedger(u, p)
      .then(({ users, topups }) => ({ users, topups })),
  refundTopup: (p, u) => finance().refundTopup(u, p),
  adjustBalance: (p, u) => finance().adjustBalance(u, p),
  walletReconcile: (p, u) => finance().walletReconcile(u, p),
  // 退款结案（重试 / 线下已退 / 撤销）、逐笔资金核对、资金告警：函数里 requireOwner；待处理退款列表店员可看。
  resolveRefund: (p, u) => finance().resolveRefund(u, p),
  refundIssues: (p, u) => finance().refundIssues(u, p),
  // 评审5 P2-2：结案后微信仍成功（已自动补记）由店主核对后结案（函数内 requireOwner）
  resolveOrphanRefund: (p, u) => finance().resolveOrphanRefund(u, p),
  fundsReconcile: (p, u) => finance().fundsReconcile(u, p),
  wechatBillReconcile: (p, u) => finance().wechatBillReconcile(u, p), // 微信对账单逐笔核对（店主，函数内 requireOwner）
  fundsAlerts: async (p, u) => {
    await auth.requireOwner(u);
    return { ...(await finance().fundsAlerts()), push: await fundsNotify().pushStatus() };
  },
  // 评审3 P2-3：卡住的付款（核验不一致、超时取消多次失败、付款人待核实）列表与店主结案（确认入账/原路退回/线下已处理）。
  paymentIssues: (p, u) => paymentIssues().paymentIssues(u, p),
  resolvePaymentIssue: (p, u) => paymentIssues().resolvePaymentIssue(u, p),
  // 评审6 P2-1：钱已动完却生效失败的改单（如报价后补记了撤销后成功的退款）列表与店主结案（撤销并原路退补款 / 按原报价生效）。
  stuckChanges: (p, u) => changeResolve().stuckChanges(u, p),
  resolveStuckChange: (p, u) => changeResolve().resolveStuckChange(u, p),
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
  confirmShipmentCancellation: (p, u) => fulfillment().confirmShipmentCancellation(u, p),
  returnShipment: (p, u) => fulfillment().returnShipment(u, p), // 评审4 P2-2：包裹退回后作废旧运单、订单回到待发货
  integrationSettings: (p, u) => fulfillment().integrationSettings(u),
  saveIntegrationSettings: (p, u) => fulfillment().saveIntegrationSettings(u, p),
  checkIntegration: async (p, u) => {
    await auth.requireOwner(u);
    return fulfillment().availability();
  },
  staff: (p, u) => admin.staff(u),
  removeStaff: (p, u) => admin.removeStaff(u, p),
  renameStaff: (p, u) => admin.renameStaff(u, p),
  // 下面三个只有店主能用（函数里面会再检查一次）
  transferOwner: (p, u) => admin.transferOwner(u, p),
  inviteInfo: (p, u) => admin.inviteInfo(u),
  setInviteCode: (p, u) => admin.setInviteCode(u, p),
});

// 店主专属（评审2 P2-7）：入口先查店主，函数里面还会再查一次（双保险）。完整的每个 action 角色见 docs/权限矩阵.md，
// tools/test/permission-matrix.test.js 逐条断言；新增或改动 action 时三处同步。
const OWNER_ONLY = new Set([
  'createLabelPrinterPair',
  'revokeLabelPrinter',
  'financeLedger',
  'memberAccounts',
  'refundTopup',
  'adjustBalance',
  'walletReconcile',
  'resolveRefund',
  'resolveOrphanRefund',
  'fundsReconcile',
  'wechatBillReconcile',
  'fundsAlerts',
  'paymentIssues',
  'resolvePaymentIssue',
  'stuckChanges',
  'resolveStuckChange',
  'confirmShipmentCancellation',
  'integrationSettings',
  'saveIntegrationSettings',
  'checkIntegration',
  'transferOwner',
  'inviteInfo',
  'setInviteCode',
]);

// ---------- 后台维护（定时任务 / 管理页兜底） ----------
// 云函数最长 60 秒：总预算 50 秒，每个子任务开始前检查剩余时间；没轮到的子任务记下来，下一轮排在最前面。
const TIMER_BUDGET_MS = 50e3;
const TASK_MIN_MS = 5e3; // 剩余不足 5 秒就不再开新的子任务
const LAZY_MAINTENANCE_ACTIONS = new Set(['dashboard']); // 评审3 P3-17：兜底维护只在打开后台首页时做
const LAZY_BUDGET_MS = 20e3; // 管理页兜底只占用很短时间，不拖慢店员操作；至少容得下一笔查单+关单（2×8 秒，R2 P3-6）
// 先释放超时单和超时改单的库存，再按每日数量补货（与原顺序一致），资金维护与对账最后。
// alerts：资金异常有新增时推给店主（评审3 P2-2），排在资金维护之后。
const MAINTENANCE_TASKS = ['changes', 'expire', 'restock', 'finance', 'alerts', 'labels'];
const runTask = {
  restock: async (deadline) => {
    const auto = await catalog.autoRestock({ deadline });
    // O4-P2：手动补货没在预算内做完的（补货剩余商品、顺延剩余占用）接着做。
    const manual = await catalog.continueManualRestock({ deadline });
    // O5-P2-3：改团后没同步完的订单领取/发货时间补做。
    const groupTimes = await catalog.syncPendingGroupTimes({ deadline });
    const out = manual ? { ...(auto || {}), manual } : auto;
    return groupTimes ? { ...(out || {}), groupTimes } : out;
  },
  changes: (deadline) => changes().maintenance({ deadline }),
  expire: (deadline) => orders.expireJob({ deadline }),
  finance: (deadline) => finance().maintenance({ deadline }),
  alerts: () => fundsNotify().maintain(),
  labels: () => labelPrinting().expireLeases(), // 打印租约超时改待核对（P3-15：不在读接口里写）
};
async function runMaintenance(budgetMs) {
  const start = now();
  const deadline = start + budgetMs;
  const out = { cancelled: 0, autoCompleted: 0, restocked: null, tasks: {} };
  let state = null;
  try {
    state = await getDoc('counters', 'maintenance-state');
  } catch (e) {
    console.error('maintenance state', e.message);
  }
  const first = (state && Array.isArray(state.skipped) ? state.skipped : []).filter((t) =>
    MAINTENANCE_TASKS.includes(t),
  );
  const order = [...first, ...MAINTENANCE_TASKS.filter((t) => !first.includes(t))];
  // 轮转时补货仍排在超时取消之后，避免先补货再返库叠加超过当天数量。
  if (order.indexOf('restock') < order.indexOf('expire'))
    order.splice(order.indexOf('expire'), 0, ...order.splice(order.indexOf('restock'), 1));
  const skipped = [];
  // 评审3 P2-9：每个子任务连续失败次数跨轮累计（成功清零、没轮到保持不变），后台首页连续失败达到阈值就提醒“维护任务异常”。
  const fails = { ...(state && state.fails && typeof state.fails === 'object' ? state.fails : {}) };
  const lastError = { ...(state && state.lastError && typeof state.lastError === 'object' ? state.lastError : {}) };
  for (const name of order) {
    if (deadline - now() < TASK_MIN_MS) {
      skipped.push(name);
      out.tasks[name] = { skipped: true };
      continue;
    }
    const t0 = now();
    try {
      const r = await runTask[name](deadline);
      if (name === 'expire') Object.assign(out, r);
      else if (name === 'restock') out.restocked = r;
      else out[name] = r;
      out.tasks[name] = { ok: true, ms: now() - t0 };
      fails[name] = 0;
    } catch (e) {
      const error = String((e && e.message) || e).slice(0, 120);
      out.tasks[name] = { ok: false, ms: now() - t0, error };
      fails[name] = (Number(fails[name]) || 0) + 1;
      lastError[name] = { at: now(), msg: error };
      await logError('maintenance', name, e, { action: 'maintenance:' + name, consecutive: fails[name] }); // 线上日志没开：失败落库
    }
  }
  try {
    await C('counters')
      .doc('maintenance-state')
      .set({ data: { at: now(), skipped, tasks: out.tasks, fails, lastError } });
  } catch (e) {
    await logError('maintenance', 'state-write', e, { action: 'maintenance:state' });
  }
  return out;
}

/**
 * 顺手做一次后台维护：触发器在跑时用不着它（有 10 分钟内的心跳就跳过）；触发器没上传时，
 * 店主/店员打开管理页就顺带做一次。2 分钟最多做一次（事务里抢占，并发请求不会重复做），且只占很短的时间预算。
 */
async function lazyMaintenance() {
  const beat = await getDoc('counters', 'timer');
  if (beat && beat.at > now() - 10 * 60e3) return; // 定时触发器在跑，交给它
  const claimed = await txn(async (tx) => {
    const last = await txGet(tx, 'counters', 'maintenance');
    if (last && last.at > now() - 2 * 60e3) return false; // 刚做过
    await tx
      .collection('counters')
      .doc('maintenance')
      .set({ data: { at: now() } });
    return true;
  });
  if (claimed) await runMaintenance(LAZY_BUDGET_MS);
}

/** 定时任务（每 2 分钟一次）：取消超时未付款的订单、补货、退款核对、撤销超时改单与对账。各做各的，一个出错不连累另一个 */
async function timerJob({ source = '', eventType = '' } = {}) {
  // 心跳最先写（就一次写）：店铺管理首页靠它判断定时任务有没有在运行。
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
  return runMaintenance(TIMER_BUDGET_MS);
}

// 定时诊断与 fulfillmentWorker 同一份实现（shared/runtime.js，由 tools/cloud-shared 生成，评审4-code P3-2）。
// 只给“像定时事件”的调用写诊断；支付回调、物流回调、打印桥等普通无 OPENID 调用不多写数据库（评审2 P3-6）。
const recordTimerDiagnostic = require('./shared/runtime').timerDiagnosticRecorder({
  label: 'api',
  docId: 'timer-diagnostic-api',
  write: (id, data) => C('counters').doc(id).set({ data }),
});

// ---------- 内部入口（P2-1：共享密钥） ----------
// 只接受 payNotify / logisticsNotify / printBridge / fulfillmentWorker 带 INTERNAL_KEY 的调用；带 OPENID 或密钥不对一律 403。
// 评审4-code P2-1：只有 BizError（业务拒绝）把 code 与原文返回给调用方；其余意外异常一律 500 + 固定文案，原因只进 errors。
const internalError = (fallback) => (e) =>
  e instanceof BizError ? { ok: false, code: e.code, msg: e.message } : { ok: false, code: 500, msg: fallback };
/** 内部入口的意外异常写 errors（scope=internal、action；logError 自带 console.error，且不记 event，不会带出 internalKey）。 */
const logInternal = (action, refId, e) => (e instanceof BizError ? null : logError('internal', refId, e, { action }));
const INTERNAL = {
  // 打印桥：clientIp 只信带密钥信封里 printBridge 填的平台 IP；未核对密钥（测试环境）一律按同一个桶限流。
  __labelPrinterBridge: async (event, trusted) => {
    await ensureCollections();
    const clientIp = trusted && typeof event.clientIp === 'string' ? event.clientIp.slice(0, 64) : 'untrusted';
    return { ok: true, data: await labelPrinting().bridge(event.request || {}, clientIp) };
  },
  // 支付回调转发：服务端查单确认金额与归属后入账。
  __payNotify: async (event, trusted, source) => {
    const orderNo = String(event.orderNo || '').slice(0, 64);
    if (!orderNo) return { ok: false, msg: 'missing orderNo' };
    // 评审5 P3-2：识别方式按平台注入的调用链判断，不信事件里的 callbackVia。只有微信支付回调链（wx_paycallback）
    // 才用回调带的 time_end 作为查单缺字段时的补充、才写送达标记；其他（带密钥的旧形态/手工补发）以查单为准。
    const via = auth.isPayCallbackChain(source) ? 'source' : 'legacy';
    const timeEnd = via === 'source' ? String(event.timeEnd || '').slice(0, 40) : '';
    await markNotified(orderNo, via, source);
    try {
      return await finance().verifyPayment(orderNo, { timeEnd });
    } catch (e) {
      await logInternal('__payNotify', orderNo, e);
      return internalError('查单失败，等待微信重试')(e);
    }
  },
  __logisticsNotify: async (event) => {
    await ensureCollections();
    return { ok: true, data: await fulfillment().handleCallback(event) };
  },
  __fulfillmentWorker: async () => {
    await ensureCollections();
    return { ok: true, data: await fulfillment().maintenance() };
  },
};
/**
 * 评审4 P2-1：支付回调送达可观测。付款记录写 notifiedAt / notifyVia（首页「付款已入账但没收到回调」靠它），
 * counters/pay-notify 记最近一次（时间、单号、识别方式、来源链）。写失败不影响核实入账。
 */
async function markNotified(orderNo, via, source) {
  const v = via === 'source' ? 'source' : 'legacy';
  // 早期订单没有独立付款记录（文档不存在）不算失败；其他错误落库，不影响入账。
  // 评审5 P3-2：只有真实支付回调链写 notifiedAt，旧形态/手工补发不能掩盖「已入账却没收到回调」告警。
  if (v === 'source')
    await C('payments')
      .doc(orderNo)
      .update({ data: { notifiedAt: now(), notifyVia: v } })
      .catch((e) =>
        /not exist|不存在|-502005/i.test(String(e && (e.errMsg || e.message)))
          ? null
          : logError('pay-notify', orderNo, e),
      );
  await C('counters')
    .doc('pay-notify')
    .set({ data: { at: now(), orderNo, via: v, source } })
    .catch((e) => logError('pay-notify', orderNo, e));
}
const INTERNAL_FALLBACK = { __labelPrinterBridge: '打印服务暂时不可用', __payNotify: '查单失败，等待微信重试' };
async function handleInternal(event, ctx) {
  const source = typeof ctx.SOURCE === 'string' ? ctx.SOURCE.slice(0, 128) : '';
  const check = await auth.checkInternalCall(event, ctx.OPENID, source);
  if (!check.ok) return { ok: false, code: 403, msg: '仅允许云端内部调用' };
  try {
    return await INTERNAL[event.action](event, check.trusted, source);
  } catch (e) {
    await logInternal(event.action, event.action, e);
    return internalError(INTERNAL_FALLBACK[event.action] || '履约任务处理失败')(e);
  }
}

// ---------- 入口（评审2 P2-9：按入口类型拆成三段，main 只做分流） ----------
const isTimerEvent = (event) => !!event && (event.Type === 'Timer' || event.Type === 'timer');
/** 定时维护只认平台上下文里的 SOURCE：真实触发器为 wx_trigger；大写 Timer 另允许开发者工具云端测试（wx_devtools）。 */
function handleTimer(event, ctx) {
  const firstSource = typeof ctx.SOURCE === 'string' ? ctx.SOURCE.split(',')[0] : '';
  const trusted = firstSource === 'wx_trigger' || (event.Type === 'Timer' && firstSource === 'wx_devtools');
  if (ctx.OPENID || !trusted) return { ok: false, code: 403, msg: '定时维护只能由云端触发' };
  return timerJob({ source: ctx.SOURCE, eventType: event.Type });
}
/** 顾客 / 店员 / 店主 action：角色以 docs/权限矩阵.md 为准。 */
async function resolveAction(action, openid) {
  if (own(PUBLIC, action)) return PUBLIC[action];
  if (!own(ADMIN, action)) throw new BizError('未知操作：' + String(action).slice(0, 40), 404);
  if (!(await auth.isAdmin(openid))) throw new BizError('没有管理权限', 403);
  if (OWNER_ONLY.has(action)) await auth.requireOwner(openid);
  // 店员打开后台首页时顺带处理（触发器没上传时的兜底）；兜底失败不影响店员本次操作。
  // 评审3 P3-17：只挂在 dashboard 上，改单、退款、核销等操作不再被最多 20 秒的兜底拖慢。
  if (LAZY_MAINTENANCE_ACTIONS.has(action))
    try {
      await lazyMaintenance();
    } catch (e) {
      await logError('maintenance', 'lazy', e, { action: 'maintenance:lazy' });
    }
  return ADMIN[action];
}
// 评审3 P3-2：资金类接口必须带请求号（幂等键）。后端缺失时直接拒绝，不再每次生成新号——网络重试不会重复退款或重复调余额。
const REQUEST_ID_REQUIRED = new Set([
  'createTopup',
  'refundOrder',
  'refundTopup',
  'adjustBalance',
  'refundMergedShipping',
  'createOrderChange',
]);
function assertRequestId(action, params) {
  if (!REQUEST_ID_REQUIRED.has(action)) return;
  const id = params && params.requestId;
  if (!['string', 'number'].includes(typeof id) || !String(id).trim())
    throw new BizError('缺少请求号，请刷新页面后重试', 400);
}
// 评审4 P3-7：标识类参数（订单/商品/团/运单 ID、核销码、标签页、游标、请求号等）只接受字符串或数字。
// 传对象/数组会被云数据库当成嵌套字段匹配或操作符，入口统一拒绝，各函数里仍按需 str()/int() 截断。
const SCALAR_PARAMS = [
  'id',
  'mode', // 评审5 P3-6
  'orderId',
  'groupId',
  'productId',
  'skuId',
  'categoryId',
  'tableId',
  'openid',
  'shipmentId',
  'batchId',
  'refundId',
  'changeId',
  'paymentId',
  'topupId',
  'printerId',
  'jobId',
  'code',
  'tab',
  'status',
  'scope',
  'stage',
  'awaiting',
  'cursor',
  'groupCursor',
  'requestId',
  'quoteToken',
  'resolution',
  'dir',
  'since',
  'page',
  'pageSize',
  'limit',
  'groupLimit',
  'days',
  'from',
  'to',
];
function assertScalarParams(params) {
  for (const k of SCALAR_PARAMS) {
    const v = params[k];
    if (v !== undefined && v !== null && !['string', 'number', 'boolean'].includes(typeof v))
      throw new BizError('参数格式不正确：' + k, 400);
  }
}
const CLIENT_CODES = [400, 401, 403, 404];
async function handleUser(event, ctx) {
  const { action, ...params } = event || {};
  try {
    if (!ctx.OPENID) throw new BizError('请在小程序内访问', 401);
    await ensureCollections();
    const fn = await resolveAction(action, ctx.OPENID);
    assertRequestId(action, params);
    assertScalarParams(params);
    return { ok: true, data: await fn(params, ctx.OPENID, ctx) };
  } catch (e) {
    if (e instanceof BizError || CLIENT_CODES.includes(e.code)) {
      return { ok: false, code: e.code || 400, msg: e.message, ...(e.data ? { data: e.data } : {}) }; // QUOTE_CHANGED 附新报价
    }
    // 评审3 P2-9：意外 500 写 errors（scope=api、action、截断后的消息与时间；不含请求参数原文）
    await logError('api', typeof action === 'string' ? action : '', e, {
      action: typeof action === 'string' ? action : '',
    });
    return { ok: false, code: 500, msg: '服务开小差了，请稍后再试' };
  }
}

exports.main = async (event, context) => {
  const ctx = cloud.getWXContext();
  if (event && own(INTERNAL, event.action)) return handleInternal(event, ctx); // 内部转发不写诊断
  await recordTimerDiagnostic(event, ctx);
  if (isTimerEvent(event)) return handleTimer(event, ctx);
  return handleUser(event, ctx);
};

// 只读的路由清单，供权限矩阵测试核对（不改变任何行为）。
exports.__routes = Object.freeze({
  PUBLIC: Object.keys(PUBLIC),
  ADMIN: Object.keys(ADMIN),
  OWNER_ONLY: [...OWNER_ONLY],
  INTERNAL: Object.keys(INTERNAL),
  REQUEST_ID_REQUIRED: [...REQUEST_ID_REQUIRED],
});
