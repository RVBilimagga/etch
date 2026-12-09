"""Truth tables -> pipelined, synthesisable Verilog-2005 `etch_firewall` (CONTRACTS section 4).

Each neuron's truth table, indexed by the concatenation of the inputs it actually depends on
({in_{F-1}, ..., in_0}, input 0 in the LSBs), is emitted as a reduced shared mux tree.
Before emitting, the compiler
  * propagates constant neurons into the tables that read them,
  * drops inputs a table ignores (shrinks a 4096-row table to 2**live_bits rows),
  * drops neurons nobody downstream reads.
Synthesis (Yosys/ABC) does the logic minimisation; the tree keeps it exact and tractable.
"""
from __future__ import annotations

import numpy as np


def _reduce(table: np.ndarray, srcs: list[int], in_bits: int, consts: dict[int, int]):
    """Fix inputs driven by constants, drop inputs the table ignores.

    Returns (live_srcs, flat_table): flat_table is indexed by the live inputs, live_srcs[0]
    in the LSBs. No live inputs -> flat_table has one entry (the neuron is a constant).
    """
    F, L = len(srcs), 2 ** in_bits
    t = np.transpose(np.asarray(table).reshape((L,) * F), list(range(F - 1, -1, -1)))  # axis k = input k
    live = []
    for k in reversed(range(F)):  # high axes first so lower axis numbers stay valid
        if srcs[k] in consts:
            t = np.take(t, consts[srcs[k]], axis=k)
        elif (t == np.take(t, [0], axis=k)).all():
            t = np.take(t, 0, axis=k)
        else:
            live.append(srcs[k])
    live.reverse()
    return live, np.transpose(t, list(range(t.ndim - 1, -1, -1))).ravel()


def plan(tables: dict) -> list[list[dict]]:
    """Per layer, per neuron: {"kind": "lut"|"const"|"dropped", "srcs", "table"|"value"}."""
    layers, consts = [], {}
    for L in tables["layers"]:
        out, new_consts = [], {}
        for n, (srcs, t) in enumerate(zip(L["idx"], L["tables"])):
            live, flat = _reduce(np.array(t), srcs, L["in_bits"], consts)
            if live:
                out.append({"kind": "lut", "srcs": live, "table": flat})
            else:
                out.append({"kind": "const", "value": int(flat[0])})
                new_consts[n] = int(flat[0])
        layers.append(out)
        consts = new_consts
    # backward liveness: a neuron is kept only if a kept neuron in the next layer reads it
    for i in range(len(layers) - 1, 0, -1):
        read = {s for nd in layers[i] if nd["kind"] == "lut" for s in nd["srcs"]}
        for n, nd in enumerate(layers[i - 1]):
            if n not in read:
                nd["kind"] = "dropped"
    return layers


def _mux_tree(table: np.ndarray, name: str, x: str, ob: int) -> tuple[list[str], str]:
    """Truth table -> reduced, shared mux tree (an MTBDD): split on the top row-index bit,
    reuse identical sub-tables, skip bits a sub-table ignores. Returns (wire lines, root expr).
    Threshold-like neuron functions stay small, and Yosys/ABC get pre-shared logic
    instead of a 4096-way constant shifter."""
    lines, memo = [], {}

    def node(t: np.ndarray, bit: int) -> str:  # t is indexed by x[bit-1:0]
        if (t == t[0]).all():
            return f"{ob}'d{t[0]}"
        h = len(t) // 2
        if (t[:h] == t[h:]).all():
            return node(t[:h], bit - 1)
        key = t.tobytes()
        if key not in memo:
            lo, hi = node(t[:h], bit - 1), node(t[h:], bit - 1)
            memo[key] = f"{name}_{len(memo)}"
            lines.append(f"  wire [{ob - 1}:0] {memo[key]} = {x}[{bit - 1}] ? {hi} : {lo};")
        return memo[key]

    t = np.asarray(table, dtype=np.int64)
    return lines, node(t, len(t).bit_length() - 1)


