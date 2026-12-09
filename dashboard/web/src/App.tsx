import { useCallback, useEffect, useState } from 'react'
import { api, MOCK, STATIC, type RunDetail, type RunSummary } from './api'
import { TopMarks, useAsync } from './ui'
import { setThemePref, useTheme, type ThemePref } from './theme'
import Hero from './sections/Hero'
import EtchConsole from './sections/EtchConsole'
import LayoutViewer from './sections/LayoutViewer'
import VerilogViewer from './sections/VerilogViewer'
import Replay from './sections/Replay'
import Agent from './sections/Agent'
import MetricsSheet from './sections/Metrics'

type Backend = 'checking' | 'online' | 'offline'

const NAV = [
  ['etch', 'Etch'], ['layout', 'Layout'], ['verilog', 'Verilog'], ['replay', 'Replay'], ['agent', 'Agent'], ['metrics', 'Metrics'],
] as const

export default function App() {
  const [backend, setBackend] = useState<Backend>('checking')
  const [runs, setRuns] = useState<RunSummary[]>([])
  const [selected, setSelected] = useState<string | null>(null)

  const refreshRuns = useCallback(async (select?: string) => {
    try {
      const list = await api.runs()
      list.sort((a, b) => String(b.created ?? '').localeCompare(String(a.created ?? '')))
      setRuns(list)
      setBackend('online')
      // Default: ?run=<id>, else the flagship `baseline` run, else the newest finished run.
      const preferred = new URLSearchParams(location.search).get('run') ?? 'baseline'
      setSelected((cur) => select ?? (cur && list.some((r) => r.id === cur) ? cur
        : (list.find((r) => r.id === preferred) ?? list.find((r) => r.status === 'done') ?? list[0])?.id ?? null))
    } catch {
      setBackend('offline')
    }
  }, [])

  // Poll: quickly while offline (so the banner clears itself), slowly while online.
  useEffect(() => {
    void refreshRuns()
    const id = setInterval(() => void refreshRuns(), backend === 'online' ? 15000 : 4000)
    return () => clearInterval(id)
  }, [backend, refreshRuns])

  const detail = useAsync<RunDetail>(selected ? () => api.run(selected) : null, [selected])
  const run = detail.data && detail.data.id === selected ? detail.data : null

  return (
    <div id="top" className="min-h-dvh overflow-x-clip">
      <a href="#main" className="sr-only focus:not-sr-only focus:fixed focus:left-3 focus:top-3 focus:z-50 focus:rounded-full focus:bg-ink focus:px-4 focus:py-2 focus:text-on-ink">Skip to content</a>
      <TopBar backend={backend} runs={runs} selected={selected} onSelect={setSelected} />
      {STATIC ? <RecordedBanner /> : backend === 'offline' ? <OfflineBanner /> : null}
      <main id="main" className="mx-auto max-w-[1280px] border-rule min-[1281px]:border-x">
        <Hero run={run} loading={detail.loading} backend={backend} />
        <EtchConsole online={backend === 'online' && !STATIC} onDone={(id) => void refreshRuns(id)} />
        <LayoutViewer run={run} />
        <VerilogViewer run={run} />
        <Replay run={run} online={backend === 'online'} />
        <Agent online={backend === 'online' && !STATIC} />
        <MetricsSheet run={run} />
        <footer className="relative border-t border-rule">
          <TopMarks />
          <div className="flex flex-col gap-10 px-5 pb-10 pt-14 md:px-10 md:pt-16">
            <div className="flex flex-wrap items-end justify-between gap-6">
              <p className="max-w-[24ch] text-[clamp(28px,3.4vw,44px)] font-semibold leading-[1.08] tracking-[-0.04em]">
                Any small model. Any open foundry. <span className="text-mute">One click.</span>
              </p>
              <div className="flex gap-3">
                <a href="#etch" className="btn btn-primary">Etch a chip</a>
                <a href="#top" className="btn">Back to top</a>
              </div>
            </div>
            <div className="flex flex-wrap items-baseline justify-between gap-4 border-t border-rule pt-6 text-[13px] leading-5 text-ink-2">
              <span className="max-w-[80ch]">ETCH compiles a trained network into SKY130 standard cells. The layout shown is a placement preview; the routed GDS comes from OpenLane where Docker is available.</span>
              <span className="num text-[12px] text-mute">{MOCK ? 'mock fixture' : 'api localhost:8000'}</span>
            </div>
          </div>
        </footer>
      </main>
    </div>
  )
}

