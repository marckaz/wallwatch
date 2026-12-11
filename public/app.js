'use strict';
/* Wallwatch — finds the biggest resting orders ("walls") in a live order book and turns them
 * into support/resistance, book-pressure reads, wall-to-wall trade setups and paper trades.
 * Data: Kraken WebSocket v2, public, no key. Level 2 = total size per price level. */

const $ = (s) => document.querySelector(s);
const WS_URL = 'wss://ws.kraken.com/v2';
const MARKETS = ['BTC/USD', 'ETH/USD', 'SOL/USD', 'XRP/USD', 'DOGE/USD', 'ADA/USD', 'LTC/USD', 'LINK/USD', 'AVAX/USD', 'BTC/EUR', 'ETH/EUR'];
const RANGES = [0.25, 0.5, 1, 2, 3, 5, 10, 15, 25];   // ± % of price shown / analysed
const LZOOM = [1, 2, 5, 10, 25, 50, 100];       // ladder rows = group × zoom
const DEPTH = 1000;
// Two homes, one codebase: GitHub Pages runs crypto (Kraken WebSocket); the Claude artifact runs
// stocks through the viewer's Robinhood connector (Claude pages can't open outside WebSockets).
const IN_CLAUDE = !!(window.claude && typeof window.claude.use === 'function');
const RH_SERVER = 'Robinhood';
const POLL_MS = 2500;
const PAGES_URL = 'https://marckaz.github.io/wallwatch/';
const CLAUDE_URL = 'https://claude.ai/artifact/PjMNHigD4zWxQbUn3SQVir';
const STOCK = new Map((typeof STOCKS !== 'undefined' ? STOCKS : []).map((r) => [r[0], r]));
const isStock = (sym) => !!sym && !sym.includes('/');        // levels per side kept by Kraken
const TICK_MS = 250;       // UI refresh
const SAMPLE_MS = 500;     // one heatmap column per sample
const COLW = 2;            // heatmap column width (px)
const AXIS_W = 78;
const CONFIRM_MS = 3000;   // a wall must survive this long before it counts
const BG = '#0b0d10';

const store = {
  get(k, d) { try { const v = localStorage.getItem('ww.' + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem('ww.' + k, JSON.stringify(v)); } catch {} },
};

const S = {
  ws: null, backoff: 1000, lastMsg: 0,
  symbol: store.get('symbol', 'BTC/USD'),
  rangePct: store.get('range', 2),
  thresh: store.get('thresh', 5),
  sound: store.get('sound', false),
  prec: {},                                   // symbol -> {p, q} decimals (from instrument channel)
  bids: new Map(), asks: new Map(), ready: false,
  noChecksum: false, resyncs: [],
  last: null, lastSide: null,
  group: null, groupOpts: [],
  bb: null, ba: null, mid: null, med: 0, cov: { b: 0, a: 0 },
  bB: new Map(), bA: new Map(), ranked: [],
  hist: [], win: null, lastSample: 0, refEMA: 0, tradeRef: 0,
  acc: { b: 0, s: 0, pv: 0, v: 0 },
  walls: new Map(),                           // tracked walls: key -> wall
  events: [],
  orders: store.get('orders', []),
  sig: null, setups: null,
  pairs: [], lz: 0, loff: 0, gen: 0, lastTradeT: null, bookAt: 0,                  // all Kraken pairs, ladder zoom index, ladder scroll (rows)
  html: {},
};

/* ---------------- formatting helpers ---------------- */
const snap = (v) => Math.round(v * 1e9) / 1e9;
function decimalsOf(g) { for (let d = 0; d < 10; d++) { const x = g * 10 ** d; if (Math.abs(Math.round(x) - x) < 1e-6) return d; } return 10; }
function nice(x) { const e = 10 ** Math.floor(Math.log10(x)); const f = x / e; return snap((f < 1.5 ? 1 : f < 3.5 ? 2 : f < 7.5 ? 5 : 10) * e); }
const quote = () => (isStock(S.symbol) ? 'USD' : S.symbol.split('/')[1]);
const base = () => S.symbol.split('/')[0];
const unit = () => (isStock(S.symbol) ? 'sh' : base());
const cur = () => ({ USD: '$', EUR: '€' }[quote()] || '');
function pDec() { const p = S.prec[S.symbol]; return p ? p.p : S.group ? decimalsOf(S.group) + 1 : 2; }
function fmtP(p, d) { if (p == null || !isFinite(p)) return '—'; d = d ?? (S.group ? decimalsOf(S.group) : pDec()); return p.toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d }); }
function fmtQ(q) { const a = Math.abs(q); if (a >= 1e6) return (q / 1e6).toFixed(2) + 'M'; if (a >= 1e4) return (q / 1e3).toFixed(1) + 'k'; if (isStock(S.symbol)) return String(Math.round(q)); if (a >= 100) return q.toFixed(0); if (a >= 1) return q.toFixed(2); if (a === 0) return '0'; return q.toFixed(4); }
function fmtV(v) { const a = Math.abs(v); const c = cur(); if (a >= 1e9) return c + (v / 1e9).toFixed(2) + 'B'; if (a >= 1e6) return c + (v / 1e6).toFixed(2) + 'M'; if (a >= 1e3) return c + (v / 1e3).toFixed(0) + 'k'; return c + v.toFixed(0); }
const pct = (x, d = 2) => (x >= 0 ? '+' : '') + x.toFixed(d) + '%';
function age(ms) { const s = Math.floor(ms / 1000); if (s < 60) return s + 's'; const m = Math.floor(s / 60); if (m < 60) return m + 'm' + String(s % 60).padStart(2, '0'); return Math.floor(m / 60) + 'h' + String(m % 60).padStart(2, '0'); }
const clock = (t) => new Date(t).toLocaleTimeString('en-US', { hour12: false });
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

