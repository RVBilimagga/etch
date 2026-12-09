import { useEffect, useMemo, useRef, useState } from 'react'
import { api, STATIC, STATIC_MSG, type EtchEvent, type RunConfig } from '../api'
import { type OrbState } from 'thinking-orbs'
import { fmtInt, fmtNum, fmtPct, fmtSecs, Orb, Sheet, useFrameBatch } from '../ui'

const STAGES = [
  { key: 'train', label: 'Train', what: 'QAT, 2-bit sparse' },
  { key: 'compile', label: 'Compile', what: 'neurons → truth tables' },
  { key: 'verify_rtl', label: 'Verify RTL', what: 'Icarus vs PyTorch' },
  { key: 'synth', label: 'Synthesise', what: 'Yosys + ABC, SKY130' },
  { key: 'verify_gate', label: 'Verify gates', what: 'netlist vs PyTorch' },
  { key: 'layout', label: 'Layout', what: 'placement preview' },
  { key: 'openlane', label: 'OpenLane', what: 'route, STA, GDS' },
] as const
type Key = (typeof STAGES)[number]['key']
type Status = 'idle' | 'running' | 'done' | 'skipped' | 'error'
interface StageState { status: Status; t0?: number; ms?: number; result?: Record<string, unknown> }
type Stages = Record<Key, StageState>

const fresh = (): Stages => Object.fromEntries(STAGES.map((s) => [s.key, { status: 'idle' }])) as Stages

const PRESETS: { name: string; cfg: Form }[] = [
  { name: 'Baseline', cfg: { hidden: '64, 32, 16', fan_in: '6, 6, 6, 6', bits: '2, 2, 2', out_bits: '3', epochs: '30', clock_mhz: '100' } },
  { name: 'Lean', cfg: { hidden: '48, 24, 16', fan_in: '5, 6, 6, 6', bits: '2, 2, 2', out_bits: '3', epochs: '30', clock_mhz: '100' } },
  { name: 'Tiny, fast demo', cfg: { hidden: '32, 16', fan_in: '6, 6, 6', bits: '2, 2', out_bits: '3', epochs: '8', clock_mhz: '100' } },
]

interface Form { hidden: string; fan_in: string; bits: string; out_bits: string; epochs: string; clock_mhz: string }
const list = (s: string) => s.split(/[\s,]+/).filter(Boolean).map(Number)

function validate(f: Form): { cfg?: Partial<RunConfig>; errors: Partial<Record<keyof Form, string>>; layers: { f: number; b: number; ok: boolean }[] } {
  const errors: Partial<Record<keyof Form, string>> = {}
  const hidden = list(f.hidden)
  const fan = list(f.fan_in)
  const bits = list(f.bits)
  const outBits = Number(f.out_bits)
  const epochs = Number(f.epochs)
  const clock = Number(f.clock_mhz)
  const int = (a: number[], lo: number, hi: number) => a.length > 0 && a.every((x) => Number.isInteger(x) && x >= lo && x <= hi)
  if (!int(hidden, 1, 512) || hidden.length > 6) errors.hidden = 'One to six layer sizes, 1–512 each.'
  if (!int(fan, 1, 12)) errors.fan_in = 'Whole numbers, 1–12.'
  else if (!errors.hidden && fan.length !== hidden.length + 1) errors.fan_in = `Needs ${hidden.length + 1} values: one per hidden layer plus the output layer.`
  if (!int(bits, 1, 4)) errors.bits = 'Whole numbers, 1–4.'
  else if (!errors.hidden && bits.length !== hidden.length) errors.bits = `Needs ${hidden.length} values, one per hidden layer.`
  if (!int([outBits], 1, 4)) errors.out_bits = '1–4.'
  if (!int([epochs], 1, 500)) errors.epochs = '1–500.'
  if (!(clock >= 10 && clock <= 1000)) errors.clock_mhz = '10–1000 MHz.'
  // fan_in × in_bits ≤ 12 per layer (truth table ≤ 4,096 rows). Layer 0 sees 1-bit features.
  const inBits = [1, ...bits]
  const layers = fan.map((fi, i) => ({ f: fi, b: inBits[i] ?? NaN, ok: fi * (inBits[i] ?? 0) <= 12 }))
  if (!errors.fan_in && !errors.bits && layers.some((l) => !l.ok)) errors.fan_in = 'Fan-in × input bits must stay at or below 12 on every layer.'
  const ok = Object.keys(errors).length === 0
  return { errors, layers, cfg: ok ? { hidden, fan_in: fan, bits, out_bits: outBits, epochs, clock_mhz: clock } : undefined }
}

