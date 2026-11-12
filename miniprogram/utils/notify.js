// 微信通知（订阅消息）：下单时请顾客点一下「允许」，出餐 / 备好 / 发货时云端才能推消息。
// 每次「允许」只够发一条，所以每次下单都问一次。云端没配模板时什么都不做。
// 必须在点击事件里、其它异步操作之前调用（微信的规定）。

/** kind: 'ready' 出餐/可取货 | 'shipped' 已发货。返回顾客是否点了允许 */
function ask(kind) {
  const id = (getApp().globalData.tmplIds || {})[kind];
  if (!id || !wx.requestSubscribeMessage) return Promise.resolve(false);
  return new Promise((resolve) => {
    wx.requestSubscribeMessage({
      tmplIds: [id],
      success: (r) => resolve(r[id] === 'accept'),
      fail: () => resolve(false),
    });
  });
}

const available = (kind) => !!(getApp().globalData.tmplIds || {})[kind];

module.exports = { ask, available };
