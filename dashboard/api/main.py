"""ETCH dashboard backend (CONTRACTS §5). Run: python -m uvicorn dashboard.api.main:app --port 8000

Pipelines and agent sessions run in background threads; their events go to a `Channel` that
keeps the full history (late WebSocket subscribers get the backlog first) and fans out to
per-subscriber asyncio queues via loop.call_soon_threadsafe.
"""
from __future__ import annotations

import asyncio
import json
import secrets
import threading
import time
from pathlib import Path

from fastapi import Body, FastAPI, HTTPException, WebSocket, WebSocketDisconnect
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, PlainTextResponse
from fastapi.staticfiles import StaticFiles

from etch_agent import agent, pipeline

app = FastAPI(title="ETCH")
app.add_middleware(CORSMiddleware, allow_origins=["http://localhost:5173", "http://127.0.0.1:5173"],
                   allow_methods=["*"], allow_headers=["*"])


class Channel:
    TERMINAL = ("done", "error")

    def __init__(self):
        self.history: list[dict] = []
        self.subs: list[tuple[asyncio.AbstractEventLoop, asyncio.Queue]] = []
        self.lock = threading.Lock()

    def publish(self, ev: dict) -> None:
        ev = json.loads(json.dumps(ev, default=str))  # snapshot, JSON-safe
        with self.lock:
            self.history.append(ev)
            for loop, q in self.subs:
                loop.call_soon_threadsafe(q.put_nowait, ev)

    def finished(self) -> bool:
        return bool(self.history) and self.history[-1]["type"] in self.TERMINAL

    async def stream(self, ws: WebSocket) -> None:
        q: asyncio.Queue = asyncio.Queue()
        with self.lock:  # backlog copy + subscribe atomically: no gaps, no duplicates
            backlog = list(self.history)
            sub = (asyncio.get_running_loop(), q)
            self.subs.append(sub)
        try:
            for ev in backlog:
                await ws.send_json(ev)
                if ev["type"] in self.TERMINAL:
                    return
            while True:
                ev = await q.get()
                await ws.send_json(ev)
                if ev["type"] in self.TERMINAL:
                    return
        finally:
            with self.lock:
                self.subs.remove(sub)


channels: dict[str, Channel] = {}  # "etch:<run_id>" / "agent:<session_id>"


def start(key: str, target, **kw) -> Channel:
    ch = channels[key] = Channel()

    def body():
        try:
            target(emit=ch.publish, **kw)
        except Exception as e:  # pipeline/agent report their own errors; this is a last resort
            if not ch.finished():
                ch.publish({"type": "error", "msg": f"{type(e).__name__}: {e}"})

    threading.Thread(target=body, daemon=True, name=key).start()
    return ch


# ---- runs -------------------------------------------------------------------------------------
def run_dir(run_id: str) -> Path:
    try:
        d = pipeline.RUNS_DIR / pipeline.check_id(run_id)
    except ValueError:
        raise HTTPException(400, "invalid run id")
    if not d.is_dir():
        raise HTTPException(404, f"run {run_id} not found")
    return d


def _json(d: Path, name: str):
    p = d / f"{name}.json"
    try:
        return json.loads(p.read_text()) if p.exists() else None
    except json.JSONDecodeError:  # being written right now
        return None


def _status(d: Path) -> str:
    s = _json(d, "summary")
    if s:
        return s["status"]
    return "done" if (d / "synth.json").exists() or (d / "metrics.json").exists() else "unknown"


@app.get("/api/runs")
def list_runs():
    out = []
    for d in pipeline.RUNS_DIR.glob("*/"):
        if not (d / "config.json").exists():
            continue
        s = _json(d, "summary") or {}
        out.append({"id": d.name,
                    "created": s.get("created") or time.strftime("%Y-%m-%dT%H:%M:%S",
                                                                  time.localtime(d.stat().st_mtime)),
                    "config": _json(d, "config"), "metrics": _json(d, "metrics"),
                    "synth": _json(d, "synth"),
                    "sim": _json(d, "sim_gate") or _json(d, "sim_rtl"), "status": _status(d)})
    return sorted(out, key=lambda r: r["created"], reverse=True)


@app.get("/api/runs/{run_id}")
def get_run(run_id: str):
    d = run_dir(run_id)
    return {"id": run_id, **{k: _json(d, k) for k in
                             ("config", "metrics", "compile", "synth", "sim_rtl", "sim_gate", "layout")},
            "status": _status(d)}


@app.get("/api/runs/{run_id}/verilog")
def get_verilog(run_id: str):
    p = run_dir(run_id) / "etch_firewall.v"
    if not p.exists():
        raise HTTPException(404, "no Verilog yet")
    return PlainTextResponse(p.read_text())


@app.get("/api/runs/{run_id}/layout.svg")
def get_layout(run_id: str):
    p = run_dir(run_id) / "layout.svg"
    if not p.exists():
        raise HTTPException(404, "no layout yet")
    return FileResponse(p, media_type="image/svg+xml")


@app.get("/api/pcaps")
def list_pcaps():
    names = sorted(p.stem for p in (pipeline.DATA_DIR / "pcaps").glob("*.pcap"))
    return sorted(names, key=lambda n: n != "mixed_demo")  # demo first


# ---- etch -------------------------------------------------------------------------------------
@app.post("/api/etch")
def post_etch(config: dict = Body(default={})):
    run_id = pipeline.new_run_id()
    start(f"etch:{run_id}", pipeline.run_pipeline, config=config, run_id=run_id)
    return {"run_id": run_id}


