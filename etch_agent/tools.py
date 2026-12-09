"""Agent tools (idea doc §8.1) as thin wrappers over run directories and config edits.

Stage tools run one pipeline stage on an existing run dir; design-edit tools return a *new*
config (the agent never mutates a built run). `evaluate(config)` builds a candidate end to end
(train -> compile -> RTL bit-exact check -> synth) and returns the numbers the agent may cite.
"""
from __future__ import annotations

import copy
import json
from pathlib import Path

from etch_agent import pipeline
from etch_agent.pipeline import merge_config, run_pipeline, stage_fn

MAX_TABLE_BITS = 12  # fan_in * in_bits per neuron (etch_train.model.MAX_TABLE_BITS)
EVAL_STAGES = ("train", "compile", "verify_rtl", "synth")


# ---- stage tools: operate on runs/<id>/ -------------------------------------------------------
def _run(stage, run_dir, log=print):
    return stage_fn(stage)(Path(run_dir), log=log)


def train(run_dir, log=print):
    return _run("train", run_dir, log)


def compile(run_dir, log=print):  # noqa: A001 - tool name from the idea doc
    return _run("compile", run_dir, log)


def synth(run_dir, log=print):
    return _run("synth", run_dir, log)


def pnr(run_dir, log=print):
    """OpenLane (Docker only, slow - call sparingly)."""
    return _run("openlane", run_dir, log)


def simulate(run_dir, pcap: str | None = None, log=print):
    """Bit-exact RTL check on golden vectors, or a pcap replay through the simulated chip."""
    if pcap is None:
        return _run("verify_rtl", run_dir, log)
    from etch_sim.replay import replay_pcap
    return replay_pcap(Path(run_dir), pipeline.DATA_DIR / "pcaps" / f"{pcap}.pcap")


def read_report(run_dir, name: str) -> dict | None:
    """name: metrics | compile | synth | sim_rtl | sim_gate | layout | summary."""
    p = Path(run_dir) / f"{name}.json"
    return json.loads(p.read_text()) if p.exists() else None


# ---- design edits: config -> new config -------------------------------------------------------
def clamp_config(config: dict) -> dict:
    """Enforce fan_in * in_bits <= 12 and fan_in <= layer input width (in_bits = 1 for layer 0)."""
    cfg = merge_config(copy.deepcopy(config))
    sizes = [cfg["n_inputs"]] + list(cfg["hidden"])
    in_bits = [1] + list(cfg["bits"])
    cfg["fan_in"] = [max(1, min(int(f), sizes[i], MAX_TABLE_BITS // in_bits[i]))
                     for i, f in enumerate(cfg["fan_in"])]
    return cfg


def prune_neurons(config: dict, layer: int, k: int) -> dict:
    cfg = copy.deepcopy(config)
    cfg["hidden"][layer] = max(4, cfg["hidden"][layer] - k)
    return clamp_config(cfg)


def set_fan_in(config: dict, layer: int, fan_in: int) -> dict:
    cfg = copy.deepcopy(config)
    cfg["fan_in"][layer] = fan_in
    return clamp_config(cfg)


def add_pipeline_stage(config: dict, layer: int) -> dict:
    """Every layer is already registered (CONTRACTS §4), so the remaining timing lever inside a
    layer is a shallower truth table: one less input per neuron in that layer."""
    return set_fan_in(config, layer, config["fan_in"][layer] - 1)


# ---- evaluate ---------------------------------------------------------------------------------
def attack_recall(per_class_recall: dict) -> float:
    return min(v for k, v in per_class_recall.items() if k != "benign")


def evaluate(config: dict, run_id: str | None = None, log=print, emit=None) -> dict:
    """Build `config` (train, compile, RTL check, synth) in runs/<run_id>/ and return metrics."""
    cfg = clamp_config(config)
    summary = run_pipeline(cfg, run_id=run_id, log=log, emit=emit, stages=EVAL_STAGES)
    if summary["status"] != "done":
        raise RuntimeError(summary["error"])
    st = {k: v.get("result") or {} for k, v in summary["stages"].items()}
    m, s, sim, comp = st["train"], st["synth"], st["verify_rtl"], st["compile"]
    return {
        "run_id": summary["id"], "config": cfg,
        "macro_f1": m["macro_f1"], "accuracy": m["accuracy"],
        "attack_recall": attack_recall(m["per_class_recall"]),
        "per_class_recall": m["per_class_recall"],
        "area_um2": s.get("area_um2"), "cells": s.get("cells"), "fmax_mhz": s.get("fmax_mhz"),
        "critical_path_ns": s.get("critical_path_ns"), "timing_met": s.get("timing_met"),
        "area_by_layer": s.get("area_by_layer") or {},
        "match_rate": sim.get("match_rate"),
        "latency_cycles": comp.get("latency_cycles"), "neurons": comp.get("neurons"),
    }
