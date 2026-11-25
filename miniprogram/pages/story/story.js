Page({
  data: { settings: {}, blocks: [], image: '/images/story.jpg', canPreview: false },
  async onLoad() { const app = getApp(); await app.ensureLogin(); let settings = app.globalData.settings || {}; try { settings = await app.refreshSettings(); } catch (e) { console.error('refreshSettings', e); }
    const image = settings.brandStoryImage || '/images/story.jpg';
    // previewImage 不支持包内路径：只有店主上传的云图/网络图才开放大图预览（评审2-UI #22）
    this.setData({ settings, blocks: settings.brandStoryBlocks || [], image, canPreview: /^(cloud|https?):\/\//.test(image) });
  },
  preview() { if (this.data.canPreview) wx.previewImage({ urls: [this.data.image] }); },
  onShareAppMessage() { return { title: '因为给家人，所以选择最好 · 十一的面包', path: '/pages/story/story' }; },
});
