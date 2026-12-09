"""etch_sim: prove the chip equals the model - Icarus RTL and gate-level simulation.

The testbench streams one vector per clock with valid_in held high (proving one decision per
clock), logs class_out + cycle whenever valid_out is high, and Python compares against
expected.hex (= etch_train.model.predict_np). Artifacts live in run_dir/sim/.
"""
from __future__ import annotations

import json
import subprocess
import sys
from pathlib import Path
from typing import Callable

import numpy as np

from etch_compile.golden_vectors import to_hex_lines
from etch_train.model import load, predict_np

TB = """`timescale 1ns/1ps
module tb;
  localparam N = {n}, NI = {ni}, CB = {cb};
  reg clk = 0, rst_n = 0, valid_in = 0;
  reg [NI-1:0] features = 0;
  wire valid_out;
  wire [CB-1:0] class_out;
  reg [NI-1:0] mem [0:N-1];
  integer i, fd, got = 0, cyc = 0, first_in = -1;

  etch_firewall dut (.clk(clk), .rst_n(rst_n), .valid_in(valid_in), .features(features),
                     .valid_out(valid_out), .class_out(class_out));
  always #5 clk = ~clk;  // 100 MHz

  initial begin
    $readmemh("{vectors}", mem);
    fd = $fopen("{outputs}", "w");
    repeat (3) @(negedge clk);
    rst_n = 1;
    @(negedge clk);
    for (i = 0; i < N; i = i + 1) begin  // one new vector every clock, valid_in never drops
      valid_in = 1; features = mem[i];
      @(negedge clk);
    end
    valid_in = 0;
  end

  always @(posedge clk) begin  // DUT updates with non-blocking assigns: we see pre-edge values
    if (valid_in && first_in < 0) first_in = cyc;
    if (valid_out) begin
      $fwrite(fd, "%0d %0d\\n", class_out, cyc);
      got = got + 1;
      if (got == N) begin $fwrite(fd, "first_in %0d\\n", first_in); $fclose(fd); $finish; end
    end
    cyc = cyc + 1;
  end

  initial begin #({timeout}); $display("TIMEOUT after %0d outputs", got); $fclose(fd); $finish; end
endmodule
"""


def _run(cmd: list[str], cwd: Path) -> str:
    p = subprocess.run(cmd, cwd=cwd, capture_output=True, text=True)
    if p.returncode != 0:
        raise RuntimeError(f"{cmd[0]} failed ({p.returncode}):\n{p.stdout}\n{p.stderr}")
    return p.stdout


def simulate(verilog: Path, X: np.ndarray, workdir: Path, class_bits: int, tag: str = "rtl") -> dict:
    """Stream X (N, n_inputs) through `verilog` in Icarus. -> {chip, cycles, latency_cycles, ...}."""
    workdir = Path(workdir).resolve()
    workdir.mkdir(parents=True, exist_ok=True)
    n, ni = X.shape
    vec, out = workdir / f"{tag}_vectors.hex", workdir / f"{tag}_outputs.txt"
    vec.write_text(to_hex_lines(X))
    out.unlink(missing_ok=True)
    tb = workdir / f"{tag}_tb.v"
    tb.write_text(TB.format(n=n, ni=ni, cb=class_bits, vectors=vec.resolve().as_posix(),
                            outputs=out.resolve().as_posix(), timeout=10 * (n + 1000)))
    exe = workdir / f"{tag}.vvp"
    _run(["iverilog", "-g2012", "-o", str(exe), str(tb), str(Path(verilog).resolve())], workdir)
    stdout = _run(["vvp", "-n", str(exe)], workdir)
    lines = out.read_text().split("\n") if out.exists() else []
    if not any(l.startswith("first_in") for l in lines):
        raise RuntimeError(f"simulation produced incomplete output:\n{stdout[-2000:]}")
    first_in = int(next(l for l in lines if l.startswith("first_in")).split()[1])
    rows = [l.split() for l in lines if l and not l.startswith("first_in")]
    chip = np.array([int(r[0]) if r[0].isdigit() else -1 for r in rows])  # x/z -> -1
    cycles = np.array([int(r[1]) for r in rows])
    span = int(cycles[-1] - cycles[0] + 1)
    return {"chip": chip, "cycles": cycles, "latency_cycles": int(cycles[0] - first_in),
            "throughput_per_cycle": round(n / span, 6), "first_in": first_in}


