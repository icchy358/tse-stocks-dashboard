#!/usr/bin/env node
/* 「1日の動きの読み解き」の要因の分析（4項目＋出典）を、調べる一覧づくりと取り込みで支える道具。
 *
 * 調べるのは Claude の定期実行（Max の予定タスク「為替の要因分析」）。この道具は API を呼ばない。
 *   1. --plan：まだ調べていない分の一覧（問い合わせ文つき）を JSON で書き出す
 *        毎日：直近 DAYS_BACK 営業日のうち、まだ・途中までの日。大きく動いた通貨（strength.js の pickTargets：
 *              最大8通貨＋円・ドル）と、為替市場全体
 *        週1回：終わった週（金曜まで取れたらその週。前の週の最後の営業日→その週の最後の営業日）の、
 *              固定の通貨を除く全通貨と市場全体
 *   2. 定期実行の Claude が、一覧の1件ずつ Web 検索で調べ、答えを <答えのフォルダ>/<id>.json に書く
 *   3. --ingest：答えを確かめて reasons.json に取り込む（形・長さ・出典の URL を確かめる。出典の無い答えは「見つからず」）
 *      毎日の分で材料が見つからなかった項目は、次の回にもう1回だけ調べ直す（記事が検索に載るまで1日ほどかかるため）
 * 4項目：柱（その通貨を動かす主な要因）／この日（この週）に何が変わったか／読み解き（推測は「推測：」）／次に見るところ。
 *
 * 使い方：
 *   node reer/fetch_reasons.js --plan /tmp/fx/plan.json [--out reasons.jsonの場所] [--date 2026-12-16 | --week 2026-12-11] [--max 60]
 *   node reer/fetch_reasons.js --ingest /tmp/fx/plan.json --answers /tmp/fx/ans [--out reasons.jsonの場所]
 *   node reer/fetch_reasons.js --dry-run [--date …|--week …]   （一覧と問い合わせ文を画面に出すだけ）
 *   --date：その日だけ（毎日の分）　--week：その日で終わる週（週まとめ）だけ。どちらも済んだ分も調べ直す
 */
'use strict';
const fs = require('fs');
const path = require('path');
const {build, analyzer, pickTargets, scores, rankOf} = require('./strength.js');

const DIR = __dirname;
const RATES = path.join(DIR, 'strength_rates.json');
const SEARCHES = 4; // 1件あたりの Web 検索の上限（問い合わせ文で頼む）
const MIN_SEARCHES = 2; // 1件あたりの Web 検索の下限（試しで、検索を1回で済ませて大きな材料を見落とした件があったため）
const MAX_JOBS = 60; // 1回の一覧に入れる件数の上限（利用枠の上限。残りは次の回）
const TRIES = 3; // 答えが無い・読めなかった項目を調べ直す回数の上限
const LATE_TRIES = 2; // 毎日の分で「材料なし」だった項目を調べる回数（初回の朝は前日の記事がまだ検索に載っていないことが多い。2026-12-19 の初回で 12/17 は10件中2件しか見つからなかった）
const WEEKS_KEEP = 120; // 週まとめを何週分残すか
const DAYS_BACK = 3; // 要因が無い日・途中までの日を、直近から何営業日さかのぼって埋めるか
const KEEP_DAYS = 800; // これより古い日の要因は消す（ファイルを大きくしない）

const args = process.argv.slice(2);
const argOf = k => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : null; };
const DRY = args.includes('--dry-run');
const OUT = argOf('--out') ? path.resolve(argOf('--out')) : path.join(DIR, 'reasons.json');

