import { useState } from 'react'
import type { AgentConstraints, Trial } from './api'
import { fmtInt, fmtPct, useWidth } from './ui'

// Hand-rolled SVG charts: hairline axes, mono ticks, one hue per chart.

export function niceTicks(lo: number, hi: number, n = 5): number[] {
  if (!(hi > lo)) return [lo]
  const raw = (hi - lo) / n
  const p = 10 ** Math.floor(Math.log10(raw))
  const step = [1, 2, 2.5, 5, 10].map((m) => m * p).find((s) => s >= raw) ?? raw
  const out: number[] = []
  const end = Math.ceil(hi / step - 1e-9) * step
  for (let v = Math.floor(lo / step + 1e-9) * step; v <= end + step * 1e-9; v += step) out.push(+v.toFixed(10))
  return out
}

// fmax ramp: four neutral steps, dim (slow) → bright (fast)
const RAMP = ['var(--color-ramp-0)', 'var(--color-ramp-1)', 'var(--color-ramp-2)', 'var(--color-ramp-3)']

/** Pareto plot: area (x) vs macro-F1 (y), shade = fmax, hollow = infeasible, step line = front, target = chosen. */
export function Pareto({ trials, best, constraints }: { trials: Trial[]; best: number | null; constraints?: AgentConstraints | null }) {
  const [hover, setHover] = useState<Trial | null>(null)
  const [ref, width] = useWidth<HTMLElement>()
  const W = Math.max(320, width || 640)
  const H = 360
  const m = { l: 56, r: 18, t: 18, b: 44 }
  const xs = trials.map((t) => t.metrics.area_um2)
  const ys = trials.map((t) => t.metrics.macro_f1)
  const fm = trials.map((t) => t.metrics.fmax_mhz)
  const xMax = Math.max(...xs, constraints?.max_area_um2 ?? 0) * 1.08
  const xT = niceTicks(0, xMax, 5)
  const yLo = Math.min(...ys) - 0.01
  const yHi = Math.min(1, Math.max(...ys) + 0.008)
  const yT = niceTicks(yLo, yHi, 5)
  const X = (v: number) => m.l + (v / xT[xT.length - 1]) * (W - m.l - m.r)
  const Y = (v: number) => H - m.b - ((v - yT[0]) / (yT[yT.length - 1] - yT[0])) * (H - m.t - m.b)
  const fLo = Math.min(...fm)
  const fHi = Math.max(...fm)
  const shade = (f: number) => RAMP[Math.min(3, Math.floor(((f - fLo) / Math.max(1, fHi - fLo)) * 4))]
  const front = trials.filter((t) => t.pareto).sort((a, b) => a.metrics.area_um2 - b.metrics.area_um2)
  let path = ''
  front.forEach((t, i) => {
    const x = X(t.metrics.area_um2)
    const y = Y(t.metrics.macro_f1)
    path += i === 0 ? `M${x} ${y}` : ` H${x} V${y}`
  })
  const chosen = trials.find((t) => t.n === best)
  const show = hover ?? chosen

  if (!trials.length) return null
  return (
    <figure className="m-0" ref={ref}>
      <svg viewBox={`0 0 ${W} ${H}`} width={W} height={H} className="block max-w-full" role="img" aria-label={`Pareto plot of ${trials.length} designs: area against macro-F1.`}>
        {constraints ? (
          <g>
            <rect x={m.l} y={m.t} width={Math.max(0, X(constraints.max_area_um2) - m.l)} height={H - m.t - m.b} fill="var(--color-benign)" opacity="0.07" />
            <line x1={X(constraints.max_area_um2)} x2={X(constraints.max_area_um2)} y1={m.t} y2={H - m.b} stroke="var(--color-benign)" strokeDasharray="4 3" />
            {X(constraints.max_area_um2) > W - m.r - 130
              ? <text x={X(constraints.max_area_um2) - 6} y={m.t + 12} textAnchor="end" className="num fill-benign text-[10.5px]">area budget {fmtInt(constraints.max_area_um2)}</text>
              : <text x={X(constraints.max_area_um2) + 6} y={m.t + 12} className="num fill-benign text-[10.5px]">area budget {fmtInt(constraints.max_area_um2)}</text>}
          </g>
        ) : null}
        {yT.map((v) => (
          <g key={v}>
            <line x1={m.l} x2={W - m.r} y1={Y(v)} y2={Y(v)} stroke="var(--color-rule)" strokeDasharray="2 3" />
            <text x={m.l - 8} y={Y(v) + 4} textAnchor="end" className="num fill-mute text-[11px]">{(v * 100).toFixed(1)}</text>
          </g>
        ))}
        {xT.map((v) => (
          <text key={v} x={X(v)} y={H - m.b + 16} textAnchor="middle" className="num fill-mute text-[11px]">{v >= 1000 ? `${v / 1000}k` : v}</text>
        ))}
        <line x1={m.l} x2={W - m.r} y1={H - m.b} y2={H - m.b} stroke="var(--color-rule-2)" />
        <text x={W - m.r} y={H - 6} textAnchor="end" className="fill-mute text-[11px]">cell area, µm²</text>
        <text x={12} y={m.t + 2} className="fill-mute text-[11px]" transform={`rotate(-90 12 ${m.t + 2})`} textAnchor="end">macro-F1, %</text>

        <path d={path} fill="none" stroke="var(--color-ink-2)" strokeWidth="1.25" />
        {trials.map((t) => {
          const x = X(t.metrics.area_um2)
          const y = Y(t.metrics.macro_f1)
          const c = shade(t.metrics.fmax_mhz)
          return (
            <g key={t.n} tabIndex={0} role="button" aria-label={`Trial ${t.n}: F1 ${fmtPct(t.metrics.macro_f1)}%, area ${fmtInt(t.metrics.area_um2)} µm², ${t.metrics.fmax_mhz} MHz, ${t.feasible ? 'feasible' : 'violates constraints'}`}
              onMouseEnter={() => setHover(t)} onMouseLeave={() => setHover(null)} onFocus={() => setHover(t)} onBlur={() => setHover(null)} className="cursor-default outline-none [&:focus-visible>circle:last-child]:stroke-[3]">
              <circle cx={x} cy={y} r="12" fill="transparent" />
              {t.feasible
                ? <circle cx={x} cy={y} r="5.5" fill={c} stroke="var(--color-sheet)" strokeWidth="1" />
                : <circle cx={x} cy={y} r="5" fill="var(--color-sheet)" stroke={c} strokeWidth="1.6" strokeDasharray="2.2 1.6" />}
            </g>
          )
        })}
        {chosen ? (
          <g pointerEvents="none">
            <circle cx={X(chosen.metrics.area_um2)} cy={Y(chosen.metrics.macro_f1)} r="12" fill="none" stroke="var(--color-ink)" strokeWidth="2" />
            <path d={`M${X(chosen.metrics.area_um2) - 18} ${Y(chosen.metrics.macro_f1)} h10 M${X(chosen.metrics.area_um2) + 8} ${Y(chosen.metrics.macro_f1)} h10 M${X(chosen.metrics.area_um2)} ${Y(chosen.metrics.macro_f1) - 18} v10 M${X(chosen.metrics.area_um2)} ${Y(chosen.metrics.macro_f1) + 8} v10`} stroke="var(--color-ink)" strokeWidth="2" />
            <text x={X(chosen.metrics.area_um2) + (X(chosen.metrics.area_um2) > W - 118 ? -16 : 16)} y={Y(chosen.metrics.macro_f1) + 26} textAnchor={X(chosen.metrics.area_um2) > W - 118 ? 'end' : 'start'} className="fill-ink text-[12px] font-semibold">chosen, trial {chosen.n}</text>
          </g>
        ) : null}
      </svg>
      <figcaption className="mt-2 flex flex-wrap items-center justify-between gap-x-6 gap-y-2 text-[12px] text-mute">
        <span className="flex flex-wrap items-center gap-x-4 gap-y-1">
          <span className="flex items-center gap-1.5">fmax
            {RAMP.map((c, i) => <span key={c} aria-hidden className="h-2.5 w-4 first:rounded-l-full last:rounded-r-full" style={{ background: c }} title={`${Math.round(fLo + ((fHi - fLo) * i) / 4)}+ MHz`} />)}
            <span className="num">{fLo}–{fHi} MHz</span>
          </span>
          <span className="flex items-center gap-1.5"><svg aria-hidden viewBox="0 0 12 12" className="size-3"><circle cx="6" cy="6" r="4" fill="var(--color-sheet)" stroke="var(--color-mute)" strokeDasharray="2 1.5" strokeWidth="1.4" /></svg>misses a constraint</span>
          <span className="flex items-center gap-1.5"><span aria-hidden className="h-px w-5 bg-ink-2" />Pareto front</span>
        </span>
        {show ? (
          <span className="num text-ink-2" aria-live="polite">
            trial {show.n}: {JSON.stringify(show.config.hidden)} f{JSON.stringify(show.config.fan_in)} · F1 {fmtPct(show.metrics.macro_f1)}% · attack {fmtPct(show.metrics.attack_recall)}% · {fmtInt(show.metrics.area_um2)} µm² · {show.metrics.fmax_mhz} MHz
          </span>
        ) : null}
      </figcaption>
    </figure>
  )
}

