#!/usr/bin/env bash
# 為替の要因分析（Claude の定期実行「為替の要因分析」）の準備と保存。
#   bash reer/reasons_run.sh prep [--date YYYY-MM-DD | --week YYYY-MM-DD]
#       最新の為替レート（main）と、これまでの要因（データ用ブランチ）を取り、調べる一覧 /tmp/fx/plan.json を作る
#   bash reer/reasons_run.sh push
#       /tmp/fx/ans/<id>.json の答えを確かめて取り込み、データ用ブランチに保存する（先に誰かが保存していたら、その上に取り込み直す）
# このファイルのあるリポジトリの作業コピー（定期実行では /tmp/fx/code）から実行する。
set -euo pipefail
W=/tmp/fx
DATA_BRANCH=claude/reer-reasons-data
CODE="$(cd "$(dirname "$0")/.." && pwd)"
cd "$CODE"

case "${1:-}" in
  prep)
    shift
    mkdir -p "$W/ans"
    # 最新の為替レート（毎日 main に足される）
    git fetch -q --depth 1 origin main
    git show FETCH_HEAD:reer/strength_rates.json > reer/strength_rates.json
    # これまでの要因
    rm -rf "$W/data"; git worktree prune
    git fetch -q --depth 1 origin "$DATA_BRANCH"
    git worktree add -q --detach "$W/data" FETCH_HEAD
    node reer/fetch_reasons.js --plan "$W/plan.json" --out "$W/data/reer/reasons.json" "$@"
    ;;
  push)
    for i in 1 2 3 4; do
      git -C "$W/data" fetch -q --depth 1 origin "$DATA_BRANCH"
      git -C "$W/data" reset -q --hard FETCH_HEAD
      node reer/fetch_reasons.js --ingest "$W/plan.json" --answers "$W/ans" --out "$W/data/reer/reasons.json" --by "Claude（定期実行）"
      git -C "$W/data" add reer/reasons.json
      if git -C "$W/data" diff --cached --quiet; then echo "変化なし（保存するものはありません）"; exit 0; fi
      git -C "$W/data" -c user.name="${GIT_AUTHOR_NAME:-$(git config user.name || echo Claude)}" -c user.email="${GIT_AUTHOR_EMAIL:-$(git config user.email || echo noreply@anthropic.com)}" \
        commit -q -m "要因の分析を取り足し $(date -u +%Y-%m-%d)"
      if git -C "$W/data" -c push.negotiate=true push -q origin "HEAD:$DATA_BRANCH"; then echo "保存しました（$DATA_BRANCH）"; exit 0; fi
      echo "保存に失敗。取り直してもう一度（$i 回目）"; sleep $((2 ** i))
    done
    echo "保存（push）に4回失敗しました"; exit 1
    ;;
  *)
    echo "使い方：bash reer/reasons_run.sh prep [--date YYYY-MM-DD | --week YYYY-MM-DD] / push"; exit 2
    ;;
esac
