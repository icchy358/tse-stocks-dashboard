#!/usr/bin/env node
/* 「1日の動きの読み解き」に、ニュースで確かめた要因の分析（4項目＋出典）をつける。
 *
 * 毎朝、strength-daily がレートを取り足したあとに動く。
 *   毎日：まだ調べていない直近の日（最大 DAYS_BACK 営業日さかのぼる）について、
 *         その日に大きく動いた通貨（strength.js の pickTargets：最大8通貨＋円・ドル）と、為替市場全体を調べる
 *   週1回：新しい週に入ったら、終わった週（前の週の最後の営業日→その週の最後の営業日）を、
 *         固定の通貨を除く全通貨と市場全体について調べる
 * 通貨ごとに、Claude（Haiku）に Web 検索をさせて、次の4項目を日本語で書かせる。
 *   柱：その通貨を動かす主な要因（政策金利・物価・景気・資源・政治など）
 *   この日（この週）に何が変わったか：出典の記事がその動きと結びつけている出来事
 *   読み解き：上の2つからの見方（推測を含む）
 *   次に見るところ：次の会合や指標など
 * 検索結果に実際に出てきた URL だけを出典として残し、reasons.json に保存する。
 * その日・その週の出来事が見つからなければ「見つからず」として保存する（推測で埋めない）。
 *
 * 必要なもの：環境変数 ANTHROPIC_API_KEY（GitHub の Secrets）。無ければ何もしないで終わる。
 * 費用の上限：1回の実行で問い合わせる件数を MAX_CALLS、1件の検索回数を SEARCHES までにしている。
 * 使い方：node reer/fetch_reasons.js [--date 2026-12-16] [--week 2026-12-11] [--dry-run]
 *   --date：その日だけ（毎日の分）を調べる　--week：その日で終わる週（週まとめ）だけを調べる
 *   --dry-run：API を呼ばず、調べる通貨と問い合わせ文だけを表示する
 */
'use strict';
const fs = require('fs');
const path = require('path');
const {build, analyzer, pickTargets, scores, rankOf} = require('./strength.js');

const DIR = __dirname;
const RATES = path.join(DIR, 'strength_rates.json');
const OUT = path.join(DIR, 'reasons.json');
const MODEL = 'claude-haiku-5-5';
const SEARCHES = 4; // 1件あたりの Web 検索の上限
const MAX_CALLS = 70; // 1回の実行で問い合わせる件数の上限（費用の上限。週まとめの日は約45件＋毎日の分）
const TRIES = 3; // 失敗した項目を調べ直す回数の上限
const TIME_LIMIT = 30 * 60 * 1000; // これを過ぎたら新しい問い合わせを始めない（残りは次回）
const WEEKS_KEEP = 120; // 週まとめを何週分残すか
const DAYS_BACK = 3; // 要因が無い日・途中までの日を、直近から何営業日さかのぼって埋めるか
const KEEP_DAYS = 800; // これより古い日の理由は消す（ファイルを大きくしない）

const args = process.argv.slice(2);
const argOf = k => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : null; };
const DRY = args.includes('--dry-run');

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
  return {updated: o.updated || null, model: o.model || MODEL, days: o.days || {}, weeks: o.weeks || {}};
}

