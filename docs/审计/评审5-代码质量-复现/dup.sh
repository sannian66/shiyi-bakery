#!/bin/sh
# 重复代码度量（jscpd 4.0.5，≥8 行 / ≥70 token 的重复块）。shared/ 副本是 sync:shared 生成的有意复制，单独排除。
cd "$(dirname "$0")/../../.."
npx -y jscpd@4.0.5 --min-lines 8 --min-tokens 70 --reporters console,json --output /tmp/r5-jscpd \
  --ignore "**/node_modules/**,**/miniprogram_npm/**,**/shared/runtime.js,**/hand-font.js,**/fonts-src/**" \
  --format javascript cloudfunctions miniprogram "$@"
