"""Build the labelled dataset (frames -> features) and the demo pcaps.

`python -m etch_features.dataset` rebuilds data/dataset.npz and data/pcaps/*.
"""
from __future__ import annotations

import random
from pathlib import Path

import numpy as np
from sklearn.model_selection import train_test_split

from .extract import extract_frames
from .pcap import write_pcap
from .traffic import CLASSES, generate

DATA = Path(__file__).resolve().parent.parent / "data"
CACHE = DATA / "dataset.npz"
COUNTS = {"benign": 12000, "port_scan": 3000, "syn_flood": 3000, "udp_flood": 3000, "malformed": 3000}
DEMO_SEED = 1234  # demo pcaps never share a seed with the training data


def build_dataset(seed: int = 0) -> dict:
    X = np.vstack([extract_frames(generate(c, COUNTS[c], seed)) for c in CLASSES])
    y = np.concatenate([np.full(COUNTS[c], i, np.int64) for i, c in enumerate(CLASSES)])
    X_tr, X_rest, y_tr, y_rest = train_test_split(X, y, test_size=0.3, stratify=y, random_state=seed)
    X_va, X_te, y_va, y_te = train_test_split(X_rest, y_rest, test_size=0.5, stratify=y_rest, random_state=seed)
    return dict(X_train=X_tr, y_train=y_tr, X_val=X_va, y_val=y_va, X_test=X_te, y_test=y_te,
                classes=list(CLASSES))


def load_dataset(seed: int = 0, rebuild: bool = False) -> dict:
    """Train/val/test splits (70/15/15, stratified), cached at data/dataset.npz."""
    if CACHE.exists() and not rebuild:
        z = np.load(CACHE)
        if int(z["seed"]) == seed:
            d = {k: z[k] for k in z.files if k not in ("seed", "classes")}
            return d | {"classes": [str(c) for c in z["classes"]]}
    d = build_dataset(seed)
    CACHE.parent.mkdir(parents=True, exist_ok=True)
    np.savez_compressed(CACHE, seed=seed, **{k: (np.array(v) if k == "classes" else v) for k, v in d.items()})
    return d


# Demo story: (class, frames, share of benign background mixed into the burst)
STORY = [("benign", 300, 1.0), ("port_scan", 250, 0.3), ("benign", 200, 1.0), ("syn_flood", 400, 0.15),
         ("benign", 200, 1.0), ("udp_flood", 300, 0.25), ("benign", 150, 1.0), ("malformed", 100, 0.5),
         ("benign", 100, 1.0)]


def write_demo_pcaps(out: Path = DATA / "pcaps", seed: int = DEMO_SEED) -> None:
    for i, c in enumerate(CLASSES):
        write_pcap(out / f"{c}.pcap", generate(c, 300, seed + i))
    pools = {c: iter(generate(c, 3000, seed + 100 + i)) for i, c in enumerate(CLASSES)}
    r = random.Random(seed)
    frames, labels = [], []
    for c, n, bg in STORY:
        for _ in range(n):
            k = "benign" if r.random() < bg else c
            frames.append(next(pools[k]))
            labels.append(CLASSES.index(k))
    write_pcap(out / "mixed_demo.pcap", frames)
    (out / "mixed_demo.labels").write_text("".join(f"{l}\n" for l in labels))


if __name__ == "__main__":
    d = load_dataset(0, rebuild=True)
    print({k: v.shape for k, v in d.items() if k != "classes"})
    print("train class counts:", np.bincount(d["y_train"]).tolist())
    write_demo_pcaps()
    print("wrote", DATA / "dataset.npz", "and", sorted(p.name for p in (DATA / "pcaps").iterdir()))
