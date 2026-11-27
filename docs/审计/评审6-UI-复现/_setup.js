// 评审6-UI 复现公用：小程序页面（mp-harness）直连真实云函数 api（内存 SDK），不对 WXML 源码做正则。
'use strict';
const path = require('path');
const T = path.resolve(__dirname, '../../../tools/test');
const { mock, stubProviderReady } = require(path.join(T, 'helpers'));
stubProviderReady();
const shop = require('../../../cloudfunctions/api/shop.config');
const { C } = require('../../../cloudfunctions/api/lib/common');
const api = require('../../../cloudfunctions/api/index');
const { harness, ev } = require(path.join(T, 'mp-harness'));
const wxml = require(path.join(T, 'wxml-render'));

const put = (coll, id, data) => C(coll).doc(id).set({ data });
const all = async (coll) => (await C(coll).get()).data;

/** 重置内存库并放一个可下单的小店：店主 boss、顾客 alice、商品 p（¥12，库存 30） */
async function seedShop() {
  mock.__reset();
  shop.MCH_ID = '';
  shop.MOCK_PAY = true;
  await put('users', 'boss', { role: 'admin', owner: true, createdAt: 1 });
  await put('users', 'alice', { role: 'customer' });
  await put('counters', 'timer', { at: Date.now() });
  await put('products', 'p', {
    name: '海盐卷',
    onSale: true,
    dinein: true,
    pickup: true,
    delivery: true,
    skus: [{ id: 's', name: '默认', price: 1200, stock: 30 }],
  });
  await put('settings', 'shop', { fullReduceTiers: [] });
}

/**
 * 把 harness 的 wx.cloud.callFunction 接到真实 api.main（保留 code/data，QUOTE_CHANGED 等能原样回到页面）。
 * net.failNext = true：服务端照常执行，但客户端收到“网络超时”（弱网下云函数已执行、回包丢失）。
 */
function bridge(h, openid = 'alice') {
  const net = { failNext: false, calls: [] };
  h.wx.cloud.callFunction = async ({ data }) => {
    mock.__state.openid = openid;
    net.calls.push(data.action);
    const result = await api.main(JSON.parse(JSON.stringify(data)), {});
    if (net.failNext) {
      net.failNext = false;
      throw new Error('cloud.callFunction:fail timeout');
    }
    return { result };
  };
  return net;
}

/** 推进页面时钟并等真实云函数（内存 SDK 用真实异步）跑完 */
async function settle(h, ms = 10) {
  for (let i = 0; i < 5; i++) {
    await h.advance(i ? 0 : ms);
    await new Promise((r) => setTimeout(r, 20));
  }
}

module.exports = { settle, mock, shop, C, api, put, all, seedShop, bridge, harness, ev, wxml };
