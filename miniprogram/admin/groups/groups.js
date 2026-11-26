const api = require('../../utils/api');
const { time, navigate } = require('../../utils/util');
const privacy = require('../../utils/privacy');

const STATE = { active: '进行中', upcoming: '未开始', ended: '已截团' };

Page({
  data: { list: [], loaded: false, loadError: '', closingId: '' },
  onShow() {
    this.load();
  },
  onPullDownRefresh() {
    this.load().then(() => wx.stopPullDownRefresh());
  },
  async load() {
    try {
      const r = await api.call('adminGroups', {}, { silent: true }); // 失败只显示页内失败态（第三轮 UI P3）
      this.setData({
        loaded: true,
        loadError: '',
        list: r.map((g) => ({
          ...g,
          stateText: STATE[g.state],
          range: `${time(g.startAt)} ~ ${time(g.endAt)}`,
          sold: g.items.reduce((n, i) => n + (i.sold || 0), 0),
        })),
      });
    } catch (e) {
      this.setData({ loadError: (e && e.message) || '网络不太好' });
    }
  },
  add() {
    navigate('/admin/group-edit/group-edit');
  },
  edit(e) {
    navigate('/admin/group-edit/group-edit?id=' + e.currentTarget.dataset.id);
  },
  summary(e) {
    navigate('/admin/group-summary/group-summary?id=' + e.currentTarget.dataset.id);
  },
  copyLink(e) {
    // 复制小程序路径，可粘贴到公众号文章/群公告里
    wx.setClipboardData({
      data: '/pages/group/group?id=' + e.currentTarget.dataset.id,
      fail: (err) => privacy.explainFail(err, '复制'),
    });
  },
  // 截团/重新开放：说明后果，处理中防连点（第三轮 UI P3）
  close(e) {
    const { id, closed } = e.currentTarget.dataset;
    if (this.data.closingId) return;
    wx.showModal({
      title: closed ? '重新开放这个团？' : '提前截团？',
      content: closed ? '重新开放后，顾客在接龙时间内可以继续下单。' : '截团后顾客就不能再接龙了，已下的单不受影响。',
      confirmText: closed ? '重新开放' : '截团',
      ...(closed ? {} : { confirmColor: '#c9573d' }),
      success: async (r) => {
        if (!r.confirm || this.data.closingId) return;
        this.setData({ closingId: id });
        try {
          await api.call('closeGroup', { id, closed: !closed }, { loading: closed ? '开放中' : '截团中' });
          wx.showToast({ title: closed ? '已重新开放' : '已截团', icon: 'none' });
          await this.load();
        } catch (err) {
        } finally {
          this.setData({ closingId: '' });
        }
      },
    });
  },
});
