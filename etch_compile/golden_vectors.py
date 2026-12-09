"""Golden test vectors: what the PyTorch model says, for the chip to match bit-for-bit."""
from __future__ import annotations

from pathlib import Path

import numpy as np

from etch_train.model import predict_np


def to_hex_lines(X: np.ndarray) -> str:
    """Row i -> hex word whose bit j is X[i, j] (features[j] in the Verilog)."""
    X = np.asarray(X, dtype=np.int64)
    vals = X @ (1 << np.arange(X.shape[1], dtype=np.int64))
    w = (X.shape[1] + 3) // 4
    return "".join(f"{v:0{w}x}\n" for v in vals)


def write_vectors(model, X: np.ndarray, run_dir: Path, y=None, name: str = "") -> dict:
    """Writes [<name>_]vectors.hex, expected.hex and (if y) labels.txt into run_dir."""
    run_dir = Path(run_dir)
    pre = f"{name}_" if name else ""
    expected = predict_np(model, X)
    paths = {"vectors": run_dir / f"{pre}vectors.hex", "expected": run_dir / f"{pre}expected.hex"}
    paths["vectors"].write_text(to_hex_lines(X))
    paths["expected"].write_text("".join(f"{int(c):x}\n" for c in expected))
    if y is not None:
        paths["labels"] = run_dir / f"{pre}labels.txt"
        paths["labels"].write_text("".join(f"{int(c)}\n" for c in y))
    return {"n": len(X), "expected": expected, **{k: str(p) for k, p in paths.items()}}
