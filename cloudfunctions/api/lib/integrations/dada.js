const crypto = require('crypto');
const http = require('./http');

// 京东秒送现行开发文档：newopen.imdada.cn/#/development/file/{api,algorithm,readyAdd,addAfterQuery,statusQuery,order}
const HOSTS = { sandbox: 'https://newopen.ndev.imdada.cn', production: 'https://newopen.imdada.cn' };
/**
 * P2-4：接口返回码表里明确是“参数/签名/账号/门店配置问题、请求未受理”的码才算确定失败（白名单）：
 * 999 系统维护暂不能发单、1994–2004 格式/参数/app_key/商户/签名/门店编号错误、2006 回调地址不存在、2007–2010 参数缺失、
 * 2013 参数异常、2043 门店未审核、2044 城市未开通、2045 支付账号不存在、2047 运费服务不可用。
 * -1 系统异常、500、2012 订单处理中、网络错误及其他未知码都可能已经下单：标为不确定，先认证查单或转人工，不自动重发。
 * （2005 订单不存在只在查单时作为“没下过单”的确定结果使用，见 query。）
 */
const REJECTED_CODES = [
  999, 1994, 1995, 1996, 1997, 1998, 1999, 2000, 2001, 2002, 2003, 2004, 2006, 2007, 2008, 2009, 2010, 2013, 2043, 2044,
  2045, 2047,
];
const md5 = (s) => crypto.createHash('md5').update(s).digest('hex');
function sign(data, secret) {
  return md5(
    secret +
      Object.keys(data)
        .filter((k) => k !== 'signature')
        .sort()
        .map((k) => k + String(data[k]))
        .join('') +
      secret,
  ).toUpperCase();
}
async function call(config, path, body) {
  const data = {
    app_key: config.appKey,
    timestamp: String(Math.floor(Date.now() / 1000)),
    format: 'json',
    v: '1.0',
    source_id: String(config.sourceId),
    body: JSON.stringify(body),
  };
  data.signature = sign(data, config.appSecret);
  const r = await http.postJSON(HOSTS[config.environment] + path, data);
  if (r.status !== 'success' || Number(r.code) !== 0) {
    const uncertain = !REJECTED_CODES.includes(Number(r.code));
    throw Object.assign(new Error('京东秒送：' + String(r.msg || '请求未成功').slice(0, 150)), {
      providerCode: r.code,
      uncertain,
    });
  }
  return r.result || {};
}
async function quote(config, shipment) {
  const a = shipment.receiver;
  const r = await call(config, '/api/order/queryDeliverFee', {
    shop_no: config.shopNo,
    origin_id: shipment.businessId,
    cargo_price: shipment.goodsAmount / 100,
    is_prepay: 0,
    receiver_name: a.name,
    receiver_phone: a.phone,
    receiver_address: [a.province, a.city, a.district, a.detail].filter(Boolean).join(''),
    receiver_lat: a.lat,
    receiver_lng: a.lng,
    cargo_weight: shipment.weightKg,
    cargo_num: shipment.items.reduce((s, i) => s + i.qty, 0),
    callback: config.callbackUrl,
    cargo_type: Number(config.cargoType) || undefined,
    product_list: shipment.items.map((i) => ({
      sku_name: [i.name, i.skuName].filter(Boolean).join(' '),
      src_product_no: i.productId + ':' + i.skuId,
      count: i.qty,
      unit: '件',
    })),
    info: shipment.orderIds.join('、'),
  });
  if (!r.deliveryNo) throw new Error('平台未返回询价单号');
  if (!Number.isFinite(Number(r.fee)) || Number(r.fee) < 0) throw new Error('平台未返回有效配送报价');
  return {
    quoteId: String(r.deliveryNo),
    fee: Math.round(Number(r.fee) * 100),
    quotedAt: Date.now(),
    expiresAt: Date.now() + 3 * 60e3,
  };
}
async function create(config, shipment) {
  await call(config, '/api/order/addAfterQuery', { deliveryNo: shipment.quoteId });
  return { accepted: true };
}
async function query(config, shipment) {
  try {
    const r = await call(config, '/api/order/status/query', { order_id: shipment.businessId });
    if (r.orderId && String(r.orderId) !== shipment.businessId)
      throw Object.assign(new Error('平台查单编号不一致'), { uncertain: true });
    // 评审6-订单 P2-2：接口层只校验状态码是整数，不按白名单拒绝；已过期（7）、6 与未知码原样交给
    // fulfillment.applyDadaResult 的映射表与 applyUnknownDadaStatus（记运单异常、首页告警、未知码写 errors）。
    const code = r.statusCode === null || r.statusCode === '' ? NaN : Number(r.statusCode);
    if (!Number.isSafeInteger(code)) throw Object.assign(new Error('平台查单状态无法识别'), { uncertain: true });
    const actualFee = r.actualFee === undefined || r.actualFee === null ? null : Math.round(Number(r.actualFee) * 100);
    if (actualFee !== null && (!Number.isSafeInteger(actualFee) || actualFee < 0))
      throw Object.assign(new Error('平台实际配送费用无法识别'), { uncertain: true });
    return {
      exists: true,
      status: code,
      riderName: String(r.transporterName || ''),
      riderPhone: String(r.transporterPhone || ''),
      actualFee,
      provider: r,
    };
  } catch (e) {
    // 官方示例明确 2005 表示订单不存在；其它错误不能当作“没下单”。
    if (Number(e.providerCode) === 2005) return { exists: false };
    throw e;
  }
}
async function cancel(config, shipment) {
  const r = await call(config, '/api/order/formalCancel', {
    order_id: shipment.businessId,
    cancel_reason_id: 10000,
    cancel_reason: '店铺取消未取货订单',
  });
  const fee = r.deduct_fee === undefined || r.deduct_fee === null ? null : Math.round(Number(r.deduct_fee) * 100);
  if (fee !== null && (!Number.isSafeInteger(fee) || fee < 0))
    throw Object.assign(new Error('平台取消费用无法识别，请核对'), { uncertain: true });
  return { cancelled: true, fee };
}
function verifyCallback(data) {
  const expected = md5([data.client_id, data.order_id, data.update_time].map(String).sort().join(''));
  const actual = String(data.signature || '').toLowerCase();
  return actual.length === expected.length && crypto.timingSafeEqual(Buffer.from(actual), Buffer.from(expected));
}

module.exports = { REJECTED_CODES, quote, create, query, cancel, verifyCallback, sign };
