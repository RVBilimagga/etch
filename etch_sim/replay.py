"""Packet replay: pcap -> features -> Icarus sim of the generated chip, vs the PyTorch model."""
from __future__ import annotations

import json
from pathlib import Path

import numpy as np

from etch_train.model import load, predict_np

from . import simulate

PROTO = {6: "TCP", 17: "UDP", 1: "ICMP"}
FLAG_LETTERS = "FSRPAU"  # TCP flag bits 0..5


def _header(frame: bytes) -> dict:
    from etch_features.extract import parse
    f = parse(frame)
    if f is None:
        return {"proto": "other", "src_port": 0, "dst_port": 0, "flags": "", "length": len(frame)}
    return {"proto": PROTO.get(f["proto"], "other"), "src_port": f["sport"], "dst_port": f["dport"],
            "flags": "".join(c for k, c in enumerate(FLAG_LETTERS) if f["flags"] >> k & 1),
            "length": f["total"]}


def replay_pcap(run_dir: Path, pcap) -> list[dict]:
    """pcap: path to a .pcap (labels read from a sibling .labels file if present) or an
    (N, n_inputs) feature array. Returns one dict per packet:
    {i, chip, model, match, cycle} + {proto, src_port, dst_port, flags, length} (+ label).
    cycle = clock on which the chip's decision appeared, counted from packet 0 entering."""
    run_dir = Path(run_dir)
    headers, labels = None, None
    if isinstance(pcap, (str, Path)):
        from etch_features.extract import features_from_frame
        from etch_features.pcap import read_pcap
        frames = read_pcap(pcap)
        X = np.stack([features_from_frame(f) for f in frames])
        headers = [_header(f) for f in frames]
        lab = Path(pcap).with_suffix(".labels")
        if lab.exists():
            labels = [int(s) for s in lab.read_text().split()]
    else:
        X = np.asarray(pcap, dtype=np.uint8)
    model, _ = load(run_dir / "model.pt")
    cb = json.loads((run_dir / "compile.json").read_text())["class_bits"]
    r = simulate(run_dir / "etch_firewall.v", X, run_dir / "sim", cb, tag="replay")
    ref = predict_np(model, X)
    out = []
    for i in range(len(X)):
        d = {"i": i, "chip": int(r["chip"][i]), "model": int(ref[i]),
             "match": bool(r["chip"][i] == ref[i]), "cycle": int(r["cycles"][i] - r["first_in"])}
        if headers:
            d.update(headers[i])
        if labels and i < len(labels):
            d["label"] = labels[i]
        out.append(d)
    return out
