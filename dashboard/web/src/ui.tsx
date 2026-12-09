import { useCallback, useEffect, useRef, useState, type ComponentProps, type ReactNode } from 'react'
import { ThinkingOrb } from 'thinking-orbs'
import { useTheme } from './theme'

// ---------- formatting ----------

export const DASH = '—'
export const fmtInt = (v: number | null | undefined) => (v == null || !isFinite(v) ? DASH : Math.round(v).toLocaleString('en-US'))
export const fmtPct = (v: number | null | undefined, d = 1) => (v == null || !isFinite(v) ? DASH : `${(v * 100).toFixed(d)}`)
export const fmtNum = (v: number | null | undefined, d = 1) => (v == null || !isFinite(v) ? DASH : v.toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d }))
export const fmtSecs = (ms: number) => (ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(1)} s`)

// ---------- frame furniture ----------

/** Vercel-style "+" registration mark, centred on a rail intersection. Decorative. */
export function Plus({ className = '' }: { className?: string }) {
  return (
    <svg aria-hidden viewBox="0 0 13 13" className={`pointer-events-none absolute z-10 size-[13px] text-rule-3 ${className}`}>
      <path d="M6.5 0v13M0 6.5h13" stroke="currentColor" strokeWidth="1" />
    </svg>
  )
}

/** Corner marks for the top edge of a rail-framed band (put on a `relative` element with border-t). */
export function TopMarks() {
  return <><Plus className="-left-[7px] -top-[7px]" /><Plus className="-right-[7px] -top-[7px]" /></>
}

/** One band of the page, between the rails. Kicker is the small mono label; anno the API endpoint it reads. */
export function Sheet({ id, kicker, title, lede, anno, actions, children, className = '' }: {
  id: string; kicker: string; title: string; lede?: ReactNode; anno?: ReactNode; actions?: ReactNode; children: ReactNode; className?: string
}) {
  return (
    <section id={id} aria-labelledby={`${id}-h`} className={`relative border-t border-rule ${className}`}>
      <TopMarks />
      <header className="reveal flex flex-wrap items-end justify-between gap-x-10 gap-y-4 px-5 pb-7 pt-12 md:px-10 md:pb-8 md:pt-16">
        <div className="min-w-0 max-w-[72ch]">
          <p className="anno">{kicker}</p>
          <h2 id={`${id}-h`} className="mt-3 text-balance text-[clamp(28px,3.2vw,40px)] font-semibold leading-[1.1] tracking-[-0.04em] text-ink">{title}</h2>
          {lede ? <p className="mt-3 max-w-[68ch] text-pretty text-[15px] leading-6 text-ink-2 md:text-[16px] md:leading-[26px]">{lede}</p> : null}
        </div>
        <div className="flex flex-wrap items-center gap-3">
          {anno ? <span className="endpoint hidden lg:inline-flex">{anno}</span> : null}
          {actions}
        </div>
      </header>
      <div className="px-5 pb-12 md:px-10 md:pb-16">{children}</div>
    </section>
  )
}

/** Label over value. */
export function Spec({ label, value, unit, tone, size = 'md', note }: {
  label: string; value: ReactNode; unit?: string; tone?: 'attack' | 'benign'; size?: 'md' | 'lg'; note?: ReactNode
}) {
  const color = tone === 'attack' ? 'text-attack-ink' : tone === 'benign' ? 'text-benign' : 'text-ink'
  return (
    <div className="min-w-0">
      <div className="anno">{label}</div>
      <div className={`stat mt-2 flex items-baseline gap-1.5 ${color} ${size === 'lg' ? 'text-[32px] leading-9' : 'text-[24px] leading-7'}`}>
        <span className="truncate">{value}</span>
        {unit ? <span className="num text-[12px] font-normal tracking-normal text-mute">{unit}</span> : null}
      </div>
      {note ? <div className="mt-1 text-[12px] leading-4 text-mute">{note}</div> : null}
    </div>
  )
}

export function Empty({ children, className = '' }: { children: ReactNode; className?: string }) {
  return (
    <div className={`flex min-h-32 items-center justify-center rounded-xl border border-dashed border-rule-2 bg-sheet/50 px-6 py-8 text-center text-[14px] text-ink-2 ${className}`}>
      <div className="max-w-[52ch]">{children}</div>
    </div>
  )
}

export function Verdict({ cls, attack }: { cls: string; attack: boolean }) {
  return (
    <span className={`inline-flex h-[22px] items-center gap-1.5 rounded-full px-2 text-[12px] font-medium ${attack ? 'bg-attack-tint text-attack-ink' : 'bg-benign-tint text-benign'}`}>
      <span aria-hidden className={`size-1.5 rounded-full ${attack ? 'bg-attack' : 'bg-benign'}`} />
      {cls.replace('_', ' ')}
    </span>
  )
}

/** ThinkingOrb pinned to the app theme (no per-orb DOM observers, swaps instantly with the toggle). */
export function Orb(p: Omit<ComponentProps<typeof ThinkingOrb>, 'theme'>) {
  const { theme } = useTheme()
  return <ThinkingOrb {...p} theme={theme} />
}

// ---------- hooks ----------

export type Async<T> = { data: T | undefined; error: string | null; loading: boolean }

/** Minimal fetch-on-deps hook; ignores stale responses. */
export function useAsync<T>(fn: (() => Promise<T>) | null, deps: unknown[]): Async<T> {
  const [s, set] = useState<Async<T>>({ data: undefined, error: null, loading: !!fn })
  useEffect(() => {
    if (!fn) { set({ data: undefined, error: null, loading: false }); return }
    let live = true
    set((p) => ({ ...p, loading: true, error: null }))
    fn().then(
      (data) => live && set({ data, error: null, loading: false }),
      (e: unknown) => live && set({ data: undefined, error: e instanceof Error ? e.message : String(e), loading: false }),
    )
    return () => { live = false }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps)
  return s
}

/**
 * Collects high-rate stream events in a ref and hands them to `flush` once per animation frame,
 * so 200+ events/s cost one React render per frame.
 */
export function useFrameBatch<E>(flush: (batch: E[]) => void) {
  const buf = useRef<E[]>([])
  const raf = useRef(0)
  const flushRef = useRef(flush)
  useEffect(() => { flushRef.current = flush })
  useEffect(() => () => cancelAnimationFrame(raf.current), [])
  return (e: E) => {
    buf.current.push(e)
    if (!raf.current)
      raf.current = requestAnimationFrame(() => {
        raf.current = 0
        const b = buf.current
        buf.current = []
        flushRef.current(b)
      })
  }
}

/** Observed content width of an element, for charts drawn at true pixel size. */
export function useWidth<T extends HTMLElement>(): [(el: T | null) => void, number] {
  const [w, setW] = useState(0)
  const ro = useRef<ResizeObserver | null>(null)
  const ref = useCallback((el: T | null) => {
    ro.current?.disconnect()
    if (!el) return
    ro.current = new ResizeObserver(([e]) => setW(Math.round(e.contentRect.width)))
    ro.current.observe(el)
  }, [])
  return [ref, w]
}

export function usePrefersReducedMotion() {
  const [r, set] = useState(() => matchMedia('(prefers-reduced-motion: reduce)').matches)
  useEffect(() => {
    const m = matchMedia('(prefers-reduced-motion: reduce)')
    const on = () => set(m.matches)
    m.addEventListener('change', on)
    return () => m.removeEventListener('change', on)
  }, [])
  return r
}