/** Which section crosses the upper third of the viewport. */
function useActiveSection(ids: readonly string[]) {
  const [active, setActive] = useState<string | null>(null)
  useEffect(() => {
    const els = ids.map((id) => document.getElementById(id)).filter((e): e is HTMLElement => !!e)
    if (!els.length) return
    const io = new IntersectionObserver((entries) => {
      for (const e of entries) if (e.isIntersecting) setActive(e.target.id)
      // above the first section (hero): nothing active
      if (els[0].getBoundingClientRect().top > innerHeight * 0.35) setActive(null)
    }, { rootMargin: '-35% 0px -64% 0px' })
    els.forEach((e) => io.observe(e))
    return () => io.disconnect()
  }, [ids])
  return active
}

function TopBar({ backend, runs, selected, onSelect }: {
  backend: Backend; runs: RunSummary[]; selected: string | null; onSelect: (id: string) => void
}) {
  const active = useActiveSection(NAV.map(([id]) => id))
  const status = MOCK
    ? { label: 'Mock data', dot: 'bg-mute', text: 'text-ink-2' }
    : STATIC
      ? { label: 'Recorded', dot: 'bg-live', text: 'text-ink-2' }
    : backend === 'online'
      ? { label: 'Online', dot: 'bg-benign', text: 'text-ink-2' }
      : backend === 'offline'
        ? { label: 'Offline', dot: 'bg-attack', text: 'text-attack-ink' }
        : { label: 'Connecting', dot: 'bg-mute', text: 'text-mute' }
  const link = (id: string, label: string, cls: string) => (
    <a key={id} href={`#${id}`} aria-current={active === id ? 'location' : undefined}
      className={`${cls} rounded-full transition-colors duration-150 hover:text-ink aria-[current]:bg-well aria-[current]:text-ink`}>{label}</a>
  )
  return (
    <header className="sticky top-0 z-40 border-b border-rule bg-paper/80 backdrop-blur-md supports-[not(backdrop-filter:blur(0))]:bg-paper">
      <div className="mx-auto flex h-16 max-w-[1280px] items-center gap-5 px-5 md:px-10">
        <a href="#top" className="flex shrink-0 items-center gap-2.5 rounded-md" aria-label="ETCH, back to top">
          <svg viewBox="0 0 32 32" className="size-[22px]" aria-hidden>
            <g fill="none" stroke="currentColor" strokeWidth="2"><rect x="8" y="8" width="16" height="16" /><path d="M12 8V4M16 8V4M20 8V4M12 24v4M16 24v4M20 24v4M8 12H4M8 16H4M8 20H4M24 12h4M24 16h4M24 20h4" /></g>
            <rect x="12" y="12" width="8" height="8" className="fill-attack" />
          </svg>
          <span className="text-[16px] font-semibold tracking-[0.06em]">ETCH</span>
        </a>
        <nav aria-label="Sections" className="hidden min-w-0 items-center gap-0.5 lg:flex">
          {NAV.map(([id, label]) => link(id, label, 'px-3 py-1.5 text-[14px] text-ink-2'))}
        </nav>
        <div className="ml-auto flex items-center gap-2 sm:gap-3">
          <label className="flex min-w-0 items-center gap-2">
            <span className="anno hidden md:inline">Run</span>
            <select
              className="field h-8 w-full max-w-[34vw] rounded-full pr-7 text-[12px] sm:max-w-[260px]"
              value={selected ?? ''}
              onChange={(e) => onSelect(e.target.value)}
              disabled={!runs.length}
              aria-label="Selected run"
            >
              {!runs.length ? <option value="">No runs yet</option> : null}
              {runs.map((r) => (
                <option key={r.id} value={r.id}>
                  {r.id}{r.status !== 'done' ? ` (${r.status})` : ''}
                </option>
              ))}
            </select>
          </label>
          <span className={`flex h-8 shrink-0 items-center gap-2 rounded-full border border-rule-2 px-2.5 text-[12px] font-medium sm:px-3 ${status.text}`} role="status" aria-live="polite">
            <span aria-hidden className={`size-2 rounded-full ${status.dot} ${backend === 'online' && !MOCK ? 'live-dot text-benign' : ''}`} />
            <span className="hidden sm:inline">{status.label}</span>
            <span className="sr-only sm:hidden">{status.label}</span>
          </span>
          <ThemeToggle />
        </div>
      </div>
      {/* below lg: the section links scroll sideways under the bar */}
      <nav aria-label="Sections" className="scroll-thin -mt-1 flex gap-1 overflow-x-auto px-3 pb-2 lg:hidden [scrollbar-width:none]">
        {NAV.map(([id, label]) => link(id, label, 'shrink-0 px-3 py-1 text-[13px] text-ink-2'))}
      </nav>
    </header>
  )
}

