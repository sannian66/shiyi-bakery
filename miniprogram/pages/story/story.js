// 包内默认图用从原图派生的 story-1080.jpg（评审4-UI P3-11 压缩进包，评审5-UI P3-11 提到 1080px 宽，3x 屏不糊）；
// 原图 story.jpg 不进包，云端默认值或旧设置里存的原图路径换成它
const STORY = '/images/story-1080.jpg';
const storyImage = (src) => (!src || src === '/images/story.jpg' ? STORY : src);
// 默认长图的文字逐句转写（评审5-UI P2-3）：读屏读到的就是图上写的字，图里的表情符号按意思写成文字。
// 图片与宣传语是店主素材，这里不改写；上线前请店主替换素材与改写宣传语（见上线指南），换图后同步改这里。
const STORY_TRANSCRIPT = [
  '十一的面包。',
  '十一是一个快三岁的小姑娘，',
  '她从小就是一个小吃货，',
  '特别对于可颂更是没有什么抵抗能力。',
  '为了让她能吃到最新鲜最健康的面包，',
  '老母亲老父亲到处学习、研究……',
  '于是就有了这一家“十一的面包”。',
  '我们的所有材料都是0添加的，',
  '拒绝科技与狠活。',
  '所有产品都是纯天然材料，纯手工制作。',
  'The best for you.',
  '我们希望大家和十一小朋友一样，',
  '吃到真正新鲜健康的面包。',
  '因为是给家人的，所以我们选择最好的。',
];
// 店主在设置里换了自己的长图：图上的字我们不知道，读屏只给概括，不读默认图的转写
const localCopyDir = () =>
  typeof wx.getFileSystemManager === 'function' && wx.env && wx.env.USER_DATA_PATH ? wx.env.USER_DATA_PATH : '';
const CUSTOM_TRANSCRIPT = ['十一的面包的品牌故事长图：因为给家人，所以选择最好。详细内容请联系店家了解。'];

Page({
  data: { settings: {}, blocks: [], image: STORY, canPreview: false, transcript: STORY_TRANSCRIPT },
  async onLoad() {
    const app = getApp();
    await app.ensureLogin();
    let settings = app.globalData.settings || {};
    try {
      settings = await app.refreshSettings();
    } catch (e) {
      console.error('refreshSettings', e);
    }
    const image = storyImage(settings.brandStoryImage);
    // previewImage 不支持包内路径：云图/网络图直接预览；包内默认图先复制到本地用户目录再预览（评审5-UI P3-11），
    // 没有文件系统接口的旧基础库不开放放大
    this.setData({
      settings,
      blocks: settings.brandStoryBlocks || [],
      image,
      canPreview: /^(cloud|https?):\/\//.test(image) || (image === STORY && !!localCopyDir()),
      transcript: image === STORY ? STORY_TRANSCRIPT : CUSTOM_TRANSCRIPT,
    });
  },
  preview() {
    if (!this.data.canPreview) return;
    const url = this.data.image === STORY ? this.localStory() : this.data.image;
    if (!url) return wx.showToast({ title: '这张图暂时不能放大，图上文字已在页面中', icon: 'none' });
    wx.previewImage({ current: url, urls: [url] });
  },
  /** 包内默认图复制到用户目录（只复制一次），返回可预览的本地路径；失败返回空串 */
  localStory() {
    if (this.storyCopy) return this.storyCopy;
    const dir = localCopyDir();
    if (!dir) return '';
    try {
      const fsm = wx.getFileSystemManager();
      const dest = dir + '/story-preview.jpg';
      let data;
      try {
        data = fsm.readFileSync(STORY); // 代码包内文件：先按包根绝对路径读，个别基础库要求不带开头的 /
      } catch (e) {
        data = fsm.readFileSync(STORY.slice(1));
      }
      fsm.writeFileSync(dest, data);
      this.storyCopy = dest;
      return dest;
    } catch (e) {
      console.warn('story preview copy', e);
      return '';
    }
  },
  onShareAppMessage() {
    return { title: '因为给家人，所以选择最好 · 十一的面包', path: '/pages/story/story' };
  },
});
