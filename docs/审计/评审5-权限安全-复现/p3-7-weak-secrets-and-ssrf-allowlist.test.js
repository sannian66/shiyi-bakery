// 评审5-权限安全 P3-7：QUOTE_SECRET 环境变量不做强度校验（INTERNAL_KEY/开店码都有）；
// P3-8：图片下载白名单含任何人可开的对象存储域名（*.myqcloud.com / *.tencentcos.cn），内网判定不含腾讯云内部常用段。
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { req } = require('./_env');
const common = req('cloudfunctions/api/lib/common');
const media = req('cloudfunctions/api/lib/media');

test('QUOTE_SECRET=1 被直接用作报价 HMAC 密钥', async () => {
  const saved = process.env.QUOTE_SECRET;
  process.env.QUOTE_SECRET = '1';
  try {
    const sig = await common.quoteSign('x');
    assert.equal(sig, crypto.createHmac('sha256', '1').update('x').digest('hex'), '问题仍在：弱密钥照用');
  } finally {
    if (saved === undefined) delete process.env.QUOTE_SECRET;
    else process.env.QUOTE_SECRET = saved;
  }
});

test('第三方可控的 COS 桶域名通过白名单；9/11/30 段不算内网', () => {
  assert.ok(media.allowedRemote('https://anyone-1250000000.cos.ap-guangzhou.myqcloud.com/a.png'));
  assert.ok(media.allowedRemote('https://anyone-1250000000.cos.ap-guangzhou.tencentcos.cn/a.png'));
  for (const ip of ['9.134.10.1', '11.1.2.3', '30.40.50.60'])
    assert.equal(media.privateAddress(ip), false, ip + '：问题仍在（腾讯内网常用段未拦）');
});
