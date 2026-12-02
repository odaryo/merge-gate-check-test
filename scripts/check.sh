#!/usr/bin/env bash
# <dir>/values/*.txt の値がすべて <dir>/max.txt 以下なら成功する
set -euo pipefail
dir="$1"
max=$(cat "$dir/max.txt")
status=0
for f in "$dir"/values/*.txt; do
  v=$(cat "$f")
  if [ "$v" -gt "$max" ]; then
    echo "::error::$f の値 $v が上限 $max を超えています"
    status=1
  else
    echo "$f: $v <= $max"
  fi
done
exit $status
