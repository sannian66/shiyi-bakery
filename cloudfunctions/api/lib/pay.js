// 云支付只负责微信协议；订单、充值、补款的独立付款记录由 finance 管理。
const crypto = require('crypto');
const { cloud, bad, BizError, withTimeout, getServerDoc } = require('./common');
const shop = require('../shop.config');
const nonce = () => crypto.randomBytes(16).toString('hex');
// 模拟支付只在 shop.config.js 的 MOCK_ENVS 白名单环境生效；其他环境没有商户号就是「未开通收款」。
const currentEnv = () => {
  try {
    return String(cloud.getWXContext().ENV || '');
  } catch (_) {
    return '';
  }
};
const mockEnvAllowed = () => Array.isArray(shop.MOCK_ENVS) && shop.MOCK_ENVS.includes(currentEnv());
const isMock = () => !shop.MCH_ID && !!shop.MOCK_PAY && mockEnvAllowed();
const unavailable = () => !shop.MCH_ID && !isMock();
// R2 P3-9：模拟收款的第二道独立确认（防止把正式环境 ID 误填进 MOCK_ENVS 后出现「白吃」的单）：
// 环境 ID 本身带 test/dev/staging/sandbox 字样，或店主在数据库 settings/secret 写入 mockPayEnv 等于当前环境 ID。
const TEST_ENV_NAME = /test|dev|staging|sandbox/i;
const mockEnvLooksTest = () => TEST_ENV_NAME.test(currentEnv());
async function mockConfirmed() {
  if (mockEnvLooksTest()) return true;
  const secret = await getServerDoc('settings', 'secret'); // 评审5 P2-1：客户端写入的 secret 不可信
  return !!secret && !!secret.mockPayEnv && secret.mockPayEnv === currentEnv();
}
async function assertMockConfirmed() {
  if (!(await mockConfirmed()))
    bad(
      '模拟收款未确认：当前环境 ID 不像测试环境。确为测试环境请在数据库 settings/secret 写 mockPayEnv=当前环境 ID；正式环境请从 MOCK_ENVS 删除并填写商户号',
    );
}
// 微信 JSAPI 统一下单要求 time_expire 距当前至少 5 分钟，留 1 分钟余量。
const MIN_PAY_WINDOW_MS = 6 * 60e3;
const wxTime = (ts) => new Date(ts + 8 * 3600e3).toISOString().replace(/\D/g, '').slice(0, 14);

// RO2：每次微信支付调用的显式超时；超时按「结果不确定」处理（查单/关单退避重试，退款同号重提）。
const PAY_TIMEOUT_MS = 8e3;
function call(name, params) {
  const fn = cloud.cloudPay[name];
  if (!fn) bad('微信支付接口 ' + name + ' 未配置');
  return withTimeout(
    Promise.resolve(fn.call(cloud.cloudPay, params)),
    module.exports.PAY_TIMEOUT_MS,
    '微信支付' + name,
  );
}

// RM7：字段名宽容匹配。云支付返回可能是驼峰、下划线或带 _0 / 0 下标，统一去掉下划线、转小写后比较。
const norm = (k) => String(k).toLowerCase().replace(/_/g, '');
function field(r, ...names) {
  if (!r || typeof r !== 'object') return undefined;
  for (const w of names.map(norm)) {
    for (const k of Object.keys(r)) if (norm(k) === w && r[k] !== undefined && r[k] !== '') return r[k];
  }
  return undefined;
}
// 原始响应摘要：只保留排障需要的状态字段和键名，不含 openid、签名、prepay 包、随机串等。
const SUMMARY_FIELDS = [
  'returnCode',
  'returnMsg',
  'resultCode',
  'errCode',
  'errCodeDes',
  'tradeState',
  'tradeStateDesc',
  'refundStatus',
  'refundStatus0',
  'totalFee',
  'cashFee',
  'refundFee',
  'refundFee0',
  'settlementRefundFee',
  'refundCount',
  'outTradeNo',
  'outRefundNo',
  'outRefundNo0',
  'refundSuccessTime0',
];
const SECRET_KEY = /openid|sign|nonce|payment|package|appid|mchid|mch_id|key|account/i;
function summarize(r) {
  if (!r || typeof r !== 'object') return { kind: typeof r };
  const out = {};
  for (const f of SUMMARY_FIELDS) {
    const v = field(r, f);
    if (v !== undefined && typeof v !== 'object') out[f] = String(v).slice(0, 80);
  }
  out.keys = Object.keys(r)
    .filter((k) => !SECRET_KEY.test(k))
    .slice(0, 40)
    .join(',');
  return out;
}
const success = (r) =>
  !!r && field(r, 'returnCode') === 'SUCCESS' && (field(r, 'resultCode') || 'SUCCESS') === 'SUCCESS';
