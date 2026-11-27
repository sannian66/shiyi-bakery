# 十一的面包 · 微信小程序

品牌点单＋团购：堂食、自取、跑腿、团购邮寄、图文介绍、后台改单退款、核销与发货、会员余额、资金流水和营业分析。

- 功能与范围：[docs/功能规划.md](docs/功能规划.md)
- 公司账号上线计划（准备资料、剩余工作和验收）：[docs/公司账号上线计划.md](docs/公司账号上线计划.md)
- 测试和上线：[docs/上线指南.md](docs/上线指南.md)
- 开发说明：[CLAUDE.md](CLAUDE.md)
- 部署与验收记录：[docs/部署记录.md](docs/部署记录.md)
- 审计报告与交接：[docs/审计/](docs/审计/交接.md)

## 本地检查

Node 版本：开发和部署需要 Node 18.18+（根 `package.json` 的 `engines`；ESLint 9 的最低要求），建议 Node 22（`.nvmrc`）；`tools/deploy.sh` 在低于 18.18 时直接提示升级。云函数线上运行时仍为 Nodejs16.13，云函数代码不能用 16.13 没有的语法和全局对象；CI 在 Node 16.13 上不装依赖、只跑业务测试和前端检查，验证云函数代码在线上版本可用。代码规范、循环依赖和格式检查需要先在根目录 `npm ci`。

```sh
npm test                 # 业务测试（内存模拟数据库，不产生真实支付或物流费用），等同 node --test tools/test/*.test.js
npm run check:frontend   # 页面交互、路由、事件及 JS/JSON 静态检查（node tools/check-frontend.cjs）
npm ci && npm run lint   # ESLint：error 即失败；warning 按规则不得超过 tools/lint-baseline.json（只许减少）
npm run check:cycles     # 循环依赖（madge）：只允许 tools/check-cycles.cjs 登记的存量循环
npm run test:coverage    # 云函数覆盖率门槛（需 Node 22.8+，CI 执行）
npm run format:check     # Prettier 格式检查（存量代码暂未纳入，见 .prettierignore）
npm run verify           # 依次运行测试、前端检查、lint、循环依赖检查、格式检查和覆盖率门槛（与 CI 一致）
```

- 测试数量以 `npm test` 的输出为准，文档里不写死。
- 测试命令请用 `npm test` 或 `node --test tools/test/*.test.js`；只写目录（不带 `*.test.js`）在 Node 22 上会报 “Cannot find module”。
- 只跑某个文件：`node tools/test/run-tests.cjs fulfillment.test.js`（按完整文件名精确匹配）。
- Node 16.13 没有 `node:test`，`npm test` 会自动改用 `tools/test/run-tests.cjs` 里的兼容层，每个测试文件一个进程，运行同一批测试。
- 推送到 GitHub 后，`.github/workflows/ci.yml` 会在 Node 16.13/18/22 上运行测试与前端检查，核对 Node 16.13 与 22 的用例总数一致，并运行 lint、循环依赖、云函数覆盖率门槛、格式检查和 Windows 标签客户端核心测试；不需要任何密钥。

素材与字体（需要先 `cd tools && npm ci`，依赖 sharp 等包）：

```sh
node tools/build-assets.mjs --fonts-only   # 新增固定文案后刷新手写字体子集
node tools/build-hero-logo.mjs             # 从店主原图 hero.png 派生首页小 logo hero-logo.png（不改原图）
```

## 部署

微信云开发项目，共 5 个云函数：`api`（业务）、`payNotify`（支付回调）、`fulfillmentWorker`（履约续跑）、`logisticsNotify`（物流回调）、`printBridge`（店内商品标签打印）。物流回调和标签打印按首发范围开通相应 HTTPS 入口并实测。

```sh
sh tools/deploy.sh          # 先跑测试、前端检查、lint、循环依赖检查和覆盖率门槛，检查工作区与分支，显示目标环境和收款配置，输入 yes 后部署全部 5 个云函数
sh tools/deploy.sh api      # 只部署指定云函数
```

脚本不上传触发器：首次部署后在开发者工具上传 `api` 与 `fulfillmentWorker` 的触发器。5 个云函数的 `config.json` 都固定 `timeout: 60`；首次新建的云函数控制台可能仍是默认 3 秒，部署后逐个在控制台核对。上线前按[上线指南](docs/上线指南.md)第 8 节建好数据库索引（清单同时在 `tools/indexes.json`）。

上线前需要确认的配置（`cloudfunctions/api/shop.config.js`）：

- `MOCK_ENVS`：允许模拟支付的测试环境 ID 白名单，默认空（空时模拟付款会被拒单）；正式环境不要填。模拟时小程序每页顶部显示“测试模式”横幅。
- `STAFF_REFUND_LIMIT`：店员单笔退款上限（分，默认 20000），超过需店主操作。
- 首位店主：在数据库 `settings/secret` 写一次性 `bootstrapCode` 后在小程序输入成为店主，用后作废；之后店员邀请码由店主在后台设置。

字体：龙藏体 Long Cang，SIL Open Font License 1.1（`tools/fonts-src/OFL.txt`）。
