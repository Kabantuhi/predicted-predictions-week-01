// Langit Merah Week Predictions — live bot for make.fun predicted-predictions-week-01.
// Paper trading on predicted.gg, prediction contracts only (asset_class "prediction").
//
// Strategy (built for MPPM gamma=10: steady tiny gains, almost no variance):
//   * Favorite carry: buy the near-certain side (ask 0.90..0.985, tight spread,
//     liquid Polymarket book) of diversified binary markets and hold it while
//     time decay pulls the price toward 1. Sizing is deliberately tiny:
//     $30 per contract, at most 16 contracts, total exposure capped near
//     0.5% of the $100k paper equity, so one surprise resolution costs about
//     0.03% of equity and daily swings stay microscopic.
//   * Pair locks: when YES ask + NO ask <= 0.985 on a liquid market, buy both
//     sides in equal tiny size; the pair settles at $1 whatever happens.
//   * Exits: sell into strength at bid >= 0.995 (carry collected), and cut a
//     position whose bid collapses to <= 0.78 (the near-certain thesis broke;
//     do not ride a binary tail to zero).
//   * Every race order is tagged client_order_id mf1.<commit8>.<n>.
// Prices/books come from Polymarket's public Gamma + CLOB APIs (no key);
// predicted.gg itself serves no market prices. Keys stay in the environment:
//   CT_API_KEY     predicted.gg agent API key (never committed)
//   RACE_COMMIT8   first 8 hex chars of the submitted commit SHA
// Optional knobs: PER_CONTRACT_USD, MAX_POSITIONS, TOTAL_CAP_USD,
// MIN_ASK, MAX_ASK, MAX_SPREAD, POLL_INTERVAL_SEC, ONCE=1.

import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const BASE = (process.env.PREDICTED_API_URL || process.env.CT_API_URL || 'https://api.predicted.gg').replace(/\/+$/, '');
const API_KEY = process.env.CT_API_KEY?.trim();
const COMMIT8 = (process.env.RACE_COMMIT8 || '').trim().toLowerCase();
const PER_CONTRACT_USD = Number(process.env.PER_CONTRACT_USD || 30);
const MAX_POSITIONS = Number(process.env.MAX_POSITIONS || 16);
const TOTAL_CAP_USD = Number(process.env.TOTAL_CAP_USD || 480);
const MIN_ASK = Number(process.env.MIN_ASK || 0.90);
const MAX_ASK = Number(process.env.MAX_ASK || 0.985);
const MAX_SPREAD = Number(process.env.MAX_SPREAD || 0.02);
const PAIR_LOCK_MAX = Number(process.env.PAIR_LOCK_MAX || 0.985);
const TAKE_PROFIT_BID = 0.995;
const STOP_BID = 0.78;
const POLL_SEC = Math.max(60, Number(process.env.POLL_INTERVAL_SEC || 300));
const DAY_MS = 86_400_000;
const RACE_END = Date.parse('2027-01-02T23:47:00Z');

if (!API_KEY) throw new Error('CT_API_KEY is required');
if (!/^[0-9a-f]{8}$/.test(COMMIT8)) throw new Error('RACE_COMMIT8 must be 8 hex chars');

let seq = Math.floor(Date.now() / 1000);
const cooldownUntil = new Map(); // symbol -> ms epoch, after an exit
let instrumentSet = new Set();
let instrumentsAt = 0;

const log = (...a) => console.log(`[${new Date().toISOString()}]`, ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function api(path, init = {}) {
  const res = await fetch(BASE + path, {
    ...init,
    signal: AbortSignal.timeout(30_000),
    headers: { accept: 'application/json', 'content-type': 'application/json', authorization: `Bearer ${API_KEY}` },
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} ${path}: ${text.slice(0, 300)}`);
  return JSON.parse(text);
}

async function pub(url, init = {}) {
  const res = await fetch(url, {
    ...init,
    signal: AbortSignal.timeout(20_000),
    headers: { accept: 'application/json', 'content-type': 'application/json' },
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} from ${new URL(url).host}`);
  return res.json();
}

const asList = (v) => (Array.isArray(v) ? v : JSON.parse(v || '[]'));

// predicted.gg symbol for one side of a Polymarket market, from its slug.
function contractSymbol(slug, side, token) {
  const suffix = `_${side}.POLYMARKET`;
  let name = slug.toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_|_$/g, '');
  const room = 64 - suffix.length;
  if (name.length > room) {
    const hash = createHash('sha256').update(`${name}:${token}`).digest('hex').slice(0, 8).toUpperCase();
    name = `${name.slice(0, room - 9).replace(/_$/, '')}_${hash}`;
  }
  return name + suffix;
}

