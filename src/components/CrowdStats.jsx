import { useEffect, useRef, useState } from 'react'
import { useSim } from '../store/useSimStore'
import { usd, compact } from '../lib/format'

// Admin console: overview of the market being viewed — who is in it, how the
// open interest splits long / short, and what has been liquidated. Read-only.
export default function CrowdStats() {
  const crowd = useSim((s) => s.crowd)
  const symbol = useSim((s) => s.symbol)
  const lastLiqEvent = useSim((s) => s.lastLiqEvent)

  const totalOI = crowd.longOI + crowd.shortOI
  const longPct = totalOI > 0 ? (crowd.longOI / totalOI) * 100 : 50

  // brief flash on the liquidation counter when a fresh one lands
  const [flash, setFlash] = useState(false)
  const lastId = useRef(null)
  useEffect(() => {
    if (!lastLiqEvent || lastLiqEvent.id === lastId.current) return
    lastId.current = lastLiqEvent.id
    setFlash(true)
    const t = setTimeout(() => setFlash(false), 500)
    return () => clearTimeout(t)
  }, [lastLiqEvent])

  return (
    <div className="rounded-xl bg-panel2/50 p-3">
      <div className="mb-3 flex items-center justify-between">
        <span className="text-[13px] font-semibold text-txt">{symbol} futures</span>
        <span className="font-mono text-xs text-txt">
          <span className="text-accent">{crowd.realTraders || 0}</span> <span className="text-sub">players ·</span> {crowd.traders}{' '}
          <span className="text-sub">bots</span>
        </span>
      </div>

      {/* Long vs Short open interest (players + bots) */}
      <div className="mb-1.5 flex justify-between font-mono text-[11px]">
        <span className="text-up">Long ${compact(crowd.longOI)} · {Math.round(longPct)}%</span>
        <span className="text-down">{Math.round(100 - longPct)}% · ${compact(crowd.shortOI)} Short</span>
      </div>
      <div className="flex h-1.5 overflow-hidden rounded-full bg-down">
        <div className="h-full bg-up" style={{ width: `${longPct}%` }} />
      </div>

      <div className="mt-3 grid grid-cols-3 gap-2">
        <div className={`min-w-0 rounded-lg px-2 py-2.5 text-center transition-colors ${flash ? 'bg-down/25' : 'bg-panel2'}`}>
          <div className="text-[11px] text-sub">Liquidations</div>
          <div className={`mt-0.5 truncate font-mono text-base font-semibold ${flash ? 'text-down' : 'text-txt'}`}>
            {compact(crowd.liquidatedTotal || 0)}
          </div>
        </div>
        <div className="min-w-0 rounded-lg bg-panel2 px-2 py-2.5 text-center">
          <div className="text-[11px] text-sub">Liq. margin</div>
          <div className="mt-0.5 truncate font-mono text-base font-semibold text-txt">${compact(crowd.harvested || 0)}</div>
        </div>
        <div className="min-w-0 rounded-lg bg-panel2 px-2 py-2.5 text-center">
          <div className="text-[11px] text-sub">Futures fees</div>
          <div className="mt-0.5 truncate font-mono text-base font-semibold text-gold">${compact(crowd.fees || 0)}</div>
        </div>
      </div>

      <div className="mt-2.5 flex justify-between text-[11px] text-sub">
        <span>Players liquidated here</span>
        <span className="font-mono text-txt">
          {crowd.liquidatedReal || 0} · {usd(crowd.harvestedReal || 0, 0)}
        </span>
      </div>
    </div>
  )
}
