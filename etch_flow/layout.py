"""Placement preview of the SKY130-mapped netlist -> layout.gds (gdstk) + layout.svg + layout.json.

Real cell footprints (liberty area / 2.72 um row height, snapped to the 0.46 um site), real rows,
die sized for ~55 % core utilisation. Placement: one vertical band per pipeline layer so the chip
reads left -> right like the network, then a few barycentric passes (each cell moves toward the mean
position of the cells it connects to) to cut wirelength. Not legal-routed, no CTS: a preview.
"""
import json
import math
import random
from collections import defaultdict
from pathlib import Path

from .synth import analyse, load_netlist

ROW_H, SITE_W, UTIL = 2.72, 0.46, 0.55
GDS_LAYERS = {"boundary": (235, 4), "met1_rails": (68, 20), "met4_stripes": (71, 20), "pins": (69, 20),
              "pin_text": (69, 5), "logic": (200, 0), "flop": (201, 0), "buffer": (202, 0)}
# light "paper" palette, matches the dashboard; red is reserved for attacks there
PALETTE = ["#1f4e79", "#2f7d8c", "#6b5ca5", "#b07a1f", "#5b7f3a", "#8c4f6b", "#3d6fb3", "#7a6a3a"]


def cell_class(t: str, info: dict) -> str:
    if info["ff"]:
        return "flop"
    base = t.replace("sky130_fd_sc_hd__", "")
    return "buffer" if base.startswith(("buf", "clkbuf", "inv", "clkinv")) else "logic"


def place(cells: dict, widths: dict, layer: dict, nbrs: dict, core_w: float, rows: int, iters: int = 4):
    """-> {inst: (x, y)} lower-left corners, inside the core (origin 0,0)."""
    labels = sorted({layer[c] for c in cells},
                    key=lambda s: (s != "other", s == "argmax", int(s[5:]) if s.startswith("layer") else 0))
    band_cells = {lb: [c for c in cells if layer[c] == lb] for lb in labels}
    total = sum(widths.values())
    bands, x = {}, 0.0
    for lb in labels:
        w = core_w * sum(widths[c] for c in band_cells[lb]) / total
        bands[lb] = (x, w)
        x += w
    rng = random.Random(0)
    key = {c: rng.random() for c in cells}
    pos = {}
    for it in range(iters + 1):
        for lb in labels:
            x0, bw = bands[lb]
            cs = sorted(band_cells[lb], key=key.get)
            quota = sum(widths[c] for c in cs) / rows
            row_of, r, used = [], 0, 0.0
            for c in cs:                      # pour cells, sorted by key, bottom row -> top row
                if used + widths[c] / 2 > quota * (r + 1) and r < rows - 1:
                    r += 1
                row_of.append((r, c))
                used += widths[c]
            by_row = defaultdict(list)
            for r, c in row_of:
                by_row[r].append(c)
            for r, rc in by_row.items():      # within a row: order by neighbours' x, spread evenly
                rc.sort(key=lambda c: (sum(pos[n][0] for n in nbrs[c]) / len(nbrs[c])) if it and nbrs[c] else key[c])
                gap = max(0.0, bw - sum(widths[c] for c in rc)) / (len(rc) + 1)
                xx = x0 + gap
                for c in rc:
                    xs = x0 + round((xx - x0) / SITE_W) * SITE_W
                    pos[c] = (min(xs, x0 + bw - widths[c]), r * ROW_H)
                    xx += widths[c] + gap
        key = {c: (sum(pos[n][1] for n in nbrs[c]) / len(nbrs[c]) if nbrs[c] else pos[c][1]) for c in cells}
    return pos, bands


def hpwl(nets: list, pos: dict, widths: dict) -> float:
    total = 0.0
    for members in nets:
        xs = [pos[c][0] + widths[c] / 2 for c in members]
        ys = [pos[c][1] + ROW_H / 2 for c in members]
        total += max(xs) - min(xs) + max(ys) - min(ys)
    return total


def nice_scale(w: float) -> float:
    for s in (1, 2, 5, 10, 20, 50, 100, 200, 500, 1000):
        if s >= w / 6:
            return s
    return 1000


