#!/bin/sh
# 一键部署云函数到微信云开发（需要开发者工具已登录，且「设置 → 安全设置 → 服务端口」是开着的）
# 用法：sh tools/deploy.sh            部署 api + payNotify
#       sh tools/deploy.sh api        只部署 api
set -e
cd "$(dirname "$0")/.."

CLI="/Applications/wechatwebdevtools.app/Contents/MacOS/cli"
[ -x "$CLI" ] || { echo "没找到微信开发者工具，CLI 路径对不上：$CLI"; exit 1; }

# 环境 ID：优先级 命令行 $ENV_ID > miniprogram/config.js > 报错
ENV_ID="${ENV_ID:-$(node -e "console.log(require('./miniprogram/config.js').CLOUD_ENV || '')")}"
[ -n "$ENV_ID" ] || { echo "miniprogram/config.js 里 CLOUD_ENV 是空的，先填上云开发环境 ID"; exit 1; }

NAMES="${*:-api payNotify}"
echo "环境：$ENV_ID"
echo "云函数：$NAMES"

# 注意：新建云函数后线上会短暂处于 Creating 状态，此时更新代码会报错，重跑一次即可
"$CLI" cloud functions deploy --env "$ENV_ID" --names $NAMES --project "$PWD" -r --lang zh
