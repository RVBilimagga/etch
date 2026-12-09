import { lazy, Suspense, useEffect, useMemo, useState } from 'react'
import { api, latencyNs, type RunDetail } from '../api'
import { DASH, fmtInt, fmtNum, fmtPct, Plus, usePrefersReducedMotion, useWidth } from '../ui'
import { useTheme } from '../theme'

const HeroShader = lazy(() => import('./HeroShader'))

// 400 GbE, minimum frame: 64 B + 20 B preamble/IFG = 672 bits on the wire.
const LINE_BPS = 400e9
const FRAME_BITS = 672
const PKT_NS = (FRAME_BITS / LINE_BPS) * 1e9 // 1.68 ns
const PKT_PER_S = LINE_BPS / FRAME_BITS // 595.2 M

const TOOLCHAIN = ['PyTorch', 'Optuna', 'Yosys', 'ABC', 'SKY130', 'Icarus', 'Groq']

export default function Hero({ run, loading, backend }: { run: RunDetail | null; loading: boolean; backend: string }) {
  const s = run?.synth
  const m = run?.metrics
  const sim = run?.sim_gate ?? run?.sim_rtl
  const lat = latencyNs(run)
  const clock = s?.clock_mhz ?? run?.config?.clock_mhz ?? null
  const fmax = s?.fmax_mhz ?? null
  const copies = fmax ? Math.ceil(PKT_PER_S / (fmax * 1e6)) : null
  const empty = !run
  const exact = sim ? fmtPct(sim.match_rate, sim.match_rate === 1 ? 0 : 2) : DASH
  const d = (ms: number) => ({ '--d': `${ms}ms` }) as React.CSSProperties

  return (
    <section aria-labelledby="hero-h" className="relative">
      <div className="relative isolate overflow-hidden">
        <Backdrop />
        <div className="relative grid items-center gap-12 px-5 pb-12 pt-14 md:px-10 md:pb-16 md:pt-20 lg:grid-cols-[minmax(0,1.1fr)_minmax(0,1fr)] lg:gap-12 lg:py-20 xl:gap-16">
          <div className="min-w-0">
            <p className="anno enter flex items-center gap-2" style={d(0)}>
              <span aria-hidden className="size-1.5 rounded-full bg-attack" />Neural firewall compiler · SKY130
            </p>
            <h1 id="hero-h" className="enter mt-5 text-[clamp(40px,4.3vw,62px)] font-semibold leading-[1.02] tracking-[-0.05em] text-ink" style={d(70)}>
              400 Gbps is a packet <br className="hidden xl:block" />every 1.7&nbsp;ns.
            </h1>
            <p className="enter mt-6 max-w-[50ch] text-pretty text-[17px] leading-[1.6] text-ink-2 md:text-[18px]" style={d(140)}>
              Software cannot decide that fast. ETCH compiles a trained packet classifier into SKY130 logic gates:
              the weights become wires, there is no memory to fetch from, and the chip returns a verdict every clock.
            </p>
            <div className="enter mt-8 flex flex-wrap items-center gap-3" style={d(210)}>
              <a href="#etch" className="btn btn-primary btn-lg">Etch a chip</a>
              <a href="#replay" className="btn btn-lg bg-paper/60 backdrop-blur-sm">Replay live traffic</a>
              <a href="#verilog" className="group ml-1 hidden h-11 items-center sm:inline-flex gap-1 rounded-full px-2 text-[15px] font-medium text-ink-2 transition-colors hover:text-ink">
                Read the Verilog<span aria-hidden className="transition-transform duration-200 group-hover:translate-x-0.5">→</span>
              </a>
            </div>
            <div className="enter mt-12 border-t border-rule pt-5" style={d(280)}>
              <p className="text-[13px] text-mute">Built on an open toolchain, end to end</p>
              <ul className="num mt-2.5 flex flex-wrap gap-x-1 gap-y-1 text-[13px] text-ink-2" aria-label="Toolchain">
                {TOOLCHAIN.map((t, i) => <li key={t}>{t}{i < TOOLCHAIN.length - 1 ? <span aria-hidden className="pl-1 text-rule-3">·</span> : null}</li>)}
              </ul>
            </div>
          </div>
          <div className="enter min-w-0" style={d(180)}>
            <CompileCard run={run} loading={loading} backend={backend} />
          </div>
        </div>
      </div>

      {/* headline figures */}
      <dl className="relative grid grid-cols-2 gap-px border-t border-rule bg-rule lg:grid-cols-4">
        <Plus className="-left-[7px] -top-[7px]" /><Plus className="-right-[7px] -top-[7px]" />
        <Fig k="Macro-F1, 5 classes" v={fmtPct(m?.macro_f1)} u="%" />
        <Fig k="Latency per packet" v={fmtNum(lat, 1)} u="ns" />
        <Fig k="Max clock" v={fmtInt(fmax)} u="MHz" />
        <Fig k="Bit-exact vs model" v={exact} u="%" tone={sim ? (sim.match_rate === 1 ? 'benign' : 'attack') : undefined} />
      </dl>

      <div className="relative grid gap-px border-t border-rule bg-rule lg:grid-cols-[minmax(0,1.3fr)_minmax(0,1fr)]">
        <Plus className="-left-[7px] -top-[7px]" /><Plus className="-right-[7px] -top-[7px]" />
        <div className="flex flex-col gap-6 bg-paper px-5 py-8 md:px-10 md:py-10">
          <div>
            <p className="anno">Timing, 24 ns window</p>
            <h2 className="mt-2 text-[20px] font-semibold tracking-[-0.02em]">Line rate against the chip clock</h2>
          </div>
          <TimingDiagram fmax={fmax} clock={clock} copies={copies} />
        </div>

        <div className="flex flex-col bg-paper">
          <div className="flex items-baseline justify-between gap-4 px-5 pb-3 pt-8 md:px-8 md:pt-10">
            <div>
              <p className="anno">Datasheet</p>
              <h2 className="mt-2 text-[20px] font-semibold tracking-[-0.02em]">Key specifications</h2>
            </div>
            <span className="num truncate text-[12px] text-mute" title={run?.id}>{run ? run.id : loading ? 'loading run' : 'no run selected'}</span>
          </div>
          {empty && !loading ? (
            <p className="mx-5 mb-2 rounded-xl border border-rule bg-sheet px-4 py-3 text-[13px] text-ink-2 md:mx-8">
              {backend === 'offline' ? 'Waiting for the backend. Figures appear as soon as a run can be read.' : 'No finished run yet. Press Etch below to build the first chip.'}
            </p>
          ) : null}
          <table className="w-full flex-1 border-collapse text-left">
            <caption className="sr-only">Key specifications of the selected run</caption>
            <thead>
              <tr className="anno">
                <th scope="col" className="px-5 pb-2 pt-3 font-normal md:pl-8">Parameter</th>
                <th scope="col" className="hidden px-2 pb-2 pt-3 font-normal xl:table-cell">Condition</th>
                <th scope="col" className="px-5 pb-2 pt-3 text-right font-normal md:pr-8">Value</th>
              </tr>
            </thead>
            <tbody className="[&>tr]:border-t [&>tr]:border-rule [&>tr]:transition-colors [&>tr:hover]:bg-hover">
              <Row p="Macro-F1, 5 classes" c={m ? `${fmtInt(m.n_test)} test packets` : ''} v={fmtPct(m?.macro_f1)} u="%" />
              <Row p="Standard cells" c="sky130_fd_sc_hd" v={fmtInt(s?.cells)} />
              <Row p="Cell area" c={s ? `${fmtNum(s.area_um2 / 1e6, 3)} mm²` : ''} v={fmtInt(s?.area_um2)} u="µm²" />
              <Row p="Max clock, fmax" c={s ? `critical path ${fmtNum(s.critical_path_ns, 2)} ns` : ''} v={fmtInt(fmax)} u="MHz" />
              <Row p="Latency" c={run?.compile && clock ? `${run.compile.latency_cycles} cycles at ${clock} MHz` : ''} v={fmtNum(lat, 1)} u="ns" />
              <Row p="Bit-exact vs model" c={sim ? `${run?.sim_gate ? 'gate-level' : 'RTL'}, ${fmtInt(sim.n)} vectors` : ''} v={exact} u="%" tone={sim ? (sim.match_rate === 1 ? 'benign' : 'attack') : undefined} />
              <Row p="Weight memory" c="weights are wiring" v={run ? '0' : DASH} u="B" />
            </tbody>
          </table>
          {s?.note ? <p className="border-t border-rule px-5 py-4 text-[13px] leading-5 text-ink-2 md:px-8">{s.note}</p> : null}
        </div>
      </div>
    </section>
  )
}

