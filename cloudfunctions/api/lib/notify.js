// 微信订阅消息：出餐 / 备好可取 / 发货时通知顾客。
// 模板 ID 和字段对应关系在 shop.config.js 的 NOTIFY 里；没配置就什么都不发。
// 顾客没点「允许」、模板填错等情况一律只记日志、返回 false，绝不影响出餐/发货本身。
const { C, cloud, getSettings, now, int, logError } = require('./common');
const { remaining } = require('./order-model');
const shop = require('../shop.config');

const STATE = { release: 'formal', trial: 'trial', develop: 'developer' };
// 微信对每种字段的长度限制（超了整条消息会被拒）
const LIMIT = {
  thing: 20,
  character_string: 32,
  phrase: 5,
  name: 10,
  number: 32,
  letter: 32,
  phone_number: 17,
  amount: 12,
};
// 文案按「来源 source + 履约方式 fulfillment」生成（C15），不再依赖旧字段 type：
// 旧 type=delivery 没有名称、团购 type=group 会被误当成堂食。名称控制在 4 个字内，适配 phrase(5) 字段。
const FULFILL_NAME = { dinein: '堂食', pickup: '自取', courier: '跑腿', express: '快递' };
/** 订单的来源与履约方式，兼容旧 type=dinein|pickup|delivery|mail|group（与 orders.orderShape 同一规则） */
function shapeOf(order) {
  const source = order.source || (order.type === 'group' || order.groupId ? 'group' : 'menu');
  const raw = order.fulfillment || order.type;
  const fulfillment = { delivery: 'courier', mail: 'express', group: 'express', local: 'courier' }[raw] || raw || '';
  return { source, fulfillment };
}
function typeName({ source, fulfillment }) {
  const name = FULFILL_NAME[fulfillment] || '';
  return source === 'group' ? '团购' + name : name;
}
/** 北京时间“11月28日10:00”（订阅消息 thing 字段限 20 字，评审5-订单 P3-7）。 */
function cnShortTime(ts) {
  const t = cnTime(ts);
  return t.slice(t.indexOf('年') + 1).replace(' ', '');
}
function readyText({ source, fulfillment }, order) {
  if (fulfillment === 'pickup') {
    // 评审5-订单 P3-7：团购领取开始前就备好的，文案带上领取开始时间，免得顾客提前到店被核销拒绝
    const startAt = int(order.pickupStartAt);
    const tip =
      source !== 'group'
        ? '面包备好啦，请到店出示订单核销码领取'
        : startAt > now()
          ? '请于' + cnShortTime(startAt) + '后到店领取'
          : '团购面包备好啦，请到店出示核销码领取';
    return { table: '到店自取', tip };
  }
  if (fulfillment === 'courier') return { table: '跑腿配送', tip: '面包备好啦，骑手取货后尽快送达' };
  if (fulfillment === 'express') return { table: '快递邮寄', tip: '面包备好啦，打包后尽快寄出' };
  return {
    table: order.tableName || (source === 'group' ? '团购堂食' : ''),
    tip: source === 'group' ? '团购面包出炉啦，请留意店员送餐' : '面包出炉啦，马上送到你桌上',
  };
}

const conf = (kind) => (shop.NOTIFY && shop.NOTIFY[kind]) || {};
const enabled = (kind) => !!(conf(kind).id && Object.keys(conf(kind).fields || {}).length);

/** 给小程序端用：需要顾客授权的模板 ID */
function tmplIds() {
  const out = {};
  // fundsAlert：店主资金提醒（评审3 P2-2），店主在后台首页授权
  // changePayment：改单补款提醒（评审4 P2-3），顾客下单时与 ready/shipped 一起授权
  for (const kind of ['ready', 'shipped', 'fundsAlert', 'changePayment']) if (enabled(kind)) out[kind] = conf(kind).id;
  return out;
}

