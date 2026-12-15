import { useSim } from '../store/useSimStore'
import { usd, fmt, fmtPrice, compact } from '../lib/format'
import { CoinIcon } from './ui'

// God Mode hit list: every REAL player's open futures position on every market,
// nearest to liquidation first. "Hunt" aims a wick at that position's exact
// liquidation price (switching to its market first when needed); the name opens
// the player's full profile.
export default function WhaleTargets() {
  const targets = useSim((s) => s.targets)
  const total = useSim((s) => s.targetsTotal)
  const symbol = useSim((s) => s.symbol)
  const crowd = useSim((s) => s.crowd)
  const mm = useSim((s) => s.mm)
  const setSymbol = useSim((s) => s.setSymbol)
  const openProfile = useSim((s) => s.openProfile)

  const hunt = (t) => {
    if (t.symbol !== symbol) setSymbol(t.symbol)
    mm('hunt', { level: t.liq }) // mm() sends the store's (now current) symbol
  }
  // totals cover every position; the list shows only the nearest 60
  const count = total?.count ?? targets.length
  const totalOI = total?.oi ?? targets.reduce((s, t) => s + t.notional, 0)
  const totalMargin = total?.margin ?? targets.reduce((s, t) => s + t.margin, 0)

  return (
    <div className="rounded-xl bg-panel2/50 p-3">
      <div className="mb-1 flex items-center justify-between gap-2">
        <span className="text-[13px] font-semibold text-txt">Player positions</span>
        <span className="font-mono text-[11px] text-sub">
          {count} open · OI {usd(totalOI, 0)}
        </span>
      </div>
      <div className="mb-2.5 flex items-center justify-between gap-2 text-[11px] text-sub">
        <span>
          Margin at stake <span className="font-mono text-gold">{usd(totalMargin, 0)}</span>
        </span>
        <span title="Margin pemain asli yang sudah terlikuidasi di market ini">
          Taken here <span className="font-mono text-gold">{usd(crowd.harvestedReal || 0, 0)}</span>
          <span className="text-sub"> · {compact(crowd.liquidatedReal || 0)} liq</span>
        </span>
      </div>

      {targets.length === 0 ? (
        <div className="rounded-lg bg-panel2/40 py-6 text-center text-xs text-sub">No player has an open position</div>
      ) : (
        <div className="max-h-80 divide-y divide-border overflow-y-auto pr-1">
          {targets.map((t) => {
            const long = t.side === 'long'
            const here = t.symbol === symbol
            const close = t.dist < 2
            return (
              <div key={t.name + t.symbol} className="py-2 first:pt-0 last:pb-0">
                <div className="flex items-center justify-between gap-2">
                  <button onClick={() => openProfile(t.name)} className="flex min-w-0 items-center gap-1.5 text-left hover:opacity-80" title="Lihat profil">
                    <CoinIcon symbol={t.symbol} size={18} />
                    <span className="truncate text-[13px] font-medium text-txt">{t.name}</span>
                    <span className={`shrink-0 rounded px-1.5 py-0.5 text-[10px] font-semibold ${long ? 'bg-up/15 text-up' : 'bg-down/15 text-down'}`}>
                      {t.symbol} {long ? 'L' : 'S'} {t.leverage}x
                    </span>
                  </button>
                  <button
                    onClick={() => hunt(t)}
                    disabled={t.reach === false}
                    title={
                      t.reach === false
                        ? 'Harga likuidasinya di luar jangkauan wick (leverage terlalu rendah)'
                        : `Wick ke harga likuidasi ${fmtPrice(t.liq, t.dp)}${here ? '' : ` (pindah ke ${t.symbol})`}`
                    }
                    className="shrink-0 rounded-full bg-gold px-3 py-1 text-[11px] font-semibold text-black hover:brightness-110 disabled:cursor-not-allowed disabled:bg-panel3 disabled:text-sub disabled:hover:brightness-100"
                  >
                    {t.reach === false ? 'Out of reach' : 'Hunt'}
                  </button>
                </div>
                <div className="mt-1 flex items-center justify-between gap-2 font-mono text-[11px] text-sub">
                  <span>
                    {usd(t.notional, 0)} · margin {usd(t.margin, 0)}
                  </span>
                  <span>
                    liq <span className="text-down">{fmtPrice(t.liq, t.dp)}</span>{' '}
                    <span className={close ? 'font-semibold text-gold' : ''}>({fmt(t.dist, 2)}%)</span>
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
