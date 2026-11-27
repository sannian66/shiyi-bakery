// 店主自检（评审2 P2-6）：从小程序端直接读每个集合，确认数据库安全规则已按 security-rules/database.rules.json 设成“客户端不可读写”。
// 云函数不受安全规则限制，所以这里必须从小程序端直接调用 wx.cloud.database()；读成功（哪怕是空集合）就说明权限没关上。
// 集合清单与云函数 common.COLLECTIONS、security-rules/database.rules.json 一致（tools/test/security-rules.test.js 校验）。
const COLLECTIONS = [
  'users',
  'categories',
  'products',
  'tables',
  'groups',
  'orders',
  'settings',
  'counters',
  'payments',
  'refunds',
  'ledger',
  'topups',
  'order_changes',
  'verifications',
  'shipments',
  'shipment_batches',
  'integration_events',
  'shipping_refund_batches',
  'label_printer_pairs',
  'label_printers',
  'label_print_jobs',
  'errors',
  'product_logs',
  'payment_callbacks',
  'verification_qrcodes',
];
const DENIED = /permission|denied|-502003|-501007|权限|not authorized|unauthorized/i;
const MISSING = /not exist|-502005|不存在/i;

// 评审5 P2-1：只验“读”不够（读关了、写开着也能伪造身份文档），再对每个集合试写一个探测文档，期望被拒；
// 写成功就列入 writable 并尽量删掉探测文档。探测文档固定 id，不影响业务数据（服务端也不认带 _openid 的文档）。
const PROBE_ID = '__db_check_probe__';
const errText = (e) => String((e && (e.errMsg || e.message || e.errCode)) || '') + ' ' + String((e && e.errCode) || '');
/** 一次尝试：返回 'open'（成功）/'closed'（被拒或集合不存在）/'unknown'（网络等原因没能确认）。 */
async function attempt(fn) {
  try {
    await fn();
    return 'open';
  } catch (e) {
    const msg = errText(e);
    return DENIED.test(msg) || MISSING.test(msg) ? 'closed' : 'unknown';
  }
}

/** 返回 { open: [能被小程序直接读到的集合], writable: [能被小程序直接写入的集合], unknown: [没能确认的集合] }。 */
async function checkDirectAccess(database = () => wx.cloud.database()) {
  const db = database();
  const open = [],
    writable = [],
    unknown = [];
  await Promise.all(
    COLLECTIONS.map(async (name) => {
      const col = db.collection(name);
      const read = await attempt(() => col.limit(1).get());
      const write = await attempt(() => col.doc(PROBE_ID).set({ data: { probe: true, at: Date.now() } }));
      if (read === 'open') open.push(name);
      if (write === 'open') {
        writable.push(name);
        await attempt(() => col.doc(PROBE_ID).remove());
      }
      if ((read === 'unknown' || write === 'unknown') && read !== 'open' && write !== 'open') unknown.push(name);
    }),
  );
  return { open: open.sort(), writable: writable.sort(), unknown: unknown.sort() };
}
function summary({ open, writable = [], unknown }) {
  const lines = [];
  if (open.length) lines.push('有 ' + open.length + ' 个集合能被小程序直接读到：' + open.join('、') + '。');
  if (writable.length) lines.push('有 ' + writable.length + ' 个集合能被小程序直接写入：' + writable.join('、') + '。');
  if (lines.length) return lines.join('') + '请按上线指南把它们的权限改成 read:false / write:false。';
  if (unknown.length)
    return '没发现能直接读写的集合，但 ' + unknown.join('、') + ' 因网络等原因没能确认，请稍后再查一次。';
  return '全部集合都拒绝了小程序直接读取和写入，数据库权限设置正确。';
}

module.exports = { COLLECTIONS, checkDirectAccess, summary };
