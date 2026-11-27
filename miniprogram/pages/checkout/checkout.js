const app = getApp();
const api = require('../../utils/api');
const cart = require('../../utils/cart');
const pay = require('../../utils/pay');
const notify = require('../../utils/notify');
const privacy = require('../../utils/privacy');
const { time, parseScene, cnHM, money, navigate } = require('../../utils/util');
const { pickupOptions } = require('../../utils/shop-status');
const LABELS = { dinein: '堂食', pickup: '到店自取', courier: '跑腿配送', express: '快递邮寄' };
const requestId = () => 'order-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 9);
const QUOTE_CHANGED = 'QUOTE_CHANGED';
const REQUEST_CHANGED = 'REQUEST_CHANGED';
const cartSig = (ls) => ls.map((l) => l.productId + '|' + l.skuId + '|' + l.qty).join(',');
/** QUOTE_CHANGED 错误里取新报价：约定 e.data.quote，兼容直接放在 e.data */
const changedQuoteOf = (e) => {
  const d = e && e.data;
  if (!d) return null;
  if (d.quote && typeof d.quote === 'object') return d.quote;
  return d.total != null ? d : null;
};
/**
 * 跑腿地址（RU9）：地图选点存 address/poiName，顾客补的门牌存 room，互不覆盖；
 * 提交时按原接口拼成 detail（地址 + 地点名 + 门牌），不新增后端字段。
 * 旧缓存只有 detail：视为地图地址，门牌为空。
 */
const normalizeShip = (s) => {
  if (!s) return null;
  if (s.address == null && s.room == null && s.detail) return { ...s, address: s.detail, room: '' };
  return s;
};
const shipDetail = (s) =>
  [s.address || '', s.poiName && !(s.address || '').includes(s.poiName) ? s.poiName : '', s.room || '']
    .map((x) => String(x).trim())
    .filter(Boolean)
    .join(' ');
const shipPayload = (s) =>
  s
    ? {
        name: s.name || '',
        phone: s.phone || '',
        lat: s.lat,
        lng: s.lng,
        poiName: s.poiName || '',
        detail: shipDetail(normalizeShip(s)),
      }
    : null;
const postalAddress = (a) =>
  a
    ? {
        name: a.name || a.userName || '',
        phone: a.phone || a.telNumber || '',
        province: a.province || a.provinceName || '',
        city: a.city || a.cityName || '',
        district: a.district || a.countyName || '',
        detail: a.detail || a.detailInfo || '',
        postalCode: a.postalCode || '',
      }
    : null;
