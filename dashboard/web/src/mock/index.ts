// Development fixture, loaded ONLY when the URL has ?mock=1 (see src/api.ts).
// Shapes follow docs/CONTRACTS.md exactly; numbers are plausible, not measured.
import type {
  AgentConstraints, AgentEvent, AgentLatest, EtchEvent, ReplayEvent, RunConfig, RunDetail,
  RunSummary, Trial, Unsubscribe,
} from '../api'
import { DEFAULT_CONFIG } from '../api'

function rng(seed: number) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const CLASSES = DEFAULT_CONFIG.classes

function build(id: string, cfg: Partial<RunConfig>, seed: number, scale: number, recall: number[]): RunDetail {
  const r = rng(seed)
  const config: RunConfig = { ...DEFAULT_CONFIG, ...cfg }
  const sizes = [...config.hidden, config.n_classes]
  const inBits = [1, ...config.bits]
  const outBits = [...config.bits, config.out_bits]
  const layers = sizes.map((n, i) => ({
    neurons: n, fan_in: config.fan_in[i], in_bits: inBits[i], out_bits: outBits[i],
    rows: 2 ** (config.fan_in[i] * inBits[i]),
  }))
  const support = [6900, 1450, 1820, 1100, 730] // test-set class counts
  const confusion = support.map((s, i) => {
    const hit = Math.round(s * recall[i])
    const row = new Array(5).fill(0)
    row[i] = hit
    let rest = s - hit
    for (let j = 0; rest > 0; j = (j + 1) % 5) {
      if (j === i) continue
      const k = j === 0 ? Math.ceil(rest * 0.6) : Math.ceil(rest * r() * 0.6)
      row[j] += Math.min(k, rest)
      rest -= Math.min(k, rest)
    }
    return row
  })
  const n_test = support.reduce((a, b) => a + b, 0)
  const correct = confusion.reduce((a, row, i) => a + row[i], 0)
  const macro_f1 = recall.reduce((a, b) => a + b, 0) / 5 - 0.006
  const flops = outBits.reduce((a, b, i) => a + b * sizes[i], 0) + layers.length + 1 + 3
  const types: [string, number][] = [
    ['nand2_1', 0.21], ['nor2_1', 0.16], ['a21oi_1', 0.13], ['o21ai_0', 0.11], ['inv_1', 0.08],
    ['mux2i_1', 0.06], ['a22oi_1', 0.05], ['xnor2_1', 0.03], ['nand3_1', 0.04], ['o22ai_1', 0.03],
    ['a211oi_1', 0.025], ['buf_2', 0.02], ['clkbuf_4', 0.008],
  ]
  const comb = Math.round(14600 * scale)
  const cell_types: Record<string, number> = {}
  for (const [n, f] of types) cell_types[`sky130_fd_sc_hd__${n}`] = Math.round(comb * f)
  cell_types['sky130_fd_sc_hd__dfrtp_1'] = flops
  const cells = Object.values(cell_types).reduce((a, b) => a + b, 0)
  const area_um2 = Math.round(cells * 7.94 + flops * 18)
  const share = layers.map((l) => l.neurons * Math.log2(l.rows + 1))
  const tot = share.reduce((a, b) => a + b, 0)
  const area_by_layer: Record<string, number> = {}
  layers.forEach((_, i) => (area_by_layer[`layer${i}`] = Math.round((area_um2 * 0.93 * share[i]) / tot)))
  area_by_layer.argmax = Math.round(area_um2 * 0.07)
  const crit = 3.9 + scale * 0.9
  const fmax = Math.round(1000 / crit)
  const latency = layers.length + 1
  const sim = (n: number) => ({
    n, match: n, match_rate: 1, mismatches: [], latency_cycles: latency, throughput_per_cycle: 1,
    accuracy_vs_labels: correct / n_test,
  })
  const die = Math.round(Math.sqrt(area_um2 / 0.62) + 40)
  return {
    id, config, status: 'done',
    metrics: {
      accuracy: correct / n_test, macro_f1, n_test, train_seconds: 38 * scale + 9,
      per_class_recall: Object.fromEntries(CLASSES.map((c, i) => [c, recall[i]])),
      confusion, float_baseline: { accuracy: correct / n_test + 0.0061, macro_f1: macro_f1 + 0.0094 },
    },
    compile: {
      neurons: sizes.reduce((a, b) => a + b, 0), layers, latency_cycles: latency, n_inputs: 23, class_bits: 3,
      table_rows_total: layers.reduce((a, l) => a + l.rows * l.neurons, 0),
      verilog_lines: layers.reduce((a, l) => a + l.neurons * (l.rows + 7), 60),
    },
    synth: {
      cells, area_um2, cell_types, area_by_layer, critical_path_ns: +crit.toFixed(2), fmax_mhz: fmax,
      clock_mhz: config.clock_mhz, slack_ns: +(1000 / config.clock_mhz - crit).toFixed(2), timing_met: true, flops,
      note: 'yowasp-yosys + ABC, sky130_fd_sc_hd tt_025C_1v80',
    },
    sim_rtl: sim(n_test), sim_gate: sim(n_test),
    layout: {
      die_w_um: die, die_h_um: die, core_w_um: die - 30, core_h_um: die - 30, rows: Math.floor((die - 24) / 2.72), cells, utilisation: 0.62,
      hpwl_um: cells * 130, hpwl_random_um: cells * 360,
      bands: Object.fromEntries(layers.map((_, i) => [`layer${i}`, { x0_um: 13 + ((die - 26) * share.slice(0, i).reduce((a, b) => a + b, 0)) / tot, w_um: ((die - 26) * share[i]) / tot }])),
      classes: { logic: cells - flops - Math.round(cells * 0.1), flop: flops, buffer: Math.round(cells * 0.1) },
      note: 'Placement preview (mock fixture): cell footprints on 2.72 um rows, not routed.',
    },
  }
}

