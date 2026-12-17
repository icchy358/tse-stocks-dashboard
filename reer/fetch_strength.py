#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""世界通貨強弱ランキングの為替レートを、毎日取り足す。

- 50通貨の「1米ドル＝何通貨」を、営業日（月〜金）ごとに strength_rates.json へ貯める。
- 強弱スコアと順位の計算はページ（index.html）が行う。レートさえ貯めてあれば、
  どの日・どの期間のランキングも後から計算できるため（もとの作り：合同会社CLC 作業場の
  fetch_currency_strength.py v1.3 と同じ考え方）。
- 取り先は無料・キー不要の公開データ。上から順に試す：
  fawazahmed0/currency-api（jsDelivr・pages.dev）→ Frankfurter（ECB、約30通貨）。
  currency-api は 2024-03-02 からしか無いので、それより前の日は ECB だけ（期間でまとめて取る）。
- Python の標準ライブラリだけで動く。

使い方:
  python3 reer/fetch_strength.py            # 足りない日を取り足す
  python3 reer/fetch_strength.py --check    # 取らずに、貯まっている範囲を表示するだけ
"""
from __future__ import annotations

import argparse
import json
import os
import sys
import time
import urllib.error
import urllib.request
from datetime import date, datetime, timedelta, timezone

HERE = os.path.dirname(os.path.abspath(__file__))
PATH = os.path.join(HERE, "strength_rates.json")

USER_AGENT = "tse-stocks-dashboard-strength/1.0"
TIMEOUT = 20
POLITE_DELAY = 0.08          # 続けて取るときの待ち時間（秒）
KEEP_DAYS = 2960             # 4年の期間 × 4年分の履歴が計算できる長さ＋余裕（約8年）
CAPI_START = date(2024, 3, 2)  # currency-api（約50通貨）が配信している最初の日。これより前は ECB（約30通貨）だけ
ECB_CHUNK_DAYS = 366         # ECB の期間まとめ取り（1回の問い合わせで取る日数）
RETRY_DAYS = 4               # 直近この日数は、取れなくても欠測と決めない（配信の遅れのことがある）
MIN_CCY = 20                 # 1日に取れた通貨がこれより少なければ、その取り先は使わない
REFILL_DAYS = 14             # 直近この日数は、予備の取り先で埋めた日を currency-api で取り直す
FULL_MIN = 40                # これより通貨が少ない日は「予備の取り先で埋めた日」とみなす

# ---------------------------------------------------------------------------
# 対象の50通貨（BIS Triennial 2025 の取引高上位＋主要経済圏）。名前・国・固定相手（peg）
# ---------------------------------------------------------------------------
CURRENCIES = {
    "USD": ("米ドル", "米国", None),
    "EUR": ("ユーロ", "ユーロ圏", None),
    "JPY": ("日本円", "日本", None),
    "GBP": ("英ポンド", "英国", None),
    "CNY": ("人民元", "中国", None),
    "AUD": ("豪ドル", "オーストラリア", None),
    "CAD": ("カナダドル", "カナダ", None),
    "CHF": ("スイスフラン", "スイス", None),
    "HKD": ("香港ドル", "香港", "USD"),
    "SGD": ("シンガポールドル", "シンガポール", None),
    "SEK": ("スウェーデンクローナ", "スウェーデン", None),
    "KRW": ("韓国ウォン", "韓国", None),
    "NOK": ("ノルウェークローネ", "ノルウェー", None),
    "NZD": ("NZドル", "ニュージーランド", None),
    "INR": ("インドルピー", "インド", None),
    "MXN": ("メキシコペソ", "メキシコ", None),
    "TWD": ("台湾ドル", "台湾", None),
    "ZAR": ("南アフリカランド", "南アフリカ", None),
    "BRL": ("ブラジルレアル", "ブラジル", None),
    "DKK": ("デンマーククローネ", "デンマーク", "EUR"),
    "PLN": ("ポーランドズロチ", "ポーランド", None),
    "THB": ("タイバーツ", "タイ", None),
    "ILS": ("イスラエルシェケル", "イスラエル", None),
    "IDR": ("インドネシアルピア", "インドネシア", None),
    "CZK": ("チェココルナ", "チェコ", None),
    "TRY": ("トルコリラ", "トルコ", None),
    "AED": ("UAEディルハム", "UAE", "USD"),
    "HUF": ("ハンガリーフォリント", "ハンガリー", None),
    "CLP": ("チリペソ", "チリ", None),
    "SAR": ("サウジリヤル", "サウジアラビア", "USD"),
    "PHP": ("フィリピンペソ", "フィリピン", None),
    "MYR": ("マレーシアリンギット", "マレーシア", None),
    "COP": ("コロンビアペソ", "コロンビア", None),
    "RON": ("ルーマニアレウ", "ルーマニア", None),
    "PEN": ("ペルーソル", "ペルー", None),
    "BGN": ("ブルガリアレフ", "ブルガリア", "EUR"),
    "BHD": ("バーレーンディナール", "バーレーン", "USD"),
    "QAR": ("カタールリヤル", "カタール", "USD"),
    "KWD": ("クウェートディナール", "クウェート", None),
    "ARS": ("アルゼンチンペソ", "アルゼンチン", None),
    "VND": ("ベトナムドン", "ベトナム", None),
    "EGP": ("エジプトポンド", "エジプト", None),
    "NGN": ("ナイジェリアナイラ", "ナイジェリア", None),
    "MAD": ("モロッコディルハム", "モロッコ", None),
    "PKR": ("パキスタンルピー", "パキスタン", None),
    "KZT": ("カザフスタンテンゲ", "カザフスタン", None),
    "UAH": ("ウクライナフリヴニャ", "ウクライナ", None),
    "ISK": ("アイスランドクローナ", "アイスランド", None),
    "BDT": ("バングラデシュタカ", "バングラデシュ", None),
    "RUB": ("ロシアルーブル", "ロシア", None),
}

ORDER = list(CURRENCIES)


def _get_json(url: str):
    req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
    try:
        with urllib.request.urlopen(req, timeout=TIMEOUT) as resp:
            return json.loads(resp.read().decode("utf-8"))
    except (urllib.error.URLError, urllib.error.HTTPError, ValueError, OSError):
        return None


HITS: dict = {}


def fetch_day(d: date, primary_only: bool = False):
    """その日の 1USD あたりの各通貨。取れなければ None。primary_only なら currency-api だけを試す。"""
    ds = d.isoformat()
    if d < CAPI_START:
        primary_only = False   # currency-api に無い日は、はじめから ECB だけを試す
    for name, url in (() if d < CAPI_START else (
        ("currency-api/jsdelivr", f"https://cdn.jsdelivr.net/npm/@fawazahmed0/currency-api@{ds}/v1/currencies/usd.min.json"),
        ("currency-api/pages.dev", f"https://{ds}.currency-api.pages.dev/v1/currencies/usd.min.json"),
        ("currency-api/jsdelivr(gh)", f"https://cdn.jsdelivr.net/gh/fawazahmed0/exchange-api@{ds}/v1/currencies/usd.min.json"),
    )):
        p = _get_json(url)
        if p and isinstance(p.get("usd"), dict):
            t = p["usd"]
            out = {c: float(t[c.lower()]) for c in ORDER if t.get(c.lower())}
            if len(out) >= MIN_CCY:
                HITS[name] = HITS.get(name, 0) + 1
                return out
    if primary_only:
        return None
    p = _get_json(f"https://api.frankfurter.dev/v1/{ds}?base=USD")
    if p and isinstance(p.get("rates"), dict):
        out = {c: float(v) for c, v in p["rates"].items() if c in CURRENCIES}
        out["USD"] = 1.0
        # Frankfurter は休日に直前の営業日の値を返すので、日付が違えば使わない
        if p.get("date") == ds and len(out) >= MIN_CCY:
            HITS["frankfurter(ECB)"] = HITS.get("frankfurter(ECB)", 0) + 1
            return out
    return None


def fetch_ecb_range(a: date, b: date) -> dict | None:
    """ECB（Frankfurter）の a〜b の毎日のレートを、まとめて1回で取る。{日付: {通貨: 1USDあたり}}。取れなければ None。"""
    p = _get_json(f"https://api.frankfurter.dev/v1/{a.isoformat()}..{b.isoformat()}?base=USD")
    if not p or not isinstance(p.get("rates"), dict):
        return None
    out = {}
    for ds, rates in p["rates"].items():
        if not isinstance(rates, dict):
            continue
        row = {c: float(v) for c, v in rates.items() if c in CURRENCIES}
        row["USD"] = 1.0
        if len(row) >= MIN_CCY:
            out[ds] = row
    return out


def sig(x: float) -> float:
    return float(f"{x:.10g}")


def load() -> dict:
    if not os.path.exists(PATH):
        return {}
    with open(PATH, encoding="utf-8") as f:
        j = json.load(f)
    cur = j["currencies"]
    days = {}
    for ds, row in j["days"].items():
        days[ds] = None if row is None else {c: v for c, v in zip(cur, row) if v is not None}
    return days


def save(days: dict, updated: str) -> None:
    """1日1行で書く（毎日の変更が1行の追加だけになり、履歴が小さく済む）。"""
    meta = {c: {"name": n, "region": r, "peg": p} for c, (n, r, p) in CURRENCIES.items()}
    lines = ["{", f'"updated":{json.dumps(updated)},',
             f'"currencies":{json.dumps(ORDER)},',
             f'"meta":{json.dumps(meta, ensure_ascii=False, separators=(",", ":"))},',
             '"days":{']
    keys = sorted(days)
    for k, ds in enumerate(keys):
        row = days[ds]
        val = "null" if row is None else json.dumps([sig(row[c]) if c in row else None for c in ORDER], separators=(",", ":"))
        lines.append(f'"{ds}":{val}' + ("," if k < len(keys) - 1 else ""))
    lines += ["}}", ""]
    tmp = PATH + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        f.write("\n".join(lines))
    os.replace(tmp, PATH)


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--check", action="store_true")
    ap.add_argument("--refill-days", type=int, default=REFILL_DAYS, help="取り直しを試す直近の日数")
    a = ap.parse_args()

    days = load()
    real = sorted(k for k, v in days.items() if v)
    print(f"いまの範囲: {real[0] if real else '-'} 〜 {real[-1] if real else '-'}（{len(real)}営業日）")
    if a.check:
        return 0

    # 取るのは昨日（世界標準時）まで。今日の分はまだ配信されていないことが多い
    today = datetime.now(timezone.utc).date()
    end = today - timedelta(days=1)
    start = today - timedelta(days=KEEP_DAYS)
    todo, d = [], start
    while d <= end:
        if d.weekday() < 5 and d.isoformat() not in days:
            todo.append(d)
        d += timedelta(days=1)
    # 直近 REFILL_DAYS 日のうち、予備の取り先（約30通貨）で埋めた日や欠測の日は、currency-api（約50通貨）で取り直す
    refill = []
    for k in range(max(0, a.refill_days)):
        d = end - timedelta(days=k)
        row = days.get(d.isoformat(), {})
        if d.weekday() < 5 and d.isoformat() in days and (row is None or len(row) < FULL_MIN):
            refill.append(d)
    print(f"取り足す日: {len(todo)}日・取り直す日: {len(refill)}日")
    # currency-api より前の日は、ECB からまとめて取る（1日ずつ取ると何千回も問い合わせることになるため）
    old = [d for d in todo if d < CAPI_START]
    got_ecb = miss_ecb = 0
    if old:
        a0 = old[0]
        while a0 <= old[-1]:
            b0 = min(a0 + timedelta(days=ECB_CHUNK_DAYS - 1), old[-1])
            r = fetch_ecb_range(a0, b0)
            if r is None:
                print(f"ECB のまとめ取りに失敗: {a0}〜{b0}（この範囲は1日ずつ取り直す）")
            else:
                for d in [x for x in old if a0 <= x <= b0]:
                    if d.isoformat() in r:
                        days[d.isoformat()] = r[d.isoformat()]
                        got_ecb += 1
                    else:
                        days[d.isoformat()] = None   # ECB の休み（クリスマスなど）
                        miss_ecb += 1
                HITS["frankfurter(ECB)まとめ"] = HITS.get("frankfurter(ECB)まとめ", 0) + 1
            a0 = b0 + timedelta(days=1)
            time.sleep(POLITE_DELAY)
        todo = [d for d in todo if d.isoformat() not in days]
        print(f"ECB でまとめて取れた {got_ecb}日・ECB の休み {miss_ecb}日。残り {len(todo)}日は1日ずつ取る")
    better = 0
    for d in refill:
        r = fetch_day(d, primary_only=True)
        old = days[d.isoformat()]
        if r and (old is None or len(r) > len(old)):
            days[d.isoformat()] = r
            better += 1
        time.sleep(POLITE_DELAY)
    got = miss = wait = 0
    for d in todo:
        r = fetch_day(d)
        if r:
            days[d.isoformat()] = r
            got += 1
        elif (end - d).days < RETRY_DAYS:
            wait += 1          # 次の回にもう一度取りに行く
        else:
            days[d.isoformat()] = None   # 祝日などで配信が無い日。毎回取りに行かないよう記録する
            miss += 1
        time.sleep(POLITE_DELAY)
    # 古すぎる日を落とす
    cut = start.isoformat()
    days = {k: v for k, v in days.items() if k >= cut}
    real = sorted(k for k, v in days.items() if v)
    if not real:
        print("1日も取れていない。書き換えずに止める。")
        return 1
    print(f"取れた {got}日・欠測 {miss}日・次回にもう一度 {wait}日・取り直して増えた {better}日。取り先: {HITS}")
    print(f"新しい範囲: {real[0]} 〜 {real[-1]}（{len(real)}営業日）")
    save(days, real[-1])
    return 0


if __name__ == "__main__":
    sys.exit(main())
