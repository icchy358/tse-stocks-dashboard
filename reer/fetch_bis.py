#!/usr/bin/env python3
"""BIS（国際決済銀行）の公開 API から、世界の実質実効為替レートなどを取り直して data.json を作る。

- 使うのは Python の標準ライブラリだけ（追加のインストール不要）。
- GitHub Actions が毎週これを動かし、data.json が変わったときだけ保存する。
- 取れた数が少なすぎる・最新月が前より古い、などおかしいときは data.json を書き換えずに失敗で終わる。

取得する系列（どれも BIS の公開統計）:
  WS_EER     M.R.B.*  実質実効為替レート 64か国・地域（1994年〜、2020年=100）
  WS_EER     M.R.N.*  実質実効為替レート 27か国・地域（1964年〜、2020年=100）
  WS_EER     M.N.B+N.JP  日本の名目実効為替レート（物価差を入れない、比べるため）
  WS_XRU     M.JP.JPY.A  円の対ドル相場（月平均、1ドル=何円）
  WS_LONG_CPI M.JP+US.628 日本とアメリカの消費者物価指数（2010年=100）
  WS_LONG_CPI M.JP+US+DE.628 日本・アメリカ・ドイツの消費者物価（1990年から、年平均。原因の説明に使う）

原因の説明に使う OECD の統計（FRED から。取れないときは前回の値を残し、全体は止めない）:
  LCEAMN01{JP,US,DE}A661N 製造業の時給（指数）
  ULQBBU01{JP,US,DE}A661S 物を1単位作るのにかかる人件費（単位労働コスト、指数）
  LFWA64TTJPA647N         日本の15〜64歳の人口
"""
import csv
import io
import json
import math
import os
import sys
import time
import urllib.request
from datetime import datetime, timezone

API = "https://stats.bis.org/api/v1/data/"
ACCEPT = "application/vnd.sdmx.data+csv;version=1.0.0"
HERE = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.join(HERE, "data.json")
META = os.path.join(HERE, "countries.json")
SMALL_START = "2015-01"  # 為替と物価は解説に使う分だけ
CAUSE_START = 1990  # 原因の説明に使う年次データの始まり
FRED = "https://fred.stlouisfed.org/graph/fredgraph.csv?id="


def get_csv(key, start=None):
    url = API + key + "/all?detail=dataonly"
    if start:
        url += "&startPeriod=" + start
    req = urllib.request.Request(url, headers={"Accept": ACCEPT, "User-Agent": "reer-weekly-fetch/1.0"})
    last = None
    for wait in (0, 10, 30, 60):
        if wait:
            time.sleep(wait)
        try:
            with urllib.request.urlopen(req, timeout=120) as r:
                return list(csv.DictReader(io.StringIO(r.read().decode("utf-8"))))
        except Exception as e:  # 通信の一時的な失敗は待って取り直す
            last = e
            print(f"retry {key}: {e}", file=sys.stderr)
    raise SystemExit(f"BIS から取れませんでした: {key}: {last}")


def num(s):
    try:
        v = float(s)
    except (TypeError, ValueError):
        return None
    return None if math.isnan(v) else v


def mi(p):  # "2026-10" -> 月の通し番号
    y, m = p.split("-")
    return int(y) * 12 + int(m) - 1


def mp(i):
    return f"{i // 12}-{i % 12 + 1:02d}"


def series(rows, key_col, scale=None):
    """行を {国: {月: 値}} にまとめる。"""
    out = {}
    for r in rows:
        v = num(r.get("OBS_VALUE"))
        out.setdefault(r[key_col], {})[r["TIME_PERIOD"]] = v
    return out


def to_array(byc, scale):
    """各国の値を、共通の開始月からの配列（scale 倍して整数、欠けは null）にする。"""
    periods = [p for d in byc.values() for p, v in d.items() if v is not None]
    s, e = min(map(mi, periods)), max(map(mi, periods))
    arr = {}
    for c, d in byc.items():
        a = [None] * (e - s + 1)
        for p, v in d.items():
            if v is not None:
                a[mi(p) - s] = round(v * scale)
        # 末尾の欠けは落とさず null のまま（その国の最新月が遅れている印）
        if any(x is not None for x in a):
            arr[c] = a
    return mp(s), mp(e), arr


def get_fred(sid):
    req = urllib.request.Request(FRED + sid, headers={"User-Agent": "reer-weekly-fetch/1.0"})
    last = None
    for wait in (0, 10, 30):
        if wait:
            time.sleep(wait)
        try:
            with urllib.request.urlopen(req, timeout=60) as r:
                rows = list(csv.reader(io.StringIO(r.read().decode("utf-8"))))
            out = {}
            for row in rows[1:]:
                v = num(row[1]) if len(row) > 1 else None
                if v is not None:
                    out[int(row[0][:4])] = v
            if not out:
                raise ValueError("空")
            return out
        except Exception as e:
            last = e
            print(f"retry FRED {sid}: {e}", file=sys.stderr)
    raise RuntimeError(f"FRED {sid}: {last}")


