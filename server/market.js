import {
  BASE_PERIOD, BASE_VOL, HIST_VOL, BASE_CAP, HIST_HOURS,
  MMR, BOT_TARGET, BOT_MAX, INITIAL_BOTS, DEPTH_REF, SPOT_DEPTH_SCALE, DEFAULT_BAND,
  TAKER_FEE, MAKER_FEE, FUNDING_INTERVAL, FUNDING_BASE, FUNDING_K, FUNDING_CAP, FUNDING_FLOW,
} from './constants.js'
import { getReal } from './realHistory.js'

// Round to a market's own precision (BTC → cents, DOGE → 6dp, PEPE → 10dp).
const clamp = (n, lo, hi) => Math.max(lo, Math.min(hi, n))
const nowBucket = () => Math.floor(Date.now() / 1000 / BASE_PERIOD) * BASE_PERIOD
// standard normal (Box–Muller)
const gauss = () => Math.sqrt(-2 * Math.log(1 - Math.random())) * Math.cos(2 * Math.PI * Math.random())
// per-minute log-return σ of generated history for a vol-1 market (BTC ≈ 0.048%)
const HIST_SIGMA_1M = 0.00048
// saved-market format. Bump it when the history generator changes: older saves
// keep their price and stats but get their candle history regenerated.
const HIST_VERSION = 4

// --- order-flow price-impact model (see the original single-market notes) ---
const AMBIENT_FLOW = 0.28
const MIN_FILL = 4
const FILL_FRAC = 0.4
const DRIFT_FLOW = 7

// ── the bot crowd's mood ─────────────────────────────────────────────────────
// Bots-only trading is not flat noise. Like a real tape it has
//  · a volatility regime: quiet stretches and busy ones (slow, mean-reverting)
//  · short trends: a few minutes of one-sided pressure, then a new roll
//  · impulses: now and then one bot hits the market with size → a wick / big candle
//  · aftershocks ("heat"): after a real move — a player's pump or dump, a
//    liquidation cascade — the crowd piles in and trading stays wild for a while
//    instead of going dead the moment the big order stops.
// None of it has a direction of its own: it adds activity around the price the
// order flow has set, it does not steer it.
const AMBIENT_GAIN = 1.55 // base size of the crowd's flow (× AMBIENT_FLOW)
const REGIME_TICKS = 2400 // time constant of the volatility regime (10 min)
const REGIME_KICK = 0.0125 // per-tick shock to the log-regime (stationary sd ≈ 0.43)
const TREND_BIAS = 0.035 // one-sided share of the flow at full trend
const IMPULSE_EVERY = 1500 // average ticks between bot impulses when calm (~6 min)
const HEAT_FLOOR = 0.0001 // per-tick move (share of price) that counts as a "real" shock
const HEAT_TICKS = 2400 // heat fades with a 10-minute time constant
const HEAT_REF = 0.012 // heat that doubles the crowd's activity (≈ a 1.2% forced move)
const HEAT_MAX = 2 // activity tops out at (1 + HEAT_MAX)×
const NUDGE_FLOW = 8

// Market depth in COIN units of resting liquidity per 1 unit of price change,
// scaled per market so a $0.13 DOGE and a $64k BTC both behave sensibly. The
// factor keeps "1% price move costs ~X of notional" roughly constant.
export const depthFor = (participants) =>
  Math.max(0.05, Math.min(0.8, 0.0018 * participants))

// ── bot order book ───────────────────────────────────────────────────────────
// The visible book is a real, discrete ladder of resting bot limit orders (bids
// below / asks above). Market orders WALK it (consuming levels for slippage), and
// each level replenishes toward its target over a few ticks, so the book fills,
// gets eaten, and refills — a living L2 book rather than a smooth formula.
const BOOK_HALF = 22 // levels maintained per side
const BOOK_SEND = 18 // levels streamed to clients per side
const BOOK_REPLENISH = 0.16 // per-tick fraction a level regrows toward its target
const bookShape = (distPct) => 0.45 + 1.15 * Math.exp(-Math.pow((distPct - 0.0045) / 0.006, 2))
const bookHash = (n) => { const x = Math.sin(n * 127.1) * 43758.5453; return x - Math.floor(x) }

const liquidationPrice = (side, entry, lev) =>
  side === 'long' ? entry * (1 - 1 / lev + MMR) : entry * (1 + 1 / lev - MMR)
const qtyFromMargin = (margin, lev, entry) => (entry ? (margin * lev) / entry : 0)
const unrealizedPnl = (side, entry, price, qty) => (side === 'long' ? price - entry : entry - price) * qty
// isolated liq price from the ACTUAL margin (funding moves margin away from the
// nominal entry/leverage formula): equity = margin + pnl hits MMR x notional
const liqFromMargin = (side, entry, margin, qty) => {
  if (!qty) return entry
  const buffer = (margin - MMR * entry * qty) / qty
  return side === 'long' ? entry - buffer : entry + buffer
}
const round2 = (n) => Math.round(n * 100) / 100

// Final wallet settlement of a closed position. `deposit` is the margin the user
// put in, `fees` the fees already paid on the way in, `funding` the net funding
// received (already folded into `margin`). net = what the wallet actually gained.
function closeOut(pos, exit, reason, symbol, rPrice) {
  const liq = reason === 'liq'
  const gross = liq ? -pos.margin : unrealizedPnl(pos.side, pos.entry, exit, pos.qty)
  const closeFee = liq ? 0 : exit * pos.qty * TAKER_FEE
  const credit = liq ? 0 : Math.max(0, pos.margin + gross - closeFee)
  const deposit = pos.deposit ?? pos.margin
  const fees = (pos.fees || 0) + closeFee
  const net = credit - deposit - (pos.fees || 0)
  const record = {
    symbol, side: pos.side, leverage: pos.leverage, entry: pos.entry, exit: rPrice(exit), qty: pos.qty,
    margin: deposit, pnl: round2(net), gross: round2(liq ? -deposit : gross), fee: round2(fees),
    funding: round2(pos.funding || 0), reason, closedAt: Date.now(),
  }
  return { credit, net, closeFee, record }
}

function firstHit(oldP, newP, pos) {
  const lo = Math.min(oldP, newP)
  const hi = Math.max(oldP, newP)
  const up = newP >= oldP
  const inR = (l) => l != null && l >= lo && l <= hi
  const cand = []
  if (inR(pos.tp)) cand.push({ level: 'tp', price: pos.tp })
  if (inR(pos.sl)) cand.push({ level: 'sl', price: pos.sl })
  if (inR(pos.trailLevel)) cand.push({ level: 'trail', price: pos.trailLevel })
  if (inR(pos.liq)) cand.push({ level: 'liq', price: pos.liq })
  if (!cand.length) return null
  cand.sort((a, b) => (up ? a.price - b.price : b.price - a.price))
  return cand[0]
}

function wick(origin, level) {
  const dir = level >= origin ? 1 : -1
  const pierce = level + dir * origin * 0.0015
  const legStep = Math.max(Math.abs(pierce - origin) / 3, origin * 0.005)
  return [{ target: pierce, step: legStep }, { target: origin, step: legStep }]
}

function liquidityPools(entries, price) {
  const bucket = price * 0.003
  const map = new Map()
  for (const e of entries) {
    const key = Math.round(e.liq / bucket)
    let g = map.get(key)
    if (!g) { g = { price: key * bucket, long: 0, short: 0, count: 0 }; map.set(key, g) }
    if (e.side === 'long') g.long += e.notional
    else g.short += e.notional
    g.count++
  }
  return [...map.values()].map((g) => ({ ...g, weight: g.long + g.short, side: g.long >= g.short ? 'long' : 'short' }))
}
function densestPool(pools, price, maxD = 0.06) {
  let best = null
  for (const p of pools) {
    const d = Math.abs(p.price - price) / price
    if (d > maxD || d < 0.0015) continue
    if (!best || p.weight > best.weight) best = p
  }
  return best
}

