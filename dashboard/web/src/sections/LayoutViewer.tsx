import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { api, type RunDetail } from '../api'
import { DASH, Empty, fmtInt, fmtNum, fmtPct, Sheet, useAsync, usePrefersReducedMotion } from '../ui'

interface Box { x: number; y: number; w: number; h: number }

/** Strip anything executable from a server-provided SVG before inlining it. */
function sanitize(src: string): { markup: string; box: Box; bg: string | null } | null {
  const doc = new DOMParser().parseFromString(src, 'image/svg+xml')
  const svg = doc.documentElement
  if (svg.nodeName.toLowerCase() !== 'svg' || doc.querySelector('parsererror')) return null
  doc.querySelectorAll('script, foreignObject, iframe, object, embed').forEach((n) => n.remove())
  for (const el of Array.from(doc.querySelectorAll('*'))) {
    for (const a of Array.from(el.attributes)) {
      if (/^on/i.test(a.name) || (/href$/i.test(a.name) && /^\s*javascript:/i.test(a.value))) el.removeAttribute(a.name)
    }
  }
  const vb = (svg.getAttribute('viewBox') ?? '').split(/[\s,]+/).map(Number)
  const box = vb.length === 4 && vb.every(isFinite)
    ? { x: vb[0], y: vb[1], w: vb[2], h: vb[3] }
    : { x: 0, y: 0, w: parseFloat(svg.getAttribute('width') ?? '1000') || 1000, h: parseFloat(svg.getAttribute('height') ?? '1000') || 1000 }
  svg.setAttribute('viewBox', `${box.x} ${box.y} ${box.w} ${box.h}`)
  svg.setAttribute('width', '100%')
  svg.setAttribute('height', '100%')
  svg.setAttribute('preserveAspectRatio', 'xMidYMid meet')
  svg.setAttribute('aria-hidden', 'true')
  // letterbox in the drawing's own background colour (its first full-size rect), so zooming out stays seamless
  const first = svg.querySelector('rect')
  const bg = first && parseFloat(first.getAttribute('width') ?? '0') >= box.w * 0.95 ? first.getAttribute('fill') : null
  return { markup: new XMLSerializer().serializeToString(svg), box, bg: bg && /^#[0-9a-f]{3,8}$/i.test(bg) ? bg : null }
}

const num = (v: unknown) => (typeof v === 'number' && isFinite(v) ? v : undefined)
const pair = (v: unknown) => (Array.isArray(v) && v.length >= 2 && v.every((x) => typeof x === 'number') ? (v as number[]) : undefined)

export default function LayoutViewer({ run }: { run: RunDetail | null }) {
  const id = run?.layout ? run.id : null
  const svg = useAsync(id ? () => api.layoutSvg(id) : null, [id])
  const clean = useMemo(() => (svg.data ? sanitize(svg.data) : null), [svg.data])
  const L = run?.layout ?? null
  // layout.json (etch_flow.layout): die_w_um/die_h_um, utilisation, rows, bands{layer:{x0_um,w_um}}, classes, hpwl_*, note
  const die = num(L?.die_w_um) != null ? [num(L?.die_w_um)!, num(L?.die_h_um) ?? num(L?.die_w_um)!] : pair(L?.die_um)
  const cells = num(L?.cells) ?? run?.synth?.cells
  const util = num(L?.utilisation) ?? num(L?.utilization)
  const rows = num(L?.rows)
  const hpwl = num(L?.hpwl_um)
  const hpwlRand = num(L?.hpwl_random_um)
  const classes = L?.classes && typeof L.classes === 'object' ? Object.entries(L.classes as Record<string, number>).filter(([, v]) => typeof v === 'number') : []
  const bands = L?.bands && typeof L.bands === 'object' ? Object.values(L.bands as Record<string, { x0_um: number; w_um: number }>) : []
  const widest = bands.filter((b) => typeof b?.w_um === 'number').sort((a, b) => b.w_um - a.w_um)[0]
  const focus = die ? { x: widest ? widest.x0_um + widest.w_um / 2 : die[0] / 2, y: die[1] / 2 } : null
  const note = typeof L?.note === 'string' ? L.note : null

  return (
    <Sheet id="layout" kicker="Silicon" title="The chip" anno="GET /api/runs/{id}/layout.svg"
      lede="Every rectangle is a SKY130 standard cell, and every cell is a piece of the trained network. Drag to pan; click it, then scroll to zoom.">
      {!run ? <Empty>Select a run to see its die.</Empty>
        : !L ? <Empty>This run has no layout yet. It appears once the layout stage finishes.</Empty>
          : svg.error ? <Empty>The layout image could not be loaded ({svg.error}).</Empty>
            : (
              <div className="grid gap-8 xl:grid-cols-[minmax(0,1fr)_260px]">
                {clean ? <Viewer key={run.id} markup={clean.markup} box={clean.box} bg={clean.bg} die={die} focus={focus} />
                  : <div className="flex h-[560px] items-center justify-center rounded-xl border border-rule bg-sheet text-[13px] text-mute">{svg.loading ? 'Loading layout…' : 'The layout file is not a valid SVG.'}</div>}
                <aside className="flex flex-col gap-5 text-[13px]">
                  <dl className="grid grid-cols-2 gap-x-4 gap-y-4 xl:grid-cols-1">
                    <Item k="Die" v={die ? `${fmtNum(die[0], 0)} × ${fmtNum(die[1], 0)}` : DASH} u="µm" />
                    <Item k="Placed cells" v={fmtInt(cells)} />
                    <Item k="Cell area" v={fmtInt(run.synth?.area_um2)} u="µm²" />
                    <Item k="Core utilisation" v={util != null ? fmtPct(util, 0) : DASH} u={util != null ? '%' : undefined} />
                    {rows ? <Item k="Placement rows" v={fmtInt(rows)} u="× 2.72 µm" /> : null}
                    {hpwl && hpwlRand ? <Item k="Wirelength vs random" v={`${fmtNum(hpwlRand / hpwl, 1)}×`} u="shorter" /> : null}
                  </dl>
                  {classes.length ? (
                    <div>
                      <div className="anno mb-2">Cells by kind</div>
                      <ul className="flex flex-col">
                        {classes.map(([k, v]) => (
                          <li key={k} className="flex items-baseline justify-between border-t border-rule py-1.5"><span className="text-ink-2">{k}</span><span className="num">{fmtInt(v)}</span></li>
                        ))}
                      </ul>
                    </div>
                  ) : null}
                  <p className="rounded-xl border border-rule bg-sheet px-4 py-3 text-[13px] leading-5 text-ink-2">
                    {note ?? 'Placement preview: cells sit in rows at their real sizes, wires are not drawn. The routed, timing-signed GDS comes from OpenLane, which runs only where Docker is available.'}
                  </p>
                </aside>
              </div>
            )}
    </Sheet>
  )
}

function Item({ k, v, u }: { k: string; v: string; u?: string }) {
  return (
    <div>
      <dt className="anno">{k}</dt>
      <dd className="stat mt-1.5 text-[22px] leading-7">{v}{u ? <span className="num ml-1.5 text-[11px] font-normal tracking-normal text-mute">{u}</span> : null}</dd>
    </div>
  )
}

function Viewer({ markup, box, bg, die, focus }: { markup: string; box: Box; bg: string | null; die?: number[]; focus: { x: number; y: number } | null }) {
  const host = useRef<HTMLDivElement>(null)
  const view = useRef<Box>(box)
  const anim = useRef(0)
  const reduce = usePrefersReducedMotion()
  const [vis, setVis] = useState<Box>(box) // for scale bar + minimap, updated per frame
  // etch_flow.layout draws in µm (die at the origin); without a die size we can't calibrate a scale bar
  const upm = die ? 1 : null

  const apply = useCallback((b: Box) => {
    view.current = b
    host.current?.querySelector('svg')?.setAttribute('viewBox', `${b.x} ${b.y} ${b.w} ${b.h}`)
    setVis(b)
  }, [])

  const clamp = useCallback((b: Box): Box => {
    const w = Math.min(Math.max(b.w, box.w / 400), box.w * 1.5)
    const h = (w / b.w) * b.h
    return {
      w, h,
      x: Math.min(Math.max(b.x, box.x - w * 0.5), box.x + box.w - w * 0.5),
      y: Math.min(Math.max(b.y, box.y - h * 0.5), box.y + box.h - h * 0.5),
    }
  }, [box])

  const tween = useCallback((to: Box) => {
    cancelAnimationFrame(anim.current)
    const from = view.current
    if (reduce) return apply(to)
    const t0 = performance.now()
    const D = 900
    const step = (t: number) => {
      const p = Math.min(1, (t - t0) / D)
      const e = p < 0.5 ? 4 * p * p * p : 1 - Math.pow(-2 * p + 2, 3) / 2
      // interpolate zoom in log space so the dive feels even
      const w = Math.exp(Math.log(from.w) + (Math.log(to.w) - Math.log(from.w)) * e)
      const h = (w / to.w) * to.h
      const cx = from.x + from.w / 2 + (to.x + to.w / 2 - from.x - from.w / 2) * e
      const cy = from.y + from.h / 2 + (to.y + to.h / 2 - from.y - from.h / 2) * e
      apply({ x: cx - w / 2, y: cy - h / 2, w, h })
      if (p < 1) anim.current = requestAnimationFrame(step)
    }
    anim.current = requestAnimationFrame(step)
  }, [apply, reduce])

  const zoomAt = useCallback((factor: number, cx?: number, cy?: number) => {
    const v = view.current
    const px = cx ?? v.x + v.w / 2
    const py = cy ?? v.y + v.h / 2
    const w = v.w * factor
    const h = v.h * factor
    apply(clamp({ x: px - (px - v.x) * factor, y: py - (py - v.y) * factor, w, h }))
  }, [apply, clamp])

  // Map a client point to svg user units via the live CTM.
  const toSvg = (clientX: number, clientY: number) => {
    const svg = host.current?.querySelector('svg')
    const m = svg?.getScreenCTM()
    if (!svg || !m) return null
    const p = new DOMPoint(clientX, clientY).matrixTransform(m.inverse())
    return p
  }

  useEffect(() => {
    const el = host.current
    if (!el) return
    const onWheel = (e: WheelEvent) => {
      // Don't hijack page scrolling: wheel zooms only once the viewer is engaged (clicked/focused) or with Ctrl/⌘.
      if (!engaged.current && !e.ctrlKey && !e.metaKey) return
      e.preventDefault()
      cancelAnimationFrame(anim.current)
      const p = toSvg(e.clientX, e.clientY)
      zoomAt(Math.exp(e.deltaY * 0.0015), p?.x, p?.y)
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => el.removeEventListener('wheel', onWheel)
  }, [zoomAt])

  useEffect(() => () => cancelAnimationFrame(anim.current), [])

  const [size, setSize] = useState({ w: 0, h: 0 })
  useEffect(() => {
    const el = host.current
    if (!el) return
    const ro = new ResizeObserver(([e]) => setSize({ w: e.contentRect.width, h: e.contentRect.height }))
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  const drag = useRef<{ x: number; y: number } | null>(null)
  const engaged = useRef(false)
  const [isEngaged, setEngaged] = useState(false)
  const engage = (on: boolean) => { engaged.current = on; setEngaged(on) }
  const onDown = (e: React.PointerEvent) => {
    engage(true)
    cancelAnimationFrame(anim.current)
    drag.current = { x: e.clientX, y: e.clientY }
    e.currentTarget.setPointerCapture(e.pointerId)
  }
  const onMove = (e: React.PointerEvent) => {
    if (!drag.current || !host.current) return
    const r = host.current.getBoundingClientRect()
    const v = view.current
    const s = Math.max(v.w / r.width, v.h / r.height)
    const dx = (e.clientX - drag.current.x) * s
    const dy = (e.clientY - drag.current.y) * s
    drag.current = { x: e.clientX, y: e.clientY }
    apply(clamp({ ...v, x: v.x - dx, y: v.y - dy }))
  }
  const onUp = () => { drag.current = null }

  const fit = () => tween(box)
  const toCells = () => {
    // ~60 µm window in the middle of the biggest layer band: single cells and rows become legible
    const cx = focus?.x ?? box.x + box.w / 2
    const cy = focus?.y ?? box.y + box.h / 2
    const w = upm ? 60 * upm : box.w / 8
    const r = host.current?.getBoundingClientRect()
    const h = r ? (w * r.height) / r.width : w * 0.6
    tween({ x: cx - w / 2, y: cy - h / 2, w, h })
  }
  const onKey = (e: React.KeyboardEvent) => {
    const v = view.current
    const k = e.key
    if (k === '+' || k === '=') zoomAt(0.8)
    else if (k === '-') zoomAt(1.25)
    else if (k === '0') fit()
    else if (k.startsWith('Arrow')) {
      const d = 0.1
      apply(clamp({ ...v, x: v.x + (k === 'ArrowRight' ? v.w * d : k === 'ArrowLeft' ? -v.w * d : 0), y: v.y + (k === 'ArrowDown' ? v.h * d : k === 'ArrowUp' ? -v.h * d : 0) }))
    } else return
    e.preventDefault()
  }

  const zoom = box.w / vis.w
  const bar = scaleBar(upm, vis, size)

  return (
    <div className="relative rounded-2xl border border-rule bg-sheet p-1.5 dark:border-rule-2">
      <div
        ref={host}
        className="relative h-[clamp(380px,62vh,600px)] cursor-grab touch-none overflow-hidden rounded-xl [contain:strict] active:cursor-grabbing [&_svg]:block"
        style={{ background: bg ?? '#f6f5f0' }}
        onPointerDown={onDown} onPointerMove={onMove} onPointerUp={onUp} onPointerCancel={onUp} onKeyDown={onKey}
        onPointerLeave={() => { if (!drag.current) engage(false) }} onFocus={() => engage(true)} onBlur={() => engage(false)}
        tabIndex={0} role="img" aria-label="Chip layout. Use plus and minus to zoom, arrow keys to pan, zero to fit."
        dangerouslySetInnerHTML={{ __html: markup }}
      />
      <div className="pointer-events-none absolute inset-x-1.5 top-1.5" style={{ height: 'clamp(380px,62vh,600px)' }}>
        <Minimap box={box} vis={vis} />
      </div>
      {/* toolbar under the plate, so it never covers the drawing's own legend */}
      <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-2 px-2.5 pb-1 pt-2.5">
        <div className="flex items-end gap-5">
          {bar ? (
            <div aria-label={`Scale bar ${bar.label}`}>
              <div className="h-1.5 border-x border-b border-ink-2" style={{ width: bar.px }} />
              <div className="num mt-0.5 text-[11px] text-ink">{bar.label}</div>
            </div>
          ) : null}
          <span className="num text-[12px] text-ink-2">{zoom >= 10 ? zoom.toFixed(0) : zoom.toFixed(1)}×</span>
          <span className="hidden text-[12px] text-mute sm:inline">{isEngaged ? 'Scroll to zoom, drag to pan, 0 to fit' : 'Click the die, then scroll to zoom'}</span>
        </div>
        <div className="flex items-center gap-2">
          <div className="flex h-[30px] items-center rounded-full border border-rule-2 bg-paper">
            <button type="button" className="h-full w-9 rounded-l-full text-[16px] text-ink-2 transition-colors hover:bg-hover hover:text-ink" onClick={() => zoomAt(0.7)} aria-label="Zoom in">+</button>
            <span aria-hidden className="h-4 w-px bg-rule-2" />
            <button type="button" className="h-full w-9 rounded-r-full text-[16px] text-ink-2 transition-colors hover:bg-hover hover:text-ink" onClick={() => zoomAt(1 / 0.7)} aria-label="Zoom out">−</button>
          </div>
          <button type="button" className="btn btn-sm" onClick={fit}>Whole die</button>
          <button type="button" className="btn btn-primary btn-sm" onClick={toCells}>Zoom to cells</button>
        </div>
      </div>
    </div>
  )
}

/** Pick a round µm length about 120 px long on screen. `unitsPerPx` follows preserveAspectRatio="meet". */
function scaleBar(upm: number | null, vis: Box, size: { w: number; h: number }) {
  if (!upm || !size.w) return null
  const unitsPerPx = Math.max(vis.w / size.w, vis.h / size.h)
  const umPerPx = unitsPerPx / upm
  let best = 0.1
  for (let e = -1; e < 5; e++) for (const s of [1, 2, 5]) { const v = s * 10 ** e; if (v / umPerPx <= 130) best = v }
  return { px: best / umPerPx, label: best >= 1000 ? `${best / 1000} mm` : `${best} µm` }
}

function Minimap({ box, vis }: { box: Box; vis: Box }) {
  if (vis.w >= box.w * 0.98) return null
  const W = 96
  const H = (W * box.h) / box.w
  const s = W / box.w
  return (
    <svg aria-hidden width={W} height={H} className="absolute bottom-3 right-3 rounded-[3px] border border-black/20 bg-white/85 shadow-[0_4px_16px_rgb(0_0_0/0.25)]">
      <rect x={(vis.x - box.x) * s} y={(vis.y - box.y) * s} width={Math.max(2, vis.w * s)} height={Math.max(2, vis.h * s)} fill="#0a0a0a" fillOpacity="0.1" stroke="#0a0a0a" />
    </svg>
  )
}
