const https = require('https');

// 单次平台请求上限；fulfillment 的运单租约和单轮时间预算按它推算，改这里要一起核对。
const TIMEOUT_MS = 8000;

/** 只向适配器中固定的 HTTPS 平台地址请求，超时后由业务任务查单，不盲目重发。 */
function request(url, body, contentType) {
  return new Promise((resolve, reject) => {
    const data = Buffer.from(body, 'utf8');
    const req = https.request(
      url,
      { method: 'POST', headers: { 'Content-Type': contentType, 'Content-Length': data.length } },
      (res) => {
        const chunks = [];
        let length = 0;
        res.on('data', (part) => {
          length += part.length;
          if (length <= 1024 * 1024) return void chunks.push(part);
          // 评审3 P3-14：响应阶段 req.destroy 不一定再触发 'error'，这里直接按不确定拒绝并销毁响应流，不挂到云函数超时。
          reject(Object.assign(new Error('配送平台响应过大，请求未确认，请查单确认'), { uncertain: true }));
          if (typeof res.destroy === 'function') res.destroy();
          req.destroy();
        });
        res.on('end', () => {
          if (res.statusCode < 200 || res.statusCode >= 300)
            return reject(Object.assign(new Error('配送平台暂时不可用'), { uncertain: true }));
          try {
            resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
          } catch (_) {
            reject(Object.assign(new Error('配送平台返回格式异常，请查单确认'), { uncertain: true }));
          }
        });
      },
    );
    req.setTimeout(TIMEOUT_MS, () => req.destroy(new Error('配送平台请求超时，请查单确认')));
    req.on('error', () => reject(Object.assign(new Error('配送平台请求未确认，请查单确认'), { uncertain: true })));
    req.end(data);
  });
}

module.exports = {
  TIMEOUT_MS,
  postJSON: (url, data) => request(url, JSON.stringify(data), 'application/json; charset=utf-8'),
  postForm: (url, data) =>
    request(url, new URLSearchParams(data).toString(), 'application/x-www-form-urlencoded; charset=utf-8'),
};
