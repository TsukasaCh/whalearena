import { useEffect, useRef, useState } from 'react'
import { createChart, ColorType, LineStyle, CrosshairMode } from 'lightweight-charts'
import { useSim, TF, VIEW, BASE_PERIOD } from '../store/useSimStore'
import { buildSeries } from '../lib/candles'
import { fmt, fmtPrice } from '../lib/format'

// volume figures: 92.447M / 2.025K / 478.88 (three decimals once abbreviated, like OKX)
const fmtVol = (n) => {
  const a = Math.abs(n)
  if (a >= 1e12) return (n / 1e12).toFixed(3) + 'T'
  if (a >= 1e9) return (n / 1e9).toFixed(3) + 'B'
  if (a >= 1e6) return (n / 1e6).toFixed(3) + 'M'
  if (a >= 1e3) return (n / 1e3).toFixed(3) + 'K'
  return fmt(n, 2)
}

const UP = '#25a750'
const DOWN = '#ca3f64'
const UPV = 'rgba(37,167,80,0.4)'
const DOWNV = 'rgba(202,63,100,0.4)'
const round2 = (n) => Math.round(n * 100) / 100
// simple moving averages over candle closes (OKX's default trio: 5 / 10 / 20)
const MAS = [
  { n: 5, color: '#F0B90B' },
  { n: 10, color: '#EB40B5' },
  { n: 20, color: '#3BC3D6' },
]
const smaSeries = (candles, n) => {
  const out = []
  let sum = 0
  for (let i = 0; i < candles.length; i++) {
    sum += candles[i].close
    if (i >= n) sum -= candles[i - n].close
    if (i >= n - 1) out.push({ time: candles[i].time, value: sum / n })
  }
  return out
}

