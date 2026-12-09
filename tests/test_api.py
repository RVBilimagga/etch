"""Dashboard API with fake stages / evaluate / replay (FastAPI TestClient)."""
import json
import sys
import types

import pytest
from fastapi.testclient import TestClient

from etch_agent import pipeline, tools
from test_agent import FAKES, fake_env, fake_evaluate  # noqa: F401 (fixture)


@pytest.fixture
def client(fake_env):
    from dashboard.api import main
    run = pipeline.RUNS_DIR / "demo"
    run.mkdir(parents=True)
    for name, obj in {"config": pipeline.DEFAULT_CONFIG, "metrics": {"macro_f1": 0.9},
                      "compile": {"latency_cycles": 4}, "sim_rtl": {"match_rate": 1.0}}.items():
        (run / f"{name}.json").write_text(json.dumps(obj))
    (run / "etch_firewall.v").write_text("module etch_firewall; endmodule\n")
    pcaps = pipeline.DATA_DIR / "pcaps"
    pcaps.mkdir(parents=True)
    (pcaps / "mixed_demo.pcap").write_bytes(b"")
    (pcaps / "mixed_demo.labels").write_text("0\n2\n2\n")
    (pcaps / "port_scan.pcap").write_bytes(b"")
    return TestClient(main.app)


def drain(ws):
    events = []
    while not events or events[-1]["type"] not in ("done", "error", "summary"):
        events.append(ws.receive_json())
    return events


def test_runs_list_and_detail(client):
    runs = client.get("/api/runs").json()
    assert [r["id"] for r in runs] == ["demo"]
    assert runs[0]["metrics"]["macro_f1"] == 0.9 and runs[0]["sim"]["match_rate"] == 1.0
    d = client.get("/api/runs/demo").json()
    assert d["compile"]["latency_cycles"] == 4 and d["synth"] is None and d["layout"] is None
    assert client.get("/api/runs/demo/verilog").text.startswith("module etch_firewall")
    assert client.get("/api/runs/demo/layout.svg").status_code == 404
    assert client.get("/api/runs/nope").status_code == 404
    assert client.get("/api/runs/bad%20id").status_code == 400
    assert "argparse" not in client.get("/api/runs/..%2F..%2Fetch_cli.py").text
    assert client.get("/api/pcaps").json() == ["mixed_demo", "port_scan"]


def test_etch_stream(client):
    run_id = client.post("/api/etch", json={"epochs": 3}).json()["run_id"]
    with client.websocket_connect(f"/ws/etch/{run_id}") as ws:
        events = drain(ws)
    assert events[-1] == {"type": "done", "run_id": run_id}
    assert {"type": "stage", "stage": "synth", "status": "start"} in events
    assert json.loads((pipeline.RUNS_DIR / run_id / "config.json").read_text())["epochs"] == 3
    with client.websocket_connect(f"/ws/etch/{run_id}") as ws:  # late subscriber gets the backlog
        assert drain(ws) == events
    assert next(r for r in client.get("/api/runs").json() if r["id"] == run_id)["status"] == "done"


def test_agent_session(client, monkeypatch):
    monkeypatch.setattr(tools, "evaluate", fake_evaluate)
    assert client.get("/api/agent/latest").status_code == 404
    sid = client.post("/api/agent", json={"constraints": {"max_area_um2": 50000, "min_clock_mhz": 100,
                                                          "min_attack_recall": 0.5},
                                          "iterations": 3}).json()["session_id"]
    with client.websocket_connect(f"/ws/agent/{sid}") as ws:
        events = drain(ws)
    kinds = [e["type"] for e in events]
    assert kinds.count("trial") == 3 and kinds[-1] == "done" and "thought" in kinds
    assert events[-1]["report"].startswith("# ETCH co-design report")
    latest = client.get("/api/agent/latest").json()
    assert latest["session_id"] == sid and len(latest["trials"]) == 3 and latest["trace"]


def test_replay_stream(client, monkeypatch):
    calls = []

    def replay_pcap(run_dir, pcap):
        calls.append(pcap)
        return [{"i": i, "chip": c, "model": c, "match": True, "cycle": i + 4, "proto": "TCP",
                 "src_port": 1000 + i, "dst_port": 80, "flags": "S", "length": 60, "label": c}
                for i, c in enumerate([0, 2, 1])]
    monkeypatch.setitem(sys.modules, "etch_sim.replay", types.SimpleNamespace(replay_pcap=replay_pcap))
    for _ in range(2):  # second time served from runs/demo/replay_mixed_demo.json
        with client.websocket_connect("/ws/replay/demo?pcap=mixed_demo&rate=1000") as ws:
            events = drain(ws)
        assert events[0] == {"type": "meta", "n": 3, "clock_mhz": 100, "latency_cycles": 4, "latency_ns": 40.0}
        pk = [e for e in events if e["type"] == "packet"]
        assert [p["chip"] for p in pk] == ["benign", "syn_flood", "port_scan"]
        assert pk[1]["label"] == "syn_flood" and pk[0]["flags"] == "S"
        s = events[-1]
        assert s["match_rate"] == 1.0 and s["accuracy"] == pytest.approx(2 / 3)
        assert s["per_class"]["syn_flood"] == 1 and s["decisions_per_s_chip"] == 100e6
    assert len(calls) == 1
    with client.websocket_connect("/ws/replay/demo?pcap=missing") as ws:
        assert ws.receive_json()["type"] == "error"
