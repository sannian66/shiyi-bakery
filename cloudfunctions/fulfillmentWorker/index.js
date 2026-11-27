const cloud = require('wx-server-sdk');
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });

async function recordTimerDiagnostic(event, ctx) {
  const source = typeof ctx.SOURCE === 'string' ? ctx.SOURCE.slice(0, 128) : '';
  if (ctx.OPENID && source.split(',')[0] !== 'wx_trigger') return;
  try {
    const objectEvent = event !== null && typeof event === 'object';
    const type = objectEvent ? event.Type : undefined;
    const eventType = typeof type === 'string' ? type.slice(0, 64) : type === undefined ? '' : typeof type;
    const eventKeys = objectEvent
      ? ['Type', 'type', 'TriggerName', 'Time', 'Message', 'action', 'data', 'body', 'event', 'payload'].filter((key) =>
          Object.prototype.hasOwnProperty.call(event, key),
        )
      : [];
    await cloud
      .database()
      .collection('counters')
      .doc('timer-diagnostic-worker')
      .set({
        data: {
          at: Date.now(),
          source,
          eventType,
          eventKind: event === null ? 'null' : Array.isArray(event) ? 'array' : typeof event,
          hasOpenid: !!ctx.OPENID,
          eventKeys,
        },
      });
  } catch (_) {
    console.error('timer diagnostic worker write failed');
  }
}

// 只处理平台定时事件；店员立即处理一批走 api.runShipmentBatch 的管理员入口。
exports.main = async (event) => {
  const ctx = cloud.getWXContext();
  await recordTimerDiagnostic(event, ctx);
  const trustedTimerSource = typeof ctx.SOURCE === 'string' && ctx.SOURCE.split(',')[0] === 'wx_trigger';
  const timerEvent = event && (event.Type === 'Timer' || (event.Type === 'timer' && trustedTimerSource));
  if (ctx.OPENID || !timerEvent) return { ok: false, msg: 'forbidden' };
  const result = await cloud.callFunction({ name: 'api', data: { action: '__fulfillmentWorker' } });
  if (result.result && result.result.ok === true) {
    try {
      const processed = result.result.data && result.result.data.processed;
      await cloud
        .database()
        .collection('counters')
        .doc('fulfillment-worker')
        .set({
          data: {
            at: Date.now(),
            source: typeof ctx.SOURCE === 'string' ? ctx.SOURCE.slice(0, 128) : '',
            eventType: event.Type.slice(0, 64),
            processed: typeof processed === 'number' && Number.isFinite(processed) && processed >= 0 ? processed : 0,
          },
        });
    } catch (_) {
      console.error('fulfillment worker heartbeat write failed');
    }
  }
  return result.result;
};
