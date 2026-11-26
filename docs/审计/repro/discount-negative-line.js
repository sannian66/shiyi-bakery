// 复现：满减分摊把余数全部给最后一行，可让最后一行分摊额超过该行金额 → 行实付为负。
const { setup, orders } = require('./_setup');
(async () => {
  await setup();
  const lines = [
    { price: 5000, qty: 1 },
    { price: 4998, qty: 1 },
    { price: 2, qty: 1 },
  ];
  const b = orders.bill(
    lines.map((l, i) => ({ ...l, productId: 'p' + i, skuId: 's' })),
    { fullReduceTiers: [{ over: 10000, off: 9999 }] },
    { fulfillment: 'pickup' },
    null,
  );
  console.log(
    JSON.stringify(
      b.items.map((l) => ({ goods: l.goodsAmount, discount: l.discountAmount, net: l.netAmount })),
      null,
      0,
    ),
    'total',
    b.total,
  );
})();
