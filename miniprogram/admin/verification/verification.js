const app = getApp();
const api = require('../../utils/api');
const { decorateOrder, time } = require('../../utils/util');

function decoded(value) {
  let text = String(value || '').trim();
  for (let i = 0; i < 3; i++) {
    try {
      const next = decodeURIComponent(text);
      if (next === text) break;
      text = next;
    } catch (_) {
      break;
    }
  }
  return text;
}
function scanCode(value) {
  const raw = decoded(value);
  const scene = raw.match(/[?&]scene=([^&]+)/);
  const text = scene ? decoded(scene[1]) : raw;
  const match = text.match(/(?:^|[?&])(?:v|code)=([A-Za-z0-9_-]{8,28})(?:$|&)/);
  return match ? match[1] : /^[A-Za-z0-9_-]{8,28}$/.test(text) ? text : '';
}
function dateParts(ts) {
  const d = new Date(ts + 8 * 3600e3).toISOString();
  return { date: d.slice(0, 10), clock: d.slice(11, 16) };
}
function displayOrder(o) {
  return {
    ...decorateOrder(o),
    items: (o.items || [])
      .map((i) => ({ ...i, leftQty: Math.max(0, i.qty - (i.refundedQty || 0)) }))
      .filter((i) => i.leftQty > 0),
  };
}

Page({
  data: {
    code: '',
    preview: null,
    error: '',
    orders: [],
    loading: true,
    busy: false,
    extendOpen: false,
    extendDate: '',
    extendTime: '',
    today: dateParts(Date.now()).date,
  },
  async onLoad(options) {
    await app.ready;
    const code = scanCode(options.code || options.scene || '');
    await this.load();
    if (code) {
      this.setData({ code });
      await this.preview();
    }
    this.loaded = true;
  },
  onShow() {
    if (this.loaded) this.load();
  },
  async load() {
    try {
      const r = await api.call('fulfillmentOrders', {}, { silent: true });
      this.setData({
        orders: (r.orders || [])
          .filter(
            (o) => o.status === 'paid' && !o.verificationAt && ['dinein', 'pickup'].includes(o.fulfillment || o.type),
          )
          .map((o) => ({
            ...displayOrder(o),
            windowText:
              o.pickupStartAt || o.pickupEndAt
                ? `${o.pickupStartAt ? time(o.pickupStartAt) : '现在'} — ${o.pickupExtendedUntil || o.pickupEndAt ? time(o.pickupExtendedUntil || o.pickupEndAt) : '未设截止'}`
                : '',
          })),
        loading: false,
      });
    } catch (e) {
      this.setData({ loading: false, error: e.message });
    }
  },
  inputCode(e) {
    this.setData({ code: e.detail.value, preview: null, error: '', extendOpen: false });
  },
  scan() {
    if (this.data.busy) return;
    wx.scanCode({
      onlyFromCamera: false,
      scanType: ['qrCode', 'barCode'],
      success: async (r) => {
        const code = scanCode(r.path || r.result);
        if (!code) {
          this.setData({ preview: null, error: '这个二维码不是订单核销码' });
          return;
        }
        this.setData({ code, error: '' });
        await this.preview();
      },
      fail: (e) => {
        if (!String(e.errMsg || '').includes('cancel')) this.setData({ error: '扫码失败，请重试或手动输入核销码' });
      },
    });
  },
  async preview() {
    if (this.data.busy) return;
    const code = scanCode(this.data.code);
    if (!code) {
      this.setData({ error: '请输入完整核销码', preview: null });
      return;
    }
    this.setData({ busy: true, error: '', extendOpen: false });
    try {
      const r = await api.call('verificationPreview', { code }, { silent: true });
      const endAt = r.window.endAt || 0;
      this.setData({
        code,
        preview: {
          ...r,
          order: displayOrder(r.order),
          startText: r.window.startAt ? time(r.window.startAt) : '现在',
          endText: endAt ? time(endAt) : '未设截止',
          canExtend:
            !r.order.verificationAt &&
            r.order.status === 'paid' &&
            ['dinein', 'pickup'].includes(r.order.fulfillment || r.order.type) &&
            endAt > 0 &&
            endAt < Date.now(),
          groupDinein: r.order.source === 'group' && r.order.fulfillment === 'dinein',
        },
      });
    } catch (e) {
      this.setData({ preview: null, error: e.message });
    } finally {
      this.setData({ busy: false });
    }
  },
  async chooseOrder(e) {
    if (this.data.busy) return;
    const o = this.data.orders.find((x) => x._id === e.currentTarget.dataset.id);
    if (!o) return;
    let code = o.verificationCode;
    if (!code) {
      try {
        code = (await api.call('verificationQrcode', { id: o._id }, { loading: '读取核销码' })).code;
      } catch (_) {
        return;
      }
    }
    this.setData({ code });
    await this.preview();
  },
  openOrder(e) {
    wx.navigateTo({ url: '/admin/order/order?id=' + e.currentTarget.dataset.id });
  },
  confirm() {
    if (this.data.busy || !this.data.preview?.canVerify) return;
    const { preview } = this.data;
    wx.showModal({
      title: '确认核销',
      content: preview.groupDinein
        ? '确认顾客已到店？核销后这笔堂食团购单会进入制作，出餐时再完成订单。'
        : '请核对商品和剩余数量，并确认已交给顾客。核销后订单将完成。',
      success: async (r) => {
        if (!r.confirm || this.data.busy) return;
        this.setData({ busy: true, error: '' });
        try {
          await api.call('verifyOrder', { code: this.data.code }, { loading: '核销确认' });
          wx.showToast({ title: '核销成功', icon: 'success' });
          this.setData({ preview: null, code: '' });
          await this.load();
        } catch (e) {
          this.setData({ error: e.message, preview: null });
        } finally {
          this.setData({ busy: false });
        }
      },
    });
  },
  openExtend() {
    if (!this.data.preview?.canExtend) return;
    const parts = dateParts(Math.max(Date.now(), this.data.preview.window.endAt || 0) + 3600e3);
    this.setData({ extendOpen: true, extendDate: parts.date, extendTime: parts.clock });
  },
  changeDate(e) {
    this.setData({ extendDate: e.detail.value });
  },
  changeTime(e) {
    this.setData({ extendTime: e.detail.value });
  },
  async extend() {
    if (this.data.busy || !this.data.preview) return;
    const until = Date.parse(`${this.data.extendDate}T${this.data.extendTime}:00+08:00`);
    if (!Number.isFinite(until) || until <= Date.now()) {
      wx.showToast({ title: '请选择晚于现在的时间', icon: 'none' });
      return;
    }
    this.setData({ busy: true });
    try {
      await api.call('extendPickup', { id: this.data.preview.order._id, until }, { loading: '延长领取时间' });
      this.setData({ busy: false });
      await this.preview();
      await this.load();
    } catch (_) {
    } finally {
      this.setData({ busy: false });
    }
  },
});
