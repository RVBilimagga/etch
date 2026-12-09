import { useEffect, useMemo, useRef, useState } from 'react'
import { api, STATIC, STATIC_MSG, type AgentConstraints, type AgentEvent, type AgentLatest, type Trial } from '../api'
import { type OrbState } from 'thinking-orbs'
import { Pareto } from '../charts'
import { Markdown } from '../markdown'
import { Empty, fmtInt, fmtPct, Orb, Sheet, useFrameBatch } from '../ui'


export default function Agent({ online }: { online: boolean }) {
  const [c, setC] = useState({ area: '70000', clock: '100', recall: '95', iters: '12' })
  const [trace, setTrace] = useState<AgentEvent[]>([])
  const [trials, setTrials] = useState<Trial[]>([])
  const [best, setBest] = useState<number | null>(null)
  const [report, setReport] = useState<string>('')
  const [used, setUsed] = useState<AgentConstraints | null>(null)
  const [phase, setPhase] = useState<'loading' | 'cached' | 'none' | 'running' | 'done' | 'error'>('loading')
  const [err, setErr] = useState<string | null>(null)
  const stop = useRef<(() => void) | null>(null)

  // On load, show the last finished session (runs/agent_latest.json) if the backend has one.
  useEffect(() => {
    let live = true
    api.agentLatest().then(
      (l: AgentLatest | null) => {
        if (!live || stop.current) return
        if (!l) return setPhase('none')
        setTrace(withTrials(l.trace ?? [], l.trials ?? [])); setTrials(l.trials ?? []); setReport(l.report ?? ''); setBest(bestN(l.best)); setUsed(l.constraints ?? null); setPhase('cached')
        const k = l.constraints
        if (k) setC((p) => ({ ...p, area: String(k.max_area_um2), clock: String(k.min_clock_mhz), recall: String(Math.round(k.min_attack_recall * 100)), iters: String(Math.max(1, l.trials?.length ?? 8)) }))
      },
      () => live && setPhase((p) => (p === 'loading' ? 'none' : p)),
    )
    return () => { live = false }
  }, [online])
  useEffect(() => () => stop.current?.(), [])

  const push = useFrameBatch<AgentEvent>((batch) => {
    setTrace((t) => [...t, ...batch])
    const tr = batch.filter((e): e is Extract<AgentEvent, { type: 'trial' }> => e.type === 'trial')
    if (tr.length) setTrials((t) => [...t, ...tr])
    for (const e of batch) {
      if (e.type === 'done') { setReport(e.report); setBest(bestN(e.best)); setPhase('done') }
      if (e.type === 'error') { setErr(e.msg); setPhase('error') }
    }
  })

  const parsed = useMemo(() => {
    const area = Number(c.area); const clock = Number(c.clock); const recall = Number(c.recall) / 100; const iters = Number(c.iters)
    const errors = {
      area: area >= 1000 ? '' : 'At least 1,000 µm².',
      clock: clock >= 10 && clock <= 1000 ? '' : '10–1000 MHz.',
      recall: recall > 0 && recall <= 1 ? '' : '1–100 %.',
      iters: Number.isInteger(iters) && iters >= 1 && iters <= 50 ? '' : '1–50.',
    }
    return { ok: !Object.values(errors).some(Boolean), errors, body: { constraints: { max_area_um2: area, min_clock_mhz: clock, min_attack_recall: recall }, iterations: iters } }
  }, [c])

  async function run() {
    if (!parsed.ok) return
    stop.current?.()
    setTrace([]); setTrials([]); setReport(''); setBest(null); setErr(null); setUsed(parsed.body.constraints); setPhase('running')
    try {
      const { session_id } = await api.agent(parsed.body)
      stop.current = api.agentStream(session_id, push, (e) => { if (e) { setErr(e); setPhase((p) => (p === 'done' ? p : 'error')) } })
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e)); setPhase('error')
    }
  }

  const running = phase === 'running'
  const orb = orbFor(phase, trace[trace.length - 1])
  const feasible = trials.filter((t) => t.feasible).length
  const chosen = trials.find((t) => t.n === best)
  const base = trials[0]

  return (
    <Sheet id="agent" kicker="Co-design" title="An agent that trades accuracy for area" anno="POST /api/agent · WS /ws/agent/{sid}"
      lede="Give it a budget. It retrains, recompiles and resynthesises, reads the real area and timing reports, and keeps the best design that fits. It only quotes numbers its tools returned."
      actions={phase === 'cached' ? <span className="text-[12px] text-mute">Showing the last finished session</span> : null}>
      <div className="grid gap-8 xl:grid-cols-[300px_minmax(0,1fr)]">
        <div className="flex flex-col gap-6">
          <AgentCard running={running} phase={phase} orb={orb} />
          <form className="flex flex-col gap-3" onSubmit={(e) => { e.preventDefault(); void run() }} noValidate>
            <fieldset className="flex flex-col gap-3" disabled={running}>
              <legend className="anno mb-1.5">Constraints</legend>
              <F id="a-area" label="Max cell area" unit="µm²" v={c.area} on={(v) => setC({ ...c, area: v })} err={parsed.errors.area} />
              <F id="a-clock" label="Min clock" unit="MHz" v={c.clock} on={(v) => setC({ ...c, clock: v })} err={parsed.errors.clock} />
              <F id="a-recall" label="Min attack recall" unit="%" v={c.recall} on={(v) => setC({ ...c, recall: v })} err={parsed.errors.recall} />
              <F id="a-iters" label="Designs to try" unit="trials" v={c.iters} on={(v) => setC({ ...c, iters: v })} err={parsed.errors.iters} />
            </fieldset>
            <button type="submit" className="btn btn-primary btn-lg mt-2" disabled={!parsed.ok || running || !online}>
              {running ? 'Searching…' : 'Run the agent'}
            </button>
            {!online ? <p className="text-[12px] text-mute">{STATIC ? STATIC_MSG : 'The agent needs the backend, which is offline.'}</p> : null}
          </form>
          {trials.length ? (
            <dl className="grid grid-cols-2 gap-px overflow-hidden rounded-xl border border-rule bg-rule">
              <S k="Designs built" v={fmtInt(trials.length)} />
              <S k="Meet constraints" v={fmtInt(feasible)} />
              {chosen && base && chosen !== base ? (
                <>
                  <S k="Area vs first" v={`${chosen.metrics.area_um2 <= base.metrics.area_um2 ? '−' : '+'}${fmtPct(Math.abs(1 - chosen.metrics.area_um2 / base.metrics.area_um2), 0)}`} u="%" />
                  <S k="F1 vs first" v={`${chosen.metrics.macro_f1 >= base.metrics.macro_f1 ? '+' : '−'}${(Math.abs(chosen.metrics.macro_f1 - base.metrics.macro_f1) * 100).toFixed(1)}`} u="pt" />
                </>
              ) : null}
            </dl>
          ) : null}
        </div>

        <div className="flex min-w-0 flex-col gap-6">
          {err ? <p role="alert" className="rounded-lg border border-attack/40 bg-attack-tint px-4 py-2.5 text-[13px] text-attack-ink">{err}</p> : null}
          {phase === 'none' && !trials.length ? <Empty>No agent session has finished yet. Set a budget and run the agent to see its search here.</Empty>
            : phase === 'loading' ? <Empty>Loading the last session…</Empty> : (
              <div className="grid gap-8 lg:grid-cols-[minmax(0,1.3fr)_minmax(300px,1fr)]">
                <div className="min-w-0">
                  <div className="mb-3 flex flex-wrap items-baseline justify-between gap-2 text-[13px]">
                    <span className="text-[15px] font-semibold tracking-[-0.01em]">Accuracy against area</span>
                    <span className="text-[12px] text-mute">{used ? `budget ${fmtInt(used.max_area_um2)} µm², ≥ ${used.min_clock_mhz} MHz, recall ≥ ${fmtPct(used.min_attack_recall, 0)}%` : ''}</span>
                  </div>
                  {trials.length ? <Pareto trials={trials} best={best} constraints={used} /> : <Empty className="h-[380px]">The first trial lands here in a few seconds.</Empty>}
                </div>
                <Trace events={trace} running={running} orb={orb} />
              </div>
            )}
          {report ? <Report src={report} /> : null}
        </div>
      </div>
    </Sheet>
  )
}

