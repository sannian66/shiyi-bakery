const cloud = require('wx-server-sdk');
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });
const NAME = 'printBridge';
// 内部调用共享密钥（评审2 P2-1）与错误落库：共用代码在 shared/（由 tools/cloud-shared 生成，评审4-code P3-2）。
const shared = require('./shared/runtime');
const internalKey = shared.internalKeyReader(NAME);
const logError = shared.errorLogger(cloud, NAME);
const response = (statusCode, body) => ({
  statusCode,
  headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
  body: JSON.stringify(body),
});

// 评审5 P3-3：来访 IP 优先取平台 CLIENTIP，其次 HTTP 访问服务的 requestContext.sourceIp、x-forwarded-for 最后一跳
// （网关追加的那一跳）、x-real-ip；都没有时传空串，api 改按配对码代数计数，不再全部挤进一个限流桶。
function header(event, name) {
  const h = event && event.headers && typeof event.headers === 'object' ? event.headers : {};
  const k = Object.keys(h).find((x) => x.toLowerCase() === name);
  return k && typeof h[k] === 'string' ? h[k] : '';
}
function clientIpOf(ctx, event) {
  const rc = event && event.requestContext && typeof event.requestContext === 'object' ? event.requestContext : {};
  const xff = header(event, 'x-forwarded-for')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const ip = ctx.CLIENTIP || rc.sourceIp || xff[xff.length - 1] || header(event, 'x-real-ip') || '';
  return String(ip).slice(0, 64);
}

// 只暴露配对、领取和确认标签任务；此凭证没有订单查询、退款或配送权限。
exports.main = async (event = {}) => {
  const ctx = cloud.getWXContext();
  if (ctx.OPENID) return response(403, { ok: false, code: 403, msg: '请使用已配对的打印电脑' });
  if (event.httpMethod !== 'POST') return response(405, { ok: false, code: 405, msg: '仅支持POST' });
  let data;
  try {
    if (typeof event.body !== 'string' || event.body.length > 8192)
      return response(400, { ok: false, code: 400, msg: '请求格式无效' });
    const raw = event.isBase64Encoded ? Buffer.from(event.body, 'base64').toString('utf8') : event.body;
    data = JSON.parse(raw);
  } catch (_) {
    return response(400, { ok: false, code: 400, msg: '请求格式无效' });
  }
  if (!data || Array.isArray(data) || !['pair', 'claim', 'ack'].includes(data.action))
    return response(400, { ok: false, code: 400, msg: '打印请求无效' });
  // 服务端自身出错（api 调用失败、超时、返回异常或 5xx）一律 503：Windows 客户端按「暂时不可用」稍后重试，
  // 不能误报成 400 让店员以为配对码或请求有问题。业务拒绝保持 400/403。
  let r;
  try {
    const result = await cloud.callFunction({
      name: 'api',
      data: {
        action: '__labelPrinterBridge',
        internalKey: internalKey(),
        request: data,
        clientIp: clientIpOf(ctx, event),
      },
    });
    r = result && result.result;
  } catch (e) {
    await logError(data.action, e, { action: 'printBridge:forward' });
    return response(503, { ok: false, code: 503, msg: '打印服务暂时不可用，请稍后再试' });
  }
  if (!r || typeof r.ok !== 'boolean')
    return response(503, { ok: false, code: 503, msg: '打印服务暂时不可用，请稍后再试' });
  if (r.ok) return response(200, r);
  if (!(r.code >= 400 && r.code < 500))
    return response(503, { ok: false, code: 503, msg: '打印服务暂时不可用，请稍后再试' });
  return response(r.code === 403 ? 403 : 400, r);
};