def write_svg(path, die_w, die_h, margin, core_w, rows, cells, pos, widths, layer, klass, bands, pins, stats, stripes):
    lw = die_w * 0.42                       # legend panel width
    fs = max(die_w, die_h) / 55             # base font size (um)
    W, H = die_w + lw, die_h + 3 * fs
    labels = list(bands)
    colour = {lb: ("#8f8b80" if lb == "other" else PALETTE[i % len(PALETTE)]) for i, lb in enumerate(
        [lb for lb in labels if lb != "other"])}
    colour["other"] = "#8f8b80"
    o = [f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="{-fs:.2f} {-fs:.2f} {W + 2 * fs:.2f} {H + fs:.2f}" '
         f'font-family="ui-monospace,Menlo,Consolas,monospace">',
         f'<rect x="{-fs:.2f}" y="{-fs:.2f}" width="{W + 2 * fs:.2f}" height="{H + fs:.2f}" fill="#f2f1ec"/>',
         f'<rect x="0" y="0" width="{die_w:.2f}" height="{die_h:.2f}" fill="#fbfaf7" stroke="#62666d" stroke-width="{fs / 8:.3f}"/>']
    # SVG y grows downward: flip so row 0 is at the bottom like a real layout
    fy = lambda y: die_h - y
    for lb in labels:                        # band tint
        x0, bw = bands[lb]
        o.append(f'<rect x="{margin + x0:.2f}" y="{margin:.2f}" width="{bw:.2f}" height="{rows * ROW_H:.2f}" '
                 f'fill="{colour[lb]}" opacity="0.06"/>')
        if bw > 4 * fs:                      # band caption in the top margin
            o.append(f'<text x="{margin + x0 + bw / 2:.2f}" y="{margin * 0.62:.2f}" fill="{colour[lb]}" '
                     f'font-size="{min(fs, margin * 0.5):.2f}" text-anchor="middle">{lb}</text>')
    # rails (met1) at every row boundary, stripes (met4)
    rails = "".join(f"M{margin:.2f} {fy(margin + r * ROW_H):.2f}h{core_w:.2f}" for r in range(rows + 1))
    o.append(f'<path d="{rails}" stroke="#d9d6cc" stroke-width="{ROW_H * 0.06:.3f}"/>')
    st = "".join(f"M{margin + sx:.2f} {fy(margin):.2f}V{fy(margin + rows * ROW_H):.2f}" for sx in stripes)
    o.append(f'<path d="{st}" stroke="#a39f93" stroke-opacity="0.35" stroke-width="{ROW_H * 0.5:.3f}"/>')
    paths = defaultdict(list)
    for c in cells:
        x, y = pos[c]
        w = max(widths[c] - 0.12, 0.2)
        paths[(layer[c], klass[c] == "flop")].append(
            f"M{margin + x + 0.06:.2f} {fy(margin + y + ROW_H - 0.2):.2f}h{w:.2f}v{ROW_H - 0.4:.2f}h{-w:.2f}z")
    for (lb, flop), ds in sorted(paths.items()):
        extra = f' stroke="#16181b" stroke-width="{ROW_H * 0.08:.3f}" fill-opacity="1"' if flop else ' fill-opacity="0.78"'
        o.append(f'<path d="{"".join(ds)}" fill="{colour[lb]}"{extra}/>')
    for name, (x, y, side) in pins.items():  # IO pins
        o.append(f'<rect x="{x - 0.6:.2f}" y="{fy(y) - 0.6:.2f}" width="1.2" height="1.2" fill="#16181b"/>')
    # die labels + scale bar
    sb = nice_scale(die_w)
    yb = die_h + 1.6 * fs
    o.append(f'<path d="M0 {yb:.2f}h{sb}" stroke="#16181b" stroke-width="{fs / 5:.3f}"/>'
             f'<text x="{sb + fs / 2:.2f}" y="{yb + fs / 3:.2f}" fill="#16181b" font-size="{fs:.2f}">{sb:g} µm</text>'
             f'<text x="{die_w:.2f}" y="{yb + fs / 3:.2f}" fill="#62666d" font-size="{fs * 0.8:.2f}" text-anchor="end">'
             f'die {die_w:.1f} × {die_h:.1f} µm</text>')
    # legend
    lx, ly = die_w + 2 * fs, 1.5 * fs
    o.append(f'<text x="{lx:.2f}" y="{ly:.2f}" fill="#16181b" font-size="{fs * 1.3:.2f}" font-weight="700">etch_firewall</text>')
    ly += 1.4 * fs
    o.append(f'<text x="{lx:.2f}" y="{ly:.2f}" fill="#62666d" font-size="{fs * 0.8:.2f}">SkyWater SKY130 HD · placement preview</text>')
    ly += 2.0 * fs
    for lb in labels:
        n = sum(1 for c in cells if layer[c] == lb)
        o.append(f'<rect x="{lx:.2f}" y="{ly - 0.8 * fs:.2f}" width="{fs:.2f}" height="{fs:.2f}" fill="{colour[lb]}"/>'
                 f'<text x="{lx + 1.6 * fs:.2f}" y="{ly:.2f}" fill="#16181b" font-size="{fs:.2f}">{lb}  ·  {n} cells</text>')
        ly += 1.5 * fs
    ly += 0.5 * fs
    o.append(f'<rect x="{lx:.2f}" y="{ly - 0.8 * fs:.2f}" width="{fs:.2f}" height="{fs:.2f}" fill="#d9d6cc" '
             f'stroke="#16181b" stroke-width="{fs / 8:.3f}"/><text x="{lx + 1.6 * fs:.2f}" y="{ly:.2f}" fill="#16181b" '
             f'font-size="{fs:.2f}">outlined = flip-flop</text>')
    ly += 1.5 * fs
    o.append(f'<path d="M{lx:.2f} {ly - 0.3 * fs:.2f}h{fs:.2f}" stroke="#a39f93" stroke-width="{fs / 3:.3f}" stroke-opacity="0.6"/>'
             f'<text x="{lx + 1.6 * fs:.2f}" y="{ly:.2f}" fill="#16181b" font-size="{fs:.2f}">power stripes (met4)</text>')
    ly += 2.2 * fs
    for line in stats:
        o.append(f'<text x="{lx:.2f}" y="{ly:.2f}" fill="#3d4148" font-size="{fs * 0.9:.2f}">{line}</text>')
        ly += 1.3 * fs
    o.append(f'<text x="{lx:.2f}" y="{die_h:.2f}" fill="#8f8b80" font-size="{fs * 0.75:.2f}">'
             f'pipeline flows left → right · not routed</text></svg>')
    Path(path).write_text("\n".join(o), encoding="utf-8")


