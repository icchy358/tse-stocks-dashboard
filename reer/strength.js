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
  return {currencies: C, meta: R.meta, dates, periods, latest: last};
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
if (typeof module !== 'undefined') { module.exports = {scores, build, rankOf, sizeOf, diagnose, PERIODS}; return; }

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
const FEW = 40; // これより通貨が少ない日は、ECB など（約30通貨）のレートしか無い日を使っている
const CAPI_START = '2024-03-02'; // これより前の日は、約30〜35通貨のレートしか無い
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
function render() {
  document.querySelectorAll('#sxPer button').forEach(b => b.setAttribute('aria-pressed', b.dataset.k === period));
  document.querySelectorAll('#sxGran button').forEach(b => b.setAttribute('aria-pressed', b.dataset.g === gran));
  document.querySelectorAll('#sxCols button').forEach(b => b.setAttribute('aria-pressed', +b.dataset.n === cols));
  $('sxDate').value = S.dates[di]; $('sxSlider').value = di; $('sxCur').textContent = jd(S.dates[di]);
  $('sxPrev').disabled = di <= 0; $('sxNext').disabled = di >= S.dates.length - 1;
  $('sxMain').value = S.currencies[FI]; $('sxRef').value = S.currencies[RI]; $('sxReset').disabled = isDefault();
  verdict(); deltas(); legend(); chart(); pairmap(); matrix(); table();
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
fetch('strength_rates.json', {cache: 'no-cache'}).then(r => r.json()).then(start)
  .catch(() => { const m = $('sxMeta'); if (m) m.textContent = '強弱ランキングのデータを読み込めませんでした。ページを開き直してください。'; const s = $('sumDaily'); if (s) s.textContent = '強弱ランキングのデータを読み込めませんでした。'; });
})();
