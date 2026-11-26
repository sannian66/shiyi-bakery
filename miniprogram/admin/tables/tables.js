const api = require('../../utils/api');
const privacy = require('../../utils/privacy');
const modal = (opts) =>
  new Promise((res) => wx.showModal({ ...opts, success: res, fail: () => res({ confirm: false }) }));

Page({
  data: { list: [], loaded: false, loadError: '', qr: null, qrName: '', busy: false },
  onShow() {
    this.load();
  },
  // 失败只显示页内失败态，不再同时弹通用提示（第三轮 UI P3）
  async load() {
    try {
      this.setData({ list: await api.call('tables', {}, { silent: true }), loaded: true, loadError: '' });
    } catch (e) {
      this.setData({ loadError: (e && e.message) || '网络不太好' });
    }
  },
  /** 新增/改名/删除/生成二维码同一时间只做一件，连点不会建出重复桌台（第三轮 UI P3） */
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

  async add() {
    if (this.data.busy) return;
    const r = await modal({ title: '新增桌台', editable: true, placeholderText: '比如：1 号桌 / 窗边 / 吧台' });
    const name = r.confirm ? (r.content || '').trim() : '';
    if (!r.confirm) return;
    if (!name) return wx.showToast({ title: '桌名不能为空', icon: 'none' });
    await this.guard(async () => {
      await api.call('saveTable', { table: { name, sort: this.data.list.length } }, { loading: '保存中' });
      wx.showToast({ title: '已新增', icon: 'success' });
      await this.load();
    });
  },

  async rename(e) {
    if (this.data.busy) return;
    const t = this.data.list[e.currentTarget.dataset.i];
    const r = await modal({ title: '改桌名', editable: true, content: t.name });
    if (!r.confirm) return;
    const name = (r.content || '').trim();
    if (!name) return wx.showToast({ title: '桌名不能为空', icon: 'none' });
    if (name === t.name) return;
    await this.guard(async () => {
      await api.call('saveTable', { table: { _id: t._id, name, sort: t.sort } }, { loading: '保存中' });
      await this.load();
    });
  },

  async del(e) {
    if (this.data.busy) return;
    const t = this.data.list[e.currentTarget.dataset.i];
    const r = await modal({
      title: `删除「${t.name}」？`,
      content: '删除后这张桌子的二维码就扫不了了',
      confirmText: '删除',
      confirmColor: '#c9573d',
    });
    if (!r.confirm) return;
    await this.guard(async () => {
      await api.call('deleteTable', { id: t._id }, { loading: '删除中' });
      wx.showToast({ title: '已删除', icon: 'none' });
      await this.load();
    });
  },

  async qrcode(e) {
    const t = this.data.list[e.currentTarget.dataset.i];
    await this.guard(async () => {
      try {
        const { fileID } = await api.call('tableQrcode', { id: t._id }, { loading: '生成中' });
        const { tempFilePath } = await wx.cloud.downloadFile({ fileID });
        this.setData({ qr: tempFilePath, qrName: t.name });
      } catch (err) {
        if (!err.shown) wx.showToast({ title: '生成失败：小程序需先发布上线', icon: 'none' });
      }
    });
  },
  closeQr() {
    this.setData({ qr: null });
  },
  saveQr() {
    wx.saveImageToPhotosAlbum({
      filePath: this.data.qr,
      success: () => wx.showToast({ title: '已保存到相册，拿去打印吧', icon: 'none' }),
      fail: (err) => privacy.explainFail(err, '保存图片到相册'),
    });
  },
});
