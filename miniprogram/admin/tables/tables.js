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
      const { fileID, base64 } = await api.call('tableQrcode', { id: t._id }, { loading: '生成中' });
      let qrPath = '';
      if (base64 && wx.getFileSystemManager && wx.env && wx.env.USER_DATA_PATH) {
        const target = `${wx.env.USER_DATA_PATH}/table-${t._id}-${Date.now()}.png`;
        await new Promise((resolve, reject) =>
          wx.getFileSystemManager().writeFile({
            filePath: target,
            data: base64,
            encoding: 'base64',
            success: resolve,
            fail: reject,
          }),
        );
        qrPath = target;
      } else {
        const { tempFilePath } = await wx.cloud.downloadFile({ fileID });
        qrPath = tempFilePath;
      }
      this.setData({ qr: qrPath, qrName: t.name });
    } catch (err) {
      if (!err.shown) wx.showToast({ title: '生成失败：请确认小程序版本配置或稍后重试', icon: 'none' });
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
        if (/auth/i.test((e && e.errMsg) || '')) {
          wx.showModal({
            title: '需要相册权限',
            content: '请在小程序设置中允许保存到相册，才能下载桌码',
            confirmText: '去设置',
            success: (r) => r.confirm && wx.openSetting(),
          });
        }
      },
    });
  },
});
