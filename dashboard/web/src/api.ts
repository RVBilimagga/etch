// Typed client for the ETCH backend (docs/CONTRACTS.md §5).
// Real mode talks to /api and /ws through the Vite proxy. `?mock=1` swaps every call for the
// fixture in src/mock/ — loaded lazily so real mode never ships or shows fake data.

export const MOCK = new URLSearchParams(location.search).has('mock')
/** Static build (Vercel): serves real results recorded from the backend into /snapshot. No live compile. */
export const STATIC = import.meta.env.VITE_STATIC === '1' && !MOCK
export const STATIC_MSG = 'This hosted build replays recorded results. Live compiles need the local backend: python etch_cli.py serve'

// ---------- contract types ----------

export interface RunConfig {
  n_inputs: number
  n_classes: number
  classes: string[]
  hidden: number[]
  fan_in: number[]
  bits: number[]
  out_bits: number
  seed: number
  epochs: number
  lr: number
  batch_size: number
  clock_mhz: number
}

export interface Metrics {
  accuracy: number
  macro_f1: number
  per_class_recall: Record<string, number>
  confusion: number[][]
  float_baseline: { accuracy: number; macro_f1: number }
  n_test: number
  train_seconds: number
}

export interface CompileInfo {
  neurons: number
  layers: { neurons: number; fan_in: number; in_bits: number; out_bits: number; rows: number }[]
  table_rows_total: number
  latency_cycles: number
  verilog_lines: number
  n_inputs: number
  class_bits: number
}

export interface Synth {
  cells: number
  area_um2: number
  cell_types: Record<string, number>
  area_by_layer: Record<string, number>
  critical_path_ns: number
  fmax_mhz: number
  clock_mhz: number
  slack_ns: number
  timing_met: boolean
  flops: number
  note?: string
}

export interface SimResult {
  n: number
  match: number
  match_rate: number
  mismatches: unknown[]
  latency_cycles: number
  throughput_per_cycle: number
  accuracy_vs_labels: number
}

/** layout.json has no fixed schema in the contract; read defensively. */
export type LayoutInfo = Record<string, unknown>

export type RunStatus = string

export interface RunSummary {
  id: string
  created: string | number | null
  config: RunConfig | null
  metrics: Metrics | null
  synth: Synth | null
  sim: SimResult | null
  status: RunStatus
}

export interface RunDetail {
  id: string
  config: RunConfig | null
  metrics: Metrics | null
  compile: CompileInfo | null
  synth: Synth | null
  sim_rtl: SimResult | null
  sim_gate: SimResult | null
  layout: LayoutInfo | null
  status: RunStatus
}

export type StageName = 'train' | 'compile' | 'verify' | 'synth' | 'layout' | 'openlane' | (string & {})

export type EtchEvent =
  | { type: 'stage'; stage: StageName; status: 'start' | 'done' | 'skipped' | 'error'; step?: 'rtl' | 'gate'; result?: Record<string, unknown> }
  | { type: 'log'; stage?: StageName; msg: string }
  | { type: 'done'; run_id: string }
  | { type: 'error'; msg: string }

export type ClassRef = number | string

export interface PacketEvent {
  type: 'packet'
  i: number
  proto: string | number
  src_port: number | null
  dst_port: number | null
  flags: string
  length: number
  label: ClassRef | null
  chip: ClassRef
  model: ClassRef
  match: boolean
  cycle: number
}

export type ReplayEvent =
  | { type: 'meta'; n: number; clock_mhz: number; latency_cycles: number | null; latency_ns: number | null }
  | PacketEvent
  | { type: 'summary'; n: number; match_rate: number | null; accuracy: number | null; per_class: Record<string, unknown>; decisions_per_s_chip: number }
  | { type: 'error'; msg: string }

export interface AgentConstraints {
  max_area_um2: number
  min_clock_mhz: number
  min_attack_recall: number
}

export interface TrialMetrics {
  macro_f1: number
  attack_recall: number
  area_um2: number
  fmax_mhz: number
  cells: number
}

export interface Trial {
  n: number
  config: Partial<RunConfig>
  metrics: TrialMetrics
  feasible: boolean
  pareto: boolean
  violations?: string[]
  run_id?: string
}

export type AgentEvent =
  | { type: 'thought'; text: string }
  | { type: 'tool'; name: string; args: unknown }
  | ({ type: 'trial' } & Trial)
  | { type: 'done'; best: Partial<Trial> & Record<string, unknown>; report: string }
  | { type: 'error'; msg: string }