const R = JSON.parse(fs.readFileSync(RATES, 'utf8'));
const S = build(R);
const A = analyzer(S, null);
const C = S.currencies;
const rateOf = (d, c) => { const row = R.days[d]; return row ? row[C.indexOf(c)] : null; };
const EN = {'USD': 'US dollar', 'EUR': 'euro', 'JPY': 'Japanese yen', 'GBP': 'British pound', 'CNY': 'Chinese yuan', 'AUD': 'Australian dollar', 'CAD': 'Canadian dollar', 'CHF': 'Swiss franc', 'HKD': 'Hong Kong dollar', 'SGD': 'Singapore dollar', 'SEK': 'Swedish krona', 'KRW': 'South Korean won', 'NOK': 'Norwegian krone', 'NZD': 'New Zealand dollar', 'INR': 'Indian rupee', 'MXN': 'Mexican peso', 'TWD': 'Taiwan dollar', 'ZAR': 'South African rand', 'BRL': 'Brazilian real', 'DKK': 'Danish krone', 'PLN': 'Polish zloty', 'THB': 'Thai baht', 'ILS': 'Israeli shekel', 'IDR': 'Indonesian rupiah', 'CZK': 'Czech koruna', 'TRY': 'Turkish lira', 'AED': 'UAE dirham', 'HUF': 'Hungarian forint', 'CLP': 'Chilean peso', 'SAR': 'Saudi riyal', 'PHP': 'Philippine peso', 'MYR': 'Malaysian ringgit', 'COP': 'Colombian peso', 'RON': 'Romanian leu', 'PEN': 'Peruvian sol', 'BGN': 'Bulgarian lev', 'BHD': 'Bahraini dinar', 'QAR': 'Qatari riyal', 'KWD': 'Kuwaiti dinar', 'ARS': 'Argentine peso', 'VND': 'Vietnamese dong', 'EGP': 'Egyptian pound', 'NGN': 'Nigerian naira', 'MAD': 'Moroccan dirham', 'PKR': 'Pakistani rupee', 'KZT': 'Kazakhstani tenge', 'UAH': 'Ukrainian hryvnia', 'ISK': 'Icelandic krona', 'BDT': 'Bangladeshi taka', 'RUB': 'Russian ruble'};
const nameEn = c => EN[c] || c;

function loadOut() {
  let o;
  try { o = JSON.parse(fs.readFileSync(OUT, 'utf8')); } catch (e) { o = {}; }
  return {updated: o.updated || null, by: o.by || null, days: o.days || {}, weeks: o.weeks || {}};
}

/* ---------- 問い合わせ文 ---------- */
// 4項目の書き方。事実は検索で見つけた出典にあるものだけ、読み解きは推測と分かる書き方にする
const FORMAT = `Write in Japanese, in your own words (never copy sentences), in plain words for a general reader:
- "pillar_ja": what usually drives this currency now (policy rate and the central bank's direction, inflation, growth, rate gap with the US, commodities, politics, capital flows). Mention current figures only if your sources state them. One or two sentences, at most 100 characters.
- "change_ja": what changed in the window that sources tie to this move (decisions, data releases with actual vs expected, political events, flows). Include dates (M/D). One to three sentences, at most 180 characters. Empty if nothing found.
- "view_ja": your own reading of why the currency moved this much compared with others, based on the facts above. Start the guessing part with 推測： (write it plainly, without 「」 around it). One or two sentences, at most 140 characters.
- "next_ja": what to watch next (upcoming central bank meetings, data, events, with dates if known). One sentence, at most 80 characters.`;
const RULES = `Rules:
- Our FX rates are snapshots taken once per UTC day, so news from the evening before the window starts through the end of the window (any time zone) can explain the move.
- Facts in "pillar_ja" and "change_ja" must come from pages you found in this search. Never state a figure or event you did not see in a source.
- The window events in "change_ja" must be published between the day before the window and the day after the window ends.
- Before deciding that nothing happened, make sure you searched for this currency's central bank decisions and main data releases in the window.
- When you mention an interest-rate gap, name both countries correctly (this currency's country and the other one).
- If you find nothing in the window that sources tie to this currency, set "found" to false, leave "change_ja" and "view_ja" empty, and fill "pillar_ja" and "next_ja" only if your sources support them.
- List only pages you actually saw in your search results or opened, at most 3, the most useful first. Copy each URL exactly; never build or guess a URL.
- Reply with JSON only, no other text:
{"found": true or false, "pillar_ja": "...", "change_ja": "...", "view_ja": "...", "next_ja": "...", "sources": [{"url": "...", "title": "...", "published": "YYYY-MM-DD or null"}], "confidence": "high" or "medium" or "low"}`;