/**
 * Hero field: a flat paper ground paints first; the WebGL shader gradient (three.js, own chunk) loads when the
 * browser is idle and fades in behind the product card, masked so it frames the card and dissolves into the
 * page. Reduced motion renders the shader as a still frame.
 */
function Backdrop() {
  const still = usePrefersReducedMotion()
  const { theme } = useTheme()
  const [go, setGo] = useState(false)
  useEffect(() => {
    if (typeof window.WebGLRenderingContext === 'undefined') return
    const w = window as Window & { requestIdleCallback?: (f: () => void, o?: { timeout: number }) => number; cancelIdleCallback?: (id: number) => void }
    if (w.requestIdleCallback) {
      const id = w.requestIdleCallback(() => setGo(true), { timeout: 1500 })
      return () => w.cancelIdleCallback?.(id)
    }
    const id = setTimeout(() => setGo(true), 300)
    return () => clearTimeout(id)
  }, [])
  return (
    <div aria-hidden className="absolute inset-0 -z-10">
      <div className="absolute inset-y-0 right-0 w-full opacity-90 [mask-image:radial-gradient(60%_62%_at_70%_48%,#000_30%,transparent_100%)] max-lg:[mask-image:radial-gradient(90%_45%_at_60%_78%,#000_20%,transparent_100%)] dark:opacity-100 lg:w-[78%]">
        {/* static stand-in while WebGL loads, and the fallback where it never does */}
        <div className="absolute inset-0 bg-[radial-gradient(50%_60%_at_55%_45%,color-mix(in_srgb,var(--color-live)_22%,transparent),transparent_70%)]" />
        {go ? <Suspense fallback={null}><HeroShader still={still} theme={theme} /></Suspense> : null}
      </div>
      {/* fine grid under the copy side, fading out */}
      <div className="absolute inset-0 bg-[linear-gradient(to_right,var(--color-rule)_1px,transparent_1px),linear-gradient(to_bottom,var(--color-rule)_1px,transparent_1px)] bg-[size:56px_56px] opacity-60 [mask-image:radial-gradient(55%_70%_at_18%_30%,#000_10%,transparent_80%)]" />
    </div>
  )
}