export default function EtchConsole({ online, onDone }: { online: boolean; onDone: (runId: string) => void }) {
  const [form, setForm] = useState<Form>(PRESETS[0].cfg)
  const v = useMemo(() => validate(form), [form])
  const [stages, setStages] = useState<Stages>(fresh)
  const [lines, setLines] = useState<{ stage?: string; msg: string; kind?: 'err' | 'ok' }[]>([])
  const [runId, setRunId] = useState<string | null>(null)
  const [phase, setPhase] = useState<'idle' | 'starting' | 'running' | 'done' | 'error'>('idle')
  const [err, setErr] = useState<string | null>(null)
  const stop = useRef<(() => void) | null>(null)
  const t0 = useRef(0)
  const [, tick] = useState(0)

  useEffect(() => () => stop.current?.(), [])
  // re-render running timers 10×/s while a build is in flight
  useEffect(() => {
    if (phase !== 'running') return
    const id = setInterval(() => tick((n) => n + 1), 100)
    return () => clearInterval(id)
  }, [phase])

  const push = useFrameBatch<EtchEvent>((batch) => {
    const now = performance.now()
    setStages((prev) => {
      const next = { ...prev }
      for (const e of batch) {
        if (e.type !== 'stage') continue
        const key = stageKey(e.stage, e.step, next)
        if (!key) continue
        const cur = next[key]
        if (e.status === 'start') next[key] = { status: 'running', t0: now }
        else next[key] = { status: e.status === 'done' ? 'done' : e.status, t0: cur.t0, ms: cur.t0 ? now - cur.t0 : undefined, result: e.result }
      }
      return next
    })
    const add: { stage?: string; msg: string; kind?: 'err' | 'ok' }[] = []
    for (const e of batch) {
      if (e.type === 'log') add.push({ stage: e.stage, msg: e.msg })
      else if (e.type === 'error') add.push({ msg: e.msg, kind: 'err' })
      else if (e.type === 'stage' && e.status === 'error') add.push({ stage: e.stage, msg: String(e.result?.error ?? `${e.stage} failed`), kind: 'err' })
      else if (e.type === 'done') add.push({ msg: `run ${e.run_id} complete in ${fmtSecs(now - t0.current)}`, kind: 'ok' })
    }
    if (add.length) setLines((l) => (l.length + add.length > 2000 ? [...l, ...add].slice(-2000) : [...l, ...add]))
    for (const e of batch) {
      if (e.type === 'done') { setPhase('done'); onDone(e.run_id) }
      if (e.type === 'error') { setPhase('error'); setErr(e.msg) }
    }
  })

  async function start() {
    if (!v.cfg) return
    stop.current?.()
    setStages(fresh()); setLines([]); setErr(null); setPhase('starting')
    try {
      const { run_id } = await api.etch(v.cfg)
      setRunId(run_id); setPhase('running'); t0.current = performance.now()
      setLines([{ msg: `POST /api/etch → run ${run_id}` }])
      stop.current = api.etchStream(run_id, push, (e) => {
        if (e) { setPhase((p) => (p === 'done' ? p : 'error')); setErr((x) => x ?? e) }
      })
    } catch (e) {
      setPhase('error'); setErr(e instanceof Error ? e.message : String(e))
    }
  }

  const busy = phase === 'starting' || phase === 'running'
  const set = (k: keyof Form) => (e: React.ChangeEvent<HTMLInputElement>) => setForm((f) => ({ ...f, [k]: e.target.value }))

  return (
    <Sheet id="etch" kicker="Build" title="Etch it" anno="POST /api/etch · WS /ws/etch/{id}"
      lede="Pick a network shape, press Etch, and watch it become a gate-level netlist. Every number below comes from the tool that produced it.">
      <div className="grid gap-10 xl:grid-cols-[340px_minmax(0,1fr)]">
        <form className="flex flex-col gap-4" onSubmit={(e) => { e.preventDefault(); void start() }} noValidate>
          <fieldset className="flex flex-wrap gap-2" disabled={busy}>
            <legend className="anno mb-2.5">Start from</legend>
            {PRESETS.map((p) => (
              <button key={p.name} type="button" className="btn btn-sm" onClick={() => setForm(p.cfg)} aria-pressed={JSON.stringify(p.cfg) === JSON.stringify(form)}>{p.name}</button>
            ))}
          </fieldset>
          <fieldset className="grid grid-cols-2 gap-x-3 gap-y-3" disabled={busy}>
            <Field label="Hidden layer sizes" hint="neurons per layer" k="hidden" form={form} set={set} err={v.errors.hidden} wide />
            <Field label="Fan-in per layer" hint="inputs per neuron, incl. output" k="fan_in" form={form} set={set} err={v.errors.fan_in} wide />
            <Field label="Activation bits" hint="per hidden layer" k="bits" form={form} set={set} err={v.errors.bits} wide />
            <Field label="Output bits" k="out_bits" form={form} set={set} err={v.errors.out_bits} num />
            <Field label="Epochs" k="epochs" form={form} set={set} err={v.errors.epochs} num />
            <Field label="Target clock" hint="MHz" k="clock_mhz" form={form} set={set} err={v.errors.clock_mhz} num />
          </fieldset>
          <TableBudget layers={v.layers} />
          <button type="submit" className={`btn btn-primary btn-lg w-full ${busy ? 'disabled:cursor-progress disabled:opacity-100' : ''}`} disabled={!v.cfg || busy || !online}>
            {busy ? 'Etching…' : 'Etch'}
          </button>
          {!online ? <p className="text-[12px] text-mute">{STATIC ? STATIC_MSG : 'Etch needs the backend. It is offline right now.'}</p> : null}
        </form>

        <div className="flex min-w-0 flex-col gap-5">
          <Pipeline stages={stages} />
          {err ? <p role="alert" className="rounded-lg border border-attack/40 bg-attack-tint px-4 py-2.5 text-[13px] text-attack-ink">{err}</p> : null}
          <Log lines={lines} runId={runId} phase={phase} orb={orbFor(stages, busy)} cfg={v.cfg} />
        </div>
      </div>
    </Sheet>
  )
}

