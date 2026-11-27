// 评审2 P2-7：物流平台适配器（http / 达达 / 快递100）的分支覆盖。只打桩，不连任何真实平台。
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const https = require('https');
const { EventEmitter } = require('events');
const http = require('../../cloudfunctions/api/lib/integrations/http');
const dada = require('../../cloudfunctions/api/lib/integrations/dada');
const kuaidi = require('../../cloudfunctions/api/lib/integrations/kuaidi100');

// ---------- http.js：打桩 https.request ----------
const realRequest = https.request;
let last;
/** behaviour(res, req) 决定平台怎么回；返回 'timeout' 表示不回应、触发超时回调。 */
function stubHttps(behaviour) {
  https.request = (url, opts, onResponse) => {
    const req = new EventEmitter();
    last = { url, opts, body: null };
    req.destroy = (err) => {
      if (req.destroyed) return;
      req.destroyed = true;
      setImmediate(() => req.emit('error', err || new Error('destroyed')));
    };
    req.setTimeout = (ms, cb) => {
      req.timeoutMs = ms;
      req.onTimeout = cb;
    };
    req.end = (data) => {
      last.body = data.toString('utf8');
      const res = new EventEmitter();
      setImmediate(() => {
        const mode = behaviour(res, req);
        if (mode === 'timeout') return req.onTimeout();
        onResponse(res);
        mode();
      });
    };
    return req;
  };
}
const respond = (status, chunks) => (res, req) => {
  res.statusCode = status;
  return () => {
    for (const c of chunks) {
      if (req.destroyed) return;
      res.emit('data', Buffer.from(c));
    }
    if (!req.destroyed) res.emit('end');
  };
};
test.afterEach(() => {
  https.request = realRequest;
});

test('http：2xx JSON 正常解析；postJSON / postForm 的请求体与头正确', async () => {
  stubHttps(respond(200, ['{"ok":', 'true}']));
  assert.deepEqual(await http.postJSON('https://x.test/a', { a: 1 }), { ok: true });
  assert.equal(last.body, '{"a":1}');
  assert.match(last.opts.headers['Content-Type'], /application\/json/);
  assert.equal(last.opts.headers['Content-Length'], Buffer.byteLength('{"a":1}'));
  assert.equal(last.opts.method, 'POST');
  stubHttps(respond(201, ['{"v":"中"}']));
  assert.deepEqual(await http.postForm('https://x.test/b', { k: 'a b', z: '中' }), { v: '中' });
  assert.equal(last.body, 'k=a+b&z=%E4%B8%AD');
  assert.match(last.opts.headers['Content-Type'], /x-www-form-urlencoded/);
});

test('http：非 2xx、返回不是 JSON 都按“不确定”拒绝（由业务查单，不盲目重发）', async () => {
  stubHttps(respond(502, ['bad gateway']));
  await assert.rejects(
    http.postJSON('https://x.test', {}),
    (e) => e.uncertain === true && /暂时不可用/.test(e.message),
  );
  stubHttps(respond(200, ['<html>']));
  await assert.rejects(http.postJSON('https://x.test', {}), (e) => e.uncertain === true && /格式异常/.test(e.message));
});

test('http：响应超过 1MB 中断请求并按不确定拒绝', async () => {
  const big = 'x'.repeat(600 * 1024);
  stubHttps(respond(200, [big, big, big]));
  await assert.rejects(http.postJSON('https://x.test', {}), (e) => e.uncertain === true && /未确认/.test(e.message));
});

test('评审3 P3-14：响应过大时即便 req.destroy 不再触发 error 也立即拒绝，并销毁响应流（不挂到云函数超时）', async () => {
  const big = 'x'.repeat(600 * 1024);
  let resDestroyed = false;
  stubHttps((res, req) => {
    req.destroy = () => {
      req.destroyed = true;
    }; // 响应阶段销毁：真实 Node 不一定再发 'error'
    res.destroy = () => {
      resDestroyed = true;
    };
    return respond(200, [big, big, big])(res, req);
  });
  const hang = new Promise((resolve) => setTimeout(() => resolve('hang'), 500));
  const r = await Promise.race([
    http.postJSON('https://x.test', {}).then(
      () => 'resolved',
      (e) => e,
    ),
    hang,
  ]);
  assert.ok(r instanceof Error, '应当拒绝，实际：' + r);
  assert.equal(r.uncertain, true);
  assert.match(r.message, /过大/);
  assert.equal(resDestroyed, true);
});