const failed = (r) => !r || field(r, 'returnCode') === 'FAIL' || field(r, 'resultCode') === 'FAIL';
const errCodeOf = (r) => String(field(r, 'errCode') || '').toUpperCase();
const errMsgOf = (r) => String(field(r, 'errCodeDes') || field(r, 'returnMsg') || field(r, 'errMsg') || '');
const returnFail = (r) => field(r, 'returnCode') === 'FAIL';

/**
 * 评审4 P3-2：统一下单的业务参数（不含随机串）。微信要求「订单重入时参数值与原请求一致」，
 * 第一次发起前由 finance 把它存进付款记录（wxOrderParams），超时重试时原样复用，不重新计算 timeExpire / IP。
 */
function unifiedParams(p, openid, ctx) {
  return {
    body: String(p.title || '十一的面包订单').slice(0, 40),
    outTradeNo: p.paymentNo || p._id,
    spbillCreateIp: (ctx && ctx.CLIENTIP) || '127.0.0.1',
    subMchId: shop.MCH_ID,
    totalFee: p.amount,
    envId: cloud.getWXContext().ENV,
    functionName: 'payNotify',
    tradeType: 'JSAPI',
    openid,
    timeExpire: wxTime(Math.max(p.expireAt, Date.now() + MIN_PAY_WINDOW_MS)),
  };
}
async function unifiedPayment(p, openid, ctx) {
  if (unavailable()) bad('小店暂未开通在线收款');
  const params =
    p.wxOrderParams && typeof p.wxOrderParams === 'object' ? p.wxOrderParams : unifiedParams(p, openid, ctx);
  const r = await call('unifiedOrder', { ...params, nonceStr: nonce() });
  if (!success(r) || !r.payment) bad('发起支付失败：' + (errMsgOf(r) || '请稍后再试'));
  return r.payment;
}
async function unifiedOrder(o, openid, ctx) {
  const title = '十一的面包-' + ((o.items[0] && o.items[0].name) || '订单');
  return unifiedPayment({ paymentNo: o.orderNo, amount: o.total, expireAt: o.expireAt, title }, openid, ctx);
}
/** 查单：ORDERNOTEXIST 表示微信侧从未生成这笔单（统一下单失败），按未付款处理，不再抛错卡住取消。 */
async function query(paymentNo) {
  const r = await call('queryOrder', { subMchId: shop.MCH_ID, outTradeNo: paymentNo, nonceStr: nonce() });
  if (failed(r)) {
    if (!returnFail(r) && errCodeOf(r) === 'ORDERNOTEXIST') {
      return {
        paid: false,
        state: 'NOTEXIST',
        amount: null,
        paymentNo,
        openid: '',
        transactionId: '',
        summary: summarize(r),
      };
    }
    throw Object.assign(new BizError('微信查单尚未成功，请稍后重试'), { data: { summary: summarize(r) } });
  }
  const state = String(field(r, 'tradeState') || '');
  const rawAmount = field(r, 'totalFee', 'cashFee');
  return {
    paid: state === 'SUCCESS',
    state,
    amount: rawAmount === undefined ? null : Number(rawAmount),
    paymentNo: field(r, 'outTradeNo') || paymentNo,
    ...payerOf(r),
    transactionId: field(r, 'transactionId') || '',
    wxPaidAt: wxTimeMs(field(r, 'timeEnd', 'successTime', 'paidTime')),
    summary: summarize(r),
  };
}
/**
 * 评审3 P2-4：查单结果里的付款人。服务商模式下小程序 appid 下的 openid 是 sub_openid（优先，可信度最高）；
 * 普通商户或部分返回只有 openid（服务商模式下可能是服务商 appid 的 openid）；V3 风格放在 payer 对象里。
 * 返回 { openid, payerField }：payerField=sub_openid 表示明确的小程序付款人，openid 表示来源不确定，'' 表示缺失。
 */
