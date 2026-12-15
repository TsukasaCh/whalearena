import { useEffect } from 'react'
import { useSim } from '../store/useSimStore'
import { usd, fmt, fmtPrice, pct, signedUsd } from '../lib/format'
import { CoinIcon } from './ui'

// A trader's public profile, opened from the leaderboard: where their open
// interest sits, with margin, leverage and liquidation price for every position.
// Refreshes every 2 s while it is open.
export default function TraderProfile() {
  const profile = useSim((s) => s.profile)
  const close = useSim((s) => s.closeProfile)
  const refresh = useSim((s) => s.refreshProfile)
  const open = !!profile

  useEffect(() => {
    if (!open) return
    const id = setInterval(refresh, 2000)
    const onKey = (e) => { if (e.key === 'Escape') close() }
    window.addEventListener('keydown', onKey)
    return () => { clearInterval(id); window.removeEventListener('keydown', onKey) }
  }, [open, refresh, close])

  if (!profile) return null
  const d = profile.data
  const winRate = d && d.trades ? (d.wins / d.trades) * 100 : null

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-3 backdrop-blur-sm" onClick={close}>
      <div
        role="dialog"
        aria-modal="true"
        aria-label={`Profil ${profile.name}`}
        onClick={(e) => e.stopPropagation()}
        className="flex max-h-[88vh] w-full max-w-2xl flex-col overflow-hidden rounded-2xl border border-white/5 bg-panel shadow-[0_24px_80px_rgba(0,0,0,0.7)]"
      >
        <div className="flex items-center justify-between gap-3 border-b border-border px-5 py-4">
          <div className="flex min-w-0 items-center gap-3">
            <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-panel2 text-sm font-bold uppercase text-txt">
              {(profile.name || '?').slice(0, 1)}
            </span>
            <div className="min-w-0">
              <div className="truncate text-base font-semibold text-txt">{profile.name}</div>
              <div className="text-xs text-sub">Trader profile</div>
            </div>
          </div>
          <button onClick={close} aria-label="Tutup" className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-panel2 text-sub hover:bg-panel3 hover:text-txt">
            ✕
          </button>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
          {!profile.loaded ? (
            <div className="py-10 text-center text-sm text-sub">Memuat…</div>
          ) : !d ? (
            <div className="py-10 text-center text-sm text-sub">
              Profil ini tidak tersedia saat ini.
            </div>
          ) : (
            <>
              <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                <Tile label="Equity" value={usd(d.equity)} />
                <Tile label="Open interest" value={usd(d.oi)} />
                <Tile label="Margin terpakai" value={usd(d.margin)} />
                <Tile label="Unrealized PnL" value={signedUsd(d.pnl)} tone={d.pnl >= 0 ? 'up' : 'down'} />
              </div>
              <div className="mt-2 text-xs text-sub">
                {d.trades} trade selesai
                {winRate != null ? ` · win rate ${fmt(winRate, 0)}%` : ''} · realized{' '}
                <span className={d.realized >= 0 ? 'text-up' : 'text-down'}>{signedUsd(d.realized)}</span>
              </div>

              <div className="mb-2 mt-5 text-[13px] font-semibold text-txt">
                Posisi terbuka{d.positions.length ? ` · ${d.positions.length}` : ''}
              </div>
              {d.positions.length === 0 ? (
                <div className="rounded-xl bg-panel2/40 py-8 text-center text-sm text-sub">Tidak ada posisi terbuka</div>
              ) : (
                <div className="space-y-2">
                  {d.positions.map((p) => {
                    const long = p.side === 'long'
                    return (
                      <div key={p.symbol} className="rounded-xl bg-panel2/50 p-3">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span className="flex items-center gap-2">
                            <CoinIcon symbol={p.symbol} size={24} />
                            <span className="text-sm font-semibold text-txt">{p.symbol}USDT</span>
                            <span className={`rounded px-1.5 py-0.5 text-[11px] font-semibold ${long ? 'bg-up/15 text-up' : 'bg-down/15 text-down'}`}>
                              {long ? 'Long' : 'Short'} {p.leverage}x
                            </span>
                          </span>
                          <span className={`font-mono text-sm font-semibold ${p.pnl >= 0 ? 'text-up' : 'text-down'}`}>
                            {signedUsd(p.pnl)} <span className="text-xs font-normal">({pct(p.roe)})</span>
                          </span>
                        </div>
                        <div className="mt-2.5 grid grid-cols-2 gap-x-3 gap-y-2 text-[11px] sm:grid-cols-5">
                          <Cell label="Size (OI)" value={usd(p.notional)} />
                          <Cell label="Margin" value={usd(p.margin)} />
                          <Cell label="Entry" value={fmtPrice(p.entry, p.dp)} />
                          <Cell label="Mark" value={fmtPrice(p.mark, p.dp)} />
                          <Cell
                            label="Liq. price"
                            value={<>{fmtPrice(p.liq, p.dp)} <span className="text-sub">· {fmt(p.dist, 2)}%</span></>}
                            valueClass="text-down font-semibold"
                          />
                        </div>
                      </div>
                    )
                  })}
                </div>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  )
}

function Tile({ label, value, tone }) {
  const color = tone === 'up' ? 'text-up' : tone === 'down' ? 'text-down' : 'text-txt'
  return (
    <div className="rounded-xl bg-panel2/50 px-3 py-2.5">
      <div className="text-[11px] text-sub">{label}</div>
      <div className={`mt-0.5 font-mono text-sm font-semibold ${color}`}>{value}</div>
    </div>
  )
}

function Cell({ label, value, valueClass = 'text-txt' }) {
  return (
    <div className="min-w-0">
      <div className="text-sub">{label}</div>
      <div className={`truncate font-mono text-xs ${valueClass}`}>{value}</div>
    </div>
  )
}