const RUNS: RunDetail[] = [
  build('20261209-1612-base', {}, 7, 1, [0.991, 0.957, 0.996, 0.981, 0.884]),
  build('20261209-1748-agent07', { hidden: [48, 24, 16], fan_in: [5, 6, 6, 6] }, 11, 0.71, [0.989, 0.951, 0.995, 0.979, 0.871]),
  build('20261209-1530-tiny', { hidden: [32, 16], fan_in: [6, 6, 6], bits: [2, 2] }, 3, 0.41, [0.982, 0.902, 0.993, 0.962, 0.791]),
]
const CREATED: Record<string, string> = {
  '20261209-1612-base': '2026-12-09T16:12:04', '20261209-1748-agent07': '2026-12-09T17:48:31', '20261209-1530-tiny': '2026-12-09T15:30:12',
}

const wait = <T,>(v: T, ms = 180) => new Promise<T>((res) => setTimeout(() => res(v), ms))

export const runs = (): Promise<RunSummary[]> =>
  wait(RUNS.map((d) => ({ id: d.id, created: CREATED[d.id] ?? new Date().toISOString(), config: d.config, metrics: d.metrics, synth: d.synth, sim: d.sim_gate, status: d.status })))

export const run = (id: string): Promise<RunDetail> => {
  const d = RUNS.find((x) => x.id === id)
  return d ? wait(d) : Promise.reject(new Error(`run ${id} not found`))
}

export const pcaps = () => wait(['mixed_demo', 'benign', 'port_scan', 'syn_flood', 'udp_flood', 'malformed'])

// ---------- verilog ----------

const vCache = new Map<string, string>()
export function verilog(id: string): Promise<string> {
  const d = RUNS.find((x) => x.id === id) ?? RUNS[0]
  if (!vCache.has(d.id)) vCache.set(d.id, emitVerilog(d))
  return wait(vCache.get(d.id)!, 260)
}