/** Re-scope the server's layout SVG to a horizontal strip through the middle of the die, for the hero tile. */
function useDieImage(run: RunDetail | null) {
  const id = run?.layout ? run.id : null
  const [src, setSrc] = useState<string | null>(null)
  const dw = typeof run?.layout?.die_w_um === 'number' ? run.layout.die_w_um : null
  const dh = typeof run?.layout?.die_h_um === 'number' ? run.layout.die_h_um : null
  useEffect(() => {
    setSrc(null)
    if (!id) return
    let url: string | null = null
    let live = true
    api.layoutSvg(id).then((text) => {
      if (!live || !text.trimStart().startsWith('<')) return
      // only the root tag changes: viewBox to the die (2:1 strip), slice to fill. No scripts run inside an <img>.
      const vb = dw && dh ? `0 ${(dh - dw / 2) / 2} ${dw} ${dw / 2}` : null
      const fixed = text.replace(/<svg\b[^>]*>/, (tag) => {
        let t = tag.replace(/\spreserveAspectRatio="[^"]*"/, '')
        if (vb) t = t.replace(/\sviewBox="[^"]*"/, '').replace('<svg', `<svg viewBox="${vb}"`)
        return t.replace('<svg', '<svg preserveAspectRatio="xMidYMid slice"')
      })
      url = URL.createObjectURL(new Blob([fixed], { type: 'image/svg+xml' }))
      setSrc(url)
    }, () => {})
    return () => { live = false; if (url) URL.revokeObjectURL(url) }
  }, [id, dw, dh])
  return src
}

type Line = { stage: string; ok: boolean | null; text: React.ReactNode; aside?: string }

