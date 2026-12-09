import { useEffect, useRef, useState } from 'react'
import { api, className, DEFAULT_CLASSES, latencyNs, type PacketEvent, type ReplayEvent, type RunDetail } from '../api'
import { DASH, Empty, fmtInt, fmtNum, fmtPct, Sheet, Spec, useAsync, useFrameBatch, Verdict } from '../ui'

const KEEP = 200 // packets kept for the ticker
const SHOW = 16 // ticker rows rendered
const STRIP = 480 // verdicts in the barcode strip

interface Row { i: number; proto: string; sp: string; dp: string; flags: string; len: number; label: string | null; chip: string; match: boolean; cycle: number }
interface Stats {
  seen: number; total: number; matches: number; correct: number; per: Record<string, { n: number; hit: number }>
  labelled: number
  meta: { clock_mhz: number; latency_ns: number | null; latency_cycles: number | null } | null
  final: { match_rate: number | null; accuracy: number | null; dps: number } | null
}
const emptyStats = (classes: string[]): Stats => ({ seen: 0, total: 0, matches: 0, correct: 0, labelled: 0, per: Object.fromEntries(classes.map((c) => [c, { n: 0, hit: 0 }])), meta: null, final: null })

export default function Replay({ run, online }: { run: RunDetail | null; online: boolean }) {
  const classes = run?.config?.classes ?? DEFAULT_CLASSES
  const pcaps = useAsync(() => api.pcaps(), [online])
  const [pcap, setPcap] = useState('mixed_demo')
  const [rate, setRate] = useState(200)
  const [runningRate, setRunningRate] = useState<number | null>(null)
  const [state, setState] = useState<'idle' | 'running' | 'done' | 'error'>('idle')
  const [err, setErr] = useState<string | null>(null)
  const [rows, setRows] = useState<Row[]>([])
  const [stats, setStats] = useState<Stats>(() => emptyStats(classes))
  const ring = useRef<Row[]>([])
  const acc = useRef<Stats>(emptyStats(classes))
  const strip = useRef<Uint8Array>(new Uint8Array(STRIP)) // 0 empty, 1 benign, 2 attack, 3 mismatch
  const stripN = useRef(0)
  const canvas = useRef<HTMLCanvasElement>(null)
  const stop = useRef<(() => void) | null>(null)
  const evRate = useRef({ t: 0, n: 0, v: 0 })

  useEffect(() => () => stop.current?.(), [])
  useEffect(() => {
    const list = pcaps.data
    if (list?.length && !list.includes(pcap)) setPcap(list.includes('mixed_demo') ? 'mixed_demo' : list[0])
  }, [pcaps.data, pcap])

  const push = useFrameBatch<ReplayEvent>((batch) => {
    const s = acc.current
    for (const e of batch) {
      if (e.type === 'meta') { s.total = e.n; s.meta = { clock_mhz: e.clock_mhz, latency_ns: e.latency_ns, latency_cycles: e.latency_cycles } }
      else if (e.type === 'packet') ingest(e)
      else if (e.type === 'summary') { s.final = { match_rate: e.match_rate, accuracy: e.accuracy, dps: e.decisions_per_s_chip }; setState('done') }
      else if (e.type === 'error') { setErr(e.msg); setState('error') }
    }
    const now = performance.now()
    const r = evRate.current
    if (!r.t) r.t = now
    if (now - r.t > 500) { r.v = (r.n * 1000) / (now - r.t); r.t = now; r.n = 0 }
    setRows(ring.current.slice(-SHOW).reverse())
    setStats({ ...s, per: { ...s.per } })
    drawStrip()
  })

  function ingest(e: PacketEvent) {
    const s = acc.current
    const label = className(e.label, classes)
    const chip = className(e.chip, classes) ?? '?'
    s.seen++
    if (e.match) s.matches++
    if (label != null) {
      s.labelled++
      if (label === chip) s.correct++
      const p = (s.per[label] ??= { n: 0, hit: 0 })
      p.n++
      if (label === chip) p.hit++
    }
    evRate.current.n++
    const row: Row = {
      i: e.i, proto: String(e.proto), sp: e.src_port == null ? DASH : String(e.src_port), dp: e.dst_port == null ? DASH : String(e.dst_port),
      flags: e.flags || DASH, len: e.length, label, chip, match: e.match, cycle: e.cycle,
    }
    ring.current.push(row)
    if (ring.current.length > KEEP) ring.current.splice(0, ring.current.length - KEEP)
    strip.current[stripN.current++ % STRIP] = !e.match ? 3 : chip === classes[0] ? 1 : 2
  }

  function drawStrip() {
    const c = canvas.current
    if (!c) return
    const dpr = window.devicePixelRatio || 1
    const w = c.clientWidth
    const h = c.clientHeight
    if (c.width !== Math.round(w * dpr)) { c.width = Math.round(w * dpr); c.height = Math.round(h * dpr) }
    const g = c.getContext('2d')!
    g.setTransform(dpr, 0, 0, dpr, 0, 0)
    g.clearRect(0, 0, w, h)
    const n = Math.min(stripN.current, STRIP)
    const bw = w / STRIP
    const css = getComputedStyle(c)
    const col = ['', css.getPropertyValue('--color-benign'), css.getPropertyValue('--color-attack'), css.getPropertyValue('--color-ink')]
    for (let k = 0; k < n; k++) {
      // newest at the right edge
      const v = strip.current[(stripN.current - n + k) % STRIP]
      g.fillStyle = col[v]
      const x = w - (n - k) * bw
      g.fillRect(x, v === 2 ? 0 : h * 0.35, Math.max(1, bw - 0.4), v === 2 ? h : h * 0.65)
    }
  }

  function start(r = rate) {
    if (!run) return
    stop.current?.()
    ring.current = []; acc.current = emptyStats(classes); strip.current.fill(0); stripN.current = 0; evRate.current = { t: 0, n: 0, v: 0 }
    setRows([]); setStats(emptyStats(classes)); setErr(null); setState('running'); setRunningRate(r)
    stop.current = api.replayStream(run.id, pcap, r, push, (e) => {
      if (e) { setErr(e); setState('error') } else setState((s) => (s === 'running' ? 'done' : s))
    })
    drawStrip()
  }
  function halt() { stop.current?.(); stop.current = null; setState('done') }

  const running = state === 'running'
  const clock = stats.meta?.clock_mhz ?? run?.synth?.clock_mhz ?? run?.config?.clock_mhz
  const latNs = stats.meta?.latency_ns ?? latencyNs(run)
  const dps = stats.final?.dps ?? (clock ? clock * 1e6 : null)
  const match = stats.final?.match_rate ?? (stats.seen ? stats.matches / stats.seen : null)
  const accy = stats.final?.accuracy ?? (stats.labelled ? stats.correct / stats.labelled : null)
  const canStart = !!run && (online || !!pcaps.data)

  return (
    <Sheet id="replay" kicker="Verification" title="Live packet replay" anno="WS /ws/replay/{id}?pcap=&rate="
      lede="Real packets go through the Icarus simulation of this chip's Verilog, one per clock. Each verdict is checked against the PyTorch model, bit for bit.">
      {!run ? <Empty>Select a run to replay traffic through its chip.</Empty> : (
        <div className="flex flex-col gap-6">
          <div className="flex flex-wrap items-end gap-x-6 gap-y-4">
            <label className="flex flex-col gap-1">
              <span className="anno">Capture</span>
              <select className="field w-56" value={pcap} onChange={(e) => setPcap(e.target.value)} disabled={running || !pcaps.data?.length}>
                {pcaps.data?.length ? pcaps.data.map((p) => <option key={p} value={p}>{p}.pcap</option>) : <option value="">{pcaps.loading ? 'loading…' : 'no captures'}</option>}
              </select>
            </label>
            <label className="flex min-w-[240px] flex-1 flex-col gap-1 sm:max-w-[360px]">
              <span className="flex items-baseline justify-between">
                <span className="anno">Replay rate</span><span className="num text-[12px] text-ink">{fmtInt(rate)} packets/s</span>
              </span>
              <input type="range" min={20} max={1000} step={10} value={rate} onChange={(e) => setRate(+e.target.value)} className="h-[36px] w-full accent-[var(--color-ink)]" aria-valuetext={`${rate} packets per second`} />
            </label>
            <div className="flex items-center gap-3">
              {running ? <button type="button" className="btn min-w-28" onClick={halt}>Stop</button>
                : <button type="button" className="btn btn-primary min-w-28" onClick={() => start()} disabled={!canStart || !pcap}>{state === 'idle' ? 'Start replay' : 'Replay again'}</button>}
              {running && runningRate !== rate ? <button type="button" className="btn btn-sm" onClick={() => start(rate)}>Restart at {rate}/s</button> : null}
            </div>
            <div className="ml-auto flex items-center gap-2 text-[12px] text-mute" aria-live="polite">
              {running ? <span className="flex h-7 items-center gap-2 rounded-full border border-live/40 bg-live-tint px-3"><span aria-hidden className="live-dot size-2 rounded-full bg-live text-live" /><span className="font-medium text-live">Live</span><span className="num text-ink-2">{fmtInt(evRate.current.v)}/s</span></span>
                : state === 'done' && stats.seen ? <span>Replay finished</span> : null}
            </div>
          </div>

          {err ? <p role="alert" className="rounded-lg border border-attack/40 bg-attack-tint px-4 py-2.5 text-[13px] text-attack-ink">{err}</p> : null}

          <div className="grid grid-cols-2 gap-px overflow-hidden rounded-xl border border-rule bg-rule sm:grid-cols-6 xl:grid-cols-5 max-sm:[&>*:last-child]:col-span-2 sm:[&>*]:col-span-2 sm:[&>*:nth-child(n+4)]:col-span-3 xl:[&>*]:col-span-1 xl:[&>*:nth-child(n+4)]:col-span-1">
            <Cell><Spec size="lg" label="Packets judged" value={fmtInt(stats.seen)} note={stats.total ? `of ${fmtInt(stats.total)} in capture` : ' '} /></Cell>
            <Cell><Spec size="lg" label="Chip decisions per second" value={dps ? fmtNum(dps / 1e6, 0) : DASH} unit="M/s" note={clock ? `1 per clock at ${clock} MHz` : ' '} /></Cell>
            <Cell><Spec size="lg" label="Latency per packet" value={fmtNum(latNs, 1)} unit="ns" note={stats.meta?.latency_cycles ? `${stats.meta.latency_cycles} cycles, pipelined` : ' '} /></Cell>
            <Cell><Spec size="lg" label="Bit-exact vs model" value={fmtPct(match, match === 1 ? 0 : 2)} unit="%" tone={match == null ? undefined : match === 1 ? 'benign' : 'attack'} note={stats.seen ? `${fmtInt(stats.seen - stats.matches)} mismatches` : ' '} /></Cell>
            <Cell><Spec size="lg" label="Accuracy vs labels" value={fmtPct(accy)} unit="%" note={stats.labelled ? `${fmtInt(stats.labelled - stats.correct)} misclassified` : stats.seen ? 'capture has no labels' : ' '} /></Cell>
          </div>

          <div>
            <div className="mb-2 flex flex-wrap items-baseline justify-between gap-2 text-[12px] text-mute">
              <span className="anno">Last {STRIP} verdicts, newest right</span>
              <span className="flex items-center gap-4">
                <Key c="bg-benign" t="pass" /><Key c="bg-attack" t="drop (attack)" /><Key c="bg-ink" t="mismatch" />
              </span>
            </div>
            <canvas ref={canvas} className="block h-10 w-full rounded-lg border border-rule bg-sheet" aria-hidden />
          </div>

          <div className="grid gap-8 xl:grid-cols-[minmax(0,1fr)_340px]">
            <Ticker rows={rows} running={running} />
            <PerClass classes={classes} per={stats.per} />
          </div>
        </div>
      )}
    </Sheet>
  )
}

