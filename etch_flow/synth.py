"""Yosys (yowasp, WebAssembly) + ABC synthesis of etch_firewall onto SKY130 HD cells, plus a small
liberty-NLDM static timing analysis and per-pipeline-layer area attribution.

Timing method (why not ABC `stime`): ABC only sees the combinational logic between flops (no
clk->Q, no setup) and uses its own load model. We instead time the *mapped* netlist in Python: every arc delay/slew comes from
the SKY130 tt liberty tables at the real input slew and the real load (sum of sink pin caps + the
library's own 'Small' wire-load model). Clock is ideal, primary inputs arrive at t=0 with
NOMINAL_SLEW, endpoints are flop D pins (+ setup time from the liberty) and output ports. Rise/fall
are merged worst-case (slightly pessimistic). Pre-layout: no extracted wire RC, no clock skew.
"""
import json
import re
import subprocess
import sys
import time
from collections import defaultdict, deque
from pathlib import Path

from . import pdk

NOMINAL_SLEW = 0.1  # ns, clock + primary-input transition
YOSYS = [sys.executable, "-c", "import yowasp_yosys; yowasp_yosys._run_yosys_argv()"]
# ABC: delay-driven &nf mapping, then buffer high-fanout nets (incl. flop outputs = ABC primary inputs,
# `buffer -p`) and gate up/down-sizing against the clock period. Driver/load as in OpenLane's synth.
# (Yosys' stock liberty script adds scorr/dret, which are no-ops here: ABC never sees the flops.)
ABC = "+strash;&get,-n;&fraig,-x;&put;dc2;strash;&get,-n;&dch,-f;&nf,-D,{ps};&put;buffer,-p;upsize,-D,{ps};dnsize,-D,{ps}"
CONSTR = "set_driving_cell sky130_fd_sc_hd__inv_2\nset_load 0.033442\n"
SCRIPT = """read_verilog etch_firewall.v
synth -top etch_firewall -flatten
opt_clean
stat
write_verilog -noattr netlist_generic.v
dfflibmap -liberty {lib}
abc -liberty {lib} -constr abc.constr -script {abc}
opt_clean -purge
stat -liberty {lib}
write_verilog -noattr netlist_sky130.v
write_json netlist_sky130.json
"""


