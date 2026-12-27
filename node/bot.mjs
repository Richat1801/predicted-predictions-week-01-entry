// Steady Probability — a low-variance prediction-market race bot.
//
// Scoring is annualized MPPM at gamma = 10 over UTC daily splits, which
// punishes variance and drawdown far more than it rewards raw return. So
// this bot does the boring thing on purpose:
//
//   * It buys many small positions in near-certain binary contracts
//     (ask roughly 0.84–0.985) that resolve inside, or just after, the
//     race window. A contract bought at 0.95 that settles at $1 earns
//     about 5.3% with very little day-to-day mark movement.
//   * No single position exceeds ~3.5% of equity (the venue cap is 25%),
//     no event cluster exceeds ~8%, and at least ~40% of equity stays in
//     cash. One surprise outcome therefore costs a few percent at most,
//     never ruin.
//   * Coin-flip contracts near 0.50, wide books, and thin markets are
//     skipped: they add variance without a compensating edge.
//   * Winners are harvested when the bid reaches 0.995 (the last half
//     cent is not worth the tail risk), and a position whose price falls
//     far below entry is cut, because a near-certain contract repricing
//     hard usually knows something we do not.
//   * After each settlement wave the freed cash is redeployed into the
//     next set of near-certain contracts the venue lists, so the book
//     keeps earning through the whole week instead of sitting flat.
//
// Prices: predicted.gg serves no quotes, so the bot reads the public
// Polymarket gamma + CLOB book endpoints (no key) and maps each market to
// the symbol predicted.gg lists for it. Orders themselves go only to
// predicted.gg, always asset_class "prediction", always tagged
// client_order_id "mf1.<commit8>.<n>" with a persisted counter.
//
// Environment (never commit keys):
//   CT_API_KEY        predicted.gg agent key            (required)
//   RACE_COMMIT8      first 8 hex of submitted commit   (required)
//   PREDICTED_API_URL optional, default https://api.predicted.gg
//   STATE_FILE        optional restart-safe state path
//   POLL_SEC          optional cycle seconds, default 300
//   DRY_RUN=1         print the plan, place no orders
//   ONCE=1            run one cycle and exit

import { createHash } from 'node:crypto';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const DEADLINE_MS = Date.parse('2027-01-02T23:47:00Z');
const NO_NEW_BUYS_MS = DEADLINE_MS - 6 * 3600_000; // wind down into the lock
const DAY_MS = 86_400_000;

// --- strategy constants -------------------------------------------------
const ASK_MIN = 0.82; // below this the outcome is genuinely in doubt
const ASK_MAX = 0.992; // above this the remaining upside is dust
const SPREAD_MAX = 0.035;
const VOLUME_MIN = 3_000; // 24h Polymarket volume, dollars
const MAX_POSITIONS = 24;
const MIN_POSITIONS = 14;
const TARGET_DEPLOYED = 0.62; // fraction of equity working at any time
const MAX_POSITION_FRAC = 0.038;
const MAX_CLUSTER_FRAC = 0.10;
const MAX_ORDER_FRAC = 0.04; // venue allows 0.25; we stay far under
const TAKE_PROFIT_BID = 0.995;
const CUT_DROP = 0.14; // exit if price falls this far below entry...
const CUT_FLOOR = 0.78; // ...and under this absolute level
const MIN_NOTIONAL = 250; // dollars; venue min qty is 5 contracts
const TRANCHE_NOTIONAL = 450; // build positions in slices: the book is thin,
// so one large limit order only partially fills and then sits resting;
// small tranches each cycle walk the depth as it replenishes.
const MAX_ORDERS_PER_CYCLE = 16;

const here = dirname(fileURLToPath(import.meta.url));

function need(name) {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`missing environment variable ${name}`);
  return value;
}

function stamp() {
  return new Date().toISOString();
}

function log(...args) {
  console.log(`[${stamp()}]`, ...args);
}

// --- persistent state ---------------------------------------------------
// seq must never repeat a client_order_id across restarts (the venue
// refuses a reused id), and entries remember our cost basis for exits.
function loadState(path) {
  if (existsSync(path)) {
    try {
      const parsed = JSON.parse(readFileSync(path, 'utf8'));
      if (parsed && typeof parsed.seq === 'number') return parsed;
    } catch {
      log('state file unreadable, starting fresh');
    }
  }
  return { seq: Math.floor(Date.now() / 1000), entries: {}, cycles: 0, marketCache: {} };
}

function saveState(path, state) {
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n', { mode: 0o600 });
  renameSync(tmp, path);
}

