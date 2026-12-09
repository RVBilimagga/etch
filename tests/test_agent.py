"""Pipeline + co-design agent with fake stages (no training / simulation / synthesis)."""
import json

import pytest

from etch_agent import agent, pipeline, tools

CLASSES = pipeline.DEFAULT_CONFIG["classes"]


def _write(run_dir, name, obj):
    (run_dir / f"{name}.json").write_text(json.dumps(obj))
    return obj


def fake_area(cfg):
    sizes = cfg["hidden"] + [5]
    in_bits = [1] + cfg["bits"]
    return float(sum(n * 2 ** (f * b) for n, f, b in zip(sizes, cfg["fan_in"], in_bits)))


FAKES = {
    "train": lambda d, log=print: (log("epoch 1/1"), _write(d, "metrics", {
        "accuracy": 0.95, "macro_f1": 0.94, "per_class_recall": {c: 0.93 for c in CLASSES}}))[1],
    "compile": lambda d, log=print: ((d / "etch_firewall.v").write_text("module etch_firewall; endmodule\n"),
                                     _write(d, "compile", {"neurons": 117, "latency_cycles": 4}))[1],
    "verify_rtl": lambda d, log=print: _write(d, "sim_rtl", {"n": 10, "match": 10, "match_rate": 1.0}),
    "synth": lambda d, log=print: _write(d, "synth", {
        "cells": 1000, "area_um2": fake_area(json.loads((d / "config.json").read_text())),
        "fmax_mhz": 250.0, "critical_path_ns": 4.0, "area_by_layer": {"layer0": 600.0, "layer1": 400.0}}),
    "layout": lambda d, log=print: _write(d, "layout", {"die_um": [100, 100]}),
}


@pytest.fixture
def fake_env(tmp_path, monkeypatch):
    monkeypatch.setattr(pipeline, "RUNS_DIR", tmp_path / "runs")
    monkeypatch.setattr(pipeline, "DATA_DIR", tmp_path / "data")
    monkeypatch.setattr(pipeline, "stage_fn", lambda s: FAKES[s])
    monkeypatch.setattr(pipeline.shutil, "which", lambda name: None)  # no docker
    monkeypatch.delenv("GROQ_API_KEY", raising=False)
    monkeypatch.setattr(agent, "groq_key", lambda: None)  # ignore a developer's local .env
    return tmp_path


def test_pipeline_events_and_summary(fake_env):
    events = []
    s = pipeline.run_pipeline({"epochs": 2}, run_id="t1", log=lambda m: None, emit=events.append)
    assert s["status"] == "done"
    d = pipeline.RUNS_DIR / "t1"
    assert json.loads((d / "config.json").read_text())["epochs"] == 2
    assert json.loads((d / "summary.json").read_text())["status"] == "done"
    stages = [(e["stage"], e["status"]) for e in events if e["type"] == "stage"]
    assert stages[:2] == [("train", "start"), ("train", "done")]
    assert ("verify", "skipped") in stages  # no netlist -> gate sim skipped
    assert stages[-1] == ("openlane", "skipped")
    assert any(e["type"] == "log" and e["stage"] == "train" for e in events)
    assert events[-1] == {"type": "done", "run_id": "t1"}


def test_pipeline_stage_failure_stops(fake_env, monkeypatch):
    def boom(d, log=print):
        raise RuntimeError("compiler exploded")
    monkeypatch.setattr(pipeline, "stage_fn", lambda s: boom if s == "compile" else FAKES[s])
    events = []
    s = pipeline.run_pipeline({}, run_id="t2", log=lambda m: None, emit=events.append)
    assert s["status"] == "failed" and "compiler exploded" in s["error"]
    assert {"type": "stage", "stage": "compile", "status": "error"}.items() <= events[-2].items()
    assert events[-1]["type"] == "error"
    assert not any(e.get("stage") == "synth" for e in events)


def test_bad_run_id_rejected(fake_env):
    with pytest.raises(ValueError):
        pipeline.run_pipeline({}, run_id="../evil")


def test_clamp_enforces_table_bits():
    cfg = tools.clamp_config({"hidden": [64, 32], "fan_in": [20, 6, 6], "bits": [3, 3]})
    in_bits = [1, 3, 3]
    assert all(f * b <= 12 for f, b in zip(cfg["fan_in"], in_bits))
    assert cfg["fan_in"] == [12, 4, 4]