/** Same shape as etch_compile's output: each neuron's truth table as a shared 2:1 mux tree. */
function emitVerilog(d: RunDetail): string {
  const r = rng(99)
  const L = d.compile!.layers
  const out: string[] = [
    '// ETCH generated - do not edit. One trained neural network, etched as logic.',
    `// layers: ${L.length}  neurons: ${d.compile!.neurons}`,
    `// latency: ${d.compile!.latency_cycles} cycles (valid_in -> valid_out), throughput: 1 decision / clock`,
    '// neuron n<L>_<k>: truth table over x<L>_<k> = {in_F-1, ..., in_0} as a shared mux tree m<L>_<k>_*',
    '',
    'module etch_firewall (',
    '  input  wire clk, rst_n, valid_in,',
    '  input  wire [22:0] features,',
    '  output reg  valid_out,',
    '  output reg  [2:0] class_out);',
    '',
    '  wire [22:0] l0 = features;',
  ]
  let prevN = 23
  L.forEach((l, li) => {
    const Ln = li + 1
    const W = l.fan_in * l.in_bits
    const ob = l.out_bits
    out.push('', `  // ---- layer ${Ln}: ${l.neurons} neurons, fan_in ${l.fan_in}, ${l.in_bits}b in -> ${ob}b out ----`)
    out.push(`  wire [${l.neurons * ob - 1}:0] n${Ln};`, `  reg  [${l.neurons * ob - 1}:0] l${Ln};`)
    for (let k = 0; k < l.neurons; k++) {
      const idx = Array.from({ length: l.fan_in }, () => Math.floor(r() * prevN))
      out.push(`  // n${Ln}_${k} <- l${li} [${idx.join(', ')}]`)
      const parts = [...idx].reverse().map((i) => (l.in_bits === 1 ? `l${li}[${i}]` : `l${li}[${i * l.in_bits + l.in_bits - 1}:${i * l.in_bits}]`))
      out.push(`  wire [${W - 1}:0] x${Ln}_${k} = {${parts.join(', ')}};`)
      const M = 6 + Math.floor(r() * (W * 2))
      const c = () => `${ob}'d${Math.floor(r() * 2 ** ob)}`
      for (let m = 0; m < M; m++) {
        const ref = () => (m > 0 && r() < 0.6 ? `m${Ln}_${k}_${Math.floor(r() * m)}` : c())
        out.push(`  wire [${ob - 1}:0] m${Ln}_${k}_${m} = x${Ln}_${k}[${Math.min(W - 1, Math.floor((m / M) * W + r()))}] ? ${ref()} : ${ref()};`)
      }
      out.push(`  assign n${Ln}[${(k + 1) * ob - 1}:${k * ob}] = m${Ln}_${k}_${M - 1};`)
    }
    out.push(`  always @(posedge clk) l${Ln} <= n${Ln};`)
    prevN = l.neurons
  })
  const last = `l${L.length}`
  out.push(
    '',
    '  // ---- argmax (ties -> lowest class index) ----',
    '  reg [2:0] best; reg [2:0] best_v; integer k;',
    '  always @(*) begin',
    `    best = 3'd0; best_v = ${last}[2:0];`,
    '    for (k = 1; k < 5; k = k + 1)',
    `      if (${last}[k*3 +: 3] > best_v) begin best = k[2:0]; best_v = ${last}[k*3 +: 3]; end`,
    '  end',
    `  reg [${L.length}:0] vpipe;`,
    '  always @(posedge clk or negedge rst_n)',
    `    if (!rst_n) begin vpipe <= 0; valid_out <= 1'b0; class_out <= 3'd0; end`,
    `    else begin vpipe <= {vpipe[${L.length - 1}:0], valid_in}; valid_out <= vpipe[${L.length - 1}]; class_out <= best; end`,
    'endmodule',
    '',
  )
  return out.join('\n')
}