def layout(run_dir, log=print) -> dict:
    import gdstk

    run_dir = Path(run_dir)
    cfg_p, syn_p = run_dir / "config.json", run_dir / "synth.json"
    cfg = json.loads(cfg_p.read_text()) if cfg_p.exists() else {}
    syn = json.loads(syn_p.read_text()) if syn_p.exists() else {}
    net = load_netlist(run_dir / "netlist_sky130.json")
    a = analyse(net, len(cfg["hidden"]) + 1 if "hidden" in cfg else None)
    cells, info = net["cells"], a["info"]
    widths = {c: max(1, math.ceil(info[t]["area"] / ROW_H / SITE_W - 1e-6)) * SITE_W for c, (t, _) in cells.items()}
    klass = {c: cell_class(t, info[t]) for c, (t, _) in cells.items()}

    # nets as cell lists (skip huge fanout nets, e.g. reset, for the placement pull)
    members = defaultdict(set)
    for c, (_, conn) in cells.items():
        for b in conn.values():
            if isinstance(b, int):
                members[b].add(c)
    nets = [list(m) for m in members.values() if len(m) > 1]
    nbrs = defaultdict(list)
    for m in nets:
        if len(m) <= 32:
            for c in m:
                nbrs[c].extend(n for n in m if n != c)

    cell_area = sum(widths.values()) * ROW_H
    core_side = math.sqrt(cell_area / UTIL)
    rows = max(2, math.ceil(core_side / ROW_H))
    core_w = math.ceil(cell_area / UTIL / (rows * ROW_H) / SITE_W) * SITE_W
    margin = max(5.0, round(0.04 * core_w, 1))
    die_w, die_h = core_w + 2 * margin, rows * ROW_H + 2 * margin

    log(f"[layout] {len(cells)} cells on {rows} rows, core {core_w:.1f} x {rows * ROW_H:.1f} um")
    rng = random.Random(1)
    pos0 = {c: (rng.uniform(0, core_w - widths[c]), rng.randrange(rows) * ROW_H) for c in cells}
    pos, bands = place(cells, widths, a["layer"], nbrs, core_w, rows)
    wl0, wl = hpwl(nets, pos0, widths), hpwl(nets, pos, widths)
    log(f"[layout] HPWL {wl0 / 1000:.1f} mm (random) -> {wl / 1000:.1f} mm (layer bands + barycentric)")

    # IO pins: inputs on the left edge, outputs on the right edge
    pins = {}
    for side, d in (("W", "input"), ("E", "output")):
        bits = [(n, i) for n, (dd, bs) in net["ports"].items() if dd == d for i in range(len(bs))]
        for k, (n, i) in enumerate(bits):
            label = n if len(net["ports"][n][1]) == 1 else f"{n}[{i}]"
            y = margin + (k + 1) * rows * ROW_H / (len(bits) + 1)
            pins[label] = (0.0 if side == "W" else die_w, y, side)
    n_stripes = max(2, round(core_w / 50))
    stripes = [core_w * (k + 0.5) / n_stripes for k in range(n_stripes)]

    # ---- GDS
    lib = gdstk.Library("ETCH", unit=1e-6, precision=1e-9)
    top = lib.new_cell("etch_firewall")
    L = GDS_LAYERS
    top.add(gdstk.rectangle((0, 0), (die_w, die_h), layer=L["boundary"][0], datatype=L["boundary"][1]))
    for r in range(rows + 1):
        y = margin + r * ROW_H
        top.add(gdstk.rectangle((margin, y - 0.24), (margin + core_w, y + 0.24), layer=L["met1_rails"][0],
                                datatype=L["met1_rails"][1]))
    for sx in stripes:
        top.add(gdstk.rectangle((margin + sx - 0.8, margin), (margin + sx + 0.8, margin + rows * ROW_H),
                                layer=L["met4_stripes"][0], datatype=L["met4_stripes"][1]))
    for c in cells:
        x, y = pos[c]
        ly, dt = L[klass[c]]
        top.add(gdstk.rectangle((margin + x, margin + y), (margin + x + widths[c], margin + y + ROW_H), layer=ly, datatype=dt))
    for name, (x, y, side) in pins.items():
        top.add(gdstk.rectangle((x - 0.5, y - 0.5), (x + 0.5, y + 0.5), layer=L["pins"][0], datatype=L["pins"][1]))
        top.add(gdstk.Label(name, (x, y), layer=L["pin_text"][0], texttype=L["pin_text"][1]))
    lib.write_gds(run_dir / "layout.gds")

    util = cell_area / (core_w * rows * ROW_H)
    stats = [f"{len(cells)} cells · {len(a['flops'])} flops",
             f"cell area {syn.get('area_um2', cell_area):,.0f} µm²",
             f"core utilisation {util * 100:.0f} %"]
    if syn.get("fmax_mhz"):
        stats.append(f"fmax {syn['fmax_mhz']:.0f} MHz (pre-layout STA)")
    write_svg(run_dir / "layout.svg", die_w, die_h, margin, core_w, rows, cells, pos, widths, a["layer"],
              klass, bands, pins, stats, stripes)

    res = {"die_w_um": round(die_w, 2), "die_h_um": round(die_h, 2), "core_w_um": round(core_w, 2),
           "core_h_um": round(rows * ROW_H, 2), "rows": rows, "cells": len(cells),
           "utilisation": round(util, 3), "hpwl_um": round(wl, 1), "hpwl_random_um": round(wl0, 1),
           "bands": {lb: {"x0_um": round(margin + x0, 2), "w_um": round(w, 2)} for lb, (x0, w) in bands.items()},
           "classes": {k: sum(1 for c in klass.values() if c == k) for k in ("logic", "flop", "buffer")},
           "gds_layers": {k: list(v) for k, v in GDS_LAYERS.items()},
           "note": ("Placement preview, not routed: real SKY130 HD cell footprints on 2.72 um rows with "
                    "per-layer bands + barycentric wirelength reduction; no legal detailed placement, CTS or "
                    "routing. Cell boxes use annotation GDS layers 200-202 (not PDK layers). Signoff GDS "
                    "requires OpenLane (Docker).")}
    (run_dir / "layout.json").write_text(json.dumps(res, indent=2))
    log(f"[layout] die {die_w:.1f} x {die_h:.1f} um, util {util * 100:.0f} % -> layout.gds, layout.svg")
    return res
