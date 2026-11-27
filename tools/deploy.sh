#!/bin/sh
# 一键部署云函数到微信云开发。
#
# 前提：微信开发者工具已安装并登录，且「设置 → 安全设置 → 服务端口」已打开。
#
# 用法（在仓库根目录或任意目录运行均可）：
#   sh tools/deploy.sh                      部署全部 5 个云函数
#   sh tools/deploy.sh api                  只部署 api
#   sh tools/deploy.sh api fulfillmentWorker   部署多个
#   ENV_ID=shiyi-xxxx sh tools/deploy.sh    指定云开发环境（默认读 miniprogram/config.js 的 CLOUD_ENV）
#   WX_CLI=/path/to/cli sh tools/deploy.sh  指定开发者工具命令行路径（自动检测失败时用）
#   sh tools/deploy.sh --list               只列出可部署的云函数
#   sh tools/deploy.sh --force api          紧急情况：允许非 main 分支 / 有未提交改动 / 缺少检查工具时继续（仍需输入 yes）
#
# 部署前会（评审2 P3-13）：先确认当前在 main 分支且整个仓库没有未提交改动（否则默认拒绝，需显式 --force）；
# 再运行全部业务测试、前端检查、lint、循环依赖检查，Node 22.8+ 上另跑云函数覆盖率门槛（任何一项失败就停止；
# Node 低于 18.18 或没有 npm ci 装好检查工具时默认拒绝，需 --force）；显示目标环境和收款配置，要求输入 yes 确认。
# --force 与 --yes 不能同时使用（除非 SHIYI_DEPLOY_ALLOW_DIRTY=1）。
# 脚本只上传代码，不上传触发器，也不会修改云函数超时时间。
set -eu

ALL_FUNCTIONS="api payNotify fulfillmentWorker logisticsNotify printBridge"

cd "$(dirname "$0")/.."
ROOT="$(pwd)"

say() { printf '%s\n' "$*"; }
die() { printf '✗ %s\n' "$*" >&2; exit 1; }

ASSUME_YES=0
FORCE=0
NAMES=""
for arg in "$@"; do
  case "$arg" in
    -h|--help) sed -n '2,20p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    --list) for n in $ALL_FUNCTIONS; do say "$n"; done; exit 0 ;;
    -y|--yes) ASSUME_YES=1 ;;
    -f|--force) FORCE=1 ;;
    -*) die "不认识的选项：$arg（可用 --list、--yes、--force、--help）" ;;
    *)
      case " $ALL_FUNCTIONS " in
        *" $arg "*) NAMES="$NAMES $arg" ;;
        *) die "没有名为 $arg 的云函数。可部署：$ALL_FUNCTIONS" ;;
      esac ;;
  esac
done
NAMES="$(printf '%s' "${NAMES:-$ALL_FUNCTIONS}" | sed 's/^ *//')"

command -v node >/dev/null 2>&1 || die "没找到 node，请先安装 Node.js（18.18 或更高，建议 22：https://nodejs.org）"
# 评审6-code P3-1：部署前的 lint、循环依赖检查（ESLint 9、madge）需要 Node 18.18+。云函数线上运行时仍是 Nodejs16.13，
# 与这里无关；低版本先在这里说清楚，不让它在后面冒充“业务测试未通过”或“没有安装 ESLint”，也不必用 --force 绕过门禁。
NODE_VER="$(node -p 'process.versions.node')"
NODE_LINT_OK=1
node -e "const [a,b]=process.versions.node.split('.').map(Number);process.exit(a>18||a===18&&b>=18?0:1)" || NODE_LINT_OK=0
if [ "$NODE_LINT_OK" -eq 0 ]; then
  [ "$FORCE" -eq 1 ] || die "当前 Node $NODE_VER 低于 18.18：部署前的代码规范和循环依赖检查跑不起来。请升级到 Node 22（仓库 .nvmrc，https://nodejs.org）后重新 npm ci 再部署；紧急情况可加 --force 跳过这两项（仍需输入 yes）"
  say "  ⚠ 当前 Node $NODE_VER 低于 18.18，--force 将跳过 lint 与循环依赖检查"
