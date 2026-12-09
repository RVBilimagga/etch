"""OpenLane 2 sign-off flow (floorplan -> place -> CTS -> route -> OpenSTA/DRC/LVS -> GDS), Docker only.

Without `docker` on PATH this returns {"status": "skipped", ...} and never raises for that reason.
Equivalent manual command (from runs/<id>/):
    docker run --rm -v "$PWD:/work" -v "$HOME/.volare:/root/.volare" -w /work/openlane \
        ghcr.io/efabless/openlane2:latest openlane --run-tag etch --overwrite config.json
(`pip install openlane && openlane --dockerized runs/<id>/openlane/config.json` does the same.)
"""
import json
import os
import shutil
import subprocess
from pathlib import Path

IMAGE = os.environ.get("ETCH_OPENLANE_IMAGE", "ghcr.io/efabless/openlane2:latest")
TEMPLATE = Path(__file__).with_name("openlane_config.json")
METRICS = {  # OpenLane 2 final/metrics.json key -> our name
    "design__instance__count": "cells", "design__instance__area": "area_um2",
    "design__die__area": "die_area_um2", "timing__setup__ws": "setup_ws_ns", "timing__setup__wns": "setup_wns_ns",
    "timing__hold__ws": "hold_ws_ns", "power__total": "power_w", "route__drc_errors": "drc_errors",
    "design__lvs_error__count": "lvs_errors",
}


def openlane(run_dir, log=print, timeout_s=3 * 3600) -> dict:
    run_dir = Path(run_dir).resolve()
    cfg_p = run_dir / "config.json"
    clock_mhz = float((json.loads(cfg_p.read_text()) if cfg_p.exists() else {}).get("clock_mhz") or 100)
    ol_dir = run_dir / "openlane"
    ol_dir.mkdir(exist_ok=True)
    cfg = json.loads(TEMPLATE.read_text())
    cfg.update(VERILOG_FILES=["dir::../etch_firewall.v"], CLOCK_PERIOD=round(1000.0 / clock_mhz, 3))
    (ol_dir / "config.json").write_text(json.dumps(cfg, indent=2))
    volare = Path.home() / ".volare"
    cmd = ["docker", "run", "--rm", "-v", f"{run_dir}:/work", "-v", f"{volare}:/root/.volare", "-w", "/work/openlane",
           IMAGE, "openlane", "--run-tag", "etch", "--overwrite", "config.json"]
    res = {"status": "skipped", "reason": "docker not available", "command": " ".join(cmd),
           "config": str(ol_dir / "config.json")}
    if shutil.which("docker"):
        volare.mkdir(exist_ok=True)
        log(f"[openlane] {res['command']}")
        p = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout_s)
        (ol_dir / "openlane.log").write_text(p.stdout + p.stderr)
        mfile = ol_dir / "runs" / "etch" / "final" / "metrics.json"
        if p.returncode or not mfile.exists():
            raise RuntimeError(f"OpenLane failed (rc={p.returncode}), see {ol_dir / 'openlane.log'}:\n"
                               + "\n".join((p.stdout + p.stderr).splitlines()[-20:]))
        m = json.loads(mfile.read_text())
        res = {"status": "done", "command": res["command"], "clock_mhz": clock_mhz,
               **{ours: m[k] for k, ours in METRICS.items() if k in m}}
        ws = res.get("setup_ws_ns")
        if ws is not None:
            res["fmax_mhz"] = round(1000.0 / (1000.0 / clock_mhz - ws), 1)
        gds = list((ol_dir / "runs" / "etch" / "final" / "gds").glob("*.gds"))
        res["gds"] = str(gds[0]) if gds else None
    else:
        log(f"[openlane] skipped: docker not on PATH. Command: {res['command']}")
    (run_dir / "openlane.json").write_text(json.dumps(res, indent=2))
    return res
