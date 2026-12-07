const api = require('../../utils/api');
const { chooseImages, uploadImages } = require('../../utils/upload');

const yuan = (fen) => (fen == null || fen === '' ? '' : String(fen / 100));
const fen = (y) => Math.round(parseFloat(y) * 100);
const newSku = (name = '默认') => ({ id: '', name, price: '', stock: '', dailyStock: '' });
/** 输入框里的数量：留空 = null（不限 / 不补货） */
const qty = (v) => (v === '' || v == null ? null : Math.max(0, parseInt(v, 10) || 0));

Page({
  data: {
    id: '',
    p: {
      name: '',
      subtitle: '',
      description: '',
      images: [],
      categoryId: '',
      dinein: true,
      pickup: true,
      delivery: true,
      mail: false,
      onSale: true,
      sort: 0,
    },
    skus: [newSku()],
    multi: false,
    categories: [],
    catIndex: -1,
    uploading: false,
    saving: false,
    imgMap: {},
  },

  async onLoad(q) {
    if (q.id) {
      this.setData({ id: q.id });
      wx.setNavigationBarTitle({ title: '编辑商品' });
    }
    try {
      const { categories, products } = await api.call('products', {}, { loading: true });
      const data = { categories };
      if (q.id) {
        const p = products.find((x) => x._id === q.id);
        if (p) {
          data.p = p;
          data.skus = p.skus.map((s) => ({
            id: s.id,
            name: s.name,
            price: yuan(s.price),
            stock: s.stock == null ? '' : String(s.stock),
            stockBase: s.stock == null ? null : s.stock, // 打开编辑页时的库存，保存时按差值调整，避免覆盖期间卖出的数量
            dailyStock: s.dailyStock == null ? '' : String(s.dailyStock),
          }));
          data.multi = p.skus.length > 1 || p.skus[0].name !== '默认';
          data.catIndex = categories.findIndex((c) => c._id === p.categoryId);
        }
      } else if (q.categoryId) {
        data.catIndex = categories.findIndex((c) => c._id === q.categoryId);
      }
      if (data.p && data.p.images && data.p.images.some((u) => typeof u === 'string' && u.startsWith('cloud://'))) {
        try {
          data.imgMap = await api.call('signUrls', { fileIds: data.p.images }, { silent: true });
        } catch (e) {}
      }
      this.setData(data);
    } catch (e) {}
  },

  // ---- 图片 ----
  async addImages() {
    const left = 9 - this.data.p.images.length;
    if (left <= 0) return;
    let paths;
    try {
      paths = await chooseImages(left);
    } catch (e) {
      return;
    }
    this.setData({ uploading: true });
    wx.showLoading({ title: '上传中', mask: true });
    try {
      const ids = await uploadImages(paths);
      let extra = {};
      try {
        extra = await api.call('signUrls', { fileIds: ids }, { silent: true });
      } catch (e) {}
      this.setData({ 'p.images': this.data.p.images.concat(ids), imgMap: { ...this.data.imgMap, ...extra } });
    } catch (e) {
      wx.showToast({ title: '上传失败，请重试', icon: 'none' });
    }
    wx.hideLoading();
    this.setData({ uploading: false });
  },
  imageAction(e) {
    const i = e.currentTarget.dataset.i;
    const imgs = this.data.p.images.slice();
    wx.showActionSheet({
      itemList: i === 0 ? ['查看大图', '删除'] : ['查看大图', '设为封面', '删除'],
      success: ({ tapIndex }) => {
        const act = i === 0 ? ['view', 'del'][tapIndex] : ['view', 'cover', 'del'][tapIndex];
        if (act === 'view') {
          const urls = imgs.map((u) => this.data.imgMap[u] || u).filter((u) => /^https?:\/\//.test(u));
          if (urls.length) wx.previewImage({ current: urls[i] || urls[0], urls });
        }
        if (act === 'cover') {
          const [x] = imgs.splice(i, 1);
          imgs.unshift(x);
          this.setData({ 'p.images': imgs });
        }
        if (act === 'del') {
          imgs.splice(i, 1);
          this.setData({ 'p.images': imgs });
        }
      },
    });
  },

  // ---- 基本字段 ----
  onInput(e) {
    this.setData({ ['p.' + e.currentTarget.dataset.k]: e.detail.value });
  },
  onSwitch(e) {
    this.setData({ ['p.' + e.currentTarget.dataset.k]: e.detail.value });
  },
  onCat(e) {
    this.setData({ catIndex: Number(e.detail.value) });
  },
  async newCategory() {
    const r = await new Promise((res) =>
      wx.showModal({ title: '新建分类', editable: true, placeholderText: '比如：欧包 / 甜品 / 吐司', success: res }),
    );
    if (!r.confirm || !r.content.trim()) return;
    try {
      const { _id } = await api.call('saveCategory', { category: { name: r.content.trim() } });
      const categories = this.data.categories.concat({ _id, name: r.content.trim() });
      this.setData({ categories, catIndex: categories.length - 1 });
    } catch (e) {}
  },

  // ---- 规格 ----
  toggleMulti(e) {
    const multi = e.detail.value;
    let skus = this.data.skus;
    if (multi && skus.length === 1 && skus[0].name === '默认') skus = [{ ...skus[0], name: '' }];
    if (!multi) skus = [{ ...skus[0], name: '默认' }];
    this.setData({ multi, skus });
  },
  onSku(e) {
    const { i, k } = e.currentTarget.dataset;
    this.setData({ [`skus[${i}].${k}`]: e.detail.value });
  },
  addSku() {
    this.setData({ skus: this.data.skus.concat(newSku('')) });
  },
  delSku(e) {
    const skus = this.data.skus.slice();
    skus.splice(e.currentTarget.dataset.i, 1);
    this.setData({ skus });
  },

  // ---- 保存 ----
  async save() {
    const { p, skus, multi, categories, catIndex, id, uploading } = this.data;
    if (uploading) return wx.showToast({ title: '图片还在上传', icon: 'none' });
    if (!p.name.trim()) return wx.showToast({ title: '给面包起个名字吧', icon: 'none' });
    if (!p.dinein && !p.pickup && !p.delivery && !p.mail)
      return wx.showToast({ title: '堂食、自取、外卖、邮寄至少开一个', icon: 'none' });
    for (const s of skus) {
      if (multi && !s.name.trim()) return wx.showToast({ title: '规格名不能为空', icon: 'none' });
      if (!(parseFloat(s.price) > 0))
        return wx.showToast({ title: `请填写${multi ? '「' + s.name + '」的' : ''}价格`, icon: 'none' });
    }
    const product = {
      _id: id || undefined,
      name: p.name,
      subtitle: p.subtitle,
      description: p.description,
      images: p.images,
      categoryId: catIndex >= 0 ? categories[catIndex]._id : '',
      dinein: p.dinein,
      pickup: p.pickup,
      delivery: p.delivery,
      mail: p.mail,
      onSale: p.onSale,
      sort: Number(p.sort) || 0,
      skus: skus.map((s) => ({
        id: s.id,
        name: multi ? s.name.trim() : '默认',
        price: fen(s.price),
        stock: qty(s.stock),
        stockBase: s.stockBase === undefined ? undefined : s.stockBase,
        dailyStock: qty(s.dailyStock),
      })),
    };
    this.setData({ saving: true });
    try {
      await api.call('saveProduct', { product }, { loading: '保存中' });
      wx.showToast({ title: id ? '已保存' : '上架成功', icon: 'success' });
      setTimeout(() => wx.navigateBack({ fail: () => wx.redirectTo({ url: '/admin/products/products' }) }), 700);
    } catch (e) {}
    this.setData({ saving: false });
  },

  remove() {
    wx.showModal({
      title: '归档这个商品？',
      content: '商品将从售卖列表移除，历史订单和统计保留。暂时不卖也可以关掉「上架」。',
      confirmText: '归档',
      confirmColor: '#c9573d',
      success: async (r) => {
        if (!r.confirm) return;
        try {
          await api.call('deleteProduct', { id: this.data.id }, { loading: true });
          wx.navigateBack();
        } catch (e) {}
      },
    });
  },
});
