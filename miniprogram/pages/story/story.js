Page({
  data: { settings: {}, blocks: [], image: '/images/story.jpg' },
  async onLoad() {
    const app = getApp();
    await app.ready;
    let settings = app.globalData.settings || {};
    try {
      settings = await app.refreshSettings();
    } catch (e) {}
    this.setData({
      settings,
      blocks: settings.brandStoryBlocks || [],
      image: settings.brandStoryImage || '/images/story.jpg',
    });
  },
  preview() {
    if (/^https?:\/\//.test(this.data.image || '')) wx.previewImage({ urls: [this.data.image] });
  },
  onShareAppMessage() {
    return { title: '因为给家人，所以选择最好 · 十一的面包', path: '/pages/story/story' };
  },
});
