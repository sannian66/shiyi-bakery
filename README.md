# 十一的面包 · 微信小程序

品牌点单＋团购：堂食、自取、跑腿、团购邮寄、图文介绍、后台改单退款、核销与发货、会员余额、资金流水和营业分析。

- 功能与范围：[docs/功能规划.md](docs/功能规划.md)
- 公司账号上线计划（准备资料、剩余工作和验收）：[docs/公司账号上线计划.md](docs/公司账号上线计划.md)
- 测试和上线：[docs/上线指南.md](docs/上线指南.md)
- 开发说明：[CLAUDE.md](CLAUDE.md)

## 本地检查

需要 Node.js 18 或更高版本（`.nvmrc` 为 22）。业务测试和前端检查不依赖任何 npm 包；代码规范检查需要先在根目录 `npm ci`（需 Node 18.18+）。

```sh
npm test                 # 业务测试（内存模拟数据库，不产生真实支付或物流费用），等同 node --test tools/test/*.test.js
npm run check:frontend   # 页面交互、路由、事件及 JS/JSON 静态检查
npm ci && npm run lint   # ESLint（未定义变量等为错误，存量风格问题为警告）
npm run format:check     # Prettier 格式检查（存量代码暂未纳入，见 .prettierignore）
npm run verify           # 依次运行以上测试、前端检查和 lint
```

- Node 16.13（云函数线上运行时）没有 `node:test`，`npm test` 会自动改用 `tools/test/run-tests.cjs` 里的兼容层运行同一批测试。
- 注意：`node --test tools/test/` 这种只写目录的写法在 Node 22 上会报 “Cannot find module”，请用 `npm test` 或 `node --test tools/test/*.test.js`。
- 推送到 GitHub 后，`.github/workflows/ci.yml` 会在 Node 16.13/18/22 上自动运行测试与前端检查，并运行 lint 和 Windows 标签客户端核心测试；不需要任何密钥。

素材与字体（需要先 `cd tools && npm ci`，依赖 sharp 等包）：

```sh
node tools/build-assets.mjs --fonts-only   # 新增固定文案后刷新手写字体子集
node tools/build-hero-logo.mjs             # 从店主原图 hero.png 派生首页小 logo hero-logo.png（不改原图）
```

## 部署

微信云开发项目，共 5 个云函数：`api`（业务）、`payNotify`（支付回调）、`fulfillmentWorker`（履约续跑）、`logisticsNotify`（物流回调）、`printBridge`（店内商品标签打印）。物流回调和标签打印按首发范围开通相应 HTTPS 入口并实测。

```sh
sh tools/deploy.sh          # 先跑测试与前端检查，显示目标环境和收款配置，输入 yes 后部署全部 5 个云函数
sh tools/deploy.sh api      # 只部署指定云函数
```

脚本不上传触发器、不修改超时时间：首次部署后在开发者工具上传 `api` 与 `fulfillmentWorker` 的触发器，并在控制台把每个云函数的超时设为 60 秒（`printBridge` 默认只有 3 秒）。详见[上线指南](docs/上线指南.md)。

字体：龙藏体 Long Cang，SIL Open Font License 1.1（`tools/fonts-src/OFL.txt`）。
