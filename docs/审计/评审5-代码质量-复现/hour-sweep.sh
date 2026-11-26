#!/bin/sh
# 用法：sh hour-sweep.sh 0 1 2 ...   在指定北京时间整点（+30分）跑全量用例，输出每个小时的失败用例名。
cd "$(dirname "$0")/../../.."
for h in "$@"; do
  ( SHIYI_CN_HOUR=$h node --require ./docs/审计/评审5-代码质量-复现/clock-shift.cjs --test tools/test/*.test.js > /tmp/sweep-$h.log 2>&1
    echo "CN $h:30 fail=$(grep -c '^not ok' /tmp/sweep-$h.log) :: $(grep '^not ok' /tmp/sweep-$h.log | sed 's/^not ok [0-9]* - //' | cut -c1-60 | tr '\n' '|')" ) &
done
wait