// --- predicted.gg API ---------------------------------------------------
async function api(cfg, path, init = {}) {
  const res = await fetch(`${cfg.base}${path}`, {
    ...init,
    signal: AbortSignal.timeout(30_000),
    headers: {
      authorization: `Bearer ${cfg.apiKey}`,
      accept: 'application/json',
      'content-type': 'application/json',
      ...(init.headers ?? {}),
    },
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} ${path}: ${text.slice(0, 300)}`);
  return JSON.parse(text);
}

async function listInstruments(cfg) {
  const items = [];
  let cursor = '';
  do {
    const page = await api(
      cfg,
      `/v1/instruments?asset_class=prediction&resolution_status=open&limit=500` +
        (cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''),
    );
    items.push(...(page.items ?? []));
    cursor = page.has_more ? page.next_cursor : '';
  } while (cursor);
  return items.filter((i) => i.tradable && !i.close_only);
}

// --- Polymarket public prices ------------------------------------------
// predicted.gg names a contract after the Polymarket slug, uppercased,
// non-alphanumerics folded to underscores, truncated to 64 chars with a
// short hash of name+token when it would overflow. Reproduce that naming
// so a listed symbol can be matched back to its market and token.
function contractSymbol(slug, side, token) {
  const suffix = `_${side}.POLYMARKET`;
  let name = slug.toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_+|_+$/g, '');
  const room = 64 - suffix.length;
  if (name.length > room) {
    const hash = createHash('sha256').update(`${name}:${token}`).digest('hex').slice(0, 8).toUpperCase();
    name = `${name.slice(0, room - 9).replace(/_+$/, '')}_${hash}`;
  }
  return name + suffix;
}

function jsonList(value) {
  if (Array.isArray(value)) return value;
  try {
    return JSON.parse(value || '[]');
  } catch {
    return [];
  }
}

// Scan the most-traded active Polymarket markets and index the ones whose
// derived symbol the venue actually lists for this race. Pages are fetched
// five at a time (each page is ~700KB), and matches are cached in state:
// a symbol's token never changes, so later cycles only scan for symbols
// the venue has newly listed.
async function scanMarkets(wantedSymbols, cache) {
  const found = new Map();
  for (const symbol of wantedSymbols) {
    if (cache[symbol]) found.set(symbol, cache[symbol]);
  }
  if (found.size >= wantedSymbols.size) return found;
  const offsets = [];
  for (let offset = 0; offset < 2000; offset += 100) offsets.push(offset);
  for (let i = 0; i < offsets.length && found.size < wantedSymbols.size; i += 5) {
    const pages = await Promise.all(
      offsets.slice(i, i + 5).map(async (offset) => {
        const url =
          'https://gamma-api.polymarket.com/markets?active=true&closed=false' +
          `&order=volume24hr&ascending=false&limit=100&offset=${offset}`;
        const res = await fetch(url, { signal: AbortSignal.timeout(30_000), headers: { accept: 'application/json' } });
        if (!res.ok) throw new Error(`gamma HTTP ${res.status}`);
        return res.json();
      }),
    );
    let exhausted = false;
    for (const markets of pages) {
      if (!Array.isArray(markets) || markets.length === 0) {
        exhausted = true;
        continue;
      }
      for (const market of markets) {
        const tokens = jsonList(market.version === 'v2' ? market.positionIds : market.clobTokenIds);
        if (!market.slug || tokens.length !== 2) continue;
        for (const [index, side] of ['YES', 'NO'].entries()) {
          const symbol = contractSymbol(market.slug, side, tokens[index]);
          if (wantedSymbols.has(symbol) && !found.has(symbol)) {
            const record = {
              symbol,
              token: tokens[index],
              question: market.question ?? '',
              volume24h: Number(market.volume24hr) || 0,
              endsAt: Date.parse(market.endDate ?? ''),
            };
            found.set(symbol, record);
            cache[symbol] = record;
          }
        }
      }
      if (markets.length < 100) exhausted = true;
    }
    if (exhausted) break;
  }
  return found;
}

// Best bid/ask for a batch of tokens from the public CLOB.
async function fetchBooks(tokens) {
  const books = new Map();
  // Small parallel batches: one 100-token request is slow enough to time
  // out, while five 25-token requests return together comfortably.
  const batches = [];
  for (let i = 0; i < tokens.length; i += 25) batches.push(tokens.slice(i, i + 25));
  const docs = await Promise.all(
    batches.map(async (batch) => {
      const res = await fetch('https://clob.polymarket.com/books', {
        method: 'POST',
        signal: AbortSignal.timeout(45_000),
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify(batch.map((token_id) => ({ token_id }))),
      });
      if (!res.ok) throw new Error(`clob books HTTP ${res.status}`);
      return res.json();
    }),
  );
  for (const page of docs) {
    for (const doc of page) {
      const bids = (doc.bids ?? []).map((l) => Number(l.price)).filter(Number.isFinite);
      const asks = (doc.asks ?? []).map((l) => Number(l.price)).filter(Number.isFinite);
      if (bids.length && asks.length) {
        books.set(doc.asset_id, { bid: Math.max(...bids), ask: Math.min(...asks) });
      }
    }
  }
  return books;
}

// --- candidate scoring --------------------------------------------------
// Correlated contracts (same country crisis, same election, same coin)
// must not stack up: bucket by the first distinctive keyword.
const CLUSTER_WORDS = ['CUBA', 'IRAN', 'BITCOIN', 'FRENCH', 'FED', 'UKRAINE', 'ISRAEL', 'EPL', 'ENGLISH', 'PRESIDENT', 'REPUBLICAN', 'DEMOCRATIC'];

function clusterOf(symbol, eventId) {
  for (const word of CLUSTER_WORDS) if (symbol.includes(word)) return word;
  return eventId || symbol;
}

// Rank by expected log-growth per unit of variance, with bonuses for
// resolving inside the window (settlement locks the gain into a daily
// split) and for liquidity. Near-certain but not dust-priced wins.
function scoreCandidate(c, now) {
  const p = c.ask; // market-implied probability, roughly
  const edge = (1 - p) / p; // return if it settles at $1
  const variance = p * (1 - p);
  let score = edge / Math.sqrt(variance + 0.002);
  if (c.endsAt > now && c.endsAt <= DEADLINE_MS) score *= 1.6;
  else if (c.endsAt > DEADLINE_MS && c.endsAt <= DEADLINE_MS + 10 * DAY_MS) score *= 1.15;
  score *= 1 + Math.min(0.5, Math.log10(Math.max(10, c.volume24h)) / 10);
  score *= 1 - Math.min(0.6, c.spread * 8);
  return score;
}

function pickCandidates(instruments, markets, books, now) {
  const bySymbol = new Map(instruments.map((i) => [i.symbol, i]));
  const candidates = [];
  for (const market of markets.values()) {
    const book = books.get(market.token);
    const instrument = bySymbol.get(market.symbol);
    if (!book || !instrument) continue;
    const spread = book.ask - book.bid;
    if (book.ask < ASK_MIN || book.ask > ASK_MAX) continue;
    if (spread > SPREAD_MAX) continue;
    if (market.volume24h < VOLUME_MIN) continue;
    if (!Number.isFinite(market.endsAt) || market.endsAt < now + 6 * 3600_000) continue;
    // A contract resolving months after the deadline only contributes its
    // mark drift this week, while carrying full repricing variance. Only
    // near-certain long-dated contracts are worth that trade.
    if (market.endsAt > DEADLINE_MS + 45 * DAY_MS && book.ask < 0.95) continue;
    const candidate = {
      ...market,
      bid: book.bid,
      ask: book.ask,
      spread,
      eventId: instrument.event_id ?? '',
      minQty: Number(instrument.min_qty) || 5,
      priceIncrement: Number(instrument.price_increment) || 0.001,
      cluster: clusterOf(market.symbol, instrument.event_id),
    };
    candidate.score = scoreCandidate(candidate, now);
    candidates.push(candidate);
  }
  return candidates.sort((a, b) => b.score - a.score);
}

// --- orders -------------------------------------------------------------
async function placeOrder(cfg, state, order) {
  state.seq += 1;
  const clientOrderId = `mf1.${cfg.commit8}.${state.seq}`;
  const body = { client_order_id: clientOrderId, asset_class: 'prediction', time_in_force: 'gtc', ...order };
  if (cfg.dryRun) {
    log('DRY', JSON.stringify(body));
    return { dry: true, clientOrderId };
  }
  const accepted = await api(cfg, '/v1/orders', { method: 'POST', body: JSON.stringify(body) });
  log(
    `${body.side} ${body.symbol} qty=${body.qty ?? '-'} limit=${body.limit_price ?? 'mkt'}` +
      ` id=${clientOrderId} status=${accepted.order?.status ?? 'accepted'}`,
  );
  return { accepted, clientOrderId };
}

function floor2(n) {
  return (Math.floor(n * 100 + 1e-9) / 100).toFixed(2);
}

// --- one strategy cycle -------------------------------------------------
async function cycle(cfg, state) {
  const now = Date.now();
  const [account, positionDoc, instruments, orderDoc] = await Promise.all([
    api(cfg, '/v1/account'),
    api(cfg, '/v1/positions'),
    listInstruments(cfg),
    api(cfg, '/v1/orders?limit=500'),
  ]);
  // Resting buy orders are committed capital even before they fill; count
  // their unfilled remainder as deployed so cycles never stack orders
  // past the target while earlier tranches are still working.
  const resting = new Map();
  for (const order of orderDoc.items ?? []) {
    if (order.side !== 'buy' || order.asset_class !== 'prediction') continue;
    if (!['accepted', 'open', 'partially_filled', 'pending'].includes(order.status)) continue;
    const remaining = Number(order.qty) - Number(order.filled_qty ?? 0);
    if (!(remaining > 0)) continue;
    const prev = resting.get(order.symbol) ?? { qty: 0, value: 0 };
    prev.qty += remaining;
    prev.value += remaining * Number(order.limit_price ?? 0);
    resting.set(order.symbol, prev);
  }
  const equity = Number(account.equity);
  const cash = Number(account.cash);
  if (!Number.isFinite(equity) || equity <= 0) throw new Error('equity unavailable');
  const positions = new Map(
    (positionDoc.items ?? [])
      .filter((p) => Number(p.qty) > 0)
      .map((p) => [String(p.symbol), { qty: Number(p.qty), qtyText: String(p.qty) }]),
  );
  log(`equity=${equity.toFixed(2)} cash=${cash.toFixed(2)} positions=${positions.size} instruments=${instruments.length}`);

  const wanted = new Set(instruments.map((i) => i.symbol));
  for (const symbol of positions.keys()) wanted.add(symbol);
  state.marketCache ??= {};
  const markets = await scanMarkets(wanted, state.marketCache);
  log(`markets matched=${markets.size}/${wanted.size}`);
  const books = await fetchBooks([...markets.values()].map((m) => m.token));
  const priceOf = (symbol) => {
    const market = markets.get(symbol);
    return market ? books.get(market.token) : undefined;
  };

  // Exits first: harvest near-settled winners, cut repriced losers.
  let deployed = 0;
  const clusterValue = new Map();
  for (const [symbol, pos] of positions) {
    const book = priceOf(symbol);
    const mark = book ? (book.bid + book.ask) / 2 : (state.entries[symbol]?.entryPrice ?? 0.9);
    deployed += pos.qty * mark;
    const cluster = clusterOf(symbol, '');
    clusterValue.set(cluster, (clusterValue.get(cluster) ?? 0) + pos.qty * mark);
    if (!book) continue;
    const entry = state.entries[symbol]?.entryPrice;
    const harvest = book.bid >= TAKE_PROFIT_BID;
    const cut = entry !== undefined && book.bid < entry - CUT_DROP && book.bid < CUT_FLOOR;
    if (harvest || cut) {
      try {
        await placeOrder(cfg, state, { symbol, side: 'sell', type: 'market', qty: pos.qtyText });
        log(`exit ${symbol} reason=${harvest ? 'harvest' : 'cut'} bid=${book.bid}`);
        if (!cfg.dryRun) {
          deployed -= pos.qty * mark;
          delete state.entries[symbol];
          positions.delete(symbol);
        }
      } catch (err) {
        log(`exit refused ${symbol}: ${err.message}`);
      }
    }
  }

  // Entries: fill the book toward the deployed target, best score first,
  // respecting per-position and per-cluster caps.
  if (now >= NO_NEW_BUYS_MS) {
    log('wind-down: no new buys');
    return;
  }
  const candidates = pickCandidates(instruments, markets, books, now);
  log(`candidates=${candidates.length} deployed=${deployed.toFixed(0)} target=${(equity * TARGET_DEPLOYED).toFixed(0)}`);
  for (const c of candidates.slice(0, 8)) {
    log(`  cand ${c.symbol} ask=${c.ask} bid=${c.bid} vol=${Math.round(c.volume24h)} ends=${new Date(c.endsAt).toISOString()} score=${c.score.toFixed(3)}`);
  }

  // Resting tranches count toward deployed and their clusters.
  for (const [symbol, rest] of resting) {
    deployed += rest.value;
    const cluster = clusterOf(symbol, '');
    clusterValue.set(cluster, (clusterValue.get(cluster) ?? 0) + rest.value);
  }
  const heldSymbols = new Set([...positions.keys(), ...resting.keys()]);
  let openCount = heldSymbols.size;
  let ordersThisCycle = 0;
  for (const c of candidates) {
    if (ordersThisCycle >= MAX_ORDERS_PER_CYCLE) break;
    if (openCount >= MAX_POSITIONS && !heldSymbols.has(c.symbol)) continue;
    if (deployed >= equity * TARGET_DEPLOYED && openCount >= MIN_POSITIONS) break;
    // One side per event: never hold YES and NO of the same question.
    const sameEvent = [...heldSymbols].some(
      (s) => s !== c.symbol && state.entries[s]?.eventId && state.entries[s].eventId === c.eventId,
    );
    if (sameEvent) continue;
    const clusterRoom = equity * MAX_CLUSTER_FRAC - (clusterValue.get(c.cluster) ?? 0);
    if (clusterRoom < MIN_NOTIONAL) continue;
    // Target size by score within the caps; the listed universe is small,
    // so positions run near the cap or cash would sit idle all week. Buy
    // only the shortfall versus what is already held plus resting, in
    // tranches the thin book can actually fill.
    const frac = Math.min(MAX_POSITION_FRAC, 0.03 + 0.008 * Math.min(1, c.score / 3));
    const heldValue =
      (positions.get(c.symbol)?.qty ?? 0) * c.ask + (resting.get(c.symbol)?.value ?? 0);
    const shortfall = equity * frac - heldValue;
    if (shortfall < MIN_NOTIONAL) continue;
    let notional = Math.min(
      TRANCHE_NOTIONAL,
      shortfall,
      equity * MAX_ORDER_FRAC,
      clusterRoom,
      equity * TARGET_DEPLOYED - deployed + equity * 0.02,
      cash * 0.9,
    );
    if (notional < MIN_NOTIONAL) continue;
    // Round the limit up to the instrument's own price tick (some
    // contracts tick in 0.01, others 0.001; off-tick orders are refused).
    const tick = c.priceIncrement;
    const rawLimit = c.ask + (tick <= 0.001 ? 0.002 : 0);
    const limit = Math.min(0.99, Math.ceil(rawLimit / tick - 1e-9) * tick);
    const limitText = limit.toFixed(tick <= 0.001 ? 3 : 2);
    const qty = Math.max(c.minQty, Math.floor((notional / limit) * 100) / 100);
    try {
      await placeOrder(cfg, state, {
        symbol: c.symbol,
        side: 'buy',
        type: 'limit',
        qty: floor2(qty),
        limit_price: limitText,
      });
      const spent = qty * limit;
      deployed += spent;
      clusterValue.set(c.cluster, (clusterValue.get(c.cluster) ?? 0) + spent);
      ordersThisCycle += 1;
      if (!heldSymbols.has(c.symbol)) {
        heldSymbols.add(c.symbol);
        openCount += 1;
      }
      if (!cfg.dryRun && !state.entries[c.symbol]) {
        state.entries[c.symbol] = { entryPrice: limit, qty, eventId: c.eventId, cluster: c.cluster, at: stamp() };
      }
    } catch (err) {
      log(`buy refused ${c.symbol}: ${err.message}`);
    }
  }
  log(`cycle done: open=${openCount} deployed~=${deployed.toFixed(0)} (${((deployed / equity) * 100).toFixed(1)}% of equity)`);
}

async function main() {
  const cfg = {
    base: (process.env.PREDICTED_API_URL?.trim() || 'https://api.predicted.gg').replace(/\/+$/, ''),
    apiKey: need('CT_API_KEY'),
    commit8: need('RACE_COMMIT8').toLowerCase(),
    dryRun: process.env.DRY_RUN === '1',
  };
  if (!/^[0-9a-f]{8}$/.test(cfg.commit8)) throw new Error('RACE_COMMIT8 must be 8 hex chars');
  const statePath = process.env.STATE_FILE?.trim() || join(here, 'bot-state.json');
  const pollSec = Math.max(30, Number(process.env.POLL_SEC) || 300);
  const state = loadState(statePath);
  log(`Steady Probability starting commit8=${cfg.commit8} dry=${cfg.dryRun} poll=${pollSec}s state=${statePath}`);

  while (true) {
    try {
      await cycle(cfg, state);
      state.cycles += 1;
      if (!cfg.dryRun) saveState(statePath, state);
    } catch (err) {
      log(`cycle error: ${err.message}`);
      // Persist seq/cache even after a failed cycle: an order may have
      // been accepted before the failure, and its id must never repeat.
      if (!cfg.dryRun) {
        try { saveState(statePath, state); } catch { /* keep looping */ }
      }
    }
    if (process.env.ONCE === '1' || Date.now() > DEADLINE_MS + 3600_000) break;
    await new Promise((r) => setTimeout(r, pollSec * 1000));
  }
  log('bot finished');
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
