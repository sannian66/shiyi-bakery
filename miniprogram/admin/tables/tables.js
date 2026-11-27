const api = require('../../utils/api');

Page({
  data: { list: [], qr: null, qrName: '' },
  onShow() {
    this.load();
  },
  async load() {
    try {
      this.setData({ list: await api.call('tables') });
    } catch (e) {}
  },

  async add() {
    const r = await new Promise((res) =>
      wx.showModal({ title: '新增桌台', editable: true, placeholderText: '比如：1 号桌 / 窗边 / 吧台', success: res }),
    );
    if (!r.confirm || !r.content.trim()) return;
    try {
      await api.call('saveTable', { table: { name: r.content.trim(), sort: this.data.list.length } });
      this.load();
    } catch (e) {}
  },

  async rename(e) {
    const t = this.data.list[e.currentTarget.dataset.i];
    const r = await new Promise((res) =>
      wx.showModal({ title: '改桌名', editable: true, content: t.name, success: res }),
    );
    if (!r.confirm || !r.content.trim()) return;
    try {
      await api.call('saveTable', { table: { _id: t._id, name: r.content.trim(), sort: t.sort } });
      this.load();
    } catch (err) {}
  },

  del(e) {
    const t = this.data.list[e.currentTarget.dataset.i];
    wx.showModal({
      title: `删除「${t.name}」？`,
      content: '删除后这张桌子的二维码就扫不了了',
      confirmColor: '#c9573d',
      success: async (r) => {
        if (r.confirm) {
          try {
            await api.call('deleteTable', { id: t._id });
            this.load();
          } catch (err) {}
        }
      },
    });
  },

  async qrcode(e) {
    const t = this.data.list[e.currentTarget.dataset.i];
    try {
      const { fileID } = await api.call('tableQrcode', { id: t._id }, { loading: '生成中' });
      const { tempFilePath } = await wx.cloud.downloadFile({ fileID });
      this.setData({ qr: tempFilePath, qrName: t.name });
    } catch (err) {
      if (!err.shown) wx.showToast({ title: '生成失败：小程序需先发布上线', icon: 'none' });
    }
  },
  closeQr() {
    this.setData({ qr: null });
  },
  saveQr() {
    wx.saveImageToPhotosAlbum({
      filePath: this.data.qr,
      success: () => wx.showToast({ title: '已保存到相册，拿去打印吧', icon: 'none' }),
      fail: (e) => {
        if (/auth/.test(e.errMsg)) wx.openSetting();
      },
    });
  },
});
