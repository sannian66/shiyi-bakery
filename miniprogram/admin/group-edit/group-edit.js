const api = require('../../utils/api');
const { pad } = require('../../utils/util');
const { chooseImages, uploadImages } = require('../../utils/upload');

const ymd = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const hm = (d) => `${pad(d.getHours())}:${pad(d.getMinutes())}`;
const toTs = (date, t) => new Date(`${date.replace(/-/g, '/')} ${t}:00`).getTime();

Page({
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
    imgMap: {},
  },

  async onLoad(q) {
    const now = new Date();
    const end = new Date(now.getTime() + 3 * 86400e3);
    end.setHours(20, 0, 0, 0);
    const deliveryDay = new Date(end.getTime() + 86400e3);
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
      } catch (e) {}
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
      const cloudIds = [...candidates.map((c) => c.image)].filter(
        (u) => typeof u === 'string' && u.startsWith('cloud://'),
      );
      let imgMap = {};
      if (cloudIds.length) {
        try {
          imgMap = await api.call('signUrls', { fileIds: [...new Set(cloudIds)] }, { silent: true });
        } catch (e) {}
      }
      this.setData({
        candidates,
        imgMap,
        pickCategories: [{ _id: '__all__', name: '全部' }].concat(categories).concat([{ _id: '', name: '其他' }]),
      });
      if (q.id) {
        wx.setNavigationBarTitle({ title: '编辑开团' });
        const g = (await api.call('adminGroups')).find((x) => x._id === q.id);
        if (g) {
          const s = new Date(g.startAt),
            e = new Date(g.endAt);
          if (g.cover && g.cover.startsWith('cloud://') && !imgMap[g.cover]) {
            try {
              const extra = await api.call('signUrls', { fileIds: [g.cover] }, { silent: true });
              Object.assign(imgMap, extra);
            } catch (e) {}
          }
          this.setData({
            id: g._id,
            imgMap,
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
              price: String(i.price / 100),
              stock: i.stock == null ? '' : String(i.stock),
            })),
          });
        }
      }
    } catch (e) {}
    this.syncAllowed();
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
      let extra = {};
      try {
        extra = await api.call('signUrls', { fileIds: [id] }, { silent: true });
      } catch (e) {}
      this.setData({ 'g.cover': id, imgMap: { ...this.data.imgMap, ...extra } });
    } catch (e) {}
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
    const items = this.data.candidates
      .filter((c) => c.on)
      .map((c) => old.get(c.key) || { ...c, price: String(c.originPrice / 100), stock: '', sold: 0 });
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
      if (!(parseFloat(it.price) > 0)) return wx.showToast({ title: `「${it.name}」请填团购价`, icon: 'none' });
    const group = {
      _id: id || undefined,
      title: g.title,
      description: g.description,
      cover: g.cover,
      shipNote: g.shipNote,
      freeShipping: g.freeShipping,
      startAt,
      endAt,
      closed,
      descriptionBlocks: blocks,
      allowedFulfillments: g.allowedFulfillments,
      defaultCarrier: g.defaultCarrier || '',
      pickupStartAt: toTs(pickupDate, pickupStartTime),
      pickupEndAt: toTs(pickupDate, pickupEndTime),
      shipAt: toTs(shipDate, shipTime),
      items: items.map((it) => ({
        productId: it.productId,
        skuId: it.skuId,
        price: Math.round(parseFloat(it.price) * 100),
        stock: it.stock === '' ? null : parseInt(it.stock, 10) || 0,
      })),
    };
    try {
      const r = await api.call('saveGroup', { group }, { loading: '保存中' });
      wx.showModal({
        title: id ? '已保存' : '开团成功',
        content: '回到列表后可以把团分享到微信群',
        showCancel: false,
        success: () => wx.navigateBack(),
      });
    } catch (e) {}
  },
});