/** A cached trace may hold only thoughts and tool calls; slot each measured trial in after its last tool call. */
function withTrials(trace: AgentEvent[], trials: Trial[]): AgentEvent[] {
  if (trace.some((e) => e.type === 'trial') || !trials.length) return trace
  const lastIdx = new Map<string, number>()
  trace.forEach((e, i) => {
    const rid = e.type === 'tool' && e.args && typeof e.args === 'object' ? (e.args as { run_id?: unknown }).run_id : undefined
    if (typeof rid === 'string') lastIdx.set(rid, i)
  })
  const after = new Map<number, Trial[]>()
  const tail: Trial[] = []
  for (const t of trials) {
    const i = t.run_id != null ? lastIdx.get(t.run_id) : undefined
    if (i == null) tail.push(t)
    else after.set(i, [...(after.get(i) ?? []), t])
  }
  return [...trace.flatMap((e, i) => [e, ...(after.get(i) ?? []).map((t) => ({ type: 'trial' as const, ...t }))]), ...tail.map((t) => ({ type: 'trial' as const, ...t }))]
}

const bestN = (b: unknown) => (b && typeof b === 'object' && typeof (b as { n?: unknown }).n === 'number' ? (b as { n: number }).n : null)

function F({ id, label, unit, v, on, err }: { id: string; label: string; unit: string; v: string; on: (v: string) => void; err: string }) {
  return (
    <div>
      <label htmlFor={id} className="text-[13px] font-medium">{label}</label>
      <div className="mt-1.5 flex items-center">
        <input id={id} className="field w-full" inputMode="decimal" value={v} onChange={(e) => on(e.target.value)} aria-invalid={!!err} aria-describedby={err ? `${id}-e` : undefined} />
        <span className="num w-14 shrink-0 pl-2 text-[12px] text-mute">{unit}</span>
      </div>
      {err ? <p id={`${id}-e`} className="mt-1 text-[12px] text-attack-ink">{err}</p> : null}
    </div>
  )
}

