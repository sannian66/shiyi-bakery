// 评审6-代码质量 复现公用：接内存 SDK（tools/test/helpers.js），给出常用小工具。
'use strict';
const path = require('path');
const ROOT = path.resolve(__dirname, '../../..');
const helpers = require(path.join(ROOT, 'tools/test/helpers.js'));
const { mock } = helpers;
const db = () => mock.database();
const put = (c, id, data) => db().collection(c).doc(id).set({ data });
const as = (openid) => {
  mock.__state.openid = openid;
};
const errorsOf = (scope) => Object.values(mock.__store().errors || {}).filter((e) => !scope || e.scope === scope);
module.exports = { ROOT, ...helpers, db, put, as, errorsOf };
