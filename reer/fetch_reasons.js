#!/usr/bin/env node
/* 「1日の動きの読み解き」に、ニュースの裏付け（理由1行＋出典リンク）をつける。
 *
 * 毎朝、strength-daily がレートを取り足したあとに動く。
 *   1. strength_rates.json から、まだ理由を調べていない直近の日を探す（最大 DAYS_BACK 営業日さかのぼる）
 *   2. その日に大きく動いた通貨を strength.js の pickTargets で選ぶ（1日平均4通貨ほど、最大10）
 *   3. 通貨ごとと、その日の為替市場全体について、Claude（Haiku）に Web 検索で理由を探させる
 *   4. 検索結果に実際に出てきた URL だけを出典として残し、reasons.json に保存する
 * 見つからなければ「理由不明」として保存する（無理に理由を作らない）。
 *
 * 必要なもの：環境変数 ANTHROPIC_API_KEY（GitHub の Secrets）。無ければ何もしないで終わる。
 * 費用の上限：1回の実行で調べる件数を MAX_CALLS、1件の検索回数を SEARCHES までにしている。
 * 使い方：node reer/fetch_reasons.js [--date 2026-12-16] [--dry-run]
 *   --dry-run：API を呼ばず、調べる通貨と問い合わせ文だけを表示する
 */
'use strict';
const fs = require('fs');
const path = require('path');
const {build, analyzer, pickTargets} = require('./strength.js');

const DIR = __dirname;
const RATES = path.join(DIR, 'strength_rates.json');
const OUT = path.join(DIR, 'reasons.json');
const MODEL = 'claude-haiku-5-5';
const SEARCHES = 3; // 1件あたりの Web 検索の上限
const MAX_CALLS = 24; // 1回の実行で問い合わせる件数の上限（費用の上限）
const DAYS_BACK = 3; // 理由が無い日を、直近から何営業日さかのぼって埋めるか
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
  try { return JSON.parse(fs.readFileSync(OUT, 'utf8')); } catch (e) { return {updated: null, model: MODEL, days: {}}; }
}

/* 問い合わせ文。理由は「その窓の中の記事が、その通貨の動きと結びつけているもの」だけに限る */
const RULES = `Rules:
- Our daily FX rates are snapshots taken once per UTC day, so news from the evening of the previous business day through the target day (any time zone) can explain the move.
- Only give a reason that a source you found ties to this move (for example a report on the currency's move that names the cause, or a central bank decision, data release or political event for that country that sources link to the currency). The source must be published between the previous business day and the day after the target day.
- Do not guess. If no such source is found, set "found" to false and leave "reason_ja" empty.
- Write "reason_ja" in Japanese, in your own words (never copy sentences), as one short sentence of at most 60 characters, plain words for a general reader.
- List only pages you actually saw in your search results, at most 2.
- Reply with JSON only, no other text:
{"found": true or false, "reason_ja": "...", "sources": [{"url": "...", "title": "...", "published": "YYYY-MM-DD or null"}], "confidence": "high" or "medium" or "low"}`;

function pairText(c, prev, date) {
  if (c === 'USD') {
    const e0 = rateOf(prev, 'EUR'), e1 = rateOf(date, 'EUR'), j0 = rateOf(prev, 'JPY'), j1 = rateOf(date, 'JPY');
    return e0 && e1 && j0 && j1 ? `EUR/USD moved from ${(1 / e0).toFixed(4)} to ${(1 / e1).toFixed(4)}, USD/JPY from ${j0.toFixed(2)} to ${j1.toFixed(2)}.` : '';
  }
  const a = rateOf(prev, c), b = rateOf(date, c);
  return a && b ? `USD/${c} moved from ${a.toPrecision(6)} to ${b.toPrecision(6)}.` : '';
}
const PART_EN = {usd: 'following the US dollar', risk: 'global risk mood', area: 'a move shared with its region', own: 'specific to this currency'};
function currencyPrompt(x, prev, date) {
  const dir = x.s > 0 ? 'strengthened' : 'weakened';
  return `Target day: ${date} (previous business day: ${prev}).
The ${nameEn(x.code)} (${x.code}) ${dir} by ${Math.abs(x.s).toFixed(2)}% against the average of the other currencies we track. ${pairText(x.code, prev, date)}
This was one of its largest daily moves of the past year (top ${Math.max(1, Math.round(x.big * 100))}%). Our statistical estimate says the biggest part was ${PART_EN[x.top] || 'specific to this currency'}.
Search the web for why ${x.code} moved this way on this day. Use at most ${SEARCHES} searches.
${RULES}`;
}
function marketPrompt(a, prev, date) {
  const AREA_EN = {'欧州': 'Europe', 'アジア・太平洋': 'Asia-Pacific', '米州': 'Americas', '中東・アフリカなど': 'Middle East, Africa and others'};
  const areas = a.areas.filter(z => z.avg != null).map(z => `${AREA_EN[z.name] || z.name}: ${z.avg.toFixed(2)}% (${z.up} of ${z.n} up)`).join('; ');
  return `Target day: ${date} (previous business day: ${prev}).
Across the currencies we track, average moves by region were: ${areas}. The gap between commodity/emerging currencies and the yen/franc was ${a.risk == null ? 'n/a' : a.risk.toFixed(2) + '%'}.
Search the web for the main drivers of global currency markets on this day (central banks, economic data, risk mood). Use at most ${SEARCHES} searches.
${RULES.replace('one short sentence of at most 60 characters', 'one or two short sentences of at most 120 characters in total')}`;
}

