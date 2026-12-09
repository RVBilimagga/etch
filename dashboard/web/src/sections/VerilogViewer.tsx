import { memo, useEffect, useMemo, useRef, useState } from 'react'
import { api, type RunDetail } from '../api'
import { Empty, fmtInt, Sheet, useAsync } from '../ui'

const LH = 19 // px per code line

// docs/CONTRACTS.md §1: features[i] is bit i of the 23-bit vector
const FEATURE = [
  'proto[0]', 'proto[1]', 'FIN', 'SYN', 'RST', 'PSH', 'ACK', 'URG', 'dport[0]', 'dport[1]', 'dport[2]', 'sport[0]', 'sport[1]',
  'len[0]', 'len[1]', 'len[2]', 'ttl[0]', 'ttl[1]', 'win[0]', 'win[1]', 'ip_opts', 'DF', 'MF',
]

export default function VerilogViewer({ run }: { run: RunDetail | null }) {
  const id = run?.compile ? run.id : null
  const src = useAsync(id ? () => api.verilog(id) : null, [id])
  const lines = useMemo(() => (src.data ? src.data.replace(/\r\n/g, '\n').split('\n') : []), [src.data])
  const neuron = useMemo(() => parseFirstNeuron(lines), [lines])
  const [open, setOpen] = useState(false)
  const href = useMemo(() => (src.data ? URL.createObjectURL(new Blob([src.data], { type: 'text/plain' })) : null), [src.data])
  useEffect(() => () => { if (href) URL.revokeObjectURL(href) }, [href])

  return (
    <Sheet id="verilog" kicker="Compiler output" title="Weights become wires" anno="GET /api/runs/{id}/verilog"
      lede="Each neuron sees six inputs of a few bits, so all of its possible inputs fit in one table. The compiler writes that table straight into Verilog as logic; synthesis turns it into SKY130 gates."
      actions={src.data ? (
        <>
          <span className="num hidden text-[12px] text-mute sm:inline">{fmtInt(lines.length)} lines</span>
          {href ? <a className="btn btn-sm" href={href} download="etch_firewall.v">Download .v</a> : null}
        </>
      ) : null}>
      {!run ? <Empty>Select a run to read its Verilog.</Empty>
        : !run.compile ? <Empty>This run has not been compiled yet.</Empty>
          : src.error ? <Empty>The Verilog could not be loaded ({src.error}).</Empty>
            : (
              <div className="flex flex-col gap-6">
                <Explainer n={neuron} />
                <div>
                  <div className="flex h-11 items-center justify-between gap-4 rounded-t-xl border border-b-0 border-rule bg-sheet px-4">
                    <span className="num flex items-center gap-2 text-[12px] text-ink-2"><svg aria-hidden viewBox="0 0 16 16" className="size-3.5 text-mute"><path d="M3 1.5h6.5L13 5v9.5H3z M9.5 1.5V5H13" fill="none" stroke="currentColor" /></svg>etch_firewall.v</span>
                    <button type="button" className="btn btn-sm" onClick={() => setOpen((o) => !o)} aria-expanded={open} aria-controls="vcode">
                      {open ? 'Collapse' : `Expand all ${fmtInt(lines.length)} lines`}
                    </button>
                  </div>
                  {src.loading ? <div className="flex h-[320px] items-center justify-center rounded-b-xl border border-rule text-[13px] text-mute">Loading Verilog…</div>
                    : <Code id="vcode" lines={lines} height={open ? 620 : 320} />}
                </div>
              </div>
            )}
    </Sheet>
  )
}

// ---------- virtualised, highlighted code ----------

