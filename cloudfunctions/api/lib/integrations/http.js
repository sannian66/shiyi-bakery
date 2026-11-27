const https = require('https');

// 单次平台请求上限（从发起到收完响应的总时长）；fulfillment 的运单租约和单轮时间预算按它推算，改这里要一起核对。
// 评审6-code P3-2：req.setTimeout 只是套接字空闲超时（平台隔几秒吐一点数据就永远不触发），另设总时长计时器。
const TIMEOUT_MS = 8000;

/** 只向适配器中固定的 HTTPS 平台地址请求，超时后由业务任务查单，不盲目重发。 */
function request(url, body, contentType) {
  return new Promise((resolve, reject) => {
    const data = Buffer.from(body, 'utf8');
    let settled = false;
    let res = null;
    let total = null;
    const settle = (fn, v) => {
      if (settled) return;
      settled = true;
      clearTimeout(total);
      fn(v);
    };
    const uncertain = (msg) => Object.assign(new Error(msg), { uncertain: true });
    const req = https.request(
      url,
      { method: 'POST', headers: { 'Content-Type': contentType, 'Content-Length': data.length } },
      (response) => {
        res = response;
        const chunks = [];
        let length = 0;
        res.on('data', (part) => {
          length += part.length;
          if (length <= 1024 * 1024) return void chunks.push(part);
          // 评审3 P3-14：响应阶段 req.destroy 不一定再触发 'error'，这里直接按不确定拒绝并销毁响应流，不挂到云函数超时。
          settle(reject, uncertain('配送平台响应过大，请求未确认，请查单确认'));
          if (typeof res.destroy === 'function') res.destroy();
          req.destroy();
        });
        res.on('end', () => {
          if (res.statusCode < 200 || res.statusCode >= 300) return settle(reject, uncertain('配送平台暂时不可用'));
          try {
            settle(resolve, JSON.parse(Buffer.concat(chunks).toString('utf8')));
          } catch (_) {
            settle(reject, uncertain('配送平台返回格式异常，请查单确认'));
          }
        });
      },
    );
    // 总时长：到点直接按“未确认”拒绝并销毁请求与响应（响应阶段 destroy 不一定再触发 'error'，所以先 settle）。
    total = setTimeout(() => {
      settle(reject, uncertain('配送平台请求超时，请查单确认'));
      if (res && typeof res.destroy === 'function') res.destroy();
      req.destroy();
    }, TIMEOUT_MS);
    // 空闲超时：连接建立不了或长时间没有任何数据时更早放弃。
    req.setTimeout(TIMEOUT_MS, () => req.destroy(new Error('配送平台请求超时，请查单确认')));
    req.on('error', () => settle(reject, uncertain('配送平台请求未确认，请查单确认')));
    req.end(data);
  });
}

module.exports = {
  TIMEOUT_MS,
  postJSON: (url, data) => request(url, JSON.stringify(data), 'application/json; charset=utf-8'),
  postForm: (url, data) =>
    request(url, new URLSearchParams(data).toString(), 'application/x-www-form-urlencoded; charset=utf-8'),
};