/** 'verify' arrives twice: the backend tags it with step rtl|gate; without a tag, order decides. */
function stageKey(stage: string, step: string | undefined, s: Stages): Key | null {
  if (stage === 'verify') return step === 'gate' ? 'verify_gate' : step === 'rtl' ? 'verify_rtl' : s.synth.status === 'idle' ? 'verify_rtl' : 'verify_gate'
  if (stage === 'verify_rtl' || stage === 'sim_rtl') return 'verify_rtl'
  if (stage === 'verify_gate' || stage === 'sim_gate') return 'verify_gate'
  return (STAGES.find((x) => x.key === stage)?.key ?? null) as Key | null
}

function Field({ label, hint, k, form, set, err, wide, num }: {
  label: string; hint?: string; k: keyof Form; form: Form; set: (k: keyof Form) => (e: React.ChangeEvent<HTMLInputElement>) => void; err?: string; wide?: boolean; num?: boolean
}) {
  const id = `f-${k}`
  return (
    <div className={wide ? 'col-span-2' : num ? 'col-span-1' : ''}>
      <label htmlFor={id} className="flex items-baseline justify-between gap-2 text-[13px] font-medium text-ink">
        {label}{hint ? <span className="text-[12px] text-mute">{hint}</span> : null}
      </label>
      <input id={id} className="field mt-1.5 w-full" value={form[k]} onChange={set(k)} inputMode={num ? 'numeric' : 'text'} spellCheck={false} autoComplete="off"
        aria-invalid={!!err} aria-describedby={err ? `${id}-e` : undefined} />
      {err ? <p id={`${id}-e`} className="mt-1 text-[12px] text-attack-ink">{err}</p> : null}
    </div>
  )
}