/** The product, compressed: the selected run's real die, then the pipeline that produced it, stage by stage. */
function CompileCard({ run, loading, backend }: { run: RunDetail | null; loading: boolean; backend: string }) {
  const img = useDieImage(run)
  const L = run?.layout ?? null
  const dw = typeof L?.die_w_um === 'number' ? L.die_w_um : null
  const dh = typeof L?.die_h_um === 'number' ? L.die_h_um : null
  const util = typeof L?.utilisation === 'number' ? L.utilisation : null
  const cells = typeof L?.cells === 'number' ? L.cells : run?.synth?.cells
  const bands = L?.bands && typeof L.bands === 'object' && dw
    ? Object.entries(L.bands as Record<string, { x0_um: number; w_um: number }>).filter(([, b]) => typeof b?.w_um === 'number' && b.w_um / dw > 0.06)
    : []
  const lines = useMemo(() => pipelineLines(run, dw, dh, util), [run, dw, dh, util])
  const latNs = latencyNs(run)
  const ok = !!run && run.status === 'done'

  return (
    <figure className="m-0 overflow-hidden rounded-2xl border border-rule-2 bg-paper/85 shadow-[0_24px_64px_-28px_rgb(0_0_0/0.22)] backdrop-blur-md dark:bg-sheet/80 dark:shadow-[0_24px_80px_-32px_rgb(0_0_0/0.9)]">
      <div className="flex h-10 items-center justify-between gap-3 border-b border-rule px-4">
        <span className="num flex min-w-0 items-center gap-2 text-[12px] text-ink-2">
          <svg aria-hidden viewBox="0 0 16 16" className="size-3.5 shrink-0 text-mute"><path d="M3 4.5l3 3-3 3M8 11h5" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" /></svg>
          <span className="truncate">runs/{run?.id ?? '…'}</span>
        </span>
        <span className={`flex shrink-0 items-center gap-1.5 text-[12px] font-medium ${ok ? 'text-benign' : 'text-mute'}`}>
          <span aria-hidden className={`size-1.5 rounded-full ${ok ? 'bg-benign' : 'bg-rule-3'}`} />
          {run ? (ok ? 'built' : run.status) : loading ? 'loading' : backend === 'offline' ? 'offline' : 'no run'}
        </span>
      </div>

      {/* the die: real placement from layout.svg, cropped to a strip through the layer bands */}
      <div className="relative aspect-[2/1] overflow-hidden border-b border-rule bg-well">
        {img ? (
          <img src={img} alt={`Placement of ${fmtInt(cells)} standard cells on the die of run ${run?.id}`}
            className="absolute inset-0 size-full object-cover dark:[filter:invert(0.9)_hue-rotate(180deg)_saturate(1.4)]" decoding="async" />
        ) : (
          <div className="absolute inset-0 flex items-center justify-center bg-[radial-gradient(var(--color-rule-2)_1px,transparent_1px)] bg-[size:12px_12px] px-6 text-center text-[13px] text-mute">
            {run && !L ? 'No layout for this run yet.' : loading || (run && L) ? 'Loading the die…' : 'Select or build a run to see its die.'}
          </div>
        )}
        {img ? (
          <>
            {bands.map(([k, b]) => (
              <span key={k} className="num absolute top-2 -translate-x-1/2 whitespace-nowrap rounded-full bg-paper/90 px-1.5 py-px text-[10.5px] text-ink-2 ring-1 ring-rule-2"
                style={{ left: `clamp(36px, ${((b.x0_um + b.w_um / 2) / dw!) * 100}%, calc(100% - 36px))` }}>{k.replace(/^layer(\d+)$/, 'layer $1')}</span>
            ))}
            <div aria-hidden className="scan pointer-events-none absolute inset-y-0 left-0 w-full">
              <div className="absolute inset-y-0 right-full w-24 bg-[linear-gradient(to_right,transparent,color-mix(in_srgb,var(--color-live)_22%,transparent))]" />
              <div className="absolute inset-y-0 right-full w-px bg-live" />
            </div>
            <figcaption className="num absolute bottom-2 left-2 rounded-md bg-paper/90 px-2 py-1 text-[11px] text-ink-2 ring-1 ring-rule-2">
              {dw && dh ? `${fmtNum(dw, 0)} × ${fmtNum(dh, 0)} µm die` : 'die'} · {fmtInt(cells)} cells
            </figcaption>
          </>
        ) : null}
      </div>

      {/* the pipeline, as the run recorded it */}
      <div className="num px-4 py-3.5 text-[12.5px] leading-[22px]" key={run?.id ?? 'none'}>
        <div className="print truncate text-mute" style={{ '--d': '250ms' } as React.CSSProperties}>
          <span className="text-live">$</span> python etch_cli.py run{run ? ` --id ${run.id}` : ''}
        </div>
        {run ? lines.map((l, i) => (
          <div key={i} className="print grid grid-cols-[14px_56px_minmax(0,1fr)_auto] items-baseline gap-x-2" style={{ '--d': `${330 + i * 90}ms` } as React.CSSProperties}>
            <span aria-hidden className={l.ok == null ? 'text-rule-3' : l.ok ? 'text-benign' : 'text-attack-ink'}>{l.ok == null ? '·' : l.ok ? '✓' : '✗'}</span>
            <span className="text-mute">{l.stage}</span>
            <span className={`min-w-0 sm:truncate ${l.ok == null ? 'text-mute' : 'text-ink-2'}`}>{l.text}</span>
            <span className="hidden text-mute sm:inline">{l.aside ?? ''}</span>
          </div>
        )) : (
          <div className="mt-1 font-sans text-[13px] leading-5 text-ink-2">
            {loading ? 'Reading the run…' : backend === 'offline'
              ? 'The backend is offline, so there is no run to show. Nothing here is filled in until it is back.'
              : 'No run selected yet. Press Etch below and the build streams in.'}
          </div>
        )}
        {run && latNs ? (
          <div className="print mt-1.5 border-t sm:truncate border-dashed border-rule-2 pt-1.5 text-ink-2" style={{ '--d': `${330 + lines.length * 90}ms` } as React.CSSProperties}>
            <span className="text-live">→</span> verdict every clock · <span className="text-ink">{fmtNum(latNs, 1)} ns</span> latency · <span className="text-ink">0 B</span> weight memory
          </div>
        ) : null}
      </div>
    </figure>
  )
}