// ---------- layout ----------

export function layoutSvg(id: string): Promise<string> {
  const d = RUNS.find((x) => x.id === id) ?? RUNS[0]
  const W = d.layout!.die_w_um as number
  const H = d.layout!.die_h_um as number
  const r = rng(5)
  const rowH = 2.72
  const site = 0.46
  const parts: string[] = []
  parts.push(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}">`)
  parts.push(`<rect x="0" y="0" width="${W}" height="${H}" fill="#fbfaf7" stroke="#17191c" stroke-width="0.6"/>`)
  parts.push(`<rect x="10" y="10" width="${W - 20}" height="${H - 20}" fill="none" stroke="#9a968a" stroke-width="0.3" stroke-dasharray="2 1.5"/>`)
  const flops = d.synth!.flops
  const total = d.synth!.cells
  const rows = Math.floor((H - 24) / rowH)
  const perRow = Math.ceil(total / rows)
  let placed = 0
  let flopsPlaced = 0
  parts.push('<g id="cells">')
  const span = W - 26
  for (let ri = 0; ri < rows && placed < total; ri++) {
    const y = 12 + ri * rowH
    const row: { w: number; fill: string }[] = []
    let used = 0
    for (let c = 0; c < perRow && placed < total; c++, placed++) {
      const isFlop = flopsPlaced < flops && r() < (flops / total) * 1.2
      const w = (isFlop ? 42 : 3 + Math.floor(r() * 9)) * site
      if (used + w > span) break
      if (isFlop) flopsPlaced++
      row.push({ w, fill: isFlop ? '#17191c' : r() < 0.12 ? '#8d8a80' : '#c9c5b9' })
      used += w
    }
    // spread the row's free space as random whitespace between cells, like a real placer
    const free = span - used
    const gaps = row.map(() => r())
    const gsum = gaps.reduce((a, b) => a + b, 0) || 1
    let x = 13
    row.forEach((cell, k) => {
      x += (gaps[k] / gsum) * free
      parts.push(`<rect x="${x.toFixed(2)}" y="${(y + 0.12).toFixed(2)}" width="${(cell.w - 0.12).toFixed(2)}" height="${(rowH - 0.24).toFixed(2)}" fill="${cell.fill}"/>`)
      x += cell.w
    })
  }
  parts.push('</g>')
  // IO pins on the boundary
  for (let i = 0; i < 30; i++) {
    const p = 20 + ((W - 40) * i) / 29
    parts.push(`<rect x="${(p - 0.6).toFixed(2)}" y="0" width="1.2" height="4" fill="#5b5f66"/>`)
    if (i < 24) parts.push(`<rect x="0" y="${(p - 0.6).toFixed(2)}" width="4" height="1.2" fill="#5b5f66"/>`)
  }
  parts.push('</svg>')
  return wait(parts.join(''), 300)
}

// ---------- etch stream ----------

export async function etch(config: Partial<RunConfig>) {
  const id = `20261209-${new Date().toTimeString().slice(0, 5).replace(':', '')}-mock`
  pending.set(id, config)
  return wait({ run_id: id })
}
const pending = new Map<string, Partial<RunConfig>>()

