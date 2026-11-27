// P3-2 复现：lib/integrations/http.js 注释说 TIMEOUT_MS(8秒) 是“单次平台请求上限，fulfillment 的运单租约和单轮时间预算按它推算”
// （fulfillment.js WORST_SHIPMENT_MS = 3*TIMEOUT_MS+6000），但 req.setTimeout 在 Node 里是“套接字空闲超时”：
// 平台每隔几秒吐一点数据，整次请求可以远超 8 秒直到云函数 60 秒被杀。tools/test/integrations.test.js 的桩把
// setTimeout 当成总时长计时器，测不出来。这里用本机真实 TCP（把 https.request 换成 http.request，套接字超时语义不变）。
// 用例通过 = 问题仍存在（约 10 秒：每 2.5 秒一段，共 5 段）。
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const http = require('http');
const https = require('https');
const { ROOT } = require('./env');
const client = require(path.join(ROOT, 'cloudfunctions/api/lib/integrations/http.js'));

test('P3-2 平台慢速吐数据时，单次请求超过 TIMEOUT_MS 仍不超时', async () => {
  const STEP = 2500;
  const server = http.createServer((req, res) => {
    req.resume();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    const parts = ['{', '"a"', ':', '1', '}'];
    let i = 0;
    const tick = () => {
      if (i < parts.length - 1) {
        res.write(parts[i++]);
        setTimeout(tick, STEP);
      } else res.end(parts[i]);
    };
    tick();
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const realRequest = https.request;
  https.request = (url, opts, cb) => http.request(url.replace(/^https:/, 'http:'), opts, cb);
  try {
    const t0 = Date.now();
    const out = await client.postJSON('https://127.0.0.1:' + server.address().port + '/x', {});
    const ms = Date.now() - t0;
    assert.deepEqual(out, { a: 1 });
    assert.ok(
      ms > client.TIMEOUT_MS,
      '耗时 ' + ms + 'ms 未超过 TIMEOUT_MS=' + client.TIMEOUT_MS + '（已有总时长上限）',
    );
  } finally {
    https.request = realRequest;
    server.close();
  }
});