/* ---------- 問い合わせ文 ---------- */
// 4項目の書き方。事実は検索で見つけた出典にあるものだけ、読み解きは推測と分かる書き方にする
const FORMAT = `Write in Japanese, in your own words (never copy sentences), in plain words for a general reader:
- "pillar_ja": what usually drives this currency now (policy rate and the central bank's direction, inflation, growth, rate gap with the US, commodities, politics, capital flows). Mention current figures only if your sources state them. One or two sentences, at most 100 characters.
- "change_ja": what changed in the window that sources tie to this move (decisions, data releases with actual vs expected, political events, flows). Include dates (M/D). One to three sentences, at most 180 characters. Empty if nothing found.
- "view_ja": your own reading of why the currency moved this much compared with others, based on the facts above. Clearly mark guesses with 「推測：」 at the start of the guessing part. One or two sentences, at most 140 characters.
- "next_ja": what to watch next (upcoming central bank meetings, data, events, with dates if known). One sentence, at most 80 characters.`;
const RULES = `Rules:
- Our FX rates are snapshots taken once per UTC day, so news from the evening before the window starts through the end of the window (any time zone) can explain the move.
- Facts in "pillar_ja" and "change_ja" must come from pages you found in this search. Never state a figure or event you did not see in a source.
- The window events in "change_ja" must be published between the day before the window and the day after the window ends.
- If you find nothing in the window that sources tie to this currency, set "found" to false, leave "change_ja" and "view_ja" empty, and fill "pillar_ja" and "next_ja" only if your sources support them.
- List only pages you actually saw in your search results, at most 3, the most useful first.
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
Search the web for why ${x.code} moved this way on this day, and for what drives it now. Use at most ${SEARCHES} searches.
${FORMAT}
${RULES}`;
}
function weekPrompt(x, from, to, n) {
  const dir = x.s > 0 ? 'strengthened' : 'weakened';
  return `Window: one week, from ${from} to ${to} (both are business days; the move is from the first to the last).
The ${nameEn(x.code)} (${x.code}) ${dir} by ${Math.abs(x.s).toFixed(2)}% against the average of the other ${n - 1} currencies we track, ranking ${x.rank} of ${n} (1 = strongest). ${pairText(x.code, from, to)}
Search the web for why ${x.code} moved this way during this week, and for what drives it now. Use at most ${SEARCHES} searches.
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
Search the web for the main drivers of global currency markets on this day. Use at most ${SEARCHES} searches.
${MARKET_FORMAT}
${MARKET_RULES}`;
}
function weekMarketPrompt(top, bottom, from, to) {
  return `Window: one week, from ${from} to ${to}.
Strongest currencies against the average of the 50 we track: ${top}. Weakest: ${bottom}.
Search the web for the main drivers of global currency markets during this week. Use at most ${SEARCHES} searches.
${MARKET_FORMAT}
${MARKET_RULES}`;
}

/* ---------- 応答の読み取り ---------- */
// JSON を取り出し、出典を検索結果に出てきた URL だけに絞る（作り話の出典を防ぐ）
function hostOf(u) { try { return new URL(u).hostname.replace(/^www\./, ''); } catch (e) { return null; } }
function normUrl(u) { try { const x = new URL(u); x.hash = ''; return x.toString().replace(/\/$/, ''); } catch (e) { return null; } }
const cut = (v, n) => String(v || '').trim().slice(0, n);
function parseAnswer(msgs) {
  const seen = new Map(); let text = '', searches = 0;
  for (const m of msgs) for (const b of m.content || []) {
    if (b.type === 'server_tool_use' && b.name === 'web_search') searches++;
    if (b.type === 'web_search_tool_result' && Array.isArray(b.content)) for (const r of b.content) if (r && r.url) seen.set(normUrl(r.url), {title: r.title || '', page_age: r.page_age || null});
    if (b.type === 'text') text += b.text;
  }
  const last = msgs[msgs.length - 1] || {};
  let j = null;
  const s = text.indexOf('{'), e = text.lastIndexOf('}');
  if (s >= 0 && e > s) { try { j = JSON.parse(text.slice(s, e + 1)); } catch (err) { j = null; } }
  const base = {found: false, sources: [], confidence: null, searches, stop: last.stop_reason || null};
  if (!j) return {...base, note: 'parse_error'};
  const src = (Array.isArray(j.sources) ? j.sources : []).map(x => {
    const u = normUrl(x && x.url), hit = u && seen.get(u);
    if (!hit) return null; // 検索結果に無い URL は使わない
    const pub = /^\d{4}-\d{2}-\d{2}$/.test(String(x.published || '')) ? x.published : null;
    return {url: x.url, site: hostOf(x.url), title: String(hit.title || x.title || '').slice(0, 140), published: pub};
  }).filter(Boolean).slice(0, 3);
  const has = src.length > 0;
  if (j.summary_ja != null) { // 市場全体
    const summary = cut(j.summary_ja, 320), found = j.found === true && !!summary && has;
    return {...base, found, summary: found ? summary : '', sources: found ? src : [], confidence: found ? (j.confidence || null) : null,
      note: j.found === true && !has ? 'no_valid_source' : undefined};
  }
  const change = cut(j.change_ja || j.reason_ja, 220), found = j.found === true && !!change && has;
  // 出典が1つも残らないときは、柱・次に見るところも出さない（裏付けの無い文を載せない）
  return {...base, found,
    pillar: has ? cut(j.pillar_ja, 130) : '', change: found ? change : '', view: found ? cut(j.view_ja, 180) : '', next: has ? cut(j.next_ja, 110) : '',
    sources: has ? src : [], confidence: found ? (j.confidence || null) : null,
    note: j.found === true && !has ? 'no_valid_source' : undefined};
}

