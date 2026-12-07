const cloud = require('wx-server-sdk');
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });
const response = (statusCode, body) => ({
  statusCode,
  headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
  body: JSON.stringify(body),
});

// 只暴露配对、领取和确认标签任务；此凭证没有订单查询、退款或配送权限。
exports.main = async (event = {}) => {
  const ctx = cloud.getWXContext();
  if (ctx.OPENID) return response(403, { ok: false, code: 403, msg: '请使用已配对的打印电脑' });
  if (event.httpMethod !== 'POST') return response(405, { ok: false, code: 405, msg: '仅支持POST' });
  try {
    if (typeof event.body !== 'string' || event.body.length > 8192)
      return response(400, { ok: false, code: 400, msg: '请求格式无效' });
    const raw = event.isBase64Encoded ? Buffer.from(event.body, 'base64').toString('utf8') : event.body;
    const data = JSON.parse(raw);
    if (!data || Array.isArray(data) || !['pair', 'claim', 'ack'].includes(data.action))
      return response(400, { ok: false, code: 400, msg: '打印请求无效' });
    const headers = event.headers || {};
    const forwarded = String(headers['x-forwarded-for'] || headers['X-Forwarded-For'] || '')
      .split(',')[0]
      .trim();
    const clientIp = ctx.CLIENTIP || (event.requestContext && event.requestContext.sourceIp) || forwarded || 'unknown';
    const result = await cloud.callFunction({
      name: 'api',
      data: { action: '__labelPrinterBridge', request: data, clientIp },
    });
    const r = result.result;
    if (!r || typeof r.ok !== 'boolean') return response(502, { ok: false, code: 502, msg: '打印服务暂时不可用' });
    return response(r.ok ? 200 : r.code === 403 ? 403 : 400, r);
  } catch (e) {
    console.error('printBridge error', e && e.message);
    return response(400, { ok: false, code: 400, msg: '打印请求处理失败，请稍后再试' });
  }
};