/** Live readout of the one number that matters: rows per neuron = 2^(fan-in × bits), capped at 4,096. */
function TableBudget({ layers }: { layers: { f: number; b: number; ok: boolean }[] }) {
  if (!layers.length || layers.some((l) => !isFinite(l.f * l.b))) return null
  return (
    <div className="rounded-xl border border-rule bg-sheet px-4 py-3.5">
      <div className="flex items-baseline justify-between"><span className="anno">Truth-table rows per neuron</span><span className="num text-[11px] text-mute">limit 4,096</span></div>
      <ul className="mt-2 flex flex-col gap-1.5">
        {layers.map((l, i) => {
          const bitsN = l.f * l.b
          return (
            <li key={i} className="grid grid-cols-[52px_1fr_auto] items-center gap-3 text-[12px]">
              <span className="text-ink-2">{i === layers.length - 1 ? 'output' : `layer ${i}`}</span>
              <span className="relative h-1.5 overflow-hidden rounded-full bg-well">
                <span className={`absolute inset-y-0 left-0 rounded-full transition-[width] duration-300 ${l.ok ? 'bg-ink' : 'bg-attack'}`} style={{ width: `${Math.min(100, (bitsN / 12) * 100)}%` }} />
              </span>
              <span className={`num whitespace-nowrap text-right ${l.ok ? "text-ink" : "text-attack-ink"}`}>{bitsN <= 20 ? fmtInt(2 ** bitsN) : <>2<sup>{bitsN}</sup></>} rows</span>
            </li>
          )
        })}
      </ul>
    </div>
  )
}

function Pipeline({ stages }: { stages: Stages }) {
  return (
    <ol className="grid grid-cols-2 gap-px overflow-hidden rounded-xl border border-rule bg-rule sm:grid-cols-4 lg:grid-cols-7" aria-label="Build pipeline">
      {STAGES.map((s, i) => {
        const st = stages[s.key]
        const ms = st.status === 'running' && st.t0 ? performance.now() - st.t0 : st.ms
        return (
          <li key={s.key} className={`relative flex min-h-[140px] flex-col gap-2 p-3 transition-colors duration-300 ${st.status === 'idle' ? 'bg-paper' : st.status === 'skipped' ? 'bg-paper' : st.status === 'running' ? 'bg-live-tint' : 'bg-sheet'}`}
            aria-label={`${s.label}: ${st.status}`}>
            {st.status === 'running' ? <span aria-hidden className="progress-stripes absolute inset-x-0 top-0 h-0.5" /> : null}
            {st.status === 'done' ? <span aria-hidden className="absolute inset-x-0 top-0 h-0.5 bg-ink" /> : null}
            {st.status === 'error' ? <span aria-hidden className="absolute inset-x-0 top-0 h-0.5 bg-attack" /> : null}
            {i < STAGES.length - 1 ? (
              <svg aria-hidden viewBox="0 0 8 10" className="absolute -right-[5px] top-1/2 z-10 hidden h-2.5 w-2 -translate-y-1/2 text-rule-3 lg:block"><path d="M0 0l8 5-8 5z" fill="currentColor" /></svg>
            ) : null}
            <div className="flex items-baseline justify-between gap-2">
              <span className="num text-[11px] text-mute">{String(i + 1).padStart(2, '0')}</span>
              <StatusMark s={st.status} />
            </div>
            <div>
              <div className={`text-[14px] font-medium ${st.status === 'idle' ? 'text-ink-2' : 'text-ink'}`}>{s.label}</div>
              <div className="text-[12px] leading-4 text-mute">{s.what}</div>
            </div>
            <div className="mt-auto flex flex-col gap-1">
              {resultChips(s.key, st).map(([k, val]) => (
                <div key={k} className="flex flex-wrap items-baseline justify-between gap-x-2 text-[12px]">
                  <span className="text-mute">{k}</span><span className="num text-ink">{val}</span>
                </div>
              ))}
              {st.status === 'skipped' && (st.result?.note ?? st.result?.reason) ? <p className="line-clamp-3 text-[11px] leading-4 text-ink-2" title={String(st.result?.note ?? st.result?.reason)}>{String(st.result?.note ?? st.result?.reason)}</p> : null}
              <div className="num text-[11px] text-mute">{ms != null ? fmtSecs(ms) : ''}</div>
            </div>
          </li>
        )
      })}
      <li aria-hidden className="hidden bg-paper sm:block lg:hidden" />
    </ol>
  )
}