Page({
  data: {
    source: 'menu',
    mode: 'dinein',
    fulfillment: 'dinein',
    groupId: '',
    group: null,
    groupError: '',
    canDinein: true,
    canTakeout: true,
    lines: [],
    goods: 0,
    quote: null,
    quoteReady: false,
    quoteError: '',
    quoting: false,
    options: [],
    tableName: '',
    address: null,
    ship: null,
    pickupTime: '',
    pickupLabel: '',
    pickupOptions: [],
    pickupLabels: [],
    pickupIndex: 0,
    pickupPhone: '',
    nowTime: '',
    remark: '',
    settings: {},
    wallet: null,
    walletError: '',
    method: 'wechat',
    submitting: false,
    pickupWindow: '',
    missingHint: '正在核对费用…',
    insufficient: false,
  },
  async onLoad(o) {
    const source = o.source === 'group' || o.type === 'group' ? 'group' : 'menu';
    const mode =
      o.mode === 'takeout' || ['group', 'pickup', 'delivery', 'mail'].includes(o.type) ? 'takeout' : 'dinein';
    const fulfillment = o.fulfillment || (mode === 'dinein' ? 'dinein' : 'pickup');
    this.scope = source === 'group' ? 'group:' + o.groupId : mode;
    this.token = requestId();
    this.setData({
      source,
      mode,
      fulfillment,
      groupId: o.groupId || '',
      address: postalAddress(wx.getStorageSync('last_address')),
      ship: normalizeShip(wx.getStorageSync('last_ship') || null),
      pickupPhone: wx.getStorageSync('pickup_phone') || '',
    });
    const sum = cart.summary(this.scope); // 本地托盘先读，空托盘立即显示空态
    this.cartSig = cartSig(sum.lines); // 记下打开时的托盘（字符串快照，不受托盘对象原地修改影响）
    this.setData({ lines: sum.lines.map((l) => ({ ...l })), goods: sum.total });
    await app.ensureLogin();
    this.setData({ settings: app.globalData.settings || {}, tableName: app.globalData.tableName || '' });
    this.updateClock();
    this.query = { mode, fulfillment, groupId: o.groupId || '' };
    if (!sum.lines.length) return; // 空托盘：只显示空态，不报价（评审2-UI #7）
    if (source === 'group' && !(await this.loadGroup())) return;
    await this.finishLoad();
  },
  async finishLoad() {
    await this.loadWallet();
    this.loaded = true;
    this.updateOptions();
    this.refreshQuote();
  },
  /**
   * 团购结算先拿到团信息再渲染取货方式和付款按钮；失败显示页级错误加重试，
   * 不再静默退回普通点单的“堂食/自取/跑腿”（评审2-UI #6）。返回是否成功。
   */
  async loadGroup() {
    const { mode, fulfillment, groupId } = this.query;
    this.setData({ groupError: '' });
    try {
      const group = await api.call('group', { id: groupId }, { silent: true });
      const allowed = group.allowedFulfillments || ['express'];
      const canDinein = allowed.includes('dinein'),
        canTakeout = allowed.some((f) => f !== 'dinein');
      const groupMode = mode === 'dinein' && canDinein ? 'dinein' : canTakeout ? 'takeout' : 'dinein';
      let f = fulfillment;
      if (!allowed.includes(f) || (groupMode === 'dinein' ? f !== 'dinein' : f === 'dinein'))
        f = groupMode === 'dinein' ? 'dinein' : allowed.find((x) => x !== 'dinein');
      this.setData({
        group,
        mode: groupMode,
        canDinein,
        canTakeout,
        fulfillment: f,
        pickupWindow: group.pickupStartAt ? time(group.pickupStartAt) + ' — ' + time(group.pickupEndAt) : '',
      });
      return true;
    } catch (e) {
      this.setData({ groupError: e.message || '团购信息没拿到' });
      return false;
    }
  },
  async retryGroup() {
    if (!(await this.loadGroup())) return;
    if (!this.loaded) await this.finishLoad();
  },
  /** 托盘为空时回去挑（评审2-UI #7） */
  backToShop() {
    if (this.data.source === 'group' && this.data.groupId)
      return wx.redirectTo({ url: '/pages/group/group?id=' + this.data.groupId });
    wx.switchTab({ url: '/pages/menu/menu' });
  },
  onShow() {
    this.updateClock();
    if (!this.loaded || !this.syncCart()) return;
    this.loadWallet().then(() => this.updateHint());
    this.refreshQuote();
  },
  /**
   * 回到前台时核对本地托盘（评审3-UI P2-2）：另一个结算页已下单清空托盘时转空态、不再报价下单；
   * 托盘数量变了就按最新托盘重新报价。返回托盘是否仍有商品。
   */
  syncCart() {
    const sum = cart.summary(this.scope);
    if (cartSig(sum.lines) === this.cartSig && sum.lines.length === this.data.lines.length) return true;
    this.cartSig = cartSig(sum.lines);
    if (!sum.lines.length) {
      this.loaded = false;
      this.quoteSeq = (this.quoteSeq || 0) + 1;
      clearTimeout(this.quoteTimer);
      this.setData({ lines: [], goods: 0, quote: null, quoteReady: false, quoting: false });
      return false;
    }
    this.setData({ lines: sum.lines.map((l) => ({ ...l })), goods: sum.total });
    return true;
  },
  /** 余额读取失败时显示“没拿到 · 重试”，不显示 ¥0，也不当成余额不足（第三轮 UI P2）；已有余额时刷新失败保留原值 */
  async loadWallet() {
    try {
      this.setData({ wallet: await api.call('wallet', {}, { silent: true }), walletError: '' });
    } catch (e) {
      if (!this.data.wallet) this.setData({ walletError: (e && e.message) || '网络不太好' });
    }
  },
  async retryWallet() {
    this.setData({ walletError: '' });
    await this.loadWallet();
    this.updateHint();
  },
  onUnload() {
    clearTimeout(this.quoteTimer);
    this.quoteSeq = (this.quoteSeq || 0) + 1;
    if (this.shipSaveTimer) {
      clearTimeout(this.shipSaveTimer);
      if (this.data.ship) wx.setStorageSync('last_ship', this.data.ship);
    }
  },
  // 自取时间按北京时间（店铺所在地），不随顾客手机时区
  // 取货时间选项按营业时段生成（含跨午夜时段的次日凌晨），不再用 mode=time 的 start 卡死在“现在之后的今天”（订单分支 O16 反馈）
  updateClock() {
    const options = pickupOptions(this.data.settings);
    const keep = this.data.pickupTime && options.find((o) => o.hm === this.data.pickupTime);
    const patch = { nowTime: cnHM(), pickupOptions: options, pickupLabels: options.map((o) => o.label) };
    if (this.data.pickupTime && !keep) {
      Object.assign(patch, { pickupTime: '', pickupLabel: '' });
      wx.showToast({ title: '之前选的取货时间已过，已改为尽快', icon: 'none' });
    } else if (keep) patch.pickupLabel = keep.label;
    this.setData(patch);
  },
  /** 底栏提示还差什么（U16） */
  updateHint() {
    const d = this.data,
      missing = [],
      anchors = [];
    const need = (label, anchor) => {
      missing.push(label);
      anchors.push(anchor);
    };
    if (d.fulfillment === 'courier') {
      const ship = d.ship || {};
      if (!ship.lat || !ship.lng) need('收货位置', 'location');
      if (!ship.name) need('收件人', 'name');
      if (!ship.phone || String(ship.phone).length !== 11) need('手机号', 'phone');
    } else if (d.fulfillment === 'express' && !d.address) need('收货地址', 'address');
    else if (d.fulfillment === 'dinein' && d.source === 'menu' && !app.globalData.tableId) need('桌码', 'table');
    // 点“确认并付款”时滚到第一个缺项；没有缺项但报价不可用时滚到取货方式
    this.firstMissing = anchors[0] || (d.quoteError ? 'fulfill' : '');
    const total = d.quote ? d.quote.total : d.goods;
    this.setData({
      missingHint: missing.length ? '还差：' + missing.join('、') : d.quoteError || '请完善取货信息',
      insufficient: !!d.wallet && d.wallet.availableBalance < total,
    });
  },
  updateOptions() {
    const allowed =
      this.data.source === 'group' && this.data.group
        ? this.data.group.allowedFulfillments || ['express']
        : ['dinein', 'pickup', 'courier'];
    this.setData({
      options: allowed
        .filter((f) => (this.data.mode === 'dinein' ? f === 'dinein' : f !== 'dinein'))
        .map((fulfillment) => ({ fulfillment, label: LABELS[fulfillment], available: true, reason: '' })),
    });
  },
  payload() {
    const d = this.data;
    return {
      source: d.source,
      mode: d.mode,
      fulfillment: d.fulfillment,
      groupId: d.groupId,
      tableId: app.globalData.tableId || '',
      items: d.lines.map((l) => ({ productId: l.productId, skuId: l.skuId, qty: l.qty })),
      address: d.fulfillment === 'courier' ? shipPayload(d.ship) : d.fulfillment === 'express' ? d.address : null,
      pickupTime: d.pickupTime,
      pickupPhone: d.pickupPhone,
      remark: d.remark,
    };
  },
  async refreshQuote() {
    const seq = (this.quoteSeq = (this.quoteSeq || 0) + 1);
    // 重新报价时保留上一份金额（只置灰并禁止付款），不先清空成商品价再跳回，避免合计闪动（第三轮 UI P2）
    this.setData({ quoting: true, quoteReady: false, quoteError: '' });
    try {
      const quote = await api.call('checkoutQuote', this.payload(), { silent: true });
      if (seq !== this.quoteSeq) return;
      this.applyQuote(quote);
    } catch (e) {
      if (seq === this.quoteSeq) {
        this.setData({ quote: null, quoteError: e.message, quoteReady: false, quoting: false });
        this.updateHint();
      }
    }
  },
  /** 采用一份报价（含 quoteToken）；下单时 QUOTE_CHANGED 返回的新报价也走这里 */
  applyQuote(quote) {
    const options = (quote.options || []).filter((x) =>
      this.data.mode === 'dinein' ? x.fulfillment === 'dinein' : x.fulfillment !== 'dinein',
    );
    const chosen = options.find((x) => x.fulfillment === this.data.fulfillment);
    const fulfillmentOk = !quote.fulfillment || quote.fulfillment === this.data.fulfillment;
    const quoteReady =
      (chosen ? chosen.available !== false : !options.length && quote.available !== false) && fulfillmentOk;
    this.setData({
      quote,
      ...this.linesAtQuote(quote),
      options: options.length ? options : this.data.options,
      quoteReady,
      quoteError:
        chosen && !chosen.available
          ? chosen.reason || '此方式暂不可用'
          : !fulfillmentOk
            ? '请重新选择可用取货方式'
            : '',
      quoting: false,
    });
    this.updateHint();
    return quoteReady;
  },
  /**
   * 评审6-UI P3-1：小票商品行用报价里的当前单价（与“商品/合计”同一份数据），并回写托盘价格；
   * 报价没带明细（旧云端）或明细对不上当前托盘时沿用托盘价。
   */
  linesAtQuote(quote) {
    const items = (quote && quote.items) || [];
    if (!items.length) return {};
    const byKey = {};
    items.forEach((it) => (byKey[it.productId + '|' + it.skuId] = it));
    let changed = false;
    const lines = this.data.lines.map((l) => {
      const it = byKey[l.productId + '|' + l.skuId];
      if (!it || it.qty !== l.qty || it.price == null || it.price === l.price) return l;
      changed = true;
      return { ...l, price: it.price };
    });
    if (!changed) return {};
    cart.reprice(this.scope, items);
    return { lines, goods: lines.reduce((n, l) => n + l.price * l.qty, 0) };
  },
  scheduleQuote() {
    this.setData({ quoteReady: false });
    clearTimeout(this.quoteTimer);
    this.quoteTimer = setTimeout(() => this.refreshQuote(), 400);
  },
  switchMode(e) {
    const mode = e.currentTarget.dataset.mode;
    if (mode === this.data.mode) return;
    if (this.data.source === 'menu') {
      wx.showToast({ title: '请回菜单切换堂食或外卖', icon: 'none' });
      return;
    }
    if (!this.data.group || (mode === 'dinein' ? !this.data.canDinein : !this.data.canTakeout)) return;
    const allowed = this.data.group.allowedFulfillments || ['express'];
    const fulfillment = mode === 'dinein' ? 'dinein' : allowed.find((f) => f !== 'dinein') || 'pickup';
    this.setData({ mode, fulfillment });
    this.updateOptions();
    this.refreshQuote();
  },
  chooseFulfillment(e) {
    const f = e.currentTarget.dataset.f;
    const option = this.data.options.find((x) => x.fulfillment === f);
    // 报价已判定不可用（如超出配送范围）：只提示原因，不切过去（RU8）
    if (option && option.available === false && f !== this.data.fulfillment)
      return wx.showToast({ title: option.reason || '这个方式暂不可用', icon: 'none' });
    this.setData({ fulfillment: f });
    this.refreshQuote();
  },
  chooseAddress() {
    wx.chooseAddress({
      success: (a) => {
        wx.setStorageSync('last_address', a);
        this.setData({ address: postalAddress(a) });
        this.refreshQuote();
      },
      fail: (err) => privacy.explainFail(err, '选择收货地址'),
    });
  },
  chooseShipLocation() {
    wx.chooseLocation({
      success: (r) => {
        const ship = {
          ...(this.data.ship || {}),
          lat: r.latitude,
          lng: r.longitude,
          poiName: r.name || '',
          address: r.address || '',
          room: (this.data.ship && this.data.ship.room) || '',
        };
        ship.detail = shipDetail(ship);
        wx.setStorageSync('last_ship', ship);
        this.setData({ ship });
        this.refreshQuote();
      },
      fail: (err) => privacy.explainFail(err, '在地图上选择位置'),
    });
  },
  // 输入时只更新页面，本地缓存节流 500ms 再写（C29）
  onShipInput(e) {
    const ship = { ...(this.data.ship || {}), [e.currentTarget.dataset.k]: e.detail.value };
    ship.detail = shipDetail(ship);
    this.setData({ ship });
    clearTimeout(this.shipSaveTimer);
    this.shipSaveTimer = setTimeout(() => wx.setStorageSync('last_ship', this.data.ship), 500);
    this.updateHint();
    this.scheduleQuote();
  },
  /** 用微信收货地址填入收件人和手机号（位置仍以地图选点为准） */
  useWechatAddress() {
    wx.chooseAddress({
      success: (a) => {
        const ship = { ...(this.data.ship || {}), name: a.userName || '', phone: a.telNumber || '' };
        wx.setStorageSync('last_ship', ship);
        this.setData({ ship });
        this.updateHint();
        this.scheduleQuote();
      },
      fail: (err) => privacy.explainFail(err, '读取微信收货地址'),
    });
  },
  onPickupTime(e) {
    const o = this.data.pickupOptions[Number(e.detail.value)];
    if (!o) return;
    this.setData({ pickupTime: o.hm, pickupLabel: o.label, pickupIndex: Number(e.detail.value) });
    this.refreshQuote();
  },
  clearPickupTime() {
    this.setData({ pickupTime: '', pickupLabel: '' });
    this.refreshQuote();
  },
  onPickupPhone(e) {
    this.setData({ pickupPhone: e.detail.value });
  },
  onRemark(e) {
    this.setData({ remark: e.detail.value });
  },
  chooseMethod(e) {
    const method = e.currentTarget.dataset.method;
    if (method === 'balance' && !this.data.wallet) {
      wx.showToast({ title: '余额还没拿到，请先点“点这里重试”或改选微信', icon: 'none' });
      return;
    }
    this.setData({ method });
  },
  goRecharge() {
    navigate('/pages/member/member');
  },
  openMap() {
    const s = this.data.settings;
    if (s.latitude && s.longitude)
      wx.openLocation({ latitude: s.latitude, longitude: s.longitude, name: s.shopName, address: s.address });
  },
  scanTable() {
    wx.scanCode({
      success: async (r) => {
        const m = (r.path || r.result || '').match(/scene=([^&]+)/);
        const scene = m ? parseScene(m[1]) : parseScene(r.result);
        if (!scene.t) return wx.showToast({ title: '请扫本店桌码', icon: 'none' });
        try {
          const table = await api.call('table', { id: scene.t });
          app.globalData.tableId = table._id;
          app.globalData.tableName = table.name;
          this.setData({ tableName: table.name });
          this.refreshQuote();
        } catch (e) {
          console.error('table', e);
        }
      },
      fail: (err) => privacy.explainFail(err, '扫码'),
    });
  },
  /** 托盘在别处被改或已下单清空：先同步，不用旧明细下单 */
  staleCart() {
    const left = this.syncCart() && this.data.lines.length > 0;
    if (left && this.loaded) this.refreshQuote();
    wx.showToast({
      title: left ? '托盘有变化，已按最新托盘重新核对费用' : '托盘已经下单或清空，请回去重新挑选',
      icon: 'none',
    });
  },
  async submit() {
    if (this.data.submitting) return;
    if (this.cartSig != null && (cartSig(cart.summary(this.scope).lines) !== this.cartSig || !this.data.lines.length))
      return this.staleCart();
    if (!this.data.quoteReady) return this.explainNotReady();
    const phone = this.data.fulfillment === 'pickup' ? String(this.data.pickupPhone || '') : '';
    if (phone && phone.length !== 11) return wx.showToast({ title: '联系电话需11位，或清空不填', icon: 'none' });
    if (this.data.method === 'balance' && !this.data.wallet)
      return wx.showToast({ title: '余额还没拿到，请先点“点这里重试”或改选微信', icon: 'none' });
    if (this.data.method === 'balance' && this.data.wallet.availableBalance < this.data.quote.total)
      return wx.showToast({ title: '余额不足，请选微信或先充值', icon: 'none' });
    this.setData({ submitting: true });
    try {
      const kind = ['dinein', 'pickup'].includes(this.data.fulfillment) ? 'ready' : 'shipped';
      await notify.ask([kind, 'changePayment']); // 评审4 P2-3：顺带授权改单补款提醒（未配置模板时自动略过）
      const order = await this.placeOrder();
      if (!order) return;
      await this.payAndOpen(order);
    } catch (e) {
    } finally {
      this.setData({ submitting: false });
    }
  },
  /**
   * 订单已建好：无论付款成功、取消、失败还是中途出错，都离开结算页进订单详情（第三轮 UI P2），
   * 未付款的单在详情页倒计时内可“去付款”继续，不会停在结算页让顾客重复下单。
   */
  async payAndOpen(order) {
    const id = order._id || order.id || order.orderNo;
    let paid = false,
      confirming = false;
    try {
      cart.clear(this.scope);
      wx.setStorageSync('pickup_phone', this.data.pickupPhone);
      // 兜底：服务端建单金额与顾客确认的金额不一致时，先确认再付款（余额支付不会再弹微信金额）
      const confirmed = this.data.quote && this.data.quote.total;
      if (
        order.total != null &&
        confirmed != null &&
        order.total !== confirmed &&
        !(await this.confirmAmount(confirmed, order.total, true))
      )
        return;
      const hooks = {
        onConfirming: () => {
          confirming = true;
        },
      };
      paid = await pay.payOrder(id, this.data.method, hooks);
    } catch (e) {
      console.error('payAndOpen', e);
      wx.showToast({ title: '订单已保存，可在订单里继续付款', icon: 'none', duration: 2500 });
    } finally {
      // 微信已付但还没确认到：带 paying=1，详情页显示“支付确认中”并轮询（评审3-UI P2-1）
      wx.redirectTo({ url: '/pages/order/order?id=' + id + (paid ? '&fresh=1' : confirming ? '&paying=1' : '') });
    }
  },
  /**
   * 带 quoteToken 下单。服务端发现报价已变化时返回错误码 QUOTE_CHANGED，并在 data.quote 附上新报价（含新 quoteToken）：
   * 弹窗展示新金额，顾客确认后用新报价重新提交；取消则停留在结算页并显示新报价。最多重报价 2 次。
   */
  async placeOrder(attempt = 0) {
    const quote = this.data.quote || {};
    const body = this.payload();
    this.tokenFor(JSON.stringify(body));
    try {
      const order = await api.call(
        'createOrder',
        { ...body, requestId: this.token, quoteToken: quote.quoteToken || '' },
        { loading: '下单中', quietCodes: [QUOTE_CHANGED, REQUEST_CHANGED] },
      );
      this.unsettled = false;
      return order;
    } catch (e) {
      // 没收到服务端答复（超时/断网）：这次可能已经建单，先留着请求号，下次提交仍用它去问服务端（评审6-UI P2-1）
      if (!e.code) {
        if (!this.unsettled) this.unsettledItems = JSON.stringify(body.items);
        this.unsettled = true;
      } else if (api.isCode(e, REQUEST_CHANGED)) return this.requestChanged(e, body);
      else this.unsettled = false;
      if (!api.isCode(e, QUOTE_CHANGED)) throw e;
      const prev = quote.total;
      const next = changedQuoteOf(e);
      this.token = requestId(); // 新报价是新的请求内容，换新的防重号
      if (!next || attempt >= 2) {
        await this.refreshQuote();
        wx.showToast({ title: '费用有更新，请核对后再付款', icon: 'none' });
        return null;
      }
      this.quoteSeq = (this.quoteSeq || 0) + 1; // 作废进行中的旧报价请求
      const ready = this.applyQuote(next);
      if (!ready) {
        wx.showToast({ title: this.data.quoteError || '费用有更新，请重新确认', icon: 'none' });
        return null;
      }
      if (this.data.method === 'balance' && (!this.data.wallet || this.data.wallet.availableBalance < next.total)) {
        wx.showToast({ title: '费用有更新，余额不足，请选微信或先充值', icon: 'none' });
        return null;
      }
      // 评审4 P3-5：只是报价过期（页面停留超过 10 分钟）且金额没变，直接用新凭证重提，不再弹“费用有更新”
      const silent = e.data && e.data.reason === 'expired' && prev != null && next.total === prev;
      if (!silent && !(await this.confirmAmount(prev, next.total))) return null;
      return this.placeOrder(attempt + 1);
    }
  },
  /**
   * 评审6-UI P2-1：请求号跟着提交内容走。payload 里任何字段（托盘、取货方式、地址/门牌/定位、自取时间/电话、桌码、备注）
   * 与上次提交不同就换新号；但上一次提交没收到答复（可能已建单）时保留原号，让服务端认出那张单并返回 REQUEST_CHANGED，
   * 不在顾客不知情时再建一张占库存的未付款单。
   */
  tokenFor(sig) {
    if (this.tokenSig != null && this.tokenSig !== sig && !this.unsettled) this.token = requestId();
    this.tokenSig = sig;
  },
  /**
   * 同一请求号已经建过单、但这次内容不同（上次回包丢失后改了备注/地址/方式）：说明刚才其实下单成功了，
   * 让顾客选“查看原单”（去订单页付款）或“按当前内容重新下单”（换新号重提，原单未付款会自动取消）。
   */
  async requestChanged(e, body) {
    const d = (e && e.data) || {};
    const orderId = d.orderId || '';
    const choice = await new Promise((resolve) =>
      wx.showModal({
        title: '刚才那次已经下单',
        content:
          '网络刚才没回话，其实那次已经下单成功，但它不含你刚改的内容。可以先看原单；或按现在的内容重新下单，原单不付款会自动取消。',
        confirmText: '查看原单',
        cancelText: '重新下单',
        success: (r) => resolve(r.confirm ? 'view' : r.cancel ? 'again' : ''),
        fail: () => resolve(''),
      }),
    );
    if (choice === 'view') {
      // 原单就是按这份托盘建的：清掉托盘，免得回来又下一张一样的
      if (this.unsettledItems === JSON.stringify(body.items)) cart.clear(this.scope);
      if (orderId) wx.redirectTo({ url: '/pages/order/order?id=' + orderId });
      else wx.switchTab({ url: '/pages/orders/orders' });
      return null;
    }
    if (choice !== 'again') return null;
    this.unsettled = false;
    this.token = requestId();
    this.tokenSig = JSON.stringify(this.payload());
    return this.placeOrder();
  },
  /** 报价未就绪时点付款：说清缺什么，并滚到第一个缺项（RU7） */
  explainNotReady() {
    if (this.data.quoting) return wx.showToast({ title: '正在核对费用，稍等一下', icon: 'none' });
    this.updateHint();
    wx.showToast({ title: this.data.missingHint || '请完善取货信息', icon: 'none' });
    if (this.firstMissing && wx.pageScrollTo)
      wx.pageScrollTo({ selector: '#need-' + this.firstMissing, offsetTop: -80, duration: 250 });
  },
  /** created=true：订单已经建好，只是金额与报价不同（评审3-UI P3-13），文案改为“继续付款 / 稍后再付” */
  confirmAmount(prev, next, created) {
    const was = prev != null ? '原应付 ¥' + money(prev) + '，' : '';
    return new Promise((resolve) =>
      wx.showModal({
        title: created ? '订单金额已更新' : '费用有更新',
        content: created
          ? `订单已保存，金额已更新为 ¥${money(next)}（${was}运费、优惠或价格刚有调整）。继续付款吗？不付款可稍后在订单里付。`
          : was + '现应付 ¥' + money(next) + '（运费、优惠或价格刚有调整）。按新金额继续下单吗？',
        confirmText: created ? '继续付款' : '继续下单',
        cancelText: created ? '稍后再付' : '再看看',
        success: (r) => resolve(!!r.confirm),
        fail: () => resolve(false),
      }),
    );
  },
});