/* 応答から JSON を取り出し、出典を検索結果に出てきた URL だけに絞る */
function hostOf(u) { try { return new URL(u).hostname.replace(/^www\./, ''); } catch (e) { return null; } }
function normUrl(u) { try { const x = new URL(u); x.hash = ''; return x.toString().replace(/\/$/, ''); } catch (e) { return null; } }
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
  const base = {found: false, reason: '', sources: [], confidence: null, searches, stop: last.stop_reason || null};
  if (!j) return {...base, note: 'parse_error'};
  const src = (Array.isArray(j.sources) ? j.sources : []).map(x => {
    const u = normUrl(x && x.url), hit = u && seen.get(u);
    if (!hit) return null; // 検索結果に無い URL は使わない（作り話の出典を防ぐ）
    const pub = /^\d{4}-\d{2}-\d{2}$/.test(String(x.published || '')) ? x.published : null;
    return {url: x.url, site: hostOf(x.url), title: String(hit.title || x.title || '').slice(0, 140), published: pub};
  }).filter(Boolean).slice(0, 2);
  const reason = String(j.reason_ja || '').trim().slice(0, 140);
  const found = j.found === true && !!reason && src.length > 0;
  return {...base, found, reason: found ? reason : '', sources: found ? src : [], confidence: found ? (j.confidence || null) : null,
    note: j.found === true && !src.length ? 'no_valid_source' : undefined};
}

async function ask(client, prompt) {
  const messages = [{role: 'user', content: prompt}], got = [];
  for (let k = 0; k < 4; k++) { // 検索が長引いて一時停止（pause_turn）したら、そのまま続きを頼む
    const res = await client.messages.create({
      model: MODEL, max_tokens: 2000,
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

async function main() {
  const out = loadOut();
  const T = S.all.length;
  let days;
  if (argOf('--date')) { const t = S.all.indexOf(argOf('--date')); if (t < 1) throw new Error('その日のレートがありません: ' + argOf('--date')); days = [t]; }
  else { days = []; for (let t = T - 1; t >= Math.max(1, T - DAYS_BACK); t--) if (!out.days[S.all[t]]) days.push(t); }
  if (!days.length) { console.log('理由を調べる日はありません（直近はすべて済み）'); return; }

  const jobs = [];
  for (const t of days) {
    const a = A.at(t), date = S.all[t], prev = S.all[t - 1];
    if (a.mix) { jobs.push({t, date, skip: 'mix'}); continue; }
    jobs.push({t, date, key: '_market', prompt: marketPrompt(a, prev, date)});
    for (const x of pickTargets(S, a)) jobs.push({t, date, key: x.code, s: x.s, big: x.big, prompt: currencyPrompt(x, prev, date)});
  }
  if (DRY) { for (const j of jobs) console.log(`--- ${j.date} ${j.key || j.skip}\n${j.prompt || ''}`); return; }
  if (!process.env.ANTHROPIC_API_KEY) { console.log('ANTHROPIC_API_KEY が無いので、理由の取得は行いません'); return; }

  const Anthropic = require('@anthropic-ai/sdk');
  const client = new Anthropic({maxRetries: 2, timeout: 120000});
  let calls = 0, searches = 0, tin = 0, tout = 0;
  for (const j of jobs) {
    const day = out.days[j.date] || (out.days[j.date] = {checked: null, mix: false, market: null, items: {}});
    if (j.skip) { day.mix = true; day.checked = new Date().toISOString(); continue; }
    if (calls >= MAX_CALLS) { console.log('上限に達したので残りは次回:', j.date, j.key); continue; }
    calls++;
    let r;
    try { r = await ask(client, j.prompt); } catch (e) { console.log('失敗:', j.date, j.key, e.status || '', e.message); r = {found: false, reason: '', sources: [], note: 'api_error'}; }
    searches += r.searches || 0; if (r.usage) { tin += r.usage.in; tout += r.usage.out; }
    const rec = {found: r.found, reason: r.reason, sources: r.sources, confidence: r.confidence || null};
    if (r.note) rec.note = r.note;
    if (j.key === '_market') day.market = rec; else day.items[j.key] = {...rec, s: j.s, big: Math.round(j.big * 1000) / 1000};
    day.checked = new Date().toISOString();
    console.log(`${j.date} ${j.key}: ${r.found ? r.reason : '理由不明'}${r.note ? ' (' + r.note + ')' : ''} 検索${r.searches || 0}回`);
  }
  // 途中で失敗した日（api_error だけの日）は次回もう一度調べられるように消す
  for (const t of days) { const d = out.days[S.all[t]]; if (d && !d.mix) { const all = [d.market, ...Object.values(d.items)].filter(Boolean); if (all.length && all.every(x => x.note === 'api_error')) delete out.days[S.all[t]]; } }
  const cut = S.all[Math.max(0, T - KEEP_DAYS)];
  for (const k of Object.keys(out.days)) if (k < cut) delete out.days[k];
  out.updated = S.all[T - 1]; out.model = MODEL;
  const sorted = {}; for (const k of Object.keys(out.days).sort()) sorted[k] = out.days[k];
  out.days = sorted;
  fs.writeFileSync(OUT, JSON.stringify(out, null, 1) + '\n');
  console.log(`問い合わせ ${calls}件・検索 ${searches}回・入力 ${tin}・出力 ${tout} トークン`);
}

if (require.main === module) main().catch(e => { console.error(e); process.exit(1); });
module.exports = {parseAnswer, currencyPrompt, marketPrompt, main};
