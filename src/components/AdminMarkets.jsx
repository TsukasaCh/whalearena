import { useSim } from '../store/useSimStore'
import { usd, compact } from '../lib/format'
import { CoinIcon } from './ui'

// Admin console: where the real players' money sits, market by market.
// Sorted by open interest; click a row to switch the console to that market.
export default function AdminMarkets() {
  const rows = useSim((s) => s.adminMarkets)
  const symbol = useSim((s) => s.symbol)
  const setSymbol = useSim((s) => s.setSymbol)

  const list = [...rows].sort((a, b) => b.longOI + b.shortOI - (a.longOI + a.shortOI))
  const sum = (k) => rows.reduce((s, r) => s + (r[k] || 0), 0)
  const oi = sum('longOI') + sum('shortOI')

  return (
    <div className="rounded-xl bg-panel2/50 p-3">
      <div className="mb-2.5 flex items-center justify-between gap-2">
        <span className="text-[13px] font-semibold text-txt">All markets</span>
        <span className="text-[11px] text-sub">real players only</span>
      </div>

      <div className="mb-3 grid grid-cols-3 gap-2">
        <Tile label="Open interest" value={`$${compact(oi)}`} />
        <Tile label="Near liq. (<2%)" value={`$${compact(sum('nearLiq'))}`} tone={sum('nearLiq') > 0 ? 'gold' : undefined} />
        <Tile label="Fees earned" value={`$${compact(sum('fees'))}`} />
        <Tile label="Resting bids" value={`$${compact(sum('restBuy') + sum('spotBuy'))}`} tone="up" />
        <Tile label="Resting asks" value={`$${compact(sum('restSell') + sum('spotSell'))}`} tone="down" />
        <Tile label="Liquidated" value={`${sum('liquidated')} · $${compact(sum('taken'))}`} />
      </div>

      <div className="max-h-96 divide-y divide-border overflow-y-auto pr-1">
        {list.map((r) => {
          const tot = r.longOI + r.shortOI
          const longPct = tot > 0 ? (r.longOI / tot) * 100 : 50
          const rest = r.restBuy + r.restSell + r.spotBuy + r.spotSell
          const idle = tot === 0 && rest === 0
          return (
            <button
              key={r.symbol}
              onClick={() => r.symbol !== symbol && setSymbol(r.symbol)}
              className={`block w-full py-2 text-left transition-colors first:pt-0 last:pb-0 hover:bg-white/[0.03] ${idle ? 'opacity-55' : ''}`}
            >
              <div className="flex items-center justify-between gap-2">
                <span className="flex items-center gap-1.5">
                  <CoinIcon symbol={r.symbol} size={18} />
                  <span className={`text-[13px] font-medium ${r.symbol === symbol ? 'text-gold' : 'text-txt'}`}>{r.symbol}</span>
                  <span className="font-mono text-[11px] text-sub">{r.positions} pos</span>
                </span>
                <span className="font-mono text-[12px] text-txt">{usd(tot, 0)}</span>
              </div>
              {tot > 0 && (
                <>
                  <div className="mt-1.5 flex h-1 overflow-hidden rounded-full bg-down">
                    <div className="h-full bg-up" style={{ width: `${longPct}%` }} />
                  </div>
                  <div className="mt-1 flex justify-between font-mono text-[11px]">
                    <span className="text-up">L ${compact(r.longOI)} · {Math.round(longPct)}%</span>
                    <span className="text-down">{Math.round(100 - longPct)}% · ${compact(r.shortOI)} S</span>
                  </div>
                </>
              )}
              {(rest > 0 || r.nearLiq > 0) && (
                <div className="mt-1 flex justify-between gap-2 font-mono text-[11px] text-sub">
                  <span title="Limit order pemain yang masih menunggu (futures + spot)">
                    bids ${compact(r.restBuy + r.spotBuy)} · asks ${compact(r.restSell + r.spotSell)}
                  </span>
                  {r.nearLiq > 0 && <span className="text-gold" title="OI dalam jarak 2% dari harga likuidasi">near liq ${compact(r.nearLiq)}</span>}
                </div>
              )}
            </button>
          )
        })}
        {list.length === 0 && <div className="py-6 text-center text-xs text-sub">Waiting for data…</div>}
      </div>
    </div>
  )
}

function Tile({ label, value, tone }) {
  const color = tone === 'up' ? 'text-up' : tone === 'down' ? 'text-down' : tone === 'gold' ? 'text-gold' : 'text-txt'
  return (
    <div className="min-w-0 rounded-lg bg-panel2 px-2 py-2">
      <div className="truncate text-[11px] text-sub">{label}</div>
      <div className={`mt-0.5 truncate font-mono text-[13px] font-semibold ${color}`}>{value}</div>
    </div>
  )
}
