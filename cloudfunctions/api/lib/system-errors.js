// 评审6-code P2-1：errors 集合（线上日志没开时唯一的诊断来源）的读取与保留。
// - systemErrorAlert：后台首页“系统异常”摘要，只给店主：按 scope 汇总最近24小时的条数、最近一次时间与消息（截断）；
//   client-write（有人从小程序端伪造数据、集合写权限没关）与 schema（建集合失败）置顶并标红。
// - pruneErrors：维护子任务 errors，每天（北京时间）一次删除 30 天前的记录，免得集合无限增长。
const { C, _, now, cnDate, cnHM, getDoc, getAllCapped } = require('./common');

const DAY = 864e5;
const WINDOW_MS = DAY; // 首页汇总最近24小时
const KEEP_MS = 30 * DAY; // errors 保留30天
const MAX_SCOPES = 10; // 首页最多列10类，其余合并成一行
const FALLBACK_CAP = 1000; // SDK 没有聚合时最多读这么多条来汇总
/** 置顶标红的 scope：都是安全或数据库结构问题，越早处理越好。 */
const TOP_SCOPES = ['client-write', 'schema'];
/** 店主看得懂的名字；没登记的 scope 原样显示。 */
const SCOPE_NAMES = {
  'client-write': '发现小程序端写入的数据（数据库权限没关）',
  schema: '数据库集合创建失败',
  api: '接口意外出错',
  internal: '内部入口（回调/打印/配送任务）出错',
  'internal-auth': '内部调用被拒',
  maintenance: '后台自动维护失败',
  'quote-secret': '报价密钥太弱已忽略',
  'label-pair': '打印配对多次输错',
  notify: '订阅消息发送失败',
  refund: '退款处理异常',
  expire: '超时取消失败',
  'pay-notify': '支付回调处理失败',
  'wechat-bill': '微信对账单异常',
  'change-commit': '改单生效失败',
  'change-cancel': '改单撤销失败',
  upload: '图片上传处理失败',
  'group-times': '团购时间同步失败',
  'auto-complete': '自动确认收货失败',
  'dada-status': '达达返回未知状态',
  'verify-qr-cleanup': '旧核销码图片清理失败',
  'funds-alert-push': '资金提醒推送失败',
};
const nameOf = (scope) =>
  SCOPE_NAMES[scope] || (/^restock-/.test(scope) ? '自动补货失败（' + scope.slice(8) + '）' : scope || '未分类');

/** 按 scope 汇总：优先聚合（match at → group scope），SDK 没有聚合时分页读至多 FALLBACK_CAP 条在内存里汇总。 */
async function countByScope(since) {
  const coll = C('errors');
  if (typeof coll.aggregate === 'function') {
    const r = await coll
      .aggregate()
      .match({ at: _.gte(since) })
      .group({ _id: '$scope', count: _.aggregate.sum(1), lastAt: _.aggregate.max('$at') })
      .end();
    return { groups: (r.list || []).map((g) => ({ scope: String(g._id || ''), count: g.count, lastAt: g.lastAt })) };
  }
  const { rows, truncated } = await getAllCapped(
    coll
      .where({ at: _.gte(since) })
      .orderBy('at', 'desc')
      .orderBy('_id', 'asc'),
    FALLBACK_CAP,
  );
  const map = new Map();
  for (const row of rows) {
    const k = String(row.scope || '');
    const g = map.get(k) || { scope: k, count: 0, lastAt: 0 };
    g.count++;
    g.lastAt = Math.max(g.lastAt, Number(row.at) || 0);
    map.set(k, g);
  }
  return { groups: [...map.values()], truncated };
}

/** 某一类最近一条（取消息与相关单据），走 scope+at 索引。 */
async function latestOf(scope, since) {
  const r = await C('errors')
    .where({ scope, at: _.gte(since) })
    .orderBy('at', 'desc')
    .limit(1)
    .get();
  return r.data[0] || null;
}

/**
 * 后台首页“系统异常”：[{ scope, name, count, lastAt, msg, refId, top, text }]，置顶类在前，其余按最近时间倒序。
 * 读失败时返回一条“读取失败”的提示（不让首页整个失败，也不静默当成没有异常）。
 */
async function systemErrorAlert() {
  const since = now() - WINDOW_MS;
  try {
    const { groups, truncated } = await countByScope(since);
    const rank = (g) => (TOP_SCOPES.includes(g.scope) ? TOP_SCOPES.indexOf(g.scope) : TOP_SCOPES.length);
    groups.sort((a, b) => rank(a) - rank(b) || b.lastAt - a.lastAt || (a.scope < b.scope ? -1 : 1));
    const shown = groups.slice(0, MAX_SCOPES);
    const latest = await Promise.all(shown.map((g) => latestOf(g.scope, since)));
    const list = shown.map((g, i) => {
      const last = latest[i] || {};
      const msg = String(last.msg || '').slice(0, 60);
      const count = Number(g.count) || 0;
      return {
        scope: g.scope,
        name: nameOf(g.scope),
        count,
        lastAt: Number(g.lastAt) || 0,
        msg,
        refId: String(last.refId || '').slice(0, 80),
        top: TOP_SCOPES.includes(g.scope),
        text:
          nameOf(g.scope) +
          '：' +
          count +
          (truncated ? '+' : '') +
          ' 次，最近 ' +
          cnHM(Number(g.lastAt) || now()) +
          (msg ? '（' + msg + '）' : ''),
      };
    });
    const rest = groups.slice(MAX_SCOPES);
    if (rest.length) {
      const n = rest.reduce((s, g) => s + (Number(g.count) || 0), 0);
      list.push({
        scope: '',
        name: '其他',
        count: n,
        lastAt: 0,
        msg: '',
        refId: '',
        top: false,
        text: '另有 ' + rest.length + ' 类共 ' + n + ' 次',
      });
    }
    return list;
  } catch (e) {
    const msg = String((e && (e.message || e.errMsg)) || e || '').slice(0, 60);
    return [
      {
        scope: 'errors-read',
        name: '系统异常记录读取失败',
        count: 0,
        lastAt: now(),
        msg,
        refId: '',
        top: false,
        text: '系统异常记录读取失败（' + msg + '），请稍后下拉刷新',
      },
    ];
  }
}

/**
 * 维护子任务 errors：每天（北京时间）删除一次 30 天前的记录。删到 0 才记当天已完成（counters/errors-prune），
 * 删除失败抛出，按维护子任务的失败计数与告警处理，下一轮重试。
 */
async function pruneErrors({ deadline = Infinity } = {}) {
  const day = cnDate();
  const mark = await getDoc('counters', 'errors-prune');
  if (mark && mark.day === day) return { skipped: true };
  const cutoff = now() - KEEP_MS;
  let removed = 0;
  for (;;) {
    const r = await C('errors')
      .where({ at: _.lt(cutoff) })
      .remove();
    const n = Number(r && r.stats && r.stats.removed) || 0;
    removed += n;
    if (!n) break;
    if (now() > deadline) return { removed, partial: true }; // 没删完：不记完成，下一轮接着删
  }
  await C('counters')
    .doc('errors-prune')
    .set({ data: { day, at: now(), removed, cutoff } });
  return { removed };
}

module.exports = { systemErrorAlert, pruneErrors, SCOPE_NAMES, TOP_SCOPES, KEEP_MS };