def yearly(byyear, digits=3):
    """{年: 値} を CAUSE_START からの配列にする（欠けは null）。"""
    if not byyear:
        return []
    end = max(byyear)
    return [None if byyear.get(y) is None else round(byyear[y], digits) for y in range(CAUSE_START, end + 1)]


def causes(old):
    """円が安くなった原因の説明に使う年次データ。FRED が取れなければ前回分を使う。"""
    out = {"start": CAUSE_START}
    # 物価（BIS、月次を年平均。12か月そろった年だけ）
    rows = get_csv("WS_LONG_CPI/M.JP+US+DE.628", f"{CAUSE_START}-01")
    cpi = {}
    for c, d in series(rows, "REF_AREA").items():
        by = {}
        for p, v in d.items():
            if v is not None:
                by.setdefault(int(p[:4]), []).append(v)
        cpi[c] = yearly({y: sum(v) / len(v) for y, v in by.items() if len(v) == 12})
    out["cpi"] = cpi
    try:
        out["wage"] = {c: yearly(get_fred(f"LCEAMN01{c}A661N")) for c in ("JP", "US", "DE")}
        out["ulc"] = {c: yearly(get_fred(f"ULQBBU01{c}A661S"), 4) for c in ("JP", "US", "DE")}
        out["wap"] = {"JP": yearly(get_fred("LFWA64TTJPA647N"), 0)}
    except Exception as e:
        prev = (old or {}).get("causes") or {}
        print(f"FRED から取れず、前回の値を使う: {e}", file=sys.stderr)
        for k in ("wage", "ulc", "wap"):
            if k in prev:
                out[k] = prev[k]
    return out


def main():
    eer = {}
    start, latest = {}, {}
    for b in ("B", "N"):
        rows = get_csv(f"WS_EER/M.R.{b}.")
        st, en, arr = to_array(series(rows, "REF_AREA"), 10)
        eer[b], start[b], latest[b] = arr, st, en

    # 日本の名目（為替だけ）。実質との差が「物価の差」の分
    nom = {}
    for b in ("B", "N"):
        st_, en_, arr_ = to_array(series(get_csv(f"WS_EER/M.N.{b}.JP"), "REF_AREA"), 10)
        nom[b] = {"start": st_, "JP": arr_["JP"]}

    fx = series(get_csv("WS_XRU/M.JP.JPY.A", SMALL_START), "REF_AREA")["JP"]
    cpi = series(get_csv("WS_LONG_CPI/M.JP+US.628", SMALL_START), "REF_AREA")

    def small(d):
        s = mi(SMALL_START)
        ps = [mi(p) for p, v in d.items() if v is not None]
        e = max(ps)
        return [None if d.get(mp(i)) is None else round(d[mp(i)], 3) for i in range(s, e + 1)]

    old_for_causes = None
    if os.path.exists(OUT):
        with open(OUT, encoding="utf-8") as f:
            old_for_causes = json.load(f)
    cause = causes(old_for_causes)

    # ---- 確かめ（おかしければ書き換えない） ----
    problems = []
    if len(eer["B"]) < 60:
        problems.append(f"64か国版が {len(eer['B'])} しかない")
    if len(eer["N"]) < 25:
        problems.append(f"27か国版が {len(eer['N'])} しかない")
    for b in ("B", "N"):
        if "JP" not in eer[b] or "US" not in eer[b]:
            problems.append(f"{b} に日本かアメリカが無い")
    if "JP" not in cpi or "US" not in cpi:
        problems.append("物価が日本・アメリカそろっていない")
    old = None
    if os.path.exists(OUT):
        with open(OUT, encoding="utf-8") as f:
            old = json.load(f)
        for b in ("B", "N"):
            if mi(latest[b]) < mi(old["latest"][b]):
                problems.append(f"{b} の最新月 {latest[b]} が前回 {old['latest'][b]} より古い")
    if problems:
        raise SystemExit("取り直しを中止: " + " / ".join(problems))

    with open(META, encoding="utf-8") as f:
        meta = json.load(f)
    names = dict(meta["names"])
    for c in set(eer["B"]) | set(eer["N"]):
        names.setdefault(c, c)  # 新しい国が増えたら、まずは記号のまま出す

    data = {
        "source": "BIS (stats.bis.org) WS_EER / WS_XRU / WS_LONG_CPI",
        "latest": latest,
        "start": start,
        "B": eer["B"],
        "N": eer["N"],
        "names": names,
        "cur": meta["cur"],
        "nom": nom,
        "fx": {"start": SMALL_START, "JP": small(fx)},
        "cpi": {"start": SMALL_START, "JP": small(cpi["JP"]), "US": small(cpi["US"])},
        "causes": cause,
    }
    # 中身が変わっていなければ、取得日も書き換えない（毎週むだな更新を残さない）
    if old:
        same = {k: v for k, v in old.items() if k != "fetched"} == data
        if same:
            print("変化なし")
            return
    data["fetched"] = datetime.now(timezone.utc).strftime("%Y-%m-%d")
    with open(OUT, "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False, separators=(",", ":"))
    print(f"更新: 64か国版 {len(eer['B'])}（最新 {latest['B']}）、27か国版 {len(eer['N'])}（最新 {latest['N']}）")


if __name__ == "__main__":
    main()