/** Horizontal bars with right-aligned values. One hue. */
export function HBars({ rows, unit, fmt = fmtInt, tone = 'ink', max }: {
  rows: { label: string; value: number; sub?: string; hue?: 'attack' | 'benign' | 'ink' }[]; unit?: string; fmt?: (v: number) => string; tone?: 'ink' | 'attack' | 'benign'; max?: number
}) {
  const M = max ?? Math.max(1e-9, ...rows.map((r) => r.value))
  const bg = { ink: 'bg-ink', attack: 'bg-attack', benign: 'bg-benign' }
  return (
    <ul className="flex flex-col gap-2.5">
      {rows.map((r) => (
        <li key={r.label} className="grid grid-cols-[minmax(84px,132px)_1fr_auto] items-center gap-3 text-[13px]">
          <span className="truncate text-ink-2" title={r.label}>{r.label}</span>
          <span className="relative h-2 overflow-hidden rounded-full bg-well" aria-hidden><span className={`absolute inset-y-0 left-0 rounded-full ${bg[r.hue ?? tone]}`} style={{ width: `${(r.value / M) * 100}%` }} /></span>
          <span className="num min-w-[76px] text-right text-ink">{fmt(r.value)}{unit ? <span className="ml-1 text-[11px] text-mute">{unit}</span> : null}</span>
        </li>
      ))}
    </ul>
  )
}