function S({ k, v, u }: { k: string; v: string; u?: string }) {
  return <div className="bg-sheet px-4 py-4"><dt className="anno">{k}</dt><dd className="stat mt-2 text-[24px] leading-7">{v}{u ? <span className="num ml-1 text-[11px] font-normal tracking-normal text-mute">{u}</span> : null}</dd></div>
}

/** Orb state follows the latest event: reasoning, building, reading reports, weighing trials. Idle breathes. */
function orbFor(phase: string, last: AgentEvent | undefined): { state: OrbState; label: string } {
  if (phase !== 'running') return { state: 'breathing', label: phase === 'error' ? 'Agent stopped' : 'Agent idle' }
  if (!last) return { state: 'working', label: 'Starting the search' }
  if (last.type === 'thought') return { state: 'solving', label: 'Reasoning about the next design' }
  if (last.type === 'tool') {
    if (/train|compile|synth|etch|build|run/i.test(last.name)) return { state: 'shaping', label: `Building: ${last.name}` }
    if (/read|get|report|search|list|load/i.test(last.name)) return { state: 'searching', label: `Reading: ${last.name}` }
    return { state: 'connecting', label: `Calling ${last.name}` }
  }
  if (last.type === 'trial') return { state: 'weaving', label: `Weighing trial ${last.n}` }
  return { state: 'composing', label: 'Writing the report' }
}

function AgentCard({ running, phase, orb }: { running: boolean; phase: string; orb: { state: OrbState; label: string } }) {
  return (
    <div className={`flex items-center gap-4 rounded-xl border px-4 py-4 transition-colors duration-300 ${running ? 'border-live/40 bg-live-tint' : 'border-rule bg-sheet'}`}>
      <Orb state={orb.state} size={64} aria-label={orb.label} className="shrink-0" />
      <div className="min-w-0">
        <div className="text-[15px] font-semibold">ETCH co-design agent</div>
        <div className={`mt-0.5 truncate text-[13px] ${running ? 'text-live' : 'text-mute'}`} aria-live="polite">
          {running ? orb.label : phase === 'cached' || phase === 'done' ? 'Idle. Last search finished.' : phase === 'error' ? 'Stopped.' : 'Idle. Set a budget to start.'}
        </div>
      </div>
    </div>
  )
}

function Trace({ events, running, orb }: { events: AgentEvent[]; running: boolean; orb: { state: OrbState; label: string } }) {
  const box = useRef<HTMLOListElement>(null)
  useEffect(() => {
    const el = box.current
    if (el && running) el.scrollTop = el.scrollHeight
  }, [events, running])
  let lastThought = -1
  events.forEach((e, i) => { if (e.type === 'thought') lastThought = i })
  return (
    <div className="flex min-w-0 flex-col">
      <div className="mb-3 flex items-baseline justify-between text-[13px]">
        <span className="text-[15px] font-semibold tracking-[-0.01em]">Reasoning trace</span>
        <span className="num text-[12px] text-mute">{events.length} events</span>
      </div>
      <ol ref={box} className="scroll-thin flex h-[400px] flex-col overflow-auto rounded-xl border border-rule bg-sheet py-1" aria-label="Agent reasoning trace" aria-live="off" tabIndex={0}>
        {events.map((e, i) => <TraceItem key={i} e={e} live={running && i === lastThought} orb={orb.state} enter={running} />)}
        {running ? <li className="flex items-center gap-3 px-4 py-2.5 text-[12px] text-live"><Orb state={orb.state} size={20} aria-label={orb.label} />{orb.label}</li> : null}
      </ol>
    </div>
  )
}