test('http：超时（TIMEOUT_MS）中断请求并按不确定拒绝；网络错误同样不确定', async () => {
  stubHttps(() => 'timeout');
  await assert.rejects(http.postJSON('https://x.test', {}), (e) => e.uncertain === true);
  stubHttps((res, req) => () => req.emit('error', new Error('ECONNRESET')));
  await assert.rejects(http.postForm('https://x.test', {}), (e) => e.uncertain === true && /查单确认/.test(e.message));
  assert.equal(http.TIMEOUT_MS, 8000);
});

// ---------- 达达 / 京东秒送：打桩 http.postJSON ----------
const realJSON = http.postJSON,
  realForm = http.postForm;
test.afterEach(() => {
  http.postJSON = realJSON;
  http.postForm = realForm;
});
const cfg = {
  appKey: 'ak',
  appSecret: 'sec',
  sourceId: 73753,
  environment: 'sandbox',
  shopNo: 'S1',
  callbackUrl: 'https://cb',
  cargoType: 1,
};
const shipment = {
  businessId: 'B1',
  goodsAmount: 3600,
  weightKg: 1,
  orderIds: ['O1', 'O2'],
  quoteId: 'Q1',
  receiver: {
    name: '张三',
    phone: '13800000000',
    province: '浙江省',
    city: '杭州市',
    district: '西湖区',
    detail: '1号',
    lat: 30,
    lng: 120,
  },
  items: [{ name: '卷', skuName: '小', productId: 'p', skuId: 's', qty: 2 }],
};
function stubDada(result, sink = []) {
  http.postJSON = async (url, data) => {
    sink.push({ url, data, body: JSON.parse(data.body) });
    return typeof result === 'function' ? result(data) : result;
  };
  return sink;
}
const ok = (result) => ({ status: 'success', code: 0, result });

test('达达 sign：按 key 排序拼接、首尾加密钥、MD5 大写，忽略 signature 字段', () => {
  const data = { b: 2, a: '1', signature: 'old' };
  const expect = crypto.createHash('md5').update('seca1b2sec').digest('hex').toUpperCase();
  assert.equal(dada.sign(data, 'sec'), expect);
});

test('达达 quote：请求体与签名正确、元转分；缺询价单号或报价无效时报错', async () => {
  const sink = stubDada(ok({ deliveryNo: 'D9', fee: 12.5 }));
  const q = await dada.quote(cfg, shipment);
  assert.equal(q.quoteId, 'D9');
  assert.equal(q.fee, 1250);
  assert.ok(q.expiresAt > q.quotedAt);
  const sent = sink[0];
  assert.equal(sent.url, 'https://newopen.ndev.imdada.cn/api/order/queryDeliverFee');
  assert.equal(sent.data.signature, dada.sign(sent.data, 'sec'));
  assert.equal(sent.body.cargo_price, 36);
  assert.equal(sent.body.cargo_num, 2);
  assert.equal(sent.body.receiver_address, '浙江省杭州市西湖区1号');
  assert.equal(sent.body.info, 'O1、O2');
  assert.equal(sent.body.product_list[0].src_product_no, 'p:s');
  stubDada(ok({ fee: 1 }));
  await assert.rejects(dada.quote(cfg, shipment), /询价单号/);
  stubDada(ok({ deliveryNo: 'D', fee: -1 }));
  await assert.rejects(dada.quote(cfg, shipment), /有效配送报价/);
  stubDada(ok({ deliveryNo: 'D', fee: 'abc' }));
  await assert.rejects(
    dada.quote(cfg, { ...shipment, receiver: { ...shipment.receiver, district: '' } }),
    /有效配送报价/,
  );
});