export function etchStream(runId: string, on: (e: EtchEvent) => void, onClose?: (err?: string) => void): Unsubscribe {
  const cfg = pending.get(runId) ?? {}
  const d = build(runId, cfg, 21, (cfg.hidden ?? [64, 32, 16]).reduce((a, b) => a + b, 0) / 112, [0.99, 0.955, 0.996, 0.98, 0.88])
  const steps: [number, EtchEvent][] = []
  let t = 0
  const at = (dt: number, e: EtchEvent) => steps.push([(t += dt), e])
  const log = (stage: string, msg: string, dt = 140) => at(dt, { type: 'log', stage, msg })
  at(200, { type: 'stage', stage: 'train', status: 'start' })
  log('train', `config hidden=${JSON.stringify(d.config!.hidden)} fan_in=${JSON.stringify(d.config!.fan_in)} bits=${JSON.stringify(d.config!.bits)}`)
  log('train', 'dataset: 58,000 train / 12,000 val / 12,000 test packets, 23 feature bits')
  for (let e = 1; e <= (cfg.epochs ?? 30); e += Math.max(1, Math.floor((cfg.epochs ?? 30) / 8)))
    log('train', `epoch ${String(e).padStart(2)}  loss ${(0.9 / e + 0.06).toFixed(4)}  val_macro_f1 ${(0.97 - 0.4 / (e + 2)).toFixed(4)}`, 330)
  at(200, { type: 'stage', stage: 'train', status: 'done', result: { macro_f1: d.metrics!.macro_f1, accuracy: d.metrics!.accuracy, train_seconds: d.metrics!.train_seconds } })
  at(100, { type: 'stage', stage: 'compile', status: 'start' })
  d.compile!.layers.forEach((l, i) => log('compile', `layer ${i}: ${l.neurons} neurons x ${l.rows} rows -> case tables`, 220))
  log('compile', `converting ${d.compile!.neurons} neurons -> truth tables (${d.compile!.table_rows_total.toLocaleString()} rows)`)
  log('compile', `wrote etch_firewall.v (${d.compile!.verilog_lines.toLocaleString()} lines), vectors.hex, expected.hex`)
  at(150, { type: 'stage', stage: 'compile', status: 'done', result: { neurons: d.compile!.neurons, table_rows_total: d.compile!.table_rows_total, verilog_lines: d.compile!.verilog_lines } })
  at(100, { type: 'stage', stage: 'verify', step: 'rtl', status: 'start' })
  log('verify', 'iverilog -g2012 etch_firewall.v tb_etch.v && vvp sim_rtl', 300)
  log('verify', `RTL: ${d.sim_rtl!.n} / ${d.sim_rtl!.n} vectors match expected.hex`, 700)
  at(100, { type: 'stage', stage: 'verify', status: 'done', result: { match_rate: 1, n: d.sim_rtl!.n } })
  at(100, { type: 'stage', stage: 'synth', status: 'start' })
  for (const m of ['read_verilog etch_firewall.v', 'synth -top etch_firewall -flatten', 'abc -liberty sky130_fd_sc_hd__tt_025C_1v80.lib', 'dfflibmap -liberty ...', `stat: ${d.synth!.cells.toLocaleString()} cells, chip area ${d.synth!.area_um2.toLocaleString()} um2`, `sta: critical path ${d.synth!.critical_path_ns} ns -> fmax ${d.synth!.fmax_mhz} MHz`])
    log('synth', m, 520)
  at(150, { type: 'stage', stage: 'synth', status: 'done', result: { cells: d.synth!.cells, area_um2: d.synth!.area_um2, fmax_mhz: d.synth!.fmax_mhz } })
  at(100, { type: 'stage', stage: 'verify', status: 'start' })
  log('verify', 'gate-level sim of netlist_sky130.v against expected.hex', 400)
  log('verify', `gate: ${d.sim_gate!.n} / ${d.sim_gate!.n} match`, 700)
  at(100, { type: 'stage', stage: 'verify', status: 'done', result: { match_rate: 1, n: d.sim_gate!.n } })
  at(100, { type: 'stage', stage: 'layout', status: 'start' })
  log('layout', `row-based placement preview: ${d.synth!.cells.toLocaleString()} cells, die ${d.layout!.die_w_um} x ${d.layout!.die_h_um} um`, 600)
  at(150, { type: 'stage', stage: 'layout', status: 'done', result: d.layout! })
  at(100, { type: 'stage', stage: 'openlane', status: 'start' })
  log('openlane', 'docker not found: skipping OpenLane place & route (cached run used for the demo)', 200)
  at(100, { type: 'stage', stage: 'openlane', status: 'skipped', result: { note: 'Docker not found: OpenLane place-and-route skipped (layout comes from etch_flow.layout)' } })
  at(200, { type: 'done', run_id: runId })

  const timers = steps.map(([ms, e]) => setTimeout(() => {
    if (e.type === 'done') {
      RUNS.unshift(d)
      CREATED[runId] = new Date().toISOString()
    }
    on(e)
    if (e.type === 'done') onClose?.()
  }, ms))
  return () => timers.forEach(clearTimeout)
}

