Component({
  properties: { blocks: { type: Array, value: [] } },
  methods: {
    preview(e) {
      const urls = this.data.blocks.filter((b) => b.type === 'image' && b.image).map((b) => b.image);
      if (urls.length) wx.previewImage({ current: e.currentTarget.dataset.src, urls });
    },
  },
});
