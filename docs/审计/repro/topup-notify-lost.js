// 复现：微信已收到充值款，但支付回调全部失败/丢失，顾客也没有回到页面点「确认」：
// 定时维护不会查单补记，逐笔对账和首页资金告警都看不到这笔钱。
const { mock, finance, store, setup } = require('./_setup');
(async () => {
  await setup();
  mock.__state.openid = 'alice';
  const t = await finance.createTopup('alice', { amount: 10000, requestId: 'r1' });
  await finance.payTopup('alice', { id: t._id }, {}); // 已统一下单（initiatedAt）
  mock.__state.paidOrders.add(t._id); // 顾客在微信里付款成功
  // 回调丢失；跑若干轮维护（模拟 2 天后）
  const realNow = Date.now;
  const base = realNow();
  for (let h = 1; h <= 48; h += 6) {
    Date.now = () => base + h * 3600e3;
    await finance.maintenance({ deadline: Date.now() + 50e3 });
  }
  const day = base + 24 * 3600e3;
  const recon = await finance.fundsReconcile('', { day });
  const alerts = await finance.fundsAlerts();
  Date.now = realNow;
  const pay = store().payments[t._id],
    u = store().users.alice;
  console.log(
    JSON.stringify(
      {
        wechatPaid: true,
        paymentStatus: pay.status,
        topupStatus: store().topups[t._id].status,
        balance: u.balance || 0,
        queriedByMaintenance: mock.__state.queryCalls.includes(t._id),
        reconcileAnomalies: recon.anomalyCount,
        alertCount: alerts.count,
      },
      null,
      1,
    ),
  );
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
