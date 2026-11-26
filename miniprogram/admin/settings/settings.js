const api = require('../../utils/api');
// 满减与运费规则直接决定顾客实付，只有店主能改（后端 saveSettings 同样校验）
const OWNER_PRICING_KEYS = ['shippingFee', 'freeShippingOver', 'fullReduceTiers', 'deliveryTiers', 'deliveryFreeOver'];
const { chooseImages, uploadImages, uploadFailed } = require('../../utils/upload');
const { cnDate, cnHM, cnTs, navigate } = require('../../utils/util');
const dbCheck = require('../../utils/db-check');
const privacy = require('../../utils/privacy');

const MAX_TIERS = 10;
const MAX_HERO_PRODUCTS = 10;
const { money, parseYuan } = require('../../utils/util'); // 金额格式统一
const yuan = (fen) => money(Number(fen) || 0); // 金额格式统一：与 util.money 同一写法
const weekNames = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
// 临时暂停截止时间按北京时间显示与保存（F14）
const dateOf = cnDate;
const hmOf = cnHM;
// 会改动设置内容的事件：改动后标记未保存，离开前提醒（U22）
const EDIT_HANDLERS = [
  'onInput',
  'onMoney',
  'onSwitch',
  'moveHeroProduct',
  'onTier',
  'onReduce',
  'onLevel',
  'onOpeningTime',
  'removeOpeningSlot',
  'removeHeroProduct',
  'deleteTopup',
  'deleteLevel',
  'delTier',
  'delReduce',
  'clearRestockTime',
  'clearPauseUntil',
  'chooseStoryImage',
  'chooseQr',
  'clearQr',
  'chooseLocation',
  'addTopup',
  'addTier',
  'addReduce',
  'addOpeningSlot',
  'addLevel',
  'onTopup',
  'onRestockTime',
  'onPauseTime',
  'onPauseDate',
  'onHeroAdd',
  'onStoryBlocks',
];
const filled = (v) => String(v == null ? '' : v).trim() !== '';
/** 满减“减 ≥ 满”、跑腿档不足 100 米等无效档：返回提示文字；整行空白的新档照常忽略 */
function invalidTier(reduces, tiers, fen) {
  const r = reduces.findIndex(
    (x) => (filled(x.over) || filled(x.off)) && !(fen(x.over) > 0 && fen(x.off) > 0 && fen(x.off) < fen(x.over)),
  );
  if (r >= 0) return `满减第 ${r + 1} 档无效：门槛和减免都要大于 0，且减免小于门槛`;
  const t = tiers.findIndex(
    (x) => (filled(x.maxKm) || filled(x.fee)) && !(Math.round((parseFloat(x.maxKm) || 0) * 1000) >= 100),
  );
  if (t >= 0) return `跑腿第 ${t + 1} 档无效：距离至少 0.1 公里`;
  return '';
}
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
    navigate('/admin/label-printer/label-printer');
  },
  // 店主自检：数据库安全规则是否已关掉小程序端直接读写（上线指南“数据库与云存储权限”）
  async checkDbRules() {
    if (this.checkingDb) return;
    this.checkingDb = true;
    this.setData({ dbCheck: '检查中…', dbCheckWarn: false });
    try {
      const r = await dbCheck.checkDirectAccess();
      this.setData({
        dbCheck: dbCheck.summary(r),
        dbCheckWarn: r.open.length > 0 || r.writable.length > 0 || r.unknown.length > 0,
      });
    } catch (e) {
      this.setData({ dbCheck: '检查没能完成，请稍后再试', dbCheckWarn: true });
    } finally {
      this.checkingDb = false;
    }
  },
  data: {
    loadError: '',
    saving: false,
    dirty: false,
    dbCheck: '',
    dbCheckWarn: false,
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
  },

  reload() {
    this.onLoad();
  },
  async onLoad() {
    this.setData({ loadError: '' });
    try {
      await getApp().ensureLogin();
      const s = await api.call('settings', {}, { silent: true });
      const { products: allProducts } = await api.call('products');
      const products = (allProducts || []).filter((p) => p.onSale && !p.archived && !p.deleted);
      const hero = heroSelection(Array.isArray(s.heroProductIds) ? s.heroProductIds : [s.heroProductId], products);
      this.setData({
        s: { ...s, heroProductIds: hero.ids, heroProductId: hero.ids[0] || '' },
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
      this.trackEdits();
    } catch (e) {
      if (!this.data.s) this.setData({ loadError: e.message || '网络不太好' });
    }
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
      this.setData({ 's.contactQrcode': fileID });
    } catch (e) {
      wx.hideLoading();
      uploadFailed(e);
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
      fail: (err) => privacy.explainFail(err, '在地图上选择位置'),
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
      wx.hideLoading();
      uploadFailed(e);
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
  trackEdits() {
    if (this.editsTracked) return;
    this.editsTracked = true;
    EDIT_HANDLERS.forEach((name) => {
      const fn = this[name];
      if (typeof fn !== 'function') return;
      this[name] = function (...args) {
        const r = fn.apply(this, args);
        this.markDirty();
        return r;
      };
    });
  },
  markDirty() {
    if (this.dirty) return;
    this.dirty = true;
    if (wx.enableAlertBeforeUnload) wx.enableAlertBeforeUnload({ message: '设置还没保存，确定离开？' });
    this.setData({ dirty: true });
  },
  clearDirty() {
    this.dirty = false;
    if (wx.disableAlertBeforeUnload) wx.disableAlertBeforeUnload();
    this.setData({ dirty: false });
  },
  async save() {
    if (this.saving) return;
    const { s, shippingFee, freeShippingOver, reduces, tiers, deliveryMaxKm, deliveryFreeYuan } = this.data;
    // 金额格式统一：留空 = 0；填了但不是“最多两位小数的数字”就提示，不再被 parseFloat 悄悄截成别的数
    const moneyFields = [
      ['邮费', shippingFee],
      ['满额包邮', freeShippingOver],
      ['满额免配送', deliveryFreeYuan],
    ]
      .concat(
        reduces.flatMap((r, i) => [
          [`满减第 ${i + 1} 档门槛`, r.over],
          [`满减第 ${i + 1} 档减免`, r.off],
        ]),
      )
      .concat(tiers.map((t, i) => [`跑腿第 ${i + 1} 档费用`, t.fee]))
      .concat(
        this.data.isOwner
          ? this.data.levels
              .map((l) => [`会员「${l.name}」门槛`, l.thresholdYuan])
              .concat(this.data.topups.map((t, i) => [`第 ${i + 1} 档充值`, t.yuan]))
          : [],
      );
    const bad = moneyFields.find(([, v]) => String(v == null ? '' : v).trim() && !Number.isFinite(parseYuan(v)));
    if (bad) return wx.showToast({ title: `${bad[0]}格式不对，最多两位小数`, icon: 'none' });
    const fen = (v) => (String(v == null ? '' : v).trim() ? parseYuan(v) : 0);
    const invalid = this.data.isOwner && invalidTier(reduces, tiers, fen); // 无效档不再静默丢掉（评审3-UI P3-22）
    if (invalid) return wx.showToast({ title: invalid, icon: 'none', duration: 2500 });
    const hero = heroSelection(s.heroProductIds, this.data.products);
    const settings = {
      ...s,
      brandStoryBlocks: this.data.storyBlocks,
      openingHours: this.data.openingDays.map(({ day, slots }) => ({ day, slots })),
      heroProductIds: hero.ids,
      heroProductId: hero.ids[0] || '',
      pauseUntil: this.data.pauseDate ? cnTs(this.data.pauseDate, this.data.pauseTime) : 0,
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
      // 会员充值与满减/运费规则只有店主能改（R2 P3-10）：店员保存时不提交这些字段，后端保留原值
      ['memberLevels', 'topupTiers', 'rechargeOpen', ...OWNER_PRICING_KEYS].forEach((k) => delete settings[k]);
    }
    if (settings.temporarilyClosed && settings.pauseUntil && settings.pauseUntil <= Date.now())
      return wx.showToast({ title: '恢复时间需晚于现在', icon: 'none' });
    this.saving = true;
    this.setData({ saving: true }); // 按钮显示保存中（第三轮 UI P3）
    try {
      const r = await api.call('saveSettings', { settings }, { loading: '保存中' });
      getApp().globalData.settings = r;
      this.clearDirty();
      wx.showToast({ title: '已保存', icon: 'success' });
    } catch (e) {
    } finally {
      this.saving = false;
      this.setData({ saving: false });
    }
  },
});
