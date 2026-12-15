import { useState } from 'react'
import { useSim } from '../store/useSimStore'
import LiquidityMap from './LiquidityMap'
import CrowdStats from './CrowdStats'
import PlayerPositions from './PlayerPositions'
import AdminMarkets from './AdminMarkets'

// Admin console. It OBSERVES the exchange: where players' positions, margin,
// liquidation prices and resting orders sit. It has no way to move the price —
// that only happens through real order flow. The maintenance tools at the
// bottom (fund an account, rebase / reset a market) are housekeeping, tucked
// away behind a disclosure so they can't be hit by accident.
export default function MarketMakerPanel() {
  const mm = useSim((s) => s.mm)
  const symbol = useSim((s) => s.symbol)
  const adminFund = useSim((s) => s.adminFund)
  const [playersOnly, setPlayersOnly] = useState(true)
  const [rebaseTo, setRebaseTo] = useState('')
  const [fundName, setFundName] = useState('')
  const [fundAmt, setFundAmt] = useState('')

  const fund = (fundMode) => {
    const name = fundName.trim()
    // an empty field is NOT zero — "= Set" with nothing typed must not wipe a balance
    if (!name || String(fundAmt).trim() === '') return
    const amt = Number(fundAmt)
    if (!Number.isFinite(amt)) return
    if (fundMode === 'set') {
      if (amt < 0) return
      if (!window.confirm(`Set saldo "${name}" menjadi $${amt.toLocaleString('en-US')}?\n\nSaldo lama akan ditimpa.`)) return
    } else {
      if (amt === 0) return
      if (amt < 0 && !window.confirm(`Kurangi saldo "${name}" sebesar $${Math.abs(amt).toLocaleString('en-US')}? (saldo minimum $0)`)) return
    }
    adminFund(name, amt, fundMode)
    setFundAmt('')
  }

  const rebase = () => {
    const p = Number(rebaseTo)
    if (!(p > 0)) return
    if (!window.confirm(`Rebase ${symbol} ke $${p.toLocaleString('en-US')}?

Seluruh history candle ${symbol} (futures & spot) dibuat ulang di level harga ini. Posisi, limit order, dan koin spot ikut diskalakan — nilainya tidak berubah. Order spot, order algo spot, dan grid bot ${symbol} dibatalkan.`)) return
    mm('rebase', { target: p })
    setRebaseTo('')
  }

  const reset = () => {
    if (!window.confirm(`Reset market ${symbol}?

• Semua posisi, limit order, dan order algo futures ${symbol} ditutup. Margin dikembalikan apa adanya: PnL yang belum direalisasi hangus dan tidak ada catatan trade.
• Order spot, order algo spot, dan grid bot ${symbol} dibatalkan; koin spot diskalakan ke level harga baru (nilainya tetap).
• Chart futures & spot dibuat ulang di harga awal, dan statistik likuidasi market ini kembali ke nol.`)) return
    mm('reset')
  }

  return (
    <div className="flex h-full flex-col overflow-y-auto">
      {/* Header */}
      <div className="flex items-center justify-between px-4 pb-3 pt-4">
        <div className="flex items-center gap-2.5">
          <span className="flex h-8 w-8 items-center justify-center rounded-full bg-gold/15 text-base">🐋</span>
          <div>
            <div className="text-sm font-semibold text-txt">Admin console</div>
            <div className="text-[11px] text-sub">Market statistics · read-only</div>
          </div>
        </div>
      </div>

      <div className="space-y-3 px-3 pb-4">
        {/* the market being viewed */}
        <CrowdStats />

        {/* where liquidations sit on this market */}
        <div className="rounded-xl bg-panel2/50 p-3">
          <div className="mb-2 flex items-center justify-between gap-2">
            <span className="text-[13px] font-semibold text-txt">Liquidation map</span>
            <div className="seg !p-0.5">
              <button data-active={playersOnly} onClick={() => setPlayersOnly(true)} className="!px-2.5 !py-1">
                Players
              </button>
              <button data-active={!playersOnly} onClick={() => setPlayersOnly(false)} className="!px-2.5 !py-1">
                All
              </button>
            </div>
          </div>
          <div className="mb-3 flex items-center gap-3 text-[11px] text-sub">
            <span className="flex items-center gap-1">
              <span className="h-1.5 w-1.5 rounded-full bg-up" />
              long liquidations
            </span>
            <span className="flex items-center gap-1">
              <span className="h-1.5 w-1.5 rounded-full bg-down" />
              short liquidations
            </span>
            <span className="ml-auto">{symbol} · ±8%</span>
          </div>
          <LiquidityMap playersOnly={playersOnly} />
        </div>

        {/* every real position, nearest to liquidation first */}
        <PlayerPositions />

        {/* all markets at a glance */}
        <AdminMarkets />

        {/* maintenance */}
        <details className="group rounded-xl bg-panel2/50">
          <summary className="flex cursor-pointer list-none items-center justify-between px-3 py-3 text-[13px] font-semibold text-txt [&::-webkit-details-marker]:hidden">
            Maintenance tools
            <svg width="12" height="12" viewBox="0 0 12 12" className="text-sub transition-transform group-open:rotate-180">
              <path d="M2.5 4.5 6 8l3.5-3.5" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
          </summary>
          <div className="space-y-4 border-t border-border px-3 pb-3 pt-3">
            {/* Fund an account */}
            <div>
              <div className="mb-1 text-[13px] font-semibold text-txt">Fund an account</div>
              <div className="mb-2 text-[11px] leading-relaxed text-sub">Tambah atau set saldo akun mana pun (online atau offline).</div>
              <div className="space-y-2">
                <input
                  type="text"
                  value={fundName}
                  placeholder="username"
                  onChange={(e) => setFundName(e.target.value)}
                  className="w-full rounded-lg border border-transparent bg-panel2 px-3 py-2 text-sm text-txt outline-none transition-colors placeholder:text-sub/50 hover:border-panel3 focus:border-sub"
                />
                <div className="field">
                  <span className="shrink-0 text-xs text-sub">$</span>
                  <input
                    type="number"
                    value={fundAmt}
                    placeholder="amount"
                    onChange={(e) => setFundAmt(e.target.value)}
                    onKeyDown={(e) => e.key === 'Enter' && fund('add')}
                  />
                </div>
                <div className="grid grid-cols-2 gap-2">
                  <button onClick={() => fund('add')} className="btn btn-primary py-2 text-xs">
                    + Add
                  </button>
                  <button onClick={() => fund('set')} className="btn btn-ghost py-2 text-xs">
                    = Set
                  </button>
                </div>
              </div>
            </div>

            {/* Rebase */}
            <div className="border-t border-border pt-3">
              <div className="mb-1 text-[13px] font-semibold text-txt">Rebase {symbol}</div>
              <div className="mb-2 text-[11px] leading-relaxed text-sub">
                Pindahkan level harga {symbol} (misalnya menyamakan dengan harga asli) dengan history candle baru. Nilai posisi dan koin pemain tidak berubah.
              </div>
              <div className="flex items-center gap-2">
                <div className="field flex-1">
                  <span className="shrink-0 text-xs text-sub">$</span>
                  <input
                    type="number"
                    value={rebaseTo}
                    placeholder="new price…"
                    onChange={(e) => setRebaseTo(e.target.value)}
                    onKeyDown={(e) => e.key === 'Enter' && rebase()}
                  />
                </div>
                <button onClick={rebase} className="btn btn-ghost shrink-0">
                  Rebase
                </button>
              </div>
            </div>

            {/* Reset */}
            <div className="border-t border-border pt-3">
              <div className="mb-1 text-[13px] font-semibold text-txt">Reset {symbol}</div>
              <div className="mb-2 text-[11px] leading-relaxed text-sub">
                Tutup semua posisi dan order futures {symbol} (margin dikembalikan, PnL berjalan hangus), batalkan order spot dan grid bot-nya, lalu kembalikan harga ke harga awal.
              </div>
              <button onClick={reset} className="btn btn-outline w-full py-2 text-xs hover:!border-down hover:text-down">
                Reset market
              </button>
            </div>
          </div>
        </details>
      </div>
    </div>
  )
}
