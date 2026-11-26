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

/** 返回 { open: [能被小程序直接读到的集合], unknown: [网络等原因没能确认的集合] }。 */
async function checkDirectAccess(database = () => wx.cloud.database()) {
  const db = database();
  const open = [],
    unknown = [];
  await Promise.all(
    COLLECTIONS.map(async (name) => {
      try {
        await db.collection(name).limit(1).get();
        open.push(name);
      } catch (e) {
        const msg = String((e && (e.errMsg || e.message || e.errCode)) || '') + ' ' + String((e && e.errCode) || '');
        if (!DENIED.test(msg) && !MISSING.test(msg)) unknown.push(name);
      }
    }),
  );
  return { open: open.sort(), unknown: unknown.sort() };
}
function summary({ open, unknown }) {
  if (open.length)
    return (
      '有 ' +
      open.length +
      ' 个集合能被小程序直接读到：' +
      open.join('、') +
      '。请按上线指南把它们的权限改成 read:false / write:false。'
    );
  if (unknown.length)
    return '没发现能直接读到的集合，但 ' + unknown.join('、') + ' 因网络等原因没能确认，请稍后再查一次。';
  return '全部集合都拒绝了小程序直接读取，数据库权限设置正确。';
}

module.exports = { COLLECTIONS, checkDirectAccess, summary };