function pipelineLines(run: RunDetail | null, dw: number | null, dh: number | null, util: number | null): Line[] {
  if (!run) return []
  const B = (x: React.ReactNode) => <span className="text-ink">{x}</span>
  const m = run.metrics, c = run.compile, s = run.synth, r = run.sim_rtl, g = run.sim_gate
  const exact = (x: NonNullable<typeof r>) => <>{B(`${fmtInt(x.match)}/${fmtInt(x.n)}`)} bit-exact</>
  return [
    { stage: 'train', ok: m ? true : null, text: m ? <>2-bit QAT, macro-F1 {B(`${fmtPct(m.macro_f1)}%`)}</> : 'not run', aside: m?.train_seconds ? `${fmtNum(m.train_seconds, 1)} s` : undefined },
    { stage: 'compile', ok: c ? true : null, text: c ? <>{B(fmtInt(c.neurons))} neurons → {B(fmtInt(c.table_rows_total))} table rows</> : 'not run', aside: c ? `${fmtInt(c.verilog_lines)} lines` : undefined },
    { stage: 'verify', ok: r ? r.match_rate === 1 : null, text: r ? <>RTL vs PyTorch, {exact(r)}</> : 'not run' },
    { stage: 'synth', ok: s ? true : null, text: s ? <>{B(fmtInt(s.cells))} cells, {B(fmtInt(s.area_um2))} µm², {B(fmtInt(s.fmax_mhz))} MHz</> : 'not run', aside: s ? 'Yosys + ABC' : undefined },
    { stage: 'verify', ok: g ? g.match_rate === 1 : null, text: g ? <>gates vs PyTorch, {exact(g)}</> : 'not run' },
    { stage: 'layout', ok: dw ? true : null, text: dw && dh ? <>{B(`${fmtNum(dw, 0)} × ${fmtNum(dh, 0)} µm`)} die{util != null ? <>, {B(`${fmtPct(util, 0)}%`)} utilised</> : null}</> : 'not run' },
  ]
}