def _verify(run_dir: Path, verilog: Path, tag: str, log, vectors=None) -> dict:
    run_dir = Path(run_dir)
    compile_info = json.loads((run_dir / "compile.json").read_text())
    labels = None
    if vectors is None:
        vals = np.array([int(h, 16) for h in (run_dir / "vectors.hex").read_text().split()])
        X = ((vals[:, None] >> np.arange(compile_info["n_inputs"])) & 1).astype(np.uint8)
        expected = np.array([int(h, 16) for h in (run_dir / "expected.hex").read_text().split()])
        if (run_dir / "labels.txt").exists():
            labels = np.array([int(s) for s in (run_dir / "labels.txt").read_text().split()])
    else:
        X = np.asarray(vectors, dtype=np.uint8)
        expected = predict_np(load(run_dir / "model.pt")[0], X)
    log(f"{tag}: simulating {len(X)} vectors through {verilog.name}")
    r = simulate(verilog, X, run_dir / "sim", compile_info["class_bits"], tag)
    chip = r["chip"]
    ok = chip == expected
    bad = np.flatnonzero(~ok)[:20]
    result = {
        "n": len(X), "match": int(ok.sum()), "match_rate": float(ok.mean()),
        "mismatches": [{"i": int(i), "chip": int(chip[i]), "model": int(expected[i])} for i in bad],
        "latency_cycles": r["latency_cycles"], "throughput_per_cycle": r["throughput_per_cycle"],
        "accuracy_vs_labels": float((chip == labels).mean()) if labels is not None else None,
        "expected_latency_cycles": compile_info["latency_cycles"],
    }
    log(f"{tag}: match {result['match']}/{result['n']} ({result['match_rate']:.2%}), "
        f"latency {result['latency_cycles']} cycles, throughput {result['throughput_per_cycle']}/clk")
    if vectors is None:
        (run_dir / f"sim_{tag}.json").write_text(json.dumps(result, indent=2))
    return result


def run_rtl(run_dir: Path, log: Callable[[str], None] = print, vectors=None, **_kw) -> dict:
    """RTL sim of etch_firewall.v against golden vectors (or `vectors`, expected from the model)."""
    return _verify(run_dir, Path(run_dir) / "etch_firewall.v", "rtl", log, vectors)


YOSYS_SCRIPT = ("read_verilog etch_firewall.v; synth -top etch_firewall; opt_clean; "
                "write_verilog -noattr netlist_generic.v")


def run_yosys(args: list[str], cwd: Path) -> str:
    """yowasp-yosys via the current interpreter (works without the CLI on PATH)."""
    code = "import sys, yowasp_yosys; sys.exit(yowasp_yosys.run_yosys(sys.argv[1:]))"
    return _run([sys.executable, "-c", code, *args], cwd)


def run_gate(run_dir: Path, log: Callable[[str], None] = print, **_kw) -> dict:
    """Gate-level sim of the Yosys generic netlist (synthesised here if etch_flow has not)."""
    run_dir = Path(run_dir)
    if not (run_dir / "netlist_generic.v").exists():
        log("gate: netlist_generic.v missing, synthesising with yowasp-yosys")
        run_yosys(["-q", "-p", YOSYS_SCRIPT], run_dir)
    # Same gates, multi-bit wires split to single bits: Icarus re-evaluates every reader of a
    # vector when any bit changes, so this makes the gate sim ~20x faster.
    (run_dir / "sim").mkdir(exist_ok=True)
    run_yosys(["-q", "-p", "read_verilog netlist_generic.v; proc; splitnets; opt_clean; "
                           "write_verilog -noattr sim/gate_netlist.v"], run_dir)
    return _verify(run_dir, run_dir / "sim" / "gate_netlist.v", "gate", log)