fi

# ---------- 0. 代码版本：默认只允许从干净的 main 部署 ----------
GIT_INFO="（不是 git 仓库，无法确认代码版本）"
GIT_PROBLEM=""
if git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  BRANCH="$(git rev-parse --abbrev-ref HEAD 2>/dev/null || echo '?')"
  GIT_INFO="$BRANCH @ $(git rev-parse --short HEAD 2>/dev/null || echo '?')"
  [ "$BRANCH" = "main" ] || GIT_PROBLEM="当前不在 main 分支（$BRANCH）"
  if ! git diff --quiet HEAD 2>/dev/null || [ -n "$(git ls-files --others --exclude-standard 2>/dev/null)" ]; then
    GIT_PROBLEM="${GIT_PROBLEM:+$GIT_PROBLEM；}仓库有未提交的改动"
  fi
else
  GIT_PROBLEM="不是 git 仓库，无法确认代码版本"
fi
if [ -n "$GIT_PROBLEM" ]; then
  [ "$FORCE" -eq 1 ] || die "$GIT_PROBLEM，已拒绝部署。请切到 main 并提交全部改动；紧急情况确需部署时加 --force（仍需输入 yes 确认）"
  [ "$ASSUME_YES" -ne 1 ] || [ "${SHIYI_DEPLOY_ALLOW_DIRTY:-0}" = "1" ] || die "$GIT_PROBLEM：--force 时不能再用 --yes 跳过确认"
  GIT_INFO="$GIT_INFO  ⚠ $GIT_PROBLEM（--force）"
fi

# ---------- 1. 找到微信开发者工具命令行 ----------
find_cli() {
  if [ -n "${WX_CLI:-}" ]; then
    [ -x "$WX_CLI" ] || [ -f "$WX_CLI" ] || die "WX_CLI 指向的文件不存在：$WX_CLI"
    printf '%s' "$WX_CLI"; return 0
  fi
  for c in \
    "/Applications/wechatwebdevtools.app/Contents/MacOS/cli" \
    "$HOME/Applications/wechatwebdevtools.app/Contents/MacOS/cli" \
    "/opt/wechat-devtools/bin/wechat-devtools-cli" \
    "/opt/apps/io.github.msojocs.wechat-devtools-linux/files/bin/bin/wechat-devtools-cli" \
    "$HOME/.local/share/wechat-devtools/bin/wechat-devtools-cli" \
    "/c/Program Files (x86)/Tencent/微信web开发者工具/cli.bat" \
    "/c/Program Files/Tencent/微信web开发者工具/cli.bat" \
    "/mnt/c/Program Files (x86)/Tencent/微信web开发者工具/cli.bat"; do
    if [ -f "$c" ]; then printf '%s' "$c"; return 0; fi
  done
  for c in wechat-devtools-cli wechatdevtools-cli; do
    if command -v "$c" >/dev/null 2>&1; then command -v "$c"; return 0; fi
  done
  return 1
}
CLI="$(find_cli)" || die "没找到微信开发者工具命令行。
  macOS：默认在 /Applications/wechatwebdevtools.app/Contents/MacOS/cli
  Linux：微信官方没有 Linux 版，可用社区版 wechat-devtools-linux，再用 WX_CLI 指定其 cli 路径
  Windows：请在 Git Bash 里运行，或用 WX_CLI 指定「微信web开发者工具」目录下的 cli.bat
  示例：WX_CLI=\"/path/to/cli\" sh tools/deploy.sh"

# ---------- 2. 目标环境与关键配置 ----------
ENV_ID="${ENV_ID:-$(node -e "try{console.log(require('./miniprogram/config.js').CLOUD_ENV||'')}catch(e){console.log('')}")}"
[ -n "$ENV_ID" ] || die "miniprogram/config.js 里 CLOUD_ENV 是空的，先填上云开发环境 ID，或用 ENV_ID=... 指定"