function StatusMark({ s }: { s: Status }) {
  const map: Record<Status, [string, string]> = {
    idle: ['waiting', 'text-mute'], running: ['running', 'text-live'], done: ['done', 'text-benign'], skipped: ['skipped', 'text-mute'], error: ['failed', 'text-attack-ink'],
  }
  const [label, c] = map[s]
  return <span className={`flex items-center gap-1.5 text-[11px] font-medium ${c}`}>
    {s === 'running' ? <span aria-hidden className="live-dot size-1.5 rounded-full bg-live text-live" /> : null}
    {s === 'done' ? <svg aria-hidden viewBox="0 0 10 10" className="size-2.5"><path d="M1.5 5.5l2.2 2.2L8.5 2.5" fill="none" stroke="currentColor" strokeWidth="1.6" /></svg> : null}
    {label}
  </span>
}

function resultChips(key: Key, st: StageState): [string, string][] {
  const r = st.result
  if (!r) return []
  const n = (k: string) => (typeof r[k] === 'number' ? (r[k] as number) : undefined)
  switch (key) {
    case 'train': return [['macro-F1', fmtPct(n('macro_f1')) + ' %'], ['accuracy', fmtPct(n('accuracy')) + ' %']]
    case 'compile': return [['neurons', fmtInt(n('neurons'))], ['rows', fmtInt(n('table_rows_total'))]]
    case 'verify_rtl':
    case 'verify_gate': return [['match', fmtPct(n('match_rate'), n('match_rate') === 1 ? 0 : 2) + ' %'], ['vectors', fmtInt(n('n'))]]
    case 'synth': return [['cells', fmtInt(n('cells'))], ['area µm²', fmtInt(n('area_um2'))], ['fmax', `${fmtInt(n('fmax_mhz'))} MHz`]]
    case 'layout': {
      const d = (r.die_um as number[] | undefined) ?? (n('die_w_um') != null ? [n('die_w_um')!, n('die_h_um') ?? 0] : undefined)
      const u = n('utilisation') ?? n('utilization')
      return [...(d ? [['die µm', `${fmtInt(d[0])}×${fmtInt(d[1])}`] as [string, string]] : []), ...(u != null ? [['util', `${fmtPct(u, 0)} %`] as [string, string]] : [])]
    }
    case 'openlane': return n('wns_ns') != null ? [['WNS', `${fmtNum(n('wns_ns'), 2)} ns`]] : []
  }
}

/** Orb state follows the stage in flight: training reasons, compile weaves tables, synth/layout shape cells. */
function orbFor(st: Stages, busy: boolean): { state: OrbState; label: string } | null {
  if (!busy) return null
  const cur = STAGES.find((s) => st[s.key].status === 'running')
  if (!cur) return { state: 'working', label: 'Starting the build' }
  const map: Record<Key, OrbState> = { train: 'solving', compile: 'weaving', verify_rtl: 'searching', synth: 'shaping', verify_gate: 'searching', layout: 'shaping', openlane: 'connecting' }
  return { state: map[cur.key], label: `${cur.label}: ${cur.what}` }
}