function Fig({ k, v, u, tone }: { k: string; v: string; u: string; tone?: 'benign' | 'attack' }) {
  return (
    <div className="bg-paper px-5 py-7 md:px-10 md:py-9">
      <dt className="anno">{k}</dt>
      <dd className={`stat mt-3 flex items-baseline gap-1.5 text-[clamp(32px,3.6vw,48px)] leading-none ${tone === 'benign' ? 'text-benign' : tone === 'attack' ? 'text-attack-ink' : 'text-ink'}`}>
        {v}<span className="num text-[13px] font-normal tracking-normal text-mute">{u}</span>
      </dd>
    </div>
  )
}

function Row({ p, c, v, u, tone }: { p: string; c: string; v: string; u?: string; tone?: 'benign' | 'attack' }) {
  return (
    <tr>
      <th scope="row" className="px-5 py-3 text-[14px] font-normal text-ink-2 md:pl-8">{p}</th>
      <td className="num hidden px-2 py-3 text-[11.5px] text-mute xl:table-cell">{c}</td>
      <td className="whitespace-nowrap px-5 py-3 text-right md:pr-8">
        <span className={`stat text-[20px] leading-7 ${tone === 'benign' ? 'text-benign' : tone === 'attack' ? 'text-attack-ink' : 'text-ink'}`}>{v}</span>
        <span className="num inline-block w-9 pl-1.5 text-left text-[11px] text-mute">{u ?? ''}</span>
      </td>
    </tr>
  )
}

/**
 * The signature figure: a logic-analyser strip over a 24 ns window. Packet arrivals at 400 GbE line rate
 * against the chip's clock at fmax. One decision per rising edge; N parallel copies close the gap.
 */
