#!/bin/sh
# P1-1 复现：同一份代码，北京时间 10:30 全绿，21:59 / 23:30 该用例失败（npm test、verify、CI、deploy.sh 均因此失败）。
cd "$(dirname "$0")/../../.."
for t in 10:30 21:57 21:59 23:30 0:01; do
  h=${t%%:*}; m=${t##*:}
  printf '北京时间 %-6s ' "$t"
  SHIYI_CN_HOUR=$h SHIYI_CN_MIN=$m node --require ./docs/审计/评审5-代码质量-复现/clock-shift.cjs --test \
    --test-name-pattern='当天失败 3 次就停到次日' tools/test/money4.test.js 2>&1 | grep -E '^# (pass|fail)' | tr '\n' ' '
  echo
done
# P3-7：零点后 5 秒内另一条用例失败
printf '北京时间 00:00:00 '; SHIYI_CN_HOUR=0 SHIYI_CN_MIN=0 node --require ./docs/审计/评审5-代码质量-复现/clock-shift.cjs --test \
  --test-name-pattern='读到上限时返回截断标记' tools/test/sec4-images.test.js 2>&1 | grep -E '^# (pass|fail)' | tr '\n' ' '; echo
