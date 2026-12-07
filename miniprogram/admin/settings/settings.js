const api = require('../../utils/api');
const { chooseImages, uploadImages } = require('../../utils/upload');

const MAX_TIERS = 10;
const MAX_HERO_PRODUCTS = 10;
const yuan = (fen) => String((Number(fen) || 0) / 100);
const weekNames = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
const dateOf = (ts) => {
  const d = new Date(ts);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};
const hmOf = (ts) => {
  const d = new Date(ts);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
};
const heroSelection = (ids, products) => {
  const byId = new Map(products.map((p) => [p._id, p]));
  const selectedIds = [...new Set(Array.isArray(ids) ? ids : [])]
    .filter((id) => byId.has(id))
    .slice(0, MAX_HERO_PRODUCTS);
  const selected = new Set(selectedIds);
  return {
    ids: selectedIds,
    products: selectedIds.map((id) => byId.get(id)),
    candidates: products.filter((p) => !selected.has(p._id)),
  };
};

Page({
  labelPrinter() {
    wx.navigateTo({ url: '/admin/label-printer/label-printer' });
  },
  data: {
    s: null,
    isOwner: false,
    products: [],
    heroProducts: [],
    heroCandidates: [],
    heroIndex: 0,
    storyBlocks: [],
    openingDays: [],
    levels: [],
    topups: [],
    pauseDate: '',
    pauseTime: '19:00',
    shippingFee: '',
    freeShippingOver: '',
    reduces: [], // 满减档位：{ over, off }，单位元
    tiers: [], // 配送阶梯：{ maxKm, fee }，单位公里 / 元
    deliveryMaxKm: '',
    deliveryFreeYuan: '',
    imgMap: {},
  },

  async onLoad() {
    try {
      await getApp().ready;
      const s = await api.call('settings', { raw: true }, { loading: true });
      const { products: allProducts } = await api.call('products');
      const products = (allProducts || []).filter((p) => p.onSale && !p.archived && !p.deleted);
      const hero = heroSelection(Array.isArray(s.heroProductIds) ? s.heroProductIds : [s.heroProductId], products);
      const cloudIds = [s.contactQrcode, s.brandStoryImage].filter(
        (u) => typeof u === 'string' && u.startsWith('cloud://'),
      );
      let imgMap = {};
      if (cloudIds.length) {
        try {
          imgMap = await api.call('signUrls', { fileIds: cloudIds }, { silent: true });
        } catch (e) {}
      }
      this.setData({
        s: { ...s, heroProductIds: hero.ids, heroProductId: hero.ids[0] || '' },
        imgMap,
        isOwner: !!getApp().globalData.isOwner,
        products,
        heroProducts: hero.products,
        heroCandidates: hero.candidates,
        heroIndex: 0,
        storyBlocks: s.brandStoryBlocks || [],
        openingDays: weekNames.map((name, day) => ({
          day,
          name,
          slots: ((s.openingHours || []).find((d) => d.day === day) || { slots: [] }).slots,
        })),
        levels: (s.memberLevels || []).map((l) => ({ ...l, thresholdYuan: yuan(l.threshold) })),
        topups: (s.topupTiers || []).map((amount) => ({ yuan: yuan(amount) })),
        pauseDate: s.pauseUntil ? dateOf(s.pauseUntil) : '',
        pauseTime: s.pauseUntil ? hmOf(s.pauseUntil) : '19:00',
        shippingFee: yuan(s.shippingFee),
        freeShippingOver: s.freeShippingOver ? yuan(s.freeShippingOver) : '',
        reduces: (s.fullReduceTiers || []).map((t) => ({ over: yuan(t.over), off: yuan(t.off) })),
        tiers: (s.deliveryTiers || []).map((t) => ({ maxKm: String(t.maxM / 1000), fee: yuan(t.fee) })),
        deliveryMaxKm: String((s.deliveryMaxM || 0) / 1000),
        deliveryFreeYuan: s.deliveryFreeOver ? yuan(s.deliveryFreeOver) : '',
      });
    } catch (e) {}
  },

  onInput(e) {
    this.setData({ ['s.' + e.currentTarget.dataset.k]: e.detail.value });
  },
  onMoney(e) {
    this.setData({ [e.currentTarget.dataset.k]: e.detail.value });
  },
  onSwitch(e) {
    this.setData({ ['s.' + e.currentTarget.dataset.k]: e.detail.value });
  },
  onRestockTime(e) {
    this.setData({ 's.autoRestockTime': e.detail.value });
  },
  clearRestockTime() {
    this.setData({ 's.autoRestockTime': '' });
  },

  // ---------- 满减档位 ----------
  onReduce(e) {
    const { i, k } = e.currentTarget.dataset;
    this.setData({ [`reduces[${i}].${k}`]: e.detail.value });
  },
  addReduce() {
    if (this.data.reduces.length >= MAX_TIERS) return;
    this.setData({ reduces: this.data.reduces.concat({ over: '', off: '' }) });
  },
  delReduce(e) {
    const i = e.currentTarget.dataset.i;
    this.setData({ reduces: this.data.reduces.filter((x, j) => j !== i) });
  },

  // ---------- 配送阶梯 ----------
  onTier(e) {
    const { i, k } = e.currentTarget.dataset;
    this.setData({ [`tiers[${i}].${k}`]: e.detail.value });
  },
  addTier() {
    if (this.data.tiers.length >= MAX_TIERS) return;
    this.setData({ tiers: this.data.tiers.concat({ maxKm: '', fee: '' }) });
  },
  delTier(e) {
    const i = e.currentTarget.dataset.i;
    this.setData({ tiers: this.data.tiers.filter((x, j) => j !== i) });
  },

  // ---------- 企业微信二维码 ----------
  async chooseQr() {
    try {
      const [p] = await chooseImages(1);
      wx.showLoading({ title: '上传中' });
      const [fileID] = await uploadImages([p], 'shop');
      wx.hideLoading();
      let extra = {};
      try {
        extra = await api.call('signUrls', { fileIds: [fileID] }, { silent: true });
      } catch (e) {}
      this.setData({ 's.contactQrcode': fileID, imgMap: { ...this.data.imgMap, ...extra } });
    } catch (e) {
      wx.hideLoading();
    }
  },
  clearQr() {
    this.setData({ 's.contactQrcode': '' });
  },

  chooseLocation() {
    wx.chooseLocation({
      success: (r) =>
        this.setData({
          's.address': r.address + (r.name ? ' ' + r.name : ''),
          's.latitude': r.latitude,
          's.longitude': r.longitude,
        }),
      fail: (e) => {
        const msg = (e && e.errMsg) || '';
        if (/cancel/i.test(msg)) return;
        if (/auth deny|authorize|privacy/i.test(msg)) {
          wx.showModal({
            title: '需要位置权限',
            content: '请在小程序设置中允许使用位置信息，才能标注门店坐标',
            confirmText: '去设置',
            success: (r) => r.confirm && wx.openSetting(),
          });
        } else {
          wx.showToast({ title: '地图选址暂不可用', icon: 'none' });
        }
      },
    });
  },

  updateHeroProducts(ids) {
    const hero = heroSelection(ids, this.data.products);
    this.setData({
      heroProducts: hero.products,
      heroCandidates: hero.candidates,
      heroIndex: 0,
      's.heroProductIds': hero.ids,
      's.heroProductId': hero.ids[0] || '',
    });
  },
  onHeroAdd(e) {
    const index = Number(e.detail.value);
    const product = this.data.heroCandidates[index];
    if (!Number.isInteger(index) || !product || this.data.s.heroProductIds.length >= MAX_HERO_PRODUCTS) return;
    this.updateHeroProducts(this.data.s.heroProductIds.concat(product._id));
  },
  moveHeroProduct(e) {
    const index = Number(e.currentTarget.dataset.i),
      step = Number(e.currentTarget.dataset.step);
    const ids = this.data.s.heroProductIds.slice(),
      target = index + step;
    if (
      !Number.isInteger(index) ||
      (step !== -1 && step !== 1) ||
      index < 0 ||
      index >= ids.length ||
      target < 0 ||
      target >= ids.length
    )
      return;
    [ids[index], ids[target]] = [ids[target], ids[index]];
    this.updateHeroProducts(ids);
  },
  removeHeroProduct(e) {
    const index = Number(e.currentTarget.dataset.i);
    if (!Number.isInteger(index) || index < 0 || index >= this.data.s.heroProductIds.length) return;
    this.updateHeroProducts(this.data.s.heroProductIds.filter((id, i) => i !== index));
  },
  onStoryBlocks(e) {
    this.setData({ storyBlocks: e.detail.value });
  },
  async chooseStoryImage() {
    try {
      const [p] = await chooseImages(1);
      wx.showLoading({ title: '上传中' });
      const [image] = await uploadImages([p], 'shop');
      this.setData({ 's.brandStoryImage': image });
    } catch (e) {
    } finally {
      wx.hideLoading();
    }
  },
  addOpeningSlot(e) {
    const day = Number(e.currentTarget.dataset.day);
    const slots = this.data.openingDays[day].slots;
    if (slots.length >= 4) return;
    this.setData({ [`openingDays[${day}].slots`]: slots.concat({ start: '10:00', end: '19:00' }) });
  },
  removeOpeningSlot(e) {
    const day = Number(e.currentTarget.dataset.day),
      i = Number(e.currentTarget.dataset.i);
    this.setData({ [`openingDays[${day}].slots`]: this.data.openingDays[day].slots.filter((s, j) => j !== i) });
  },
  onOpeningTime(e) {
    const { day, i, k } = e.currentTarget.dataset;
    this.setData({ [`openingDays[${day}].slots[${i}].${k}`]: e.detail.value });
  },
  onPauseDate(e) {
    this.setData({ pauseDate: e.detail.value });
  },
  onPauseTime(e) {
    this.setData({ pauseTime: e.detail.value });
  },
  clearPauseUntil() {
    this.setData({ pauseDate: '' });
  },
  onLevel(e) {
    const { i, k } = e.currentTarget.dataset;
    this.setData({ [`levels[${i}].${k}`]: e.detail.value });
  },
  addLevel() {
    if (this.data.levels.length >= 20) return;
    this.setData({
      levels: this.data.levels.concat({ id: 'level-' + Date.now().toString(36), name: '', thresholdYuan: '' }),
    });
  },
  deleteLevel(e) {
    this.setData({ levels: this.data.levels.filter((l, i) => i !== Number(e.currentTarget.dataset.i)) });
  },
  onTopup(e) {
    this.setData({ [`topups[${e.currentTarget.dataset.i}].yuan`]: e.detail.value });
  },
  addTopup() {
    if (this.data.topups.length >= 20) return;
    this.setData({ topups: this.data.topups.concat({ yuan: '' }) });
  },
  deleteTopup(e) {
    this.setData({ topups: this.data.topups.filter((l, i) => i !== Number(e.currentTarget.dataset.i)) });
  },
  async save() {
    const { s, shippingFee, freeShippingOver, reduces, tiers, deliveryMaxKm, deliveryFreeYuan } = this.data;
    const fen = (v) => Math.round((parseFloat(v) || 0) * 100);
    const hero = heroSelection(s.heroProductIds, this.data.products);
    const settings = {
      ...s,
      brandStoryBlocks: this.data.storyBlocks,
      openingHours: this.data.openingDays.map(({ day, slots }) => ({ day, slots })),
      heroProductIds: hero.ids,
      heroProductId: hero.ids[0] || '',
      pauseUntil: this.data.pauseDate ? new Date(this.data.pauseDate + 'T' + this.data.pauseTime + ':00').getTime() : 0,
      shippingFee: fen(shippingFee),
      freeShippingOver: fen(freeShippingOver),
      fullReduceTiers: reduces
        .map((r) => ({ over: fen(r.over), off: fen(r.off) }))
        .filter((t) => t.over > 0 && t.off > 0),
      deliveryTiers: tiers
        .map((t) => ({ maxM: Math.round((parseFloat(t.maxKm) || 0) * 1000), fee: fen(t.fee) }))
        .filter((t) => t.maxM >= 100),
      deliveryMaxM: Math.round((parseFloat(deliveryMaxKm) || 0) * 1000),
      deliveryFreeOver: fen(deliveryFreeYuan),
    };
    if (this.data.isOwner) {
      settings.memberLevels = this.data.levels.map((l) => ({
        id: l.id,
        name: l.name,
        threshold: fen(l.thresholdYuan),
      }));
      settings.topupTiers = this.data.topups.map((t) => fen(t.yuan));
    } else {
      delete settings.memberLevels;
      delete settings.topupTiers;
      delete settings.rechargeOpen;
    }
    if (settings.temporarilyClosed && settings.pauseUntil && settings.pauseUntil <= Date.now())
      return wx.showToast({ title: '恢复时间需晚于现在', icon: 'none' });
    try {
      const r = await api.call('saveSettings', { settings }, { loading: '保存中' });
      getApp().globalData.settings = r;
      wx.showToast({ title: '已保存', icon: 'success' });
    } catch (e) {}
  },
});