const LEVS = [5, 10, 20, 20, 25, 25, 50, 50, 75, 100]
const ADJ = ['degen', 'moon', 'diamond', 'paper', 'turbo', 'giga', 'based', 'rekt', 'ape', 'chad', 'wagmi', 'hodl', 'yolo', 'fomo', 'liquid', 'laser', 'satoshi', 'pump', 'dump', 'cope']
const NOUN = ['ape', 'boi', 'hands', 'whale', 'king', 'ninja', 'wizard', 'goblin', 'frog', 'bull', 'bear', 'sniper', 'wojak', 'pepe', 'maxi', 'lord', 'beast', 'shark', 'chef', 'anon']
const cap = (s) => s[0].toUpperCase() + s.slice(1)
function nickname() {
  const a = ADJ[(Math.random() * ADJ.length) | 0]
  const n = NOUN[(Math.random() * NOUN.length) | 0]
  const num = Math.random() < 0.6 ? String(((Math.random() * 90) | 0) + 10) : ''
  return a + cap(n) + num
}

export class Market {
  // cfg: { symbol, name, base, price, vol, dp, kind }  — settle(userId, {credit, pnl, record}) lives on the hub
  // kind: 'perp' (futures: leverage, funding, liquidation) or 'spot' (own book,
  // own price, thinner liquidity, none of the perp-only mechanics).
  constructor(cfg, settle, spotFill) {
    this.symbol = cfg.symbol
    this.name = cfg.name
    this.baseAsset = cfg.base
    this.dp = cfg.dp
    this.volScale = cfg.vol || 1
    this.band = { ...DEFAULT_BAND, ...(cfg.band || {}) } // price cap / anchor behaviour (see constants.js)
    this.supply = cfg.supply || 0 // circulating coins (for market cap)
    this.totalSupply = cfg.total || 0 // total / max supply (for FDV), 0 = uncapped
    this.seedPrice = cfg.price
    // a brand-new market opens at the coin's REAL exchange price when it was
    // downloaded at boot, so the game starts level with the real world; from then
    // on the price moves only with the game's own order flow. (A saved market
    // keeps its own price — restore() overrides this.)
    {
      const real = getReal(cfg.symbol)
      const last = real && real.m1.length ? real.m1[real.m1.length - 1].c : 0
      if (last > 0 && Number.isFinite(last)) {
        const f = Math.pow(10, cfg.dp)
        const px = Math.round(last * f) / f
        if (px * f >= 1000) this.seedPrice = px // needs ≥ 4 significant digits at this precision
      }
    }
    this.kind = cfg.kind || 'perp'
    this.isPerp = this.kind === 'perp'
    this.liqScale = this.isPerp ? 1 : SPOT_DEPTH_SCALE // spot book is thinner
    this.settle = settle
    this.spotFill = spotFill // hub callback: a spot limit order filled (credit holdings / proceeds)
    this.books = new Map() // userId -> { position, pendingOrders: [] }
    this.makerEvents = [] // limit fills from market orders, flushed with the next tick
    this.feesCollected = 0 // trading fees paid by real users in this market (the house cut)
    this.lastVol = 0 // coin volume traded in the most recent tick (feeds VWAP algo orders)
    this.nextFunding = Math.ceil(Date.now() / 1000 / FUNDING_INTERVAL) * FUNDING_INTERVAL
    this.reset(true)
  }

  // round to this market's price precision
  r(n) { const f = Math.pow(10, this.dp); return Math.round(n * f) / f }
  rq(n) { return Math.round(n * 1e6) / 1e6 } // coin quantity precision

  // fresh 1m + deep history that ENDS exactly on `target` (the live price)
  freshHistory(target) {
    this.liveBars = 0 // closed 1m bars built from real ticks since this history was generated
    // prefer the coin's REAL recent history (downloaded at boot), rescaled to end on `target`
    this.histReal = this.realHistory(target)
    if (this.histReal) return
    const seed = this.genBaseHistory(BASE_CAP, target)
    const k = target / seed.price
    this.base = seed.base.map((c) => ({ ...c, open: this.r(c.open * k), high: this.r(c.high * k), low: this.r(c.low * k), close: this.r(c.close * k) }))
    this.deep = this.genDeepHistory(HIST_HOURS, this.base[0].open, this.base[0].time)
    this.price = this.r(target)
    this.baseCurrent = { time: seed.nextTime, open: this.price, high: this.price, low: this.price, close: this.price, volume: 0 }
  }

  // Keep the newest BASE_CAP one-minute bars. The bars that fall off are NOT
  // thrown away: they are folded into the hourly "deep" history, so what the
  // players traded stays on the 1h / 4h / 1d charts for good (deep itself keeps
  // the most recent HIST_HOURS hours).
  trimBase() {
    const over = this.base.length - BASE_CAP
    if (over <= 0) return
    const dropped = this.base.slice(0, over)
    this.base = this.base.slice(over)
    for (const b of dropped) {
      const hour = Math.floor(b.time / 3600) * 3600
      const last = this.deep[this.deep.length - 1]
      if (last && last.time === hour) {
        if (b.high > last.high) last.high = b.high
        if (b.low < last.low) last.low = b.low
        last.close = b.close
        last.volume = Math.round(((last.volume || 0) + (b.volume || 0)) * 100) / 100
      } else if (!last || hour > last.time) {
        this.deep.push({ time: hour, open: b.open, high: b.high, low: b.low, close: b.close, volume: b.volume || 0 })
      }
      // (a bar older than the newest deep hour can't be placed in order — skip it)
    }
    if (this.deep.length > HIST_HOURS) this.deep = this.deep.slice(-HIST_HOURS)
  }

  // Build base (1m) + deep (hourly) history from the coin's real candles, keeping
  // their shape but rescaling prices so the last close is exactly `target` — the
  // game keeps its own price level, the chart shows the real moves that led "here".
  // Volumes are rescaled to the game's own volume scale. Returns false when no
  // real data is available for this coin (the caller then generates history).
  realHistory(target) {
    const real = getReal(this.symbol)
    if (!real || !(target > 0)) return false
    const m1 = real.m1.slice(-BASE_CAP)
    if (m1.length < 720) return false
    const k = target / m1[m1.length - 1].c
    if (!(k > 0) || !Number.isFinite(k)) return false
    // volume: match the median real 1m bar to a typical generated one
    const vols = m1.map((b) => b.v).filter((v) => v > 0).sort((a, b) => a - b)
    const median = vols.length ? vols[vols.length >> 1] : 0
    const vk = median > 0 ? (60 * (DEPTH_REF / target)) / median : 0
    const bar = (b, time, kk, vv) => ({
      time,
      open: this.r(b.o * kk), high: this.r(b.h * kk), low: this.r(b.l * kk), close: this.r(b.c * kk),
      volume: Math.round(b.v * vv * 100) / 100,
    })
    // re-time onto our own clock: the newest real bar becomes "one minute ago"
    const now = nowBucket()
    const t0 = now - m1.length * BASE_PERIOD
    const base = m1.map((b, i) => bar(b, t0 + i * BASE_PERIOD, k, vk))
    // hourly bars from BEFORE the 1m window, ending on the first base bar's open
    const firstRealT = m1[0].t
    const h1 = real.h1.filter((b) => b.t + 3600 <= firstRealT).slice(-HIST_HOURS)
    let deep = []
    if (h1.length) {
      const kd = base[0].open / h1[h1.length - 1].c
      const endHour = Math.floor(base[0].time / 3600) * 3600
      const startHour = endHour - h1.length * 3600
      deep = h1.map((b, i) => bar(b, startHour + i * 3600, kd, vk))
    }
    this.base = base
    this.deep = deep
    this.price = this.r(target)
    this.baseCurrent = { time: now, open: this.price, high: this.price, low: this.price, close: this.price, volume: 0 }
    return true
  }

