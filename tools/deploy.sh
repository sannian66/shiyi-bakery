#!/bin/sh
# 一键部署云函数到微信云开发（需要开发者工具已登录，且「设置 → 安全设置 → 服务端口」是开着的）
# 用法：sh tools/deploy.sh            部署全部 5 个云函数（api、payNotify、fulfillmentWorker、logisticsNotify、printBridge）
#       sh tools/deploy.sh api        只部署 api
set -e
cd "$(dirname "$0")/.."

CLI="/Applications/wechatwebdevtools.app/Contents/MacOS/cli"
[ -x "$CLI" ] || { echo "没找到微信开发者工具，CLI 路径对不上：$CLI"; exit 1; }

# 环境 ID：优先级 命令行 $ENV_ID > miniprogram/config.js > 报错
ENV_ID="${ENV_ID:-$(node -e "console.log(require('./miniprogram/config.js').CLOUD_ENV || '')")}"
[ -n "$ENV_ID" ] || { echo "miniprogram/config.js 里 CLOUD_ENV 是空的，先填上云开发环境 ID"; exit 1; }

NAMES="${*:-api payNotify fulfillmentWorker logisticsNotify printBridge}"
echo "环境：$ENV_ID"
echo "云函数：$NAMES"

# 注意：新建云函数后线上会短暂处于 Creating 状态，此时更新代码会报错，重跑一次即可
"$CLI" cloud functions deploy --env "$ENV_ID" --names $NAMES --project "$PWD" -r --lang zh

# 这个脚本只上传代码，不会上传「触发器」（命令行工具不支持）。触发器只需要手动传一次：
# 开发者工具左侧文件树里右键 cloudfunctions/api 和 cloudfunctions/fulfillmentWorker →「上传触发器」。没传的话，超时未付款的订单不会自动取消、
# 每天自动补货也不会执行，店铺管理首页会有红字提醒。
echo "提醒：触发器需要在开发者工具里手动上传一次（右键 cloudfunctions/api 与 fulfillmentWorker → 上传触发器），传过就不用再传；各云函数超时请在控制台设为60秒"
