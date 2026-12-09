"""Enumerate every neuron of a trained EtchNet into a truth table (JSON-able)."""
from __future__ import annotations

import numpy as np


def build_tables(model) -> dict:
    """model: EtchNet in eval mode (float64, as returned by etch_train.model.load).

    Row convention (etch_train.model): row = sum(level_k << (in_bits*k)), input 0 in the LSBs.
    """
    layers = []
    for layer in model.layers:
        layers.append({
            "fan_in": layer.fan_in, "in_bits": layer.in_bits, "out_bits": layer.out_bits,
            "idx": layer.idx.tolist(),                    # (neurons, fan_in) source indices
            "tables": layer.truth_table().tolist(),       # (neurons, 2**(fan_in*in_bits))
        })
    return {"n_inputs": model.layers[0].in_features,
            "n_classes": model.layers[-1].out_features, "layers": layers}


def lookup(tables: dict, X: np.ndarray) -> np.ndarray:
    """Evaluate the network purely through its truth tables -> (N, n_classes) scores."""
    act = np.asarray(X, dtype=np.int64)
    for L in tables["layers"]:
        idx, t = np.array(L["idx"]), np.array(L["tables"])
        row = sum(act[:, idx[:, k]] << (L["in_bits"] * k) for k in range(L["fan_in"]))
        act = t[np.arange(t.shape[0])[None, :], row]
    return act
