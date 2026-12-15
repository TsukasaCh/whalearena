import { useSim } from '../store/useSimStore'
import { usd, fmt, fmtPrice } from '../lib/format'
import { CoinIcon } from './ui'

// Admin console: every REAL player's open futures position on every market,
// nearest to liquidation first. Read-only — clicking a name opens the player's
// profile, clicking the coin badge switches the console to that market.
export default function PlayerPositions() {
  const targets = useSim((s) => s.targets)
  const total = useSim((s) => s.targetsTotal)
  const symbol = useSim((s) => s.symbol)
  const setSymbol = useSim((s) => s.setSymbol)
  const openProfile = useSim((s) => s.openProfile)

  // totals cover every position; the list shows only the nearest 60
  const count = total?.count ?? targets.length
  const totalOI = total?.oi ?? targets.reduce((s, t) => s + t.notional, 0)
  const totalMargin = total?.margin ?? targets.reduce((s, t) => s + t.margin, 0)

  return (
    <div className="rounded-xl bg-panel2/50 p-3">
      <div className="mb-1 flex items-center justify-between gap-2">
        <span className="text-[13px] font-semibold text-txt">Player positions</span>
        <span className="font-mono text-[11px] text-sub">{count} open</span>
      </div>
      <div className="mb-2.5 flex items-center justify-between gap-2 text-[11px] text-sub">
        <span>
          Open interest <span className="font-mono text-txt">{usd(totalOI, 0)}</span>
        </span>
        <span>
          Margin <span className="font-mono text-txt">{usd(totalMargin, 0)}</span>
        </span>
      </div>

      {targets.length === 0 ? (
        <div className="rounded-lg bg-panel2/40 py-6 text-center text-xs text-sub">No player has an open position</div>
      ) : (
        <div className="max-h-80 divide-y divide-border overflow-y-auto pr-1">
          {targets.map((t) => {
            const long = t.side === 'long'
            const near = t.dist < 2
            return (
              <div key={t.name + t.symbol} className="py-2 first:pt-0 last:pb-0">
                <div className="flex items-center justify-between gap-2">
                  <button onClick={() => openProfile(t.name)} className="flex min-w-0 items-center gap-1.5 text-left hover:opacity-80" title="Lihat profil">
                    <CoinIcon symbol={t.symbol} size={18} />
                    <span className="truncate text-[13px] font-medium text-txt">{t.name}</span>
                  </button>
                  <button
                    onClick={() => t.symbol !== symbol && setSymbol(t.symbol)}
                    title={t.symbol === symbol ? undefined : `Buka market ${t.symbol}`}
                    className={`shrink-0 rounded px-1.5 py-0.5 text-[10px] font-semibold ${long ? 'bg-up/15 text-up' : 'bg-down/15 text-down'} ${t.symbol === symbol ? 'cursor-default' : 'hover:brightness-125'}`}
                  >
                    {t.symbol} {long ? 'Long' : 'Short'} {t.leverage}x
                  </button>
                </div>
                <div className="mt-1 flex items-center justify-between gap-2 font-mono text-[11px] text-sub">
                  <span>
                    {usd(t.notional, 0)} · margin {usd(t.margin, 0)}
                  </span>
                  <span>
                    liq <span className="text-down">{fmtPrice(t.liq, t.dp)}</span>{' '}
                    <span className={near ? 'font-semibold text-gold' : ''}>({fmt(t.dist, 2)}%)</span>
                  </span>
                </div>
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}