/* ---------------- CRC32 (Kraken book checksum) ---------------- */
const CRC_T = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
function crc32(str) { let c = 0xffffffff; for (let i = 0; i < str.length; i++) c = CRC_T[(c ^ str.charCodeAt(i)) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; }

/* ---------------- WebSocket ---------------- */
function send(o) { if (S.ws && S.ws.readyState === 1) S.ws.send(JSON.stringify(o)); }
const subBook = (method, sym) => send({ method, params: { channel: 'book', symbol: [sym], depth: DEPTH } });
const subTrade = (method, sym) => send({ method, params: { channel: 'trade', symbol: [sym], snapshot: true } });

function connect() {
  setConn('connecting');
  const ws = new WebSocket(WS_URL);
  S.ws = ws;
  ws.onopen = () => {
    S.backoff = 1000;
    send({ method: 'subscribe', params: { channel: 'instrument', snapshot: true } });
    if (!isStock(S.symbol)) { subBook('subscribe', S.symbol); subTrade('subscribe', S.symbol); }
  };
  ws.onmessage = onMsg;
  ws.onclose = () => {
    S.ready = false; setConn('down');
    setTimeout(connect, S.backoff); S.backoff = Math.min(S.backoff * 2, 30000);
  };
  ws.onerror = () => ws.close();
}

function onMsg(ev) {
  let m; try { m = JSON.parse(ev.data); } catch { return; }
  S.lastMsg = Date.now();
  if (m.method) { if (m.success === false) logEv('sys', `Kraken: ${esc(m.error || 'request failed')}`); return; }
  if (m.channel === 'book') onBook(m);
  else if (m.channel === 'trade') onTrades(m);
  else if (m.channel === 'instrument') onInstrument(m);
}

function onInstrument(m) {
  const pairs = (m.data && m.data.pairs) || [];
  for (const p of pairs) S.prec[p.symbol] = { p: p.price_precision, q: p.qty_precision };
  if (m.type !== 'snapshot') return;
  const rank = (q) => ({ USD: 0, USDT: 1, USDC: 2, EUR: 3 }[q] ?? 9);
  S.pairs = pairs.filter((p) => p.status === 'online').map((p) => p.symbol)
    .sort((a, b) => (MARKETS.indexOf(b) >= 0) - (MARKETS.indexOf(a) >= 0) || rank(a.split('/')[1]) - rank(b.split('/')[1]) || a.localeCompare(b));
  $('#pairs').innerHTML = S.pairs.map((x) => `<option value="${x}">`).join('') + (S.stockOpts || '');
  $('#symbol').title = `${S.pairs.length} Kraken pairs + ${STOCK.size} stock tickers: type to search (e.g. PEPE, SUI, BTC/EUR, NVDA)`;
}
// "pepe" -> "PEPE/USD"; returns null if Kraken doesn't list it
function resolvePair(txt) {
  const t = txt.trim().toUpperCase().replace(/[-_ ]/, '/');
  if (!t) return null;
  if (!S.pairs.length) return t.includes('/') ? t : t + '/USD';
  if (S.pairs.includes(t)) return t;
  for (const q of ['USD', 'USDT', 'USDC', 'EUR']) if (S.pairs.includes(`${t}/${q}`)) return `${t}/${q}`;
  return null;
}

function onBook(m) {
  const d = m.data && m.data[0];
  if (!d || d.symbol !== S.symbol) return;
  if (m.type === 'snapshot') {
    S.bids.clear(); S.asks.clear();
    for (const l of d.bids) S.bids.set(l.price, l.qty);
    for (const l of d.asks) S.asks.set(l.price, l.qty);
    S.ready = true; setConn('live');
    if (!S.group) initGroups();
  } else {
    if (!S.ready) return;
    for (const l of d.bids) applyLevel(S.bids, l);
    for (const l of d.asks) applyLevel(S.asks, l);
    truncate(S.bids, true); truncate(S.asks, false);
  }
  if (d.checksum != null) verify(d.checksum);
}
function applyLevel(map, l) { if (l.qty === 0) map.delete(l.price); else map.set(l.price, l.qty); }
// Kraken does not send deletes for levels pushed past the subscribed depth: drop them ourselves.
function truncate(map, isBid) {
  while (map.size > DEPTH) {
    let worst = isBid ? Infinity : -Infinity;
    for (const p of map.keys()) if (isBid ? p < worst : p > worst) worst = p;
    map.delete(worst);
  }
}
function topN(map, n, asc) {
  const out = [];
  for (const p of map.keys()) {
    if (out.length < n) { out.push(p); out.sort((a, b) => asc ? a - b : b - a); continue; }
    if (asc ? p < out[n - 1] : p > out[n - 1]) { out[n - 1] = p; out.sort((a, b) => asc ? a - b : b - a); }
  }
  return out;
}
function verify(expected) {
  const pr = S.prec[S.symbol];
  if (!pr || S.noChecksum) return;
  const enc = (v, d) => v.toFixed(d).replace('.', '').replace(/^0+/, '');
  let s = '';
  for (const p of topN(S.asks, 10, true)) s += enc(p, pr.p) + enc(S.asks.get(p), pr.q);
  for (const p of topN(S.bids, 10, false)) s += enc(p, pr.p) + enc(S.bids.get(p), pr.q);
  if (crc32(s) !== expected) resync('checksum mismatch');
}
function resync(why) {
  const now = Date.now();
  S.resyncs = S.resyncs.filter((t) => now - t < 60000);
  S.resyncs.push(now);
  if (S.resyncs.length > 3 && !S.noChecksum) { S.noChecksum = true; logEv('sys', 'Checksum keeps failing — verification turned off'); }
  logEv('sys', `Book resync (${why})`);
  S.ready = false;
  subBook('unsubscribe', S.symbol); subBook('subscribe', S.symbol);
}

function onTrades(m) {
  for (const t of m.data || []) {
    if (t.symbol !== S.symbol) continue;
    S.last = t.price; S.lastSide = t.side;
    if (m.type !== 'update') continue;     // snapshot = history, don't fill orders with it
    if (t.side === 'buy') S.acc.b += t.qty; else S.acc.s += t.qty;
    S.acc.pv += t.price * t.qty; S.acc.v += t.qty;
    onPrice(t.price);
  }
}
// a real print: marks walls price reached and drives paper fills
function onPrice(p) {
  for (const w of S.walls.values()) if (w.side === 'b' ? p <= w.price + w.g : p >= w.price - w.g) w.touched = true;
  paperOnPrice(p);
}

/* ---------------- Robinhood (stocks, Claude artifact only) ---------------- */
let RH = null;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function rhLoop(gen) {
  let fails = 0;
  setConn('connecting');
  while (gen === S.gen) {
    const t0 = Date.now(), sym = S.symbol;
    try {
      const [b, q] = await Promise.all([
        RH.callTool(RH_SERVER, 'get_equity_price_book', { symbols: [sym] }, { cache: false }),
        RH.callTool(RH_SERVER, 'get_equity_quotes', { symbols: [sym] }, { cache: false }).catch(() => null),
      ]);
      if (gen !== S.gen) return;
      onRhBook(b.payload, sym);
      if (q) onRhQuote(q.payload, sym);
      fails = 0;
    } catch (e) {
      if (gen !== S.gen) return;
      if (e && e.retryable && fails++ < 4) { setConn('stale'); await sleep((e.retryAfterMs || 4000) + Math.random() * 1500); continue; }
      rhFail(e || {}, sym); return;
    }
    await sleep(Math.max(300, POLL_MS - (Date.now() - t0)));
  }
}
function rhFail(e, sym) {
  const retry = ' <button data-act="rh-retry">Try again</button>';
  const msg = {
    needs_reauth: 'Robinhood needs reconnecting: claude.ai Settings → Connectors.' + retry,
    server_not_connected: "Robinhood isn't connected for you. Add it in claude.ai Settings → Connectors, then try again." + retry,
    selection_required: 'You have more than one Robinhood connector: pick one when Claude asks, then try again.' + retry,
    server_not_found: "Robinhood isn't connected for you. Add it in claude.ai Settings → Connectors, then try again." + retry,
    not_in_manifest: "Wallwatch wasn't allowed to read Robinhood order books." + retry,
    approval_required: 'Reading Robinhood order books needs your approval.' + retry,
    blocked_by_policy: "Robinhood's order book tool isn't available to this page.",
    response_too_large: `${esc(sym)}'s order book was too large to pass to the page.`,
    tool_error: `Robinhood couldn't return a book for ${esc(sym)}: ${esc(e.message || 'unknown error')}`,
    held_export: esc(e.message || "Connectors can't run on this copy of Wallwatch."),
    not_granted: "This view can't use connectors, so stock books can't load here.",
    capability_disabled: "This view can't use connectors, so stock books can't load here.",
    capability_removed: "This view can't use connectors, so stock books can't load here.",
  }[e.code] || `Robinhood stopped answering (${esc(e.code || 'error')}).` + retry;
  if (['needs_reauth', 'server_not_connected', 'server_not_found', 'not_in_manifest', 'approval_required', 'blocked_by_policy', 'selection_required'].includes(e.code)) {
    S.ready = false; S.bids.clear(); S.asks.clear();   // access gone: don't keep showing their data
  }
  setNotice(msg); setConn('down');
}
function onRhBook(payload, sym) {
  const books = payload && payload.data && payload.data.books;
  const bk = books && books.find((x) => x.symbol === sym);
  if (!bk) { setNotice(`Robinhood returned no order book for ${esc(sym)}.`); return; }
  S.bids.clear(); S.asks.clear();
  for (const l of bk.bids || []) { const p = +l.price, q = +l.quantity; if (p > 0 && q > 0) S.bids.set(p, (S.bids.get(p) || 0) + q); }
  for (const l of bk.asks || []) { const p = +l.price, q = +l.quantity; if (p > 0 && q > 0) S.asks.set(p, (S.asks.get(p) || 0) + q); }
  S.bookAt = Date.parse(bk.updated_at) || Date.now();
  if (!S.bids.size || !S.asks.size) { S.ready = false; setNotice(`Robinhood's book for ${esc(sym)} is empty on one side right now.`); return; }
  if (!S.prec[sym]) { const p0 = best(S.bids, true); S.prec[sym] = { p: p0 >= 1 ? 2 : 4, q: 0 }; }
  S.ready = true; setConn('live'); setNotice('');
  if (!S.group) initGroups();
}
function onRhQuote(payload, sym) {
  const res = payload && payload.data && payload.data.results;
  const r = res && res.find((x) => x.symbol === sym), q = r && r.quote;
  if (!q) return;
  const a = +q.last_trade_price, b = +q.last_non_reg_trade_price;
  const ta = Date.parse(q.venue_last_trade_time) || 0, tb = Date.parse(q.venue_last_non_reg_trade_time) || 0;
  const p = tb > ta && b > 0 ? b : a, t = Math.max(ta, tb);
  if (!(p > 0)) return;
  const had = S.lastTradeT != null, fresh = !had || t > S.lastTradeT;
  if (had && fresh && p !== S.last) S.lastSide = p > S.last ? 'buy' : 'sell';
  S.last = p; S.lastTradeT = t;
  if (had && fresh && S.ready) onPrice(p);
}
function setNotice(html) { const el = $('#notice'); el.hidden = !html; if (el.innerHTML !== html) el.innerHTML = html; }

/* ---------------- symbol / groups ---------------- */
function switchSymbol(sym) {
  if (sym === S.symbol) return;
  if (!isStock(S.symbol)) { subBook('unsubscribe', S.symbol); subTrade('unsubscribe', S.symbol); }
  S.symbol = sym; store.set('symbol', sym);
  resetMarket();
  startFeed();
}
function startFeed() {
  S.gen++;
  if (isStock(S.symbol)) { if (RH) rhLoop(S.gen); }
  else { subBook('subscribe', S.symbol); subTrade('subscribe', S.symbol); }
}
// bare tickers in the iv-scanner list are stocks; everything else tries Kraken pairs
function resolveSymbol(txt) {
  const t = txt.trim().toUpperCase();
  if (!t) return null;
  if (STOCK.has(t)) return t;
  const c = resolvePair(t);
  if (c && (S.pairs.length || IN_CLAUDE === false)) return c;
  if (IN_CLAUDE && /^[A-Z][A-Z.\-]{0,6}$/.test(t)) return t;   // any other US ticker Robinhood may know
  return c;
}
function resetMarket() {
  S.ready = false; S.bids.clear(); S.asks.clear(); S.group = null; S.groupOpts = [];
  S.hist = []; S.win = null; S.walls.clear(); S.last = null; S.mid = null; S.refEMA = 0; S.tradeRef = 0;
  S.acc = { b: 0, s: 0, pv: 0, v: 0 }; S.bB = new Map(); S.bA = new Map(); S.ranked = [];
  S.sig = null; S.setups = null; S.html = {}; S.lastTradeT = null; S.lastSide = null;
  $('#group').innerHTML = ''; setNotice('');
  redrawLiq();
  logEv('sys', `Watching ${S.symbol}`);
}
function initGroups() {
  const bb = best(S.bids, true), ba = best(S.asks, false);
  if (bb == null || ba == null) return;
  const mid = (bb + ba) / 2;
  const pr = S.prec[S.symbol];
  let b0 = nice(mid * 0.00005);
  if (pr) b0 = Math.max(b0, 10 ** -pr.p);
  S.groupOpts = [1, 2, 5, 10, 20, 50, 100, 200, 500, 1000].map((k) => snap(b0 * k));
  const saved = store.get(`group.${S.symbol}.${S.rangePct}`, null);
  S.group = S.groupOpts.includes(saved) ? saved : autoGroup(mid);
  fillGroups();
}
// about 200 bins across the visible range
function autoGroup(mid) {
  const want = (2 * mid * S.rangePct / 100) / 200;
  return S.groupOpts.reduce((a, g) => (Math.abs(Math.log(g / want)) < Math.abs(Math.log(a / want)) ? g : a), S.groupOpts[0]);
}
function fillGroups() { $('#group').innerHTML = S.groupOpts.map((g) => `<option value="${g}" ${g === S.group ? 'selected' : ''}>${fmtP(g, decimalsOf(g))}</option>`).join(''); }
function setRange(v) {
  if (v === S.rangePct) return;
  S.rangePct = v; store.set('range', v); $('#range').value = String(v);
  S.walls.clear(); S.html = {};
  if (S.groupOpts.length && S.mid) {
    const saved = store.get(`group.${S.symbol}.${v}`, null);
    S.group = S.groupOpts.includes(saved) ? saved : autoGroup(S.mid); fillGroups();
  }
  if (S.mid) { setWin(S.mid); redrawLiq(); }
}
function best(map, isBid) { let b = null; for (const p of map.keys()) if (b == null || (isBid ? p > b : p < b)) b = p; return b; }

/* ---------------- analysis tick ---------------- */
function binSide(map, isBid, lo, hi) {
  const out = new Map(), g = S.group;
  for (const [p, q] of map) {
    if (p < lo || p > hi) continue;
    const k = isBid ? snap(Math.floor(p / g + 1e-9) * g) : snap(Math.ceil(p / g - 1e-9) * g);
    out.set(k, (out.get(k) || 0) + q);
  }
  return out;
}

function tick() {
  checkStale();
  if (!S.ready || !S.group) { renderHeat(); return; }
  const now = Date.now();
  let bb = null, ba = null, minB = Infinity, maxA = -Infinity;
  for (const p of S.bids.keys()) { if (bb == null || p > bb) bb = p; if (p < minB) minB = p; }
  for (const p of S.asks.keys()) { if (ba == null || p < ba) ba = p; if (p > maxA) maxA = p; }
  if (bb == null || ba == null) return;
  const mid = (bb + ba) / 2;
  Object.assign(S, { bb, ba, mid });
  S.cov = { b: (mid - minB) / mid * 100, a: (maxA - mid) / mid * 100 };

  const r = S.rangePct / 100, lo = mid * (1 - r), hi = mid * (1 + r);
  S.bB = binSide(S.bids, true, lo, mid);
  S.bA = binSide(S.asks, false, mid, hi);

  const sizes = [...S.bB.values(), ...S.bA.values()].filter((q) => q > 0).sort((a, b) => a - b);
  // baseline = average size per price bin across the whole range (empty bins count as 0)
  // (only over the stretch Kraken's 1000 levels actually reach, so wide ranges don't dilute it)
  const covLo = Math.max(lo, minB), covHi = Math.min(hi, maxA);
  S.med = sizes.reduce((a, b) => a + b, 0) / Math.max(1, Math.round((covHi - covLo) / S.group));
  const p90 = sizes.length ? sizes[Math.floor(sizes.length * 0.9)] : 1;

  // rank every bin by size: this is the "biggest orders in the book" list
  const ranked = [];
  for (const [p, q] of S.bB) ranked.push({ side: 'b', price: p, qty: q, str: S.med ? q / S.med : 0 });
  for (const [p, q] of S.bA) ranked.push({ side: 'a', price: p, qty: q, str: S.med ? q / S.med : 0 });
  ranked.sort((a, b) => b.qty - a.qty);
  S.ranked = ranked;

  trackWalls(ranked.filter((w) => w.str >= S.thresh), now, lo, hi);
  computeSignals();

  if (now - S.lastSample >= SAMPLE_MS) { S.lastSample = now; sample(now, p90); }

  renderTop(); renderLadder(); renderHeat();
  renderSide();
}

function trackWalls(cands, now, lo, hi) {
  const mid = S.mid, seen = new Set();
  const approachPct = Math.max(2 * S.group / mid * 100, 0.1);
  for (const c of cands) {
    const key = c.side + c.price;
    seen.add(key);
    let w = S.walls.get(key);
    if (!w) { w = { key, side: c.side, price: c.price, g: S.group, first: now, peak: 0, touched: false, confirmed: false, approached: false }; S.walls.set(key, w); }
    w.qty = c.qty; w.str = c.str; w.last = now; w.peak = Math.max(w.peak, c.qty);
    if (!w.confirmed && now - w.first >= CONFIRM_MS) {
      w.confirmed = true;
      if (c.str >= S.thresh * 1.5) logEv('new', `${sideWord(w)} wall <b>${fmtQ(w.qty)} ${unit()}</b> @ ${fmtP(w.price)} (${c.str.toFixed(1)}×)`);
    }
    const d = Math.abs(w.price - mid) / mid * 100;
    if (w.confirmed && !w.approached && d <= approachPct) {
      w.approached = true;
      logEv('approach', `Price at ${sideWord(w)} wall ${fmtP(w.price)} — ${fmtQ(w.qty)} ${unit()} resting`, true);
    }
  }
  for (const [key, w] of S.walls) {
    if (seen.has(key)) continue;
    if (w.price < lo || w.price > hi) { S.walls.delete(key); continue; }   // scrolled out of range
    const q = (w.side === 'b' ? S.bB : S.bA).get(w.price) || 0;
    const str = S.med ? q / S.med : 0;
    if (q > 0 && str >= S.thresh * 0.6) { w.qty = q; w.str = str; w.last = now; continue; } // hysteresis
    S.walls.delete(key);
    if (!w.confirmed) continue;
    const crossed = w.side === 'b' ? mid <= w.price + w.g : mid >= w.price - w.g;
    const kind = w.touched || crossed ? 'eaten' : 'pulled';
    const dist = Math.abs(w.price - mid) / mid * 100;
    if (kind === 'eaten') logEv('eaten', `${sideWord(w)} wall ${fmtP(w.price)} <b>absorbed</b> — price traded into it (lived ${age(now - w.first)})`, true);
    else logEv('pulled', `${sideWord(w)} wall ${fmtP(w.price)} <b>pulled</b> ${dist.toFixed(2)}% away — ${fmtQ(w.peak)} ${unit()} vanished untouched (lived ${age(now - w.first)})`, true);
    paperOnWallGone(w, kind);
  }
}
const sideWord = (w) => (w.side === 'b' ? '<span class="bidc">Bid</span>' : '<span class="askc">Ask</span>');

/* ---------------- signals & setups ---------------- */
function computeSignals() {
  const mid = S.mid;
  const near = Math.max(S.rangePct / 4, 0.25) / 100;
  let B = 0, A = 0;
  for (const [p, q] of S.bids) if (p >= mid * (1 - near)) B += q;
  for (const [p, q] of S.asks) if (p <= mid * (1 + near)) A += q;
  const imb = (B - A) / (B + A || 1);

  let wb = 0, wa = 0, sup = null, res = null;
  for (const w of S.walls.values()) {
    if (!w.confirmed) continue;
    const d = Math.abs(w.price - mid) / mid * 100;
    const weight = w.qty / (d + 0.1);              // closer + bigger walls matter more
    if (w.side === 'b') { wb += weight; if (w.price < mid && (!sup || w.price > sup.price)) sup = w; }
    else { wa += weight; if (w.price > mid && (!res || w.price < res.price)) res = w; }
  }
  const wp = (wb - wa) / (wb + wa || 1);
  const score = 0.55 * imb + 0.45 * wp;
  S.sig = { imb, wp, score, B, A, near: near * 100 };

  const buf = Math.max(S.group * 0.5, mid * 0.001);  // stop buffer beyond the wall
  const mk = (dir) => {
    const anchor = dir === 'long' ? sup : res, other = dir === 'long' ? res : sup;
    if (!anchor) return null;
    const g = anchor.g;
    const entry = dir === 'long' ? anchor.price + g : anchor.price - g;   // just in front of the wall
    const stop = dir === 'long' ? anchor.price - buf : anchor.price + buf; // beyond it
    const target = other ? (dir === 'long' ? other.price - g : other.price + g) : null;
    const risk = Math.abs(entry - stop);
    const rr = target != null && (dir === 'long' ? target > entry : target < entry) ? Math.abs(target - entry) / risk : null;
    const agrees = dir === 'long' ? score > 0.15 : score < -0.15;
    const grade = rr == null ? 'C' : rr >= 2 && agrees ? 'A' : rr >= 1.5 ? 'B' : 'C';
    return { dir, entry, stop, target, rr, grade, agrees, anchor, other, dist: (entry - mid) / mid * 100 };
  };
  S.setups = { long: mk('long'), short: mk('short') };
}

/* ---------------- paper trading ---------------- */
function placePaper(dir) {
  const s = S.setups && S.setups[dir];
  if (!s || s.target == null || S.last == null) return;
  const o = { id: Date.now(), symbol: S.symbol, dir, entry: s.entry, stop: s.stop, target: s.target, wallKey: s.anchor.key, status: 'pending', created: Date.now(), dec: decimalsOf(S.group) };
  const through = dir === 'long' ? S.last <= o.entry : S.last >= o.entry;
  if (through) {
    if (dir === 'long' ? S.last <= o.stop : S.last >= o.stop) { logEv('sys', 'Price is already past the stop — setup invalid'); return; }
    o.status = 'open'; o.fill = S.last; o.fillAt = Date.now();
  }
  S.orders.unshift(o); S.orders = S.orders.slice(0, 200); store.set('orders', S.orders);
  logEv('sys', `Paper ${dir} ${o.status === 'open' ? 'filled at ' + fmtP(o.fill) : 'limit at ' + fmtP(o.entry)} · stop ${fmtP(o.stop)} · target ${fmtP(o.target)}`);
  S.html.paper = null;
}
function paperOnPrice(p) {
  let changed = false;
  for (const o of S.orders) {
    if (o.symbol !== S.symbol) continue;
    const L = o.dir === 'long';
    if (o.status === 'pending' && (L ? p <= o.entry : p >= o.entry)) {
      o.status = 'open'; o.fill = o.entry; o.fillAt = Date.now(); changed = true;
      logEv('sys', `Paper ${o.dir} filled at ${fmtP(o.fill)}`, true);
    } else if (o.status === 'open') {
      if (L ? p <= o.stop : p >= o.stop) { closePaper(o, o.stop, 'stop'); changed = true; }
      else if (L ? p >= o.target : p <= o.target) { closePaper(o, o.target, 'target'); changed = true; }
    }
  }
  if (changed) { store.set('orders', S.orders); S.html.paper = null; }
}
function closePaper(o, exit, why) {
  const L = o.dir === 'long';
  o.exit = exit; o.exitAt = Date.now(); o.why = why;
  o.r = (L ? exit - o.fill : o.fill - exit) / Math.abs(o.fill - o.stop);
  o.pct = (L ? exit - o.fill : o.fill - exit) / o.fill * 100;
  o.status = o.r > 0 ? 'won' : 'lost';
  logEv('sys', `Paper ${o.dir} closed (${why}) <b class="${o.r > 0 ? 'pos' : 'neg'}">${o.r >= 0 ? '+' : ''}${o.r.toFixed(2)}R</b>`, true);
}
function paperOnWallGone(w, kind) {
  for (const o of S.orders) {
    if (o.symbol === S.symbol && o.status === 'pending' && o.wallKey === w.key && kind === 'pulled') {
      o.status = 'cancelled'; o.why = 'wall pulled';
      logEv('sys', `Paper ${o.dir} limit cancelled — the wall it leaned on was pulled`);
      store.set('orders', S.orders); S.html.paper = null;
    }
  }
}
function paperAction(act, id) {
  const o = S.orders.find((x) => x.id === id);
  if (act === 'cancel' && o && o.status === 'pending') { o.status = 'cancelled'; o.why = 'manual'; }
  if (act === 'close' && o && o.status === 'open' && o.symbol === S.symbol && S.last != null) closePaper(o, S.last, 'manual');
  if (act === 'clear') S.orders = S.orders.filter((x) => x.status === 'pending' || x.status === 'open');
  store.set('orders', S.orders); S.html.paper = null;
}

/* ---------------- events / sound ---------------- */
let audio;
function beep(kind) {
  if (!S.sound) return;
  try {
    audio = audio || new AudioContext();
    const o = audio.createOscillator(), g = audio.createGain();
    o.frequency.value = kind === 'pulled' ? 330 : kind === 'eaten' ? 880 : 620;
    g.gain.setValueAtTime(0.08, audio.currentTime); g.gain.exponentialRampToValueAtTime(0.0001, audio.currentTime + 0.25);
    o.connect(g).connect(audio.destination); o.start(); o.stop(audio.currentTime + 0.26);
  } catch {}
}
function logEv(kind, html, sound) {
  S.events.unshift({ t: Date.now(), kind, html });
  S.events = S.events.slice(0, 80);
  S.html.log = null;
  if (sound) beep(kind);
}

/* ---------------- heatmap ---------------- */
const H = { cv: $('#heat'), ctx: null, liq: document.createElement('canvas'), lctx: null, w: 0, h: 0, pw: 0, dpr: 1, hover: null };
const ramp = (stops) => Array.from({ length: 64 }, (_, i) => {
  const t = i / 63, seg = Math.min(stops.length - 2, Math.floor(t * (stops.length - 1)));
  const f = t * (stops.length - 1) - seg, a = stops[seg], b = stops[seg + 1];
  return `rgb(${a.map((v, k) => Math.round(v + (b[k] - v) * f)).join(',')})`;
});
const BID_RAMP = ramp([[11, 13, 16], [10, 60, 64], [28, 160, 140], [120, 240, 215], [240, 255, 250]]);
const ASK_RAMP = ramp([[11, 13, 16], [70, 22, 26], [190, 60, 50], [255, 150, 90], [255, 245, 220]]);

function sizeHeat() {
  const r = H.cv.parentElement.getBoundingClientRect();
  H.dpr = window.devicePixelRatio || 1;
  H.w = Math.max(240, Math.floor(r.width)); H.h = Math.max(160, Math.floor(r.height)); H.pw = H.w - AXIS_W;
  H.cv.width = Math.round(H.w * H.dpr); H.cv.height = Math.round(H.h * H.dpr);
  H.cv.style.width = H.w + 'px'; H.cv.style.height = H.h + 'px';
  H.liq.width = H.pw; H.liq.height = H.h;           // 1x offscreen so column shifts stay pixel-exact
  H.ctx = H.cv.getContext('2d'); H.lctx = H.liq.getContext('2d');
  redrawLiq(); renderHeat();
}
const yOf = (p) => H.h * (S.win.hi - p) / (S.win.hi - S.win.lo);
const pOf = (y) => S.win.hi - (y / H.h) * (S.win.hi - S.win.lo);
const colX = (i) => H.pw - (S.hist.length - i) * COLW;

function setWin(mid) { const half = mid * S.rangePct / 100; S.win = { lo: mid - half, hi: mid + half }; }

function sample(now, p90) {
  const data = new Float64Array((S.bB.size + S.bA.size) * 2);
  let i = 0;
  for (const [p, q] of S.bB) { data[i++] = p; data[i++] = q; }
  for (const [p, q] of S.bA) { data[i++] = p; data[i++] = -q; }
  S.refEMA = S.refEMA ? S.refEMA * 0.92 + p90 * 0.08 : p90;
  const vol = S.acc.b + S.acc.s;
  if (vol) S.tradeRef = S.tradeRef ? S.tradeRef * 0.95 + vol * 0.05 : vol;
  const col = { t: now, mid: S.mid, g: S.group, ref: S.refEMA, data, tb: S.acc.b, ts: S.acc.s, tp: S.acc.v ? S.acc.pv / S.acc.v : null };
  S.acc = { b: 0, s: 0, pv: 0, v: 0 };
  S.hist.push(col);
  const maxCols = Math.ceil(Math.max(H.pw, 2000) / COLW) + 4;
  if (S.hist.length > maxCols) S.hist.splice(0, S.hist.length - maxCols);
  const span = S.win ? S.win.hi - S.win.lo : 0;
  if (!S.win || S.mid < S.win.lo + 0.2 * span || S.mid > S.win.hi - 0.2 * span) { setWin(S.mid); redrawLiq(); }
  else shiftLiq(col);
}
function drawCol(c, col, x) {
  const span = S.win.hi - S.win.lo, ph = Math.max(1, H.h * col.g / span);
  for (let i = 0; i < col.data.length; i += 2) {
    const p = col.data[i], q = col.data[i + 1], isBid = q > 0;
    const v = Math.min(1, Math.pow(Math.abs(q) / (col.ref * 1.6), 0.6));
    if (v < 0.04) continue;
    c.fillStyle = (isBid ? BID_RAMP : ASK_RAMP)[Math.floor(v * 63)];
    const top = isBid ? yOf(p + col.g) : yOf(p);   // bid bin [p, p+g), ask bin (p-g, p]
    c.fillRect(x, Math.floor(top), COLW, Math.ceil(ph));
  }
}
function redrawLiq() {
  const c = H.lctx; if (!c) return;
  c.fillStyle = BG; c.fillRect(0, 0, H.pw, H.h);
  if (!S.win) return;
  for (let i = 0; i < S.hist.length; i++) { const x = colX(i); if (x + COLW < 0) continue; drawCol(c, S.hist[i], x); }
}
function shiftLiq(col) {
  const c = H.lctx;
  c.globalCompositeOperation = 'copy'; c.drawImage(H.liq, -COLW, 0); c.globalCompositeOperation = 'source-over';
  c.fillStyle = BG; c.fillRect(H.pw - COLW, 0, COLW, H.h);
  drawCol(c, col, H.pw - COLW);
}

function renderHeat() {
  const c = H.ctx; if (!c) return;
  c.setTransform(H.dpr, 0, 0, H.dpr, 0, 0);
  c.fillStyle = BG; c.fillRect(0, 0, H.w, H.h);
  if (!S.win) {
    c.fillStyle = '#7d8794'; c.font = '13px system-ui'; c.textAlign = 'center';
    c.fillText(S.ready ? 'Building heatmap…' : 'Connecting to Kraken…', H.pw / 2, H.h / 2);
    return;
  }
  c.imageSmoothingEnabled = false;
  c.drawImage(H.liq, 0, 0, H.pw, H.h);

  // trades: bubbles at each column's VWAP
  for (let i = 0; i < S.hist.length; i++) {
    const col = S.hist[i], v = col.tb + col.ts; if (!v || col.tp == null) continue;
    const x = colX(i) + COLW / 2; if (x < 0) continue;
    const r = Math.max(1.5, Math.min(11, 2.2 * Math.sqrt(v / (S.tradeRef || v))));
    c.beginPath(); c.arc(x, yOf(col.tp), r, 0, Math.PI * 2);
    c.fillStyle = col.tb >= col.ts ? 'rgba(160,255,230,.75)' : 'rgba(255,170,150,.75)'; c.fill();
  }
  // mid price line
  c.beginPath(); let started = false;
  for (let i = 0; i < S.hist.length; i++) {
    const x = colX(i) + COLW / 2; if (x < 0) continue;
    const y = yOf(S.hist[i].mid); started ? c.lineTo(x, y) : c.moveTo(x, y); started = true;
  }
  c.strokeStyle = 'rgba(255,255,255,.85)'; c.lineWidth = 1.3; c.stroke();

  // confirmed walls: dashed guides for the 3 biggest per side
  const ws = [...S.walls.values()].filter((w) => w.confirmed);
  const topSide = (sd) => ws.filter((w) => w.side === sd).sort((a, b) => b.qty - a.qty).slice(0, 3);
  c.setLineDash([4, 4]); c.lineWidth = 1;
  for (const w of [...topSide('b'), ...topSide('a')]) {
    const y = yOf(w.side === 'b' ? w.price + w.g / 2 : w.price - w.g / 2);
    c.strokeStyle = w.side === 'b' ? 'rgba(47,209,176,.55)' : 'rgba(255,107,91,.55)';
    c.beginPath(); c.moveTo(0, y); c.lineTo(H.pw, y); c.stroke();
  }
  c.setLineDash([]);

  // price axis
  c.fillStyle = '#0f1216'; c.fillRect(H.pw, 0, AXIS_W, H.h);
  c.strokeStyle = '#222831'; c.beginPath(); c.moveTo(H.pw + 0.5, 0); c.lineTo(H.pw + 0.5, H.h); c.stroke();
  const span = S.win.hi - S.win.lo, step = nice(span / Math.max(4, H.h / 46)), d = decimalsOf(step);
  c.font = '11px ' + getComputedStyle(document.body).getPropertyValue('--mono'); c.textAlign = 'left'; c.textBaseline = 'middle';
  for (let p = Math.ceil(S.win.lo / step) * step; p <= S.win.hi; p += step) {
    const y = yOf(p); c.fillStyle = '#5d6672'; c.fillText(fmtP(p, d), H.pw + 8, y);
    c.fillStyle = 'rgba(255,255,255,.04)'; c.fillRect(0, Math.round(y), H.pw, 1);
  }
  // wall tags on the axis
  for (const w of ws) {
    const y = yOf(w.side === 'b' ? w.price + w.g / 2 : w.price - w.g / 2);
    c.fillStyle = w.side === 'b' ? '#2fd1b0' : '#ff6b5b';
    c.fillRect(H.pw + 1, y - 1, 5, 3);
  }
  // last price tag
  const lp = S.last ?? S.mid;
  if (lp != null) {
    const y = yOf(lp);
    c.fillStyle = S.lastSide === 'sell' ? '#ff6b5b' : '#2fd1b0';
    c.fillRect(H.pw + 2, y - 9, AXIS_W - 4, 18);
    c.fillStyle = '#05080a'; c.font = '600 11px ' + getComputedStyle(document.body).getPropertyValue('--mono');
    c.fillText(fmtP(lp, pDec()), H.pw + 7, y);
  }
  // crosshair + size readout
  if (H.hover && H.hover.x < H.pw) {
    const { x, y } = H.hover, p = pOf(y);
    c.strokeStyle = 'rgba(255,255,255,.35)'; c.beginPath(); c.moveTo(0, y + 0.5); c.lineTo(H.pw, y + 0.5); c.moveTo(x + 0.5, 0); c.lineTo(x + 0.5, H.h); c.stroke();
    const g = S.group, isBid = p < S.mid;
    const key = isBid ? snap(Math.floor(p / g + 1e-9) * g) : snap(Math.ceil(p / g - 1e-9) * g);
    const q = (isBid ? S.bB : S.bA).get(key) || 0;
    const ci = S.hist.length - Math.ceil((H.pw - x) / COLW);
    const col = S.hist[ci];
    const ago = col ? Math.round((Date.now() - col.t) / 1000) : null;
    const lines = [`${fmtP(key)}  ${isBid ? 'bid' : 'ask'} bin`, `now: ${fmtQ(q)} ${unit()}  (${S.med ? (q / S.med).toFixed(1) : 0}×)`];
    if (ago != null) lines.push(`${ago}s ago · mid ${fmtP(col.mid, pDec())}`);
    c.font = '11px system-ui'; const tw = Math.max(...lines.map((l) => c.measureText(l).width)) + 14;
    const bx = Math.min(x + 12, H.pw - tw - 4), by = Math.max(4, Math.min(y + 12, H.h - lines.length * 15 - 10));
    c.fillStyle = 'rgba(10,12,15,.92)'; c.fillRect(bx, by, tw, lines.length * 15 + 8);
    c.strokeStyle = '#333b46'; c.strokeRect(bx + 0.5, by + 0.5, tw, lines.length * 15 + 8);
    c.fillStyle = '#d8dde4'; lines.forEach((l, i) => c.fillText(l, bx + 7, by + 12 + i * 15));
  }
}

/* ---------------- DOM panels ---------------- */
function setHTML(id, html) { if (S.html[id] !== html) { S.html[id] = html; $('#' + id).innerHTML = html; } }

function renderTop() {
  $('#last').textContent = fmtP(S.last ?? S.mid, pDec());
  $('#last').style.color = S.lastSide === 'sell' ? 'var(--ask)' : 'var(--bid)';
  $('#spread').textContent = `${fmtP(S.ba - S.bb, pDec())} · ${((S.ba - S.bb) / S.mid * 1e4).toFixed(1)}bp`;
}

function ladderBins(map, isBid, step) {
  const out = new Map();
  for (const [p, q] of map) {
    const k = isBid ? snap(Math.floor(p / step + 1e-9) * step) : snap(Math.ceil(p / step - 1e-9) * step);
    out.set(k, (out.get(k) || 0) + q);
  }
  return out;
}
function renderLadder() {
  const z = LZOOM[S.lz], step = snap(S.group * z);
  const N = Math.max(6, Math.floor(($('#ladder').clientHeight - 24) / 19 / 2));
  const lB = ladderBins(S.bids, true, step), lA = ladderBins(S.asks, false, step);
  const bbk = snap(Math.floor(S.bb / step + 1e-9) * step), bak = snap(Math.ceil(S.ba / step - 1e-9) * step);
  // walk down the price grid from the top row; S.loff shifts the window (positive = higher prices)
  const rows = [];
  let p = snap(bak + (N - 1 + S.loff) * step), n = 0, sawAsk = false, midDone = false;
  while (n < 2 * N && p > 0) {
    if (p >= bak) { rows.push([p, lA.get(p) || 0, 'a']); n++; sawAsk = true; }
    else if (p <= bbk) {
      if (sawAsk && !midDone) { rows.push(null); midDone = true; }
      rows.push([p, lB.get(p) || 0, 'b']); n++;
    }
    p = snap(p - step);
  }
  const real = rows.filter(Boolean);
  const max = Math.max(...real.map((r) => r[1]), 1e-12);
  const baseQ = S.med * z;   // an "average" row at this zoom
  const row = (r) => {
    if (!r) return `<div class="spreadrow">mid ${fmtP(S.mid, pDec())} · last ${fmtP(S.last, pDec())}</div>`;
    const [p, q, side] = r, str = baseQ ? q / baseQ : 0, wall = str >= S.thresh;
    const cell = `<div class="c ${side}"><i class="fill" style="width:${(q / max * 100).toFixed(1)}%"></i><span>${q ? fmtQ(q) : ''}</span>${wall ? `<em class="x">${str.toFixed(1)}×</em>` : ''}</div>`;
    return `<div class="row${wall ? ' wall' : ''}">${side === 'b' ? cell : '<div></div>'}<div class="p">${fmtP(p)}</div>${side === 'a' ? cell : '<div></div>'}</div>`;
  };
  setHTML('ladder', rows.map(row).join(''));
  $('#lzLabel').textContent = z + '×';
  const top = real[0] ? real[0][0] : S.mid, bot = real.length ? real[real.length - 1][0] : S.mid;
  const edge = (top - S.mid) / S.mid * 100 > S.cov.a || (S.mid - bot) / S.mid * 100 > S.cov.b;
  $('#ladderMeta').innerHTML = `rows of ${fmtP(step, decimalsOf(step))} · ${pct((bot - S.mid) / S.mid * 100)} to ${pct((top - S.mid) / S.mid * 100)}`
    + (S.loff ? ' · scrolled' : '')
    + (isStock(S.symbol) ? ` · book ${Math.max(0, Math.round((Date.now() - S.bookAt) / 1000))}s old` : '')
    + `<br>book reaches −${S.cov.b > 50 ? '50%+' : S.cov.b.toFixed(2) + '%'} / +${S.cov.a > 50 ? '50%+' : S.cov.a.toFixed(2) + '%'}${edge ? ` <span style="color:var(--warn)">· past ${isStock(S.symbol) ? 'the posted book' : "Kraken's 1000-level depth"}</span>` : ''}`;
}

let lastSide = 0;
function renderSide() {
  const now = Date.now();
  if (now - lastSide < 700) return;   // side panels don't need 4 fps
  lastSide = now;
  renderSignal(); renderSetups(); renderWalls(); renderPaper(); renderLog();
}

function renderSignal() {
  const s = S.sig; if (!s) return;
  const label = s.score > 0.25 ? ['Bid-supported', 'bidc', 'long bias'] : s.score < -0.25 ? ['Offer-heavy', 'askc', 'short bias'] : ['Balanced', '', 'no edge'];
  const sup = S.setups.long && S.setups.long.anchor, res = S.setups.short && S.setups.short.anchor;
  setHTML('signal', `
    <div class="bias ${label[1]}">${label[0]} <span class="muted">· ${label[2]}</span></div>
    <div class="gauge"><i style="left:${((s.score + 1) / 2 * 100).toFixed(1)}%"></i></div>
    <div class="kv">
      <span>Book imbalance within ±${s.near.toFixed(2)}%</span><b class="${s.imb >= 0 ? 'bidc' : 'askc'}">${pct(s.imb * 100, 0)}</b>
      <span>Bids / asks resting there</span><b>${fmtQ(s.B)} / ${fmtQ(s.A)}</b>
      <span>Wall pressure (size ÷ distance)</span><b class="${s.wp >= 0 ? 'bidc' : 'askc'}">${pct(s.wp * 100, 0)}</b>
      <span>Nearest support wall</span><b class="bidc">${sup ? `${fmtP(sup.price)} · ${fmtQ(sup.qty)}` : '—'}</b>
      <span>Nearest resistance wall</span><b class="askc">${res ? `${fmtP(res.price)} · ${fmtQ(res.qty)}` : '—'}</b>
    </div>`);
  $('#sigMeta').textContent = `avg level ${fmtQ(S.med)} ${unit()}`;
}

function renderSetups() {
  const card = (s, dir) => {
    if (!s) return `<div class="setup"><header><b class="${dir === 'long' ? 'bidc' : 'askc'}">${dir === 'long' ? 'Long off support' : 'Short off resistance'}</b></header><div class="empty">No confirmed ${dir === 'long' ? 'bid' : 'ask'} wall in range yet.</div></div>`;
    const L = dir === 'long';
    const why = s.rr == null
      ? `No opposing wall to target — wait for one, or widen the range.`
      : `Rest ${L ? 'just above' : 'just below'} the ${fmtQ(s.anchor.qty)} ${unit()} ${L ? 'bid' : 'ask'} wall, stop on the far side of it, take profit in front of the ${fmtQ(s.other.qty)} ${unit()} ${L ? 'ask' : 'bid'} wall. ${s.agrees ? 'Book pressure agrees.' : 'Book pressure does not agree.'}`;
    return `<div class="setup">
      <header><b class="${L ? 'bidc' : 'askc'}">${L ? 'Long off support' : 'Short off resistance'}</b><span class="grade ${s.grade}">${s.grade}</span>
        ${s.rr != null ? `<button data-act="paper" data-dir="${dir}">Paper ${L ? 'long' : 'short'}</button>` : ''}</header>
      <div class="kv">
        <span>Entry (limit)</span><b>${fmtP(s.entry)} <span class="muted">${pct(s.dist)}</span></b>
        <span>Stop</span><b class="askc">${fmtP(s.stop)}</b>
        <span>Target</span><b class="bidc">${s.target != null ? fmtP(s.target) : '—'}</b>
        <span>Reward : risk</span><b>${s.rr != null ? s.rr.toFixed(2) + 'R' : '—'}</b>
      </div>
      <div class="why">${why}</div></div>`;
  };
  setHTML('setups', card(S.setups.long, 'long') + card(S.setups.short, 'short'));
}

function renderWalls() {
  const now = Date.now(), mid = S.mid;
  const rows = S.ranked.slice(0, 12).map((r) => {
    const w = S.walls.get(r.side + r.price);
    const isW = r.str >= S.thresh;
    let chip = '';
    if (w) chip = w.touched ? '<span class="chip hit">hit</span>' : !w.confirmed ? '<span class="chip new">new</span>' : now - w.first > 60000 ? '<span class="chip held">held</span>' : '';
    return `<tr class="${isW ? 'isw' : ''}">
      <td class="${r.side === 'b' ? 'bidc' : 'askc'}">${r.side === 'b' ? 'BID' : 'ASK'}${chip}</td>
      <td>${fmtP(r.price)}</td><td>${fmtQ(r.qty)}</td><td>${fmtV(r.qty * r.price)}</td>
      <td>${r.str.toFixed(1)}×</td><td>${pct((r.price - mid) / mid * 100)}</td><td>${w ? age(now - w.first) : '—'}</td></tr>`;
  }).join('');
  setHTML('walls', rows ? `<table><thead><tr><th>Side</th><th>Price</th><th>Size</th><th>Value</th><th>×Avg</th><th>Dist</th><th>Age</th></tr></thead><tbody>${rows}</tbody></table>` : '<div class="empty">Waiting for book…</div>');
  const n = [...S.walls.values()].filter((w) => w.confirmed).length;
  $('#wallMeta').textContent = `${n} wall${n === 1 ? '' : 's'} ≥ ${S.thresh}× avg · bins of ${fmtP(S.group, decimalsOf(S.group))}`;
}

function renderPaper() {
  const closed = S.orders.filter((o) => o.status === 'won' || o.status === 'lost');
  const wins = closed.filter((o) => o.status === 'won').length;
  const totR = closed.reduce((a, o) => a + o.r, 0);
  const live = S.orders.filter((o) => o.status === 'pending' || o.status === 'open');
  const shown = [...live, ...S.orders.filter((o) => !live.includes(o))].slice(0, 8);
  const item = (o) => {
    const d = o.dec ?? 2, fp = (p) => fmtP(p, d);
    let r = '', act = '';
    if (o.status === 'open' && o.symbol === S.symbol && S.last != null) {
      const ur = (o.dir === 'long' ? S.last - o.fill : o.fill - S.last) / Math.abs(o.fill - o.stop);
      r = `<span class="r ${ur >= 0 ? 'pos' : 'neg'}">${ur >= 0 ? '+' : ''}${ur.toFixed(2)}R</span>`;
      act = `<button class="ghost" data-act="close" data-id="${o.id}">close</button>`;
    } else if (o.status === 'won' || o.status === 'lost') r = `<span class="r ${o.r >= 0 ? 'pos' : 'neg'}">${o.r >= 0 ? '+' : ''}${o.r.toFixed(2)}R</span>`;
    else if (o.status === 'pending') act = `<button class="ghost" data-act="cancel" data-id="${o.id}">cancel</button>`;
    return `<div class="ord"><span class="d ${o.dir === 'long' ? 'bidc' : 'askc'}">${o.dir === 'long' ? 'L' : 'S'}</span>
      <span>${esc(o.symbol)} · ${o.status}${o.why ? ' (' + esc(o.why) + ')' : ''}</span><span>${r} ${act}</span>
      <small>in ${fp(o.fill ?? o.entry)} · stop ${fp(o.stop)} · tgt ${fp(o.target)}${o.exit != null ? ' · out ' + fp(o.exit) : ''}</small></div>`;
  };
  setHTML('paper', `<div class="stats"><span>Closed <b>${closed.length}</b></span><span>Win rate <b>${closed.length ? Math.round(wins / closed.length * 100) + '%' : '—'}</b></span><span>Total <b class="${totR >= 0 ? 'pos' : 'neg'}">${closed.length ? (totR >= 0 ? '+' : '') + totR.toFixed(2) + 'R' : '—'}</b></span></div>`
    + (shown.length ? shown.map(item).join('') : '<div class="empty">Take a setup above to paper-test whether walls hold.</div>'));
}

function renderLog() {
  setHTML('log', S.events.length ? S.events.map((e) => `<div class="ev ${e.kind}"><time>${clock(e.t)}</time><span>${e.html}</span></div>`).join('') : '<div class="empty">Walls appearing, getting pulled or absorbed show up here.</div>');
}

function setConn(state) {
  const el = $('#conn'); el.className = 'conn ' + state;
  el.querySelector('span').textContent = state === 'live' ? (isStock(S.symbol) ? `live · Robinhood ${POLL_MS / 1000}s` : 'live · Kraken') : state;
}
function checkStale() {
  if (isStock(S.symbol)) return;
  if (S.ws && S.ws.readyState === 1 && S.lastMsg && Date.now() - S.lastMsg > 15000) { setConn('stale'); S.ws.close(); }
}

/* ---------------- wiring ---------------- */
function init() {
  if (!RANGES.includes(S.rangePct)) S.rangePct = 2;
  if (IN_CLAUDE && !isStock(S.symbol)) S.symbol = 'SPY';
  if (!IN_CLAUDE && isStock(S.symbol)) S.symbol = 'BTC/USD';
  $('#symbol').value = S.symbol;
  S.stockOpts = [...STOCK.values()].map(([t, n, g]) => `<option value="${t}" label="${esc(n || t)} · ${esc(g)}${IN_CLAUDE ? '' : ' (stock · Claude version)'}">`).join('');
  $('#pairs').innerHTML = (IN_CLAUDE ? '' : MARKETS.map((x) => `<option value="${x}">`).join('')) + S.stockOpts;
  $('#symbol').title = IN_CLAUDE ? `${STOCK.size} stocks & ETFs (from iv-scanner) or any US ticker` : 'Any Kraken pair, or a stock ticker';
  $('#foot').textContent = IN_CLAUDE
    ? 'Stock order books: your Robinhood connector (Level 2 snapshot every 2.5s, read only). Tickers from iv-scanner. Paper trading only, nothing is sent to any broker. Walls can be pulled at any time; this is a reading tool, not financial advice.'
    : 'Live data: Kraken public WebSocket v2 (level 2, 1000 levels/side, checksum-verified). Paper trading only, nothing is sent to any broker. Walls can be pulled at any time; this is a reading tool, not financial advice.';
  $('#range').value = String(S.rangePct);
  $('#thresh').value = S.thresh; $('#threshOut').textContent = S.thresh + '×';
  $('#sound').checked = S.sound;

  $('#symbol').onchange = (e) => {
    const sym = resolveSymbol(e.target.value);
    if (!sym) { logEv('sys', `No market "${esc(e.target.value)}"`); e.target.value = S.symbol; return; }
    if (isStock(sym) && !IN_CLAUDE) {
      setNotice(`${esc(sym)} is a stock. Stock order books come from Robinhood, which only the Claude version of Wallwatch can reach${CLAUDE_URL ? `: <a href="${CLAUDE_URL}" target="_blank" rel="noopener">open it in Claude</a>` : '.'}`);
      e.target.value = S.symbol; return;
    }
    if (!isStock(sym) && IN_CLAUDE) {
      setNotice(`Crypto runs on the GitHub Pages version, since Claude pages can't open Kraken's live feed: <a href="${PAGES_URL}" target="_blank" rel="noopener">${PAGES_URL}</a>`);
      e.target.value = S.symbol; return;
    }
    e.target.value = sym; e.target.blur(); S.loff = 0; switchSymbol(sym);
  };
  $('#symbol').onfocus = (e) => e.target.select();
  $('#group').onchange = (e) => { S.group = +e.target.value; store.set(`group.${S.symbol}.${S.rangePct}`, S.group); S.walls.clear(); S.html = {}; };
  $('#range').onchange = (e) => setRange(+e.target.value);
  $('#thresh').oninput = (e) => { S.thresh = +e.target.value; store.set('thresh', S.thresh); $('#threshOut').textContent = S.thresh + '×'; };
  $('#sound').onchange = (e) => { S.sound = e.target.checked; store.set('sound', S.sound); if (S.sound) beep('approach'); };

  // pointerdown so a panel re-render between press and release can't swallow the click
  document.body.addEventListener('pointerdown', (e) => {
    const b = e.target.closest('[data-act]'); if (!b) return;
    const act = b.dataset.act;
    if (act === 'paper') placePaper(b.dataset.dir);
    else if (act === 'lz+' || act === 'lz-') { const old = LZOOM[S.lz]; S.lz = Math.max(0, Math.min(LZOOM.length - 1, S.lz + (act === 'lz+' ? -1 : 1))); S.loff = Math.round(S.loff * old / LZOOM[S.lz]); if (S.ready) renderLadder(); }
    else if (act === 'lc') { S.loff = 0; if (S.ready) renderLadder(); }
    else if (act === 'rh-retry') { setNotice(''); startFeed(); }
    else paperAction(act, +b.dataset.id);
    lastSide = 0;
  });

  H.cv.addEventListener('mousemove', (e) => { const r = H.cv.getBoundingClientRect(); H.hover = { x: e.clientX - r.left, y: e.clientY - r.top }; renderHeat(); });
  H.cv.addEventListener('mouseleave', () => { H.hover = null; renderHeat(); });
  // scroll on the heatmap = zoom the price range; scroll on the ladder = move up/down the book
  let lastWheel = 0;
  H.cv.addEventListener('wheel', (e) => {
    e.preventDefault();
    if (Date.now() - lastWheel < 180) return;   // trackpads fire bursts; one step per gesture
    lastWheel = Date.now();
    const i = RANGES.indexOf(S.rangePct), j = Math.max(0, Math.min(RANGES.length - 1, (i < 0 ? 3 : i) + (e.deltaY > 0 ? 1 : -1)));
    setRange(RANGES[j]);
  }, { passive: false });
  $('#ladder').addEventListener('wheel', (e) => {
    e.preventDefault();
    S.loff += e.deltaY < 0 ? 3 : -3;
    if (S.ready) renderLadder();
  }, { passive: false });
  new ResizeObserver(sizeHeat).observe(H.cv.parentElement);

  logEv('sys', `Watching ${S.symbol}`);
  if (IN_CLAUDE) {
    setConn('connecting');
    window.claude.use('mcp').then((m) => {
      RH = m;
      if (!m) { setNotice(`This copy can't use connectors, so Robinhood stock books can't load. Crypto runs at <a href="${PAGES_URL}" target="_blank" rel="noopener">${PAGES_URL}</a>`); setConn('down'); return; }
      startFeed();
    }, () => { setNotice("Connectors failed to load in this view."); setConn('down'); });
  } else connect();
  setInterval(tick, TICK_MS);
}
init();
