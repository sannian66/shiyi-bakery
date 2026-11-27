const api = require('../../utils/api');
const { chooseImages, uploadImages, uploadFailed } = require('../../utils/upload');
const { requestId, parseYuan, parseCount, yuanInput, back } = require('../../utils/util');

const yuan = yuanInput; // 金额格式统一：分 ↔ 元 走 util
const fen = (y) => parseYuan(y);
const newSku = (name = '默认') => ({ id: '', name, price: '', stock: '', dailyStock: '' });
/** 输入框里的数量：留空 = null（不限 / 不补货）；格式在 formProblem 里先校验（评审6-UI P3-4） */
const qty = parseCount;

/** 保存前的表单检查，返回要提示的文字；空串表示可以保存（从 save 拆出，降低复杂度） */
function formProblem({ p, skus, multi, uploading, loaded, loadError }) {
  if (!loaded || loadError) return '资料还没加载好，请先重新加载';
  if (uploading) return '图片还在上传';
  if (!p.name.trim()) return '给面包起个名字吧';
  if (!p.dinein && !p.pickup && !p.delivery && !p.mail) return '堂食、自取、外卖、邮寄至少开一个';
  for (const s of skus) {
    const who = multi ? '「' + s.name + '」的' : '';
    if (multi && !s.name.trim()) return '规格名不能为空';
    if (!(parseYuan(s.price) > 0))
      return String(s.price || '').trim() ? `${who}价格格式不对，最多两位小数` : `请填写${who}价格`;
    if (Number.isNaN(parseCount(s.stock))) return `${who}今日库存请填整数，留空为不限`;
    if (Number.isNaN(parseCount(s.dailyStock))) return `${who}每日数量请填整数，留空为不补`;
  }
  return '';
}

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
    saved: false,
    loaded: false,
    loadError: '',
    missing: false,
  },

  onLoad(q) {
    this.q = q || {};
    if (this.q.id) {
      this.setData({ id: this.q.id });
      wx.setNavigationBarTitle({ title: '编辑商品' });
    }
    return this.load();
  },

  /** 加载分类与商品。编辑时找不到商品或加载失败：显示错误态并禁用保存，免得把空表单当成原商品保存（评审2-UI #16） */
  async load() {
    const q = this.q || {};
    this.setData({ loadError: '', loaded: false });
    try {
      const { categories, products } = await api.call('products', {}, { loading: true });
      const data = { categories, loaded: true };
      if (q.id) {
        const p = products.find((x) => x._id === q.id);
        if (!p) return this.setData({ loadError: '没有找到这个商品，可能已经归档', missing: true });
        data.p = p;
        data.skus = p.skus.map((s) => ({
          id: s.id,
          name: s.name,
          price: yuan(s.price),
          stock: s.stock == null ? '' : String(s.stock),
          stockBase: s.stock == null ? null : s.stock,
          dailyStock: s.dailyStock == null ? '' : String(s.dailyStock),
        }));
        data.multi = p.skus.length > 1 || p.skus[0].name !== '默认';
        data.catIndex = categories.findIndex((c) => c._id === p.categoryId);
      } else if (q.categoryId) {
        data.catIndex = categories.findIndex((c) => c._id === q.categoryId);
      }
      this.setData(data);
    } catch (e) {
      this.setData({ loadError: q.id ? '商品资料没加载出来，请重试' : '分类没加载出来，请重试' });
    }
  },
  backToList() {
    wx.navigateBack({ fail: () => wx.redirectTo({ url: '/admin/products/products' }) });
  },

  /** 表单改动后开启“未保存离开”提醒（评审2-UI #31） */
  markDirty() {
    if (this.dirty) return;
    this.dirty = true;
    if (wx.enableAlertBeforeUnload) wx.enableAlertBeforeUnload({ message: '商品还没保存，确定离开？' });
  },
  clearDirty() {
    this.dirty = false;
    if (wx.disableAlertBeforeUnload) wx.disableAlertBeforeUnload();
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
      this.setData({ 'p.images': this.data.p.images.concat(ids) });
      this.markDirty();
    } catch (e) {
      wx.hideLoading();
      // 部分成功的图片保留，免得重新选
      if (e.uploaded && e.uploaded.length) this.setData({ 'p.images': this.data.p.images.concat(e.uploaded) });
      uploadFailed(e);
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
        if (act === 'view') wx.previewImage({ current: imgs[i], urls: imgs });
        if (act === 'cover') {
          const [x] = imgs.splice(i, 1);
          imgs.unshift(x);
          this.setData({ 'p.images': imgs });
          this.markDirty();
        }
        if (act === 'del') {
          imgs.splice(i, 1);
          this.setData({ 'p.images': imgs });
          this.markDirty();
        }
      },
    });
  },

  // ---- 基本字段 ----
  onInput(e) {
    this.setData({ ['p.' + e.currentTarget.dataset.k]: e.detail.value });
    this.markDirty();
  },
  onSwitch(e) {
    this.setData({ ['p.' + e.currentTarget.dataset.k]: e.detail.value });
    this.markDirty();
  },
  onCat(e) {
    this.setData({ catIndex: Number(e.detail.value) });
    this.markDirty();
  },
  async newCategory() {
    if (this.asking) return; // 防连点：快速双击只弹一个框（UI5 自查）
    this.asking = true;
    let r;
    try {
      r = await new Promise((res) =>
        wx.showModal({
          title: '新建分类',
          editable: true,
          placeholderText: '比如：欧包 / 甜品 / 吐司',
          success: res,
          fail: () => res({ confirm: false }),
        }),
      );
    } finally {
      this.asking = false;
    }
    if (!r.confirm) return;
    if (!(r.content || '').trim()) return wx.showToast({ title: '分类名不能为空', icon: 'none' });
    try {
      const { _id } = await api.call('saveCategory', { category: { name: r.content.trim() } }, { loading: '新建中' });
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
    this.markDirty();
  },
  onSku(e) {
    const { i, k } = e.currentTarget.dataset;
    this.setData({ [`skus[${i}].${k}`]: e.detail.value });
    this.markDirty();
  },
  addSku() {
    this.setData({ skus: this.data.skus.concat(newSku('')) });
    this.markDirty();
  },
  delSku(e) {
    const skus = this.data.skus.slice();
    skus.splice(e.currentTarget.dataset.i, 1);
    this.setData({ skus });
    this.markDirty();
  },

  // ---- 保存 ----
  async save() {
    if (this.data.saving || this.data.saved) return; // 防连点；保存成功后直到离开页面都不能再点（评审2-UI #1）
    const { p, skus, multi, categories, catIndex, id } = this.data;
    const problem = formProblem(this.data);
    if (problem) return wx.showToast({ title: problem, icon: 'none' });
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
      // stockBase：打开页面时读到的库存。后端将按「stock - stockBase」的差值调整，避免覆盖期间顾客下单扣掉的库存；
      // 过渡期仍发送 stock，旧后端照旧整值保存（契约 C2）
      skus: skus.map((s) => ({
        id: s.id,
        name: multi ? s.name.trim() : '默认',
        price: fen(s.price),
        stock: qty(s.stock),
        stockBase: s.id ? (s.stockBase === undefined ? null : s.stockBase) : null,
        dailyStock: qty(s.dailyStock),
      })),
    };
    // 新建和编辑都带 requestId：超时后重点保存不会重复上架，也不会把库存增减量叠加两次（F8、评审2-UI #1）。
    // 同一页面在成功前沿用同一个号；后端明确拒绝（未写入）时换新号，网络不确定时保留原号以便去重。
    this.saveRequestId = this.saveRequestId || requestId(id ? 'product-edit' : 'product');
    this.setData({ saving: true });
    try {
      await api.call('saveProduct', { product, requestId: this.saveRequestId }, { loading: '保存中' });
      this.clearDirty();
      this.setData({ saved: true, saving: false }); // saved 让按钮保持禁用直到离开
      wx.showToast({ title: id ? '已保存' : '上架成功', icon: 'success' });
      setTimeout(() => this.backToList(), 700);
    } catch (e) {
      if (e && e.code) this.saveRequestId = null; // 业务拒绝：本次没有写入
      this.setData({ saving: false });
    }
  },

  remove() {
    wx.showModal({
      title: '归档这个商品？',
      content: '商品将从售卖列表移除，历史订单和统计保留。暂时不卖也可以关掉「上架」。',
      confirmText: '归档',
      confirmColor: '#c9573d',
      success: async (r) => {
        if (!r.confirm || this.removing) return;
        this.removing = true;
        try {
          await api.call('deleteProduct', { id: this.data.id }, { loading: true });
          // 已归档：清掉“未保存改动”提醒再返回，避免返回时又弹“确定离开”（第三轮 UI P3）
          this.clearDirty();
          wx.showToast({ title: '已归档', icon: 'none' });
          back('/admin/products/products');
        } catch (e) {
        } finally {
          this.removing = false;
        }
      },
    });
  },
});