  // Move this market's PRICE STATE to `target` (fresh history ending there, anchor
  // and seed re-centred, bots and book rebuilt) without touching anyone's book.
  // Used to keep the spot venue level with futures after a whale reset / rebase.
  relevel(target, seed = target) {
    target = +target
    if (!(target > 0)) return false
    this.freshHistory(target)
    this.seedPrice = seed > 0 ? seed : this.price
    this.anchor = this.price
    this.momentum = 0
    this.queue = []
    this.chopTicks = 0
    this.calmCrowd()
    this.drift = 0
    this.spike = false
    this.pendingFlow = 0
    this.bots = []
    for (let i = 0; i < INITIAL_BOTS; i++) this.bots.push(this.makeBot(this.price, 0.5))
    this.initBook()
    this.epoch = (this.epoch || 0) + 1
    return true
  }

  reset(initial = false) {
    this.freshHistory(this.seedPrice)
    this.momentum = 0
    this.bots = []
    for (let i = 0; i < INITIAL_BOTS; i++) this.bots.push(this.makeBot(this.price, 0.5))
    this.harvested = 0
    this.harvestedReal = 0
    this.liquidatedReal = 0
    this.liquidatedTotal = 0
    this.queue = []
    this.chopTicks = 0
    this.calmCrowd()
    this.drift = 0
    this.spike = false
    this.pendingFlow = 0
    this.anchor = this.seedPrice
    this.autoHunt = false
    this.autoCd = 0
    if (!initial) {
      for (const [uid, book] of this.books) {
        book.position = null
        book.pendingOrders = []
        book.algos = []
      }
    }
    this.initBook()
    this.epoch = (this.epoch || 0) + 1
  }

  // ── persistence: price + candle history survive a server restart ──────────
  // Candles are packed as [time, open, high, low, close, volume] to keep it small.
  serialize() {
    const pack = (c) => [c.time, c.open, c.high, c.low, c.close, c.volume]
    return {
      v: HIST_VERSION,
      real: !!this.histReal, // candle history came from real market data
      price: this.price,
      anchor: this.anchor,
      seedPrice: this.seedPrice,
      harvested: this.harvested,
      harvestedReal: this.harvestedReal || 0,
      liquidatedReal: this.liquidatedReal || 0,
      liquidatedTotal: this.liquidatedTotal,
      feesCollected: this.feesCollected,
      baseCurrent: this.baseCurrent,
      base: this.base.map(pack),
      deep: this.deep.map(pack),
    }
  }

  restore(st) {
    if (!st || !(st.v >= 1 && st.v <= HIST_VERSION) || !(st.price > 0) || !st.baseCurrent || !Array.isArray(st.base) || !st.base.length) return false
    // also rebuild a generated history once real data for this coin is available
    if (st.v !== HIST_VERSION || (!st.real && getReal(this.symbol))) {
      // old save: its generated candles hugged one level on every timeframe.
      // Keep the price (open positions resume exactly where they were) and the
      // market stats, but rebuild the chart history so it ends on that price.
      this.freshHistory(st.price)
      this.anchor = st.anchor > 0 ? st.anchor : st.price
      if (st.seedPrice > 0) this.seedPrice = st.seedPrice
      this.harvested = st.harvested || 0
      this.harvestedReal = st.harvestedReal || 0; this.liquidatedReal = st.liquidatedReal || 0
      this.liquidatedTotal = st.liquidatedTotal || 0
      this.feesCollected = st.feesCollected || 0
      this.bots = []
      for (let i = 0; i < INITIAL_BOTS; i++) this.bots.push(this.makeBot(this.price, 0.5))
      this.initBook()
      this.epoch = (this.epoch || 0) + 1
      return true
    }
    const unpack = (a) => ({ time: a[0], open: a[1], high: a[2], low: a[3], close: a[4], volume: a[5] })
    this.price = st.price
    this.anchor = st.anchor > 0 ? st.anchor : st.price
    if (st.seedPrice > 0) this.seedPrice = st.seedPrice
    this.harvested = st.harvested || 0
      this.harvestedReal = st.harvestedReal || 0; this.liquidatedReal = st.liquidatedReal || 0
    this.liquidatedTotal = st.liquidatedTotal || 0
    this.feesCollected = st.feesCollected || 0
    this.base = st.base.map(unpack)
    this.deep = Array.isArray(st.deep) ? st.deep.map(unpack) : this.deep
    this.baseCurrent = st.baseCurrent
    this.histReal = !!st.real // describes the candles restored from the save, not this boot's download
    // the server was down: close the open bar and bridge the gap up to now with
    // candles that wander but END on the saved price, so open positions resume at
    // exactly the price they left off at (no PnL jump, no retro SL/liq hits)
    const now = nowBucket()
    if (now > this.baseCurrent.time) {
      this.base.push(this.baseCurrent)
      const gap = Math.min((now - this.baseCurrent.time) / BASE_PERIOD - 1, BASE_CAP)
      if (gap > 0) this.base.push(...this.bridge(gap, now - gap * BASE_PERIOD, this.price))
      this.trimBase()
      this.baseCurrent = { time: now, open: this.price, high: this.price, low: this.price, close: this.price, volume: 0 }
    }
    // bots + resting ladder are ephemeral — rebuild them around the restored price
    this.bots = []
    for (let i = 0; i < INITIAL_BOTS; i++) this.bots.push(this.makeBot(this.price, 0.5))
    this.initBook()
    this.epoch = (this.epoch || 0) + 1
    return true
  }

  // Re-level the whole market to `target`: fresh candle history (1m + deep) that
  // has always lived around that price and ends exactly on it — no giant spike
  // candle like a Drive leaves behind — with the mean-reversion anchor and seed
  // moved there too so price doesn't drift back. Open positions and resting
  // orders are rescaled by target/old (price ×f, qty ÷f) so every margin,
  // notional and dollar PnL stays exactly what it was.
  rebase(target) {
    target = this.r(+target)
    if (!Number.isFinite(target) || !(target > 0) || !(this.price > 0)) return false
    // A target too small for this coin's price precision would round entry and
    // liquidation prices onto the same tick (and liquidate everyone); a huge
    // jump rounds quantities to nothing. Refuse both.
    if (target * Math.pow(10, this.dp) < 1000) return false // one tick must be ≤ 0.1% of the price
    const f = target / this.price
    if (f > 100 || f < 0.01) return false
    this.freshHistory(target)
    this.seedPrice = this.price
    this.anchor = this.price
    this.momentum = 0
    this.queue = []
    this.chopTicks = 0
    this.calmCrowd()
    this.drift = 0
    this.spike = false
    this.pendingFlow = 0
    const px = (v) => (v ? this.r(v * f) : v)
    for (const book of this.books.values()) {
      const pos = book.position
      if (pos) {
        pos.entry = px(pos.entry); pos.liq = px(pos.liq); pos.sl = px(pos.sl); pos.tp = px(pos.tp)
        pos.qty = this.rq(pos.qty / f)
        if (pos.trail) { pos.trail.anchor = px(pos.trail.anchor); pos.trailLevel = px(pos.trailLevel) }
      }
      for (const o of book.pendingOrders) {
        o.price = px(o.price); o.sl = px(o.sl); o.tp = px(o.tp)
        o.qty = this.rq(o.qty / f); o.filled = this.rq(o.filled / f)
      }
      // running TWAP/VWAP orders: coin quantities rescale, dollar sums stay put,
      // so the average fill and the market VWAP benchmark both move ×f
      for (const a of book.algos || []) {
        a.sl = px(a.sl); a.tp = px(a.tp)
        a.filledQty = (a.filledQty || 0) / f
        a.mVol = (a.mVol || 0) / f
        a.expVol = (a.expVol || 0) / f
      }
    }
    this.bots = []
    for (let i = 0; i < INITIAL_BOTS; i++) this.bots.push(this.makeBot(this.price, 0.5))
    this.initBook()
    this.epoch = (this.epoch || 0) + 1
    return true
  }


