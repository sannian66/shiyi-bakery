const https = require('https');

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
          if (length > 1024 * 1024) req.destroy(new Error('平台响应过大'));
          else chunks.push(part);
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
    req.setTimeout(10000, () => req.destroy(new Error('配送平台请求超时，请查单确认')));
    req.on('error', () => reject(Object.assign(new Error('配送平台请求未确认，请查单确认'), { uncertain: true })));
    req.end(data);
  });
}

module.exports = {
  postJSON: (url, data) => request(url, JSON.stringify(data), 'application/json; charset=utf-8'),
  postForm: (url, data) =>
    request(url, new URLSearchParams(data).toString(), 'application/x-www-form-urlencoded; charset=utf-8'),
};
