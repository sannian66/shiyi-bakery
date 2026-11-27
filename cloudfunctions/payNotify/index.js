// 收到回调后交给 api 查单核实；未核实成功需让微信重试。
const crypto = require('crypto');
const cloud = require('wx-server-sdk');
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });
const NAME = 'payNotify';
// 内部调用共享密钥（评审2 P2-1）与错误落库：共用代码在 shared/（由 tools/cloud-shared 生成，评审4-code P3-2）。
const shared = require('./shared/runtime');
const internalKey = shared.internalKeyReader(NAME);
const logError = shared.errorLogger(cloud, NAME);
// 评审4 P2-1：识别回调以平台上下文 SOURCE 为准。官方 getWXContext 文档：SOURCE 为调用来源（逗号分隔的调用链），
// 「wx_paycallback」= 微信支付回调；小程序端调用为 wx_client。平台可能把付款人注入成 OPENID，所以带 OPENID 的真实回调不能拒。
// 兼容旧判定（评审5 P3-2 收紧）：没有 OPENID、来源也不是小程序端（wx_client）的调用，必须在事件里带与本云函数
// INTERNAL_KEY 一致的 internalKey（运维手工补发、同环境其他云函数转发），否则拒绝；api 侧也不再用它的 time_end、不写送达标记。
// 其余（非回调来源且带 OPENID，例如顾客在小程序里直接 callFunction('payNotify')）一律拒绝。
const firstSource = (s) => (typeof s === 'string' ? s.split(',')[0].trim() : '');
const digest = (s) => crypto.createHash('sha256').update(String(s)).digest();
function keyMatches(event) {
  const given = event && typeof event === 'object' ? event.internalKey : '';
  const key = process.env.INTERNAL_KEY || '';
  return typeof given === 'string' && !!given && !!key && crypto.timingSafeEqual(digest(given), digest(key));
}
function callbackVia(ctx, event) {
  const first = firstSource(ctx.SOURCE);
  if (first === 'wx_paycallback') return 'source';
  if (!ctx.OPENID && first !== 'wx_client' && keyMatches(event)) return 'legacy';
  return '';
}
// 评审5 P3-2：payment_callbacks 每小时最多写 CALLBACK_HOURLY_CAP 条，超出只覆盖固定文档 counters/pay-callbacks-overflow，
// 计数在 counters/pay-callbacks-window（非事务的近似计数，够防刷库）。
const CALLBACK_HOURLY_CAP = 300;
async function underCap(db, at) {
  const ref = db.collection('counters').doc('pay-callbacks-window');
  let w = null;
  try {
    w = (await ref.get()).data;
  } catch (_) {
    w = null;
  }
  const fresh = !w || !(Number(w.windowAt) > at - 3600e3);
  const n = fresh ? 0 : Number(w.n) || 0;
  if (n >= CALLBACK_HOURLY_CAP) return false;
  await ref.set({ data: { windowAt: fresh ? at : w.windowAt, n: n + 1 } });
  return true;
}
// 每次回调落库 payment_callbacks（被拒的调用见下方 counters/pay-notify-rejected；只记排障需要的：时间、来源、结果、单号、回调里的字段名与状态字段；不记 openid、签名等）。
// 写库失败不影响应答微信；集合由 api 首次调用时自动创建。
const STATUS_FIELDS = [
  'returnCode',
  'return_code',
  'resultCode',
  'result_code',
  'tradeType',
  'trade_type',
  'totalFee',
  'total_fee',
  'cashFee',
  'cash_fee',
  'timeEnd',
  'time_end',
];
const SECRET = /openid|sign|nonce|key|appid|mch/i;
const ROW_KEYS = (e) =>
  Object.keys(e)
    .filter((k) => !SECRET.test(k))
    .slice(0, 60)
    .join(',');
async function record(event, ctx, via, result) {
  const e = event && typeof event === 'object' ? event : {};
  const fields = {};
  for (const k of STATUS_FIELDS)
    if (e[k] !== undefined && typeof e[k] !== 'object') fields[k] = String(e[k]).slice(0, 40);
  const row = {
    at: Date.now(),
    orderNo: String(e.outTradeNo || e.out_trade_no || '').slice(0, 64),
    result,
    via: via || 'rejected',
    source: typeof ctx.SOURCE === 'string' ? ctx.SOURCE.slice(0, 128) : '',
    hasOpenid: !!ctx.OPENID,
    eventKeys: ROW_KEYS(e),
    fields,
  };
  try {
    const db = cloud.database();
    // 被拒的调用只覆盖固定文档 counters/pay-notify-rejected（最近一次），顾客反复直接调用也不会刷出大量记录。
    if (result === 'rejected') await db.collection('counters').doc('pay-notify-rejected').set({ data: row });
    else if (await underCap(db, row.at)) await db.collection('payment_callbacks').add({ data: row });
    else await db.collection('counters').doc('pay-callbacks-overflow').set({ data: row });
  } catch (err) {
    console.error('[%s] 回调记录写入失败', NAME, err && err.message);
  }
}
exports.main = async (event) => {
  const ctx = cloud.getWXContext();
  const via = callbackVia(ctx, event);
  if (!via) {
    await record(event, ctx, '', 'rejected');
    return { errcode: 403, errmsg: 'forbidden' };
  }
  const orderNo = event && (event.outTradeNo || event.out_trade_no);
  if (!orderNo) {
    await record(event, ctx, via, 'no_order');
    return { errcode: 0, errmsg: '' };
  }
  let result = 'retry';
  try {
    // 评审3 P2-1：顺带转发微信付款时间 time_end（对账单按微信时间归日）；api 仍以查单结果为准。
    const timeEnd = String(event.timeEnd || event.time_end || '').slice(0, 40);
    const r = await cloud.callFunction({
      name: 'api',
      data: { action: '__payNotify', orderNo, timeEnd, callbackVia: via, internalKey: internalKey() },
    });
    if (r.result && r.result.ok === true) result = 'ok';
    else if (r.result && r.result.code === 403) result = 'api_rejected';
  } catch (e) {
    result = 'error';
    // 评审4-code P3-6：转发 api 失败（超时、未部署等）落库，微信重试耗尽后仍能排查；不记 internalKey。
    await logError(orderNo, e, { action: 'payNotify:forward' });
  }
  await record(event, ctx, via, result);
  return result === 'ok' ? { errcode: 0, errmsg: '' } : { errcode: 1, errmsg: 'retry' };
};
