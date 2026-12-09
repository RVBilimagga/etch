"""End-to-end ETCH pipeline: config -> train -> compile -> verify -> synth -> layout -> (openlane).

`run_pipeline(config)` creates runs/<id>/, runs each stage function (CONTRACTS §3 signature
`fn(run_dir, log) -> dict`), streams §5 WebSocket events through `emit`, and keeps
runs/<id>/summary.json up to date (status running|done|failed + every stage's result).
"""
from __future__ import annotations

import importlib
import importlib.util
import json
import re
import secrets
import shutil
import time
import traceback
from pathlib import Path
from typing import Callable

ROOT = Path(__file__).resolve().parents[1]
RUNS_DIR = ROOT / "runs"
DATA_DIR = ROOT / "data"

DEFAULT_CONFIG = {"n_inputs": 23, "n_classes": 5,
                  "classes": ["benign", "port_scan", "syn_flood", "udp_flood", "malformed"],
                  "hidden": [64, 32, 16], "fan_in": [6, 6, 6, 6], "bits": [2, 2, 2], "out_bits": 3,
                  "seed": 0, "epochs": 30, "lr": 0.01, "batch_size": 512, "clock_mhz": 100}

ALL_STAGES = ("train", "compile", "verify_rtl", "synth", "verify_gate", "layout", "openlane")
# internal stage -> (module, attribute, §5 event stage name)
STAGE_SOURCES = {
    "train": ("etch_train.train", "train", "train"),
    "compile": ("etch_compile", "compile_run", "compile"),
    "verify_rtl": ("etch_sim", "run_rtl", "verify"),
    "synth": ("etch_flow", "synth", "synth"),
    "verify_gate": ("etch_sim", "run_gate", "verify"),
    "layout": ("etch_flow", "layout", "layout"),
    "openlane": ("etch_flow", "openlane", "openlane"),
}
SAFE_ID = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.-]{0,80}$")


def check_id(name: str) -> str:
    """Run ids / pcap names come from users: allow only plain file-name characters."""
    if not SAFE_ID.match(name or "") or ".." in name:
        raise ValueError(f"invalid id {name!r}")
    return name


def new_run_id(prefix: str = "run") -> str:
    return f"{prefix}_{time.strftime('%Y%m%d_%H%M%S')}_{secrets.token_hex(2)}"


def merge_config(partial: dict | None) -> dict:
    cfg = DEFAULT_CONFIG | (partial or {})
    # keep list lengths consistent when only `hidden` was edited
    n = len(cfg["hidden"])
    if len(cfg["bits"]) != n:
        cfg["bits"] = (list(cfg["bits"]) + [cfg["bits"][-1]] * n)[:n]
    if len(cfg["fan_in"]) != n + 1:
        cfg["fan_in"] = (list(cfg["fan_in"]) + [cfg["fan_in"][-1]] * (n + 1))[:n + 1]
    return cfg


def stage_fn(stage: str) -> Callable:
    """Resolve a stage callable lazily (other packages may be absent). Tests monkeypatch this."""
    mod_name, attr, _ = STAGE_SOURCES[stage]
    return getattr(importlib.import_module(mod_name), attr)


def _skip_reason(stage: str, run_dir: Path) -> str | None:
    if stage == "verify_gate" and not any((run_dir / f).exists()
                                          for f in ("netlist_generic.v", "netlist_sky130.v")):
        return "no gate-level netlist (synth did not produce one)"
    if stage == "openlane" and shutil.which("docker") is None:
        return "Docker not found: OpenLane place-and-route skipped (layout comes from etch_flow.layout)"
    if stage == "openlane" and importlib.util.find_spec("etch_flow.openlane") is None:
        return "etch_flow.openlane not available: OpenLane place-and-route skipped"
    return None


def _write(path: Path, obj) -> None:
    path.write_text(json.dumps(obj, indent=2, default=str))


def run_pipeline(config: dict | None = None, run_id: str | None = None, log: Callable = print,
                 emit: Callable[[dict], None] | None = None, stages=ALL_STAGES) -> dict:
    """Run the stages in order. Returns the summary dict (also runs/<id>/summary.json)."""
    emit = emit or (lambda e: None)
    run_id = check_id(run_id) if run_id else new_run_id()
    run_dir = RUNS_DIR / run_id
    run_dir.mkdir(parents=True, exist_ok=True)
    cfg = merge_config(config)
    _write(run_dir / "config.json", cfg)
    summary = {"id": run_id, "created": time.strftime("%Y-%m-%dT%H:%M:%S"), "status": "running",
               "stages": {}, "error": None}
    _write(run_dir / "summary.json", summary)

    for stage in stages:
        event_stage = STAGE_SOURCES[stage][2]
        step = {"verify_rtl": {"step": "rtl"}, "verify_gate": {"step": "gate"}}.get(stage, {})
        reason = _skip_reason(stage, run_dir)
        if reason:
            log(f"[{stage}] skipped: {reason}")
            summary["stages"][stage] = {"status": "skipped", "note": reason}
            emit({"type": "stage", "stage": event_stage, "status": "skipped", **step,
                  "result": {"note": reason}})
            continue

        def stage_log(msg, _s=event_stage):
            log(msg if str(msg).startswith("[") else f"[{_s}] {msg}")
            emit({"type": "log", "stage": _s, "msg": str(msg)})

        emit({"type": "stage", "stage": event_stage, "status": "start", **step})
        t0 = time.perf_counter()
        try:
            result = stage_fn(stage)(run_dir, log=stage_log) or {}
        except Exception as e:  # stage failure: report and stop
            msg = f"{stage} failed: {type(e).__name__}: {e}"
            log(msg)
            log(traceback.format_exc())
            summary.update(status="failed", error=msg)
            summary["stages"][stage] = {"status": "error", "error": msg}
            _write(run_dir / "summary.json", summary)
            emit({"type": "stage", "stage": event_stage, "status": "error", **step,
                  "result": {"error": msg}})
            emit({"type": "error", "msg": msg})
            return summary
        status = "skipped" if result.get("skipped") else "done"
        summary["stages"][stage] = {"status": status, "seconds": round(time.perf_counter() - t0, 2),
                                    "result": result}
        _write(run_dir / "summary.json", summary)
        emit({"type": "stage", "stage": event_stage, "status": status, **step, "result": result})

    summary["status"] = "done"
    _write(run_dir / "summary.json", summary)
    emit({"type": "done", "run_id": run_id})
    return summary
