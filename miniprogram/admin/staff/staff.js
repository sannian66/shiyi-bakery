const api = require('../../utils/api');
const { time } = require('../../utils/util');
const privacy = require('../../utils/privacy');

const ask = (opts) =>
  new Promise((res) => wx.showModal({ ...opts, success: res, fail: () => res({ confirm: false }) }));

Page({
  // isOwner：我是不是店主。只有店主能移除别的店员、看和换邀请码、把店主交给别人
  data: {
    list: [],
    isOwner: false,
    code: '',
    codeState: '',
    probing: false,
    loaded: false,
    loadError: '',
    busy: false,
  },
  onShow() {
    this.load();
  },

  // 加载中 / 失败 / 列表三态（第三轮 UI P3）：失败给原因和重试，刷新失败保留原列表
  async load() {
    try {
      const list = (await api.call('staff', {}, { silent: true })).map((u) => ({
        ...u,
        since: time(u.createdAt, true),
      }));
      const me = list.find((u) => u.me);
      const isOwner = !!me && me.owner;
      this.setData({ list, isOwner, loaded: true, loadError: '' });
      if (isOwner) {
        try {
          this.showInvite(await api.call('inviteInfo', {}, { silent: true }));
        } catch (_) {
          this.setData({ codeState: '邀请码没读到，请稍后重新打开本页' });
        }
      }
    } catch (e) {
      this.setData({ loadError: (e && e.message) || '网络不太好' });
    }
  },
  /** 同一时间只做一件店员操作，防止连点重复提交 */
  async guard(fn) {
    if (this.data.busy) return;
    this.setData({ busy: true });
    try {
      await fn();
    } catch (_) {
    } finally {
      this.setData({ busy: false });
    }
  },

  async rename() {
    if (this.data.busy) return;
    const me = this.data.list.find((u) => u.me) || {};
    const r = await ask({
      title: '我的称呼',
      editable: true,
      content: me.nickname || '',
      placeholderText: '店里同事怎么称呼你',
    });
    if (!r.confirm) return;
    const nickname = (r.content || '').trim();
    if (!nickname) return wx.showToast({ title: '称呼不能为空', icon: 'none' });
    await this.guard(async () => {
      await api.call('renameStaff', { nickname }, { loading: true });
      await this.load();
    });
  },

  // 店主移除别人；普通店员只能自己退出
  async remove(e) {
    if (this.data.busy) return;
    const u = this.data.list[e.currentTarget.dataset.i];
    const r = await ask(
      u.me
        ? {
            title: '退出店员？',
            content: '退出后你将不能再管理店铺，想回来要重新输入邀请码',
            confirmText: '退出',
            confirmColor: '#c9573d',
          }
        : {
            title: `移除「${u.nickname}」？`,
            content: '对方将不能再管理店铺。如果不想让对方再加回来，记得顺手换一个邀请码',
            confirmText: '移除',
            confirmColor: '#c9573d',
          },
    );
    if (!r.confirm) return;
    await this.guard(async () => {
      await api.call('removeStaff', { id: u._id }, { loading: true });
      if (u.me) {
        getApp().globalData.isAdmin = false;
        wx.reLaunch({ url: '/pages/mine/mine' });
      } else await this.load();
    });
  },

  async transfer(e) {
    if (this.data.busy) return;
    const u = this.data.list[e.currentTarget.dataset.i];
    const r = await ask({
      title: `把店主交给「${u.nickname}」？`,
      content: '交出去之后你会变成普通店员：不能再移除店员，也看不到邀请码；对方可以把你移除。',
      confirmText: '交出去',
      confirmColor: '#c9573d',
    });
    if (!r.confirm) return;
    await this.guard(async () => {
      await api.call('transferOwner', { id: u._id }, { loading: true });
      wx.showToast({ title: `「${u.nickname}」现在是店主`, icon: 'none' });
      this.setData({ code: '', codeState: '' });
      // 店主已转交：刷新本机身份缓存，订单页等不再显示店主专属按钮（F15）
      getApp().globalData.isOwner = false;
      getApp().login();
      await this.load();
    });
  },

  // ---- 邀请码（只有店主能看到这一块）：一次性、24 小时内有效（评审2 P2-2） ----
  showInvite(info) {
    let codeState = '';
    if (info.oneTime && !info.code) codeState = '还没有邀请码，点「换一个」生成';
    else if (info.usedAt) codeState = `已被「${info.usedBy || '店员'}」使用，已作废；再招人请换一个`;
    else if (info.oneTime && !info.active) codeState = '已过期，请换一个';
    else if (info.oneTime) codeState = `一次性使用，${time(info.expiresAt, true)} 前有效`;
    // 评审4 P3-1：有人在乱试邀请码（全店输错达到阈值）时提醒店主可以重新生成
    this.setData({ code: info.code || '', codeState, probing: !!info.probing });
  },
  copyCode() {
    if (this.data.code) wx.setClipboardData({ data: this.data.code, fail: (err) => privacy.explainFail(err, '复制') });
  },

  async randomCode() {
    const r = await ask({
      title: '换一个新的邀请码？',
      content: '旧的邀请码会立刻失效；新码只能用一次，24 小时内有效。已经加入的店员不受影响。',
      confirmText: '换一个',
    });
    if (!r.confirm) return;
    this.setCode({ random: true });
  },

  async customCode() {
    const r = await ask({
      title: '自己定一个邀请码',
      editable: true,
      placeholderText: '8 到 32 位，字母加数字，别用生日、电话、1234 这类好猜的',
    });
    if (!r.confirm) return;
    const code = (r.content || '').trim();
    if (!/^[A-Za-z0-9_-]{8,32}$/.test(code) || !/[A-Za-z]/.test(code) || !/\d/.test(code)) {
      return wx.showToast({ title: '要 8 到 32 位，字母和数字都要有', icon: 'none' });
    }
    this.setCode({ code });
  },

  async setCode(params) {
    await this.guard(async () => {
      const { code, expiresAt } = await api.call('setInviteCode', params, { loading: true });
      this.showInvite({ code, expiresAt, oneTime: true, active: true });
      wx.showToast({ title: '邀请码已更换', icon: 'success' });
    });
  },
  // 店员入口卡片：打开即弹出「店员入口」，邀请码不放进卡片（RU26）
  onShareAppMessage() {
    return { title: '十一的面包 · 店员入口', path: '/pages/mine/mine?join=1' };
  },
});