test('达达 call：平台失败带 providerCode；明确拒绝码确定失败，其余（含 500、未知码）不确定；生产环境走正式地址', async () => {
  stubDada({ status: 'fail', code: 2003, msg: '参数错误' });
  await assert.rejects(
    dada.create(cfg, shipment),
    (e) => e.providerCode === 2003 && e.uncertain === false && /参数错误/.test(e.message),
  );
  stubDada({ status: 'fail', code: 2076, msg: '询价单已失效' });
  await assert.rejects(dada.create(cfg, shipment), (e) => e.providerCode === 2076 && e.uncertain === true);
  stubDada({ status: 'fail', code: 500 });
  await assert.rejects(dada.create(cfg, shipment), (e) => e.uncertain === true && /请求未成功/.test(e.message));
  const sink = stubDada({ status: 'success', code: 0 });
  assert.deepEqual(await dada.create({ ...cfg, environment: 'production' }, shipment), { accepted: true });
  assert.equal(sink[0].url, 'https://newopen.imdada.cn/api/order/addAfterQuery');
  assert.equal(sink[0].body.deliveryNo, 'Q1');
});

test('达达 query：正常、2005 不存在、编号不符、状态无法识别、费用无效', async () => {
  stubDada(ok({ orderId: 'B1', statusCode: 3, transporterName: '李', transporterPhone: '1', actualFee: 8.8 }));
  const r = await dada.query(cfg, shipment);
  assert.equal(r.exists, true);
  assert.equal(r.status, 3);
  assert.equal(r.actualFee, 880);
  assert.equal(r.riderName, '李');
  stubDada(ok({ statusCode: 1 }));
  assert.equal((await dada.query(cfg, shipment)).actualFee, null);
  stubDada({ status: 'fail', code: 2005, msg: '订单不存在' });
  assert.deepEqual(await dada.query(cfg, shipment), { exists: false });
  stubDada(ok({ orderId: 'OTHER', statusCode: 1 }));
  await assert.rejects(dada.query(cfg, shipment), (e) => e.uncertain && /编号不一致/.test(e.message));
  // 评审6-订单 P2-2：整数状态码（含 7、6 与未知码）原样返回，由 applyDadaResult 统一处理；只有非整数才算无法识别
  stubDada(ok({ statusCode: 77 }));
  assert.equal((await dada.query(cfg, shipment)).status, 77);
  stubDada(ok({ statusCode: '7' }));
  assert.equal((await dada.query(cfg, shipment)).status, 7);
  for (const bad of [undefined, null, '', 'abc', 1.5]) {
    stubDada(ok({ statusCode: bad }));
    await assert.rejects(dada.query(cfg, shipment), (e) => e.uncertain && /无法识别/.test(e.message));
  }
  stubDada(ok({ statusCode: 4, actualFee: -2 }));
  await assert.rejects(dada.query(cfg, shipment), /实际配送费用/);
  stubDada({ status: 'fail', code: 9999 });
  await assert.rejects(dada.query(cfg, shipment), (e) => e.providerCode === 9999);
});

test('达达 cancel：扣费元转分；扣费无法识别时不确定', async () => {
  stubDada(ok({ deduct_fee: 2 }));
  assert.deepEqual(await dada.cancel(cfg, shipment), { cancelled: true, fee: 200 });
  stubDada(ok({}));
  assert.deepEqual(await dada.cancel(cfg, shipment), { cancelled: true, fee: null });
  stubDada(ok({ deduct_fee: 'x' }));
  await assert.rejects(dada.cancel(cfg, shipment), (e) => e.uncertain === true);
});

test('达达 verifyCallback：按三个字段排序 MD5，大小写不敏感，长度不符直接 false', () => {
  const d = { client_id: 'c', order_id: 'o', update_time: 1 };
  const sig = crypto.createHash('md5').update(['c', 'o', '1'].sort().join('')).digest('hex');
  assert.equal(dada.verifyCallback({ ...d, signature: sig.toUpperCase() }), true);
  assert.equal(dada.verifyCallback({ ...d, signature: 'abc' }), false);
  assert.equal(dada.verifyCallback({ ...d, signature: sig.replace(/.$/, sig.endsWith('0') ? '1' : '0') }), false);
});

