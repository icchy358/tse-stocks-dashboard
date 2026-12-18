# 為替ページの「要因の分析」のデータ（自動更新）

このブランチは、為替ページ（`reer/`）の「要因の分析」の中身 `reer/reasons.json` だけを置く場所です。
Claude の定期実行「為替の要因分析」が毎朝、ニュースを調べて足していきます（`main` の `reer/reasons_run.sh` と `reer/fetch_reasons.js`）。
ページはこのファイルを raw.githubusercontent.com から読みます。手で直さないでください。このブランチは消さないでください。