def run_yosys(run_dir: Path, script: str, log=print):
    """Run yowasp-yosys on synth.ys in run_dir; full log -> synth.log, pass headers streamed to `log`.
    (yowasp's stdout is unreliable when piped, so we follow the log file instead.)"""
    (run_dir / "synth.ys").write_text(script)
    logf = run_dir / "synth.log"
    logf.unlink(missing_ok=True)
    p = subprocess.Popen([*YOSYS, "-q", "-l", "synth.log", "-s", "synth.ys"], cwd=run_dir,
                         stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
    f, buf, tail, errors = None, "", deque(maxlen=30), []
    while True:
        done = p.poll() is not None
        if f is None and logf.exists():
            f = logf.open(errors="replace")
        if f:
            buf += f.read()
            *lines, buf = buf.split("\n")
            for line in lines + ([buf] if done else []):
                tail.append(line)
                if re.match(r"^\d+\. Executing", line):
                    log(f"[synth] {line.strip()}")
                if line.startswith("ERROR"):
                    errors.append(line)
        if done:
            break
        time.sleep(0.5)
    if f:
        f.close()
    out = p.stdout.read()
    if p.returncode or errors:
        raise RuntimeError("yosys failed:\n" + "\n".join(errors + list(tail) + out.splitlines()[-10:]))


# ---------------------------------------------------------------- netlist helpers (shared with layout)
def load_netlist(path: Path) -> dict:
    """Yosys JSON -> {'cells': {inst: (type, {pin: bit})}, 'ports': {name: (dir, [bits])}, 'names': {bit: str}}.
    Bits are ints (nets) or '0'/'1'/'x' constants."""
    mods = json.loads(Path(path).read_text())["modules"]
    mod = next((m for m in mods.values() if int(m.get("attributes", {}).get("top", "0"), 2)), None) \
        or next(iter(mods.values()))
    names = {}
    for n, nn in sorted(mod["netnames"].items(), key=lambda kv: kv[1].get("hide_name", 0), reverse=True):
        for i, b in enumerate(nn["bits"]):
            names[b] = n if len(nn["bits"]) == 1 else f"{n}[{i}]"  # visible names overwrite hidden ones
    cells = {k: (c["type"], {p: bits[0] for p, bits in c["connections"].items() if bits})
             for k, c in mod["cells"].items() if c["type"] != "$scopeinfo"}
    ports = {n: (p["direction"], p["bits"]) for n, p in mod["ports"].items()}
    return {"cells": cells, "ports": ports, "names": names}


def analyse(net: dict, n_layers: int | None = None) -> dict:
    """Connectivity, topological order, liberty info and pipeline-layer label of every cell."""
    cells = net["cells"]
    unmapped = {t for t, _ in cells.values() if not t.startswith("sky130_fd_sc_hd__")}
    if unmapped:
        raise RuntimeError(f"netlist has cells not mapped to SKY130: {sorted(unmapped)}")
    info = {t: pdk.cell_info(t) for t in {t for t, _ in cells.values()}}
    drv, sinks = {}, defaultdict(list)
    for inst, (t, conn) in cells.items():
        for pin, b in conn.items():
            if isinstance(b, str):
                continue
            if info[t]["pins"][pin]["dir"] == "output":
                drv[b] = inst
            else:
                sinks[b].append((inst, pin))
    po_bits = {b for d, bits in net["ports"].values() if d == "output" for b in bits}
    flops = {i for i, (t, _) in cells.items() if info[t]["ff"]}

    # Kahn topological order of the combinational cells
    deps = {i: {drv[b] for p, b in conn.items() if b in drv and drv[b] not in flops
                and info[t]["pins"][p]["dir"] != "output"}
            for i, (t, conn) in cells.items() if i not in flops}
    users = defaultdict(list)
    for i, ds in deps.items():
        for d in ds:
            users[d].append(i)
    left = {i: len(ds) for i, ds in deps.items()}
    order = [i for i, n in left.items() if n == 0]
    for i in order:
        for u in users[i]:
            left[u] -= 1
            if left[u] == 0:
                order.append(u)

    # source-flop set of every net -> flop pipeline stage (longest flop-to-flop chain, self loops ignored)
    src = {}
    for i, (t, conn) in cells.items():
        for p, b in conn.items():
            if i in flops and b in drv and drv[b] == i:
                src[b] = frozenset([i])
    for i in order:
        t, conn = cells[i]
        ins = frozenset().union(*(src.get(b, frozenset()) for p, b in conn.items()
                                  if info[t]["pins"][p]["dir"] != "output"))
        for p, b in conn.items():
            if info[t]["pins"][p]["dir"] == "output":
                src[b] = ins
    fsrc = {f: frozenset().union(*(src.get(b, frozenset()) for p, b in cells[f][1].items()
                                   if p in info[cells[f][0]]["setup"])) - {f} for f in flops}
    stage = {}

    def flop_stage(f, seen=()):
        if f not in stage:
            prev = [flop_stage(g, seen + (f,)) for g in fsrc[f] if g not in seen]
            stage[f] = 1 + max(prev, default=0)
        return stage[f]

    for f in flops:
        flop_stage(f)

    def label(s):
        return "argmax" if n_layers and s >= n_layers else f"layer{s}"

    # data cells = combinational cells that (transitively) feed a flop data pin or an output port
    data = set()
    for i in reversed(order):
        t, conn = cells[i]
        outs = [b for p, b in conn.items() if info[t]["pins"][p]["dir"] == "output"]
        if any(b in po_bits or any(s in data or (s in flops and pn in info[cells[s][0]]["setup"])
                                   for s, pn in sinks[b]) for b in outs):
            data.add(i)
    layer = {f: label(stage[f] - 1) for f in flops}
    for i in order:
        t, conn = cells[i]
        out_src = [src.get(b, frozenset()) for p, b in conn.items() if info[t]["pins"][p]["dir"] == "output"]
        layer[i] = label(max((stage[g] for s in out_src for g in s), default=0)) if i in data else "other"
    for i in cells:
        layer.setdefault(i, "other")  # cells stuck in a combinational loop (should not happen)
    return {"info": info, "drv": drv, "sinks": sinks, "flops": flops, "order": order, "po_bits": po_bits,
            "layer": layer, "comb_loop_cells": len(cells) - len(flops) - len(order)}


def sta(net: dict, a: dict) -> dict:
    """Worst register-to-register / input-to-register path delay (ns), NLDM tables, see module doc."""
    cells, info, sinks = net["cells"], a["info"], a["sinks"]

    def load(b):
        return sum(info[cells[i][0]]["pins"][p]["cap"] for i, p in sinks[b]) + \
            pdk.wire_cap(len(sinks[b]) + (b in a["po_bits"]))

    arr, slew, pred = {}, {}, {}

    def drive(inst):
        t, conn = cells[inst]
        for out, rel, kind, tabs in info[t]["arcs"]:
            b = conn.get(out)
            if b is None or isinstance(b, str):
                continue
            in_b = None if kind == "rising_edge" else conn.get(rel)
            a_in = 0.0 if kind == "rising_edge" else arr.get(in_b, 0.0)
            s_in = NOMINAL_SLEW if kind == "rising_edge" else slew.get(in_b, NOMINAL_SLEW)
            c = load(b)
            d = max(pdk.lookup(tabs[k], s_in, c) for k in ("cell_rise", "cell_fall") if k in tabs)
            s = max(pdk.lookup(tabs[k], s_in, c) for k in ("rise_transition", "fall_transition") if k in tabs)
            if a_in + d > arr.get(b, -1.0):
                arr[b], pred[b] = a_in + d, (inst, in_b)
            slew[b] = max(slew.get(b, 0.0), s)

    for f in a["flops"]:
        drive(f)
    for i in a["order"]:
        drive(i)

    worst, end = 0.0, None
    for f in a["flops"]:
        t, conn = cells[f]
        for pin, tabs in info[t]["setup"].items():
            b = conn.get(pin)
            if tabs and isinstance(b, int):
                req = arr.get(b, 0.0) + max(pdk.lookup(tb, NOMINAL_SLEW, slew.get(b, NOMINAL_SLEW)) for tb in tabs)
                if req > worst:
                    worst, end = req, (b, f)
    for b in a["po_bits"]:
        if isinstance(b, int) and arr.get(b, 0.0) > worst:
            worst, end = arr[b], (b, None)

    path, b, start = [], end[0] if end else None, None
    while b in pred:
        inst, b_in = pred[b]
        path.append(cells[inst][0].replace("sky130_fd_sc_hd__", ""))
        start, b = b, b_in
    start = b if b is not None else start  # primary input bit, or the launching flop's Q net

    def q_name(bit, flop):  # name a flop endpoint by its Q net (D nets are anonymous after ABC)
        if flop:
            t, conn = cells[flop]
            bit = next((x for p, x in conn.items() if info[t]["pins"][p]["dir"] == "output"), bit)
        return net["names"].get(bit, str(bit))

    return {"critical_path_ns": round(worst, 4),
            "critical_path": {"from": q_name(start, None) if end else None,
                              "to": q_name(*end) if end else None,
                              "layer": a["layer"].get(end[1]) if end and end[1] else "output",
                              "cells": list(reversed(path))}}


def synth(run_dir, log=print, clock_mhz=None) -> dict:
    run_dir = Path(run_dir)
    cfg_path = run_dir / "config.json"
    cfg = json.loads(cfg_path.read_text()) if cfg_path.exists() else {}
    clock_mhz = float(clock_mhz or cfg.get("clock_mhz") or 100)
    period = 1000.0 / clock_mhz
    if not (run_dir / "etch_firewall.v").exists():
        raise FileNotFoundError(run_dir / "etch_firewall.v")
    lib = pdk.clean_lib(log)

    t0 = time.time()
    log(f"[synth] yosys+abc -> SKY130 HD (tt_025C_1v80), delay target {period:.2f} ns")
    (run_dir / "abc.constr").write_text(CONSTR)
    ps = int(period * 1000)
    run_yosys(run_dir, SCRIPT.format(lib=lib.as_posix(), abc=ABC.format(ps=ps)), log)
    t_yosys = time.time() - t0

    net = load_netlist(run_dir / "netlist_sky130.json")
    n_layers = len(cfg["hidden"]) + 1 if "hidden" in cfg else None
    a = analyse(net, n_layers)
    tm = sta(net, a)
    cells, info = net["cells"], a["info"]
    types, by_layer = defaultdict(int), defaultdict(float)
    for i, (t, _) in cells.items():
        types[t] += 1
        by_layer[a["layer"][i]] += info[t]["area"]
    area = sum(by_layer.values())
    crit = tm["critical_path_ns"]
    res = {
        "cells": len(cells),
        "area_um2": round(area, 2),
        "cell_types": dict(sorted(types.items(), key=lambda kv: -kv[1])),
        "area_by_layer": {k: round(v, 2) for k, v in sorted(by_layer.items())},
        "critical_path_ns": crit,
        "fmax_mhz": round(1000.0 / crit, 1) if crit else None,
        "clock_mhz": clock_mhz,
        "slack_ns": round(period - crit, 4),
        "timing_met": crit <= period,
        "flops": len(a["flops"]),
        "critical_path": tm["critical_path"],
        "synth_seconds": round(time.time() - t0, 1),
        "yosys_seconds": round(t_yosys, 1),
        "liberty": pdk.LIB_NAME,
        "note": ("Post-synthesis, pre-layout estimate: Yosys+ABC mapped to SkyWater SKY130 HD standard cells, "
                 "tt corner (25C, 1.80V). Timing = NLDM liberty STA in etch_flow (ideal clock, inputs at t=0, "
                 "liberty 'Small' wire-load, rise/fall merged worst-case); area = sum of cell areas (no "
                 "placement/routing overhead). Sign-off numbers need OpenLane (OpenROAD/OpenSTA)."),
    }
    if a["comb_loop_cells"]:
        res["note"] += f" WARNING: {a['comb_loop_cells']} cells in combinational loops were not timed."
    (run_dir / "synth.json").write_text(json.dumps(res, indent=2))
    log(f"[synth] {res['cells']} cells, {res['flops']} flops, {res['area_um2']:.0f} um2, critical path "
        f"{crit:.3f} ns -> fmax {res['fmax_mhz']} MHz (slack {res['slack_ns']:+.3f} ns @ {clock_mhz:g} MHz), "
        f"{res['synth_seconds']} s")
    return res
