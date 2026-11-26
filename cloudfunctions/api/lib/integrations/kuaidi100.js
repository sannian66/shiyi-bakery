const crypto = require('crypto');
const http = require('./http');

// 官方文档：/document/dianzimiandanV2、/document/dianzimiandanquxiao。
const LABEL_URL = 'https://api.kuaidi100.com/label/order';
const POLL_URL = 'https://poll.kuaidi100.com/poll';
/**
 * P2-4：只有官方返回码表里明确是“请求被拒、没有出单”的码才算确定失败（白名单，可改正后用原业务号重试）：
 * 400 参数错误、502 敏感词拦截、503 验签失败、600/601 授权或面单账号错误、602 面单余额不足、603 无法获取行政信息、
 * 604/605 不支持子单/回单、606 业务类型错误、607 收件人电话为空、610 菜鸟授权过期（api.kuaidi100.com/document/5f0ff6adbc8da837cbd8aef8 §1.6）。
 * 500（快递100间歇异常）、501（重复提交）、697/699、-1、网络错误及未知码都可能已经出单：标为不确定，转人工核对，不自动重新取号。
 */
const REJECTED_CODES = [400, 502, 503, 600, 601, 602, 603, 604, 605, 606, 607, 610];
const md5 = (s) => crypto.createHash('md5').update(s).digest('hex').toUpperCase();

async function call(config, method, data) {
  const param = JSON.stringify(data),
    t = String(Date.now());
  const r = await http.postForm(LABEL_URL, {
    method,
    key: config.key,
    t,
    param,
    sign: md5(param + t + config.key + config.secret),
  });
  if (!r.success || ![200, 30011].includes(Number(r.code))) {
    const uncertain = !REJECTED_CODES.includes(Number(r.code));
    throw Object.assign(new Error('快递100：' + String(r.message || '请求未成功').slice(0, 150)), {
      providerCode: r.code,
      uncertain,
    });
  }
  return r.data || {};
}

function createPayload(config, shipment) {
  const c = (config.carriers || []).find((x) => x.code === shipment.carrier);
  if (!c) throw new Error('此快递尚未配置网点授权');
  const a = shipment.receiver;
  return {
    ...Object.fromEntries(
      [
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
      ]
        .filter((k) => c[k])
        .map((k) => [k, c[k]]),
    ),
    kuaidicom: c.code,
    printType: 'ORDERFIRST',
    siid: config.printerId,
    recMan: {
      name: a.name,
      mobile: a.phone,
      printAddr: [a.province, a.city, a.district, a.detail].filter(Boolean).join(''),
    },
    sendMan: { name: config.sender.name, mobile: config.sender.phone, printAddr: config.sender.address },
    cargo: shipment.items
      .map((i) => i.name)
      .join('、')
      .slice(0, 80),
    weight: shipment.weightKg,
    count: 1,
    orderId: shipment.businessId,
    reorder: false,
    callBackUrl: config.callbackUrl,
    salt: shipment.callbackSalt,
    needImage: true,
    needSubscribe: false,
    remark: shipment.orderIds.join('、').slice(0, 100),
  };
}

async function create(config, shipment) {
  const data = await call(config, 'order', createPayload(config, shipment));
  if (!data.kuaidinum || !data.taskId)
    throw Object.assign(new Error('平台已受理但缺少单号或打印任务号，请核对后重试'), { uncertain: true });
  return {
    waybill: String(data.kuaidinum),
    taskId: String(data.taskId),
    labelUrl: String(data.label || ''),
    carrierOrderId: String(data.kdComOrderNum || ''),
  };
}
async function print(config, shipment) {
  await call(config, 'printOld', { taskId: shipment.taskId, siid: config.printerId });
  return { accepted: true }; // 受理不等于实际打印成功，等待签名回调。
}
async function cancel(config, shipment) {
  const original = createPayload(config, shipment);
  const data = Object.fromEntries(
    ['partnerId', 'partnerKey', 'partnerSecret', 'partnerName', 'net', 'code', 'checkMan', 'expType']
      .filter((k) => original[k])
      .map((k) => [k, original[k]]),
  );
  await call(config, 'cancel', {
    ...data,
    kuaidicom: shipment.carrier,
    kuaidinum: shipment.waybill,
    orderId: shipment.carrierOrderId || undefined,
    reason: '店铺取消未交寄包裹',
  });
  return { cancelled: true };
}
async function subscribe(config, shipment) {
  const param = JSON.stringify({
    company: shipment.carrier,
    number: shipment.waybill,
    key: config.trackingKey || config.key,
    from: config.sender.address,
    to: [shipment.receiver.province, shipment.receiver.city, shipment.receiver.district].filter(Boolean).join(''),
    parameters: { callbackurl: config.callbackUrl, salt: shipment.callbackSalt, phone: shipment.receiver.phone },
  });
  const r = await http.postForm(POLL_URL, { schema: 'json', param });
  if (!r.result && Number(r.returnCode) !== 501)
    throw new Error('物流订阅：' + String(r.message || '未成功').slice(0, 100));
  return { accepted: true };
}
// 评审4 P3-3：运单缺盐或盐太短（手工导入、迁移、以后改代码漏写）时一律验签失败，不能用 md5(param+'undefined') 伪造回调。
const MIN_SALT_LEN = 16;
function verifyCallback(param, sign, salt) {
  if (typeof salt !== 'string' || salt.length < MIN_SALT_LEN) return false;
  const expected = md5(String(param) + salt),
    actual = String(sign || '').toUpperCase();
  return actual.length === expected.length && crypto.timingSafeEqual(Buffer.from(actual), Buffer.from(expected));
}

module.exports = { REJECTED_CODES, create, print, cancel, subscribe, createPayload, verifyCallback, md5 };
