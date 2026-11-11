// 云函数调用封装：统一错误提示
function call(action, data = {}, opts = {}) {
  if (opts.loading) wx.showLoading({ title: typeof opts.loading === 'string' ? opts.loading : '', mask: true });
  return wx.cloud
    .callFunction({ name: 'api', data: { action, ...data } })
    .then((res) => {
      const r = res.result || {};
      if (!r.ok) throw Object.assign(new Error(r.msg || '出错了'), { code: r.code });
      return r.data;
    })
    .catch((e) => {
      const msg = e.code ? e.message : '网络不太好，请重试';
      if (!opts.silent) wx.showToast({ title: msg, icon: 'none', duration: 2500 });
      if (!e.code) console.error(action, e);
      throw Object.assign(e, { shown: !opts.silent, message: msg });
    })
    .finally(() => {
      if (opts.loading) wx.hideLoading();
    });
}

module.exports = { call };