async function ask(client, prompt) {
  const messages = [{role: 'user', content: prompt}], got = [];
  for (let k = 0; k < 4; k++) { // 検索が長引いて一時停止（pause_turn）したら、そのまま続きを頼む
    const res = await client.messages.create({
      model: MODEL, max_tokens: 3000,
      tools: [{type: 'web_search_20250305', name: 'web_search', max_uses: SEARCHES}],
      messages,
    });
    got.push(res);
    if (res.stop_reason !== 'pause_turn') break;
    messages.push({role: 'assistant', content: res.content});
  }
  const usage = got.reduce((u, r) => ({in: u.in + (r.usage.input_tokens || 0), out: u.out + (r.usage.output_tokens || 0)}), {in: 0, out: 0});
  return {...parseAnswer(got), usage};
}
const record = r => { // reasons.json に残す形
  const o = {found: !!r.found, sources: r.sources || [], confidence: r.confidence || null};
  for (const k of ['summary', 'pillar', 'change', 'view', 'next']) if (r[k]) o[k] = r[k];
  if (r.note) o.note = r.note;
  return o;
};

/* ---------- 週まとめの対象の週 ---------- */
const mondayOf = d => { const t = Date.parse(d + 'T00:00:00Z'), w = new Date(t).getUTCDay(); return new Date(t - ((w + 6) % 7) * 864e5).toISOString().slice(0, 10); };
// 終わった週：最新の日より前の週の、最後の営業日（to）と、その前の週の最後の営業日（from）
function lastFullWeek(endDate) {
  let tEnd;
  if (endDate) { tEnd = S.all.indexOf(endDate); if (tEnd < 1) throw new Error('その日のレートがありません: ' + endDate); }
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

async function main() {
  const out = loadOut();
  const T = S.all.length;
  const jobs = [];
  // 毎日の分（途中までの日は、残りだけ調べる）
  if (!argOf('--week')) {
    let days;
    if (argOf('--date')) { const t = S.all.indexOf(argOf('--date')); if (t < 1) throw new Error('その日のレートがありません: ' + argOf('--date')); days = [t]; }
    else { days = []; for (let t = T - 1; t >= Math.max(1, T - DAYS_BACK); t--) { const d = out.days[S.all[t]]; if (!d || (!d.mix && !d.complete)) days.push(t); } }
    for (const t of days) {
      const a = A.at(t), date = S.all[t], prev = S.all[t - 1], have = argOf('--date') ? null : out.days[date];
      if (a.mix) { jobs.push({kind: 'day', date, skip: 'mix'}); continue; }
      const picks = pickTargets(S, a), want = picks.map(x => x.code);
      const list = [{kind: 'day', date, want, key: '_market', prompt: marketPrompt(a, prev, date)},
        ...picks.map(x => ({kind: 'day', date, want, key: x.code, s: x.s, big: x.big, prompt: currencyPrompt(x, prev, date)}))];
      jobs.push(...list.filter(j => !have || retry(j.key === '_market' ? have.market : have.items[j.key])));
    }
  }
  // 週まとめ（新しい週に入ったら、終わった週の分を1回だけ。途中までの週は、残りだけ調べる）
  if (!argOf('--date')) {
    const w = lastFullWeek(argOf('--week')), have = w && !argOf('--week') ? out.weeks[w.to] : null;
    if (w && !(have && have.complete)) jobs.push(...weekJobs(w).filter(j => !have || retry(j.key === '_market' ? have.market : have.items[j.key])));
  }
  if (!jobs.length) { console.log('調べる日・週はありません（直近はすべて済み）'); return; }
  if (DRY) { for (const j of jobs) console.log(`--- ${j.kind} ${j.date || j.week.to} ${j.key || j.skip}${j.peg ? '（固定：' + j.peg + '）' : ''}\n${j.prompt || ''}`); console.log(`問い合わせ予定 ${jobs.filter(j => j.prompt).length}件`); return; }
  if (!process.env.ANTHROPIC_API_KEY) { console.log('ANTHROPIC_API_KEY が無いので、要因の取得は行いません'); return; }

  const Anthropic = require('@anthropic-ai/sdk');
  const client = new Anthropic({maxRetries: 2, timeout: 180000});
  const t0 = Date.now();
  let calls = 0, searches = 0, tin = 0, tout = 0;
  for (const j of jobs) {
    let slot;
    if (j.kind === 'day') slot = out.days[j.date] || (out.days[j.date] = {checked: null, mix: false, market: null, items: {}});
    else slot = out.weeks[j.week.to] || (out.weeks[j.week.to] = {from: j.week.from, to: j.week.to, checked: null, market: null, items: {}});
    if (j.want) slot.want = j.want;
    if (j.skip) { slot.mix = true; slot.checked = new Date().toISOString(); continue; }
    if (!j.prompt) { slot.items[j.key] = {found: false, peg: j.peg, s: round(j.s), rank: j.rank, n: j.n}; continue; }
    if (calls >= MAX_CALLS || Date.now() - t0 > TIME_LIMIT) { console.log('上限に達したので残りは次回:', j.kind, j.date || j.week.to, j.key); continue; }
    calls++;
    let r;
    try { r = await ask(client, j.prompt); } catch (e) { console.log('失敗:', j.kind, j.date || j.week.to, j.key, e.status || '', e.message); r = {found: false, sources: [], note: 'api_error'}; }
    searches += r.searches || 0; if (r.usage) { tin += r.usage.in; tout += r.usage.out; }
    const rec = record(r), old = j.key === '_market' ? slot.market : slot.items[j.key];
    if (rec.note === 'api_error') rec.tries = ((old && old.tries) || 0) + 1; // 失敗は数え、TRIES 回で諦める
    if (j.key === '_market') slot.market = rec;
    else slot.items[j.key] = j.kind === 'day' ? {...rec, s: round(j.s), big: Math.round(j.big * 1000) / 1000} : {...rec, s: round(j.s), rank: j.rank, n: j.n};
    slot.checked = new Date().toISOString();
    console.log(`${j.kind} ${j.date || j.week.to} ${j.key}: ${r.found ? (r.change || r.summary) : '見つからず'}${r.note ? ' (' + r.note + ')' : ''} 検索${r.searches || 0}回`);
    save(out, T); // 途中で止められても、そこまでの分は残す
  }
  save(out, T);
  console.log(`問い合わせ ${calls}件・検索 ${searches}回・入力 ${tin}・出力 ${tout} トークン・${Math.round((Date.now() - t0) / 1000)}秒`);
}
function save(out, T) {
  const ok = x => x && !retry(x);
  // 全部そろったか（上限や失敗で途中までなら、次回に残りだけ調べる）
  for (const d of Object.values(out.days)) if (!d.mix) d.complete = ok(d.market) && (d.want || []).every(c => ok(d.items[c]));
  for (const d of Object.values(out.weeks)) { const want = weekSize(d); d.complete = ok(d.market) && want != null && Object.values(d.items).filter(ok).length >= want; }
  const cutDay = S.all[Math.max(0, T - KEEP_DAYS)];
  for (const k of Object.keys(out.days)) if (k < cutDay) delete out.days[k];
  const wk = Object.keys(out.weeks).sort(); for (const k of wk.slice(0, Math.max(0, wk.length - WEEKS_KEEP))) delete out.weeks[k];
  out.updated = S.all[T - 1]; out.model = MODEL;
  const sortObj = o => { const r = {}; for (const k of Object.keys(o).sort()) r[k] = o[k]; return r; };
  out.days = sortObj(out.days); out.weeks = sortObj(out.weeks);
  fs.writeFileSync(OUT, JSON.stringify(out, null, 1) + '\n');
}
const retry = x => !x || (x.note === 'api_error' && (x.tries || 0) < TRIES); // まだ調べ直す項目か
const round = v => v == null ? null : Math.round(v * 1000) / 1000;
const weekSize = d => { const a = R.days[d.from], b = R.days[d.to]; return a && b ? scores(a, b).filter(v => v != null).length : null; };

if (require.main === module) main().catch(e => { console.error(e); process.exit(1); });
module.exports = {parseAnswer, currencyPrompt, marketPrompt, weekPrompt, weekMarketPrompt, lastFullWeek, main};
