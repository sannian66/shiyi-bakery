// P2-2 utils/api.js：带 loading 的调用失败时，.catch 里先 wx.showToast(错误)，随后 .finally 才 wx.hideLoading()。
// 微信里 showLoading / showToast 共用同一个提示层，hideLoading 会把刚弹出的错误 toast 一起关掉（需真机确认，
// 官方文档要求 showLoading 与 hideLoading 配对、二者同时只能显示一个）。影响：下单中/确认支付/创建充值单/后台改单等失败时顾客或店员可能看不到原因。
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');

test('失败路径的调用顺序：showLoading → showToast(错误) → hideLoading', async () => {
  const seq = [];
  global.wx = {
    showLoading: () => seq.push('showLoading'),
    hideLoading: () => seq.push('hideLoading'),
    showToast: (r) => seq.push('showToast:' + r.title),
    cloud: { callFunction: () => Promise.resolve({ result: { ok: false, msg: '库存不足', code: 400 } }) },
  };
  const api = require(path.resolve(__dirname, '../../../miniprogram/utils/api.js'));
  await api.call('createOrder', {}, { loading: '下单中' }).catch(() => {});
  assert.deepEqual(seq, ['showLoading', 'showToast:库存不足', 'hideLoading']);
  delete global.wx;
});
