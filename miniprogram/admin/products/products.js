const api = require('../../utils/api');
const { navigate } = require('../../utils/util');
/** 弹输入框/确认框的操作防连点：快速双击只弹一个框（UI5 自查） */
const once = (fn) =>
  async function (...args) {
    if (this.asking) return undefined;
    this.asking = true;
    try {
      return await fn.apply(this, args);
    } finally {
      this.asking = false;
    }
  };
const ask = (opts) =>
  new Promise((res) => wx.showModal({ ...opts, success: res, fail: () => res({ confirm: false }) }));

Page({
  data: { groups: [], categories: [], total: 0, loaded: false, loadError: '', autoRestockTime: '', togglingId: '' },
  onShow() {
    this.load();
  },
  onPullDownRefresh() {
    this.load().then(() => wx.stopPullDownRefresh());
  },

  async load() {
    try {
      const { categories, products, autoRestockTime } = await api.call('products', {}, { silent: true });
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
      this.setData({
        groups: list,
        categories,
        total: products.length,
        loaded: true,
        loadError: '',
        autoRestockTime: autoRestockTime || '',
      });
    } catch (e) {
      this.setData({ loadError: (e && e.message) || '网络不太好' });
    }
  },

  edit(e) {
    navigate('/admin/product-edit/product-edit?id=' + e.currentTarget.dataset.id);
  },
  add() {
    navigate('/admin/product-edit/product-edit');
  },

  // 上下架：同一商品处理中不重复提交，并显示处理中（第三轮 UI P3）
  async toggleSale(e) {
    const { id, on } = e.currentTarget.dataset;
    if (this.toggling) return;
    this.toggling = id;
    this.setData({ togglingId: id });
    try {
      await api.call('saveProduct', { product: { _id: id, onSale: !on } }, { loading: on ? '下架中' : '上架中' });
      wx.showToast({ title: on ? '已下架' : '已上架', icon: 'none' });
      await this.load();
    } catch (err) {
    } finally {
      this.toggling = '';
      this.setData({ togglingId: '' });
    }
  },

  // 快速改库存（每天出炉后用）
  quickStock: once(async function (e) {
    const p = this.findProduct(e.currentTarget.dataset.id);
    if (p.skus.length > 1) return this.edit(e);
    const r = await ask({
      title: `「${p.name}」今天有几个？`,
      editable: true,
      placeholderText: '留空 = 不限量',
      content: p.skus[0].stock == null ? '' : String(p.skus[0].stock),
    });
    if (!r.confirm) return;
    const v = r.content.trim();
    const stock = v === '' ? null : parseInt(v, 10);
    if (v !== '' && !(stock >= 0)) return wx.showToast({ title: '请输入数字', icon: 'none' });
    // 改库存走独立接口（O1/F8）：带上打开弹窗时看到的库存作 expectedStock，期间有人下单/补货则提示刷新，不覆盖别人的变动
    const sku = p.skus[0];
    try {
      await api.call(
        'adjustProductStock',
        { id: p._id, skuId: sku.id, stock, expectedStock: sku.stock == null ? null : sku.stock },
        { loading: '保存中', quietCodes: ['STOCK_CHANGED'] },
      );
      wx.showToast({ title: '库存已更新', icon: 'none' });
      this.load();
    } catch (err) {
      if (api.isCode(err, 'STOCK_CHANGED')) {
        wx.showModal({
          title: '库存刚刚变了',
          content: (err.message || '库存已经变化') + '。已为你刷新，请看一眼再改。',
          showCancel: false,
          confirmText: '好的',
        });
        this.load();
      }
    }
    return undefined;
  }),

  // 一键补货：把填了「每日数量」的商品，库存恢复成每日数量（每天出炉后点一下）
  restock: once(async function () {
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
    const r = await ask({
      title: '一键补货？',
      confirmText: '补货',
      content: `会把 ${n} 个商品的库存恢复成各自的「每日数量」，没填每日数量的商品不变。`,
    });
    if (!r.confirm) return;
    try {
      const res = await api.call('restock', {}, { loading: '补货中' });
      // O4-P2：没在本次时间内做完的补货/订单顺延由后台定时任务接着做，明确告诉店员
      if (res.carryPending) {
        wx.showModal({
          title: '补货已开始',
          showCancel: false,
          confirmText: '知道了',
          content: `已补货 ${res.products} 个商品${res.restockPending ? `，还有 ${res.restockPending} 个商品` : ''}；未付款订单的库存占用正在后台继续处理，约 2 分钟内完成，期间库存数字可能还会变化。`,
        });
      } else wx.showToast({ title: `已补货 ${res.products} 个商品`, icon: 'none' });
      this.load();
    } catch (e) {}
  }),

  findProduct(id) {
    for (const g of this.data.groups) for (const p of g.items) if (p._id === id) return p;
    return null;
  },

  manageCats() {
    const cats = this.data.categories;
    wx.showActionSheet({
      itemList: ['新建分类'].concat(cats.map((c) => `编辑「${c.name}」`)),
      success: async ({ tapIndex }) => {
        if (tapIndex === 0) return this.editCat({});
        this.editCat(cats[tapIndex - 1]);
      },
    });
  },

  editCat: once(async function (c) {
    const r = await ask({
      title: c._id ? '改分类名（清空=删除）' : '新建分类',
      editable: true,
      content: c.name || '',
      placeholderText: '分类名',
    });
    if (!r.confirm) return;
    const name = (r.content || '').trim();
    if (!name && !c._id) return wx.showToast({ title: '分类名不能为空', icon: 'none' });
    // 清空名称即删除分类：先二次确认（第三轮 UI P3）
    if (!name && c._id) {
      const yes = await new Promise((res) =>
        wx.showModal({
          title: `删除分类「${c.name}」？`,
          content: '分类里的商品不会删除，会显示在“未分类”里，可再改到别的分类。',
          confirmText: '删除',
          confirmColor: '#c9573d',
          success: res,
          fail: () => res({ confirm: false }),
        }),
      );
      if (!yes.confirm) return;
    }
    try {
      if (!name && c._id) await api.call('deleteCategory', { id: c._id }, { loading: '删除中' });
      else if (name) await api.call('saveCategory', { category: { _id: c._id, name, sort: c.sort } });
      this.load();
    } catch (e) {}
  }),
});