def emit_verilog(tables: dict, config: dict | None = None) -> tuple[str, dict]:
    """Returns (verilog_text, stats)."""
    config = config or {}
    n_in, n_cls = tables["n_inputs"], tables["n_classes"]
    specs, layers = tables["layers"], plan(tables)
    out_bits = specs[-1]["out_bits"]
    cb = max(1, (n_cls - 1).bit_length())
    n_layers = len(specs)
    latency = n_layers + 1  # one register per layer + registered argmax
    kinds = [nd["kind"] for ly in layers for nd in ly]
    unused_features = sorted(set(range(n_in)) - {s for nd in layers[0] if nd["kind"] == "lut" for s in nd["srcs"]})
    stats = {
        "neurons": len(kinds), "luts": kinds.count("lut"), "constant": kinds.count("const"),
        "pruned": kinds.count("dropped"), "latency_cycles": latency, "class_bits": cb,
        "unused_features": unused_features,
        "lut_rows_emitted": sum(len(nd["table"]) for ly in layers for nd in ly if nd["kind"] == "lut"),
    }

    v = [
        "// ETCH generated - do not edit. One trained neural network, etched as logic.",
        f"// layers: {n_layers}  neurons: {stats['neurons']}  (luts {stats['luts']}, "
        f"constant {stats['constant']}, pruned {stats['pruned']})",
        f"// inputs: {n_in} feature bits (unused: {unused_features or 'none'})  classes: {n_cls} "
        f"{config.get('classes', '')}",
        f"// latency: {latency} cycles (valid_in -> valid_out), throughput: 1 decision / clock",
        "// neuron n<L>_<k>: truth table over x<L>_<k> = {in_F-1, ..., in_0} as a shared mux tree m<L>_<k>_*",
        "",
        "module etch_firewall (",
        "  input  wire clk, rst_n, valid_in,",
        f"  input  wire [{n_in - 1}:0] features,",
        "  output reg  valid_out,",
        f"  output reg  [{cb - 1}:0] class_out);",
        "",
        f"  wire [{n_in - 1}:0] l0 = features;",
    ]
    for i, (spec, ly) in enumerate(zip(specs, layers), start=1):
        ib, ob, w = spec["in_bits"], spec["out_bits"], len(ly) * spec["out_bits"]
        v += ["", f"  // ---- layer {i}: {len(ly)} neurons, fan_in {spec['fan_in']}, "
                  f"{ib}b in -> {ob}b out ----",
              f"  wire [{w - 1}:0] n{i};", f"  reg  [{w - 1}:0] l{i};"]
        for n, nd in enumerate(ly):
            sl = f"n{i}[{n * ob + ob - 1}:{n * ob}]"
            if nd["kind"] == "dropped":
                v.append(f"  assign {sl} = {ob}'d0;  // n{i}_{n}: never read downstream, pruned")
            elif nd["kind"] == "const":
                v.append(f"  assign {sl} = {ob}'d{nd['value']};  // n{i}_{n}: constant")
            else:
                srcs, t = nd["srcs"], nd["table"]
                xw = len(srcs) * ib
                v.append(f"  // n{i}_{n} <- l{i - 1} {srcs}")
                ins = ", ".join(f"l{i - 1}[{s * ib + ib - 1}:{s * ib}]" if ib > 1 else f"l{i - 1}[{s}]"
                                for s in reversed(srcs))
                v.append(f"  wire [{xw - 1}:0] x{i}_{n} = {{{ins}}};")
                lines, root = _mux_tree(t, f"m{i}_{n}", f"x{i}_{n}", ob)
                v += lines
                v.append(f"  assign {sl} = {root};")
        v.append(f"  always @(posedge clk) l{i} <= n{i};")

    s = [f"l{n_layers}[{c * out_bits + out_bits - 1}:{c * out_bits}]" for c in range(n_cls)]
    v += ["", "  // ---- argmax over class scores (strict >, so ties -> lowest index) ----",
          f"  reg [{cb - 1}:0] best;", f"  reg [{out_bits - 1}:0] best_s;",
          "  always @* begin", f"    best = {cb}'d0; best_s = {s[0]};"]
    v += [f"    if ({s[c]} > best_s) begin best = {cb}'d{c}; best_s = {s[c]}; end"
          for c in range(1, n_cls)]
    v += ["  end", "",
          "  // ---- valid pipeline + registered decision ----",
          f"  reg [{n_layers - 1}:0] vpipe;",
          "  always @(posedge clk or negedge rst_n)",
          "    if (!rst_n) begin",
          f"      vpipe <= {n_layers}'d0; valid_out <= 1'b0; class_out <= {cb}'d0;",
          "    end else begin",
          f"      vpipe <= {{vpipe, valid_in}};",
          f"      valid_out <= vpipe[{n_layers - 1}];",
          "      class_out <= best;",
          "    end",
          "endmodule", ""]
    return "\n".join(v), stats