function TimingDiagram({ fmax, clock, copies }: { fmax: number | null; clock: number | null; copies: number | null }) {
  const [ref, width] = useWidth<HTMLElement>()
  const W = Math.max(300, width || 760) // draw at true pixel size so labels stay legible on a projector
  const X0 = W < 560 ? 128 : 168
  const SPAN = 24 // ns
  const px = (ns: number) => X0 + (ns / SPAN) * (W - X0 - 10)
  const f = fmax ?? clock ?? 100
  const T = 1000 / f
  const rows = { pkt: 56, clk: 124, dec: 190 }
  const AX = 226 // time axis
  const H = 262
  const arrivals = Array.from({ length: Math.floor(SPAN / PKT_NS) + 1 }, (_, i) => i * PKT_NS)
  const edges = Array.from({ length: Math.floor(SPAN / T) + 1 }, (_, i) => i * T)
  let wave = `M${px(0)} ${rows.clk + 14}`
  for (const e of edges) {
    const hi = Math.min(e + T / 2, SPAN)
    const lo = Math.min(e + T, SPAN)
    wave += ` L${px(e)} ${rows.clk + 14} L${px(e)} ${rows.clk - 6} L${px(hi)} ${rows.clk - 6} L${px(hi)} ${rows.clk + 14} L${px(lo)} ${rows.clk + 14}`
  }
  return (
    <figure className="m-0" ref={ref}>
      <svg viewBox={`0 0 ${W} ${H}`} width={W} height={H} className="block max-w-full overflow-visible" role="img"
        aria-label={`Timing: a 400 GbE minimum frame every ${PKT_NS.toFixed(2)} ns versus one chip decision every ${T.toFixed(2)} ns at ${Math.round(f)} MHz.`}>
        <defs>
          <clipPath id="td-clip"><rect x={X0} y="0" width={W - X0} height={H} /></clipPath>
        </defs>
        {/* gridlines every 2 ns */}
        {Array.from({ length: SPAN / 2 + 1 }, (_, i) => (
          <g key={i}>
            <line x1={px(i * 2)} x2={px(i * 2)} y1="30" y2={AX} stroke={i % 5 ? 'var(--color-rule)' : 'var(--color-rule-2)'} strokeDasharray={i % 5 ? '2 3' : undefined} />
            {W >= 560 || i % 2 === 0 ? <text x={px(i * 2)} y={AX + 18} textAnchor="middle" className="num fill-mute text-[11px]">{i * 2}</text> : null}
          </g>
        ))}
        <text x={W - 10} y={AX + 34} textAnchor="end" className="num fill-mute text-[11px]">ns</text>
        <Dim x1={px(PKT_NS)} x2={px(2 * PKT_NS)} y={rows.pkt - 18} label={`${PKT_NS.toFixed(2)} ns`} />
        {px(2 * T) < W - 10 ? <Dim x1={px(T)} x2={px(2 * T)} y={rows.clk + 30} label={`T = ${T.toFixed(2)} ns`} /> : null}

        <text x="0" y={rows.pkt + 4} className="fill-ink text-[14px] font-medium">400 GbE frames</text>
        <text x="0" y={rows.pkt + 21} className="num fill-mute text-[12px]">every {PKT_NS.toFixed(2)} ns</text>
        <g clipPath="url(#td-clip)">
          {arrivals.map((a, i) => (
            <rect key={i} x={px(a)} y={rows.pkt - 8} width={px(PKT_NS * 0.78) - X0} height="16" rx="2" fill={i % 7 === 3 ? 'var(--color-attack)' : 'var(--color-ink-2)'} opacity={i % 7 === 3 ? 1 : 0.9} />
          ))}
        </g>

        <text x="0" y={rows.clk + 4} className="fill-ink text-[14px] font-medium">Chip clock</text>
        <text x="0" y={rows.clk + 21} className="num fill-mute text-[12px]">{Math.round(f)} MHz{fmax ? ' fmax' : ' target'}</text>
        <path d={wave} fill="none" stroke="var(--color-live)" strokeWidth="1.5" clipPath="url(#td-clip)" />

        <text x="0" y={rows.dec + 4} className="fill-ink text-[14px] font-medium">Verdicts out</text>
        <text x="0" y={rows.dec + 21} className="num fill-mute text-[12px]">{W >= 560 ? '1 per clock per copy' : '1 per clock'}</text>
        <g clipPath="url(#td-clip)">
          {edges.map((e, i) => (
            <g key={i}>
              <line x1={px(e)} x2={px(e)} y1={rows.clk + 14} y2={rows.dec - 8} stroke="var(--color-rule-2)" strokeDasharray="1 2" />
              <rect x={px(e) - 4} y={rows.dec - 8} width="8" height="16" rx="2" fill={i % 4 === 2 ? 'var(--color-attack)' : 'var(--color-benign)'} />
            </g>
          ))}
        </g>
        <line x1={X0} x2={W - 10} y1={AX} y2={AX} stroke="var(--color-rule-2)" />
        <g className="motion-safe:[animation:sweep_6s_linear_infinite]" style={{ transformBox: 'view-box' }}>
          <line x1={X0} x2={X0} y1="30" y2={AX} stroke="var(--color-live)" strokeWidth="1" opacity="0.8" />
        </g>
      </svg>
      <figcaption className="mt-5 grid gap-x-8 gap-y-2 text-[14px] leading-[22px] text-ink-2 md:grid-cols-2">
        {copies ? (
          <span>
            <span className="num text-ink">{copies}</span> parallel {copies === 1 ? 'copy keeps' : 'copies keep'} up with 400 GbE worst case (<span className="num">{(PKT_PER_S / 1e6).toFixed(0)}</span> M packets/s).
          </span>
        ) : <span>One verdict per clock per copy; parallel copies scale to line rate.</span>}
        <span>A CPU or GPU path spends microseconds per packet, about a thousand times past the right edge of this strip.</span>
      </figcaption>
      <style>{`@keyframes sweep { from { transform: translateX(0) } to { transform: translateX(${W - X0 - 10}px) } }`}</style>
    </figure>
  )
}

/** Engineering-drawing dimension: extension ticks, a line with arrowheads, the value centred. */
function Dim({ x1, x2, y, label }: { x1: number; x2: number; y: number; label: string }) {
  const a = 3.5
  return (
    <g className="text-ink-2">
      <path d={`M${x1} ${y - 5}v10M${x2} ${y - 5}v10M${x1} ${y}H${x2}`} stroke="currentColor" strokeWidth="0.8" fill="none" />
      <path d={`M${x1} ${y}l${a} -${a / 1.6}v${(a / 1.6) * 2}zM${x2} ${y}l-${a} -${a / 1.6}v${(a / 1.6) * 2}z`} fill="currentColor" />
      <text x={(x1 + x2) / 2} y={y - 5} textAnchor="middle" className="num fill-ink-2 text-[11px]">{label}</text>
    </g>
  )
}
