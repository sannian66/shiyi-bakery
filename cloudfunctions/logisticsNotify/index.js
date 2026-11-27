const cloud = require('wx-server-sdk');
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });

// 云函数 HTTP 服务入口保留原始 body，签名依赖原始 param 字符串。
exports.main = async (event) => {
  if (cloud.getWXContext().OPENID)
    return { statusCode: 403, body: JSON.stringify({ result: false, message: 'forbidden' }) };
  try {
    const r = await cloud.callFunction({
      name: 'api',
      data: {
        action: '__logisticsNotify',
        body: event.body,
        isBase64Encoded: !!event.isBase64Encoded,
        headers: event.headers || {},
      },
    });
    const value = r.result;
    const ok = value && (value.ok === true || value.result === true);
    return {
      statusCode: ok ? 200 : 403,
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
      body: JSON.stringify(ok ? value.data || value : { result: false, returnCode: '403', message: '回调未通过验证' }),
    };
  } catch (_) {
    return { statusCode: 500, body: JSON.stringify({ result: false, returnCode: '500', message: '请稍后重试' }) };
  }
};