function pairText(c, d0, d1) {
  if (c === 'USD') {
    const e0 = rateOf(d0, 'EUR'), e1 = rateOf(d1, 'EUR'), j0 = rateOf(d0, 'JPY'), j1 = rateOf(d1, 'JPY');
    return e0 && e1 && j0 && j1 ? `EUR/USD moved from ${(1 / e0).toFixed(4)} to ${(1 / e1).toFixed(4)}, USD/JPY from ${j0.toFixed(2)} to ${j1.toFixed(2)}.` : '';
  }
  const a = rateOf(d0, c), b = rateOf(d1, c);
  return a && b ? `USD/${c} moved from ${a.toPrecision(6)} to ${b.toPrecision(6)}.` : '';
}
const PART_EN = {usd: 'following the US dollar', risk: 'global risk mood', area: 'a move shared with its region', own: 'specific to this currency'};
function currencyPrompt(x, prev, date) {
  const dir = x.s > 0 ? 'strengthened' : 'weakened';
  const size = x.big == null ? '' : x.big <= 0.5 ? ` This was one of its larger daily moves of the past year (top ${Math.max(1, Math.round(x.big * 100))}%).` : ' This was a smaller move than usual for this currency.';
  return `Window: one day, ${date} (previous business day: ${prev}).
The ${nameEn(x.code)} (${x.code}) ${dir} by ${Math.abs(x.s).toFixed(2)}% against the average of the other 49 currencies we track. ${pairText(x.code, prev, date)}${size}${x.top && PART_EN[x.top] ? ` Our statistical estimate says the biggest part was ${PART_EN[x.top]}.` : ''}
Search the web for why ${x.code} moved this way on this day, and for what drives it now. Do ${MIN_SEARCHES} to ${SEARCHES} searches for this item alone (never combine it with other currencies): first the currency's own news for the window (its name and the date), then its central bank decisions and data releases in the window. Check each page's publication date.
${FORMAT}
${RULES}`;
}
function weekPrompt(x, from, to, n) {
  const dir = x.s > 0 ? 'strengthened' : 'weakened';
  return `Window: one week, from ${from} to ${to} (both are business days; the move is from the first to the last).
The ${nameEn(x.code)} (${x.code}) ${dir} by ${Math.abs(x.s).toFixed(2)}% against the average of the other ${n - 1} currencies we track, ranking ${x.rank} of ${n} (1 = strongest). ${pairText(x.code, from, to)}
Search the web for why ${x.code} moved this way during this week, and for what drives it now. Do ${MIN_SEARCHES} to ${SEARCHES} searches for this item alone (never combine it with other currencies): first the currency's own news for the window (its name and the date), then its central bank decisions and data releases in the window. Check each page's publication date.
${FORMAT.replace('in the window that sources tie', 'during this week that sources tie')}
${RULES}`;
}
const AREA_EN = {'欧州': 'Europe', 'アジア・太平洋': 'Asia-Pacific', '米州': 'Americas', '中東・アフリカなど': 'Middle East, Africa and others'};
const MARKET_RULES = RULES.replace(/\{"found".*\}$/s, '{"found": true or false, "summary_ja": "...", "sources": [{"url": "...", "title": "...", "published": "YYYY-MM-DD or null"}], "confidence": "high" or "medium" or "low"}')
  .replace(/set "found" to false, leave "change_ja" and "view_ja" empty, and fill "pillar_ja" and "next_ja" only if your sources support them/, 'set "found" to false and leave "summary_ja" empty')
  .replace(/Facts in "pillar_ja" and "change_ja"/, 'Facts in "summary_ja"').replace(/The window events in "change_ja"/, 'The events in "summary_ja"');