function Log({ lines, runId, phase, orb, cfg }: { lines: { stage?: string; msg: string; kind?: 'err' | 'ok' }[]; runId: string | null; phase: string; orb: { state: OrbState; label: string } | null; cfg?: Partial<RunConfig> }) {
  const box = useRef<HTMLDivElement>(null)
  const stick = useRef(true)
  useEffect(() => {
    const el = box.current
    if (el && stick.current) el.scrollTop = el.scrollHeight
  }, [lines])
  return (
    <div className="flex flex-col overflow-hidden rounded-xl border border-rule bg-sheet xl:flex-1">
      <div className="flex h-10 shrink-0 items-center justify-between gap-3 border-b border-rule px-4">
        <span className="flex min-w-0 items-center gap-2.5">
          <span aria-hidden className="flex gap-1.5"><span className="size-2.5 rounded-full bg-rule-2" /><span className="size-2.5 rounded-full bg-rule-2" /><span className="size-2.5 rounded-full bg-rule-2" /></span>
          <span className="num truncate pl-1 text-[12px] text-mute">{runId ? `runs/${runId}/` : 'build log'}</span>
        </span>
        <span className="flex items-center gap-2 text-[12px]" aria-live="polite">
          {orb ? <><Orb state={orb.state} size={20} aria-label={orb.label} /><span className="hidden text-ink-2 sm:inline">{orb.label}</span></>
            : <span className="num text-mute">{lines.length ? `${fmtInt(lines.length)} lines` : phase === 'idle' ? 'idle' : ''}</span>}
        </span>
      </div>
      <div ref={box} onScroll={(e) => { const el = e.currentTarget; stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24 }}
        className="scroll-thin h-[320px] overflow-auto px-4 py-3 font-mono xl:h-0 xl:min-h-[320px] xl:flex-1 text-[12px] leading-[20px] text-ink-2" role="log" aria-live="off" aria-label="Build log" tabIndex={0}>
        {lines.length === 0 ? <LogIdle cfg={cfg} /> : null}
        {lines.map((l, i) => (
          <div key={i} className={`whitespace-pre-wrap break-words ${l.kind === 'err' ? 'text-attack-ink' : l.kind === 'ok' ? 'text-benign' : ''}`}>
            {l.stage ? <span className="text-mute">{l.stage.padEnd(9)}</span> : null}{l.msg}
          </div>
        ))}
      </div>
    </div>
  )
}

/** Before the first build: show exactly what Etch will send and what will stream back, instead of an empty box. */
function LogIdle({ cfg }: { cfg?: Partial<RunConfig> }) {
  const body = cfg
    ? Object.entries(cfg).map(([k, v]) => `"${k}": ${Array.isArray(v) ? `[${v.join(', ')}]` : v}`)
    : null
  return (
    <div className="flex h-full flex-col">
      <div><span className="text-live">POST</span> <span className="text-ink">/api/etch</span></div>
      {body ? (
        <div className="text-ink-2">{'{'}{body.map((l, i) => <div key={l} className="pl-4">{l}{i < body.length - 1 ? ',' : ''}</div>)}{'}'}</div>
      ) : <div className="text-attack-ink">// fix the highlighted fields to build a request</div>}
      <div className="mt-3 text-mute">// then WS /ws/etch/{'{run_id}'} streams each stage: {STAGES.map((s) => s.key.replace('_', ' ')).join(' → ')}</div>
      <div className="mt-auto flex items-center gap-2 pt-4 font-sans text-[13px] text-ink-2">
        <span aria-hidden className="inline-block h-4 w-[7px] bg-ink-2 motion-safe:animate-pulse" />
        Press Etch to start. Logs print here line by line; stage results fill the pipeline above.
      </div>
    </div>
  )
}
