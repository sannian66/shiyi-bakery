const api = require('../../utils/api');
const { time } = require('../../utils/util');
const privacy = require('../../utils/privacy');

const STATE = { active: '进行中', upcoming: '未开始', ended: '已截团' };

Page({
  data: { list: [], loaded: false, loadError: '' },
  onShow() { this.load(); },
  onPullDownRefresh() { this.load().then(() => wx.stopPullDownRefresh()); },
  async load() {
    try {
      const r = await api.call('adminGroups');
      this.setData({
        loaded: true, loadError: '',
        list: r.map((g) => ({ ...g, stateText: STATE[g.state], range: `${time(g.startAt)} ~ ${time(g.endAt)}`, sold: g.items.reduce((n, i) => n + (i.sold || 0), 0) })),
      });
    } catch (e) {
      this.setData({ loadError: (e && e.message) || '网络不太好' });
    }
  },
  add() { wx.navigateTo({ url: '/admin/group-edit/group-edit' }); },
  edit(e) { wx.navigateTo({ url: '/admin/group-edit/group-edit?id=' + e.currentTarget.dataset.id }); },
  summary(e) { wx.navigateTo({ url: '/admin/group-summary/group-summary?id=' + e.currentTarget.dataset.id }); },
  copyLink(e) {
    // 复制小程序路径，可粘贴到公众号文章/群公告里
    wx.setClipboardData({ data: '/pages/group/group?id=' + e.currentTarget.dataset.id, fail: (err) => privacy.explainFail(err, '复制') });
  },
  close(e) {
    const { id, closed } = e.currentTarget.dataset;
    wx.showModal({
      title: closed ? '重新开放这个团？' : '提前截团？', content: closed ? '' : '截团后顾客就不能再接龙了',
      success: async (r) => {
        if (!r.confirm) return;
        try { await api.call('closeGroup', { id, closed: !closed }); this.load(); } catch (err) {}
      },
    });
  },
});
