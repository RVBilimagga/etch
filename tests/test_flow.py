"""etch_flow smoke test: synth + layout on a tiny hand-written etch_firewall-shaped design."""
import json
import random

from etch_flow import layout, synth


def make_verilog(layers=((23, 8, 4, 1, 2), (8, 4, 4, 2, 3)), seed=0) -> str:
    """layers: (n_in_signals, neurons, fan_in, in_bits, out_bits). Random truth tables as case
    statements, a pipeline register after every layer, registered argmax -> class_out
    (same shape as CONTRACTS §4)."""
    rng = random.Random(seed)
    n_cls = layers[-1][1]
    cb = max(1, (n_cls - 1).bit_length())
    v = [f"module etch_firewall (input wire clk, rst_n, valid_in, input wire [22:0] features,",
         f"  output reg valid_out, output reg [{cb - 1}:0] class_out);"]
    prev = "features"
    for li, (_, n, fan, ib, ob) in enumerate(layers):
        v.append(f"  reg [{n * ob - 1}:0] l{li}_c; reg [{n * ob - 1}:0] l{li}_q; reg l{li}_v;")
        n_prev = layers[li - 1][1] if li else 23
        for ni in range(n):
            idx = rng.sample(range(n_prev), fan)
            sel = ", ".join(f"{prev}[{(i + 1) * ib - 1}:{i * ib}]" if ib > 1 else f"{prev}[{i}]"
                            for i in reversed(idx))
            v.append(f"  always @* case ({{{sel}}})")
            for row in range(2 ** (fan * ib)):
                v.append(f"    {fan * ib}'d{row}: l{li}_c[{(ni + 1) * ob - 1}:{ni * ob}] = {ob}'d{rng.randrange(2 ** ob)};")
            v.append(f"    default: l{li}_c[{(ni + 1) * ob - 1}:{ni * ob}] = {ob}'d0;\n  endcase")
        vin = f"l{li - 1}_v" if li else "valid_in"
        v.append(f"  always @(posedge clk or negedge rst_n) if (!rst_n) begin l{li}_q <= 0; l{li}_v <= 0; end"
                 f" else begin l{li}_q <= l{li}_c; l{li}_v <= {vin}; end")
        prev = f"l{li}_q"
    ob = layers[-1][4]
    s = lambda k: f"{prev}[{(k + 1) * ob - 1}:{k * ob}]"
    v.append(f"  reg [{cb - 1}:0] best; reg [{ob - 1}:0] bv; integer k;")
    v.append(f"  always @* begin best = 0; bv = {s(0)};")
    for k in range(1, n_cls):
        v.append(f"    if ({s(k)} > bv) begin best = {k}; bv = {s(k)}; end")
    v.append("  end")
    v.append(f"  always @(posedge clk or negedge rst_n) if (!rst_n) begin class_out <= 0; valid_out <= 0; end"
             f" else begin class_out <= best; valid_out <= l{len(layers) - 1}_v; end")
    v.append("endmodule\n")
    return "\n".join(v)


def test_synth_and_layout(tmp_path):
    (tmp_path / "etch_firewall.v").write_text(make_verilog())
    (tmp_path / "config.json").write_text(json.dumps({"clock_mhz": 100, "hidden": [8]}))
    s = synth(tmp_path, log=lambda m: None)
    assert s["cells"] > 0 and s["area_um2"] > 0 and s["fmax_mhz"] > 0
    assert s["flops"] == 8 * 2 + 4 * 3 + 2 + 2 + 1  # l0_q, l1_q, valids, class_out, valid_out
    assert set(s["area_by_layer"]) >= {"layer0", "layer1"}
    for f in ("netlist_generic.v", "netlist_sky130.v", "synth.json", "synth.log"):
        assert (tmp_path / f).stat().st_size > 0
    lay = layout(tmp_path, log=lambda m: None)
    assert lay["cells"] == s["cells"] and 0.3 < lay["utilisation"] < 0.8
    assert (tmp_path / "layout.gds").stat().st_size > 0
    assert (tmp_path / "layout.svg").read_text().startswith("<svg")
