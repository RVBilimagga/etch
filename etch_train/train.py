"""Train EtchNet (quantisation-aware) on the packet dataset and write model.pt + metrics.json.

`python -m etch_train.train runs/baseline` (creates config.json with defaults if absent).
"""
from __future__ import annotations

import copy
import json
import sys
import time
import warnings
from pathlib import Path

import numpy as np
import torch
import torch.nn.functional as F
from sklearn.metrics import accuracy_score, confusion_matrix, f1_score, recall_score

from etch_features.dataset import load_dataset
from etch_train import model as M

DEFAULT_CONFIG = {"n_inputs": 23, "n_classes": 5,
                  "classes": ["benign", "port_scan", "syn_flood", "udp_flood", "malformed"],
                  "hidden": [64, 32, 16], "fan_in": [6, 6, 6, 6], "bits": [2, 2, 2], "out_bits": 3,
                  "seed": 0, "epochs": 30, "lr": 0.01, "batch_size": 512, "clock_mhz": 100}
Q_WEIGHT, Q_TEMP = 0.5, 1.0  # loss = CE(logits) + Q_WEIGHT * CE(Q_TEMP * quantised scores)


def _forward(net: M.EtchNet, x: torch.Tensor):
    """(continuous output pre-activation, quantised output scores) in one pass."""
    for layer in net.layers[:-1]:
        x = layer(x)
    last = net.layers[-1]
    z = last.pre_act(last.gather(x))
    return z, last.quant(z)


def _scores(y, p, n_classes):
    return accuracy_score(y, p), f1_score(y, p, average="macro", labels=range(n_classes), zero_division=0)


def float_baseline(d: dict, seed: int) -> dict:
    """Unconstrained float MLP on the same bits: the accuracy ceiling to compare against."""
    from sklearn.exceptions import ConvergenceWarning
    from sklearn.neural_network import MLPClassifier
    with warnings.catch_warnings():
        warnings.simplefilter("ignore", ConvergenceWarning)
        clf = MLPClassifier((64, 32), max_iter=60, random_state=seed).fit(d["X_train"], d["y_train"])
    acc, f1 = _scores(d["y_test"], clf.predict(d["X_test"]), len(d["classes"]))
    return {"accuracy": round(acc, 4), "macro_f1": round(f1, 4)}


def train(run_dir, log=print, **kw) -> dict:
    run_dir = Path(run_dir)
    run_dir.mkdir(parents=True, exist_ok=True)
    cfg_path = run_dir / "config.json"
    cfg = DEFAULT_CONFIG | (json.loads(cfg_path.read_text()) if cfg_path.exists() else {}) | kw
    cfg_path.write_text(json.dumps(cfg, indent=2))
    gen = torch.Generator().manual_seed(cfg["seed"])  # local RNG: safe when other threads use torch

    d = load_dataset(0)
    n_cls = cfg["n_classes"]
    Xtr, ytr = torch.tensor(d["X_train"], dtype=torch.float32), torch.tensor(d["y_train"])
    Xva = torch.tensor(d["X_val"], dtype=torch.float32)
    counts = np.bincount(d["y_train"], minlength=n_cls)
    weight = torch.tensor(counts.sum() / (n_cls * counts), dtype=torch.float32)  # attacks are rarer

    net = M.build_model(cfg)
    opt = torch.optim.Adam(net.parameters(), lr=cfg["lr"])
    sched = torch.optim.lr_scheduler.CosineAnnealingLR(opt, cfg["epochs"])
    log(f"train: {len(Xtr)} samples, hidden={cfg['hidden']} fan_in={cfg['fan_in']} bits={cfg['bits']} "
        f"out_bits={cfg['out_bits']}, {cfg['epochs']} epochs")
    best_f1, best_state, t0 = -1.0, None, time.time()
    for ep in range(cfg["epochs"]):
        net.train()
        perm = torch.randperm(len(Xtr), generator=gen)
        total = 0.0
        for i in range(0, len(Xtr), cfg["batch_size"]):
            b = perm[i:i + cfg["batch_size"]]
            if len(b) < 2:
                continue  # BatchNorm needs >1 sample
            z, q = _forward(net, Xtr[b])
            loss = F.cross_entropy(z, ytr[b], weight=weight) + \
                Q_WEIGHT * F.cross_entropy(Q_TEMP * q, ytr[b], weight=weight)
            opt.zero_grad()
            loss.backward()
            opt.step()
            total += loss.item() * len(b)
        sched.step()
        net.eval()
        _, f1 = _scores(d["y_val"], net.predict(Xva).numpy(), n_cls)
        mark = ""
        if f1 > best_f1:
            best_f1, best_state, mark = f1, copy.deepcopy(net.state_dict()), "  *best"
        log(f"epoch {ep + 1:3d}/{cfg['epochs']}  loss {total / len(Xtr):.4f}  "
            f"val quantised macro-F1 {f1:.4f}{mark}")
    train_seconds = time.time() - t0
    net.load_state_dict(best_state)
    M.save(net, run_dir / "model.pt", cfg)

    model, _ = M.load(run_dir / "model.pt")  # float64 eval: what the truth tables are built from
    pred = M.predict_np(model, d["X_test"])
    y = d["y_test"]
    acc, f1 = _scores(y, pred, n_cls)
    recall = recall_score(y, pred, average=None, labels=range(n_cls), zero_division=0)
    log("float baseline (sklearn MLP 64-32) ...")
    metrics = {"accuracy": round(acc, 4), "macro_f1": round(f1, 4),
               "per_class_recall": {c: round(float(r), 4) for c, r in zip(cfg["classes"], recall)},
               "confusion": confusion_matrix(y, pred, labels=range(n_cls)).tolist(),
               "float_baseline": float_baseline(d, cfg["seed"]),
               "n_test": int(len(y)), "train_seconds": round(train_seconds, 2)}
    (run_dir / "metrics.json").write_text(json.dumps(metrics, indent=2))
    log(f"test: quantised acc {acc:.4f} macro-F1 {f1:.4f} | float baseline macro-F1 "
        f"{metrics['float_baseline']['macro_f1']:.4f} | {train_seconds:.1f}s")
    return metrics


if __name__ == "__main__":
    print(json.dumps(train(sys.argv[1] if len(sys.argv) > 1 else "runs/baseline"), indent=2))
