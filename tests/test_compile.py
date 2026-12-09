import json

import numpy as np
import torch

from etch_compile import compile_run
from etch_compile.truth_tables import build_tables, lookup
from etch_compile.verilog_emit import _reduce
from etch_train.model import build_model, load, predict_np, save

SMALL = dict(n_inputs=23, n_classes=5, hidden=[16, 8], fan_in=[6, 6, 6], bits=[2, 2],
             out_bits=3, seed=0)


def make_run(run_dir, cfg=SMALL, edit=None):
    """Random-init model with populated BN stats, saved as run_dir/model.pt."""
    run_dir.mkdir(parents=True, exist_ok=True)
    torch.manual_seed(cfg["seed"])
    m = build_model(cfg)
    m.train()
    m(torch.randint(0, 2, (512, cfg["n_inputs"])).float())
    m.eval()
    if edit:
        with torch.no_grad():
            edit(m)
    save(m, run_dir / "model.pt", cfg)
    (run_dir / "config.json").write_text(json.dumps(cfg))
    return run_dir


def test_tables_match_model(tmp_path):
    model, _ = load(make_run(tmp_path) / "model.pt")
    X = np.random.default_rng(1).integers(0, 2, (3000, 23), dtype=np.uint8)
    scores = lookup(build_tables(model), X)
    assert (scores == model(torch.as_tensor(X, dtype=torch.float64)).long().numpy()).all()
    assert (scores.argmax(1) == predict_np(model, X)).all()  # numpy/torch: first max wins


def test_reduce_drops_ignored_and_constant_inputs():
    # 3 inputs x 2 bits; output = level of input 2 (input 0 ignored, input 1 constant-driven)
    rows = np.arange(64)
    table = (rows >> 4) & 3
    live, flat = _reduce(table, [10, 11, 12], 2, consts={11: 2})
    assert live == [12] and list(flat) == [0, 1, 2, 3]
    live, flat = _reduce(np.full(64, 5), [0, 1, 2], 2, consts={})
    assert live == [] and list(flat) == [5]


def test_compile_run_outputs(tmp_path):
    r = compile_run(make_run(tmp_path), log=lambda s: None)
    for f in ("tables.json", "etch_firewall.v", "compile.json", "vectors.hex", "expected.hex"):
        assert (tmp_path / f).exists(), f
    for k in ("neurons", "layers", "table_rows_total", "latency_cycles", "verilog_lines",
              "n_inputs", "class_bits"):
        assert k in r
    assert r["latency_cycles"] == 4 and r["class_bits"] == 3 and r["neurons"] == 29
    v = (tmp_path / "etch_firewall.v").read_text()
    assert "module etch_firewall" in v and "initial" not in v