const Cell = ({ children }: { children: React.ReactNode }) => <div className="bg-sheet px-5 py-5">{children}</div>
const Key = ({ c, t }: { c: string; t: string }) => <span className="flex items-center gap-1.5"><span aria-hidden className={`size-2 rounded-full ${c}`} />{t}</span>

function Ticker({ rows, running }: { rows: Row[]; running: boolean }) {
  return (
    <div className="scroll-thin min-w-0 overflow-x-auto rounded-xl border border-rule bg-sheet">
      <table className="w-full min-w-[640px] border-collapse text-[12.5px]">
        <caption className="sr-only">Most recent packets and the chip's verdict</caption>
        <thead>
          <tr className="anno text-left">
            <th scope="col" className="px-3 py-1.5 text-right font-normal">#</th>
            <th scope="col" className="px-2 py-1.5 font-normal">Proto</th>
            <th scope="col" className="px-2 py-1.5 text-right font-normal">Src → dst port</th>
            <th scope="col" className="px-2 py-1.5 font-normal">Flags</th>
            <th scope="col" className="px-2 py-1.5 text-right font-normal">Bytes</th>
            <th scope="col" className="px-2 py-1.5 font-normal">Label</th>
            <th scope="col" className="px-2 py-1.5 font-normal">Chip verdict</th>
            <th scope="col" className="px-3 py-1.5 text-center font-normal">Model</th>
          </tr>
        </thead>
        <tbody className="num">
          {rows.length === 0 ? (
            <tr><td colSpan={8} className="h-[480px] px-3 text-center font-sans text-[14px] text-ink-2">{running ? 'Waiting for the first packet…' : 'Press Start replay. Packets scroll here as the chip judges them.'}</td></tr>
          ) : rows.map((r) => {
            const attack = r.chip !== 'benign'
            return (
              <tr key={r.i} className={`h-[30px] border-t border-rule ${r.label && r.label !== r.chip ? 'bg-hover' : ''}`}>
                <td className="px-3 text-right text-mute">{r.i}</td>
                <td className="px-2">{r.proto}</td>
                <td className="whitespace-nowrap px-2 text-right">{r.sp} → {r.dp}</td>
                <td className="px-2 tracking-[0.08em]">{r.flags}</td>
                <td className="px-2 text-right">{r.len}</td>
                <td className="px-2 font-sans text-ink-2">{r.label ? r.label.replace('_', ' ') : DASH}</td>
                <td className="px-2 font-sans"><Verdict cls={r.chip} attack={attack} /></td>
                <td className="px-3 text-center">
                  {r.match ? <svg viewBox="0 0 12 12" className="inline size-3 text-benign" role="img" aria-label="matches model"><path d="M2 6.5l2.6 2.6L10 3.5" fill="none" stroke="currentColor" strokeWidth="1.8" /></svg>
                    : <span className="font-sans text-[12px] font-semibold text-attack-ink">differs</span>}
                </td>
              </tr>
            )
          })}
          {rows.length > 0 && rows.length < SHOW ? Array.from({ length: SHOW - rows.length }, (_, k) => <tr key={`pad${k}`} className="h-[30px] border-t border-rule" aria-hidden><td colSpan={8} /></tr>) : null}
        </tbody>
      </table>
    </div>
  )
}