// ---------- replay stream ----------

const PROFILE: Record<string, () => { proto: string; src_port: number | null; dst_port: number | null; flags: string; length: number }> = {}
function profiles(r: () => number) {
  const pick = <T,>(a: T[]) => a[Math.floor(r() * a.length)]
  const eph = () => 32768 + Math.floor(r() * 28000)
  PROFILE.benign = () => pick([
    { proto: 'TCP', src_port: eph(), dst_port: 443, flags: pick(['A', 'PA', 'PA', 'A']), length: 52 + Math.floor(r() * 1400) },
    { proto: 'UDP', src_port: eph(), dst_port: 53, flags: '', length: 60 + Math.floor(r() * 40) },
    { proto: 'TCP', src_port: 443, dst_port: eph(), flags: 'A', length: 1500 },
  ])
  PROFILE.port_scan = () => ({ proto: 'TCP', src_port: 40000 + Math.floor(r() * 9), dst_port: Math.floor(r() * 10000), flags: 'S', length: 44 })
  PROFILE.syn_flood = () => ({ proto: 'TCP', src_port: 1024 + Math.floor(r() * 64000), dst_port: 80, flags: 'S', length: 40 })
  PROFILE.udp_flood = () => ({ proto: 'UDP', src_port: eph(), dst_port: pick([53, 123, 1900, 11211]), flags: '', length: 512 + Math.floor(r() * 900) })
  PROFILE.malformed = () => pick([
    { proto: 'TCP', src_port: eph(), dst_port: pick([22, 80, 8080]), flags: 'FPU', length: 40 },
    { proto: 'TCP', src_port: eph(), dst_port: 445, flags: 'SF', length: 40 },
    { proto: 'ICMP', src_port: null, dst_port: null, flags: '', length: 1480 },
  ])
}

export function replayStream(runId: string, pcap: string, rate: number, on: (e: ReplayEvent) => void, onClose?: (err?: string) => void): Unsubscribe {
  const d = RUNS.find((x) => x.id === runId) ?? RUNS[0]
  const r = rng(pcap.length * 31 + 7)
  profiles(r)
  const n = pcap === 'mixed_demo' ? 4000 : 1500
  const clock = d.config!.clock_mhz
  const lat = d.compile!.latency_cycles
  on({ type: 'meta', n, clock_mhz: clock, latency_cycles: lat, latency_ns: (lat * 1000) / clock })
  const recall = CLASSES.map((c) => d.metrics!.per_class_recall[c])
  let i = 0
  let correct = 0
  const perClass: Record<string, { n: number; correct: number }> = Object.fromEntries(CLASSES.map((c) => [c, { n: 0, correct: 0 }]))
  const tick = 50
  const id = setInterval(() => {
    const k = Math.max(1, Math.round((rate * tick) / 1000))
    for (let j = 0; j < k && i < n; j++, i++) {
      let label = CLASSES.indexOf(pcap)
      if (label < 0) {
        // mixed: attacks arrive in bursts between benign stretches
        const burst = [0, 1, 0, 2, 0, 3, 0, 4][Math.floor(i / 160) % 8]
        label = burst && r() < 0.6 ? burst : 0
      }
      const chip = r() < recall[label] ? label : r() < 0.7 ? 0 : (label + 1) % 5
      perClass[CLASSES[label]].n++
      if (chip === label) { correct++; perClass[CLASSES[label]].correct++ }
      on({ type: 'packet', i, ...PROFILE[CLASSES[label]](), label, chip, model: chip, match: true, cycle: i + lat })
    }
    if (i >= n) {
      clearInterval(id)
      on({ type: 'summary', n, match_rate: 1, accuracy: correct / n, per_class: perClass, decisions_per_s_chip: clock * 1e6 })
      onClose?.()
    }
  }, tick)
  return () => clearInterval(id)
}