def test_uncited_numbers():
    ctx = json.dumps({"area_um2": 1234.5, "attack_recall": 0.953, "fmax_mhz": 87.2})
    assert agent.uncited_numbers("area 1234.5 um2, recall 95.3%, fmax 87 MHz, layer 1", ctx) == []
    assert agent.uncited_numbers("area grows by 42%", ctx) == ["42"]


def fake_evaluate(cfg, run_id=None, log=print, emit=None):
    cfg = tools.clamp_config(cfg)
    if emit:
        emit({"type": "stage", "stage": "train", "status": "start"})
    area = fake_area(cfg)
    f1 = round(0.80 + 0.001 * sum(cfg["hidden"]) / 4, 4)
    return {"run_id": run_id, "config": cfg, "macro_f1": f1, "accuracy": f1, "attack_recall": f1 - 0.01,
            "per_class_recall": {c: f1 for c in CLASSES}, "area_um2": area, "cells": int(area / 10),
            "fmax_mhz": 300.0, "critical_path_ns": 3.3, "timing_met": True,
            "area_by_layer": {"layer0": area * 0.6, "layer1": area * 0.4}, "match_rate": 1.0,
            "latency_cycles": 4, "neurons": sum(cfg["hidden"])}


def test_agent_rule_based(fake_env, monkeypatch):
    monkeypatch.setattr(tools, "evaluate", fake_evaluate)
    events = []
    state = agent.run_agent({"max_area_um2": 20000, "min_attack_recall": 0.5}, iterations=3,
                            session_id="s1", emit=events.append, log=lambda m: None)
    kinds = [e["type"] for e in events]
    assert kinds.count("trial") == 3 and kinds[-1] == "done"
    assert "thought" in kinds and "tool" in kinds
    thoughts = [e["text"] for e in events if e["type"] == "thought"]
    assert all(t.startswith("(rule-based)") for t in thoughts)
    t1 = next(e for e in events if e["type"] == "trial")
    assert t1["feasible"] is False and set(t1["metrics"]) == {"macro_f1", "attack_recall", "area_um2",
                                                              "fmax_mhz", "cells"}
    assert "Area" in thoughts[1] and "Action:" in thoughts[1]  # reasoner reacts to the area violation
    saved = json.loads((pipeline.RUNS_DIR / "agent_latest.json").read_text())
    assert saved["best"] == state["best"] and saved["report"].startswith("# ETCH co-design report")
    assert {"trials", "trace", "constraints"} <= saved.keys()
    assert saved["pareto"]


def _fake_groq(thought, **cfg):
    body = json.dumps({"thought": thought, "action": "propose", "hidden": [32, 8], "fan_in": [5, 4, 4],
                       "bits": 2, "out_bits": 3, "epochs": 10} | cfg)
    return lambda system, user: body


def test_groq_key_from_env(monkeypatch):
    monkeypatch.setenv("GROQ_API_KEY", "gsk_test")
    assert agent.groq_key() == "gsk_test"


def test_agent_llm_path_and_citation_guard(fake_env, monkeypatch):
    monkeypatch.setattr(tools, "evaluate", fake_evaluate)
    area = fake_evaluate(agent.START_CONFIG)["area_um2"]
    monkeypatch.setattr(agent, "groq_chat", _fake_groq(
        f"Trial 1 area is {area} um2, over budget. Action: shrink layer 1 to 8 neurons."))
    events = []
    agent.run_agent({"max_area_um2": 1000}, iterations=2, session_id="L", emit=events.append,
                    log=lambda m: None, use_llm=True)
    thoughts = [e["text"] for e in events if e["type"] == "thought"]
    assert thoughts[1].startswith(f"({agent.MODEL}) Trial 1 area is {area}")
    assert [e for e in events if e["type"] == "trial"][1]["config"]["hidden"] == [32, 8]
    # an invented number is rejected -> rule-based fallback, never a failure
    monkeypatch.setattr(agent, "groq_chat", _fake_groq("This saves 4242 um2."))
    events.clear()
    agent.run_agent({"max_area_um2": 1000}, iterations=2, session_id="L2", emit=events.append,
                    log=lambda m: None, use_llm=True)
    assert [e["text"] for e in events if e["type"] == "thought"][1].startswith("(rule-based)")