// ---------- 快递100 ----------
const kcfg = {
  key: 'k',
  secret: 's',
  printerId: 'P',
  callbackUrl: 'https://cb',
  sender: { name: '店', phone: '1', address: '杭州' },
  carriers: [{ code: 'shunfeng', partnerId: 'pid', net: '', expType: '标快' }],
};
const kship = { ...shipment, carrier: 'shunfeng', callbackSalt: 'salt', waybill: 'SF1', taskId: 'T1' };
function stubForm(result, sink = []) {
  http.postForm = async (url, data) => {
    sink.push({ url, data });
    return typeof result === 'function' ? result(data) : result;
  };
  return sink;
}

test('快递100 create：签名为 MD5(param+t+key+secret) 大写；缺单号或任务号不确定；平台失败 code=-1 不确定', async () => {
  const sink = stubForm({
    success: true,
    code: 200,
    data: { kuaidinum: 'SF1', taskId: 'T1', label: 'u', kdComOrderNum: 'C' },
  });
  assert.deepEqual(await kuaidi.create(kcfg, kship), {
    waybill: 'SF1',
    taskId: 'T1',
    labelUrl: 'u',
    carrierOrderId: 'C',
  });
  const d = sink[0].data;
  assert.equal(d.sign, kuaidi.md5(d.param + d.t + 'k' + 's'));
  assert.equal(JSON.parse(d.param).partnerId, 'pid');
  assert.ok(!('net' in JSON.parse(d.param)), '空字段不发送');
  stubForm({ success: true, code: 30011, data: { kuaidinum: 'SF1' } });
  await assert.rejects(kuaidi.create(kcfg, kship), (e) => e.uncertain === true);
  stubForm({ success: false, code: -1, message: '系统繁忙' });
  await assert.rejects(kuaidi.create(kcfg, kship), (e) => e.uncertain === true && e.providerCode === -1);
  stubForm({ success: false, code: 400 });
  await assert.rejects(kuaidi.create(kcfg, kship), (e) => e.uncertain === false && /请求未成功/.test(e.message));
  await assert.rejects(kuaidi.create(kcfg, { ...kship, carrier: 'yuantong' }), /网点授权/);
});

test('快递100 print / cancel / subscribe', async () => {
  let sink = stubForm({ success: true, code: 200 });
  assert.deepEqual(await kuaidi.print(kcfg, kship), { accepted: true });
  assert.equal(sink[0].data.method, 'printOld');
  assert.deepEqual(JSON.parse(sink[0].data.param), { taskId: 'T1', siid: 'P' });
  sink = stubForm({ success: true, code: 200 });
  assert.deepEqual(await kuaidi.cancel(kcfg, kship), { cancelled: true });
  const p = JSON.parse(sink[0].data.param);
  assert.equal(p.kuaidinum, 'SF1');
  assert.equal(p.partnerId, 'pid');
  assert.equal(p.reason, '店铺取消未交寄包裹');
  sink = stubForm({ result: true });
  assert.deepEqual(await kuaidi.subscribe({ ...kcfg, trackingKey: 'tk' }, kship), { accepted: true });
  assert.equal(JSON.parse(sink[0].data.param).key, 'tk');
  stubForm({ result: false, returnCode: 501 });
  assert.deepEqual(await kuaidi.subscribe(kcfg, kship), { accepted: true }, '501 重复订阅视为已订阅');
  stubForm({ result: false, returnCode: 500, message: '参数错' });
  await assert.rejects(kuaidi.subscribe(kcfg, kship), /物流订阅：参数错/);
});

test('快递100 verifyCallback：MD5(param+salt) 大写比较', () => {
  const salt = 'salt-0123456789abcdef';
  const sig = kuaidi.md5('{"a":1}' + salt);
  assert.equal(kuaidi.verifyCallback('{"a":1}', sig.toLowerCase(), salt), true);
  assert.equal(kuaidi.verifyCallback('{"a":1}', sig, 'other-0123456789abcdef'), false);
  assert.equal(kuaidi.verifyCallback('{"a":1}', '', salt), false);
});
