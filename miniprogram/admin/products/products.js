const api = require('../../utils/api');

Page({
  data: { groups: [], categories: [], total: 0, loaded: false, autoRestockTime: '', imgMap: {}, catOpen: false },
  onShow() {
    this.load();
  },
  onPullDownRefresh() {
    this.load().then(() => wx.stopPullDownRefresh());
  },

  async load() {
    try {
      const { categories, products, autoRestockTime } = await api.call('products');
      const list = categories.map((c) => ({ cat: c, items: products.filter((p) => p.categoryId === c._id) }));
      const other = products.filter((p) => !categories.find((c) => c._id === p.categoryId));
      if (other.length) list.push({ cat: { _id: '', name: '未分类' }, items: other });
      list.forEach((g) =>
        g.items.forEach((p) => {
          p.priceText = p.skus.map((s) => s.price).reduce((a, b) => Math.min(a, b));
          p.stockText = p.skus.every((s) => s.stock == null)
            ? '不限量'
            : '库存 ' + p.skus.map((s) => (s.stock == null ? '∞' : s.stock)).join('/');
          p.soldOut = p.skus.every((s) => s.stock === 0);
          // 单规格商品顺手显示每日数量，方便看出「一键补货」会补到多少
          if (p.skus.length === 1 && p.skus[0].dailyStock != null) p.stockText += ' · 每日 ' + p.skus[0].dailyStock;
        }),
      );
      this.dailyCount = products.filter((p) => p.skus.some((s) => s.dailyStock != null)).length;
      const cloudIds = products
        .map((p) => (p.images || [])[0])
        .filter((u) => typeof u === 'string' && u.startsWith('cloud://'));
      let imgMap = {};
      if (cloudIds.length) {
        try {
          imgMap = await api.call('signUrls', { fileIds: cloudIds }, { silent: true });
        } catch (e) {}
      }
      this.setData({
        groups: list,
        categories,
        total: products.length,
        loaded: true,
        autoRestockTime: autoRestockTime || '',
        imgMap,
      });
    } catch (e) {}
  },

  edit(e) {
    wx.navigateTo({ url: '/admin/product-edit/product-edit?id=' + e.currentTarget.dataset.id });
  },
  add() {
    wx.navigateTo({ url: '/admin/product-edit/product-edit' });
  },

  async toggleSale(e) {
    const { id, on } = e.currentTarget.dataset;
    try {
      await api.call('saveProduct', { product: { _id: id, onSale: !on } });
      wx.showToast({ title: on ? '已下架' : '已上架', icon: 'none' });
      this.load();
    } catch (err) {}
  },

  // 快速改库存（每天出炉后用）
  async quickStock(e) {
    const p = this.findProduct(e.currentTarget.dataset.id);
    if (p.skus.length > 1) return this.edit(e);
    const r = await new Promise((res) =>
      wx.showModal({
        title: `「${p.name}」今天有几个？`,
        editable: true,
        placeholderText: '留空 = 不限量',
        content: p.skus[0].stock == null ? '' : String(p.skus[0].stock),
        success: res,
      }),
    );
    if (!r.confirm) return;
    const v = r.content.trim();
    const stock = v === '' ? null : parseInt(v, 10);
    if (v !== '' && !(stock >= 0)) return wx.showToast({ title: '请输入数字', icon: 'none' });
    try {
      // 填的是店里实有数量：不限量时直接存；有数量时后端扣掉未付款订单占用，避免取消返库后超出
      await api.call('saveProduct', {
        product: {
          _id: p._id,
          skus: [stock == null ? { ...p.skus[0], stock } : { ...p.skus[0], stock, physicalStock: stock }],
        },
      });
      this.load();
    } catch (err) {}
  },

  // 一键补货：把填了「每日数量」的商品，库存恢复成每日数量（每天出炉后点一下）
  restock() {
    const n = this.dailyCount || 0;
    if (!n) {
      wx.showModal({
        title: '还没有设置每日数量',
        showCancel: false,
        confirmText: '知道了',
        content: '先点进商品，在「每日数量」里填上每天出炉几个。之后每天点一下「一键补货」，库存就会恢复成这个数。',
      });
      return;
    }
    wx.showModal({
      title: '一键补货？',
      confirmText: '补货',
      content: `会把 ${n} 个商品的库存恢复成各自的「每日数量」，没填每日数量的商品不变。`,
      success: async (r) => {
        if (!r.confirm) return;
        try {
          const res = await api.call('restock', {}, { loading: '补货中' });
          wx.showToast({ title: `已补货 ${res.products} 个商品`, icon: 'none' });
          this.load();
        } catch (e) {}
      },
    });
  },

  findProduct(id) {
    for (const g of this.data.groups) for (const p of g.items) if (p._id === id) return p;
    return null;
  },

  manageCats() {
    this.setData({ catOpen: true });
  },
  closeCats() {
    this.setData({ catOpen: false });
  },
  addCat() {
    this.setData({ catOpen: false });
    this.editCat({});
  },
  pickCat(e) {
    const c = this.data.categories[Number(e.currentTarget.dataset.i)];
    this.setData({ catOpen: false });
    if (c) this.editCat(c);
  },

  async editCat(c) {
    const r = await new Promise((res) =>
      wx.showModal({
        title: c._id ? '改分类名（清空=删除）' : '新建分类',
        editable: true,
        content: c.name || '',
        placeholderText: '分类名',
        success: res,
      }),
    );
    if (!r.confirm) return;
    const name = r.content.trim();
    try {
      if (!name && c._id) await api.call('deleteCategory', { id: c._id });
      else if (name) await api.call('saveCategory', { category: { _id: c._id, name, sort: c.sort } });
      this.load();
    } catch (e) {}
  },
});