export interface AgentLatest {
  trials: Trial[]
  best: (Partial<Trial> & Record<string, unknown>) | null
  report: string
  trace: AgentEvent[]
  constraints?: AgentConstraints
}

// ---------- transport ----------

export class ApiError extends Error {
  status: number
  constructor(status: number, msg: string) {
    super(msg)
    this.status = status
  }
}

async function req(path: string, init?: RequestInit): Promise<Response> {
  const res = await fetch(path, { ...init, headers: { 'Content-Type': 'application/json', ...init?.headers } })
  if (!res.ok) throw new ApiError(res.status, `${init?.method ?? 'GET'} ${path} → ${res.status}`)
  return res
}
const json = <T,>(path: string, init?: RequestInit) => req(path, init).then((r) => r.json() as Promise<T>)
const text = (path: string) => req(path).then((r) => r.text())

type Mock = typeof import('./mock')
let mockMod: Promise<Mock> | null = null
const mock = () => (mockMod ??= import('./mock'))

export type Unsubscribe = () => void

/** Opens a WebSocket and forwards parsed JSON events. `onClose` fires once, with an error message if abnormal. */
function stream<E>(path: string, onEvent: (e: E) => void, onClose?: (err?: string) => void): Unsubscribe {
  const proto = location.protocol === 'https:' ? 'wss' : 'ws'
  const ws = new WebSocket(`${proto}://${location.host}${path}`)
  let closedByUs = false
  let closed = false
  ws.onmessage = (m) => {
    try {
      onEvent(JSON.parse(m.data as string) as E)
    } catch {
      /* ignore malformed frame */
    }
  }
  ws.onerror = () => {
    if (closed) return
    closed = true
    onClose?.('Connection to the backend failed.')
  }
  ws.onclose = (ev) => {
    if (closed) return
    closed = true
    onClose?.(closedByUs || ev.code === 1000 ? undefined : `Stream closed (code ${ev.code}).`)
  }
  return () => {
    closedByUs = true
    ws.close()
  }
}

/** Wraps a sync-subscribing mock stream so callers get the same Unsubscribe shape. */
function mockStream<A extends unknown[]>(pick: (m: Mock) => (...args: A) => Unsubscribe, ...args: A): Unsubscribe {
  let stop: Unsubscribe | null = null
  let cancelled = false
  mock().then((m) => {
    if (!cancelled) stop = pick(m)(...args)
  })
  return () => {
    cancelled = true
    stop?.()
  }
}

// ---------- static (recorded) mode ----------

const snap = (path: string) => `/snapshot/${path}`
const unsupported = () => Promise.reject(new ApiError(501, STATIC_MSG))
const closedStream = (onClose?: (err?: string) => void): Unsubscribe => {
  queueMicrotask(() => onClose?.(STATIC_MSG))
  return () => {}
}

/** Plays a replay event stream recorded from the real Icarus simulation, paced at `rate` packets/s. */
function recordedReplay(runId: string, pcap: string, rate: number, on: (e: ReplayEvent) => void, onClose?: (err?: string) => void): Unsubscribe {
  let stopped = false
  let timer = 0
  json<ReplayEvent[]>(snap(`replay/${encodeURIComponent(runId)}/${encodeURIComponent(pcap)}.json`))
    .then((events) => {
      let i = 0
      const t0 = performance.now()
      const tick = () => {
        if (stopped) return
        const due = Math.floor(((performance.now() - t0) / 1000) * rate) + 1  // packets due so far
        while (i < events.length && (events[i].type !== 'packet' || (events[i] as PacketEvent).i < due)) on(events[i++])
        if (i >= events.length) return onClose?.()
        timer = window.setTimeout(tick, 16)
      }
      tick()
    })
    .catch(() => onClose?.('No recorded replay for this capture.'))
  return () => {
    stopped = true
    clearTimeout(timer)
  }
}

// ---------- endpoints ----------

const layoutCache = new Map<string, Promise<string>>()