async def _replay_finished(ws: WebSocket, key: str, finished_msg: dict | None) -> None:
    ch = channels.get(key)
    if ch:
        await ch.stream(ws)
    elif finished_msg:
        await ws.send_json(finished_msg)
    else:
        await ws.send_json({"type": "error", "msg": f"unknown {key}"})
    await ws.close()


@app.websocket("/ws/etch/{run_id}")
async def ws_etch(ws: WebSocket, run_id: str):
    await ws.accept()
    msg = None
    if f"etch:{run_id}" not in channels:  # started by the CLI / a previous server: report status
        try:
            s = _json(run_dir(run_id), "summary") or {}
            if s.get("status") == "done":
                msg = {"type": "done", "run_id": run_id}
            elif s.get("status") == "failed":
                msg = {"type": "error", "msg": s.get("error")}
        except HTTPException:
            pass
    try:
        await _replay_finished(ws, f"etch:{run_id}", msg)
    except WebSocketDisconnect:
        pass


# ---- agent ------------------------------------------------------------------------------------
@app.post("/api/agent")
def post_agent(body: dict = Body(default={})):
    session_id = f"{time.strftime('%Y%m%d_%H%M%S')}_{secrets.token_hex(2)}"
    start(f"agent:{session_id}", agent.run_agent, constraints=body.get("constraints") or {},
          iterations=max(1, min(int(body.get("iterations") or 8), 50)), session_id=session_id)
    return {"session_id": session_id}


@app.websocket("/ws/agent/{session_id}")
async def ws_agent(ws: WebSocket, session_id: str):
    await ws.accept()
    try:
        await _replay_finished(ws, f"agent:{session_id}", None)
    except WebSocketDisconnect:
        pass


@app.get("/api/agent/latest")
def agent_latest():
    p = pipeline.RUNS_DIR / "agent_latest.json"
    if not p.exists():
        raise HTTPException(404, "no agent session has finished yet")
    return json.loads(p.read_text())


# ---- packet replay ----------------------------------------------------------------------------
def replay_result(d: Path, pcap: str) -> dict:
    """etch_sim.replay.replay_pcap once per (run, pcap); cached in runs/<id>/replay_<pcap>.json."""
    cache = d / f"replay_{pcap}.json"
    if cache.exists():
        return json.loads(cache.read_text())
    from etch_sim.replay import replay_pcap
    res = replay_pcap(d, pipeline.DATA_DIR / "pcaps" / f"{pcap}.pcap")
    res = {"packets": res} if isinstance(res, list) else res
    cache.write_text(json.dumps(res, default=str))
    return res


@app.websocket("/ws/replay/{run_id}")
async def ws_replay(ws: WebSocket, run_id: str, pcap: str = "mixed_demo", rate: float = 200):
    await ws.accept()
    try:
        try:
            d = run_dir(run_id)
            pipeline.check_id(pcap)
            if not (pipeline.DATA_DIR / "pcaps" / f"{pcap}.pcap").exists():
                raise HTTPException(404, f"pcap {pcap} not found")
            res = await asyncio.to_thread(replay_result, d, pcap)
        except Exception as e:
            await ws.send_json({"type": "error", "msg": getattr(e, "detail", None) or f"{type(e).__name__}: {e}"})
            await ws.close()
            return
        cfg = _json(d, "config") or pipeline.DEFAULT_CONFIG
        classes, clock = cfg["classes"], cfg.get("clock_mhz", 100)
        name = lambda c: classes[c] if isinstance(c, int) and 0 <= c < len(classes) else c  # noqa: E731
        packets = res["packets"]
        lab_file = pipeline.DATA_DIR / "pcaps" / f"{pcap}.labels"
        labels = [int(x) for x in lab_file.read_text().split()] if lab_file.exists() else None
        if labels is None and pcap in classes:  # single-class demo pcap: every packet is that class
            labels = [classes.index(pcap)] * len(packets)
        latency = res.get("latency_cycles") or (_json(d, "compile") or {}).get("latency_cycles")
        await ws.send_json({"type": "meta", "n": len(packets), "clock_mhz": clock, "latency_cycles": latency,
                            "latency_ns": latency * 1000 / clock if latency else None})

        rate = max(1.0, min(rate, 100_000.0))
        t0, matches, correct, n_lab, per_class = time.perf_counter(), 0, 0, 0, {c: 0 for c in classes}
        for i, p in enumerate(packets):
            label = labels[i] if labels and i < len(labels) else p.get("label")
            match = p.get("match", p.get("chip") == p.get("model"))
            matches += bool(match)
            if label is not None:
                n_lab += 1
                correct += p.get("chip") == label
            per_class[name(p.get("chip"))] = per_class.get(name(p.get("chip")), 0) + 1
            await ws.send_json({"type": "packet", "i": i, **{k: p.get(k) for k in
                                ("proto", "src_port", "dst_port", "flags", "length", "cycle")},
                                "label": name(label), "chip": name(p.get("chip")), "model": name(p.get("model")),
                                "match": bool(match)})
            ahead = (i + 1) / rate - (time.perf_counter() - t0)  # pace without per-packet sleeps
            if ahead > 0.01:
                await asyncio.sleep(ahead)
        n = len(packets)
        await ws.send_json({"type": "summary", "n": n, "match_rate": matches / n if n else None,
                            "accuracy": correct / n_lab if n_lab else None, "per_class": per_class,
                            "decisions_per_s_chip": clock * 1e6})
        await ws.close()
    except WebSocketDisconnect:
        pass


DIST = Path(__file__).resolve().parents[1] / "web" / "dist"
if DIST.is_dir():  # after the API routes so /api and /ws win
    app.mount("/", StaticFiles(directory=DIST, html=True), name="web")