/** Row-normalised confusion matrix. Diagonal in benign green, errors in attack red, intensity = share of the row. */
export function Confusion({ m, classes }: { m: number[][]; classes: string[] }) {
  const short = (c: string) => c.replace('_', ' ')
  return (
    <div className="overflow-x-auto">
      <table className="border-collapse text-[12px]">
        <caption className="sr-only">Confusion matrix, rows are true class, columns are predicted class</caption>
        <thead>
          <tr>
            <th scope="col" className="p-0 pb-1 pr-2 text-left align-bottom font-normal text-mute">true ↓ predicted →</th>
            {classes.map((c) => <th key={c} scope="col" className="w-[76px] px-1 pb-1 text-center align-bottom font-normal text-ink-2">{short(c)}</th>)}
          </tr>
        </thead>
        <tbody>
          {m.map((row, i) => {
            const tot = row.reduce((a, b) => a + b, 0) || 1
            return (
              <tr key={i}>
                <th scope="row" className="whitespace-nowrap py-px pr-3 text-left font-normal text-ink-2">{short(classes[i] ?? `class ${i}`)}</th>
                {row.map((v, j) => {
                  const share = v / tot
                  const diag = i === j
                  const a = diag ? 0.12 + share * 0.88 : Math.min(1, share * 6)
                  const dark = a > 0.72 // saturated cell → dark text
                  return (
                    <td key={j} className="p-px">
                      <div className="num flex h-[48px] flex-col items-center justify-center rounded-[4px]"
                        style={{ background: v ? `color-mix(in srgb, ${diag ? 'var(--color-benign)' : 'var(--color-attack)'} ${Math.round(a * 100)}%, var(--color-well))` : 'var(--color-sheet)' }}
                        title={`${classes[i]} → ${classes[j]}: ${v} (${(share * 100).toFixed(1)}%)`}>
                        <span className={`text-[13px] ${dark ? 'text-on-ink' : v ? 'text-ink' : 'text-mute'}`}>{v ? (share * 100).toFixed(share < 0.1 ? 1 : 0) : '0'}</span>
                        {v ? <span className={`text-[10px] ${dark ? 'text-on-ink/75' : 'text-mute'}`}>{fmtInt(v)}</span> : null}
                      </div>
                    </td>
                  )
                })}
              </tr>
            )
          })}
        </tbody>
      </table>
    </div>
  )
}