const THEMES: { v: ThemePref; label: string; icon: React.ReactNode }[] = [
  { v: 'system', label: 'System theme', icon: <path d="M2.5 3.5h11v7h-11zM6 13.5h4M8 10.5v3" /> },
  { v: 'light', label: 'Light theme', icon: <><circle cx="8" cy="8" r="2.75" /><path d="M8 1.5v1.5M8 13v1.5M1.5 8H3M13 8h1.5M3.4 3.4l1.06 1.06M11.54 11.54l1.06 1.06M3.4 12.6l1.06-1.06M11.54 4.46l1.06-1.06" /></> },
  { v: 'dark', label: 'Dark theme', icon: <path d="M13.2 9.6A5.5 5.5 0 0 1 6.4 2.8a5.5 5.5 0 1 0 6.8 6.8z" /> },
]

/** System / light / dark. A segmented control from sm up; one cycling button on phones. */
function ThemeToggle() {
  const { pref, theme } = useTheme()
  const icon = (i: React.ReactNode) => <svg aria-hidden viewBox="0 0 16 16" className="size-[15px]" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round">{i}</svg>
  const next = THEMES[(THEMES.findIndex((t) => t.v === pref) + 1) % THEMES.length]
  return (
    <>
      <div role="radiogroup" aria-label="Colour theme" className="hidden h-8 shrink-0 items-center rounded-full border border-rule-2 p-[3px] sm:flex">
        {THEMES.map((t) => (
          <button key={t.v} type="button" role="radio" aria-checked={pref === t.v} aria-label={t.label} title={t.label}
            onClick={() => setThemePref(t.v)}
            className="flex size-6 items-center justify-center rounded-full text-mute transition-colors duration-150 hover:text-ink aria-checked:bg-well aria-checked:text-ink">
            {icon(t.icon)}
          </button>
        ))}
      </div>
      <button type="button" onClick={() => setThemePref(next.v)} aria-label={`Theme: ${pref} (${theme}). Switch to ${next.label.toLowerCase()}`}
        className="flex size-8 shrink-0 items-center justify-center rounded-full border border-rule-2 text-ink-2 transition-colors hover:text-ink sm:hidden">
        {icon(THEMES.find((t) => t.v === pref)!.icon)}
      </button>
    </>
  )
}

function RecordedBanner() {
  return (
    <div role="note" className="border-b border-rule bg-well">
      <div className="mx-auto flex max-w-[1280px] flex-wrap items-baseline gap-x-4 gap-y-1 px-5 py-2.5 text-[13px] md:px-10">
        <strong className="font-semibold text-ink">Recorded build.</strong>
        <span className="text-ink-2">Every number, layout and replayed verdict here comes from a real ETCH run. Etching new designs and the live agent need the local backend.</span>
        <a className="ml-auto text-ink underline decoration-rule-3 underline-offset-4 transition-colors hover:decoration-ink" href="https://github.com/RVBilimagga/etch">Run it yourself</a>
      </div>
    </div>
  )
}

function OfflineBanner() {
  return (
    <div role="alert" className="border-b border-attack/30 bg-attack-tint">
      <div className="mx-auto flex max-w-[1280px] flex-wrap items-baseline gap-x-4 gap-y-1 px-5 py-3 text-[13px] md:px-10">
        <strong className="font-semibold text-attack-ink">Backend not reachable.</strong>
        <span className="text-ink-2">Start the FastAPI server on port 8000; this page reconnects on its own every few seconds. Nothing below is fabricated while it is down.</span>
        <a className="ml-auto text-ink underline decoration-rule-3 underline-offset-4 transition-colors hover:decoration-ink" href="?mock=1">Preview with sample data</a>
      </div>
    </div>
  )
}
