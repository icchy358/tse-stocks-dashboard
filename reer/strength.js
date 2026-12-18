/* 世界通貨強弱ランキング（毎日の強弱）
 * strength_rates.json（50通貨の毎日のレート）から、どの日・どの期間のランキングもその場で計算する。
 * 指標の決め方：通貨Xの強さ ＝ ほかの通貨すべてに対する上がり下がり（対数）の平均。
 *   対数で計算するので、ドルで測ってもユーロで測っても同じ順位になり、全通貨の合計は0になる。
 * もとの作り：合同会社CLC 作業場の fetch_currency_strength.py v1.3（同じ計算をページの中で行う）。
 */
(function () {
'use strict';
const PERIODS = [['1W', '1週間', 7], ['1M', '1か月', 30], ['3M', '3か月', 91], ['6M', '6か月', 182], ['YTD', '年初来', null], ['1Y', '1年', 365], ['2Y', '2年', 730], ['3Y', '3年', 1095], ['4Y', '4年', 1461]];
const SPAN_MAX = 1461; // 基準日として選べる範囲（約4年）。4年の期間を4年分見るには、レートは約8年分いる
const DAY = 864e5;
const FEW = 40; // これより通貨が少ない日は、ECB など（約30通貨）のレートしか無い日を使っている
const CAPI_START = '2024-03-02'; // これより前の日は、約30〜35通貨のレートしか無い
const iso = t => new Date(t).toISOString().slice(0, 10);
const addDays = (ds, k) => iso(Date.parse(ds + 'T00:00:00Z') + k * DAY);

/* ---------- 計算（画面を使わない部分。node でも動く） ---------- */
function scores(r0, r1) {
  // r0, r1：各通貨の「1米ドル＝何通貨」（無い通貨は null）。戻り値：各通貨の強さ（%）、無い通貨は null
  const n = r0.length, rr = new Array(n).fill(null);
  let tot = 0, cnt = 0;
  for (let i = 0; i < n; i++) {
    const a = r0[i], b = r1[i];
    if (a > 0 && b > 0 && isFinite(a) && isFinite(b)) { rr[i] = Math.log(a) - Math.log(b); tot += rr[i]; cnt++; }
  }
  if (cnt < 2) return null;
  return rr.map(x => x == null ? null : Math.round((Math.exp(x - (tot - x) / (cnt - 1)) - 1) * 1e5) / 1e3);
}
function build(R) {
  const C = R.currencies;
  const real = Object.keys(R.days).filter(d => R.days[d]).sort();
  const map = new Map(real.map(d => [d, R.days[d]]));
  const onOrBefore = ds => { for (let i = 0; i <= 10; i++) { const d = addDays(ds, -i); if (map.has(d)) return d; } return null; };
  const last = real[real.length - 1];
  const dates = real.filter(d => d >= addDays(last, -SPAN_MAX));
  const periods = {};
  for (const [k, label, days] of PERIODS) {
    const start = [];
    periods[k] = {label, start, pct: dates.map(d => {
      const s = onOrBefore(days == null ? d.slice(0, 4) + '-01-01' : addDays(d, -days));
      start.push(s);
      if (!s || s >= d) return null;
      return scores(map.get(s), map.get(d));
    })};
  }
  // 1日の動き（前の営業日からの強さの変化）。読み解きの見積もりに過去1年分がいるので、レートのある全部の日で計算する
  const cnt = r => r.reduce((a, x) => a + (x > 0 ? 1 : 0), 0);
  const D = real.map((d, k) => k ? scores(map.get(real[k - 1]), map.get(d)) : null);
  // いつもの取り先と予備の取り先（ECB など）が切り替わった日：取った時刻がずれるので、動きが大きく出ることがある
  const mix = real.map((d, k) => k > 0 && d >= CAPI_START && (cnt(map.get(real[k - 1])) >= FEW) !== (cnt(map.get(d)) >= FEW));
  return {currencies: C, meta: R.meta, dates, periods, latest: last, all: real, D, mix, pos: new Map(real.map((d, k) => [d, k]))};
}
const rankOf = (row, i) => { if (!row || row[i] == null) return null; let r = 1; for (const x of row) if (x != null && x > row[i]) r++; return r; };
const sizeOf = row => row ? row.reduce((a, x) => a + (x != null ? 1 : 0), 0) : 0;
function diagnose(row, fi, ri) {
  const tr = rankOf(row, fi), rr = rankOf(row, ri), n = sizeOf(row);
  if (tr == null || rr == null || n < 2) return null;
  const tp = (tr - 1) / (n - 1), rp = (rr - 1) / (n - 1);
  let v = tp >= 0.6 && rp <= 0.25 ? 'mixed' : tp >= 0.6 ? 'own' : tp <= 0.4 ? 'strong' : 'mid';
  // 強さ（対数）の差は、2通貨の実際の対数の動きの n/(n-1) 倍になっている。(n-1)/n を掛けて戻してから % にする
  const vs = (Math.exp((Math.log(1 + row[fi] / 100) - Math.log(1 + row[ri] / 100)) * (n - 1) / n) - 1) * 100;
  return {v, tr, rr, n, pct: row[fi], ref: row[ri], vs};
}

/* ---------- 1日の動きの読み解き ---------- */
// 1日の動き（強さの変化）を「ドルにつられた分」「市場の空気の分」（あれば「米国の金利」「原油」の分）「同じ地域でそろった分」「その国だけの分」に分ける。
// 分け方は、過去1年（約250営業日）に、その通貨がそれぞれとどれだけ一緒に動いたか（最小二乗法）から見積もった目安で、原因を確かめたものではない。
const AREAS = [['欧州', 'EUR GBP CHF SEK NOK ISK PLN CZK HUF RON'], ['アジア・太平洋', 'JPY CNY KRW TWD SGD THB MYR IDR PHP INR VND PKR BDT AUD NZD'],
  ['米州', 'USD CAD MXN BRL CLP COP PEN ARS'], ['中東・アフリカなど', 'ILS TRY KWD EGP NGN MAD ZAR RUB UAH KZT']];
// 市場の空気：資源国・新興国などの通貨の平均 − 円・スイスフランの平均。不安が強い日はマイナス、リスクを取る日はプラスになりやすい
const RISK_ON = 'AUD NZD CAD NOK SEK ZAR MXN BRL CLP COP KRW PLN HUF'.split(' '), SAFE = ['JPY', 'CHF'];
const AW = 250, ACAP = 3, AMIN = 60; // 見積もりに使う日数・1日にこれ（%）より大きく動いた日は外す・見積もりに要る最少の日数
function solve(A, b) { // 小さな連立方程式（ガウスの消去法）
  const n = b.length, M = A.map((r, i) => [...r, b[i]]);
  for (let c = 0; c < n; c++) {
    let p = c; for (let r = c + 1; r < n; r++) if (Math.abs(M[r][c]) > Math.abs(M[p][c])) p = r;
    if (Math.abs(M[p][c]) < 1e-12) return null;
    [M[c], M[p]] = [M[p], M[c]];
    for (let r = 0; r < n; r++) if (r !== c) { const f = M[r][c] / M[c][c]; for (let q = c; q <= n; q++) M[r][q] -= f * M[c][q]; }
  }
  return M.map((r, i) => r[n] / r[i]);
}
function ols(X, y) { // 切片なしの最小二乗法。X：日ごとの説明の値の並び
  const p = X.length ? X[0].length : 0; if (!p) return null;
  const A = Array.from({length: p}, () => new Array(p).fill(0)), b = new Array(p).fill(0); let m = 0;
  for (let k = 0; k < y.length; k++) { const x = X[k]; if (!x) continue; m++; for (let a = 0; a < p; a++) { b[a] += x[a] * y[k]; for (let c = 0; c < p; c++) A[a][c] += x[a] * x[c]; } }
  return m >= AMIN ? solve(A, b) : null;
}
// M（なくてもよい）：{名前: {v: S.all にそろえた日ごとの値, cap: これより大きい日は見積もりから外す}}
function analyzer(S, M) {
  const C = S.currencies, n = C.length, ix = c => C.indexOf(c), U = ix('USD'), D = S.D;
  const peg = C.map(c => S.meta[c] && S.meta[c].peg ? ix(S.meta[c].peg) : -1);
  const area = new Array(n).fill(-1); AREAS.forEach(([, s], a) => s.split(' ').forEach(c => { if (ix(c) >= 0) area[ix(c)] = a; }));
  const on = RISK_ON.map(ix).filter(i => i >= 0), safe = SAFE.map(ix).filter(i => i >= 0);
  const MK = M ? Object.keys(M) : [];
  const risk = (row, j) => { let a = 0, na = 0, b = 0, nb = 0;
    for (const k of on) if (k !== j && row[k] != null) { a += row[k]; na++; }
    for (const k of safe) if (k !== j && row[k] != null) { b += row[k]; nb++; }
    return na && nb ? a / na - b / nb : null; };
  const okv = v => v != null && Math.abs(v) <= ACAP;
  const cache = new Map();
  function at(t) {
    if (cache.has(t)) return cache.get(t);
    const row = D[t]; if (!row) return null;
    const ks = []; for (let k = Math.max(1, t - AW); k < t; k++) if (D[k] && !S.mix[k]) ks.push(k);
    const mk = MK.filter(m => M[m].v[t] != null);
    const fac = (k, j) => { // その日の説明の値（そろわない日は null）。見積もりに使う日は、大きすぎる値の日も外す
      const cap = k !== t, f = [], ok = (v, c) => v != null && (!cap || Math.abs(v) <= c);
      if (j !== U) { if (!ok(D[k][U], ACAP)) return null; f.push(D[k][U]); }
      const r = risk(D[k], j); if (!ok(r, ACAP)) return null; f.push(r);
      for (const m of mk) { const v = M[m].v[k]; if (!ok(v, M[m].cap)) return null; f.push(v); }
      return f; };
    const keys = j => [...(j !== U ? ['usd'] : []), 'risk', ...mk];
    const B = C.map((c, j) => peg[j] >= 0 ? null : (() => { const X = [], y = []; for (const k of ks) { if (!okv(D[k][j])) continue; const f = fac(k, j); if (f) { X.push(f); y.push(D[k][j]); } } return ols(X, y); })());
    const e1 = (k, j) => { const s = D[k][j]; if (s == null) return null; if (!B[j]) return s; const f = fac(k, j); return f ? s - f.reduce((a, v, q) => a + v * B[j][q], 0) : null; };
    const E = new Map(), AS = new Map();
    for (const k of [...ks, t]) { const e = C.map((c, j) => peg[j] >= 0 ? null : e1(k, j)), sm = AREAS.map(() => [0, 0]);
      e.forEach((v, j) => { if (okv(v) && area[j] >= 0) { sm[area[j]][0] += v; sm[area[j]][1]++; } }); E.set(k, e); AS.set(k, sm); }
    const regF = (k, j) => { if (area[j] < 0) return null; const [s0, m0] = AS.get(k)[area[j]], e = E.get(k)[j], inc = okv(e); const m = m0 - (inc ? 1 : 0); return m >= 2 ? (s0 - (inc ? e : 0)) / m : null; };
    const histBig = (vals, v) => vals.length >= AMIN ? vals.filter(x => x >= Math.abs(v)).length / vals.length : null;
    const rows = C.map((c, j) => {
      const s = row[j]; if (s == null) return null;
      const big = histBig(ks.map(k => D[k][j]).filter(v => v != null).map(Math.abs), s);
      let st = 0; if (s !== 0) for (let k = t; k > 0 && D[k] && D[k][j] != null && Math.sign(D[k][j]) === Math.sign(s); k--) st++;
      const out = {i: j, s, big, streak: st, peg: peg[j], parts: null, top: null};
      if (peg[j] >= 0) { out.top = 'peg'; return out; }
      const f = B[j] ? fac(t, j) : null;
      if (!f) { out.top = 'none'; return out; }
      const parts = {}; keys(j).forEach((nm, q) => { parts[nm] = f[q] * B[j][q]; });
      const bG = ols(...(() => { const X = [], y = []; for (const k of ks) { const g = regF(k, j), e = E.get(k)[j]; if (okv(g) && okv(e)) { X.push([g]); y.push(e); } } return [X, y]; })());
      const g = regF(t, j); parts.area = bG && g != null ? bG[0] * g : 0;
      parts.own = s - Object.values(parts).reduce((a, v) => a + v, 0);
      out.parts = parts;
      if (big != null && big > 0.5) out.top = 'small';
      else { let best = null; for (const [nm, v] of Object.entries(parts)) if (Math.sign(v) === Math.sign(s) && (best == null || Math.abs(v) > Math.abs(parts[best]))) best = nm; out.top = best || 'own'; }
      return out;
    });
    const rAll = risk(row, -1);
    const areas = AREAS.map(([name], a) => { const m = rows.filter(r => r && r.peg < 0 && area[r.i] === a);
      if (m.length < 3) return {name, n: m.length, avg: null};
      const avg = m.reduce((x, r) => x + r.s, 0) / m.length, avgAt = k => { const v = C.map((c, j) => j).filter(j => peg[j] < 0 && area[j] === a && D[k][j] != null).map(j => D[k][j]); return v.length >= 3 ? Math.abs(v.reduce((x, y) => x + y, 0) / v.length) : null; };
      return {name, n: m.length, avg, up: m.filter(r => r.s > 0).length, dn: m.filter(r => r.s < 0).length, big: histBig(ks.map(avgAt).filter(v => v != null), avg)}; });
    const res = {t, date: S.all[t], prev: S.all[t - 1], mix: !!S.mix[t], n: rows.filter(Boolean).length, mk, rows, areas,
      risk: rAll, riskBig: rAll == null ? null : histBig(ks.map(k => risk(D[k], -1)).filter(v => v != null).map(Math.abs), rAll)};
    cache.set(t, res); return res;
  }
  return {at, area, AREAS};
}
/* 要因をニュースで調べる通貨を選ぶ（fetch_reasons.js が使う。数がそのまま費用になる）。
 * 過去1年の1日の動きで上位30%の大きさだった通貨を、めずらしい順に最大 PICK_MAX 通貨。円とドルは毎日加える（最大10通貨）。
 * ドル・ユーロに固定の通貨と、取り先が切り替わった日（動きが時刻のずれで出る）は調べない。 */
const PICK_MAX = 8, PICK_BIG = 0.3, PICK_MUST = ['JPY', 'USD'];
function pickTargets(S, a) {
  if (!a || a.mix) return [];
  const rows = a.rows.filter(r => r && r.peg < 0 && r.big != null);
  const out = rows.filter(r => r.big <= PICK_BIG && !PICK_MUST.includes(S.currencies[r.i])).sort((x, y) => x.big - y.big || Math.abs(y.s) - Math.abs(x.s)).slice(0, PICK_MAX);
  for (const c of PICK_MUST) { const r = rows.find(x => S.currencies[x.i] === c); if (r) out.push(r); }
  return out.map(r => ({code: S.currencies[r.i], i: r.i, s: r.s, big: r.big, top: r.top, parts: r.parts}));
}
if (typeof module !== 'undefined') { module.exports = {scores, build, rankOf, sizeOf, diagnose, PERIODS, analyzer, pickTargets}; return; }

/* ---------- 画面 ---------- */
const $ = id => document.getElementById(id);
const esc = s => String(s).replace(/[&<>"']/g, c => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'}[c]));
const fmt = v => v == null || !isFinite(v) ? '–' : (v > 0 ? '+' : '') + v.toFixed(2) + '%';
const jd = ds => { const [y, m, d] = ds.split('-').map(Number); return `${y}年${m}月${d}日`; };
const WD = ['日', '月', '火', '水', '木', '金', '土'];
const md = ds => `${+ds.slice(5, 7)}/${+ds.slice(8)}(${WD[new Date(ds + 'T00:00:00Z').getUTCDay()]})`;
// FI：見る通貨、RI：比べる相手（はじめは円とドル）。EX：ランキングのボタンでチャートに足した通貨
let pegOn = false, pmHover = null, PM = null;
let S = null, FI = -1, RI = -1, JI = -1, UI = -1, EX = [], showM = true, showR = true, period = '1M', di = 0, gran = 'day', cols = 5, hoverI = null;
const MAXLINES = 6, EXCOL = ['--s3', '--s4', '--s5', '--s6', '--s7', '--s8'];
const rowAt = (k, i) => S.periods[k].pct[i];
// 円だけは「円」と短く呼ぶ（もとの文と同じ）
const sn = i => S.currencies[i] === 'JPY' ? '円' : S.meta[S.currencies[i]].name;
const isDefault = () => FI === JI && RI === UI;
function lines() {
  // チャートに描く線：見る通貨・比べる相手・足した通貨
  // 見る通貨・比べる相手の線も×で外せる（showM / showR）。外しても上の見立ては2通貨のまま
  const out = [];
  if (showM) out.push({i: FI, col: '--s1', w: 2.8, role: '見る通貨', key: 'm'});
  if (showR) out.push({i: RI, col: '--s2', w: 2, dash: '5 3', role: '比べる相手', key: 'r'});
  EX.forEach((i, k) => out.push({i, col: EXCOL[k % EXCOL.length], w: 1.8}));
  return out;
}
const colOf = i => { const L = lines().find(l => l.i === i); return L ? `var(${L.col})` : null; };

function headText(v) {
  if (isDefault()) return {own: '円だけが売られている（円の独歩安）', mixed: '円安だが、ドル高の分が大きい', strong: '円は強い側にある', mid: '円は真ん中あたり'}[v];
  const X = sn(FI), Y = sn(RI);
  return {own: `${X}だけが売られている（${X}の独歩安）`, mixed: `${X}は弱いが、${Y}が強い分が大きい`, strong: `${X}は強い側にある`, mid: `${X}は真ん中あたり`}[v];
}
function ahead(d, k) {
  const short = k === '1W';
  const t = {
    own: '理由は日本側（金利の低さ・日本から出ていくお金）。ドルの物だけでなく輸入品が幅広く値上がりしやすく、動きが続けば電気・ガスは2〜5か月後、パン・麺は半年ごと、食料品全体は1〜2年で値札に届く。日本だけの問題なので、政府の介入や日銀の利上げの理由にもなる。',
    mixed: '円も弱いが、ドル自身が強い分が大きい。ほかの通貨もドルに対して下がっているので、日本だけが不利になっているわけではない。ドルで値段が決まる原油・小麦には効く。アメリカの金利などが変わると向きも変わる。',
    strong: '輸入品の値上がりは和らぐ方向。外国に売る会社の利益は減る方向で、外国の株・投資信託は円で見ると目減りする。急に円高になったときは、株の急落と重なることがある（2024年8月5日の例）。',
    mid: '円そのものの事情は目立たない。値札や会社の利益への影響は、ドルなど相手の通貨の動きしだい。'
  }[d.v];
  return t + (short ? '　※1週間だけの動きは、電気（3か月の平均）や小麦（6か月の平均）の値段にはならされて届きにくい。' : '');
}
function verdict() {
  const row = rowAt(period, di), d = diagnose(row, FI, RI), lab = S.periods[period].label;
  if (!d) { $('sxHead').textContent = `${lab}：この日は計算できません（期間の始めと基準日が同じ日など。どちらかの通貨のデータが無い日も計算できません）`; $('sxExp').textContent = ''; $('sxAhead').textContent = ''; $('sxAhead').hidden = true; $('sxGrid').innerHTML = ''; return; }
  const X = sn(FI), Y = sn(RI);
  $('sxHead').textContent = `${lab}で見ると：${headText(d.v)}`;
  const pair = isDefault() ? 'ニュースで見る「対ドル」の動き' : `${X}の「対${Y}」の動き`;
  $('sxExp').innerHTML = `${pair}は <b class="num">${fmt(d.vs)}</b>。${d.n}通貨と比べた${esc(X)}の強さは <b class="num">${fmt(d.pct)}</b> で ${d.n}通貨中 <b class="num">${d.tr}位</b>。${esc(Y)}は <b class="num">${d.rr}位</b>（${fmt(d.ref)}）。`;
  const ah = $('sxAhead'); ah.hidden = false;
  if (isDefault()) ah.innerHTML = `<b>その先に起きやすいこと</b>${esc(ahead(d, period))}`;
  else ah.innerHTML = `<b>見分け方</b>${esc(X)}が下から4割に入っていて、${esc(Y)}が上位4分の1なら「${esc(Y)}が強い分が大きい」、それ以外の下位は「${esc(X)}だけが売られている」と見ます。暮らしへの影響（「その先に起きやすいこと」）の説明は、円とドルのときだけ出します。`;
  $('sxGrid').innerHTML = [[`${X}の順位`, `${d.tr} / ${d.n}`], [`${X}の強さ`, fmt(d.pct)], [`${Y}の順位`, `${d.rr} / ${d.n}`], [`対${Y}だけで見ると`, fmt(d.vs)]]
    .map(([k, v]) => `<div class="sxc"><div class="k">${esc(k)}</div><div class="v num">${v}</div></div>`).join('');
}
function deltas() {
  $('sxDeltaHead').textContent = `${sn(FI)}の順位はどう動いたか`;
  const cur = rankOf(rowAt(period, di), FI);
  $('sxDelta').innerHTML = [['前の営業日と比べて', 1], ['1週間前と比べて', 5], ['1か月前と比べて', 21], ['3か月前と比べて', 63]].map(([l, b]) => {
    const j = di - b, past = j >= 0 ? rankOf(rowAt(period, j), FI) : null;
    if (past == null || cur == null) return `<div class="sxc"><div class="k">${l}</div><div class="v">–</div><div class="n">データの範囲外</div></div>`;
    const df = past - cur, cls = df > 0 ? 'up' : df < 0 ? 'dn' : '';
    return `<div class="sxc"><div class="k">${l}</div><div class="v ${cls}">${df === 0 ? '変わらず' : (df > 0 ? '▲ ' : '▼ ') + Math.abs(df)}</div><div class="n">${past}位 → ${cur}位</div></div>`;
  }).join('');
}
function legend() {
  const L = lines(), nm = L.map(l => sn(l.i));
  $('sxChartHead').textContent = !L.length ? '順位の動き（上ほど強い）' : (nm.length > 2 ? `${nm[0]}・${nm[1]}ほか${nm.length - 2}通貨` : nm.join('と')) + 'の順位の動き（上ほど強い）';
  const chip = (i, col, dash, role, key, on) => {
    const style = `border-top:3px ${dash ? 'dashed' : 'solid'} var(${col})`;
    const btn = !on ? `<button type="button" data-show="${key}" aria-label="${esc(sn(i))}をチャートに戻す" title="チャートに戻す">＋</button>`
      : key ? `<button type="button" data-hide="${key}" aria-label="${esc(sn(i))}を消す" title="チャートから消す">×</button>`
      : `<button type="button" data-rm="${i}" aria-label="${esc(sn(i))}を消す" title="チャートから消す">×</button>`;
    return `<span class="k${on ? '' : ' off'}"><i style="${style}"></i>${esc(sn(i))}${role ? `<small>${role}</small>` : ''}${btn}</span>`;
  };
  $('sxLeg').innerHTML = chip(FI, '--s1', false, '見る通貨', 'm', showM) + chip(RI, '--s2', true, '比べる相手', 'r', showR) +
    EX.map((i, k) => chip(i, EXCOL[k % EXCOL.length], false, '', '', true)).join('') +
    '<span>縦の点線が基準日。線の上にマウスを置くと、その日の順位が出ます</span>';
}
// チャートの下の「選んだ通貨の比べ表」：チャートに出している通貨の数字を並べる。チャートにマウスを置いた日に切り替わる
function cmp() {
  const box = $('sxCmp'); if (!box) return;
  const L = lines(), i0 = hoverI != null ? hoverI : di, row = rowAt(period, i0);
  if (!L.length) { box.innerHTML = ''; return; }
  if (!row) { box.innerHTML = `<p class="note">${jd(S.dates[i0])}は、${S.periods[period].label}の順位を計算できません。</p>`; return; }
  const n = sizeOf(row), M = sn(FI);
  const mv = (back, i) => { const j = i0 - back; if (j < 0) return '<span class="sub">–</span>'; const r0 = rankOf(rowAt(period, j), i), r1 = rankOf(row, i); if (r0 == null || r1 == null) return '<span class="sub">–</span>'; const df = r0 - r1; return df === 0 ? '<span class="sub">→</span>' : `<span class="${df > 0 ? 'up' : 'dn'}">${df > 0 ? '▲' : '▼'}${Math.abs(df)}</span>`; };
  const rs = L.map(l => ({l, r: rankOf(row, l.i), v: row[l.i]})).sort((a, b) => (a.r ?? 999) - (b.r ?? 999));
  const body = rs.map(({l, r, v}) => {
    const vs = l.i === FI || v == null || row[FI] == null ? '<span class="sub">–</span>' : (q => `<span class="${q < 0 ? 'neg' : ''}">${fmt(q)}</span>`)(pairPct(v, row[FI], n));
    const sw = `<i style="border-top:3px ${l.dash ? 'dashed' : 'solid'} var(${l.col})"></i>`;
    const tag = l.role ? `<small>${l.role}</small>` : '';
    const rm = l.key ? `<button type="button" class="x" data-hide="${l.key}" title="チャートから消す" aria-label="${esc(sn(l.i))}を消す">×</button>` : `<button type="button" class="x" data-rm="${l.i}" title="チャートから消す" aria-label="${esc(sn(l.i))}を消す">×</button>`;
    return `<tr class="${l.i === FI ? 'me' : ''}"><td class="nm">${sw}<button type="button" class="sxnm" data-main="${l.i}" title="${esc(sn(l.i))}を「見る通貨」にする"><b>${S.currencies[l.i]}</b> ${esc(sn(l.i))}</button>${tag}</td><td>${r == null ? '–' : r + '位'}</td><td class="${v != null && v < 0 ? 'neg' : ''}">${fmt(v)}</td><td>${mv(5, l.i)}</td><td>${mv(21, l.i)}</td><td>${vs}</td><td>${rm}</td></tr>`;
  }).join('');
  box.innerHTML = `<div class="hd"><b>選んだ通貨の比べ表</b><span>${jd(S.dates[i0])}・${S.periods[period].label}の上がり下がり${hoverI != null && hoverI !== di ? '（マウスを置いた日）' : '（基準日）'}</span></div>` +
    `<div class="tw"><table><thead><tr><th>通貨</th><th>順位</th><th>強さ</th><th>1週間前から</th><th>1か月前から</th><th title="${esc(M)}で見たときの、その通貨の値段の動き">対${esc(M)}</th><th></th></tr></thead><tbody>${body}</tbody></table></div>` +
    `<p class="sub">順位は${n}通貨中。「対${esc(M)}」は、その通貨の値段が${esc(M)}で見てどれだけ動いたか（＋なら${esc(M)}に対して高くなった）。通貨の名前を押すと「見る通貨」になります。</p>`;
}
// チャートの横幅：1年までの期間は1年分、2〜4年の期間はその長さ分。基準日がそれより前なら、基準日まで広げる
const spanDays = () => { const p = PERIODS.find(x => x[0] === period); return Math.max(365, p && p[2] ? p[2] : 0); };
function win() {
  const N = S.dates.length;
  let w0 = Math.max(0, idxOnOrBefore(addDays(S.dates[N - 1], -spanDays())));
  if (di < w0) w0 = di;
  return {w0, N};
}
// 通貨が少ない理由：期間の始めが2024年3月より前（old）か、予備の取り先で埋めた日（fallback。例：2026-12-03）を使っている
const fewWhy = i => { const s = S.periods[period].start[i]; return s && s < CAPI_START ? 'old' : 'fallback'; };
function chart() {
  cmp();
  const box = $('sxFig'), W = box.clientWidth, H = box.clientHeight;
  if (!W) return;
  const mL = 52, mR = 12, mT = 12, mB = 28, {w0, N} = win(), M = N - 1 - w0;
  // 各日の「比べた通貨の数」。2024年3月より前のレートを使う日は約30通貨になる
  let nMin = Infinity, nMax = 0, fewOld = 0, fewFb = 0, oldMin = Infinity, oldMax = 0;
  for (let i = w0; i < N; i++) {
    const n = sizeOf(rowAt(period, i)); if (!n) continue;
    nMin = Math.min(nMin, n); nMax = Math.max(nMax, n);
    if (n < FEW) { if (fewWhy(i) === 'old') { fewOld++; oldMin = Math.min(oldMin, n); oldMax = Math.max(oldMax, n); } else fewFb++; }
  }
  const mixed = nMax > 0 && nMin !== nMax;
  const bn = $('sxBasket');
  if (bn) bn.textContent = (fewOld ? `この期間の${fewOld + fewFb === N - w0 ? 'すべて' : '一部'}は、2024年3月より前の為替レートを使います。その時期は ECB（欧州中央銀行）などの約30〜35通貨分しかレートが無いため、その部分は${oldMin === oldMax ? oldMin : oldMin + '〜' + oldMax}通貨の中での順位になります。カザフスタンテンゲ・ベトナムドン・中東の通貨など、その時期のレートが無い通貨は、その部分の線が途切れます。` : '') +
    (fewFb ? `いつもの取り先から取れず、予備の取り先（ECB など・約30通貨）で埋めた日を使う部分が${fewFb}日分あり、その日は少ない通貨の中での順位です。` : '') +
    (mixed ? '線の高さは「その日に比べた通貨の中での位置」です。' : '');
  const pts = c => { const out = []; for (let i = w0; i < N; i++) { const row = rowAt(period, i), r = rankOf(row, c); out.push(r == null ? null : {i, r, n: sizeOf(row)}); } return out; };
  const L = lines().map(l => Object.assign({}, l, {p: pts(l.i)}));
  const all = L.flatMap(l => l.p.filter(Boolean));
  if (all.length < 2) { box.innerHTML = `<p class="note" style="padding:24px 8px">${L.length ? 'この期間は順位を計算できません。' : 'チャートに出す通貨がありません。凡例の「＋」か、ランキングの「＋ 表示」で足してください。'}</p>`; return; }
  const x = i => mL + (W - mL - mR) * (i - w0) / Math.max(1, M);
  // 高さは「その日の通貨の数の中での位置」。通貨の数がいつも同じなら、これまでどおり順位そのもの
  const yf = f => mT + (H - mT - mB) * f, y = p => yf((p.r - 1) / Math.max(1, p.n - 1));
  const path = arr => { let d = '', pen = false; for (const q of arr) { if (!q) { pen = false; continue; } d += `${pen ? 'L' : 'M'}${x(q.i).toFixed(1)},${y(q).toFixed(1)}`; pen = true; } return d; };
  const gl = mixed ? [[0, '1位'], [.5, '真ん中'], [1, '最下位']] : [1, Math.round(nMax / 2), nMax].map(r => [(r - 1) / Math.max(1, nMax - 1), r + '位']);
  const grid = gl.map(([f, t]) => `<line x1="${mL}" y1="${yf(f)}" x2="${W - mR}" y2="${yf(f)}" stroke="var(--rule)"/><text x="${mL - 8}" y="${yf(f) + 4}" text-anchor="end" font-size="12" fill="var(--sub)">${t}</text>`).join('');
  const ticks = [w0, Math.floor((w0 + N - 1) / 2), N - 1].map((i, k) => `<text x="${x(i)}" y="${H - 8}" text-anchor="${['start', 'middle', 'end'][k]}" font-size="12" fill="var(--sub)">${jd(S.dates[i])}</text>`).join('');
  // 足した線を先に、見る通貨を一番上に描く
  const order = L.filter(l => !l.key).concat(L.filter(l => l.key === 'r'), L.filter(l => l.key === 'm'));
  const paths = order.map(l => `<path d="${path(l.p)}" fill="none" stroke="var(${l.col})" stroke-width="${l.w}" stroke-linejoin="round"${l.dash ? ` stroke-dasharray="${l.dash}"` : ''}/>`).join('');
  const dots = order.map(l => { const h = l.p[di - w0]; return h ? `<circle cx="${x(h.i)}" cy="${y(h)}" r="${l.role === '見る通貨' ? 5 : 3.5}" fill="var(${l.col})"/>` : ''; }).join('');
  const hv = hoverI != null && hoverI >= w0 ? `<line x1="${x(hoverI)}" y1="${mT}" x2="${x(hoverI)}" y2="${H - mB}" stroke="var(--sub)" stroke-width="1"/>` : '';
  box.innerHTML = `<svg viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="${esc(lines().map(l => sn(l.i)).join('・'))}の順位の動き">${grid}${ticks}${paths}` +
    `<line x1="${x(di)}" y1="${mT}" x2="${x(di)}" y2="${H - mB}" stroke="var(--ink)" stroke-dasharray="3 3"/>${hv}${dots}</svg><div class="tip" id="sxTip"></div>`;
  const tip = $('sxTip');
  if (hoverI != null && hoverI >= w0) {
    const row = rowAt(period, hoverI), n = sizeOf(row);
    const rs = L.map(l => ({l, r: rankOf(row, l.i), v: row ? row[l.i] : null})).sort((a, b) => (a.r ?? 999) - (b.r ?? 999));
    tip.innerHTML = `<div><b style="margin:0;padding:0">${jd(S.dates[hoverI])}</b>${n && n < FEW ? `<span style="color:var(--sub);font-size:12px">　${n}通貨で比較</span>` : ''}</div>` + rs.map(o => `<div class="r"><i style="background:var(${o.l.col})"></i>${esc(sn(o.l.i))}<b>${o.r == null ? 'データなし' : o.r + '位'}　${fmt(o.v)}</b></div>`).join('') + '<div style="color:var(--sub);font-size:12px;margin-top:4px">押すと、この日を基準日にします</div>';
    tip.style.display = 'block';
    const tx = x(hoverI), tw = tip.offsetWidth;
    tip.style.left = (tx + 14 + tw > W ? tx - 14 - tw : tx + 14) + 'px'; tip.style.top = mT + 'px';
  }
}
function idxFromEvent(e) {
  const box = $('sxFig'), r = box.getBoundingClientRect(), W = box.clientWidth, mL = 52, mR = 12, {w0, N} = win();
  const i = w0 + Math.round((e.clientX - r.left - mL) / (W - mL - mR) * (N - 1 - w0));
  return Math.max(w0, Math.min(N - 1, i));
}
function idxOnOrBefore(ds) { let lo = 0, hi = S.dates.length - 1, a = -1; while (lo <= hi) { const m = (lo + hi) >> 1; if (S.dates[m] <= ds) { a = m; lo = m + 1; } else hi = m - 1; } return a; }
function monthsBack(ds, k) { const b = new Date(ds + 'T00:00:00Z'), t = new Date(Date.UTC(b.getUTCFullYear(), b.getUTCMonth() - k, 1)); const last = new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth() + 1, 0)).getUTCDate(); t.setUTCDate(Math.min(b.getUTCDate(), last)); return iso(t); }
function colIdx() {
  const out = [], base = S.dates[di];
  for (let k = 0; k < cols; k++) {
    const i = gran === 'day' ? di - k : idxOnOrBefore(gran === 'week' ? addDays(base, -7 * k) : monthsBack(base, k));
    if (i < 0) break;
    if (out.length && out[out.length - 1] === i) continue;
    out.push(i);
  }
  return out;
}
const rowCls = i => i === FI ? 'me' : i === RI ? 'ref' : '';
function nameCell(c, i) {
  const m = S.meta[c], peg = m.peg ? `<span class="peg">固定：${esc(m.peg)}</span>` : '';
  return `<button type="button" class="sxnm" data-main="${i}" title="${esc(m.name)}を「見る通貨」にする"><b>${c}</b> ${esc(m.name)}</button>${peg}`;
}
function toggleCell(i) {
  if (i === FI || i === RI) {
    const m = i === FI, on = m ? showM : showR, c = m ? 'var(--s1)' : 'var(--s2)';
    return `<button type="button" class="sxtg" data-${on ? 'hide' : 'show'}="${m ? 'm' : 'r'}" aria-pressed="${on}" style="--c:${on ? c : 'var(--rule)'}" title="${m ? '見る通貨' : '比べる相手'}の線を${on ? '消す' : '戻す'}">${on ? '<i></i>' : '＋ '}${m ? '見る通貨' : '比べる相手'}</button>`;
  }
  const on = EX.includes(i), c = on ? colOf(i) : 'var(--rule)';
  return `<button type="button" class="sxtg" data-tg="${i}" aria-pressed="${on}" style="--c:${c}">${on ? '<i></i>表示中' : '＋ 表示'}</button>`;
}
function matrix() {
  const cs = colIdx();
  if (!cs.length) { $('sxMxHead').innerHTML = ''; $('sxMxBody').innerHTML = ''; return; }
  const g = {day: '営業日', week: '1週間', month: '1か月'}[gran];
  $('sxMxNote').textContent = `${S.periods[period].label}で見た順位を、${g}ずつさかのぼって並べています。左が基準日で、右へ行くほど前の日。▲▼は右どなりの列と比べた順位の上がり下がり。`;
  $('sxMxHead').innerHTML = '<th class="c0">通貨</th>' + cs.map((ci, k) => `<th>${md(S.dates[ci])}${k === 0 ? '<span>基準日</span>' : '<span>&nbsp;</span>'}</th>`).join('') + '<th>チャート</th>';
  const nw = rowAt(period, cs[0]);
  if (!nw) { $('sxMxNote').textContent = `${jd(S.dates[cs[0]])}は、${S.periods[period].label}の順位を計算できません（期間の始めと基準日が同じ日など）。`; $('sxMxHead').innerHTML = ''; $('sxMxBody').innerHTML = ''; return; }
  const order = S.currencies.map((c, i) => ({c, i, v: nw[i]})).filter(o => o.v != null).sort((a, b) => b.v - a.v);
  $('sxMxBody').innerHTML = order.map(o => {
    const cells = cs.map((ci, k) => {
      const r = rankOf(rowAt(period, ci), o.i);
      if (r == null) return '<td>–</td>';
      let older = cs[k + 1];
      if (older === undefined) { if (gran === 'day') older = ci - 1 >= 0 ? ci - 1 : null; else { const j = idxOnOrBefore(gran === 'week' ? addDays(S.dates[ci], -7) : monthsBack(S.dates[ci], 1)); older = j >= 0 && j !== ci ? j : null; } }
      let dv = '';
      if (older != null) { const pr = rankOf(rowAt(period, older), o.i); if (pr != null) { const df = pr - r; dv = df === 0 ? '<span class="dv">→</span>' : `<span class="dv ${df > 0 ? 'up' : 'dn'}">${df > 0 ? '▲' : '▼'}${Math.abs(df)}</span>`; } }
      return `<td><b>${r}</b>${dv}</td>`;
    }).join('');
    return `<tr class="${rowCls(o.i)}"><td class="c0">${nameCell(o.c, o.i)}</td>${cells}<td>${toggleCell(o.i)}</td></tr>`;
  }).join('');
}
// 通貨ペアの総当たり表：縦（行）の通貨を、横（列）の通貨で買ったときの上がり下がり。どちらも強い順に並べる
// ペアの動きは強さの数字から出す：ln(1+X/Y) = (ln(1+強さX) − ln(1+強さY)) × (n−1)/n（diagnose と同じ戻し方）
const pairPct = (sx, sy, n) => (Math.exp((Math.log(1 + sx / 100) - Math.log(1 + sy / 100)) * (n - 1) / n) - 1) * 100;
function pairmap() {
  const box = $('sxPm'), row = rowAt(period, di);
  if (!row) { box.innerHTML = ''; $('sxPmLeg').innerHTML = ''; $('sxPmNote').textContent = `${jd(S.dates[di])}は、${S.periods[period].label}の順位を計算できません。`; PM = null; return; }
  const n = sizeOf(row);
  const it = S.currencies.map((c, i) => ({c, i, v: row[i]})).filter(o => o.v != null && (pegOn || !S.meta[o.c].peg)).sort((a, b) => b.v - a.v);
  const m = it.length;
  const avail = Math.max(320, box.parentElement.clientWidth);
  const lab = 44, cs = Math.max(13, Math.min(40, Math.floor((avail - lab - 4) / m)));
  const W = lab + cs * m, H = lab + cs * m;
  const V = it.map(a => it.map(b => a.i === b.i ? null : pairPct(a.v, b.v, n)));
  const abs = V.flat().filter(v => v != null).map(Math.abs).sort((a, b) => a - b);
  const top = Math.max(0.5, abs[Math.floor(abs.length * 0.95)] || 1); // 上位5%の大きな動き（アルゼンチンペソなど）で色の差が消えないよう、95%の位置で色を最大にする
  const col = v => { const t = Math.min(1, Math.abs(v) / top), k = Math.round(10 + 80 * Math.pow(t, 0.75)); return `color-mix(in srgb,var(${v >= 0 ? '--pos' : '--neg'}) ${k}%,var(--bg))`; };
  const showNum = cs >= 34;
  const mark = new Set([FI, RI, ...EX]);
  let g = '';
  it.forEach((a, r) => {
    const y = lab + r * cs;
    g += `<text x="${lab - 4}" y="${y + cs / 2 + 3.5}" text-anchor="end" font-size="${cs >= 16 ? 11 : 9}" fill="var(${mark.has(a.i) ? '--ink' : '--sub'})"${mark.has(a.i) ? ' font-weight="700"' : ''}>${a.c}</text>`;
    const x = lab + r * cs;
    g += `<text transform="translate(${x + cs / 2 + 3.5},${lab - 4}) rotate(-90)" font-size="${cs >= 16 ? 11 : 9}" fill="var(${mark.has(a.i) ? '--ink' : '--sub'})"${mark.has(a.i) ? ' font-weight="700"' : ''}>${a.c}</text>`;
    it.forEach((b, c) => {
      const v = V[r][c], x2 = lab + c * cs;
      if (v == null) { g += `<rect x="${x2}" y="${y}" width="${cs}" height="${cs}" fill="var(--soft)"/>`; return; }
      g += `<rect class="c" x="${x2 + .5}" y="${y + .5}" width="${cs - 1}" height="${cs - 1}" rx="${cs >= 16 ? 2 : 1}" fill="${col(v)}"/>`;
      if (showNum) g += `<text x="${x2 + cs / 2}" y="${y + cs / 2 + 4}" text-anchor="middle" font-size="11" fill="var(--ink)" pointer-events="none">${v >= 0 ? '+' : ''}${v.toFixed(1)}</text>`;
    });
  });
  // 見る通貨と比べる相手のマス（いまのチャートの組み合わせ）を枠で示す
  const rF = it.findIndex(o => o.i === FI), cR = it.findIndex(o => o.i === RI);
  if (rF >= 0 && cR >= 0) g += `<rect x="${lab + cR * cs}" y="${lab + rF * cs}" width="${cs}" height="${cs}" fill="none" stroke="var(--ink)" stroke-width="2" pointer-events="none"/>`;
  box.style.width = W + 'px'; box.style.height = H + 'px';
  box.innerHTML = `<svg viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="${m}通貨の総当たり表">${g}<g id="sxPmHv"></g></svg><div class="tip" id="sxPmTip"></div>`;
  PM = {it, V, lab, cs, m, W, H};
  pmHoverDraw();
  $('sxPmNote').textContent = `${jd(S.dates[di])}の時点で、${S.periods[period].label}の上がり下がり。縦の通貨（行）を、横の通貨（列）で買ったときの値段の動きです。縦も横も強い順に並べているので、右上ほど「強い通貨 × 弱い通貨」で大きく上がったペア、左下ほど大きく下がったペアになります。マスにマウスを置くと数字が出て、押すとその2通貨をチャートに出します。枠のマスが、いまの「見る通貨 × 比べる相手」です。`;
  $('sxPmLeg').innerHTML = `<span>${fmt(-top)}以下</span><span class="bar" style="background:linear-gradient(90deg,var(--neg),color-mix(in srgb,var(--neg) 12%,var(--bg)),color-mix(in srgb,var(--pos) 12%,var(--bg)),var(--pos))"></span><span>${fmt(top)}以上</span><span>（${m}通貨・${m * (m - 1) / 2}ペア）</span>`;
}
function pmHoverDraw() {
  // マウスを置いたマスの行と列の枠、数字の吹き出しだけを描き直す（表そのものは作り直さない）
  const hvG = $('sxPmHv'), tip = $('sxPmTip'); if (!PM || !hvG) return;
  const {it, V, lab, cs, m, W, H} = PM, h = pmHover;
  if (!h || h.r >= m || h.c >= m || V[h.r][h.c] == null) { hvG.innerHTML = ''; tip.style.display = 'none'; return; }
  hvG.innerHTML = `<rect x="${lab}" y="${lab + h.r * cs}" width="${cs * m}" height="${cs}" fill="none" stroke="var(--ink)" stroke-opacity=".5" pointer-events="none"/><rect x="${lab + h.c * cs}" y="${lab}" width="${cs}" height="${cs * m}" fill="none" stroke="var(--ink)" stroke-opacity=".5" pointer-events="none"/>`;
  const a = it[h.r], b = it[h.c], v = V[h.r][h.c], A = sn(a.i), B = sn(b.i);
  tip.innerHTML = `<div><b style="margin:0;padding:0">${a.c}/${b.c}　${fmt(v)}</b></div><div>${esc(A)}の値段が、${esc(B)}で見て ${Math.abs(v).toFixed(2)}% ${v >= 0 ? '上がった' : '下がった'}（${esc(A)}${v >= 0 ? '高' : '安'}・${esc(B)}${v >= 0 ? '安' : '高'}）</div><div style="color:var(--sub);font-size:12px;margin-top:4px">押すと、この2通貨をチャートと上の見立てに出します</div>`;
  tip.style.display = 'block';
  const cx = lab + (h.c + 1) * cs, cy = lab + h.r * cs, tw = tip.offsetWidth, th = tip.offsetHeight;
  tip.style.left = (cx + 8 + tw > W ? Math.max(0, lab + h.c * cs - 8 - tw) : cx + 8) + 'px';
  tip.style.top = Math.max(0, Math.min(H - th, cy - th / 2)) + 'px';
}
function pmCell(e) {
  if (!PM) return null;
  const r = $('sxPm').getBoundingClientRect(), x = e.clientX - r.left - PM.lab, y = e.clientY - r.top - PM.lab;
  if (x < 0 || y < 0) return null;
  const c = Math.floor(x / PM.cs), rr = Math.floor(y / PM.cs);
  return c < PM.m && rr < PM.m && c !== rr ? {r: rr, c} : null;
}
function table() {
  const row = rowAt(period, di), prev = di > 0 ? rowAt(period, di - 1) : null;
  if (!row) { $('sxTblNote').textContent = `${jd(S.dates[di])}は、${S.periods[period].label}の順位を計算できません（期間の始めと基準日が同じ日など）。`; $('sxTbl').querySelector('tbody').innerHTML = ''; return; }
  $('sxTblNote').textContent = `${jd(S.dates[di])}の時点で、${S.periods[period].label}の上がり下がりを比べた ${sizeOf(row)}通貨の順位。強さは、ほかの通貨すべてに対する上がり下がりの平均です。` +
    (sizeOf(row) < FEW ? (fewWhy(di) === 'old' ? `期間の始めが2024年3月より前なので、その日に ECB（欧州中央銀行）などのレートがある${sizeOf(row)}通貨だけで比べています。` : `期間の始めか基準日が、予備の取り先（ECB など）で埋めた日なので、${sizeOf(row)}通貨だけで比べています。`) : '');
  const it = S.currencies.map((c, i) => ({c, i, v: row[i]})).filter(o => o.v != null).sort((a, b) => b.v - a.v);
  const mx = Math.max(...it.map(o => Math.abs(o.v)), 0.01);
  $('sxTbl').querySelector('tbody').innerHTML = it.map(o => {
    const m = S.meta[o.c], r = rankOf(row, o.i);
    let ch = '–';
    if (prev) { const pr = rankOf(prev, o.i); if (pr != null) { const df = pr - r; ch = df === 0 ? '→' : `<span class="${df > 0 ? 'up' : 'dn'}">${df > 0 ? '▲' : '▼'}${Math.abs(df)}</span>`; } }
    const w = Math.max(1, Math.abs(o.v) / mx * 100);
    return `<tr class="${rowCls(o.i)}"><td>${r}</td><td>${nameCell(o.c, o.i)}</td><td class="hide-s">${esc(m.region)}</td><td class="${o.v < 0 ? 'neg' : ''}">${fmt(o.v)}<span class="sxbar" style="width:${w.toFixed(0)}px;background:var(${o.v < 0 ? '--neg' : '--pos'})"></span></td><td>${ch}</td><td>${toggleCell(o.i)}</td></tr>`;
  }).join('');
}
function summary() {
  // ページ上の「いまの円」のまとめは、選んだ通貨にかかわらず円とドルで出す
  const el = $('sumDaily'); if (!el) return;
  const L = S.dates.length - 1;
  const r = k => { const row = rowAt(k, L); return {r: rankOf(row, JI), n: sizeOf(row), p: row ? row[JI] : null}; };
  const w = r('1W'), m = r('1M'), y = r('1Y'), d = diagnose(rowAt('1Y', L), JI, UI);
  const H0 = {own: '円だけが売られている（円の独歩安）', mixed: '円安だが、ドル高の分が大きい', strong: '円は強い側にある', mid: '円は真ん中あたり'};
  el.innerHTML = `<h3>毎日の強弱（世界通貨強弱ランキング）</h3><p class="sumv"><span>1週間 <b class="num">${w.r ?? '–'}位</b></span><span>1か月 <b class="num">${m.r ?? '–'}位</b></span><span>1年 <b class="num">${y.r ?? '–'}位</b></span><small>${y.n}通貨中</small></p>` +
    `<p>1年で見ると：<b>${d ? H0[d.v] : '–'}</b>。円の強さ ${fmt(y.p)}、ドルは ${d ? d.rr + '位' : '–'}。</p><p class="sumsrc">為替レート ${jd(S.latest)} の分まで。毎朝自動で取り足し。</p>`;
}
/* ---------- 1日の動きの読み解き（画面） ---------- */
// 内訳の名前と色。並びの順に、帯の中で左から右へ積む（色はとなり同士が見分けやすい順に検査済み）
const PART = {usd: ['ドルにつられて', '--p1'], risk: ['市場の空気', '--p2'], rate: ['米国の金利', '--p3'], oil: ['原油', '--p4'], area: ['地域そろって', '--p5'], own: ['その国だけ', '--p0']};
const PORDER = ['usd', 'risk', 'rate', 'oil', 'area', 'own'];
let AN = null, dyAll = false, RS = null; // RS：reasons.json（要因の分析。無ければ出さない）
const pctTop = b => `1年で上位${Math.max(1, Math.round(b * 100))}%`;
const topText = r => r.top === 'peg' ? `固定相手（${sn(r.peg)}）と同じ` : r.top === 'small' ? 'ふだんより小さい動き' : r.top === 'none' ? '内訳なし（1年分のデータが無い）' : PART[r.top][0];
function airText(a, short) {
  if (a.risk == null || a.riskBig == null) return null;
  if (a.riskBig > 0.2) return short ? null : '落ち着いていた';
  const big = a.riskBig <= 0.05 ? (short ? '（1年でも指折り）' : '（1年でも指折りの大きさ）') : '';
  return (a.risk < 0 ? '不安が強まり、円・スイスフランが買われた' : 'リスクを取る動きで、資源国・新興国の通貨が買われた') + big;
}
const areaHits = a => a.areas.filter(x => x.avg != null && x.big != null && x.big <= 0.2 && Math.max(x.up, x.dn) / x.n >= 0.7);
const ownHits = a => a.rows.filter(r => r && r.top === 'own' && r.big != null && r.big <= 0.1).sort((x, y) => Math.abs(y.parts.own) - Math.abs(x.parts.own)).slice(0, 3);
function dayText(a) { // その日の動きを1〜3文にまとめる
  const out = [], air = airText(a, true), u = a.rows[UI];
  if (air) out.push(air);
  if (u && u.big != null && u.big <= 0.2) out.push(`ドルが大きく${u.s > 0 ? '上げ' : '下げ'}（${fmt(u.s)}）`);
  for (const x of areaHits(a)) out.push(`${x.name}の通貨がそろって${x.avg > 0 ? '上げ' : '下げ'}`);
  const own = ownHits(a);
  if (own.length) out.push('その国だけの大きな動き：' + own.map(r => `${sn(r.i)}（${r.s > 0 ? '上げ' : '下げ'}）`).join('、'));
  const txt = out.length ? out.join('。') + '。' : '目立った動きの少ない日。';
  return a.mix ? '（取り先が切り替わった日なので参考程度）' + txt : txt;
}
function dyBar(r, sc) { // 内訳の帯：右へ伸びるのが上げの分、左へ伸びるのが下げの分。帯の間は2pxあける
  const W = 150, H = 14, c = W / 2, g = 2;
  if (!r.parts) { const w = Math.min(c, Math.abs(r.s) / sc * c); return `<svg width="${W}" height="${H}" aria-hidden="true"><line x1="${c}" x2="${c}" y1="0" y2="${H}" stroke="var(--rule)"/><rect x="${r.s >= 0 ? c : c - w}" y="3" width="${Math.max(0, w)}" height="${H - 6}" rx="3" fill="var(--rule)"/></svg>`; }
  let pos = c, neg = c, seg = '';
  for (const k of PORDER) { const v = r.parts[k]; if (v == null) continue; const w = Math.abs(v) / sc * c; if (w < 0.5) continue;
    const x = v >= 0 ? pos : neg - w, ww = Math.max(0.5, w - g); seg += `<rect x="${(v >= 0 ? x : x + g).toFixed(1)}" y="1" width="${ww.toFixed(1)}" height="${H - 2}" rx="${Math.min(3, ww / 2).toFixed(1)}" fill="var(${PART[k][1]})"/>`;
    if (v >= 0) pos += w; else neg -= w; }
  return `<svg width="${W}" height="${H}" aria-hidden="true">${seg}<line x1="${c}" x2="${c}" y1="0" y2="${H}" stroke="var(--sub)"/></svg>`;
}
const safeUrl = u => /^https?:\/\//i.test(String(u || '')) ? String(u) : null;
function srcHtml(list) {
  const a = (list || []).map(x => { const u = safeUrl(x.url); if (!u) return ''; const d = x.published ? `・${+x.published.slice(5, 7)}/${+x.published.slice(8)}` : '';
    return `<a href="${esc(u)}" target="_blank" rel="noopener noreferrer" title="${esc(x.title || '')}">${esc(x.site || '出典')}${d}</a>`; }).filter(Boolean);
  return a.length ? `<span class="src">出典：${a.join('、')}</span>` : '';
}
const FX_PARTS = [['pillar', 'いまの柱'], ['change', null], ['view', '読み解き'], ['next', '次に見るところ']];
function factorHtml(x, head, when, market) { // 1通貨（または市場全体）の要因：いまの柱／この日／読み解き／次に見るところ＋出典
  let body;
  const none = x.note === 'not_found' && (x.tries || 0) < 2 ? '出典のある材料はまだ見つからず（記事が検索に載るまで1日ほどかかるので、次の朝にもう一度調べます）' : '出典のある材料は見つからず';
  if (x.note === 'api_error') body = '<p class="sub">調べる途中でエラーになり、まとめられませんでした。</p>';
  else if (market) body = x.found && x.summary ? `<p>${esc(x.summary)}</p>` : `<p class="sub">${none}</p>`;
  else body = '<dl class="fx">' + FX_PARTS.map(([k, lab]) => {
    if (k === 'change' && !x.found) return `<dt>${when}</dt><dd class="sub">${none}</dd>`;
    return x[k] ? `<dt>${lab || when}</dt><dd>${esc(x[k])}</dd>` : '';
  }).join('') + '</dl>';
  const low = x.confidence === 'low' && x.found ? '<span class="sub">（AI の自己評価：確からしさ低め）</span>' : '';
  return `<details class="dyc" open><summary>${head}</summary>${body}<div class="dysrc">${srcHtml(x.sources)}${low}</div></details>`;
}
function weekFor(date) { // 選んだ日の直前に終わった週のまとめ（2週より前のものは出さない）
  if (!RS || !RS.weeks) return null;
  const ks = Object.keys(RS.weeks).filter(k => k <= date).sort(), k = ks[ks.length - 1];
  return k && Date.parse(date) - Date.parse(k) <= 14 * 864e5 ? RS.weeks[k] : null;
}
function newsView(a) { // 要因の分析：AI が毎朝ニュースを検索し、出典つきでまとめたもの（reasons.json）
  const box = $('dyNews'); if (!box) return;
  const nDays = RS && RS.days ? Object.keys(RS.days).length : 0, nWeeks = RS && RS.weeks ? Object.keys(RS.weeks).length : 0;
  if (!nDays && !nWeeks) { box.hidden = true; return; } // キーを登録するまでは空なので出さない
  box.hidden = false;
  const keys = nDays ? Object.keys(RS.days).sort() : [], first = keys[0], d = nDays ? RS.days[a.date] : null;
  const head = (c, i, s, pre) => `${pre || ''}<b>${c}</b> ${esc(sn(i))} <span class="num ${s < 0 ? 'neg' : ''}">${fmt(s)}</span>`;
  const list = (items, by) => Object.entries(items || {}).map(([c, x]) => ({c, i: S.currencies.indexOf(c), ...x})).filter(x => x.i >= 0).sort(by);
  let body;
  if (a.mix || (d && d.mix)) body = '<p class="sub">取り先が切り替わった日なので、要因は調べていません。</p>';
  else if (!d) body = `<p class="sub">${first && a.date < first ? `要因は ${jd(first)} の分からつけています。` : 'この日の要因はまだ調べていません（毎朝8時ごろに、届いている為替レートの日まで足します）。'}</p>`;
  else body = (d.market ? factorHtml(d.market, '<b>市場全体</b>', 'この日', true) : '') +
    list(d.items, (x, y) => Math.abs(y.s) - Math.abs(x.s)).map(x => factorHtml(x, head(x.c, x.i, x.s) + (x.big != null ? ` <small class="sub">${pctTop(x.big)}の大きさ</small>` : ''), 'この日')).join('');
  const w = weekFor(a.date);
  let wk = '';
  if (w) {
    const all = list(w.items, (x, y) => x.rank - y.rank), peg = all.filter(x => x.peg), rest = all.filter(x => !x.peg);
    wk = `<details class="dywk"><summary>1週間のまとめ（${md(w.from)}→${md(w.to)}・強い順に${rest.length}通貨${w.complete ? '' : '・調べ途中'}）</summary>` +
      (w.market ? factorHtml(w.market, '<b>市場全体</b>', 'この1週間', true) : '') +
      rest.map(x => factorHtml(x, head(x.c, x.i, x.s, `<span class="num">${x.rank}位</span> `), 'この1週間')).join('') +
      (peg.length ? `<p class="sub dypeg">固定の通貨（固定先と同じ動きなので調べていません）：${peg.map(x => `${x.c}（${esc(x.peg)}）`).join('、')}</p>` : '') + '</details>';
  }
  box.innerHTML = `<h3 class="dysub">要因の分析（ニュースの裏付けつき）</h3>${body}${wk}<p class="note">この日に大きく動いた通貨（1年で上位30%の大きさの動き、めずらしい順に最大8通貨）と円・ドルについて、AI（Claude）が毎朝ニュースを検索し、見つけた記事にもとづいて「いまの柱（ふだん何で動く通貨か）」「この日に何が変わったか」「読み解き（推測は「推測：」と書いて区別）」「次に見るところ」をまとめています。出典のある材料が見つからないときは「見つからず」と出し、推測で埋めません。金曜の分までそろったら、その週の全通貨のまとめも足します。数字や出来事は出典で確かめてください。</p>`;
}
function dayView() {
  const box = $('dyTbl'); if (!box || !AN) return;
  const t = S.pos.get(S.dates[di]), a = t == null ? null : AN.at(t);
  if (!a) { $('dyNote').textContent = 'この日は1日の動きを計算できません。'; ['dyLine', 'dySum', 'dyLeg', 'dyDays'].forEach(id => { $(id).innerHTML = ''; }); box.innerHTML = ''; if ($('dyNews')) $('dyNews').hidden = true; return; }
  $('dyHead').textContent = `1日の動きの読み解き（${md(a.date)}）`;
  $('dyNote').textContent = `${jd(a.prev)}から${jd(a.date)}までの1日で、${a.n}通貨それぞれの強さがどう動いたか。内訳は、過去1年の動き方から見積もった目安で、原因を確かめたものではありません。` +
    (a.mix ? 'この日は、いつもの取り先と予備の取り先（ECB など）が切り替わった日なので、レートを取った時刻がずれ、動きが大きく出ることがあります。' : '') +
    (a.n < FEW ? `この日は${a.date < CAPI_START ? '2024年3月より前なので' : '予備の取り先で埋めた日なので'}、${a.n}通貨だけで比べています。` : '');
  $('dyLine').textContent = dayText(a);
  newsView(a);
  const u = a.rows[UI], ah = areaHits(a), own = ownHits(a);
  const card = (k, v, n) => `<div class="sxc"><div class="k">${k}</div><div class="v">${v}</div><div class="n">${n}</div></div>`;
  const airShort = a.riskBig == null ? '–' : a.riskBig > 0.2 ? '落ち着いていた' : (a.risk < 0 ? '不安が強まった' : 'リスクを取る動き') + (a.riskBig <= 0.05 ? '（指折り）' : '');
  const sgn = v => v > 0 ? '↑' : '↓';
  $('dySum').innerHTML =
    card('市場の空気', esc(airShort), a.risk == null ? '' : `資源国・新興国の通貨と、円・スイスフランの差 ${fmt(a.risk)}${a.riskBig != null && a.riskBig <= 0.5 ? '（' + pctTop(a.riskBig) + 'の大きさ）' : ''}`) +
    card('ドルの1日の動き', u ? `<span class="num ${u.s < 0 ? 'neg' : ''}">${fmt(u.s)}</span>` : '–', u && u.big != null ? (u.big <= 0.5 ? pctTop(u.big) + 'の大きさ' : 'ふだんより小さい動き') : '') +
    card('地域でそろった動き', ah.length ? ah.map(x => `${esc(x.name)}${sgn(x.avg)}`).join('・') : '目立たず',
      a.areas.filter(x => x.avg != null).map(x => `${esc(x.name)} ${fmt(x.avg)}（${x.n}通貨中 上げ${x.up}）`).join('<br>')) +
    card('その国だけの大きな動き', own.length ? own.map(r => `${S.currencies[r.i]}${sgn(r.s)}`).join('・') : 'なし',
      own.length ? own.map(r => `${esc(sn(r.i))} ${fmt(r.s)}（うち、その国だけ ${fmt(r.parts.own)}）`).join('<br>') : '1年で上位10%に入る大きさの、その国だけの動きはありません');
  const used = PORDER.filter(k => a.rows.some(r => r && r.parts && r.parts[k] != null));
  $('dyLeg').innerHTML = used.map(k => `<span><i style="background:var(${PART[k][1]})"></i>${PART[k][0]}</span>`).join('') + '<span>帯は、右が上げの分・左が下げの分。マウスを置くと数字が出ます</span>';
  let rows = a.rows.filter(Boolean).sort((x, y) => y.s - x.s);
  const sc = Math.max(0.05, ...rows.map(r => r.parts ? Math.max(...[1, -1].map(sg => Object.values(r.parts).filter(v => v * sg > 0).reduce((q, v) => q + Math.abs(v), 0))) : Math.abs(r.s)));
  const keep = new Set([FI, RI]), N = rows.length;
  const show = dyAll ? rows : rows.filter((r, k) => k < 5 || k >= N - 5 || keep.has(r.i));
  let prevK = -1, body = '';
  for (const r of show) {
    const k = rows.indexOf(r);
    if (prevK >= 0 && k > prevK + 1) body += `<tr class="gap"><td colspan="5">…（${k - prevK - 1}通貨）</td></tr>`;
    prevK = k;
    const peg = S.meta[S.currencies[r.i]].peg;
    body += `<tr data-i="${r.i}" class="${r.i === FI ? 'me' : ''}"><td><button type="button" class="sxnm" data-main="${r.i}" title="${esc(sn(r.i))}を「見る通貨」にする"><b>${S.currencies[r.i]}</b> <small>${esc(sn(r.i))}</small></button>${peg ? `<small class="sub"> 固定：${peg}</small>` : ''}</td>` +
      `<td class="num ${r.s < 0 ? 'neg' : ''}">${fmt(r.s)}</td><td class="dybar">${dyBar(r, sc)}</td><td class="why">${esc(topText(r))}</td>` +
      `<td class="sub">${r.big != null && r.big <= 0.5 ? `上位${Math.max(1, Math.round(r.big * 100))}%` : '–'}</td></tr>`;
  }
  box.innerHTML = `<thead><tr><th>通貨</th><th>1日の動き</th><th>内訳</th><th>いちばん大きい分</th><th title="過去1年の1日の動きの中で、この大きさ以上だった日の割合">大きさ</th></tr></thead><tbody>${body}</tbody>`;
  $('dyMore').textContent = dyAll ? '上下5通貨だけにする' : `全${N}通貨を見る`; $('dyMore').setAttribute('aria-pressed', dyAll);
  // 日ごとの読み解き：基準日から10営業日さかのぼる。押すとその日を基準日にする
  const li = [];
  for (let k = di; k >= Math.max(0, di - 9); k--) { const tk = S.pos.get(S.dates[k]), ak = tk == null ? null : AN.at(tk); if (!ak) continue;
    li.push(`<li><button type="button" data-day="${k}" aria-current="${k === di}"><b>${md(ak.date)}</b><span>${esc(dayText(ak))}</span></button></li>`); }
  $('dyDays').innerHTML = li.join('');
}
function dyTipAt(e) {
  const tip = $('dyTip'), tr = e.target.closest('#dyTbl tr[data-i]');
  if (!tr || !AN) { tip.style.display = 'none'; return; }
  const a = AN.at(S.pos.get(S.dates[di])), r = a && a.rows[+tr.dataset.i]; if (!r) { tip.style.display = 'none'; return; }
  const lines = r.parts ? PORDER.filter(k => r.parts[k] != null).map(k => `<div class="r"><i style="background:var(${PART[k][1]})"></i>${PART[k][0]}<b>${fmt(r.parts[k])}</b></div>`).join('') : `<div class="r">${esc(topText(r))}</div>`;
  const more = [r.big != null ? `過去1年の1日の動きで${pctTop(r.big).replace('1年で', '')}の大きさ` : '', r.streak >= 2 ? `${r.streak}日続けて${r.s > 0 ? '上げ' : '下げ'}` : ''].filter(Boolean).join('・');
  tip.innerHTML = `<div><b style="margin:0;padding:0">${esc(sn(r.i))}　${fmt(r.s)}</b></div>${lines}${more ? `<div style="color:var(--sub);font-size:12px;margin-top:4px">${more}</div>` : ''}`;
  const wrap = tip.parentElement.getBoundingClientRect(); tip.style.display = 'block';
  const x = Math.min(e.clientX - wrap.left + 14, wrap.width - tip.offsetWidth - 4); tip.style.left = Math.max(0, x) + 'px'; tip.style.top = (e.clientY - wrap.top + 14) + 'px';
}
function dyHowHtml() {
  const area = AREAS.map(([nm, cs]) => `${nm}：${cs.split(' ').filter(c => S.meta[c]).map(c => esc(sn(S.currencies.indexOf(c)))).join('・')}`).join('<br>');
  return `<p><b>1日の動き</b>：その通貨の「強さ」（ほかの通貨すべてに対する上がり下がりの平均）の、前の営業日からの変化です。</p>
<p><b>ドルにつられて</b>：その通貨がふだんドルとどれだけ一緒に動くか × その日のドルの動き。新興国の通貨の多くは、ドルに合わせて動くよう国が管理しています。</p>
<p><b>市場の空気</b>：資源国・新興国などの通貨（${RISK_ON.map(c => esc(sn(S.currencies.indexOf(c)))).join('・')}）の平均から、円・スイスフランの平均を引いた値。不安が強い日はマイナス（円・スイスフランが買われる）、リスクを取る日はプラスになりやすい。その通貨がふだんこれとどれだけ一緒に動くか × その日の値です。</p>
<p><b>地域そろって</b>：ドルと市場の空気の分を除いたあと、同じ地域のほかの通貨がそろって動いた分。<br>${area}</p>
<p><b>その国だけ</b>：残りの分。金利や物価の発表、中央銀行、政治など、その国の事情が考えられますが、統計だけでは何があったかまでは分からないので、大きく動いた通貨は上の「要因の分析」で、ニュースから出典つきで示します。</p>
<p><b>見積もり方</b>：基準日の前の約250営業日（約1年）の動きから、最小二乗法で「ふだんどれだけ一緒に動くか」を求めています。1日に3%を超えて動いた日と、取り先が切り替わった日は見積もりから外しています。ドルやユーロに値段を固定している7通貨は、固定相手と同じ動きなので内訳を出しません。直近1年で試すと、1日の動きのおよそ8割は「その国だけ」に入ります。</p>`;
}
function render() {
  document.querySelectorAll('#sxPer button').forEach(b => b.setAttribute('aria-pressed', b.dataset.k === period));
  document.querySelectorAll('#sxGran button').forEach(b => b.setAttribute('aria-pressed', b.dataset.g === gran));
  document.querySelectorAll('#sxCols button').forEach(b => b.setAttribute('aria-pressed', +b.dataset.n === cols));
  $('sxDate').value = S.dates[di]; $('sxSlider').value = di; $('sxCur').textContent = jd(S.dates[di]);
  $('sxPrev').disabled = di <= 0; $('sxNext').disabled = di >= S.dates.length - 1;
  $('sxMain').value = S.currencies[FI]; $('sxRef').value = S.currencies[RI]; $('sxReset').disabled = isDefault();
  verdict(); deltas(); legend(); chart(); dayView(); pairmap(); matrix(); table();
}
const room = () => { while ((showM ? 1 : 0) + (showR ? 1 : 0) + EX.length > MAXLINES) EX.shift(); };
function setShow(k, on) { if (k === 'm') showM = on; else showR = on; room(); render(); }
function setMain(i) {
  if (i === FI) return;
  if (i === RI) { RI = FI; const t = showM; showM = showR; showR = t; } // 相手と同じ通貨を選んだら入れかえる
  const old = FI;
  FI = i; showM = true;
  if (old !== RI && old !== FI && !EX.includes(old)) EX.push(old); // それまでの見る通貨は、足した線としてチャートに残す
  EX = EX.filter(j => j !== FI && j !== RI); room(); render();
}
function setRef(i) {
  if (i === RI) return;
  if (i === FI) { FI = RI; const t = showM; showM = showR; showR = t; }
  const old = RI;
  RI = i; showR = true;
  if (old !== FI && old !== RI && !EX.includes(old)) EX.push(old); // それまでの比べる相手も、足した線としてチャートに残す
  EX = EX.filter(j => j !== FI && j !== RI); room(); render();
}
function toggle(i) {
  if (i === FI || i === RI) return;
  if (EX.includes(i)) EX = EX.filter(j => j !== i);
  else { EX.push(i); room(); } // 6本を超えるときは、いちばん古く足した線を消す
  render();
}
function start(R) {
  S = build(R); JI = S.currencies.indexOf('JPY'); UI = S.currencies.indexOf('USD'); FI = JI; RI = UI; di = S.dates.length - 1;
  AN = analyzer(S, null);
  $('dyMore').onclick = () => { dyAll = !dyAll; dayView(); };
  $('dyDays').addEventListener('click', e => { const b = e.target.closest('[data-day]'); if (b) { di = +b.dataset.day; render(); } });
  $('dyTbl').addEventListener('mousemove', dyTipAt); $('dyTbl').addEventListener('mouseleave', () => { $('dyTip').style.display = 'none'; });
  $('dyHow').innerHTML = dyHowHtml();
  const opts = S.currencies.map(c => `<option value="${c}">${c} ${esc(S.meta[c].name)}</option>`).join('');
  $('sxMain').innerHTML = opts; $('sxRef').innerHTML = opts;
  $('sxMain').onchange = e => setMain(S.currencies.indexOf(e.target.value));
  $('sxRef').onchange = e => setRef(S.currencies.indexOf(e.target.value));
  $('sxSwap').onclick = () => { const t = FI; FI = RI; RI = t; const u = showM; showM = showR; showR = u; render(); };
  $('sxReset').onclick = () => { FI = JI; RI = UI; showM = showR = true; EX = EX.filter(j => j !== FI && j !== RI); render(); };
  const pin = $('sxPin'), pb = $('sxPinBtn');
  pb.onclick = () => { const on = !pin.classList.contains('pinned'); pin.classList.toggle('pinned', on); pb.setAttribute('aria-pressed', on); pb.textContent = on ? '📌 固定中' : '📌 固定する'; chart(); };
  // ランキング・日付の表・凡例のボタン（作り直しても効くように、外側で受ける）
  document.getElementById('daily').addEventListener('click', e => {
    const t = e.target.closest('[data-tg],[data-main],[data-rm],[data-hide],[data-show]'); if (!t) return;
    if (t.dataset.hide != null) setShow(t.dataset.hide, false);
    else if (t.dataset.show != null) setShow(t.dataset.show, true);
    else if (t.dataset.tg != null) toggle(+t.dataset.tg);
    else if (t.dataset.main != null) setMain(+t.dataset.main);
    else if (t.dataset.rm != null) { EX = EX.filter(j => j !== +t.dataset.rm); render(); }
  });
  const fig = $('sxFig');
  fig.addEventListener('mousemove', e => { const i = idxFromEvent(e); if (i !== hoverI) { hoverI = i; chart(); } });
  fig.addEventListener('mouseleave', () => { hoverI = null; chart(); });
  fig.addEventListener('click', e => { di = idxFromEvent(e); render(); });
  $('sxPer').innerHTML = PERIODS.map(([k, l]) => `<button data-k="${k}" aria-pressed="false">${l}</button>`).join('');
  $('sxGran').innerHTML = [['day', '営業日'], ['week', '週'], ['month', '月']].map(([g, l]) => `<button data-g="${g}">${l}</button>`).join('');
  $('sxCols').innerHTML = [3, 5, 10].map(n => `<button data-n="${n}">${n}列</button>`).join('');
  $('sxPer').addEventListener('click', e => { const b = e.target.closest('button'); if (b) { period = b.dataset.k; render(); } });
  $('sxGran').addEventListener('click', e => { const b = e.target.closest('button'); if (b) { gran = b.dataset.g; render(); } });
  $('sxCols').addEventListener('click', e => { const b = e.target.closest('button'); if (b) { cols = +b.dataset.n; render(); } });
  const sl = $('sxSlider'); sl.max = S.dates.length - 1; sl.oninput = e => { di = +e.target.value; render(); };
  $('sxPrev').onclick = () => { if (di > 0) { di--; render(); } };
  $('sxNext').onclick = () => { if (di < S.dates.length - 1) { di++; render(); } };
  $('sxLatest').onclick = () => { di = S.dates.length - 1; render(); };
  const dt = $('sxDate'); dt.min = S.dates[0]; dt.max = S.dates[S.dates.length - 1];
  dt.onchange = e => { const v = e.target.value; if (!v) { dt.value = S.dates[di]; return; } di = Math.max(0, idxOnOrBefore(v)); render(); };
  $('sxMeta').textContent = `為替レート：${jd(S.dates[0])}〜${jd(S.latest)}（${S.dates.length}営業日）。毎朝10時15分ごろ（日本時間）に、前の日の分まで自動で取り足します。`;
  new ResizeObserver(() => chart()).observe($('sxFig'));
  { let w0 = 0; new ResizeObserver(() => { const w = $('sxPm').parentElement.clientWidth; if (w !== w0) { w0 = w; pairmap(); } }).observe($('sxPm').parentElement); }
  $('sxPeg').onchange = e => { pegOn = e.target.checked; pairmap(); };
  const pmb = $('sxPm');
  pmb.addEventListener('mousemove', e => { const h = pmCell(e); if (JSON.stringify(h) !== JSON.stringify(pmHover)) { pmHover = h; pmHoverDraw(); } });
  pmb.addEventListener('mouseleave', () => { if (pmHover) { pmHover = null; pmHoverDraw(); } });
  pmb.addEventListener('click', e => { const h = pmCell(e); if (!h) return; const a = PM.it[h.r].i, b = PM.it[h.c].i;
    FI = a; RI = b; EX = EX.filter(j => j !== FI && j !== RI); showM = showR = true; room(); pmHover = null; render(); });
  summary(); render();
}
// 要因の分析（無くてもページは動く。先に届いたら start の描画で使い、後なら読み解きだけ描き直す）
// 中身は Claude の定期実行が専用のブランチ（REASONS_URL）に足していく。取れなければ同じフォルダの reasons.json（手元の試し用）
const REASONS_URL = 'https://raw.githubusercontent.com/icchy358/tse-stocks-dashboard/refs/heads/claude/reer-reasons-data/reer/reasons.json';
const getJson = u => fetch(u, {cache: 'no-cache'}).then(r => r.ok ? r.json() : Promise.reject(r.status));
getJson(REASONS_URL).catch(() => getJson('reasons.json')).then(j => { RS = j; if (S && AN) dayView(); }).catch(() => {});
fetch('strength_rates.json', {cache: 'no-cache'}).then(r => r.json()).then(start)
  .catch(() => { const m = $('sxMeta'); if (m) m.textContent = '強弱ランキングのデータを読み込めませんでした。ページを開き直してください。'; const s = $('sumDaily'); if (s) s.textContent = '強弱ランキングのデータを読み込めませんでした。'; });
})();