  // -- funding --------------------------------------------------------------
  // predicted rate for the next settlement, from the crowd's OI imbalance
  fundingRate() {
    let L = 0, S = 0
    for (const e of this.mapEntries()) { if (e.side === 'long') L += e.notional; else S += e.notional }
    const imb = L + S > 0 ? (L - S) / (L + S) : 0
    return Math.round(clamp(FUNDING_BASE + FUNDING_K * imb, -FUNDING_CAP, FUNDING_CAP) * 1e7) / 1e7
  }
  // Settle funding ZERO-SUM between real users, like a real exchange: rate > 0 →
  // longs pay shorts, rate < 0 → shorts pay longs. Only notional that has a real
  // counterparty is charged: pot = |rate| x min(payer notional, receiver notional),
  // collected from payers and paid to receivers pro-rata by notional. No one on
  // the other side → nobody pays. It moves the isolated margin (and liq price).
  applyFunding(userEvents) {
    const rate = this.fundingRate()
    const payerSide = rate >= 0 ? 'long' : 'short'
    const payers = [], receivers = []
    let payN = 0, recN = 0
    for (const [uid, book] of this.books) {
      const pos = book.position
      if (!pos) continue
      const n = pos.qty * this.price
      if (pos.side === payerSide) { payers.push({ uid, pos, n }); payN += n } else { receivers.push({ uid, pos, n }); recN += n }
    }
    const pot = Math.abs(rate) * Math.min(payN, recN)
    if (pot > 0) {
      const settle = (list, total, sign) => {
        for (const { uid, pos, n } of list) {
          const amt = sign * pot * (n / total) // + received, - paid
          pos.margin = round2(pos.margin + amt)
          pos.funding = round2((pos.funding || 0) + amt)
          pos.liq = this.r(liqFromMargin(pos.side, pos.entry, pos.margin, pos.qty))
          userEvents.push({ userId: uid, symbol: this.symbol, event: { type: 'funding', symbol: this.symbol, side: pos.side, amount: round2(amt), rate, id: Date.now() + Math.random() } })
        }
      }
      settle(payers, payN, -1)
      settle(receivers, recN, 1)
    }
    // The settlement minute moves price by the funding VOLUME, not a fixed %:
    // part of the matched notional reacts (more of it the closer the rate is to
    // the cap) and that flow walks the book, so the candle size follows how much
    // money actually changed hands vs the market's depth. No funding paid → no
    // move. Direction: negative → dump, positive → pump. Capped at 3% of price.
    if (pot > 0) {
      const matched = Math.min(payN, recN) / this.price // coins on both sides
      const flow = matched * FUNDING_FLOW * Math.min(1, Math.abs(rate) / FUNDING_CAP)
      const cap = 0.03 * this.price * this.depth()
      this.pendingFlow += (rate >= 0 ? 1 : -1) * Math.min(flow, cap)
    }
  }

  book(userId) {
    let b = this.books.get(userId)
    if (!b) { b = { position: null, pendingOrders: [], algos: [] }; this.books.set(userId, b) }
    if (!b.algos) b.algos = []
    return b
  }
  dropIfEmpty(userId) {
    const b = this.books.get(userId)
    if (b && !b.position && (!b.pendingOrders || !b.pendingOrders.length) && (!b.algos || !b.algos.length)) this.books.delete(userId)
  }

  makeBot(price, pLong) {
    const side = Math.random() < pLong ? 'long' : 'short'
    const leverage = LEVS[(Math.random() * LEVS.length) | 0]
    const margin = Math.round(Math.random() ** 2 * 450 + 50)
    const entry = price
    const qty = qtyFromMargin(margin, leverage, entry)
    const liq = this.r(liquidationPrice(side, entry, leverage))
    let sl = null
    if (Math.random() < 0.3) {
      const d = Math.random() * 0.02 + 0.005
      sl = this.r(side === 'long' ? entry * (1 - d) : entry * (1 + d))
    }
    return { id: 'b' + Math.random().toString(36).slice(2, 9), name: nickname(), side, leverage, margin, entry: this.r(entry), qty, liq, sl }
  }

  // ── synthetic history ──────────────────────────────────────────────────────
  // A log random walk with volatility clustering (quiet stretches and bursts) and
  // short-lived trends, sampled in a few sub-steps per bar for natural wicks.
  // Because it is a walk (not noise around a fixed level), the price range of a
  // window grows with its length — so 60 candles of 15m span visibly more than
  // 60 candles of 1m, like a real market. Returns bars in LOG space from 0.
  synthPath(count, sigma, pull = 0) {
    const out = []
    let x = 0
    let lv = 0 // log of the volatility regime (slow mean-reverting)
    let tr = 0 // persistent drift per bar (fades over ~30 bars)
    for (let i = 0; i < count; i++) {
      lv = lv * 0.985 + gauss() * 0.09
      tr = tr * 0.97 + gauss() * sigma * 0.012
      // occasional impulse bar (news candle)
      const s = sigma * Math.exp(lv - 0.135) * (Math.random() < 0.012 ? 2.6 : 1)
      const open = x
      let hi = x, lo = x
      // `pull` = faint long-horizon mean reversion so multi-day ranges stay plausible
      const back = -x * pull
      for (let k = 0; k < 5; k++) {
        x += (tr + back) / 5 + gauss() * s * 0.4472 // 1/√5
        if (x > hi) hi = x
        if (x < lo) lo = x
      }
      out.push({ open, high: hi, low: lo, close: x })
    }
    return out
  }
  // synthetic volume for a bar of `range` (fraction of price) lasting `mins` minutes,
  // on the same scale as the live tick flow so history and live bars match
  synthVolume(range, mins, price) {
    return Math.round((range * (44000 / Math.sqrt(mins)) + 22 + Math.random() * 31) * mins * (DEPTH_REF / price) * 100) / 100
  }

  // `count` 1m bars from `t0` that start and finish at `price` (the walk with its
  // drift removed — a Brownian bridge), used to fill the gap after a restart.
  bridge(count, t0, price) {
    const path = this.synthPath(count, HIST_SIGMA_1M * this.volScale)
    const end = path.length ? path[path.length - 1].close : 0
    const out = []
    for (let i = 0; i < count; i++) {
      const b = path[i]
      const d0 = (end * i) / count, d1 = (end * (i + 1)) / count // linear drift to subtract
      const open = price * Math.exp(b.open - d0)
      const close = price * Math.exp(b.close - d1)
      const hi = Math.max(open, close, price * Math.exp(b.high - d1))
      const lo = Math.min(open, close, price * Math.exp(b.low - d1))
      out.push({
        time: t0 + i * BASE_PERIOD,
        open: this.r(open), high: this.r(hi), low: this.r(lo), close: this.r(close),
        volume: this.synthVolume((hi - lo) / (open || 1), 1, open),
      })
    }
    return out
  }
  genBaseHistory(count, start) {
    const path = this.synthPath(count, HIST_SIGMA_1M * this.volScale, 0.00015)
    const base = []
    let t = nowBucket() - count * BASE_PERIOD
    let price = start
    for (const b of path) {
      const open = start * Math.exp(b.open)
      const hi = start * Math.exp(b.high)
      const lo = start * Math.exp(b.low)
      price = start * Math.exp(b.close)
      base.push({
        time: t,
        open: this.r(open), high: this.r(hi), low: this.r(lo), close: this.r(price),
        volume: this.synthVolume((hi - lo) / (open || 1), 1, open),
      })
      t += BASE_PERIOD
    }
    return { base, price: this.r(price), nextTime: t }
  }
  // ~3 months of hourly bars from the same walk, rescaled so the final close
  // equals `endPrice` (contiguous with the live base)
  genDeepHistory(hours, endPrice, base0Time) {
    const endHour = Math.floor(base0Time / 3600) * 3600
    const startHour = endHour - hours * 3600
    // an hour is 60 one-minute steps; slightly damped so 3 months stay plausible
    const path = this.synthPath(hours, HIST_SIGMA_1M * this.volScale * Math.sqrt(60) * 0.65, 0.0008)
    const end = path.length ? path[path.length - 1].close : 0
    const out = []
    let t = startHour
    for (const b of path) {
      const open = endPrice * Math.exp(b.open - end)
      const hi = endPrice * Math.exp(b.high - end)
      const lo = endPrice * Math.exp(b.low - end)
      out.push({
        time: t,
        open: this.r(open), high: this.r(hi), low: this.r(lo), close: this.r(endPrice * Math.exp(b.close - end)),
        volume: Math.round(this.synthVolume((hi - lo) / (open || 1), 60, open)),
      })
      t += 3600
    }
    return out
  }