function payerOf(r) {
  const payer = field(r, 'payer');
  const nested = payer && typeof payer === 'object' ? payer : {};
  const sub = field(r, 'subOpenid') || field(nested, 'subOpenid');
  if (sub) return { openid: String(sub), payerField: 'sub_openid' };
  const plain = field(r, 'openid', 'payerOpenid') || field(nested, 'openid', 'spOpenid');
  return plain ? { openid: String(plain), payerField: 'openid' } : { openid: '', payerField: '' };
}
/** 关单：已关闭或微信侧不存在都视为已关闭；已付款返回 paid，由调用方查单入账，不能取消。 */
async function close(paymentNo) {
  const r = await call('closeOrder', { subMchId: shop.MCH_ID, outTradeNo: paymentNo, nonceStr: nonce() });
  if (failed(r)) {
    const code = errCodeOf(r);
    if (!returnFail(r) && (code === 'ORDERCLOSED' || code === 'ORDERNOTEXIST')) return { closed: true, state: code };
    if (!returnFail(r) && code === 'ORDERPAID') return { closed: false, paid: true, state: code };
    bad('微信付款单关闭失败，请稍后核对后再操作');
  }
  return { closed: true };
}
// RM6：微信 V2 refund_desc 上限 80 字符；按 UTF-8 字节保守截到 80 字节以内，完整原因只存本地退款记录。
function refundDesc(reason) {
  let out = '';
  for (const ch of String(reason || '')
    .replace(/\s+/g, ' ')
    .trim()) {
    if (Buffer.byteLength(out + ch, 'utf8') > 80) break;
    out += ch;
  }
  return out;
}
// 退款错误分类：暂时性错误退避重试；确定性拒绝进入 failed 终态，由店主结案（重试 / 线下已退 / 撤销）。
// 评审4 P3-3：INVALID_REQ_TOO_MUCH（官方：确认业务正常后 1 分钟后再重试）按暂时性错误处理，并且至少等 1 分钟再提交（RETRY_AFTER_MS）。
// USER_ACCOUNT_ABNORMAL、TRADE_OVERDUE 等仍是确定性失败。
const TRANSIENT_REFUND = [
  'SYSTEMERROR',
  'BIZERR_NEED_RETRY',
  'FREQUENCY_LIMITED',
  'INVALID_REQ_TOO_MUCH',
  'NOTENOUGH',
  'TIMEOUT',
  'NETWORK',
  '',
];
const isTransientRefund = (code) => TRANSIENT_REFUND.includes(String(code || '').toUpperCase());
// 限频类错误：下次提交至少间隔的毫秒数（其他暂时性错误按通用退避）。
const RETRY_AFTER_MS = { INVALID_REQ_TOO_MUCH: 60e3, FREQUENCY_LIMITED: 60e3 };
const retryAfterMs = (code) => RETRY_AFTER_MS[String(code || '').toUpperCase()] || 0;
/** 申请退款。失败抛 BizError，data 带 { errCode, errMsg, transient, summary }，调用方据此记录原因并分类。 */
async function refund({ orderNo, refundNo, total, amount, reason }) {
  let r;
  try {
    r = await call('refund', {
      subMchId: shop.MCH_ID,
      nonceStr: nonce(),
      outTradeNo: orderNo,
      outRefundNo: refundNo,
      totalFee: total,
      refundFee: amount,
      refundDesc: refundDesc(reason) || undefined,
    });
  } catch (e) {
    if (e instanceof BizError) throw e;
    const errCode = e && e.code === 'TIMEOUT' ? 'TIMEOUT' : 'NETWORK';
    throw Object.assign(new BizError('退款请求未确认：' + ((e && e.message) || '网络异常')), {
      data: { errCode, errMsg: String((e && e.message) || '').slice(0, 100), transient: true },
    });
  }
  if (!success(r)) {
    const errCode = errCodeOf(r) || (returnFail(r) ? 'RETURN_FAIL' : '');
    // return_code=FAIL 多为参数或签名问题（如原因超长），按确定性失败处理，避免无限重提。
    const transient = !returnFail(r) && isTransientRefund(errCode);
    throw Object.assign(new BizError('退款尚未受理：' + (errMsgOf(r) || '请稍后核对')), {
      data: { errCode, errMsg: errMsgOf(r).slice(0, 120), transient, summary: summarize(r) },
    });
  }
  return { ok: true, summary: summarize(r) };
}
/**
 * 微信时间转毫秒；解析不了返回 0。评审3 P2-4：兼容多种形态——
 * yyyyMMddHHmmss / yyyy-MM-dd HH:mm:ss（北京时间，V2）、带时区的 RFC3339（V3，如 2026-11-26T23:59:50+08:00）、
 * 毫秒或秒时间戳（数字或 10/13 位数字串）。
 */