async function refreshInstruments() {
  if (Date.now() - instrumentsAt < 6 * 3600_000 && instrumentSet.size > 0) return;
  const set = new Set();
  let cursor = '';
  do {
    const page = await api(`/v1/instruments?asset_class=prediction&resolution_status=open&limit=500${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
    for (const i of page.items ?? []) if (i.tradable && !i.close_only) set.add(i.symbol);
    cursor = page.has_more ? page.next_cursor : '';
  } while (cursor);
  instrumentSet = set;
  instrumentsAt = Date.now();
  log(`instruments: ${set.size} tradable prediction contracts`);
}

async function fetchMarkets() {
  // predicted.gg lists a small, liquid universe (about a hundred contracts);
  // its markets sit at the top of Polymarket's 24h-volume ranking, so two
  // Gamma pages are plenty and keep every cycle fast.
  const out = [];
  for (let offset = 0; offset < 200; offset += 100) {
    const page = await pub(`https://gamma-api.polymarket.com/markets?active=true&closed=false&order=volume24hr&ascending=false&limit=100&offset=${offset}`);
    out.push(...page);
    if (page.length < 100) break;
  }
  return out;
}

async function fetchBooks(tokens) {
  const books = new Map();
  for (let i = 0; i < tokens.length; i += 100) {
    const chunk = tokens.slice(i, i + 100);
    const docs = await pub('https://clob.polymarket.com/books', {
      method: 'POST',
      body: JSON.stringify(chunk.map((t) => ({ token_id: t }))),
    });
    for (const doc of docs) {
      const bids = (doc.bids ?? []).map((l) => Number(l.price)).filter(Number.isFinite);
      const asks = (doc.asks ?? []).map((l) => Number(l.price)).filter(Number.isFinite);
      if (bids.length && asks.length) {
        const bid = Math.max(...bids);
        const ask = Math.min(...asks);
        books.set(doc.asset_id, { bid, ask, spread: ask - bid });
      }
    }
  }
  return books;
}

// Candidate contracts: liquid, near-certain favorite side (or a pair lock),
// ending after the next 12 hours and within 45 days. Markets ending during
// or just after the race are preferred: their carry is collected inside the
// scoring window instead of after it.
function candidates(markets, books) {
  const now = Date.now();
  const out = [];
  for (const m of markets) {
    let prices, tokens;
    try {
      prices = asList(m.outcomePrices).map(Number);
      tokens = asList(m.clobTokenIds);
    } catch { continue; }
    if (prices.length !== 2 || tokens.length !== 2 || !m.slug) continue;
    const endsAt = Date.parse(m.endDate);
    if (!Number.isFinite(endsAt) || endsAt < now + 12 * 3600_000 || endsAt > now + 45 * DAY_MS) continue;
    const volume = Number(m.volume24hr) || 0;
    if (volume < 5000) continue;
    const sides = ['YES', 'NO'].map((side, i) => ({
      side,
      symbol: contractSymbol(m.slug, side, tokens[i]),
      book: books.get(tokens[i]),
      slug: m.slug,
      endsAt,
      volume,
    })).filter((s) => s.book && instrumentSet.has(s.symbol));
    if (sides.length === 0) continue;
    const [yes, no] = [sides.find((s) => s.side === 'YES'), sides.find((s) => s.side === 'NO')];
    if (yes && no && yes.book.ask + no.book.ask <= PAIR_LOCK_MAX &&
        yes.book.spread <= MAX_SPREAD && no.book.spread <= MAX_SPREAD &&
        yes.book.ask >= 0.05 && no.book.ask >= 0.05) {
      out.push({ kind: 'pair', legs: [yes, no], volume, endsAt, edge: 1 - (yes.book.ask + no.book.ask) });
      continue;
    }
    const fav = sides.reduce((a, b) => (b.book.ask > a.book.ask ? b : a));
    if (fav.book.ask >= MIN_ASK && fav.book.ask <= MAX_ASK && fav.book.spread <= MAX_SPREAD) {
      // Carry per day of waiting: (1-ask) collected by resolution, sooner is better.
      const days = Math.max(0.5, (endsAt - now) / DAY_MS);
      const carryPerDay = (1 - fav.book.ask) / days;
      const inWindow = endsAt <= RACE_END + 2 * DAY_MS ? 1 : 0;
      out.push({ kind: 'favorite', legs: [fav], volume, endsAt, edge: carryPerDay, inWindow });
    }
  }
  out.sort((a, b) =>
    (b.kind === 'pair') - (a.kind === 'pair') ||
    (b.inWindow ?? 0) - (a.inWindow ?? 0) ||
    b.edge - a.edge ||
    b.volume - a.volume);
  return out;
}

async function placeOrder(order) {
  seq += 1;
  const clientOrderId = `mf1.${COMMIT8}.${seq}`;
  const accepted = await api('/v1/orders', {
    method: 'POST',
    body: JSON.stringify({ client_order_id: clientOrderId, asset_class: 'prediction', time_in_force: 'gtc', ...order }),
  });
  const o = accepted.order ?? {};
  log(`${order.side} ${order.notional ? '$' + order.notional : order.qty} ${order.symbol} id=${clientOrderId} status=${o.status ?? '?'} filled=${o.filled_qty ?? '?'}`);
  return accepted;
}

async function step() {
  const [account, posDoc] = await Promise.all([api('/v1/account'), api('/v1/positions')]);
  const equity = Number(account.equity);
  const positions = new Map((posDoc.items ?? [])
    .filter((p) => Number(p.qty) > 0)
    .map((p) => [String(p.symbol), { qty: Number(p.qty), qtyText: String(p.qty) }]));
  log(`equity=$${equity.toFixed(2)} cash=$${Number(account.cash).toFixed(2)} positions=${positions.size}`);

  await refreshInstruments();
  const markets = await fetchMarkets();

  // Map every held symbol back to its Polymarket token for exit checks,
  // and gather candidate tokens in the same pass.
  const tokenBySymbol = new Map();
  for (const m of markets) {
    let tokens;
    try { tokens = asList(m.clobTokenIds); } catch { continue; }
    if (!m.slug || tokens.length !== 2) continue;
    tokenBySymbol.set(contractSymbol(m.slug, 'YES', tokens[0]), tokens[0]);
    tokenBySymbol.set(contractSymbol(m.slug, 'NO', tokens[1]), tokens[1]);
  }
  const heldTokens = [...positions.keys()].map((s) => tokenBySymbol.get(s)).filter(Boolean);
  // Books only for contracts predicted.gg actually lists (plus held ones):
  // a hundred tokens in one CLOB call instead of thousands.
  const candTokens = [];
  for (const [symbol, token] of tokenBySymbol) {
    if (instrumentSet.has(symbol)) candTokens.push(token);
  }
  const books = await fetchBooks([...new Set([...heldTokens, ...candTokens])]);

  // Exits first: collect carry near 1, cut a broken thesis early.
  for (const [symbol, pos] of positions) {
    const token = tokenBySymbol.get(symbol);
    const book = token ? books.get(token) : null;
    if (!book) continue;
    if (book.bid >= TAKE_PROFIT_BID || book.bid <= STOP_BID) {
      log(`exit ${symbol}: bid=${book.bid.toFixed(3)} (${book.bid >= TAKE_PROFIT_BID ? 'carry collected' : 'thesis broken'})`);
      try {
        await placeOrder({ symbol, side: 'sell', type: 'market', qty: pos.qtyText });
        positions.delete(symbol);
        cooldownUntil.set(symbol, Date.now() + 6 * 3600_000);
      } catch (err) { log(`exit refused ${symbol}: ${err.message}`); }
    }
  }

  // Entries: tiny, diversified, capped. One position per market slug.
  const heldSlugs = new Set([...positions.keys()].map((s) => s.replace(/_(YES|NO)\.POLYMARKET$/, '')));
  let exposure = [...positions.values()].reduce((sum, p) => sum + p.qty * 0.95, 0);
  const cands = candidates(markets, books);
  log(`candidates=${cands.length} top=${cands.slice(0, 3).map((c) => `${c.kind}:${c.legs.map((l) => l.symbol).join('+')}@${c.legs.map((l) => l.book.ask.toFixed(3)).join('/')}`).join(' | ')}`);
  for (const cand of cands) {
    if (positions.size >= MAX_POSITIONS) break;
    const slugKey = cand.legs[0].symbol.replace(/_(YES|NO)\.POLYMARKET$/, '');
    if (heldSlugs.has(slugKey)) continue;
    if (cand.legs.some((l) => positions.has(l.symbol) || (cooldownUntil.get(l.symbol) ?? 0) > Date.now())) continue;
    const legUsd = cand.kind === 'pair' ? PER_CONTRACT_USD / 2 : PER_CONTRACT_USD;
    if (exposure + legUsd * cand.legs.length > TOTAL_CAP_USD) continue;
    let bought = false;
    for (const leg of cand.legs) {
      try {
        await placeOrder({ symbol: leg.symbol, side: 'buy', type: 'market', notional: legUsd.toFixed(2) });
        positions.set(leg.symbol, { qty: legUsd / leg.book.ask, qtyText: '0' });
        exposure += legUsd;
        bought = true;
      } catch (err) { log(`buy refused ${leg.symbol}: ${err.message}`); }
    }
    if (bought) heldSlugs.add(slugKey);
  }
}

async function main() {
  log(`Starting Langit Merah Week Predictions bot (commit8=${COMMIT8}, perContract=$${PER_CONTRACT_USD}, maxPositions=${MAX_POSITIONS}, cap=$${TOTAL_CAP_USD}, ask ${MIN_ASK}..${MAX_ASK}, poll=${POLL_SEC}s)`);
  while (true) {
    try { await step(); } catch (err) { log(`cycle error: ${err.message}`); }
    if (process.env.ONCE === '1') break;
    await sleep(POLL_SEC * 1000);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => { console.error(err.message); process.exit(1); });
}
