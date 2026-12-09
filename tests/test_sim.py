import importlib.util
import time
from pathlib import Path

import numpy as np
import pytest
import torch

from etch_compile import compile_run
from etch_sim import run_gate, run_rtl
from etch_sim.replay import replay_pcap
from etch_train.model import load
from test_compile import SMALL, make_run

QUIET = dict(log=lambda s: None)
DEFAULT = dict(SMALL, hidden=[64, 32, 16], fan_in=[6, 6, 6, 6], bits=[2, 2, 2])
PCAP = Path(__file__).resolve().parents[1] / "data" / "pcaps" / "mixed_demo.pcap"


def test_rtl_bit_exact(tmp_path):
    c = compile_run(make_run(tmp_path), **QUIET)
    r = run_rtl(tmp_path, **QUIET)
    assert r["match_rate"] == 1.0, r["mismatches"]
    assert r["latency_cycles"] == c["latency_cycles"]
    assert r["throughput_per_cycle"] == 1.0
    assert (tmp_path / "sim_rtl.json").exists()


def test_argmax_ties_pick_lowest_index(tmp_path):
    def clone_class1_into_3(m):  # class 3 == class 1 on every input: every win is a tie
        last = m.layers[-1]
        last.idx[3] = last.idx[1]
        for p in (last.weight, last.bias, last.bn.weight, last.bn.bias,
                  last.bn.running_mean, last.bn.running_var):
            p[3] = p[1]
        last.bn.bias[1] += 2.0  # make class 1/3 win often
        last.bn.bias[3] += 2.0
    make_run(tmp_path, edit=clone_class1_into_3)
    compile_run(tmp_path, **QUIET)
    X = np.random.default_rng(2).integers(0, 2, (1500, 23), dtype=np.uint8)
    model, _ = load(tmp_path / "model.pt")
    scores = model(torch.as_tensor(X, dtype=torch.float64)).detach().numpy()
    assert (scores[:, 1] == scores[:, 3]).all()
    tie_wins = (scores[:, 1] == scores.max(1)) & (scores[:, 0] < scores[:, 1])
    assert tie_wins.sum() > 100
    r = run_rtl(tmp_path, vectors=X, **QUIET)
    assert r["match_rate"] == 1.0, r["mismatches"]
    chip = np.array([p["chip"] for p in replay_pcap(tmp_path, X)])
    assert (chip[tie_wins] == 1).all() and not (chip == 3).any()


def test_default_size_model_2000_random(tmp_path):
    make_run(tmp_path, DEFAULT)
    t0 = time.perf_counter()
    c = compile_run(tmp_path, **QUIET)
    assert time.perf_counter() - t0 < 30
    assert c["neurons"] == 117 and c["latency_cycles"] == 5
    X = np.random.default_rng(3).integers(0, 2, (2000, 23), dtype=np.uint8)
    r = run_rtl(tmp_path, vectors=X, **QUIET)
    assert r["match_rate"] == 1.0, r["mismatches"]
    assert r["latency_cycles"] == 5 and r["throughput_per_cycle"] == 1.0


@pytest.mark.skipif(not PCAP.exists(), reason="no demo pcap")
def test_replay_pcap(tmp_path):
    compile_run(make_run(tmp_path), **QUIET)
    pk = replay_pcap(tmp_path, PCAP)
    assert pk and all(p["match"] for p in pk)
    assert {"i", "chip", "model", "cycle", "proto", "src_port", "dst_port", "flags", "length"} <= pk[0].keys()
    assert [p["cycle"] for p in pk[:3]] == [4, 5, 6]  # latency 4, one decision per clock


@pytest.mark.skipif(importlib.util.find_spec("yowasp_yosys") is None, reason="yowasp-yosys missing")
def test_gate_level(tmp_path):
    compile_run(make_run(tmp_path), **QUIET)
    r = run_gate(tmp_path, **QUIET)
    assert (tmp_path / "netlist_generic.v").exists()
    assert r["match_rate"] == 1.0, r["mismatches"]
    assert r["latency_cycles"] == 4