function wxTimeMs(v) {
  if (typeof v === 'number') return Number.isFinite(v) && v > 0 ? (v < 1e11 ? v * 1000 : v) : 0;
  const raw = String(v || '').trim();
  if (/^\d{13}$/.test(raw)) return Number(raw);
  if (/^\d{10}$/.test(raw)) return Number(raw) * 1000;
  if (/T.*(Z|[+-]\d{2}:?\d{2})$/i.test(raw)) {
    const t = Date.parse(raw);
    return Number.isFinite(t) ? t : 0;
  }
  const d = raw.replace(/\D/g, '');
  if (d.length < 14) return 0;
  const t =
    Date.UTC(+d.slice(0, 4), +d.slice(4, 6) - 1, +d.slice(6, 8), +d.slice(8, 10), +d.slice(10, 12), +d.slice(12, 14)) -
    8 * 3600e3;
  return Number.isFinite(t) ? t : 0;
}
/** 从查退款结果里取出这笔退款号对应的状态、实际退款金额（分，R2 P3-4）与成功时间。 */
function refundStatusOf(r, refundNo) {
  const count = Number(field(r, 'refundCount')) || 0;
  let status = '',
    amount,
    successTime;
  for (let i = 0; i < Math.max(1, count) && !status; i++) {
    if (count <= 1 || field(r, 'outRefundNo' + i) === refundNo) {
      status = field(r, 'refundStatus' + i) || '';
      amount = field(r, 'refundFee' + i);
      successTime = field(r, 'refundSuccessTime' + i);
    }
  }
  status = status || field(r, 'refundStatus') || '';
  if (amount === undefined && count <= 1) amount = field(r, 'refundFee');
  if (successTime === undefined) successTime = field(r, 'refundSuccessTime');
  const list = field(r, 'refundList');
  if (Array.isArray(list)) {
    const row = list.find((x) => field(x, 'outRefundNo') === refundNo) || (list.length === 1 ? list[0] : null);
    if (row) {
      status = field(row, 'refundStatus') || status;
      if (field(row, 'refundFee') !== undefined) amount = field(row, 'refundFee');
      successTime = field(row, 'refundSuccessTime') || successTime;
    }
  }
  status = String(status || 'UNKNOWN').toUpperCase();
  const n = amount === undefined || amount === null || amount === '' ? null : Number(amount);
  return {
    status: status === 'CLOSED' ? 'REFUNDCLOSE' : status,
    amount: Number.isSafeInteger(n) ? n : null,
    successAt: wxTimeMs(successTime),
  };
}
/**
 * 查询退款，返回 { status, amount, successAt, summary }（amount 为微信实际退款金额，查不到为 null）：SUCCESS / PROCESSING / REFUNDCLOSE / CHANGE / NOT_FOUND / UNKNOWN。
 * NOT_FOUND 表示微信确认没有这笔退款（REFUNDNOTEXIST），可以安全地重提或撤销；UNKNOWN 表示没查清。
 */
