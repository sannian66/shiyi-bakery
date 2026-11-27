const crypto = require('crypto');
const http = require('./http');

// 官方文档：/document/dianzimiandanV2、/document/dianzimiandanquxiao。
const LABEL_URL = 'https://api.kuaidi100.com/label/order';
const POLL_URL = 'https://poll.kuaidi100.com/poll';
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
    throw Object.assign(new Error('快递100：' + String(r.message || '请求未成功').slice(0, 150)), {
      providerCode: r.code,
      uncertain: Number(r.code) === -1,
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
function verifyCallback(param, sign, salt) {
  const expected = md5(String(param) + salt),
    actual = String(sign || '').toUpperCase();
  return actual.length === expected.length && crypto.timingSafeEqual(Buffer.from(actual), Buffer.from(expected));
}

module.exports = { create, print, cancel, subscribe, createPayload, verifyCallback, md5 };
