// 复现：充值“微信已付、服务端未确认”时，会员页不进入“支付确认中”，充值记录仍显示“继续付款”。
// 运行：node docs/审计/评审4-ui-复现/topup-confirming.cjs
const path = require('path');
const assert = require('assert');
const MP = path.join(__dirname, '../../../miniprogram');
const toasts = []; let pageCfg;
const now = Date.now();
const results = {
  wallet: { availableBalance: 0, rechargeOpen: true, topupTiers: [10000], ledger: [], topups: [{ _id: 't1', amount: 10000, status: 'unpaid', expireAt: now + 600e3, createdAt: now }] },
  payTopup: { payment: { timeStamp: '1', nonceStr: 'n', package: 'p', signType: 'RSA', paySign: 's' } },
  confirmTopup: { status: 'unpaid' }, // 回调未到：服务端仍是 unpaid
};
global.wx = {
  cloud: { callFunction: ({ data }) => Promise.resolve({ result: { ok: true, data: results[data.action] } }) },
  showLoading() {}, hideLoading() {}, showToast: (o) => toasts.push(o.title),
  requestPayment: ({ success }) => success({ errMsg: 'requestPayment:ok' }), // 顾客在微信里付款成功
};
global.getApp = () => ({ ensureLogin: () => Promise.resolve(), globalData: { settings: {} } });
global.Page = (cfg) => { pageCfg = cfg; };
require(path.join(MP, 'pages/member/member.js'));
const page = { ...pageCfg, data: JSON.parse(JSON.stringify(pageCfg.data)), setData(p) { Object.assign(this.data, p); } };
(async () => {
  await page.load();
  await page.continueTopup({ currentTarget: { dataset: { id: 't1' } } });
  console.log('toasts:', toasts);
  console.log('topups[0]:', page.data.topups[0]);
  assert.ok(toasts.includes('支付确认中，请勿重复付款'), '前置：已走到“确认中”分支');
  // 问题：页面没有任何确认中状态，充值记录仍可“继续付款”
  assert.strictEqual('confirming' in page.data, false, '会员页没有 confirming 状态');
  assert.strictEqual(page.data.topups[0].pending, true, '仍显示“继续付款”入口');
  console.log('复现成功：微信已付未确认时，会员页仍显示“继续付款”，没有“确认中”状态与自动查单。');
})().catch((e) => { console.error(e); process.exit(1); });
