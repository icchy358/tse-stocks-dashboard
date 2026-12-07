# 世界の通貨の「買う力」（BIS 実質実効為替レート）

公開ページ: https://icchy358.github.io/tse-stocks-dashboard/reer/

- `index.html` … ページ本体。「動く解説（ハンバーガーで考える）」と「世界で比べる（グラフとランキング）」の2つの画面。
- `data.json` … BIS から取った数字。手で直さない。
- `fetch_bis.py` … BIS の公開 API から取り直して `data.json` を作るプログラム（Python 標準ライブラリだけ）。
- `countries.json` … 国・地域と通貨の日本語名。

## 自動更新

`.github/workflows/reer-weekly.yml` が毎週金曜 10:30（日本時間）に `fetch_bis.py` を動かし、数字が変わったときだけ `data.json` を保存する。
GitHub の Actions 画面の「reer-weekly」→「Run workflow」で、いつでも手動で取り直せる。

取れた国の数が少なすぎる、最新月が前回より古い、などのときは書き換えずに失敗で止まる（古い数字のまま表示が続く）。

## 取っている系列（BIS）

| 系列 | 中身 |
|---|---|
| WS_EER M.R.B.* | 実質実効為替レート 64か国・地域（1994年〜、2020年=100） |
| WS_EER M.R.N.* | 実質実効為替レート 27か国・地域（1964年〜、2020年=100） |
| WS_XRU M.JP.JPY.A | 円の対ドル相場（月平均） |
| WS_LONG_CPI M.JP+US.628 | 日本とアメリカの消費者物価指数 |
| WS_LONG_CPI M.JP+US+DE.628 | 日米独の消費者物価（1990年から年平均、原因の説明用） |

原因の説明（動く解説の「なぜ安くなったのか」）には、FRED から OECD の統計も取る：製造業の時給 `LCEAMN01{JP,US,DE}A661N`、単位労働コスト `ULQBBU01{JP,US,DE}A661S`、日本の15〜64歳人口 `LFWA64TTJPA647N`。FRED が取れない週は前回の値を残す。

非正規の割合（厚生労働省）と会社のもうけ（財務省 法人企業統計）は年1回の統計なので、`index.html` の `FACTS` を手で更新する。