export default function Chart() {
  const wrapRef = useRef(null)
  const legendRef = useRef(null)
  const maLegendRef = useRef(null)
  const volLegendRef = useRef(null)
  const seriesRef = useRef(null)
  const volRef = useRef(null)
  const linesRef = useRef([])
  const markersRef = useRef([])
  // click-to-trade: the price level currently under the cursor (OKX-style)
  const [quote, setQuote] = useState(null) // { y, price, side } | null
  const chipOverRef = useRef(false) // cursor is over the quick-trade chip (anti-flicker)

  const dp = useSim((s) => s.dp)
  const roundDp = (n) => { const d = useSim.getState().dp || 2; const f = Math.pow(10, d); return Math.round(n * f) / f }

  // act on the hovered price: set SL/TP on a live position, or place a limit entry
  const placeFromChart = () => {
    if (!quote) return
    const s = useSim.getState()
    if (quote.kind === 'spotLimit') {
      // spot: buy below market = accumulate, sell above = distribute. Size comes
      // from the Spot panel draft (spend for buys, coin qty for sells).
      const price = roundDp(quote.price)
      if (quote.side === 'buy') {
        const spend = Number(s.spotDraft.spend)
        if (!spend || spend <= 0) { s.setOrderError('Set jumlah beli di panel Spot dulu.'); setQuote(null); return }
        s.spotLimit({ side: 'buy', price, spend, visible: s.spotDraft.visible })
      } else {
        const qty = Number(s.spotDraft.qty)
        if (!qty || qty <= 0) { s.setOrderError('Set jumlah jual di panel Spot dulu.'); setQuote(null); return }
        s.spotLimit({ side: 'sell', price, qty, visible: s.spotDraft.visible })
      }
      setQuote(null)
      return
    }
    if (quote.kind === 'sl') s.modifyPosition({ sl: roundDp(quote.price) })
    else if (quote.kind === 'tp') s.modifyPosition({ tp: roundDp(quote.price) })
    else {
      const m = Number(s.orderDraft.margin)
      if (!m || m <= 0) return s.setOrderError('Set margin dulu di panel order.')
      s.placeLimit({ side: quote.side, leverage: s.orderDraft.leverage, margin: m, price: roundDp(quote.price), visible: s.orderDraft.visible })
    }
    setQuote(null)
  }

  useEffect(() => {
    const el = wrapRef.current
    const chart = createChart(el, {
      layout: {
        background: { type: ColorType.Solid, color: '#121212' },
        textColor: '#8f8f8f',
        fontSize: 11,
        fontFamily: 'Inter, system-ui, sans-serif',
      },
      grid: {
        vertLines: { color: 'rgba(255,255,255,0.04)' },
        horzLines: { color: 'rgba(255,255,255,0.04)' },
      },
      rightPriceScale: { borderColor: '#262626', scaleMargins: { top: 0.06, bottom: 0.24 } },
      timeScale: { borderColor: '#262626', timeVisible: true, secondsVisible: false },
      crosshair: {
        mode: CrosshairMode.Normal,
        vertLine: { color: '#5c5c5c', style: LineStyle.Dashed, labelBackgroundColor: '#2b2b2b' },
        horzLine: { color: '#5c5c5c', style: LineStyle.Dashed, labelBackgroundColor: '#2b2b2b' },
      },
      width: el.clientWidth,
      height: el.clientHeight,
    })

    const series = chart.addCandlestickSeries({
      upColor: UP,
      downColor: DOWN,
      borderUpColor: UP,
      borderDownColor: DOWN,
      wickUpColor: UP,
      wickDownColor: DOWN,
      priceFormat: { type: 'price', precision: 2, minMove: 0.01 },
    })
    seriesRef.current = series

    // volume histogram pinned to the bottom (its own overlay scale)
    const vol = chart.addHistogramSeries({
      priceFormat: { type: 'volume' },
      priceScaleId: 'vol',
    })
    chart.priceScale('vol').applyOptions({ scaleMargins: { top: 0.82, bottom: 0 } })
    volRef.current = vol

    // MA lines drawn over the candles (no own price label / crosshair dot)
    const maLines = MAS.map((ma) =>
      chart.addLineSeries({ color: ma.color, lineWidth: 1, priceLineVisible: false, lastValueVisible: false, crosshairMarkerVisible: false })
    )
    let closes = [] // { time, close } of every displayed candle, for live MA updates
    // --- high / low of the visible range, labelled next to the wicks (OKX-style) ---
    // The labels are small DOM overlays ("← 61,249.22"), not chart markers, so they
    // can flip to the other side of the candle instead of being cut off at an edge.
    let bars = [] // { time, high, low } of every displayed candle
    const renderMarkers = () => {
      const all = [...markersRef.current].sort((a, b) => a.time - b.time)
      try { series.setMarkers(all) } catch (e) { /* noop */ }
    }
    const mkLabel = () => {
      const d = document.createElement('div')
      d.style.cssText = 'position:absolute;z-index:3;pointer-events:none;white-space:nowrap;display:none;font:11px Inter,system-ui,sans-serif;font-variant-numeric:tabular-nums;color:#c9c9c9;text-shadow:0 0 3px #121212,0 0 3px #121212'
      el.appendChild(d)
      return d
    }
    const hiEl = mkLabel()
    const loEl = mkLabel()
    const placeLabel = (node, bar, price) => {
      const x = bar ? chart.timeScale().timeToCoordinate(bar.time) : null
      const y = bar ? series.priceToCoordinate(price) : null
      const paneW = chart.timeScale().width()
      if (x == null || y == null || x < 0 || x > paneW) { node.style.display = 'none'; return }
      const txt = fmtPrice(price, useSim.getState().dp || 2)
      node.style.display = 'block'
      node.textContent = `← ${txt}`
      const w = node.offsetWidth
      // sit to the right of the wick; flip to the left when there is no room
      if (x + 6 + w > paneW) { node.textContent = `${txt} →`; node.style.left = `${Math.max(0, x - 6 - node.offsetWidth)}px` }
      else node.style.left = `${x + 6}px`
      node.style.top = `${Math.round(y - 7)}px`
    }
    const updateExtremes = () => {
      let range = null
      try { range = chart.timeScale().getVisibleLogicalRange() } catch (e) { return }
      let hi = null, lo = null
      if (range && bars.length) {
        // same rounding the chart uses for "which bars are on screen"
        const from = Math.max(0, Math.round(range.from))
        const to = Math.min(bars.length - 1, Math.round(range.to))
        for (let i = from; i <= to; i++) {
          const b = bars[i]
          if (!hi || b.high > hi.high) hi = b
          if (!lo || b.low < lo.low) lo = b
        }
      }
      const show = hi && lo && hi.high > lo.low
      placeLabel(hiEl, show ? hi : null, show ? hi.high : 0)
      placeLabel(loEl, show ? lo : null, show ? lo.low : 0)
    }
    let extremesTimer = null
    const scheduleExtremes = () => {
      if (extremesTimer) return
      extremesTimer = setTimeout(() => { extremesTimer = null; updateExtremes() }, 120)
    }

    const view = () => {
      const s = useSim.getState()
      return buildSeries(s.deep, s.base, s.baseCurrent, TF[s.timeframe], BASE_PERIOD)
    }
    // Show the recent VIEW candles, leaving the full ~3 months scrollable to the
    // left. Logical (index-based) range so it's width-independent and survives
    // resizes — it must NOT fitContent(), which would zoom out to the thousands
    // of candles the deep history holds and make each candle a hairline.
    let lastCount = 0
    const setRecentRange = () => {
      const n = lastCount
      if (n > VIEW) chart.timeScale().setVisibleLogicalRange({ from: n - VIEW, to: n + 2 })
      else chart.timeScale().fitContent()
    }
    const setAll = () => {
      const s = useSim.getState()
      // adapt price precision to the active market (BTC→2, DOGE→6, PEPE→10)
      const dp = s.dp || 2
      const priceFormat = { type: 'price', precision: dp, minMove: Math.pow(10, -dp) }
      series.applyOptions({ priceFormat })
      const candles = view()
      lastCount = candles.length
      series.setData(candles)
      closes = candles.map((c) => ({ time: c.time, close: c.close }))
      bars = candles.map((c) => ({ time: c.time, high: c.high, low: c.low }))
      MAS.forEach((ma, i) => {
        maLines[i].applyOptions({ priceFormat })
        maLines[i].setData(smaSeries(candles, ma.n))
      })
      vol.setData(candles.map((c) => ({ time: c.time, value: c.volume || 0, color: c.close >= c.open ? UPV : DOWNV })))
      setRecentRange()
      scheduleExtremes()
    }
    setAll()
    chart.timeScale().subscribeVisibleLogicalRangeChange(scheduleExtremes)

    // --- OHLC legend (TradingView-style) ---
    let hovering = false
    const renderLegend = (o, h, l, c, v) => {
      const node = legendRef.current
      if (node == null || o == null) return
      const s = useSim.getState()
      const dp = s.dp || 2
      const chg = o ? ((c - o) / o) * 100 : 0
      const col = c >= o ? UP : DOWN
      const k = (t) => `<span style="color:#8f8f8f">${t}</span>`
      const val = (t) => `<span style="color:#f7f7f7">${t}</span>`
      node.innerHTML =
        `${k('O')} ${val(fmtPrice(o, dp))}&nbsp;&nbsp;${k('H')} ${val(fmtPrice(h, dp))}&nbsp;&nbsp;` +
        `${k('L')} ${val(fmtPrice(l, dp))}&nbsp;&nbsp;${k('C')} ${val(fmtPrice(c, dp))}&nbsp;&nbsp;` +
        `<span style="color:${col}">${chg >= 0 ? '+' : ''}${fmt(chg)}%</span>`
      // volume row: turnover in USDT (coin volume × the candle's typical price) and in coins
      const vnode = volLegendRef.current
      if (vnode) {
        const coins = v || 0
        const quote = coins * ((h + l + c) / 3)
        vnode.innerHTML =
          `${k('VOLUME')}&nbsp;&nbsp;${k('VOL(USDT)')} <span style="color:${col}">${fmtVol(quote)}</span>&nbsp;&nbsp;` +
          `${k(`VOL(${s.baseAsset || ''})`)} <span style="color:${col}">${fmtVol(coins)}</span>`
      }
    }
    // MA(5) 64,512.30  MA(10) …  — values at the hovered bar, or the latest one
    const renderMA = (values) => {
      const node = maLegendRef.current
      if (node == null) return
      const dp = useSim.getState().dp || 2
      node.innerHTML = MAS.map((ma, i) =>
        `<span style="color:${ma.color}">MA(${ma.n}) ${values[i] != null ? fmtPrice(values[i], dp) : '—'}</span>`
      ).join('&nbsp;&nbsp;')
    }
    const latestMA = () => MAS.map((ma) => {
      if (closes.length < ma.n) return null
      let sum = 0
      for (let i = closes.length - ma.n; i < closes.length; i++) sum += closes[i].close
      return sum / ma.n
    })
    const showLatest = () => {
      const d = useSim.getState().disp
      if (d) renderLegend(d.open, d.high, d.low, d.close, d.volume)
      renderMA(latestMA())
    }
    showLatest()

    chart.subscribeCrosshairMove((param) => {
      const bar = param.time && param.seriesData ? param.seriesData.get(series) : null
      if (bar) {
        hovering = true
        const vd = param.seriesData.get(vol)
        renderLegend(bar.open, bar.high, bar.low, bar.close, vd ? vd.value : 0)
        renderMA(maLines.map((l) => param.seriesData.get(l)?.value))
      } else {
        hovering = false
        showLatest()
      }
      // click-to-trade: derive the price under the cursor. With a live position
      // the chip sets SL/TP (relative to entry); when flat it places a limit entry.
      // While the cursor is over the chip the chart reports no point — keep the
      // quote instead of clearing, otherwise the chip flickers under the mouse.
      if (param.point) {
        const p = series.coordinateToPrice(param.point.y)
        const st = useSim.getState()
        const mkt = st.price
        const pos = st.position
        let q = null
        if (p != null && p > 0 && mkt) {
          if (st.mode === 'spot') {
            // spot: drop a limit buy (below) / sell (above) at the hovered price
            if (Math.abs(p - mkt) / mkt > 0.0002)
              q = { y: Math.round(param.point.y), price: p, kind: 'spotLimit', side: p < mkt ? 'buy' : 'sell' }
          } else if (pos) {
            const long = pos.side === 'long'
            const profitUp = long // profit is up for a long
            const inProfit = profitUp ? p > pos.entry : p < pos.entry
            if (Math.abs(p - pos.entry) / pos.entry > 0.0003)
              q = { y: Math.round(param.point.y), price: p, kind: inProfit ? 'tp' : 'sl' }
          } else if (Math.abs(p - mkt) / mkt > 0.0002) {
            q = { y: Math.round(param.point.y), price: p, kind: 'limit', side: p < mkt ? 'long' : 'short' }
          }
        }
        if (q) setQuote(q)
        else if (!chipOverRef.current) setQuote(null)
      } else if (!chipOverRef.current) setQuote(null)
    })

    // shared registry of DRAGGABLE price lines (limit orders + SL/TP)
    const draggable = new Map() // key -> { line, kind:'limit'|'sl'|'tp', side, price }
    let drag = null // { key, kind, side, price, startPrice } while dragging

    const drawLines = (position) => {
      linesRef.current.forEach((line) => {
        try { series.removePriceLine(line) } catch (e) { /* noop */ }
      })
      linesRef.current = []
      // remove old SL/TP draggables (rebuilt below)
      for (const key of ['__sl', '__tp']) {
        const d = draggable.get(key)
        if (d) { try { series.removePriceLine(d.line) } catch (e) { /* noop */ } draggable.delete(key) }
      }
      if (!position || useSim.getState().mode !== 'perp') return // position lines are futures-only
      const addStatic = (price, color, title, style = LineStyle.Solid, width = 1) =>
        linesRef.current.push(series.createPriceLine({ price, color, lineWidth: width, lineStyle: style, axisLabelVisible: true, title }))
      addStatic(position.entry, '#5b8cff', 'ENTRY', LineStyle.Solid, 2)
      if (position.trailLevel) addStatic(position.trailLevel, '#f0b90b', 'TRAIL', LineStyle.Dashed, 1)
      addStatic(position.liq, '#ff4d6d', 'LIQ', LineStyle.Solid, 2)
      // draggable SL / TP lines — shown once set (create via the hover chip),
      // then drag to fine-tune. Drag onto the wrong side of price clears them.
      if (position.sl && !(drag && drag.key === '__sl'))
        draggable.set('__sl', { kind: 'sl', price: position.sl, line: series.createPriceLine({ price: position.sl, color: DOWN, lineWidth: 1, lineStyle: LineStyle.Dashed, axisLabelVisible: true, title: 'SL ⇕' }) })
      if (position.tp && !(drag && drag.key === '__tp'))
        draggable.set('__tp', { kind: 'tp', price: position.tp, line: series.createPriceLine({ price: position.tp, color: UP, lineWidth: 1, lineStyle: LineStyle.Dashed, axisLabelVisible: true, title: 'TP ⇕' }) })
    }
    drawLines(useSim.getState().position)

    // Resize the canvas to its container. The visible RANGE is owned by
    // setRecentRange()/user scroll and is width-independent, so we must not
    // refit here — a stray fitContent() on the first real width would zoom out
    // to the whole deep history and shrink every candle to a hairline.
    let sized = false
    const placeVolLegend = () => {
      const node = volLegendRef.current
      if (!node) return
      let axis = 26
      try { axis = chart.timeScale().height() } catch (e) { /* keep default */ }
      const pane = Math.max(0, (el.clientHeight || 0) - axis)
      node.style.top = `${Math.round(pane * 0.82 - 20)}px`
    }
    placeVolLegend()
    const applyTopMargin = () => {
      const h = el.clientHeight || 1
      chart.priceScale('right').applyOptions({ scaleMargins: { top: Math.min(0.3, Math.max(0.06, 58 / h)), bottom: 0.26 } })
    }
    applyTopMargin()
    const ro = new ResizeObserver(() => {
      const w = el.clientWidth
      chart.applyOptions({ width: w, height: el.clientHeight })
      applyTopMargin()
      placeVolLegend()
      scheduleExtremes()
      if (!sized && w > 50) { setRecentRange(); sized = true } // re-anchor once real width exists
    })
    ro.observe(el)

    // live aggregated candle + volume
    const unsubDisp = useSim.subscribe(
      (s) => s.disp,
      (disp) => {
        if (!disp) return
        try {
          series.update(disp)
          vol.update({ time: disp.time, value: disp.volume || 0, color: disp.close >= disp.open ? UPV : DOWNV })
          // roll the live candle into the MA inputs (same bar → replace, new bar → append)
          const last = closes[closes.length - 1]
          if (last && last.time === disp.time) last.close = disp.close
          else closes.push({ time: disp.time, close: disp.close })
          const lastBar = bars[bars.length - 1]
          if (lastBar && lastBar.time === disp.time) { lastBar.high = disp.high; lastBar.low = disp.low }
          else bars.push({ time: disp.time, high: disp.high, low: disp.low })
          scheduleExtremes()
          const vals = latestMA()
          vals.forEach((v, i) => { if (v != null) maLines[i].update({ time: disp.time, value: v }) })
          if (!hovering) renderMA(vals)
        } catch (e) {
          /* rebuilt by epoch listener */
        }
        if (!hovering) renderLegend(disp.open, disp.high, disp.low, disp.close, disp.volume)
      }
    )
    const unsubPos = useSim.subscribe((s) => s.position, drawLines)

    // --- resting limit orders: one draggable price line per order -----------
    const lineTitle = (o) =>
      o.grid ? (o.side === 'long' ? 'GRID B' : 'GRID S') : `${o.visFrac > 0 ? 'ICEBERG' : 'LIMIT'} ${o.side === 'long' ? 'BUY' : 'SELL'}${o.filled > 1e-6 ? ` ${Math.round((o.filled / o.qty) * 100)}%` : ' ⇕'}`
    const drawLimits = (orders) => {
      const list = orders || []
      const ids = new Set(list.map((o) => o.id))
      for (const [key, d] of draggable) {
        if (d.kind !== 'limit') continue
        if (!ids.has(key)) { try { series.removePriceLine(d.line) } catch (e) { /* noop */ } draggable.delete(key) }
      }
      for (const o of list) {
        if (drag && drag.key === o.id) continue // don't fight the user's drag
        const color = o.spot ? (o.side === 'long' ? UP : DOWN) : '#5b8cff'
        const ex = draggable.get(o.id)
        if (ex) { ex.price = o.price; ex.side = o.side; ex.spot = !!o.spot; ex.line.applyOptions({ price: o.price, title: lineTitle(o) }) }
        else draggable.set(o.id, { kind: 'limit', spot: !!o.spot, side: o.side, price: o.price, line: series.createPriceLine({ price: o.price, color, lineWidth: 1, lineStyle: LineStyle.Dotted, axisLabelVisible: true, title: lineTitle(o) }) })
      }
    }
    // draw the ACTIVE venue's resting limit orders (spot vs futures book)
    const activeOrders = () => { const s = useSim.getState(); return s.mode === 'spot' ? s.spotPending : s.pendingOrders }
    const redrawLimits = () => drawLimits(activeOrders())
    redrawLimits()
    const unsubLimit = useSim.subscribe((s) => s.pendingOrders, redrawLimits)
    const unsubSpotLimit = useSim.subscribe((s) => s.spotPending, redrawLimits)
    const unsubMode = useSim.subscribe((s) => s.mode, () => { redrawLimits(); drawLines(useSim.getState().position); setQuote(null) })

    // --- drag any draggable line (limit reprice, or set/move SL & TP) --------
    const relY = (e) => e.clientY - el.getBoundingClientRect().top
    const lineAtY = (y) => {
      let hit = null, best = 10
      for (const [key, d] of draggable) {
        if (d.kind === 'limit') {
          const o = activeOrders().find((x) => x.id === key)
          if (!o || o.filled > 1e-6 || o.grid) continue // partially filled or bot-owned → locked
        }
        const ly = series.priceToCoordinate(d.price)
        if (ly == null) continue
        const dist = Math.abs(ly - y)
        if (dist < best) { best = dist; hit = { key, ...d } }
      }
      return hit
    }
    const onDown = (e) => {
      const h = lineAtY(relY(e))
      if (!h) return
      drag = { key: h.key, kind: h.kind, spot: h.spot, side: h.side, price: h.price, startPrice: h.price }
      chart.applyOptions({ handleScroll: false, handleScale: false })
      el.style.cursor = 'ns-resize'
      e.preventDefault()
    }
    const onMove = (e) => {
      if (!drag) {
        el.style.cursor = lineAtY(relY(e)) ? 'ns-resize' : ''
        return
      }
      const p = series.coordinateToPrice(relY(e))
      if (p == null) return
      drag.price = roundDp(p)
      const d = draggable.get(drag.key)
      if (d) d.line.applyOptions({ price: drag.price })
    }
    const onUp = (e) => {
      if (!drag) return
      const d = drag
      drag = null
      chart.applyOptions({ handleScroll: true, handleScale: true })
      el.style.cursor = ''
      const p = series.coordinateToPrice(relY(e))
      const finalPrice = p != null ? roundDp(p) : d.price
      // "did it move" must be scale-aware: 0.0005 is a big drag on a $0.58 coin
      // but noise on BTC. Compare the dp-rounded prices instead of a fixed epsilon.
      const moved = finalPrice != null && finalPrice !== roundDp(d.startPrice)
      if (moved) {
        // The server echoes `me` for both an accepted AND a rejected change, so
        // the optimistic line either confirms or snaps back — no ghost line.
        if (d.kind === 'limit') (d.spot ? useSim.getState().spotMoveLimit : useSim.getState().moveLimit)(d.key, finalPrice)
        else if (d.kind === 'sl') useSim.getState().modifyPosition({ sl: finalPrice })
        else if (d.kind === 'tp') useSim.getState().modifyPosition({ tp: finalPrice })
      } else {
        // no real move → snap the optimistic drag back to the live store state
        drawLines(useSim.getState().position)
        redrawLimits()
      }
    }
    el.addEventListener('mousedown', onDown)
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
    const unsubLiq = useSim.subscribe(
      (s) => s.lastLiqEvent,
      (ev) => {
        if (!ev) return
        const arr = markersRef.current
        const last = arr[arr.length - 1]
        if (last && last.time === ev.time) {
          last._c += ev.count
          last.text = '☠' + last._c
        } else {
          arr.push({
            time: ev.time,
            _c: ev.count,
            text: '☠' + ev.count,
            position: ev.side === 'long' ? 'belowBar' : 'aboveBar',
            color: '#ff4d6d',
            shape: ev.side === 'long' ? 'arrowDown' : 'arrowUp',
          })
          if (arr.length > 40) arr.shift()
        }
        renderMarkers()
      }
    )
    const unsubEpoch = useSim.subscribe(
      (s) => s.epoch,
      () => {
        markersRef.current = []
        try {
          series.setMarkers([])
          chart.priceScale('right').applyOptions({ autoScale: true })
          setAll()
        } catch (e) {
          /* noop */
        }
        drawLines(useSim.getState().position)
        showLatest()
      }
    )

    return () => {
      if (extremesTimer) clearTimeout(extremesTimer)
      chart.timeScale().unsubscribeVisibleLogicalRangeChange(scheduleExtremes)
      hiEl.remove()
      loEl.remove()
      ro.disconnect()
      unsubDisp()
      unsubPos()
      unsubLimit()
      unsubSpotLimit()
      unsubMode()
      unsubLiq()
      unsubEpoch()
      el.removeEventListener('mousedown', onDown)
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
      chart.remove()
    }
  }, [])

  return (
    <div className="relative h-full w-full overflow-hidden">
      <div ref={wrapRef} className="h-full w-full" />
      <div
        ref={legendRef}
        className="pointer-events-none absolute left-2 top-2 z-10 rounded bg-panel/70 px-1.5 py-1 font-mono text-[11px] leading-none backdrop-blur-sm"
      />
      <div
        ref={volLegendRef}
        className="pointer-events-none absolute left-2 z-10 rounded bg-panel/70 px-1.5 py-1 font-mono text-[11px] leading-none backdrop-blur-sm"
      />
      <div
        ref={maLegendRef}
        className="pointer-events-none absolute left-2 top-8 z-10 rounded bg-panel/70 px-1.5 py-1 font-mono text-[11px] leading-none backdrop-blur-sm"
      />

      {/* quick action at the hovered price (OKX-style): set SL/TP or place a limit */}
      {quote && (
        <button
          onClick={placeFromChart}
          onMouseEnter={() => { chipOverRef.current = true }}
          onMouseLeave={() => { chipOverRef.current = false }}
          className={`absolute z-20 flex -translate-y-1/2 items-center gap-1 whitespace-nowrap rounded-full px-2.5 py-1 font-mono text-[11px] font-semibold shadow-lg shadow-black/40 transition-none hover:brightness-110 ${
            quote.kind === 'tp'
              ? 'bg-up text-white'
              : quote.kind === 'sl'
                ? 'bg-down text-white'
                : quote.side === 'long' || quote.side === 'buy'
                  ? 'bg-up text-white'
                  : 'bg-down text-white'
          }`}
          style={{ top: `${quote.y}px`, right: '68px' }}
          title="Klik untuk pasang di harga ini"
        >
          {quote.kind === 'tp'
            ? '✓ Set TP'
            : quote.kind === 'sl'
              ? '✕ Set SL'
              : quote.kind === 'spotLimit'
                ? quote.side === 'buy'
                  ? '▲ Limit Buy'
                  : '▼ Limit Sell'
                : quote.side === 'long'
                  ? '▲ Limit Long'
                  : '▼ Limit Short'}{' '}
          · {fmtPrice(quote.price, dp)}
        </button>
      )}
    </div>
  )
}