function PerClass({ classes, per }: { classes: string[]; per: Stats['per'] }) {
  const max = Math.max(1, ...classes.map((c) => per[c]?.n ?? 0))
  return (
    <div className="flex flex-col gap-3">
      <div className="flex items-baseline justify-between"><span className="anno">By true class</span><span className="num text-[11px] text-mute">caught / seen</span></div>
      <ul className="flex flex-col gap-3.5">
        {classes.map((c, i) => {
          const p = per[c] ?? { n: 0, hit: 0 }
          const attack = i !== 0
          return (
            <li key={c}>
              <div className="flex items-baseline justify-between gap-3 text-[13px]">
                <span className="text-ink">{c.replace('_', ' ')}</span>
                <span className="num text-[12px] text-ink-2">{fmtInt(p.hit)} / {fmtInt(p.n)}<span className="ml-2 inline-block w-12 text-right text-ink">{p.n ? `${fmtPct(p.hit / p.n)}%` : DASH}</span></span>
              </div>
              <div className="relative mt-1.5 h-2 overflow-hidden rounded-full bg-well" aria-hidden>
                <div className={`absolute inset-y-0 left-0 opacity-25 ${attack ? 'bg-attack' : 'bg-benign'}`} style={{ width: `${(p.n / max) * 100}%` }} />
                <div className={`absolute inset-y-0 left-0 ${attack ? 'bg-attack' : 'bg-benign'}`} style={{ width: `${(p.hit / max) * 100}%` }} />
              </div>
            </li>
          )
        })}
      </ul>
      <p className="mt-1 text-[12px] leading-[18px] text-mute">Solid: the chip's verdict matched the capture's label. Pale: packets of that class seen so far.</p>
    </div>
  )
}
