// 自动生成，请勿手改：源文件 tools/cloud-shared/runtime.js，改完运行 node tools/sync-shared.cjs
'use strict';
// 5 个云函数（api、payNotify、fulfillmentWorker、logisticsNotify、printBridge）共用的入口小工具（评审4-code P3-2）。
// 云函数各自独立打包部署，不能跨目录 require；这里是唯一源文件，由 node tools/sync-shared.cjs 复制到各云函数的 shared/ 目录，
// tools/test/code4-shared.test.js 校验每份副本与源文件逐字一致。线上运行时 Nodejs16.13：不得使用更新的语法或全局对象。

/** 读取内部调用共享密钥 INTERNAL_KEY（评审2 P2-1）；未配置时打出清晰日志（不含任何密钥），由 api 拒绝并告警。 */
function internalKeyReader(name) {
  return () => {
    const key = process.env.INTERNAL_KEY || '';
    if (!key)
      console.error(
        '[%s] 云函数环境变量 INTERNAL_KEY 未配置：正式环境 api 会拒绝这次内部调用，请按上线指南配置。',
        name,
      );
    return key;
  };
}

/** 平台来源为 wx_trigger，或事件带 Type/type 且含 timer（含大小写变体与异常值，便于排查触发器配置）。 */
function looksLikeTimer(event, source) {
  if (source.split(',')[0] === 'wx_trigger') return true;
  if (event === null || typeof event !== 'object') return false;
  return [event.Type, event.type].some((t) => typeof t === 'string' && /timer/i.test(t));
}

const DIAGNOSTIC_KEYS = [
  'Type',
  'type',
  'TriggerName',
  'Time',
  'Message',
  'action',
  'data',
  'body',
  'event',
  'payload',
];
/**
 * 定时入口诊断：只给“像定时事件”的调用写一条有限诊断（来源、事件类型、键名，不存键值）。
 * SOURCE 来自平台上下文；带 OPENID 且来源不是 wx_trigger 时不写（顾客不能伪造 Type=Timer 写诊断）。
 * write(docId, data) 由调用方提供（api 用 common.C，worker 用 cloud.database()）；写入失败只打一行不含错误内容的日志。
 */
function timerDiagnosticRecorder({ label, docId, write }) {
  return async (event, ctx) => {
    const source = typeof ctx.SOURCE === 'string' ? ctx.SOURCE.slice(0, 128) : '';
    if (ctx.OPENID && source.split(',')[0] !== 'wx_trigger') return;
    if (!looksLikeTimer(event, source)) return;
    try {
      const objectEvent = event !== null && typeof event === 'object';
      const type = objectEvent ? event.Type : undefined;
      const eventType = typeof type === 'string' ? type.slice(0, 64) : type === undefined ? '' : typeof type;
      const eventKeys = objectEvent
        ? DIAGNOSTIC_KEYS.filter((key) => Object.prototype.hasOwnProperty.call(event, key))
        : [];
      const eventKind = event === null ? 'null' : Array.isArray(event) ? 'array' : typeof event;
      await write(docId, { at: Date.now(), source, eventType, eventKind, hasOpenid: !!ctx.OPENID, eventKeys });
    } catch (_) {
      console.error('timer diagnostic ' + label + ' write failed');
    }
  };
}

/**
 * 转发云函数自己的意外异常写 errors（与 api 的 common.logError 同一行格式；评审4-code P2-1/P3-6）。
 * 线上日志服务未开启，console.error 之外必须落库；extra 里名字像 openid/secret/token/sign/key 的字段一律不记。自身失败只打日志、绝不抛出。
 */
function errorLogger(cloud, scope) {
  return async (refId, e, extra) => {
    const row = {
      scope: String(scope || '').slice(0, 40),
      refId: String(refId || '').slice(0, 80),
      code: String((e && (e.code || e.errCode)) || '').slice(0, 60),
      msg: String((e && (e.message || e.errMsg)) || e || '').slice(0, 300),
      at: Date.now(),
    };
    const safe = (k, v) => (/openid|secret|token|sign|key/i.test(k) ? undefined : v);
    if (extra && typeof extra === 'object') row.extra = String(JSON.stringify(extra, safe) || '').slice(0, 1000);
    if (extra && typeof extra.action === 'string') row.action = extra.action.slice(0, 60);
    console.error('[' + row.scope + ']', row.refId, row.code, row.msg);
    try {
      await cloud.database().collection('errors').add({ data: row });
    } catch (err) {
      console.error('logError write failed', err && err.message);
    }
    return row;
  };
}

module.exports = { internalKeyReader, looksLikeTimer, timerDiagnosticRecorder, errorLogger };
