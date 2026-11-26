#!/bin/sh
# 评审4-code 复现：把 mock-sdk 默认事务模式改成“乐观 + 交错让出 + 冲突重跑 2 次”（接近真实云数据库），
# 在临时副本里跑全量测试。不改仓库文件。ddc826a 上结果：489 例 487 过、2 败：
#   orders4.test.js:267（用 getHook 直接改 store、依赖“第 2 次读”的 mock 内部细节）与 tx-concurrency.test.js:51（mock 自检，预期无重跑）。
set -e
ROOT=$(cd "$(dirname "$0")/../../.." && pwd)
TMP=$(mktemp -d)
cp -r "$ROOT/cloudfunctions" "$ROOT/security-rules" "$ROOT/tools" "$ROOT/docs" "$ROOT/miniprogram" "$ROOT/CLAUDE.md" "$ROOT/README.md" "$ROOT/package.json" "$ROOT/.github" "$TMP/"
sed -i "s/txMode: 'serial', txConflicts: 0, txYield: false, txRetries: 0/txMode: 'optimistic', txConflicts: 0, txYield: true, txRetries: 2/; s/state.txMode = 'serial'; state.txConflicts = 0; state.txYield = false; state.txRetries = 0;/state.txMode = 'optimistic'; state.txConflicts = 0; state.txYield = true; state.txRetries = 2;/" "$TMP/tools/test/mock-sdk.js"
cd "$TMP" && node --test tools/test/*.test.js 2>&1 | grep -E '^not ok|^# (tests|pass|fail)'
