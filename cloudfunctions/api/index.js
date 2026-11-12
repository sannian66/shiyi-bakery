// 十一的面包 · 业务云函数入口
// 小程序端统一调用：wx.cloud.callFunction({ name: 'api', data: { action, ...params } })
const { cloud, C, now, getDoc, ensureCollections, BizError, getSettings } = require('./lib/common');
const catalog = require('./lib/catalog');
const orders = require('./lib/orders');
const admin = require('./lib/admin');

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
  tableList: () => catalog.tables().then((l) => l.map((t) => ({ _id: t._id, name: t.name }))), // 开发版/体验版测试用选桌
  createOrder: (p, u) => orders.createOrder(u, p),
  payOrder: (p, u, ctx) => orders.payOrder(u, p, ctx),
  confirmPay: (p, u) => orders.confirmPay(u, p),
  cancelOrder: (p, u) => orders.cancelOrder(u, p),
  confirmReceive: (p, u) => orders.confirmReceive(u, p),
  myOrders: (p, u) => orders.myOrders(u, p),
  order: (p, u) => orders.orderDetail(u, p),
};

// 仅管理员
const ADMIN = {
  dashboard: () => admin.dashboard(),
  stats: (p) => admin.stats(p),
  products: () => catalog.adminProducts(),
  saveProduct: (p) => catalog.saveProduct(p),
  deleteProduct: (p) => catalog.deleteProduct(p),
  restock: () => catalog.restock(),
  saveCategory: (p) => catalog.saveCategory(p),
  deleteCategory: (p) => catalog.deleteCategory(p),
  tables: () => catalog.tables(),
  saveTable: (p) => catalog.saveTable(p),
  deleteTable: (p) => catalog.deleteTable(p),
  tableQrcode: (p) => admin.tableQrcode(p),
  adminGroups: () => catalog.adminGroups(),
  saveGroup: (p) => catalog.saveGroup(p),
  closeGroup: (p) => catalog.closeGroup(p),
  groupSummary: (p) => admin.groupSummary(p),
  adminOrders: (p) => admin.adminOrders(p),
  adminOrder: (p) => admin.adminOrder(p),
  serveOrder: (p) => admin.serveOrder(p),
  readyOrder: (p) => admin.readyOrder(p),
  shipOrder: (p) => admin.shipOrder(p),
  completeOrder: (p) => admin.completeOrder(p),
  refundOrder: (p, u) => admin.refundOrder(u, p),
  deleteOrder: (p) => admin.deleteOrder(p),
  saveSettings: (p) => admin.saveSettings(p),
  staff: (p, u) => admin.staff(u),
  removeStaff: (p, u) => admin.removeStaff(u, p),
  renameStaff: (p, u) => admin.renameStaff(u, p),
  // 下面三个只有店主能用（函数里面会再检查一次）
  transferOwner: (p, u) => admin.transferOwner(u, p),
  inviteInfo: (p, u) => admin.inviteInfo(u),
  setInviteCode: (p, u) => admin.setInviteCode(u, p),
};

/** 定时任务（每 2 分钟一次）：取消超时未付款的订单、到点自动补货。各做各的，一个出错不连累另一个 */
async function timerJob() {
  await ensureCollections();
  const out = { cancelled: 0, autoCompleted: 0, restocked: null };
  try {
    // 心跳：店铺管理首页靠它判断定时任务有没有在运行。10 分钟写一次就够了
    const beat = await getDoc('counters', 'timer');
    if (!beat || beat.at < now() - 10 * 60e3) await C('counters').doc('timer').set({ data: { at: now() } });
  } catch (e) { console.error('timer heartbeat', e); }
  try { Object.assign(out, await orders.expireJob()); } catch (e) { console.error('expireJob', e); }
  try { out.restocked = await catalog.autoRestock(); } catch (e) { console.error('autoRestock', e); }
  return out;
}

exports.main = async (event, context) => {
  if (event && event.Type === 'Timer') return timerJob();
  const ctx = cloud.getWXContext();
  const openid = ctx.OPENID;

  // 支付回调转发（来自 payNotify 云函数，云函数互调时没有 OPENID）
  if (event && event.action === '__payNotify') {
    if (openid) return { ok: false, msg: 'forbidden' };
    return orders.verifyAndMarkPaid(String(event.orderNo || ''));
  }
  const { action, ...params } = event || {};
  try {
    if (!openid) throw new BizError('请在小程序内访问', 401);
    await ensureCollections();
    let fn = PUBLIC[action];
    if (!fn && ADMIN[action]) {
      if (!(await admin.isAdmin(openid))) throw new BizError('没有管理权限', 403);
      fn = ADMIN[action];
    }
    if (!fn) throw new BizError('未知操作：' + action, 404);
    return { ok: true, data: await fn(params, openid, ctx) };
  } catch (e) {
    if (e instanceof BizError || e.code === 400 || e.code === 401 || e.code === 403 || e.code === 404) {
      return { ok: false, code: e.code || 400, msg: e.message };
    }
    console.error(action, e);
    return { ok: false, code: 500, msg: '服务开小差了，请稍后再试' };
  }
};