  // price factor: coin-flow constants and depth are BTC-tuned, so scale them by
  // (DEPTH_REF / price) to keep percentage price-impact consistent across markets.
  pf() { return DEPTH_REF / (this.price || DEPTH_REF) }

  depth() {
    let realActive = 0
    for (const b of this.books.values()) if (b.position) realActive++
    const participants = this.bots.length + realActive * 4
    const f = this.pf()
    return depthFor(participants) * f * f * this.liqScale // coin depth per $1 (∝ 1/price²)
  }

  // Average execution price for a MARKET order of `qty` coins. It walks the book,
  // so the taker pays slippage: with a locally-linear book the average fill sits
  // half the price-impact away from mid. Tiny orders barely move; a whale-sized
  // notional visibly drags its own entry. Δimpact = qty / depth, slip = impact/2.
  execPrice(side, qty) {
    const rho = this.depth()
    const slip = rho > 0 ? Math.abs(qty) / rho / 2 : 0
    const p = side === 'long' ? this.price + slip : this.price - slip
    return this.r(clamp(p, this.price * 0.5, this.price * 2))
  }

  // ── bot order book ─────────────────────────────────────────────────────────
  // price granularity of the book — a "nice" tick ≈ 0.015% of price, so the
  // touch spread is consistent across a $64k BTC and a $0.0000092 PEPE.
  bookTick() {
    const p = this.price > 0 ? this.price : this.seedPrice
    const raw = p * 0.00015
    const mag = Math.pow(10, Math.floor(Math.log10(raw)))
    const norm = raw / mag // 1..10
    const nice = norm < 1.5 ? 1 : norm < 3.5 ? 2 : norm < 7.5 ? 5 : 10
    return Number((nice * mag).toPrecision(2)) // clean decimal, no float noise
  }
  // target resting size at a level: a smooth depth hump + stable walls (~10% of
  // levels), calibrated to `rho` so walking the book ≈ the intended slippage.
  levelTarget(price, rho, tick, key) {
    const distPct = Math.abs(price - this.price) / this.price
    const base = rho * bookShape(distPct) * tick
    const h = bookHash(key)
    const wall = h > 0.9 ? rho * tick * (6 + ((h - 0.9) / 0.1) * 30) : 0
    return Math.max(base + wall, rho * tick * 0.04)
  }
  initBook() {
    this.asks = new Map() // priceKey -> { price, qty }
    this.bids = new Map()
    for (let i = 0; i < 8; i++) this.updateBook() // warm up toward target depth
  }
  // maintain the ladder each tick: regrow toward target, drop stale/wrong-side levels
  updateBook() {
    const tick = this.bookTick()
    const rho = this.depth()
    const maxDist = this.price * 0.04
    const grow = (map, isAsk) => {
      const bestKey = isAsk ? Math.ceil(this.price / tick) : Math.floor(this.price / tick)
      for (let k = 0; k < BOOK_HALF; k++) {
        const key = isAsk ? bestKey + k : bestKey - k
        const price = this.r(key * tick)
        if (Math.abs(price - this.price) > maxDist) break
        if (isAsk ? price <= this.price : price >= this.price) continue
        const target = this.levelTarget(price, rho, tick, key)
        let lvl = map.get(key)
        if (!lvl) lvl = { price, qty: target * 0.4 }
        lvl.price = price
        lvl.qty += (target - lvl.qty) * BOOK_REPLENISH
        map.set(key, lvl)
      }
      for (const [key, lvl] of map) {
        if (Math.abs(lvl.price - this.price) > maxDist * 1.25 || (isAsk ? lvl.price <= this.price : lvl.price >= this.price)) map.delete(key)
      }
    }
    grow(this.asks, true)
    grow(this.bids, false)
  }
  // a market order walks the book: consume levels from the touch outward, return
  // the size-weighted average fill price, and leave the eaten levels thin (they
  // refill over the next ticks). Overflow past the book extrapolates via depth.
  // Real users' resting limit orders on the opposite side are part of the book:
  // the taker trades against them at THEIR price (the maker gets filled right
  // away), ahead of bot liquidity at the same price. `takerId` is skipped so a
  // user never trades with their own order.
  // Returns { price, userQty } — userQty is the part matched against real makers.
  walkBook(side, qty, takerId) {
    if (!qty || qty <= 0) return { price: this.price, userQty: 0 }
    const isBuy = side === 'long'
    const map = isBuy ? this.asks : this.bids
    const levels = [...map.values()].map((lvl) => ({ price: lvl.price, bot: lvl }))
    const makerSide = isBuy ? 'short' : 'long'
    for (const [uid, book] of this.books) {
      if (uid === takerId) continue
      for (const o of book.pendingOrders) {
        if (o.side === makerSide && o.qty - o.filled > 1e-9) levels.push({ price: o.price, uid, book, o })
      }
    }
    levels.sort((a, b) => (isBuy ? a.price - b.price : b.price - a.price) || (a.bot ? 1 : 0) - (b.bot ? 1 : 0))
    let remaining = qty, cost = 0, filled = 0, worst = this.price, userQty = 0
    for (const lvl of levels) {
      if (remaining <= 1e-12) break
      let take
      if (lvl.bot) {
        take = Math.min(remaining, lvl.bot.qty)
        if (take <= 0) continue
        lvl.bot.qty -= take
      } else {
        take = this.fillLimitOrder(lvl.uid, lvl.book, lvl.o, remaining, this.makerEvents)
        if (take <= 0) continue
        userQty += take
      }
      cost += take * lvl.price; filled += take; remaining -= take; worst = lvl.price
    }
    if (remaining > 1e-9) {
      const rho = this.depth()
      const extra = rho > 0 ? remaining / rho : 0
      const ovp = isBuy ? worst + extra : worst - extra
      cost += remaining * (worst + ovp) / 2; filled += remaining; worst = ovp
    }
    const avg = filled > 0 ? cost / filled : this.price
    return { price: this.r(clamp(avg, this.price * 0.5, this.price * 2)), userQty }
  }
  // compact top-of-book for the client (real bot liquidity, per level)
  bookSnapshot() {
    const top = (map, isAsk) => [...map.values()]
      .sort((a, b) => (isAsk ? a.price - b.price : b.price - a.price))
      .slice(0, BOOK_SEND)
      .map((l) => ({ p: l.price, q: Math.max(0, Math.round(l.qty * 1e6) / 1e6) }))
    return { tick: this.bookTick(), asks: top(this.asks, true), bids: top(this.bids, false) }
  }

  botEntries() {
    return this.bots.map((b) => {
      const pnl = unrealizedPnl(b.side, b.entry, this.price, b.qty)
      return {
        name: b.name, symbol: this.symbol,
        equity: Math.max(0, b.margin + pnl),
        pnl, roe: (pnl / b.margin) * 100,
        side: b.side, lev: b.leverage, bot: true,
      }
    })
  }

