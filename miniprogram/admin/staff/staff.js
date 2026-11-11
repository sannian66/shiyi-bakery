const api = require('../../utils/api');
const { time } = require('../../utils/util');

Page({
  data: { list: [] },
  onShow() { this.load(); },
  async load() {
    try { this.setData({ list: (await api.call('staff')).map((u) => ({ ...u, since: time(u.createdAt, true) })) }); } catch (e) {}
  },
  async rename() {
    const r = await new Promise((res) => wx.showModal({ title: '我的称呼', editable: true, success: res }));
    if (!r.confirm) return;
    try { await api.call('renameStaff', { nickname: r.content }); this.load(); } catch (e) {}
  },
  remove(e) {
    const u = this.data.list[e.currentTarget.dataset.i];
    wx.showModal({
      title: `移除「${u.nickname}」？`, content: u.me ? '移除自己后你将不能再管理店铺' : '对方将不能再管理店铺', confirmColor: '#c9573d',
      success: async (r) => {
        if (!r.confirm) return;
        try {
          await api.call('removeStaff', { id: u._id });
          if (u.me) { getApp().globalData.isAdmin = false; wx.reLaunch({ url: '/pages/mine/mine' }); } else this.load();
        } catch (err) {}
      },
    });
  },
});