function Code({ id, lines, height }: { id: string; lines: string[]; height: number }) {
  const [top, setTop] = useState(0)
  const ref = useRef<HTMLDivElement>(null)
  const first = Math.max(0, Math.floor(top / LH) - 20)
  const last = Math.min(lines.length, Math.ceil((top + height) / LH) + 20)
  const gutter = String(lines.length).length
  return (
    <div id={id} ref={ref} onScroll={(e) => setTop(e.currentTarget.scrollTop)} tabIndex={0} aria-label="Generated Verilog source"
      className="scroll-thin overflow-auto rounded-b-xl border border-rule bg-code transition-[height] duration-300" style={{ height }}>
      <div className="relative font-mono text-[12.5px]" style={{ height: lines.length * LH }}>
        <div className="absolute inset-x-0" style={{ top: first * LH }}>
          {lines.slice(first, last).map((l, i) => <Line key={first + i} n={first + i + 1} text={l} w={gutter} />)}
        </div>
      </div>
    </div>
  )
}

const KW = /^(module|endmodule|input|output|inout|wire|reg|always|assign|case|endcase|begin|end|if|else|posedge|negedge|integer|for|parameter|localparam|initial)$/
const TOKEN = /(\/\/.*$)|(`\w+)|(\d+'[sS]?[bdhoBDHO][0-9a-fA-F_xzXZ]+)|(\b\d+\b)|([A-Za-z_][\w$]*)|(\s+)|(.)/g

const Line = memo(function Line({ n, text, w }: { n: number; text: string; w: number }) {
  const parts: React.ReactNode[] = []
  let m: RegExpExecArray | null
  TOKEN.lastIndex = 0
  let k = 0
  while ((m = TOKEN.exec(text))) {
    const [t, com, dir, lit, dec, ident] = m
    if (com) parts.push(<span key={k++} className="text-code-com">{t}</span>)
    else if (dir) parts.push(<span key={k++} className="text-mute">{t}</span>)
    else if (lit || dec) parts.push(<span key={k++} className="text-code-num">{t}</span>)
    else if (ident && KW.test(ident)) parts.push(<span key={k++} className="text-code-kw">{t}</span>)
    else parts.push(t)
  }
  return (
    <div className="flex whitespace-pre text-ink-2" style={{ height: LH, lineHeight: `${LH}px` }}>
      <span className="sticky left-0 select-none border-r border-rule bg-code pl-3 pr-3 text-right text-[11px] text-mute" style={{ minWidth: `${w + 3}ch` }}>{n}</span>
      <span className="pl-3 pr-6">{parts}</span>
    </div>
  )
})

// ---------- one neuron, explained ----------

interface Neuron { name: string; inputs: string[]; rows: { idx: string; out: string; n?: number }[]; total: number; inW: number; muxes: number; real: boolean }

/**
 * Reads the first neuron etch_compile emitted and evaluates its mux tree for every input combination,
 * so the panel shows this run's real truth table. Format (see etch_compile output):
 *   // n1_0 <- l0 [19, 8, 16, 3, 15, 20]
 *   wire [5:0] x1_0 = {...};
 *   wire [1:0] m1_0_0 = x1_0[0] ? 2'd2 : 2'd3;   ...
 *   assign n1[1:0] = m1_0_10;
 * Returns null if the file has a different shape.
 */
function parseFirstNeuron(lines: string[]): Neuron | null {
  const hi = lines.findIndex((l) => /\/\/\s*n\d+_\d+\s*<-\s*\w+\s*\[/.test(l))
  if (hi < 0) return null
  const head = /\/\/\s*(n(\d+)_(\d+))\s*<-\s*(\w+)\s*\[([^\]]*)\]/.exec(lines[hi])!
  const [, name, layer, k, src, idxs] = head
  const idx = idxs.split(',').map((x) => +x.trim())
  const xName = `x${layer}_${k}`
  let inW = 0
  const mux = new Map<string, [number, string, string]>()
  let root: string | null = null
  for (let j = hi + 1; j < Math.min(lines.length, hi + 400); j++) {
    const l = lines[j]
    const xw = new RegExp(String.raw`wire\s*\[(\d+):0\]\s*${xName}\b`).exec(l)
    if (xw) { inW = +xw[1] + 1; continue }
    const m = /wire\s*\[[^\]]*\]\s*(\w+)\s*=\s*(\w+)\[(\d+)\]\s*\?\s*([\w']+)\s*:\s*([\w']+)\s*;/.exec(l)
    if (m && m[2] === xName) { mux.set(m[1], [+m[3], m[4], m[5]]); continue }
    const a = /assign\s+\w+\[[^\]]*\]\s*=\s*([\w']+)\s*;/.exec(l)
    if (a) { root = a[1]; break }
  }
  if (!root || !inW || inW > 16) return null
  const val = (tok: string, row: number, depth = 0): number | null => {
    const c = /^\d+'[dD](\d+)$/.exec(tok) ?? /^\d+'[bB]([01]+)$/.exec(tok)
    if (c) return parseInt(c[1], tok.includes("'b") || tok.includes("'B") ? 2 : 10)
    const n = mux.get(tok)
    if (!n || depth > 64) return null
    return val((row >> n[0]) & 1 ? n[1] : n[2], row, depth + 1)
  }
  const total = 2 ** inW
  // evaluate every row; show row 0 plus the first rows where the output changes, so the sample isn't all one value
  const outs: number[] = []
  for (let r = 0; r < total; r++) {
    const v = val(root, r)
    if (v == null) return null
    outs.push(v)
  }
  const pick = [0]
  for (let r = 1; r < total && pick.length < 6; r++) if (outs[r] !== outs[r - 1]) pick.push(r)
  for (let r = 1; pick.length < Math.min(6, total); r++) if (!pick.includes(r)) pick.push(r)
  const rows = pick.sort((a, b) => a - b).map((r) => ({ idx: r.toString(2).padStart(inW, '0'), out: String(outs[r]), n: r }))
  const inputs = idx.map((i) => (src === 'l0' ? FEATURE[i] ?? `features[${i}]` : `${src}[${i}]`))
  return { name: `neuron ${name}`, inputs, rows, total, inW, muxes: mux.size, real: true }
}

const FALLBACK: Neuron = {
  name: 'layer 1, neuron 0', inputs: ['SYN', 'ACK', 'dport[0]', 'len[1]', 'ttl[0]', 'DF'], total: 64, inW: 6, muxes: 0, real: false,
  rows: [['000000', '0'], ['000001', '2'], ['000010', '0'], ['000011', '3'], ['000100', '0'], ['000101', '1'], ['000110', '0'], ['000111', '2']].map(([idx, out]) => ({ idx, out })),
}

function Explainer({ n }: { n: Neuron | null }) {
  const d = n ?? FALLBACK
  const ins = d.inputs.slice(0, 6)
  return (
    <figure className="m-0 grid gap-px overflow-hidden rounded-xl border border-rule bg-rule md:grid-cols-[1.1fr_1fr_1fr]">
      <Panel step="1" title="A neuron" sub={`${d.name}, ${ins.length} inputs`}>
        <svg viewBox="0 0 260 170" className="h-[170px] w-auto max-w-full" role="img" aria-label={`Neuron with inputs ${ins.join(', ')}`}>
          {ins.map((s, i) => {
            const y = 16 + i * 27
            return (
              <g key={i}>
                <text x="0" y={y + 4} className="num fill-ink text-[11px]">{s.length > 16 ? s.slice(0, 15) + '…' : s}</text>
                <path d={`M108 ${y} C150 ${y} 150 85 190 85`} fill="none" stroke="var(--color-ink)" strokeWidth="1" />
                <text x="140" y={y + (i < 3 ? -3 : 10)} className="num fill-mute text-[10px]">w{i}</text>
              </g>
            )
          })}
          <circle cx="206" cy="85" r="18" fill="var(--color-sheet)" stroke="var(--color-ink)" strokeWidth="1.5" />
          <text x="206" y="89" textAnchor="middle" className="fill-ink text-[12px]">Σ q</text>
          <path d="M224 85 H258" stroke="var(--color-ink)" strokeWidth="1.5" />
        </svg>
        <p className="text-[12px] leading-[18px] text-ink-2">Trained weights and the 2-bit quantiser are fixed at compile time.</p>
      </Panel>
      <Panel step="2" title="Its whole truth table" sub={`${fmtInt(d.total)} rows = 2^${d.inW}`}>
        <table className="num w-full text-[12px]">
          <caption className="sr-only">First rows of the neuron's truth table</caption>
          <thead><tr className="text-mute"><th scope="col" className="pb-1 text-left font-normal">x[{d.inW - 1}:0]</th><th scope="col" className="pb-1 text-right font-normal">out</th></tr></thead>
          <tbody>
            {d.rows.slice(0, 6).map((r, i, a) => (
              <tr key={i} className={i && r.n != null && a[i - 1].n != null && r.n - a[i - 1].n! > 1 ? 'border-t border-dashed border-rule-2' : 'border-t border-rule'}>
                <td className="py-[3px] tracking-[0.12em] text-ink-2">{r.idx.length > 14 ? `${r.idx.slice(0, 12)}…` : r.idx}</td><td className="py-[3px] text-right text-ink">{r.out}</td>
              </tr>
            ))}
            <tr className="border-t border-rule"><td colSpan={2} className="py-[3px] text-mute">… {fmtInt(Math.max(0, d.total - 6))} more rows</td></tr>
          </tbody>
        </table>
      </Panel>
      <Panel step="3" title="A few gates" sub={d.muxes ? `${d.muxes} shared 2:1 muxes → Yosys + ABC → SKY130` : 'Yosys + ABC → sky130_fd_sc_hd'}>
        <svg viewBox="0 0 240 130" className="h-[130px] w-auto max-w-full" role="img" aria-label="The table minimised into a small network of standard cells">
          {[[10, 14], [10, 54], [10, 94]].map(([x, y], i) => (
            <g key={i}>
              <path d={`M${x} ${y + 6} H${x + 26} M${x} ${y + 20} H${x + 26}`} stroke="var(--color-ink)" />
              <path d={`M${x + 26} ${y} h14 a13 13 0 0 1 0 26 h-14 z`} fill="var(--color-sheet)" stroke="var(--color-ink)" strokeWidth="1.3" />
              <circle cx={x + 56} cy={y + 13} r="3" fill="var(--color-sheet)" stroke="var(--color-ink)" />
              <path d={`M${x + 59} ${y + 13} C${x + 90} ${y + 13} ${x + 90} 54 ${x + 116} ${55 + i * 8}`} fill="none" stroke="var(--color-ink)" />
            </g>
          ))}
          <path d="M126 44 q14 22 0 44 h18 q26 -4 34 -22 q-8 -18 -34 -22 z" fill="var(--color-sheet)" stroke="var(--color-ink)" strokeWidth="1.3" />
          <circle cx="181" cy="66" r="3" fill="var(--color-sheet)" stroke="var(--color-ink)" />
          <path d="M184 66 H236" stroke="var(--color-ink)" strokeWidth="1.5" />
          <text x="236" y="58" textAnchor="end" className="num fill-mute text-[10px]">y[1:0]</text>
        </svg>
        <p className="text-[12px] leading-[18px] text-ink-2">No multiplier, no weight memory: a weight of 0 deletes a wire, and the rest is logic.</p>
      </Panel>
      {!n?.real ? <figcaption className="col-span-full bg-sheet px-4 py-2 text-[12px] text-mute">Illustrative neuron: this file's neuron format was not recognised, so the panel shows the shape of the transformation, not this run's values.</figcaption> : null}
    </figure>
  )
}

function Panel({ step, title, sub, children }: { step: string; title: string; sub: string; children: React.ReactNode }) {
  return (
    <div className="flex flex-col gap-4 bg-sheet p-5">
      <div className="flex items-start gap-3">
        <span className="num flex size-5 shrink-0 items-center justify-center rounded-full border border-rule-2 text-[10.5px] text-ink-2">{step}</span>
        <div>
          <div className="text-[14px] font-medium">{title}</div>
          <div className="num text-[11px] text-mute">{sub}</div>
        </div>
      </div>
      {children}
    </div>
  )
}