  mapEntries() {
    if (!this.isPerp) return [] // spot has no leverage → no liquidation map / OI
    const arr = this.bots.map((b) => ({ liq: b.liq, side: b.side, notional: b.margin * b.leverage }))
    for (const b of this.books.values()) {
      if (b.position) arr.push({ liq: b.position.liq, side: b.position.side, notional: b.position.margin * b.position.leverage, real: true })
    }
    return arr
  }

  dcaInto(pos, addQty, addEntry, addMargin) {
    pos.deposit = round2((pos.deposit ?? pos.margin) + addMargin)
    const nq = pos.qty + addQty
    pos.entry = this.r((pos.entry * pos.qty + addEntry * addQty) / nq)
    pos.qty = this.rq(nq)
    pos.margin = Math.round((pos.margin + addMargin) * 100) / 100
    pos.leverage = clamp(Math.round((pos.qty * pos.entry) / pos.margin), 1, 100)
    pos.liq = this.r(liquidationPrice(pos.side, pos.entry, pos.leverage))
  }

  restingOrders() {
    const out = []
    for (const b of this.books.values()) {
      for (const o of b.pendingOrders) {
        const rem = o.qty - o.filled
        if (rem <= 1e-9) continue
        // an iceberg order shows only its tip; the rest stays hidden but still
        // fills (and holds price) at that level as the tip is eaten and refilled
        // (the tip never drops below the quantity precision, or it would vanish)
        const shown = o.visFrac > 0 ? Math.min(rem, Math.max(o.qty * o.visFrac, 1e-6)) : rem
        const q = this.rq(shown)
        if (q <= 0) continue
        out.push({ p: this.r(o.price), s: o.side === 'long' ? 1 : 0, q })
      }
    }
    return out
  }

  // fills (part of) a resting user limit order; returns the qty actually filled
  fillLimitOrder(uid, book, o, df, userEvents) {
    df = Math.min(df, o.qty - o.filled)
    if (df <= 1e-12) return 0
    const entry = o.price
    // spot limit order: the fill credits the user's holdings / USDT on the hub,
    // not a leveraged position. Side long = buy, short = sell.
    if (o.spot) {
      o.filled += df
      const done = o.qty - o.filled <= 1e-9
      if (done) book.pendingOrders = book.pendingOrders.filter((x) => x.id !== o.id)
      if (this.spotFill) this.spotFill(uid, { symbol: this.symbol, side: o.side, price: entry, qty: df, order: o })
      userEvents.push({ userId: uid, symbol: this.symbol, event: { type: o.grid ? 'gridFill' : 'spotLimitFill', symbol: this.symbol, side: o.side, price: entry, partial: !done, id: Date.now() + Math.random() } })
      return df
    }
    const marginShare = o.margin * (df / o.qty)
    const feeShare = (o.fee || 0) * (df / o.qty) // maker fee, reserved when the order was placed
    if (!book.position) {
      book.position = {
        side: o.side, entry: this.r(entry), leverage: o.leverage,
        margin: round2(marginShare), deposit: round2(marginShare), fees: feeShare, funding: 0,
        qty: this.rq(df), sl: o.sl, tp: o.tp,
        liq: this.r(liquidationPrice(o.side, entry, o.leverage)), openedAt: Date.now(),
      }
    } else if (book.position.side === o.side) {
      this.dcaInto(book.position, df, entry, marginShare)
      book.position.fees = (book.position.fees || 0) + feeShare
    } else {
      return 0
    }
    this.feesCollected += feeShare
    o.filled += df
    const done = o.qty - o.filled <= 1e-9
    if (done) book.pendingOrders = book.pendingOrders.filter((x) => x.id !== o.id)
    userEvents.push({ userId: uid, symbol: this.symbol, event: { type: 'limitFill', symbol: this.symbol, side: o.side, price: entry, partial: !done, id: Date.now() + Math.random() } })
    return df
  }

  mm(cmd, payload = {}) {
    const p = this.price
    switch (cmd) {
      case 'pump':
        this.pendingFlow += 0.04 * p * this.depth(); this.chopTicks = 0; this.drift = 0; break
      case 'dump':
        this.pendingFlow -= 0.04 * p * this.depth(); this.chopTicks = 0; this.drift = 0; break
      case 'chop':
        this.chopTicks = 90; this.queue = []; this.drift = 0; this.spike = false; break
      case 'calm':
        this.queue = []; this.chopTicks = 0; this.drift = 0; this.spike = false; this.pendingFlow = 0; break
      case 'hunt': {
        // payload.level aims the wick at one exact price (a chosen trader's
        // liquidation); without it the densest liquidation pool is the target
        const raw = payload.level == null ? 0 : Number(payload.level)
        // an aimed level the price band can't reach (a 1x position's liquidation, a
        // bogus number) would only pin the market at the band edge — ignore it
        if (raw && !this.canReach(raw)) break
        const aimed = raw > 0 ? raw : 0
        const pools = aimed ? null : liquidityPools(this.mapEntries(), p)
        const best = aimed ? null : densestPool(pools, p, 0.08)
        const level = aimed || (best ? best.price : p * (Math.random() < 0.5 ? 0.975 : 1.025))
        this.queue = wick(p, level); this.spike = true; this.chopTicks = 0; this.drift = 0; break
      }
      case 'force':
        this.drift = clamp(+payload.v || 0, -1, 1) * 0.006; break
      case 'nudge':
        this.pendingFlow += (payload.dir > 0 ? 1 : -1) * NUDGE_FLOW * this.pf(); break
      case 'drive': {
        // walk the price to the target in ~24 ticks (≈6 s) and land exactly on it.
        // (A one-shot coin flow sized at today's depth overshoots wildly once the
        // band is wide, because depth thins out as the price rises.)
        const target = +payload.target
        if (target > 0) {
          this.queue = [{ target: this.r(target), step: Math.max(Math.abs(target - p) / 24, p * 0.002) }]
          this.pendingFlow = 0; this.spike = false; this.drift = 0; this.chopTicks = 0
        }
        break
      }
      case 'auto':
        this.autoHunt = !this.autoHunt; this.autoCd = 12; break
      case 'reset':
        this.reset(false); break
      case 'rebase':
        return this.rebase(payload.target)
    }
  }

  // forget the crowd's mood (new market, reset, rebase)
  calmCrowd() {
    this.lv = 0 // log of the volatility regime
    this.heat = 0 // aftershock energy from recent forced moves
    this.trend = 0
    this.trendTicks = 0
    this.impulse = 0 // coins of a bot's market order still working through the book
    this.frac = 0 // sub-tick remainder of the last price step
  }

  // how busy the crowd is right now (1 = an ordinary quiet minute)
  activity() {
    return AMBIENT_GAIN * Math.exp(this.lv || 0) * (1 + Math.min(HEAT_MAX, (this.heat || 0) / HEAT_REF))
  }

