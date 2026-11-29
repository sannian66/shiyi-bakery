# 十一的面包 · 微信小程序

品牌点单＋团购：堂食、自取、跑腿、团购邮寄、图文介绍、后台改单退款、核销与发货、会员余额、资金流水和营业分析。

- 功能与范围：[docs/功能规划.md](docs/功能规划.md)
- 公司测试环境、部署交接、验证结果和门店待办见[《公司账号上线计划》](docs/公司账号上线计划.md)。
- 测试和上线：[docs/上线指南.md](docs/上线指南.md)
- 开发说明：[CLAUDE.md](CLAUDE.md)

```sh
npm test   # 或 node --test tools/test/*.test.js
node tools/check-frontend.cjs
node tools/build-assets.mjs --fonts-only
```

公司小程序目前在云环境 `shiyi-backry` 测试，使用模拟支付。已部署 `api`、`payNotify`、`fulfillmentWorker`、`logisticsNotify` 和 `printBridge`。首次店主绑定由门店负责人完成。

字体：龙藏体 Long Cang，SIL Open Font License 1.1（`tools/fonts-src/OFL.txt`）。
