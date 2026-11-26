// 云函数调用封装：统一错误提示
function call(action, data = {}, opts = {}) {
  if (opts.loading) wx.showLoading({ title: typeof opts.loading === 'string' ? opts.loading : '', mask: true });
  return wx.cloud
    .callFunction({ name: 'api', data: { action, ...data } })
    .then((res) => {
      const r = res.result || {};
      if (!r.ok)
        throw Object.assign(new Error(r.msg || '出错了'), {
          code: r.code || 400,
          errCode: r.errCode || r.bizCode || (typeof r.code === 'string' ? r.code : ''),
          data: r.data,
        });
      return r.data;
    })
    .catch((e) => {
      const msg = e.code ? e.message : '网络不太好，请重试';
      // quietCodes：调用方自己处理的业务错误码（如 QUOTE_CHANGED 弹窗确认），不再弹通用提示
      const quiet = opts.silent || (opts.quietCodes || []).some((c) => isCode(e, c));
      if (!quiet) wx.showToast({ title: msg, icon: 'none', duration: 2500 });
      if (!e.code) console.error(action, e);
      throw Object.assign(e, { shown: !quiet, message: msg });
    })
    .finally(() => {
      if (opts.loading) wx.hideLoading();
    });
}

/** 业务错误码判断：兼容 code 为字符串、单独 errCode 字段或放在 data.code 里 */
function isCode(e, code) {
  return !!e && (e.code === code || e.errCode === code || (e.data && e.data.code === code));
}

module.exports = { call, isCode };