const MARKET_FORMAT = `Write "summary_ja" in Japanese, in your own words, in plain words: the two to four things that moved currencies most (central banks, data with actual vs expected, stocks, oil, politics), with dates (M/D), then one sentence on which currencies gained or lost because of them. At most 260 characters.`;
function marketPrompt(a, prev, date) {
  const areas = a.areas.filter(z => z.avg != null).map(z => `${AREA_EN[z.name] || z.name}: ${z.avg.toFixed(2)}% (${z.up} of ${z.n} up)`).join('; ');
  return `Window: one day, ${date} (previous business day: ${prev}).
Across the 50 currencies we track, average moves by region were: ${areas}. The gap between commodity/emerging currencies and the yen/franc was ${a.risk == null ? 'n/a' : a.risk.toFixed(2) + '%'}.
Search the web for the main drivers of global currency markets on this day. Do ${MIN_SEARCHES} to ${SEARCHES} searches for this item alone: market wraps for the window (with the date), then the biggest central bank decisions and data releases in the window. Check each page's publication date.
${MARKET_FORMAT}
${MARKET_RULES}`;
}
function weekMarketPrompt(top, bottom, from, to) {
  return `Window: one week, from ${from} to ${to}.
Strongest currencies against the average of the 50 we track: ${top}. Weakest: ${bottom}.
Search the web for the main drivers of global currency markets during this week. Do ${MIN_SEARCHES} to ${SEARCHES} searches for this item alone: market wraps for the window (with the date), then the biggest central bank decisions and data releases in the window. Check each page's publication date.
${MARKET_FORMAT}
${MARKET_RULES}`;
}

/* ---------- 答えの確かめ ---------- */
const cut = (v, n) => String(v || '').replace(/「推測：」/g, '推測：').trim().slice(0, n);
function hostOf(u) { try { return new URL(u).hostname.replace(/^www\./, ''); } catch (e) { return null; } }
function okUrl(u) { // 出典に使える URL か（http/https、ふつうのドメイン名。例示用・手元のアドレスは使わない）
  let x; try { x = new URL(String(u || '').trim()); } catch (e) { return null; }
  if (!/^https?:$/.test(x.protocol) || !/\.[a-z]{2,}$/i.test(x.hostname) || /(^|\.)(example\.(com|org|net)|localhost)$/i.test(x.hostname) || /^[\d.]+$/.test(x.hostname)) return null;
  x.hash = ''; return x.toString();
}
function checkAnswer(text) {
  let j = null;
  const s = text.indexOf('{'), e = text.lastIndexOf('}');
  if (s >= 0 && e > s) { try { j = JSON.parse(text.slice(s, e + 1)); } catch (err) { j = null; } }
  const base = {found: false, sources: [], confidence: null};
  if (!j || typeof j !== 'object') return {...base, note: 'parse_error'};
  const seen = new Set();
  const src = (Array.isArray(j.sources) ? j.sources : []).map(x => {
    const u = okUrl(x && x.url); if (!u || seen.has(u)) return null; seen.add(u);
    const pub = /^\d{4}-\d{2}-\d{2}$/.test(String(x.published || '')) ? x.published : null;
    return {url: u, site: hostOf(u), title: cut(x.title, 140), published: pub};
  }).filter(Boolean).slice(0, 3);
  const has = src.length > 0, conf = ['high', 'medium', 'low'].includes(j.confidence) ? j.confidence : null;
  if (j.summary_ja != null) { // 市場全体
    const summary = cut(j.summary_ja, 320), found = j.found === true && !!summary && has;
    return {...base, found, summary: found ? summary : '', sources: found ? src : [], confidence: found ? conf : null,
      note: j.found === true && !has ? 'no_valid_source' : undefined};
  }
  const change = cut(j.change_ja, 220), found = j.found === true && !!change && has;
  // 出典が1つも残らないときは、柱・次に見るところも出さない（裏付けの無い文を載せない）
  return {...base, found,
    pillar: has ? cut(j.pillar_ja, 130) : '', change: found ? change : '', view: found ? cut(j.view_ja, 180) : '', next: has ? cut(j.next_ja, 110) : '',
    sources: has ? src : [], confidence: found ? conf : null,
    note: j.found === true && !has ? 'no_valid_source' : undefined};
}
const record = r => { // reasons.json に残す形
  const o = {found: !!r.found, sources: r.sources || [], confidence: r.confidence || null};
  for (const k of ['summary', 'pillar', 'change', 'view', 'next']) if (r[k]) o[k] = r[k];
  if (r.note) o.note = r.note;
  return o;
};

