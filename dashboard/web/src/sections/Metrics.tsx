import { DEFAULT_CLASSES, type RunDetail } from '../api'
import { Confusion, HBars } from '../charts'
import { Empty, fmtInt, fmtPct, Sheet } from '../ui'

export default function MetricsSheet({ run }: { run: RunDetail | null }) {
  const m = run?.metrics
  const s = run?.synth
  const classes = run?.config?.classes ?? DEFAULT_CLASSES
  return (
    <Sheet id="metrics" kicker="Measurements" title="What the chip measures" anno="metrics.json · synth.json"
      lede={m ? `Held-out test set of ${fmtInt(m.n_test)} packets. Area and cells from Yosys + ABC mapped to sky130_fd_sc_hd.` : 'Accuracy from the held-out test set, area and cells from synthesis.'}>
      {!run ? <Empty>Select a run to see its measurements.</Empty> : (
        <div className="grid gap-x-12 gap-y-12 lg:grid-cols-2 2xl:grid-cols-[minmax(0,1.15fr)_minmax(0,1fr)_minmax(0,1fr)]">
          <Block title="Confusion matrix" note="% of each true class; count below">
            {m?.confusion?.length ? <Confusion m={m.confusion} classes={classes} /> : <Empty>Not trained yet.</Empty>}
          </Block>

          <div className="flex flex-col gap-10">
            <Block title="Recall by class" note="share of each class caught">
              {m ? (
                <HBars max={1} fmt={(v) => `${fmtPct(v)}%`} rows={classes.map((c, i) => ({ label: c.replace('_', ' '), value: m.per_class_recall[c] ?? 0, hue: i === 0 ? 'benign' : 'attack' }))} />
              ) : <Empty>Not trained yet.</Empty>}
            </Block>
            <Block title="2-bit chip against float model" note="same test set, bars start at 80 %">
              {m?.float_baseline ? (
                <div className="flex flex-col gap-4">
                  {([['Accuracy', m.accuracy, m.float_baseline.accuracy], ['Macro-F1', m.macro_f1, m.float_baseline.macro_f1]] as const).map(([k, q, f]) => (
                    <div key={k}>
                      <div className="flex items-baseline justify-between text-[13px]">
                        <span className="text-ink-2">{k}</span>
                        <span className="num text-[12px] text-mute">{(q - f) * 100 >= 0 ? '+' : '−'}{Math.abs((q - f) * 100).toFixed(2)} pt</span>
                      </div>
                      <Pair label="chip, 2-bit" v={q} cls="bg-ink" />
                      <Pair label="float32" v={f} cls="bg-ramp-1" />
                    </div>
                  ))}
                </div>
              ) : <Empty>No float baseline recorded.</Empty>}
            </Block>
          </div>

          <div className="flex flex-col gap-10 lg:col-span-2 lg:grid lg:grid-cols-2 lg:gap-10 2xl:col-span-1 2xl:flex">
            <Block title="Area by layer" note="µm², after mapping">
              {s?.area_by_layer ? (
                <HBars unit="µm²" rows={layerRows(s.area_by_layer)} />
              ) : <Empty>Not synthesised yet.</Empty>}
            </Block>
            <Block title="Cell types" note={s ? `${fmtInt(s.cells)} cells, ${fmtInt(s.flops)} flip-flops` : ''}>
              {s?.cell_types ? <HBars rows={cellRows(s.cell_types)} /> : <Empty>Not synthesised yet.</Empty>}
            </Block>
          </div>
        </div>
      )}
    </Sheet>
  )
}

/** layer0, layer1, … in pipeline order, then anything else (argmax, regs). */
function layerRows(by: Record<string, number>) {
  const key = (k: string) => (/^layer(\d+)$/.test(k) ? +k.slice(5) : 1e9)
  return Object.entries(by).sort(([a], [b]) => key(a) - key(b)).map(([k, v]) => ({ label: k.replace(/^layer(\d+)$/, 'layer $1'), value: v }))
}

function cellRows(types: Record<string, number>) {
  const all = Object.entries(types).map(([k, v]) => ({ label: k.replace(/^sky130_fd_sc_\w+?__/, ''), value: v })).sort((a, b) => b.value - a.value)
  const top = all.slice(0, 8)
  const rest = all.slice(8).reduce((a, r) => a + r.value, 0)
  return rest ? [...top, { label: `${all.length - 8} other types`, value: rest }] : top
}

function Block({ title, note, children }: { title: string; note?: string; children: React.ReactNode }) {
  return (
    <div className="min-w-0">
      <div className="mb-4 flex items-baseline justify-between gap-3 border-b border-rule pb-3">
        <h3 className="text-[15px] font-semibold tracking-[-0.01em]">{title}</h3>
        {note ? <span className="text-right text-[12px] text-mute">{note}</span> : null}
      </div>
      {children}
    </div>
  )
}

function Pair({ label, v, cls }: { label: string; v: number; cls: string }) {
  // scale 80–100 % so a 0.5 pt gap is visible; the axis start is printed
  const w = Math.max(0, Math.min(1, (v - 0.8) / 0.2))
  return (
    <div className="mt-1.5 grid grid-cols-[84px_1fr_64px] items-center gap-3 text-[12px]">
      <span className="text-mute">{label}</span>
      <span className="relative h-2 overflow-hidden rounded-full bg-well" aria-hidden><span className={`absolute inset-y-0 left-0 rounded-full ${cls}`} style={{ width: `${w * 100}%` }} /></span>
      <span className="num text-right text-ink">{fmtPct(v, 2)}%</span>
    </div>
  )
}
