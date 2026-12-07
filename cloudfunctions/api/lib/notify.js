// 微信订阅消息：出餐 / 备好可取 / 发货时通知顾客。
// 模板 ID 和字段对应关系在 shop.config.js 的 NOTIFY 里；没配置就什么都不发。
// 顾客没点「允许」、模板填错等情况一律只记日志、返回 false，绝不影响出餐/发货本身。
const { cloud, getSettings, now } = require('./common');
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
const TYPE_NAME = { dinein: '堂食', pickup: '自取', courier: '跑腿', express: '邮寄', mail: '邮寄', group: '团购' };

const conf = (kind) => (shop.NOTIFY && shop.NOTIFY[kind]) || {};
const enabled = (kind) => !!(conf(kind).id && Object.keys(conf(kind).fields || {}).length);

/** 给小程序端用：需要顾客授权的模板 ID */
function tmplIds() {
  const out = {};
  for (const kind of ['ready', 'shipped']) if (enabled(kind)) out[kind] = conf(kind).id;
  return out;
}

/** 北京时间：2026年11月13日 10:30 */
function cnTime(ts) {
  const d = new Date(ts + 8 * 3600e3);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}年${d.getUTCMonth() + 1}月${d.getUTCDate()}日 ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}`;
}

/** 「海盐黄油卷等3件」，保证不超过 20 个字 */
function itemsText(order) {
  const n = order.items.reduce((s, i) => s + i.qty, 0);
  const more = n > 1 ? `等${n}件` : '';
  return order.items[0].name.slice(0, 20 - more.length) + more;
}

function valuesOf(kind, order, settings) {
  const a = order.address || {};
  const fulfillment =
    order.fulfillment ||
    (order.type === 'delivery' ? 'courier' : order.type === 'mail' || order.type === 'group' ? 'express' : order.type);
  const common = {
    items: itemsText(order),
    orderNo: order.orderNo,
    amount: (order.total / 100).toFixed(2) + '元',
    shop: settings.shopName,
    type: TYPE_NAME[fulfillment] || TYPE_NAME[order.type] || '',
    time: cnTime(now()),
  };
  if (kind === 'shipped') {
    return {
      ...common,
      expressCompany: order.expressCompany || '',
      expressNo: order.expressNo || '',
      receiver: a.name || '',
      address: `${a.province || ''}${a.city || ''}${a.district || ''}${a.detail || ''}`,
      tip: fulfillment === 'courier' ? '骑手配送中，注意接听电话' : '面包在路上啦，注意查收',
    };
  }
  const tableLabel =
    fulfillment === 'pickup' ? '到店自取' : fulfillment === 'courier' ? '同城配送' : order.tableName || '';
  const readyTip =
    fulfillment === 'pickup'
      ? '面包备好啦，到店报取餐号就能拿'
      : fulfillment === 'courier'
        ? '面包备好啦，正在安排同城配送'
        : '面包出炉啦，马上送到你桌上';
  return {
    ...common,
    pickupNo: order.pickupNo || '',
    table: tableLabel,
    address: settings.address || settings.shopName,
    tip: readyTip,
  };
}

/** 按模板字段的类型裁剪长度；空值用「-」占位（微信不接受空内容） */
function fit(key, value) {
  const max = LIMIT[key.replace(/\d+$/, '')];
  const v = String(value == null ? '' : value).trim() || '-';
  return max ? v.slice(0, max) : v;
}

/** 发送一条通知。返回 true 表示微信已接收 */
async function send(kind, order) {
  if (!enabled(kind) || !order || !order.openid) return false;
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
    return !r || !r.errCode;
  } catch (e) {
    // 43101 = 顾客没有允许通知，属于正常情况
    console.warn('notify fail', kind, order.orderNo, e.errCode || '', e.errMsg || e.message);
    return false;
  }
}

module.exports = { tmplIds, send, enabled };