/* ---------- 週まとめの対象の週 ---------- */
const mondayOf = d => { const t = Date.parse(d + 'T00:00:00Z'), w = new Date(t).getUTCDay(); return new Date(t - ((w + 6) % 7) * 864e5).toISOString().slice(0, 10); };
const isFriday = d => new Date(Date.parse(d + 'T00:00:00Z')).getUTCDay() === 5;
// 終わった週：最新の日が金曜ならその週、そうでなければその前の週。to はその週の最後の営業日、from は前の週の最後の営業日
function lastFullWeek(endDate) {
  let tEnd;
  if (endDate) { tEnd = S.all.indexOf(endDate); if (tEnd < 1) throw new Error('その日のレートがありません: ' + endDate); }
  else if (isFriday(S.all[S.all.length - 1])) tEnd = S.all.length - 1;
  else { const m = mondayOf(S.all[S.all.length - 1]); tEnd = S.all.length - 1; while (tEnd >= 0 && mondayOf(S.all[tEnd]) >= m) tEnd--; }
  if (tEnd < 1) return null;
  const m2 = mondayOf(S.all[tEnd]); let tStart = tEnd; while (tStart >= 0 && mondayOf(S.all[tStart]) >= m2) tStart--;
  return tStart < 0 ? null : {from: S.all[tStart], to: S.all[tEnd]};
}
function weekJobs(w) {
  const row = scores(R.days[w.from], R.days[w.to]), n = row.filter(v => v != null).length;
  const list = C.map((c, i) => ({code: c, i, s: row[i], rank: rankOf(row, i), peg: !!(S.meta[c] && S.meta[c].peg)})).filter(x => x.s != null);
  const desc = list.slice().sort((a, b) => b.s - a.s), fmt = x => `${x.code} ${x.s > 0 ? '+' : ''}${x.s.toFixed(2)}%`;
  const jobs = [{kind: 'week', week: w, key: '_market', prompt: weekMarketPrompt(desc.filter(x => !x.peg).slice(0, 5).map(fmt).join(', '), desc.filter(x => !x.peg).slice(-5).reverse().map(fmt).join(', '), w.from, w.to)}];
  for (const x of desc) jobs.push(x.peg ? {kind: 'week', week: w, key: x.code, s: x.s, rank: x.rank, n, peg: S.meta[x.code].peg} // 固定の通貨は調べない（固定先と同じ動き）
    : {kind: 'week', week: w, key: x.code, s: x.s, rank: x.rank, n, prompt: weekPrompt(x, w.from, w.to, n)});
  return jobs;
}

