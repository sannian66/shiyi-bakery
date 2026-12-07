Component({
  properties: { blocks: { type: Array, value: [] } },
  methods: {
    preview(e) {
      const urls = this.data.blocks
        .filter((b) => b.type === 'image' && /^https?:\/\//.test(b.image || ''))
        .map((b) => b.image);
      if (urls.length) {
        const src = e.currentTarget.dataset.src;
        wx.previewImage({ current: urls.includes(src) ? src : urls[0], urls });
      }
    },
  },
});
