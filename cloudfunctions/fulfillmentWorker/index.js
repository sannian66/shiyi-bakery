const cloud = require('wx-server-sdk');
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });
const NAME = 'fulfillmentWorker';
// 内部调用共享密钥（评审2 P2-1）与错误落库：共用代码在 shared/（由 tools/cloud-shared 生成，评审4-code P3-2）。
const shared = require('./shared/runtime');
const internalKey = shared.internalKeyReader(NAME);
const logError = shared.errorLogger(cloud, NAME);

// 定时诊断与 api 同一份实现（shared/runtime.js），各写各的诊断文档。
const recordTimerDiagnostic = shared.timerDiagnosticRecorder({
  label: 'worker',
  docId: 'timer-diagnostic-worker',
  write: (id, data) => cloud.database().collection('counters').doc(id).set({ data }),
});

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
  let result;
  try {
    result = await cloud.callFunction({
      name: 'api',
      data: { action: '__fulfillmentWorker', internalKey: internalKey() },
    });
  } catch (e) {
    await logError('', e, { action: 'fulfillmentWorker:forward' });
    throw e; // 仍让平台把这次定时调用记为失败
  }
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
