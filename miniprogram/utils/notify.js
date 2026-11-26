// 微信通知（订阅消息）：下单时请顾客点一下「允许」，出餐 / 备好 / 发货时云端才能推消息。
// 每次「允许」只够发一条，所以每次下单都问一次。云端没配模板时什么都不做。
// 必须在点击事件里、其它异步操作之前调用（微信的规定）。

/**
 * kind: 'ready' 出餐/可取货 | 'shipped' 已发货 | 'changePayment' 改单补款提醒，可传数组一次请求多个（微信一次最多3个）。
 * 返回顾客是否允许了第一个已配置的模板。
 */
function ask(kind) {
  const all = getApp().globalData.tmplIds || {};
  const ids = (Array.isArray(kind) ? kind : [kind])
    .map((k) => all[k])
    .filter(Boolean)
    .slice(0, 3);
  if (!ids.length || !wx.requestSubscribeMessage) return Promise.resolve(false);
  return new Promise((resolve) => {
    wx.requestSubscribeMessage({
      tmplIds: ids,
      success: (r) => resolve(r[ids[0]] === 'accept'),
      fail: () => resolve(false),
    });
  });
}

const available = (kind) => !!(getApp().globalData.tmplIds || {})[kind];

module.exports = { ask, available };