/* ---------- 一覧づくり ---------- */
const jobId = j => `${j.kind === 'day' ? 'd' : 'w'}_${j.date || j.week.to}_${j.key || j.skip}`;
function planJobs(out) {
  const T = S.all.length, jobs = [];
  // 毎日の分（途中までの日は、残りだけ調べる）
  if (!argOf('--week')) {
    let days;
    if (argOf('--date')) { const t = S.all.indexOf(argOf('--date')); if (t < 1) throw new Error('その日のレートがありません: ' + argOf('--date')); days = [t]; }
    else { days = []; for (let t = T - 1; t >= Math.max(1, T - DAYS_BACK); t--) { const d = out.days[S.all[t]]; if (!d || (!d.mix && !dayDone(d))) days.push(t); } }
    for (const t of days) {
      const a = A.at(t), date = S.all[t], prev = S.all[t - 1], have = argOf('--date') ? null : out.days[date];
      if (a.mix) { jobs.push({kind: 'day', date, skip: 'mix'}); continue; }
      const picks = pickTargets(S, a), want = picks.map(x => x.code);
      const list = [{kind: 'day', date, want, key: '_market', prompt: marketPrompt(a, prev, date)},
        ...picks.map(x => ({kind: 'day', date, want, key: x.code, s: x.s, big: x.big, prompt: currencyPrompt(x, prev, date)}))];
      jobs.push(...list.filter(j => !have || retryDay(j.key === '_market' ? have.market : have.items[j.key])));
    }
  }
  // 週まとめ（終わった週を1回だけ。途中までの週は、残りだけ調べる）
  if (!argOf('--date')) {
    const w = lastFullWeek(argOf('--week')), have = w && !argOf('--week') ? out.weeks[w.to] : null;
    if (w && !(have && have.complete)) jobs.push(...weekJobs(w).filter(j => !have || retry(j.key === '_market' ? have.market : have.items[j.key])));
  }
  // 件数の上限（利用枠を使いすぎない。残りは次の回）
  const max = +(argOf('--max') || MAX_JOBS); let n = 0;
  return jobs.filter(j => !j.prompt || ++n <= max).map(j => ({id: jobId(j), ...j}));
}

/* ---------- 取り込み ---------- */
function ingest(planFile, dir) {
  const plan = JSON.parse(fs.readFileSync(planFile, 'utf8')), out = loadOut(), T = S.all.length;
  const cnt = {found: 0, notFound: 0, noSource: 0, missing: 0, bad: 0}, problems = [];
  for (const j of plan.jobs) {
    let slot;
    if (j.kind === 'day') slot = out.days[j.date] || (out.days[j.date] = {checked: null, mix: false, market: null, items: {}});
    else slot = out.weeks[j.week.to] || (out.weeks[j.week.to] = {from: j.week.from, to: j.week.to, checked: null, market: null, items: {}});
    if (j.want) slot.want = j.want;
    if (j.skip) { slot.mix = true; slot.checked = new Date().toISOString(); continue; }
    if (!j.prompt) { slot.items[j.key] = {found: false, peg: j.peg, s: round(j.s), rank: j.rank, n: j.n}; continue; }
    const f = path.join(dir, j.id + '.json');
    let r;
    if (!fs.existsSync(f)) { r = {found: false, sources: [], note: 'no_answer'}; cnt.missing++; problems.push(j.id + '：答えなし'); }
    else { r = checkAnswer(fs.readFileSync(f, 'utf8'));
      if (j.kind === 'day' && !r.found && !r.note) r.note = 'not_found'; // 毎日の分の「材料なし」は、次の回にもう1回調べる
      if (r.note === 'parse_error') { cnt.bad++; problems.push(j.id + '：JSON を読めない'); }
      else if (r.note === 'no_valid_source') { cnt.noSource++; problems.push(j.id + '：使える出典なし'); }
      else if (r.found) cnt.found++; else cnt.notFound++; }
    const rec = record(r), old = j.key === '_market' ? slot.market : slot.items[j.key];
    if (old && old.tries) rec.tries = old.tries; // 答えが無い・読めない回数（tries）と、材料なしの回数（late）は別に数える
    if (old && old.late) rec.late = old.late;
    if (RETRY_NOTES.includes(rec.note)) rec.tries = (rec.tries || 0) + 1; // TRIES 回で諦める
    if (rec.note === 'not_found') rec.late = (rec.late || 0) + 1; // LATE_TRIES 回で諦める
    if (j.key === '_market') slot.market = rec;
    else slot.items[j.key] = j.kind === 'day' ? {...rec, s: round(j.s), big: Math.round(j.big * 1000) / 1000} : {...rec, s: round(j.s), rank: j.rank, n: j.n};
    slot.checked = new Date().toISOString();
  }
  out.by = argOf('--by') || out.by || null;
  save(out, T);
  console.log(`取り込み：見つかった ${cnt.found}・材料なし ${cnt.notFound}・出典なし ${cnt.noSource}・答えなし ${cnt.missing}・読めない ${cnt.bad}`);
  for (const p of problems) console.log('  ' + p);
  return cnt;
}
function save(out, T) {
  const ok = x => x && !retry(x);
  // 全部そろったか（上限や失敗で途中までなら、次回に残りだけ調べる）
  for (const d of Object.values(out.days)) if (!d.mix) d.complete = dayDone(d);
  for (const d of Object.values(out.weeks)) { const want = weekSize(d); d.complete = !!ok(d.market) && want != null && Object.values(d.items).filter(ok).length >= want; }
  const cutDay = S.all[Math.max(0, T - KEEP_DAYS)];
  for (const k of Object.keys(out.days)) if (k < cutDay) delete out.days[k];
  const wk = Object.keys(out.weeks).sort(); for (const k of wk.slice(0, Math.max(0, wk.length - WEEKS_KEEP))) delete out.weeks[k];
  out.updated = S.all[T - 1];
  const sortObj = o => { const r = {}; for (const k of Object.keys(o).sort()) r[k] = o[k]; return r; };
  out.days = sortObj(out.days); out.weeks = sortObj(out.weeks);
  fs.mkdirSync(path.dirname(OUT), {recursive: true});
  fs.writeFileSync(OUT, JSON.stringify(out, null, 1) + '\n');
}
const RETRY_NOTES = ['no_answer', 'parse_error', 'api_error'];
const retry = x => !x || (RETRY_NOTES.includes(x.note) && (x.tries || 0) < TRIES); // まだ調べ直す項目か
const retryDay = x => retry(x) || (x.note === 'not_found' && (x.late || 0) < LATE_TRIES); // 毎日の分は「材料なし」も1回だけ調べ直す
const dayDone = d => [d.market, ...(d.want || []).map(c => d.items[c])].every(x => x && !retryDay(x)); // その日の分が全部そろったか（保存した complete は前の決まりで付けたものもあるので、毎回数え直す）
const round = v => v == null ? null : Math.round(v * 1000) / 1000;
const weekSize = d => { const a = R.days[d.from], b = R.days[d.to]; return a && b ? scores(a, b).filter(v => v != null).length : null; };

