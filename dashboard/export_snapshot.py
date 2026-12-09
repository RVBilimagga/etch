"""Export real backend results into dashboard/web/public/snapshot/ for the static (Vercel) build.

The static site cannot train, synthesise or simulate, so it replays what the real backend
produced: run details, Verilog, layout, agent session, and the replay event streams recorded
from the Icarus simulation. Usage: python dashboard/export_snapshot.py [run_id ...]
"""
import json
import shutil
import sys
from pathlib import Path

from fastapi.testclient import TestClient

from dashboard.api.main import app

OUT = Path(__file__).parent / "web" / "public" / "snapshot"


def main(run_ids: list[str]) -> None:
    c = TestClient(app)
    shutil.rmtree(OUT, ignore_errors=True)
    (OUT / "runs").mkdir(parents=True)
    runs = [r for r in c.get("/api/runs").json() if r["id"] in run_ids]
    (OUT / "runs.json").write_text(json.dumps(runs))
    pcaps = c.get("/api/pcaps").json()
    (OUT / "pcaps.json").write_text(json.dumps(pcaps))
    (OUT / "agent_latest.json").write_text(c.get("/api/agent/latest").text)
    for rid in run_ids:
        (OUT / "runs" / f"{rid}.json").write_text(c.get(f"/api/runs/{rid}").text)
        (OUT / "runs" / f"{rid}.v").write_text(c.get(f"/api/runs/{rid}/verilog").text, encoding="utf-8")
        (OUT / "runs" / f"{rid}.svg").write_text(c.get(f"/api/runs/{rid}/layout.svg").text, encoding="utf-8")
        (OUT / "replay" / rid).mkdir(parents=True, exist_ok=True)
        for p in pcaps:
            events = []
            with c.websocket_connect(f"/ws/replay/{rid}?pcap={p}&rate=100000") as ws:
                while True:
                    e = ws.receive_json()
                    events.append(e)
                    if e["type"] in ("summary", "error"):
                        break
            (OUT / "replay" / rid / f"{p}.json").write_text(json.dumps(events, separators=(",", ":")))
            print(f"{rid}/{p}: {len(events)} events, last={events[-1]['type']}")
    print(f"snapshot written to {OUT}")


if __name__ == "__main__":
    main(sys.argv[1:] or ["baseline"])