SUMMARY="$(ENV_ID="$ENV_ID" node -e "
const s = require('./cloudfunctions/api/shop.config.js');
const env = process.env.ENV_ID;
const mockEnvs = Array.isArray(s.MOCK_ENVS) ? s.MOCK_ENVS : null;
const lines = [];
lines.push('  微信支付商户号 MCH_ID：' + (s.MCH_ID ? '已填写（' + String(s.MCH_ID).slice(0, 3) + '****）→ 真实收款' : '未填写'));
lines.push('  模拟支付 MOCK_PAY：' + (s.MOCK_PAY ? 'true' : 'false'));
if (mockEnvs) lines.push('  允许模拟支付的环境 MOCK_ENVS：' + (mockEnvs.length ? mockEnvs.join('、') : '（空，任何环境都不能模拟付款）') + (mockEnvs.includes(env) ? '  ← 包含本次目标环境' : ''));
lines.push('  标签打印服务地址 LABEL_PRINT_SERVICE_URL：' + (s.LABEL_PRINT_SERVICE_URL || '（未填写）'));
lines.push('  源码里的店员邀请码 ADMIN_INVITE_CODE：' + (s.ADMIN_INVITE_CODE ? '⚠ 已填写（不建议，邀请码应在小程序里设置）' : '留空（正确）'));
const warn = [];
if (!s.MCH_ID && s.MOCK_PAY && (!mockEnvs || mockEnvs.includes(env))) warn.push('本环境会以「模拟支付」收款：点一下就算付款成功。正式营业前务必确认！');
if (s.MCH_ID && s.MOCK_PAY) warn.push('已填商户号：会真实收款（MOCK_PAY 不再生效）。');
if (!s.MCH_ID && !s.MOCK_PAY) warn.push('没有商户号且关闭了模拟支付：顾客下单会提示「收款未开通」。');
if (s.ADMIN_INVITE_CODE) warn.push('源码里写有邀请码，任何看到代码的人都能用它加入店员。请清空后再部署。');
console.log(lines.join('\n'));
if (warn.length) console.log('\n  注意：\n' + warn.map((w) => '  · ' + w).join('\n'));
")" || die "读取 cloudfunctions/api/shop.config.js 失败，请检查文件语法"

for n in $NAMES; do
  [ -f "cloudfunctions/$n/index.js" ] || die "cloudfunctions/$n/index.js 不存在"
done

# ---------- 3. 部署前检查 ----------
say "▶ 核对云函数共用代码副本（tools/cloud-shared → 各云函数 shared/）…"
node tools/sync-shared.cjs --check || die "云函数共用代码副本过期：运行 node tools/sync-shared.cjs 并提交后再部署"
say "▶ 运行业务测试（不会产生真实支付或物流费用）…"
node tools/test/run-tests.cjs >${TMPDIR:-/tmp}/shiyi-deploy-test.log 2>&1 || { tail -40 ${TMPDIR:-/tmp}/shiyi-deploy-test.log; die "业务测试未通过，已停止部署。完整日志：${TMPDIR:-/tmp}/shiyi-deploy-test.log"; }
say "  ✓ 业务测试通过"
say "▶ 运行前端检查…"
node tools/check-frontend.cjs >${TMPDIR:-/tmp}/shiyi-deploy-frontend.log 2>&1 || { tail -40 ${TMPDIR:-/tmp}/shiyi-deploy-frontend.log; die "前端检查未通过，已停止部署。完整日志：${TMPDIR:-/tmp}/shiyi-deploy-frontend.log"; }
say "  ✓ 前端检查通过"
if [ "$NODE_LINT_OK" -eq 1 ] && [ -d node_modules/eslint ] && [ -d node_modules/madge ]; then
  say "▶ 运行代码规范检查（lint）…"
  node tools/check-lint.cjs >${TMPDIR:-/tmp}/shiyi-deploy-lint.log 2>&1 || { tail -40 ${TMPDIR:-/tmp}/shiyi-deploy-lint.log; die "lint 未通过，已停止部署。完整日志：${TMPDIR:-/tmp}/shiyi-deploy-lint.log"; }
  say "  ✓ lint 通过"
  say "▶ 运行循环依赖检查…"
  node tools/check-cycles.cjs >${TMPDIR:-/tmp}/shiyi-deploy-cycles.log 2>&1 || { tail -40 ${TMPDIR:-/tmp}/shiyi-deploy-cycles.log; die "出现新的循环依赖，已停止部署。完整日志：${TMPDIR:-/tmp}/shiyi-deploy-cycles.log"; }
  say "  ✓ 循环依赖检查通过"