/** 北京时间：2026年11月13日 10:30 */
function cnTime(ts) {
  const d = new Date(ts + 8 * 3600e3);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}年${d.getUTCMonth() + 1}月${d.getUTCDate()}日 ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}`;
}

/**
 * 「海盐黄油卷等3件」，保证不超过 20 个字。评审4 P3-1：只算剩余（未退）的件数，首行取第一件还有剩余的商品；
 * 全部退完（极少见，一般不会再发通知）时回退原明细。
 */
function itemsText(order) {
  const left = remaining(order),
    list = left.length ? left : order.items || [];
  if (!list.length) return '-';
  const n = list.reduce((s, i) => s + i.qty, 0);
  const more = n > 1 ? `等${n}件` : '';
  return String(list[0].name || '').slice(0, 20 - more.length) + more;
}
/** 评审4 P3-1：通知金额取净实收（累计实付 − 累计退款），旧单无 paidAmount 时用 total。 */
const netAmount = (order) => Math.max(0, int(order.paidAmount || order.total) - int(order.refundAmount));

function valuesOf(kind, order, settings) {
  const a = order.address || {};
  const shape = shapeOf(order);
  const common = {
    items: itemsText(order),
    orderNo: order.orderNo,
    amount: (netAmount(order) / 100).toFixed(2) + '元',
    shop: settings.shopName,
    type: typeName(shape),
    time: cnTime(now()),
  };
  if (kind === 'changePayment') {
    const deadline = order.changeExpireAt ? cnTime(order.changeExpireAt) : '';
    return {
      ...common,
      amount: (Math.max(0, order.changeDifference || 0) / 100).toFixed(2) + '元',
      deadline,
      tip: deadline ? '订单已修改，请在' + deadline.slice(-5) + '前补款' : '订单已修改，请到订单页补款',
    };
  }
  if (kind === 'shipped') {
    return {
      ...common,
      expressCompany: order.expressCompany || (shape.fulfillment === 'courier' ? '同城跑腿' : ''),
      expressNo: order.expressNo || '',
      receiver: a.name || '',
      address: `${a.province || ''}${a.city || ''}${a.district || ''}${a.detail || ''}`,
      tip: shape.fulfillment === 'courier' ? '骑手已取货，面包马上送到' : '面包在路上啦，注意查收',
    };
  }
  return {
    ...common,
    pickupNo: order.pickupNo || '',
    address: settings.address || settings.shopName,
    ...readyText(shape, order),
  };
}

/** 按模板字段的类型裁剪长度；空值用「-」占位（微信不接受空内容） */
function fit(key, value) {
  const max = LIMIT[key.replace(/\d+$/, '')];
  const v = String(value == null ? '' : value).trim() || '-';
  return max ? v.slice(0, max) : v;
}

/**
 * 发送一条订单通知，返回 { sent } / { skipped: 'no_template' | 'no_openid' } / { error, errCode }；从不抛错。
 * 评审4 P2-3：改单补款按结果记录推送状态，失败落库。
 */
async function deliver(kind, order) {
  if (!enabled(kind)) return { skipped: 'no_template' };
  if (!order || !order.openid) return { skipped: 'no_openid' };
  try {
    const values = valuesOf(kind, order, await getSettings());
    const data = {};
    for (const [key, name] of Object.entries(conf(kind).fields)) data[key] = { value: fit(key, values[name]) };
    const r = await cloud.openapi.subscribeMessage.send({
      touser: order.openid,
      templateId: conf(kind).id,
      page: `pages/order/order?id=${order.orderNo}`,
      miniprogramState: STATE[shop.QRCODE_ENV] || 'formal',
      lang: 'zh_CN',
      data,
    });
    if (r && r.errCode) return { error: String(r.errMsg || '发送失败').slice(0, 100), errCode: r.errCode };
    return { sent: true };
  } catch (e) {
    // 43101 = 顾客没有允许通知，属于正常情况
    console.warn('notify fail', kind, order.orderNo, e.errCode || '', e.errMsg || e.message);
    return {
      error: String((e && (e.errMsg || e.message)) || '发送失败').slice(0, 100),
      errCode: (e && e.errCode) || '',
    };
  }
}
/**
 * 发送一条通知。返回 true 表示微信已接收。
 * 评审4 P3-2：线上没开日志，失败只 console.warn 店员看不到。除 43101（顾客没允许，属正常）外，失败写 errors（scope=notify），
 * 并在订单上记 notifyIssue（最近一次未送达的通知），后台订单详情展示；之后同类通知发送成功会清掉。记录失败不影响履约。
 */
async function send(kind, order) {
  const r = await deliver(kind, order);
  const id = order && order._id;
  if (r.error && Number(r.errCode) !== 43101) {
    await logError(
      'notify',
      id || (order && order.orderNo),
      { code: r.errCode, message: r.error },
      { action: 'notify:' + kind, orderNo: (order && order.orderNo) || '' },
    );
    if (id)
      await C('orders')
        .doc(id)
        .update({ data: { notifyIssue: { kind, code: String(r.errCode || ''), msg: r.error, at: now() } } })
        .catch((e) => console.error('notifyIssue write failed', e && e.message));
  } else if (r.sent && id && order.notifyIssue && order.notifyIssue.kind === kind) {
    await C('orders')
      .doc(id)
      .update({ data: { notifyIssue: null } })
      .catch((e) => console.error('notifyIssue clear failed', e && e.message));
  }
  return !!r.sent;
}

/**
 * 评审3 P2-2：给指定用户（店主）发一条与订单无关的通知，values 为「字段名 → 值」，按 NOTIFY[kind].fields 映射到模板。
 * 返回 { sent } / { skipped: 'no_template' } / { error, errCode }，由调用方记录推送状态；从不抛错。
 */
async function sendTo(kind, openid, values, page) {
  if (!enabled(kind)) return { skipped: 'no_template' };
  if (!openid) return { skipped: 'no_owner' };
  try {
    const data = {};
    for (const [key, name] of Object.entries(conf(kind).fields)) data[key] = { value: fit(key, values[name]) };
    const r = await cloud.openapi.subscribeMessage.send({
      touser: openid,
      templateId: conf(kind).id,
      page,
      miniprogramState: STATE[shop.QRCODE_ENV] || 'formal',
      lang: 'zh_CN',
      data,
    });
    if (r && r.errCode) return { error: String(r.errMsg || '发送失败').slice(0, 100), errCode: r.errCode };
    return { sent: true };
  } catch (e) {
    // 43101 = 店主没有授权（或授权次数已用完）
    return {
      error: String((e && (e.errMsg || e.message)) || '发送失败').slice(0, 100),
      errCode: (e && e.errCode) || '',
    };
  }
}

module.exports = { tmplIds, send, deliver, sendTo, enabled, valuesOf, shapeOf, cnTime };