// ---------- agent ----------

function trials(c: AgentConstraints): Trial[] {
  const r = rng(42)
  const out: Trial[] = []
  const archs: [number[], number[]][] = [
    [[64, 32, 16], [6, 6, 6, 6]], [[48, 24, 16], [6, 6, 6, 6]], [[64, 32, 16], [5, 6, 6, 6]], [[96, 48, 16], [6, 6, 6, 6]],
    [[32, 16], [6, 6, 6]], [[48, 24, 16], [5, 6, 6, 6]], [[64, 24], [6, 5, 6]], [[40, 20, 12], [5, 5, 6, 6]],
    [[56, 28, 16], [6, 5, 6, 6]], [[48, 24, 16], [5, 6, 5, 6]], [[24, 12], [6, 6, 6]], [[80, 40, 16], [5, 6, 6, 6]],
    [[48, 32, 16], [5, 6, 6, 6]], [[44, 22, 16], [5, 6, 6, 6]],
  ]
  archs.forEach(([hidden, fan], n) => {
    const size = hidden.reduce((a, b) => a + b, 0) * (fan[1] / 6) ** 2
    const area = Math.round(size * 640 + r() * 6000 + 9000)
    const f1 = Math.min(0.975, 0.86 + 0.11 * (1 - Math.exp(-size / 55)) + (r() - 0.5) * 0.012)
    const attack = Math.min(0.99, f1 + 0.012 + (r() - 0.5) * 0.02)
    const fmax = Math.round(320 - size * 0.9 + r() * 30)
    const feasible = area <= c.max_area_um2 && fmax >= c.min_clock_mhz && attack >= c.min_attack_recall
    out.push({ n: n + 1, config: { hidden, fan_in: fan, bits: hidden.map(() => 2) }, metrics: { macro_f1: f1, attack_recall: attack, area_um2: area, fmax_mhz: fmax, cells: Math.round(area / 8.1) }, feasible, pareto: false })
  })
  for (const t of out)
    t.pareto = !out.some((o) => o !== t && o.metrics.area_um2 <= t.metrics.area_um2 && o.metrics.macro_f1 >= t.metrics.macro_f1 && (o.metrics.area_um2 < t.metrics.area_um2 || o.metrics.macro_f1 > t.metrics.macro_f1))
  return out
}