elif [ "$FORCE" -eq 1 ]; then
  say "  ⚠ Node 低于 18.18 或没有安装 ESLint / madge（根目录未 npm ci），--force 跳过 lint 与循环依赖检查"
else
  die "没有安装 ESLint / madge：请先在仓库根目录运行 npm ci 再部署（紧急情况可加 --force 跳过）"
fi
if node -e "const [a,b]=process.versions.node.split('.').map(Number);process.exit(a>22||a===22&&b>=8?0:1)"; then
  say "▶ 运行云函数覆盖率门槛…"
  npm run --silent test:coverage >${TMPDIR:-/tmp}/shiyi-deploy-coverage.log 2>&1 || { tail -40 ${TMPDIR:-/tmp}/shiyi-deploy-coverage.log; die "覆盖率低于门槛，已停止部署。完整日志：${TMPDIR:-/tmp}/shiyi-deploy-coverage.log"; }
  say "  ✓ 覆盖率门槛通过"
else
  say "  ⚠ 当前 Node 低于 22.8，跳过覆盖率门槛（CI 会检查）"
fi
for n in $NAMES; do
  for f in $(find "cloudfunctions/$n" -name '*.js' -not -path '*/node_modules/*'); do
    node --check "$f" || die "$f 有语法错误，已停止部署"
  done
done

# ---------- 4. 确认 ----------
say ""
say "════════════════ 即将部署 ════════════════"
say "  目标环境：$ENV_ID"
say "  云函数：$NAMES"
say "  开发者工具：$CLI"
say "  代码版本：$GIT_INFO"
say "$SUMMARY"
say "══════════════════════════════════════════"
if [ "$ASSUME_YES" -ne 1 ]; then
  printf '确认部署请输入 yes，其他任意内容取消：'
  read -r answer || answer=""
  [ "$answer" = "yes" ] || die "已取消，没有上传任何内容"
fi

# ---------- 5. 上传 ----------
# 新建云函数后线上会短暂处于 Creating 状态，此时更新代码会报错：等状态变为「正常/Active」后重跑即可。
# shellcheck disable=SC2086
"$CLI" cloud functions deploy --env "$ENV_ID" --names $NAMES --project "$ROOT" -r --lang zh

say ""
say "✓ 代码已上传。还需要在微信开发者工具或云开发控制台手动确认："
say "  1. 超时时间：每个云函数都应为 60 秒。config.json 已写 timeout: 60，但首次新建的云函数（如 printBridge）"
say "     控制台可能仍是默认 3 秒，请逐个核对（云开发控制台 → 云函数 → 函数配置 → 编辑 → 超时时间）。"
case " $NAMES " in
  *" api "*|*" fulfillmentWorker "*)
    say "  2. 触发器（命令行不会上传）：在开发者工具左侧右键 cloudfunctions/api 和 cloudfunctions/fulfillmentWorker"
    say "     →「上传触发器」。只需传一次；没传的话超时未付款订单不会自动取消、运单不会自动续跑。" ;;
esac
say "  详见 docs/上线指南.md「用脚本部署云函数」。"