export const api = {
  runs: (): Promise<RunSummary[]> => (MOCK ? mock().then((m) => m.runs()) : json(STATIC ? snap('runs.json') : '/api/runs')),
  run: (id: string): Promise<RunDetail> =>
    MOCK ? mock().then((m) => m.run(id)) : json(STATIC ? snap(`runs/${encodeURIComponent(id)}.json`) : `/api/runs/${encodeURIComponent(id)}`),
  verilog: (id: string): Promise<string> =>
    MOCK ? mock().then((m) => m.verilog(id)) : text(STATIC ? snap(`runs/${encodeURIComponent(id)}.v`) : `/api/runs/${encodeURIComponent(id)}/verilog`),
  /** Cached per run: the hero die and the layout viewer share one download of this (large) file. */
  layoutSvg: (id: string): Promise<string> => {
    let p = layoutCache.get(id)
    if (!p) {
      p = MOCK ? mock().then((m) => m.layoutSvg(id)) : text(STATIC ? snap(`runs/${encodeURIComponent(id)}.svg`) : `/api/runs/${encodeURIComponent(id)}/layout.svg`)
      layoutCache.set(id, p)
      p.catch(() => layoutCache.delete(id))
    }
    return p
  },
  pcaps: (): Promise<string[]> => (MOCK ? mock().then((m) => m.pcaps()) : json(STATIC ? snap('pcaps.json') : '/api/pcaps')),
  etch: (config: Partial<RunConfig>): Promise<{ run_id: string }> =>
    MOCK ? mock().then((m) => m.etch(config)) : STATIC ? unsupported() : json('/api/etch', { method: 'POST', body: JSON.stringify(config) }),
  agent: (body: { constraints: AgentConstraints; iterations: number }): Promise<{ session_id: string }> =>
    MOCK ? mock().then((m) => m.agent(body)) : STATIC ? unsupported() : json('/api/agent', { method: 'POST', body: JSON.stringify(body) }),
  agentLatest: (): Promise<AgentLatest | null> =>
    MOCK
      ? mock().then((m) => m.agentLatest())
      : json<AgentLatest>(STATIC ? snap('agent_latest.json') : '/api/agent/latest').catch((e) => {
          if (e instanceof ApiError && e.status === 404) return null
          throw e
        }),

  etchStream: (runId: string, on: (e: EtchEvent) => void, onClose?: (err?: string) => void): Unsubscribe =>
    MOCK ? mockStream((m) => m.etchStream, runId, on, onClose) : STATIC ? closedStream(onClose) : stream(`/ws/etch/${encodeURIComponent(runId)}`, on, onClose),
  replayStream: (runId: string, pcap: string, rate: number, on: (e: ReplayEvent) => void, onClose?: (err?: string) => void): Unsubscribe =>
    MOCK
      ? mockStream((m) => m.replayStream, runId, pcap, rate, on, onClose)
      : STATIC ? recordedReplay(runId, pcap, rate, on, onClose)
      : stream(`/ws/replay/${encodeURIComponent(runId)}?pcap=${encodeURIComponent(pcap)}&rate=${rate}`, on, onClose),
  agentStream: (sid: string, on: (e: AgentEvent) => void, onClose?: (err?: string) => void): Unsubscribe =>
    MOCK ? mockStream((m) => m.agentStream, sid, on, onClose) : STATIC ? closedStream(onClose) : stream(`/ws/agent/${encodeURIComponent(sid)}`, on, onClose),
}

// ---------- shared helpers ----------

export const DEFAULT_CLASSES = ['benign', 'port_scan', 'syn_flood', 'udp_flood', 'malformed']

export const DEFAULT_CONFIG: RunConfig = {
  n_inputs: 23,
  n_classes: 5,
  classes: DEFAULT_CLASSES,
  hidden: [64, 32, 16],
  fan_in: [6, 6, 6, 6],
  bits: [2, 2, 2],
  out_bits: 3,
  seed: 0,
  epochs: 30,
  lr: 0.01,
  batch_size: 512,
  clock_mhz: 100,
}

export function className(ref: ClassRef | null | undefined, classes: string[]): string | null {
  if (ref == null) return null
  return typeof ref === 'number' ? (classes[ref] ?? `class ${ref}`) : ref
}

/** Latency in ns at the run's target clock (CONTRACTS §4: one register per layer + argmax). */
export function latencyNs(d: Pick<RunDetail, 'compile' | 'sim_rtl' | 'config' | 'synth'> | null): number | null {
  const cycles = d?.compile?.latency_cycles ?? d?.sim_rtl?.latency_cycles
  const clk = d?.synth?.clock_mhz ?? d?.config?.clock_mhz
  return cycles != null && clk ? (cycles * 1000) / clk : null
}
