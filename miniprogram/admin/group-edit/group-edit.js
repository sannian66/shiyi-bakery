const api = require('../../utils/api');
const { cnDate, cnHM, cnTs, requestId, parseYuan, parseCount, yuanInput, back } = require('../../utils/util');
const { chooseImages, uploadImages, uploadFailed } = require('../../utils/upload');

// 开团、截团、取货、交寄时间一律按北京时间（F14），不随店员手机时区
const ymd = (d) => cnDate(d.getTime());
const hm = (d) => cnHM(d.getTime());
const toTs = (date, t) => cnTs(date, t);
const DAY = 86400e3;

/** O4-P2：改了领取/发货时间时，告诉店员已同步到多少张订单，并提醒另行通知顾客（不会自动发订阅消息） */
function savedText(res) {
  if (!res || !res.timesChanged || !res.timesChanged.length) return '回到列表后可以把团分享到微信群';
  // O5-P2-3：团已保存，但订单时间这次没同步上：后台几分钟内自动补做，再点保存也会补做
  if (res.syncPending)
    return '领取/发货时间已保存，但同步到已下单订单这次没成功，系统会在几分钟内自动补做（再点一次保存也会补做）。小程序不会自动发消息，请在群里或电话通知已下单的顾客。';
  const n = res.syncedOrders || 0;
  return n
    ? `领取/发货时间已改，已同步到 ${n} 张未完成订单，顾客订单页会显示新时间。小程序不会自动发消息，请在群里或电话通知已下单的顾客。`
    : '领取/发货时间已改，目前还没有未完成的订单需要同步。';
}
// 编辑团购未保存离开提醒（评审3-UI P3-23，同商品编辑/店铺设置）：这些操作改了表单就开启提醒，保存成功后关闭
const EDIT_HANDLERS = [
  'onInput',
  'onSwitch',
  'onPick',
  'onBlocks',
  'onFulfillment',
  'onCarrier',
  'confirmPick',
  'onItem',
  'delItem',
  'pickCover',
];
const page = {
  data: {
    id: '',
    g: {
      title: '',
      description: '',
      cover: '',
      shipNote: '',
      freeShipping: false,
      allowedFulfillments: ['dinein', 'pickup', 'courier', 'express'],
      defaultCarrier: '',
    },
    allowed: { dinein: true, pickup: true, courier: true, express: true },
    blocks: [],
    carriers: [],
    pickupDate: '',
    pickupStartTime: '10:00',
    pickupEndTime: '19:00',
    shipDate: '',
    shipTime: '10:00',
    pickCategories: [],
    pickCat: '__all__',
    visibleCandidates: [],
    startDate: '',
    startTime: '',
    endDate: '',
    endTime: '',
    items: [], // 已选：{ productId, skuId, name, skuName, image, originPrice, price(元), stock, sold }
    pickOpen: false,
    candidates: [], // 所有商品规格
    closed: false,
    loaded: false,
    loadError: '',
    missing: false,
  },

  async onLoad(q) {
    this.q = q || {};
    this.setData({ loaded: false, loadError: '', missing: false });
    const now = new Date();
    const end = new Date(cnTs(cnDate(now.getTime() + 3 * DAY), '20:00'));
    const deliveryDay = new Date(end.getTime() + DAY);
    this.setData({
      startDate: ymd(now),
      startTime: hm(now),
      endDate: ymd(end),
      endTime: '20:00',
      pickupDate: ymd(deliveryDay),
      shipDate: ymd(deliveryDay),
    });
    try {
      const { products, categories = [] } = await api.call('products', {}, { loading: true });
      const catMap = new Map(categories.map((c) => [c._id, c.name]));
      try {
        const f = await api.call('fulfillmentOptions', {}, { silent: true });
        this.setData({ carriers: f.carriers || [] });
      } catch (e) {
        console.error('fulfillmentOptions', e);
      }
      const candidates = [];
      products.forEach((p) =>
        p.skus.forEach((s) =>
          candidates.push({
            categoryId: p.categoryId || '',
            categoryName: catMap.get(p.categoryId) || '其他',
            key: p._id + '|' + s.id,
            productId: p._id,
            skuId: s.id,
            name: p.name,
            skuName: s.name,
            image: p.images[0] || '',
            originPrice: s.price,
          }),
        ),
      );
      this.setData({
        candidates,
        pickCategories: [{ _id: '__all__', name: '全部' }].concat(categories).concat([{ _id: '', name: '其他' }]),
      });
      if (q.id) {
        wx.setNavigationBarTitle({ title: '编辑开团' });
        const g = (await api.call('adminGroups', {}, { silent: true })).find((x) => x._id === q.id);
        // 找不到要编辑的团：显示错误态并禁用保存，免得把空表单当原团保存（评审2-UI #16）
        if (!g) {
          this.setData({ loadError: '没有找到这个团，可能已被删除', missing: true });
          return;
        }
        {
          const s = new Date(g.startAt),
            e = new Date(g.endAt);
          this.setData({
            id: g._id,
            g: {
              ...g,
              allowedFulfillments: g.allowedFulfillments || ['express'],
              defaultCarrier: g.defaultCarrier || '',
            },
            closed: g.closed,
            blocks:
              g.descriptionBlocks && g.descriptionBlocks.length
                ? g.descriptionBlocks
                : g.description
                  ? [{ id: 'legacy-intro', type: 'paragraph', text: g.description, bold: false }]
                  : [],
            pickupDate: ymd(new Date(g.pickupStartAt || deliveryDay.getTime())),
            pickupStartTime: g.pickupStartAt ? hm(new Date(g.pickupStartAt)) : '10:00',
            pickupEndTime: g.pickupEndAt ? hm(new Date(g.pickupEndAt)) : '19:00',
            shipDate: ymd(new Date(g.shipAt || deliveryDay.getTime())),
            shipTime: g.shipAt ? hm(new Date(g.shipAt)) : '10:00',
            startDate: ymd(s),
            startTime: hm(s),
            endDate: ymd(e),
            endTime: hm(e),
            items: g.items.map((i) => ({
              ...i,
              key: i.productId + '|' + i.skuId,
              price: yuanInput(i.price),
              stock: i.stock == null ? '' : String(i.stock),
            })),
          });
        }
      }
      this.setData({ loaded: true });
    } catch (e) {
      this.setData({ loadError: q.id ? '团购资料没加载出来，请重试' : '商品列表没加载出来，请重试' });
      return;
    }
    this.syncAllowed();
  },
  reload() {
    this.onLoad(this.q);
  },
  backToList() {
    wx.navigateBack({ fail: () => wx.redirectTo({ url: '/admin/groups/groups' }) });
  },

  onInput(e) {
    this.setData({ ['g.' + e.currentTarget.dataset.k]: e.detail.value });
  },
  onSwitch(e) {
    this.setData({ ['g.' + e.currentTarget.dataset.k]: e.detail.value });
  },
  onPick(e) {
    this.setData({ [e.currentTarget.dataset.k]: e.detail.value });
  },

  async pickCover() {
    try {
      const [p] = await chooseImages(1);
      wx.showLoading({ title: '上传中', mask: true });
      const [id] = await uploadImages([p], 'groups');
      this.setData({ 'g.cover': id });
    } catch (e) {
      wx.hideLoading();
      uploadFailed(e);
    }
    wx.hideLoading();
  },

  openPick() {
    const chosen = new Set(this.data.items.map((i) => i.key));
    this.setData({ pickOpen: true, candidates: this.data.candidates.map((c) => ({ ...c, on: chosen.has(c.key) })) });
    this.filterCandidates();
  },
  closePick() {
    this.setData({ pickOpen: false });
  },
  filterCandidates() {
    this.setData({
      visibleCandidates: this.data.candidates.filter(
        (c) => this.data.pickCat === '__all__' || c.categoryId === this.data.pickCat,
      ),
    });
  },
  pickCategory(e) {
    this.setData({ pickCat: e.currentTarget.dataset.id });
    this.filterCandidates();
  },
  toggleCand(e) {
    const key = e.currentTarget.dataset.key;
    this.setData({ candidates: this.data.candidates.map((c) => (c.key === key ? { ...c, on: !c.on } : c)) });
    this.filterCandidates();
  },
  onBlocks(e) {
    this.setData({ blocks: e.detail.value });
  },
  syncAllowed() {
    const a = this.data.g.allowedFulfillments || ['express'];
    this.setData({
      allowed: {
        dinein: a.includes('dinein'),
        pickup: a.includes('pickup'),
        courier: a.includes('courier'),
        express: a.includes('express'),
      },
    });
  },
  onFulfillment(e) {
    this.setData({ 'g.allowedFulfillments': e.detail.value });
    this.syncAllowed();
  },
  onCarrier(e) {
    const carrier = this.data.carriers[Number(e.detail.value)];
    if (carrier) this.setData({ 'g.defaultCarrier': carrier.code });
  },
  confirmPick() {
    const old = new Map(this.data.items.map((i) => [i.key, i]));
    // O19：团里已被归档的商品不在候选列表里，挑选商品时原样保留（要移除用条目上的删除），不会被悄悄丢掉。
    const known = new Set(this.data.candidates.map((c) => c.key));
    const archived = this.data.items.filter((i) => !known.has(i.key));
    const items = archived.concat(
      this.data.candidates
        .filter((c) => c.on)
        .map((c) => old.get(c.key) || { ...c, price: String(c.originPrice / 100), stock: '', sold: 0 }),
    );
    this.setData({ items, pickOpen: false });
  },
  onItem(e) {
    const { i, k } = e.currentTarget.dataset;
    this.setData({ [`items[${i}].${k}`]: e.detail.value });
  },
  delItem(e) {
    const items = this.data.items.slice();
    const [it] = items.splice(e.currentTarget.dataset.i, 1);
    if (it.sold) return wx.showToast({ title: '已经有人接龙了，不能移除', icon: 'none' });
    this.setData({ items });
  },

  async save() {
    if (this.saving) return; // 防连点
    if (!this.data.loaded || this.data.loadError)
      return wx.showToast({ title: '资料还没加载好，请先重新加载', icon: 'none' });
    const {
      id,
      g,
      items,
      startDate,
      startTime,
      endDate,
      endTime,
      closed,
      blocks,
      pickupDate,
      pickupStartTime,
      pickupEndTime,
      shipDate,
      shipTime,
    } = this.data;
    if (!g.title.trim()) return wx.showToast({ title: '给团起个名字', icon: 'none' });
    if (!g.allowedFulfillments.length) return wx.showToast({ title: '至少开放一种交付方式', icon: 'none' });
    if (!items.length) return wx.showToast({ title: '请选择团购商品', icon: 'none' });
    const startAt = toTs(startDate, startTime),
      endAt = toTs(endDate, endTime);
    if (endAt <= startAt) return wx.showToast({ title: '截团时间要晚于开团时间', icon: 'none' });
    for (const it of items)
      if (!(parseYuan(it.price) > 0))
        return wx.showToast({
          title: String(it.price || '').trim()
            ? `「${it.name}」团购价格式不对，最多两位小数`
            : `「${it.name}」请填团购价`,
          icon: 'none',
        });
    const badStock = items.find((it) => Number.isNaN(parseCount(it.stock)));
    if (badStock) return wx.showToast({ title: `「${badStock.name}」限量请填整数，留空为不限`, icon: 'none' });
    const group = {
      _id: id || undefined,
      title: g.title,
      description: g.description,
      cover: g.cover,
      shipNote: g.shipNote,
      freeShipping: g.freeShipping,
      startAt,
      endAt,
      descriptionBlocks: blocks,
      allowedFulfillments: g.allowedFulfillments,
      defaultCarrier: g.defaultCarrier || '',
      pickupStartAt: toTs(pickupDate, pickupStartTime),
      pickupEndAt: toTs(pickupDate, pickupEndTime),
      shipAt: toTs(shipDate, shipTime),
      items: items.map((it) => ({
        productId: it.productId,
        skuId: it.skuId,
        price: Math.round(parseFloat(it.price) * 100) /* 上面已用 parseYuan 校验过格式 */,
        stock: parseCount(it.stock) /* 上面已校验为整数或留空 */,
      })),
    };
    // 截团/重开只走列表上的开关（closeGroup）；编辑已有团不带 closed，后端沿用当前值，不会把已截团的团重新打开（P3-7）。
    if (!id) group.closed = !!closed;
    // 新开团带 requestId：超时重试不会开出两个团（F8）
    if (!id) this.createRequestId = this.createRequestId || requestId('group');
    this.saving = true;
    this.setData({ saving: true });
    try {
      const res = await api.call('saveGroup', id ? { group } : { group, requestId: this.createRequestId }, {
        loading: '保存中',
      });
      this.clearDirty();
      wx.showModal({
        title: id ? '已保存' : '开团成功',
        showCancel: false,
        content: savedText(res),
        success: () => back('/admin/groups/groups'),
      });
    } catch (e) {
      this.saving = false;
      this.setData({ saving: false });
    }
  },
  markDirty() {
    if (this.dirty) return;
    this.dirty = true;
    if (wx.enableAlertBeforeUnload) wx.enableAlertBeforeUnload({ message: '团购还没保存，确定离开？' });
  },
  clearDirty() {
    this.dirty = false;
    if (wx.disableAlertBeforeUnload) wx.disableAlertBeforeUnload();
  },
};
EDIT_HANDLERS.forEach((name) => {
  const fn = page[name];
  page[name] = function (...args) {
    const r = fn.apply(this, args);
    if (r && typeof r.then === 'function')
      return r.then((v) => {
        this.markDirty();
        return v;
      });
    this.markDirty();
    return r;
  };
});
Page(page);
