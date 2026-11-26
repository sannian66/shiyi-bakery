const cloud = require('wx-server-sdk');
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });
const NAME = 'fulfillmentWorker';
// 内部调用共享密钥（评审2 P2-1）：与 api 云函数配置同一个环境变量 INTERNAL_KEY，api 校验后才处理。
const internalKey = () => {
  const key = process.env.INTERNAL_KEY || '';
  if (!key) console.error('[%s] 云函数环境变量 INTERNAL_KEY 未配置：正式环境 api 会拒绝这次内部调用，请按上线指南配置。', NAME);
  return key;
};

/** 平台来源为 wx_trigger，或事件带 Type/type 且含 timer（含大小写变体与异常值，便于排查触发器配置）。 */
function looksLikeTimer(event, source) {
  if (source.split(',')[0] === 'wx_trigger') return true;
  if (event === null || typeof event !== 'object') return false;
  return [event.Type, event.type].some((t) => typeof t === 'string' && /timer/i.test(t));
}
async function recordTimerDiagnostic(event, ctx) {
  const source = typeof ctx.SOURCE === 'string' ? ctx.SOURCE.slice(0, 128) : '';
  if (ctx.OPENID && source.split(',')[0] !== 'wx_trigger') return;
  // 评审2 P3-6：只给“像定时事件”的调用写诊断（平台来源 wx_trigger，或事件 Type/type 含 timer）；
  // 支付回调、物流回调、打印桥等普通无 OPENID 调用不再每次多写一次数据库。
  if (!looksLikeTimer(event, source)) return;
  try {
    const objectEvent = event !== null && typeof event === 'object';
    const type = objectEvent ? event.Type : undefined;
    const eventType = typeof type === 'string' ? type.slice(0, 64) : type === undefined ? '' : typeof type;
    const eventKeys = objectEvent ? ['Type', 'type', 'TriggerName', 'Time', 'Message', 'action', 'data', 'body', 'event', 'payload'].filter((key) => Object.prototype.hasOwnProperty.call(event, key)) : [];
    await cloud.database().collection('counters').doc('timer-diagnostic-worker').set({ data: {
      at: Date.now(), source, eventType, eventKind: event === null ? 'null' : Array.isArray(event) ? 'array' : typeof event,
      hasOpenid: !!ctx.OPENID, eventKeys,
    } });
  } catch (_) { console.error('timer diagnostic worker write failed'); }
}

// 只处理平台定时事件；店员立即处理一批走 api.runShipmentBatch 的管理员入口。
exports.main = async (event) => {
  const ctx = cloud.getWXContext();
  await recordTimerDiagnostic(event, ctx);
  // 与 api 入口同一规则（M8）：只认平台上下文 SOURCE。真实触发器为 wx_trigger（大小写 Type 都接受）；
  // 大写 Timer 另允许开发者工具云端测试（wx_devtools）。无来源、伪造来源或带 OPENID 一律拒绝。
  const firstSource = typeof ctx.SOURCE === 'string' ? ctx.SOURCE.split(',')[0] : '';
  const timerEvent = event && (event.Type === 'Timer' || event.Type === 'timer');
  const trusted = firstSource === 'wx_trigger' || (event && event.Type === 'Timer' && firstSource === 'wx_devtools');
  if (ctx.OPENID || !timerEvent || !trusted) return { ok: false, msg: 'forbidden' };
  const result = await cloud.callFunction({ name: 'api', data: { action: '__fulfillmentWorker', internalKey: internalKey() } });
  if (result.result && result.result.ok === true) {
    try {
      const processed = result.result.data && result.result.data.processed;
      await cloud.database().collection('counters').doc('fulfillment-worker').set({ data: {
        at: Date.now(), source: typeof ctx.SOURCE === 'string' ? ctx.SOURCE.slice(0, 128) : '', eventType: event.Type.slice(0, 64),
        processed: typeof processed === 'number' && Number.isFinite(processed) && processed >= 0 ? processed : 0,
      } });
    } catch (_) { console.error('fulfillment worker heartbeat write failed'); }
  }
  return result.result;
};
