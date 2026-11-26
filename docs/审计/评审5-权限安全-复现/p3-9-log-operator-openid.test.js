// 评审5-权限安全 P3-9：logError 的脱敏只按键名 openid/secret/token/sign/key 过滤；media 以 operator 记录店员 openid，原样写进 errors.extra。
const test = require('node:test');
const assert = require('node:assert/strict');
const { mock, req } = require('./_env');
const common = req('cloudfunctions/api/lib/common');
test.beforeEach(() => mock.__reset());
test('errors.extra 含 operator 的 openid 原文', async () => {
  const row = await common.logError('upload', 'x', new Error('e'), {
    action: 'uploadImage',
    operator: 'oAbCdStaffOpenid',
  });
  assert.match(row.extra, /oAbCdStaffOpenid/, '问题仍在：operator 未脱敏');
});