function script(c: AgentConstraints, iters: number): AgentEvent[] {
  const ts = trials(c).slice(0, Math.max(4, Math.min(14, iters)))
  const ev: AgentEvent[] = [
    { type: 'thought', text: `Constraints: area <= ${c.max_area_um2.toLocaleString()} um2, clock >= ${c.min_clock_mhz} MHz, attack recall >= ${(c.min_attack_recall * 100).toFixed(0)}%. Starting from the baseline 64/32/16, fan-in 6, 2-bit.` },
  ]
  const thoughts = [
    'Baseline is over the area budget: layer 1 holds 58% of the area. Truth-table rows scale as 2^(fan_in*bits), so fan-in on layer 1 is the strongest lever.',
    'Fan-in 5 on layer 1 cut area 31% for -0.4 pt F1. Timing has slack at 100 MHz; no pipeline change needed.',
    'Shrinking layer 1 to 48 neurons is cheaper than dropping a layer: the 2-layer variant lost 2.8 pt on port_scan recall.',
    'Malformed recall is the weakest class. Wider layer 2 helps it more than wider layer 1 in the last two trials.',
    'Two designs now sit on the front within budget. Spending the remaining trials around 48/24/16 to tighten the knee.',
  ]
  ts.forEach((t, i) => {
    if (i % 3 === 0 && thoughts[i / 3]) ev.push({ type: 'thought', text: thoughts[i / 3] })
    ev.push({ type: 'tool', name: 'train', args: t.config })
    ev.push({ type: 'tool', name: 'synth', args: { run: `trial_${t.n}` } })
    ev.push({ type: 'trial', ...t })
  })
  const feas = ts.filter((t) => t.feasible)
  const best = (feas.length ? feas : ts).reduce((a, b) => (b.metrics.macro_f1 > a.metrics.macro_f1 ? b : a))
  const base = ts[0]
  ev.push({ type: 'thought', text: `Choosing trial ${best.n}: highest macro-F1 among feasible designs.` })
  ev.push({
    type: 'done', best: best as unknown as Record<string, unknown>,
    report: `## Co-design report\n\n**Chosen design: trial ${best.n}** — hidden ${JSON.stringify(best.config.hidden)}, fan-in ${JSON.stringify(best.config.fan_in)}, 2-bit activations.\n\n| metric | baseline | chosen |\n|---|---:|---:|\n| macro-F1 | ${base.metrics.macro_f1.toFixed(3)} | ${best.metrics.macro_f1.toFixed(3)} |\n| attack recall | ${base.metrics.attack_recall.toFixed(3)} | ${best.metrics.attack_recall.toFixed(3)} |\n| area (um2) | ${base.metrics.area_um2.toLocaleString()} | ${best.metrics.area_um2.toLocaleString()} |\n| fmax (MHz) | ${base.metrics.fmax_mhz} | ${best.metrics.fmax_mhz} |\n\n### What changed\n\n- Layer-1 fan-in 6 -> 5: each layer-1 table shrinks from 4,096 to 1,024 rows.\n- Layer 1 narrowed to ${best.config.hidden?.[0]} neurons; layer 2 kept wide for *malformed* recall.\n- No extra pipeline stage was needed: timing met with \`${(1000 / c.min_clock_mhz - 1000 / best.metrics.fmax_mhz).toFixed(2)} ns\` slack.\n\n### Evidence\n\nEvery number above comes from a \`train\` + \`synth\` tool call; ${ts.length} designs were built, ${feas.length} met all constraints.\n`,
  })
  return ev
}

const sessions = new Map<string, { c: AgentConstraints; iters: number }>()
export function agent(body: { constraints: AgentConstraints; iterations: number }) {
  const sid = `agent-${Date.now().toString(36)}`
  sessions.set(sid, { c: body.constraints, iters: body.iterations })
  return wait({ session_id: sid })
}

export function agentStream(sid: string, on: (e: AgentEvent) => void, onClose?: (err?: string) => void): Unsubscribe {
  const s = sessions.get(sid) ?? { c: LATEST_C, iters: 12 }
  const evs = script(s.c, s.iters)
  let t = 0
  const timers = evs.map((e) => setTimeout(() => { on(e); if (e.type === 'done') onClose?.() }, (t += e.type === 'thought' ? 900 : e.type === 'trial' ? 650 : 280)))
  return () => timers.forEach(clearTimeout)
}

const LATEST_C: AgentConstraints = { max_area_um2: 70000, min_clock_mhz: 100, min_attack_recall: 0.95 }
export function agentLatest(): Promise<AgentLatest | null> {
  const evs = script(LATEST_C, 14)
  const done = evs.find((e) => e.type === 'done') as Extract<AgentEvent, { type: 'done' }>
  return wait({
    trials: evs.filter((e): e is Extract<AgentEvent, { type: 'trial' }> => e.type === 'trial'),
    best: done.best, report: done.report, trace: evs, constraints: LATEST_C,
  })
}