  // Advance one tick for THIS market; resolve its books + bots.
  step() {
    const prev = this.price
    let queue = this.queue
    let chopTicks = this.chopTicks
    let spike = this.spike
    const rho = this.depth()
    const pf = this.pf() // scales BTC-tuned coin-flow constants to this market

    let dPrice = 0
    let flowVol = 0

    const cap = Math.max(MIN_FILL * pf, Math.abs(this.pendingFlow) * FILL_FRAC)
    const exec = clamp(this.pendingFlow, -cap, cap)
    this.pendingFlow = Math.round((this.pendingFlow - exec) * 1e6) / 1e6
    dPrice += exec / rho
    flowVol += Math.abs(exec)
    let forced = Math.abs(exec / rho) // moved by real flow this tick (orders, liquidations, funding)

    if (queue.length) {
      const cur = prev + dPrice
      const seg = queue[0]
      const dir = Math.sign(seg.target - cur) || 1
      const dist = Math.abs(seg.target - cur)
      let stepD
      if (dist <= seg.step) { stepD = seg.target - cur; queue = queue.slice(1) }
      else stepD = dir * seg.step
      dPrice += stepD
      flowVol += Math.abs(stepD) * rho
      forced += Math.abs(stepD)
    } else if (chopTicks > 0) {
      const f = (Math.random() * 2 - 1) * AMBIENT_FLOW * 2.2 * pf
      dPrice += f / rho; flowVol += Math.abs(f); chopTicks -= 1
    } else {
      // the crowd: regime × aftershock sets how busy it is, a short trend leans it
      this.lv = (this.lv || 0) * (1 - 1 / REGIME_TICKS) + gauss() * REGIME_KICK
      if (!(this.trendTicks > 0)) {
        this.trend = clamp(gauss() * 0.7, -1.6, 1.6)
        this.trendTicks = 240 + Math.floor(Math.random() * 960) // 1–5 minutes
      }
      this.trendTicks -= 1
      const act = this.activity()
      // a bot hits the market with size: 0.05%–0.45% of price, mostly small
      if (Math.random() < act / AMBIENT_GAIN / IMPULSE_EVERY) {
        const pct = 0.0005 + 0.004 * Math.random() ** 3
        const dir = Math.random() < clamp(0.5 + this.trend * 0.15, 0.2, 0.8) ? 1 : -1
        this.impulse = (this.impulse || 0) + dir * pct * prev * rho
      }
      const hit = (this.impulse || 0) * FILL_FRAC
      this.impulse = Math.abs(this.impulse - hit) * 1e6 < 1 ? 0 : this.impulse - hit
      const f = ((Math.random() * 2 - 1 + this.trend * TREND_BIAS) * AMBIENT_FLOW * act + (this.drift / 0.006) * DRIFT_FLOW) * pf + hit
      dPrice += f / rho; flowVol += Math.abs(f)
    }
    // aftershock: only moves forced by real flow heat the crowd up (its own
    // chatter doesn't, so it can't feed on itself), and the heat fades away
    // (stored heat is capped just above the ceiling, so cooling starts within a
    // few minutes of the last shove however big it was)
    this.heat = Math.min(HEAT_REF * HEAT_MAX * 1.5, (this.heat || 0) * (1 - 1 / HEAT_TICKS) + Math.max(0, forced / prev - HEAT_FLOOR))
    if (queue.length === 0) spike = false

    const band = this.band
    // carry what price rounding cut off into the next tick (at most half a tick),
    // or a coin with a coarse tick (ADA, TRX…) would sit frozen in quiet stretches
    dPrice += (this.anchor - prev) * band.pull + (this.frac || 0)
    let newPrice = clamp(this.r(prev + dPrice), this.anchor * band.price[0], this.anchor * band.price[1])
    { const half = 0.5 / Math.pow(10, this.dp); this.frac = clamp(prev + dPrice - newPrice, -half, half) }
    this.anchor = clamp(this.anchor * (1 + (Math.random() - 0.5) * 0.0004) + (newPrice - this.anchor) * band.follow, this.seedPrice * band.anchor[0], this.seedPrice * band.anchor[1])
    this.momentum = this.momentum * 0.94 + (newPrice / prev - 1) * 0.06

    // real resting limit orders act as support/resistance and fill over ticks
    const limitFills = []
    {
      const desired = newPrice
      const down = desired < prev
      const up = desired > prev
      if (down || up) {
        const walls = []
        for (const [uid, book] of this.books) {
          for (const o of book.pendingOrders) {
            if (o.qty - o.filled <= 1e-9) continue
            if (down && o.side === 'long' && o.price <= prev && o.price >= desired) walls.push({ uid, book, o, P: o.price })
            else if (up && o.side === 'short' && o.price >= prev && o.price <= desired) walls.push({ uid, book, o, P: o.price })
          }
        }
        walls.sort((a, b) => (down ? b.P - a.P : a.P - b.P))
        let cur = desired
        for (const w of walls) {
          const remaining = w.o.qty - w.o.filled
          const beyond = (down ? w.P - cur : cur - w.P) * rho
          if (beyond <= 1e-12) continue
          if (remaining >= beyond) {
            limitFills.push({ uid: w.uid, book: w.book, o: w.o, df: beyond })
            flowVol += beyond
            cur = w.P
            break
          }
          limitFills.push({ uid: w.uid, book: w.book, o: w.o, df: remaining })
          flowVol += remaining
          const leftover = beyond - remaining
          cur = down ? w.P - leftover / rho : w.P + leftover / rho
        }
        newPrice = this.r(clamp(cur, this.anchor * band.price[0], this.anchor * band.price[1]))
      }
    }

    // Marketable sweep: the wall pass above only fills on an ACTIVE single-tick
    // cross. A fast move / whale wick can leave price on the fillable side of a
    // resting order without such a cross — a buy limit stranded ABOVE the market
    // (or a sell BELOW it). Those are immediately executable, so fill them here so
    // an order can never sit, unfilled, on the wrong side of price.
    {
      const touched = new Set(limitFills.map((f) => f.o.id))
      const eps = newPrice * 1e-9 // ignore exact-at-price pins (support/resistance)
      for (const [uid, book] of this.books) {
        for (const o of book.pendingOrders) {
          if (o.qty - o.filled <= 1e-9 || touched.has(o.id)) continue
          const marketable = o.side === 'long' ? o.price > newPrice + eps : o.price < newPrice - eps
          if (marketable) limitFills.push({ uid, book, o, df: o.qty - o.filled })
        }
      }
    }

    this.lastVol = flowVol

    let baseCurrent = {
      ...this.baseCurrent,
      close: newPrice,
      high: Math.max(this.baseCurrent.high, newPrice),
      low: Math.min(this.baseCurrent.low, newPrice),
      volume: Math.round(((this.baseCurrent.volume || 0) + flowVol) * 100) / 100,
    }
    let finalized = null
    const bucket = nowBucket()
    if (bucket > baseCurrent.time) {
      this.liveBars = Math.min((this.liveBars || 0) + 1, BASE_CAP)
      finalized = baseCurrent
      this.base.push(baseCurrent)
      this.trimBase()
      baseCurrent = { time: bucket, open: newPrice, high: newPrice, low: newPrice, close: newPrice, volume: 0 }
    }
    this.baseCurrent = baseCurrent

    // resolve real traders' positions in this market
    // maker fills that happened between ticks (market orders hitting user limits)
    const userEvents = this.makerEvents
    this.makerEvents = []
    if (this.isPerp && Date.now() / 1000 >= this.nextFunding) {
      this.applyFunding(userEvents)
      this.nextFunding = (Math.floor(Date.now() / 1000 / FUNDING_INTERVAL) + 1) * FUNDING_INTERVAL
    }
    let liqLong = 0
    let liqShort = 0
    for (const [uid, book] of this.books) {
      const pos = book.position
      if (!pos) continue
      if (pos.trail) {
        if (pos.side === 'long') {
          if (newPrice > pos.trail.anchor) pos.trail.anchor = newPrice
          pos.trailLevel = this.r(pos.trail.anchor * (1 - pos.trail.pct))
        } else {
          if (newPrice < pos.trail.anchor) pos.trail.anchor = newPrice
          pos.trailLevel = this.r(pos.trail.anchor * (1 + pos.trail.pct))
        }
      }
      let hit = firstHit(prev, newPrice, pos)
      // already through liq without a crossing this tick (funding just moved it)
      if (!hit && (pos.side === 'long' ? newPrice <= pos.liq : newPrice >= pos.liq)) hit = { level: 'liq', price: newPrice }
      if (!hit) continue
      const exit = hit.price
      const { credit, net, closeFee, record } = closeOut(pos, exit, hit.level, this.symbol, (n) => this.r(n))
      if (hit.level === 'liq') {
        this.harvested += pos.margin
        this.harvestedReal = (this.harvestedReal || 0) + pos.margin // margin taken from REAL players
        this.liquidatedReal = (this.liquidatedReal || 0) + 1
        this.liquidatedTotal += 1
      }
      this.feesCollected += closeFee
      this.pendingFlow += pos.side === 'long' ? -pos.qty : pos.qty
      this.settle(uid, { credit, pnl: net, record })
      userEvents.push({ userId: uid, symbol: this.symbol, event: { type: hit.level, symbol: this.symbol, side: pos.side, pnl: record.pnl, fee: record.fee, price: this.r(exit), id: Date.now() + Math.random() } })
      book.position = null
      // the position was closed out (liq / SL / TP / trail) — a running TWAP/VWAP
      // must not keep rebuilding it; the hub ends the order and refunds the rest
      for (const a of book.algos || []) a.stop = hit.level
      this.dropIfEmpty(uid)
    }

    for (const { uid, book, o, df } of limitFills) this.fillLimitOrder(uid, book, o, df, userEvents)

    // resolve bots (spot bots are pure liquidity — no leverage, never liquidated)
    if (this.isPerp) {
      const survivors = []
      for (const b of this.bots) {
        const hit = firstHit(prev, newPrice, b)
        if (!hit) { survivors.push(b); continue }
        this.pendingFlow += b.side === 'long' ? -b.qty : b.qty
        if (hit.level === 'sl') continue
        this.harvested += b.margin
        this.liquidatedTotal += 1
        if (b.side === 'long') liqLong += 1
        else liqShort += 1
      }
      this.bots = survivors
    }

    let realLiqs = 0
    for (const ue of userEvents) if (ue.event.type === 'liq') { realLiqs++; if (ue.event.side === 'long') liqLong++; else liqShort++ }
    const liqCount = liqLong + liqShort
    let liqEvent = null
    if (liqCount > 0) liqEvent = { id: Date.now() + Math.random(), count: liqCount, side: liqLong >= liqShort ? 'long' : 'short' }

    const pLong = clamp(0.5 + this.momentum * 50, 0.12, 0.88)
    if (this.bots.length > BOT_TARGET * 0.5 && Math.random() < 0.08) {
      const idx = (Math.random() * this.bots.length) | 0
      const b = this.bots[idx]
      if (unrealizedPnl(b.side, b.entry, newPrice, b.qty) > b.margin * 0.6) this.bots.splice(idx, 1)
    }
    let spawn = 0
    if (this.bots.length < BOT_TARGET * 0.5) spawn = 5
    else if (this.bots.length < BOT_TARGET && Math.random() < 0.75) spawn = 1 + ((Math.random() * 3) | 0)
    for (let i = 0; i < spawn && this.bots.length < BOT_MAX; i++) this.bots.push(this.makeBot(newPrice, pLong))

    if (this.isPerp && this.autoHunt && queue.length === 0 && chopTicks === 0 && !spike) {
      this.autoCd -= 1
      if (this.autoCd <= 0) {
        const entries = this.mapEntries()
        const longOI = entries.reduce((s, e) => s + (e.side === 'long' ? e.notional : 0), 0)
        const shortOI = entries.reduce((s, e) => s + (e.side === 'short' ? e.notional : 0), 0)
        const ratio = longOI / (shortOI || 1)
        const roll = Math.random()
        if (ratio > 1.35 || ratio < 0.74 || roll < 0.55) {
          const best = densestPool(liquidityPools(entries, newPrice), newPrice, 0.06)
          const level = best ? best.price : newPrice * (ratio >= 1 ? 0.975 : 1.025)
          queue = wick(newPrice, level); spike = true
        } else if (roll < 0.78) {
          queue = [{ target: this.r(newPrice * 1.025), step: newPrice * 0.006 }]
        } else {
          queue = [{ target: this.r(newPrice * 0.975), step: newPrice * 0.006 }]
        }
        this.autoCd = 24 + ((Math.random() * 30) | 0)
      }
    } else if (this.autoHunt && this.autoCd < 8) {
      this.autoCd = 8 + ((Math.random() * 20) | 0)
    }

    this.price = newPrice
    this.queue = queue
    this.chopTicks = chopTicks
    this.spike = spike
    this.updateBook() // regrow / recenter the resting bot ladder around the new price

    return { symbol: this.symbol, mode: this.kind, price: newPrice, baseCurrent: this.baseCurrent, finalized, liqEvent, userEvents }
  }

