const { chooseImages, uploadImages } = require('../../utils/upload');
const blockId = () => 'b' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
Component({
  properties: { value: { type: Array, value: [] }, folder: { type: String, value: 'groups' } },
  data: { previewing: false, uploading: false },
  methods: {
    emit(value) {
      this.triggerEvent('change', { value });
    },
    add(e) {
      const type = e.currentTarget.dataset.type;
      this.emit(this.data.value.concat({ id: blockId(), type, text: '', image: '', bold: false }));
    },
    input(e) {
      const value = this.data.value.map((b, i) =>
        i === Number(e.currentTarget.dataset.i) ? { ...b, text: e.detail.value } : b,
      );
      this.emit(value);
    },
    bold(e) {
      const value = this.data.value.map((b, i) =>
        i === Number(e.currentTarget.dataset.i) ? { ...b, bold: e.detail.value } : b,
      );
      this.emit(value);
    },
    remove(e) {
      this.emit(this.data.value.filter((b, i) => i !== Number(e.currentTarget.dataset.i)));
    },
    move(e) {
      const i = Number(e.currentTarget.dataset.i),
        j = i + Number(e.currentTarget.dataset.delta);
      const value = this.data.value.slice();
      if (j < 0 || j >= value.length) return;
      const b = value[i];
      value[i] = value[j];
      value[j] = b;
      this.emit(value);
    },
    togglePreview() {
      this.setData({ previewing: !this.data.previewing });
    },
    async image(e) {
      if (this.data.uploading) return;
      const index = Number(e.currentTarget.dataset.i),
        id = this.data.value[index].id;
      this.setData({ uploading: true });
      try {
        const [path] = await chooseImages(1);
        wx.showLoading({ title: '上传中' });
        const [image] = await uploadImages([path], this.data.folder);
        this.emit(this.data.value.map((b) => (b.id === id ? { ...b, image } : b)));
      } catch (e) {
        if (e.message) wx.showToast({ title: e.message, icon: 'none' });
      } finally {
        wx.hideLoading();
        this.setData({ uploading: false });
      }
    },
  },
});
