#!/bin/sh
# 一键部署云函数到微信云开发（需要开发者工具已登录，且「设置 → 安全设置 → 服务端口」是开着的）
# 用法：sh tools/deploy.sh            部署全部 5 个云函数（api、payNotify、fulfillmentWorker、logisticsNotify、printBridge）
#       sh tools/deploy.sh api        只部署 api
set -ef
cd "$(dirname "$0")/.."

CLI="${WX_DEVTOOLS_CLI:-/Applications/wechatwebdevtools.app/Contents/MacOS/cli}"
[ -x "$CLI" ] || { echo "没找到微信开发者工具，CLI 路径对不上：$CLI"; exit 1; }

# 环境 ID：优先级 命令行 $ENV_ID > miniprogram/config.js > 报错
ENV_ID="${ENV_ID:-$(node -e "console.log(require('./miniprogram/config.js').CLOUD_ENV || '')")}"
[ -n "$ENV_ID" ] || { echo "miniprogram/config.js 里 CLOUD_ENV 是空的，先填上云开发环境 ID"; exit 1; }

NAMES="${*:-api payNotify fulfillmentWorker logisticsNotify printBridge}"
echo "环境：$ENV_ID"
echo "云函数：$NAMES"

# 微信 CLI 有时在部分函数失败时仍返回 0。保留每个函数的结果并逐一检查。
work=$(mktemp -d "${TMPDIR:-/tmp}/shiyi-deploy.XXXXXX")
trap 'rm -rf "$work"' EXIT
trap 'exit 1' HUP INT TERM
set --
for name in $NAMES; do
  case "$name" in
    *[!a-zA-Z0-9_-]*|'') echo "无效的云函数名称" >&2; exit 1 ;;
  esac
  path="$PWD/cloudfunctions/$name"
  [ -d "$path" ] || { echo "云函数目录不存在：$name" >&2; exit 1; }
  if [ "$name" = api ] && [ "$ENV_ID" = 'shiyi-backry-d1gyn0igfce36da15' ]; then
    path="$work/api"
    cp -R "$PWD/cloudfunctions/api" "$path"
    node - "$path/shop.config.js" <<'NODE'
const fs = require('node:fs');
const configPath = process.argv[2];
const code = fs.readFileSync('tmp/company-deployment/店主开店码.txt', 'utf8').trim();
if (!code || /[\r\n]/.test(code)) throw Error('公司开店码文件必须包含一行有效开店码');
fs.appendFileSync(configPath, '\nmodule.exports.ADMIN_INVITE_CODE = ' + JSON.stringify(code) + ';\n');
NODE
  fi
  set -- "$@" "$path"
done
result="$work/deploy.log"
if ! "$CLI" cloud functions deploy --env "$ENV_ID" --paths "$@" --project "$PWD" -r --lang zh > "$result" 2>&1; then
  cat "$result" >&2
  exit 1
fi
cat "$result"
node - "$result" $NAMES <<'NODE'
const fs = require('node:fs');
const { stripVTControlCharacters } = require('node:util');
const log = stripVTControlCharacters(fs.readFileSync(process.argv[2], 'utf8'));
const succeeded = new Set();
for (const row of log.split('\n')) {
  const cells = row.split('│').map(cell => cell.trim());
  if (cells[2] === 'true') succeeded.add(cells[1]);
}
const missing = process.argv.slice(3).filter(name => !succeeded.has(name));
if (missing.length || /^\s*\[error\]/im.test(log)) {
  console.error('云函数部署未全部成功', missing.join(' '));
  process.exitCode = 1;
}
NODE

# 这个脚本只上传代码，不会上传「触发器」（命令行工具不支持）。触发器只需要手动传一次：
# 开发者工具左侧文件树里右键这两个函数各自的 config.json →「上传触发器」。没传的话，超时未付款的订单不会自动取消、
# 每天自动补货也不会执行，店铺管理首页会有红字提醒。
echo "提醒：新环境或定时配置变更后，分别右键 api/config.json 和 fulfillmentWorker/config.json → 上传触发器。请在目标环境的控制台核对自动运行记录及云函数超时。"
