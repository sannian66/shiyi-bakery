# 十一的面包 · 微信小程序

品牌点单＋团购：堂食、自取、跑腿、团购邮寄、图文介绍、后台改单退款、核销与发货、会员余额、资金流水和营业分析。

- 功能与范围：[docs/功能规划.md](docs/功能规划.md)
- 公司账号上线计划（准备资料、剩余工作和验收）：[docs/公司账号上线计划.md](docs/公司账号上线计划.md)
- 测试和上线：[docs/上线指南.md](docs/上线指南.md)
- 开发说明：[CLAUDE.md](CLAUDE.md)

```sh
npm test   # 或 node --test tools/test/*.test.js
node tools/check-frontend.cjs
node tools/build-assets.mjs --fonts-only
```

微信云开发项目。公司环境使用 `api`、`payNotify` 和 `fulfillmentWorker`。物流回调使用 `logisticsNotify`，店内商品标签使用 `printBridge`，按首发范围开通相应 HTTPS 入口并实测。

字体：龙藏体 Long Cang，SIL Open Font License 1.1（`tools/fonts-src/OFL.txt`）。