  crowd() {
    const entries = this.mapEntries()
    let longOI = 0, shortOI = 0
    for (const e of entries) { if (e.side === 'long') longOI += e.notional; else shortOI += e.notional }
    let realTraders = 0
    for (const b of this.books.values()) if (b.position) realTraders++
    return {
      symbol: this.symbol,
      mode: this.kind,
      traders: this.bots.length,
      realTraders,
      longOI: Math.round(longOI),
      shortOI: Math.round(shortOI),
      harvested: Math.round(this.harvested),
      harvestedReal: Math.round(this.harvestedReal || 0),
      liquidatedReal: this.liquidatedReal || 0,
      liquidatedTotal: this.liquidatedTotal,
      autoHunt: this.autoHunt,
      fees: Math.round(this.feesCollected),
      funding: this.isPerp ? { rate: this.fundingRate(), next: this.nextFunding } : null,
    }
  }

  mapData() {
    return this.mapEntries().map((e) => ({ l: this.r(e.liq), s: e.side === 'long' ? 1 : 0, n: Math.round(e.notional), r: e.real ? 1 : 0 }))
  }

  // Can a wick from the current price actually touch `level`? (finite, and — with
  // the small overshoot a wick adds — inside the band the price is clamped to)
  canReach(level) {
    if (!Number.isFinite(level) || !(level > 0)) return false
    const p = this.price
    const pierce = level + (level >= p ? 1 : -1) * p * 0.0015
    return pierce > this.anchor * this.band.price[0] && pierce < this.anchor * this.band.price[1]
  }

  // average traded coin volume per second over the last `bars` closed 1m candles
  // (the VWAP algo's expected-volume baseline)
  // Only bars made of live ticks count: generated / bridged history has a
  // different volume scale. The first live bar is partial, so skip it; with too
  // little live data this returns 0 and VWAP falls back to time pacing.
  avgVolPerSec(bars = 30) {
    const n = Math.min(bars, (this.liveBars || 0) - 1, this.base.length)
    if (n < 2) return 0
    const src = this.base.slice(-n)
    let v = 0
    for (const c of src) v += c.volume || 0
    return v / (src.length * BASE_PERIOD)
  }

  // 24h change from the live base (~1440 1m bars ago), falling back to deep history
  change24h() {
    const ref = this.base.length ? this.base[Math.max(0, this.base.length - 1440)].open : this.price
    return ref ? ((this.price - ref) / ref) * 100 : 0
  }

  // compact ticker for the markets list / top bar
  ticker() {
    return {
      symbol: this.symbol, mode: this.kind, name: this.name, base: this.baseAsset, dp: this.dp, supply: this.supply, total: this.totalSupply,
      price: this.r(this.price), change: Math.round(this.change24h() * 100) / 100,
      spark: this.spark(),
    }
  }

  // ~24 points sampled from the last day of hourly-ish data for a sparkline
  spark() {
    const src = this.base
    if (!src.length) return []
    const n = 24
    const span = Math.min(src.length, 1440)
    const start = src.length - span
    const step = Math.max(1, Math.floor(span / n))
    const out = []
    for (let i = start; i < src.length; i += step) out.push(this.r(src[i].close))
    return out.slice(-n)
  }

  snapshot() {
    return {
      symbol: this.symbol,
      mode: this.kind,
      base: this.base,
      deep: this.deep,
      baseCurrent: this.baseCurrent,
      price: this.price,
      dp: this.dp,
      baseAsset: this.baseAsset,
      epoch: this.epoch,
      crowd: this.crowd(),
      resting: this.restingOrders(),
      book: this.bookSnapshot(),
    }
  }
}

export { qtyFromMargin, liquidationPrice, unrealizedPnl, closeOut }