async function queryRefund(refundNo) {
  const name = cloud.cloudPay.queryRefund ? 'queryRefund' : cloud.cloudPay.refundQuery ? 'refundQuery' : '';
  if (!name) bad('微信退款查询接口未配置，退款等待核对');
  const r = await call(name, { subMchId: shop.MCH_ID, outRefundNo: refundNo, nonceStr: nonce() });
  if (!success(r)) {
    if (!returnFail(r) && errCodeOf(r) === 'REFUNDNOTEXIST')
      return { status: 'NOT_FOUND', refundNo, summary: summarize(r) };
    return {
      status: 'UNKNOWN',
      refundNo,
      errCode: errCodeOf(r),
      errMsg: errMsgOf(r).slice(0, 120),
      summary: summarize(r),
    };
  }
  return { ...refundStatusOf(r, refundNo), refundNo, summary: summarize(r) };
}
/**
 * R2 P2-2：下载微信对账单（V2 downloadbill：billType=SUCCESS 交易 / REFUND 退款，billDate=yyyyMMdd 北京时间）。
 * 返回 { text, key }（原始 CSV 文本与它所在的返回字段名）、{ text: '', noBill: true }（微信明确报 No Bill Exist）或 { unsupported: true }（云支付没有该接口）。
 * 其他失败抛 BizError，调用方降级并告警。
 * 评审4 P3-1：官方文档没写明云支付成功时把账单放在哪个键。先认常见键名，再在返回对象（含一层嵌套）里找「像账单」的文本
 * （含表头「交易时间」）；返回 SUCCESS 却认不出账单文本时不再当作“当天没有账单”，而是抛「返回格式无法识别」并带键名摘要，由对账告警。
 */
const BILL_KEYS = ['data', 'billdata', 'content', 'filecontent', 'text'];
const asText = (v) =>
  typeof v === 'string'
    ? v
    : Buffer.isBuffer(v)
      ? v.toString('utf8')
      : v instanceof ArrayBuffer || ArrayBuffer.isView(v)
        ? Buffer.from(v.buffer || v, v.byteOffset || 0, v.byteLength).toString('utf8')
        : null;
const looksLikeBill = (t) => typeof t === 'string' && /交易时间/.test(t.slice(0, 400));
function billTextOf(r, prefix = '', depth = 0) {
  if (!r || typeof r !== 'object' || Buffer.isBuffer(r) || ArrayBuffer.isView(r)) return null;
  const keys = Object.keys(r);
  for (const k of keys) {
    const t = BILL_KEYS.includes(norm(k)) ? asText(r[k]) : null;
    if (t !== null && t.trim()) return { text: t, key: prefix + k };
  }
  for (const k of keys) {
    const t = asText(r[k]);
    if (looksLikeBill(t)) return { text: t, key: prefix + k };
  }
  if (depth < 1) {
    for (const k of keys) {
      const hit = r[k] && typeof r[k] === 'object' ? billTextOf(r[k], prefix + k + '.', depth + 1) : null;
      if (hit) return hit;
    }
  }
  return null;
}
async function downloadBill({ billDate, billType }) {
  // 评审3 P2-4：接口名未经真实环境确认，兼容 downloadBill / downloadbill；都没有就降级（不抛错）。
  const name = ['downloadBill', 'downloadbill'].find((n) => typeof cloud.cloudPay[n] === 'function');
  if (!name) return { unsupported: true };
  const r = await call(name, { subMchId: shop.MCH_ID, billDate, billType, nonceStr: nonce() });
  const direct = asText(r);
  if (direct !== null) {
    if (/^\s*no\s*bill\s*exist/i.test(direct)) return { text: '', noBill: true };
    if (direct.trim()) return { text: direct, key: '' };
  }
  const hit = billTextOf(r);
  if (hit) return hit;
  const msg = errMsgOf(r);
  if (/no\s*bill\s*exist/i.test(msg) || ['NO_BILL', 'NOBILL'].includes(errCodeOf(r))) return { text: '', noBill: true };
  if (failed(r))
    throw Object.assign(new BizError('下载微信对账单失败：' + (msg || errCodeOf(r) || '未知原因')), {
      data: { summary: summarize(r) },
    });
  const summary = summarize(r);
  throw Object.assign(
    new BizError('微信对账单返回格式无法识别（返回键：' + (summary.keys || summary.kind || '无') + '）'),
    { data: { summary, unrecognized: true } },
  );
}
module.exports = {
  downloadBill,
  isMock,
  unavailable,
  currentEnv,
  mockEnvAllowed,
  mockEnvLooksTest,
  mockConfirmed,
  assertMockConfirmed,
  MIN_PAY_WINDOW_MS,
  PAY_TIMEOUT_MS,
  wxTime,
  unifiedOrder,
  unifiedPayment,
  unifiedParams,
  query,
  close,
  refund,
  queryRefund,
  refundDesc,
  wxTimeMs,
  payerOf,
  isTransientRefund,
  retryAfterMs,
  summarize,
  field,
};