function TraceItem({ e, live, orb, enter }: { e: AgentEvent; live: boolean; orb: OrbState; enter: boolean }) {
  // only events that arrive on a live stream get the small enter; a loaded session renders at rest
  const rise = enter ? 'rise ' : ''
  if (e.type === 'thought')
    return (
      <li className={`${rise}flex gap-3 px-4 pb-2 pt-3 text-[13px] leading-[20px] text-ink`}>
        <Orb state={live ? orb : 'breathing'} size={20} paused={!live} aria-label="Agent" className="mt-px shrink-0" />
        <span className="min-w-0">{e.text}</span>
      </li>
    )
  if (e.type === 'tool')
    return (
      <li className={`${rise}ml-[25px] border-l border-rule py-1 pl-[18px] pr-4 font-mono text-[11.5px] leading-[17px] text-mute`}>
        <span className="text-code-num">{e.name}</span>({short(e.args)})
      </li>
    )
  if (e.type === 'trial')
    return (
      <li className={`${rise}mx-3 my-1.5 flex flex-wrap items-baseline gap-x-3 gap-y-1 rounded-lg border border-rule bg-paper px-3 py-2 text-[12px]`}>
        <span className="font-medium">Trial {e.n}</span>
        <span className="num text-ink-2">F1 {fmtPct(e.metrics.macro_f1)}%</span>
        <span className="num text-ink-2">{fmtInt(e.metrics.area_um2)} µm²</span>
        <span className="num text-ink-2">{e.metrics.fmax_mhz} MHz</span>
        <span className={`ml-auto text-[11px] font-medium ${e.feasible ? 'text-benign' : 'text-mute'}`}>{e.feasible ? (e.pareto ? 'fits, on front' : 'fits') : e.violations?.length ? `misses ${e.violations.join(', ')}` : 'misses a constraint'}</span>
      </li>
    )
  if (e.type === 'done') return <li className="px-4 py-2.5 text-[12px] font-medium text-benign">Search finished</li>
  return <li className="px-4 py-2.5 text-[12px] text-attack-ink">{e.msg}</li>
}
/** Compact tool args: {hidden:[48,24,16], fan_in:[5,6,6,6]} -> hidden=48/24/16 fan_in=5/6/6/6 */
function short(a: unknown) {
  const s = a && typeof a === 'object' && !Array.isArray(a)
    ? Object.entries(a as Record<string, unknown>).map(([k, v]) => `${k}=${Array.isArray(v) ? v.join('/') : typeof v === 'object' ? JSON.stringify(v) : String(v)}`).join(' ')
    : typeof a === 'string' ? a : JSON.stringify(a)
  return s && s.length > 90 ? s.slice(0, 88) + '…' : s
}

/** The agent's markdown report. Long reports open as a preview with a toggle, so the section stays scannable. */
function Report({ src }: { src: string }) {
  const [open, setOpen] = useState(false)
  const n = src.split(/\n/).length
  const long = n > 24
  return (
    <article className="relative max-w-[820px] rounded-xl border border-rule bg-sheet px-6 pt-6 md:px-8" aria-label="Agent report">
      <div className="flex items-baseline justify-between gap-4">
        <p className="anno">Report</p>
      </div>
      <div id="agent-report" className={`mt-4 ${long && !open ? 'max-h-[420px] overflow-hidden [mask-image:linear-gradient(to_bottom,#000_70%,transparent)]' : ''}`}>
        <Markdown src={src} />
      </div>
      <div className={long ? 'flex justify-center pb-5 pt-3' : 'pb-6'}>
        {long ? (
          <button type="button" className="btn btn-sm" aria-expanded={open} aria-controls="agent-report" onClick={() => setOpen((o) => !o)}>
            {open ? 'Show less' : 'Read the full report'}
          </button>
        ) : null}
      </div>
    </article>
  )
}
