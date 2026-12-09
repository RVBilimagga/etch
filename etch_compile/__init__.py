"""etch_compile: trained EtchNet -> truth tables -> pipelined Verilog + golden vectors."""
from __future__ import annotations

import json
import time
from pathlib import Path
from typing import Callable

import numpy as np

from etch_train.model import load

from .golden_vectors import write_vectors
from .truth_tables import build_tables
from .verilog_emit import emit_verilog

DATASET = Path(__file__).resolve().parents[1] / "data" / "dataset.npz"


def compile_run(run_dir: Path, log: Callable[[str], None] = print, n_random: int = 2000,
                **_kw) -> dict:
    run_dir = Path(run_dir)
    t0 = time.perf_counter()
    model, config = load(run_dir / "model.pt")
    tables = build_tables(model)
    (run_dir / "tables.json").write_text(json.dumps(tables))
    log(f"truth tables: {sum(len(L['tables']) for L in tables['layers'])} neurons enumerated")

    text, st = emit_verilog(tables, config)
    (run_dir / "etch_firewall.v").write_text(text)
    log(f"etch_firewall.v: {text.count(chr(10))} lines, {st['luts']} LUT neurons, "
        f"{st['constant']} constant, {st['pruned']} pruned")

    if DATASET.exists():
        d = np.load(DATASET)
        X, y = d["X_test"], d["y_test"]
        log(f"golden vectors: {len(X)} test-split vectors")
    else:
        X = np.random.default_rng(0).integers(0, 2, (n_random, tables["n_inputs"]), dtype=np.uint8)
        y = None
        log(f"golden vectors: {n_random} random vectors (no {DATASET.name})")
        (run_dir / "labels.txt").unlink(missing_ok=True)  # stale labels would not match
    write_vectors(model, X, run_dir, y)

    result = {
        "neurons": st["neurons"],
        "layers": [{"neurons": len(L["tables"]), "fan_in": L["fan_in"], "in_bits": L["in_bits"],
                    "out_bits": L["out_bits"], "rows": 2 ** (L["fan_in"] * L["in_bits"])}
                   for L in tables["layers"]],
        "table_rows_total": sum(len(L["tables"]) * 2 ** (L["fan_in"] * L["in_bits"])
                                for L in tables["layers"]),
        "latency_cycles": st["latency_cycles"],
        "verilog_lines": text.count("\n"),
        "n_inputs": tables["n_inputs"],
        "class_bits": st["class_bits"],
        "luts": st["luts"], "constant_neurons": st["constant"], "pruned_neurons": st["pruned"],
        "unused_features": st["unused_features"], "lut_rows_emitted": st["lut_rows_emitted"],
        "verilog_bytes": len(text), "n_vectors": len(X),
        "compile_seconds": round(time.perf_counter() - t0, 3),
    }
    (run_dir / "compile.json").write_text(json.dumps(result, indent=2))
    log(f"compiled in {result['compile_seconds']} s, latency {result['latency_cycles']} cycles")
    return result