function main() {
  if (argOf('--ingest')) { if (!argOf('--answers')) throw new Error('--answers <答えのフォルダ> が要ります'); ingest(argOf('--ingest'), argOf('--answers')); return; }
  const jobs = planJobs(loadOut()), asks = jobs.filter(j => j.prompt);
  const line = `調べる件数 ${asks.length}件（毎日の分 ${asks.filter(j => j.kind === 'day').length}・週まとめ ${asks.filter(j => j.kind === 'week').length}）`;
  if (DRY) { for (const j of jobs) console.log(`--- ${j.id}${j.peg ? '（固定：' + j.peg + '）' : ''}\n${j.prompt || ''}`); console.log(line); return; }
  if (argOf('--plan')) {
    fs.mkdirSync(path.dirname(path.resolve(argOf('--plan'))), {recursive: true});
    fs.writeFileSync(argOf('--plan'), JSON.stringify({made: new Date().toISOString(), latest: S.all[S.all.length - 1], out: OUT, jobs}, null, 1) + '\n');
    console.log(jobs.length ? line : '調べる日・週はありません（直近はすべて済み）');
    for (const j of asks) console.log('  ' + j.id);
    return;
  }
  console.log('使い方：--plan <ファイル> / --ingest <ファイル> --answers <フォルダ> / --dry-run（ファイルの先頭の説明を参照）');
}

if (require.main === module) { try { main(); } catch (e) { console.error(e.message || e); process.exit(1); } }
module.exports = {checkAnswer, okUrl, currencyPrompt, marketPrompt, weekPrompt, weekMarketPrompt, lastFullWeek, planJobs, ingest, main};
