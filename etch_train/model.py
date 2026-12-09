"""EtchNet: a sparse, quantised, low-fan-in network whose neurons are small enough
to enumerate as truth tables.

Every neuron sees `fan_in` inputs, each `in_bits` wide, so it has exactly
2 ** (fan_in * in_bits) possible input combinations. `SparseQuantLayer.truth_table`
enumerates them by running the *same* module code used at inference, so the
compiled circuit is bit-exact with `EtchNet.forward` in eval mode.

Truth-table row index convention (shared with etch_compile and the Verilog):
    row = sum(level_k << (in_bits * k) for k in range(fan_in))
i.e. neuron input 0 sits in the least-significant bits.
"""
from __future__ import annotations

from pathlib import Path

import numpy as np
import torch
from torch import nn

MAX_TABLE_BITS = 12  # fan_in * in_bits cap -> at most 4096 rows per neuron


def ste_round(x: torch.Tensor) -> torch.Tensor:
    """Round in the forward pass, identity gradient in the backward pass."""
    return x + (torch.round(x) - x).detach()


class SparseQuantLayer(nn.Module):
    def __init__(self, in_features: int, out_features: int, fan_in: int,
                 in_bits: int, out_bits: int, seed: int):
        super().__init__()
        fan_in = min(fan_in, in_features)
        if fan_in * in_bits > MAX_TABLE_BITS:
            raise ValueError(f"fan_in*in_bits={fan_in * in_bits} exceeds {MAX_TABLE_BITS}")
        g = torch.Generator().manual_seed(seed)
        idx = torch.stack([torch.randperm(in_features, generator=g)[:fan_in]
                           for _ in range(out_features)])
        self.register_buffer("idx", idx)  # (out, fan_in) input indices
        self.weight = nn.Parameter(torch.randn(out_features, fan_in, generator=g) / fan_in ** 0.5)
        self.bias = nn.Parameter(torch.zeros(out_features))
        self.bn = nn.BatchNorm1d(out_features)
        self.in_features, self.out_features = in_features, out_features
        self.fan_in, self.in_bits, self.out_bits = fan_in, in_bits, out_bits
        self.levels = 2 ** out_bits - 1

    def pre_act(self, gathered: torch.Tensor) -> torch.Tensor:
        """gathered: (B, out, fan_in) integer levels -> (B, out) pre-activation."""
        z = (gathered * self.weight).sum(-1) + self.bias
        return self.bn(z)

    def quant(self, z: torch.Tensor) -> torch.Tensor:
        return ste_round(torch.clamp(z, 0, self.levels))

    def gather(self, x: torch.Tensor) -> torch.Tensor:
        return x[:, self.idx].contiguous()

    def forward(self, x: torch.Tensor) -> torch.Tensor:
        return self.quant(self.pre_act(self.gather(x)))

    @torch.no_grad()
    def truth_table(self) -> np.ndarray:
        """(out_features, 2**(fan_in*in_bits)) int array of output levels. Call in eval mode."""
        rows = 2 ** (self.fan_in * self.in_bits)
        r = torch.arange(rows)
        mask = 2 ** self.in_bits - 1
        combos = torch.stack([(r >> (self.in_bits * k)) & mask for k in range(self.fan_in)], 1)
        combos = combos.to(self.weight.dtype)
        gathered = combos[:, None, :].expand(rows, self.out_features, self.fan_in).contiguous()
        q = self.quant(self.pre_act(gathered))  # (rows, out)
        return q.T.round().long().cpu().numpy()


class EtchNet(nn.Module):
    """Input: (B, n_inputs) 0/1 feature bits. Output: (B, n_classes) quantised scores."""

    def __init__(self, n_inputs: int, n_classes: int, hidden: list[int], fan_in: list[int],
                 bits: list[int], out_bits: int, seed: int = 0, **_ignored):
        super().__init__()
        if len(fan_in) != len(hidden) + 1 or len(bits) != len(hidden):
            raise ValueError("need len(fan_in) == len(hidden)+1 and len(bits) == len(hidden)")
        sizes = [n_inputs] + list(hidden) + [n_classes]
        in_bits = [1] + list(bits)
        out_b = list(bits) + [out_bits]
        self.layers = nn.ModuleList(
            SparseQuantLayer(sizes[i], sizes[i + 1], fan_in[i], in_bits[i], out_b[i], seed * 1000 + i)
            for i in range(len(sizes) - 1))

    def forward(self, x: torch.Tensor) -> torch.Tensor:
        for layer in self.layers:
            x = layer(x)
        return x

    def logits(self, x: torch.Tensor) -> torch.Tensor:
        """Continuous pre-activation of the output layer (for the training loss)."""
        for layer in self.layers[:-1]:
            x = layer(x)
        last = self.layers[-1]
        return last.pre_act(last.gather(x))

    @torch.no_grad()
    def predict(self, x: torch.Tensor) -> torch.Tensor:
        """argmax over quantised scores; ties -> lowest class index (matches the Verilog)."""
        return self(x).argmax(1)


MODEL_KEYS = ("n_inputs", "n_classes", "hidden", "fan_in", "bits", "out_bits", "seed")


def build_model(config: dict) -> EtchNet:
    return EtchNet(**{k: config[k] for k in MODEL_KEYS})


def save(model: EtchNet, path: Path, config: dict) -> None:
    torch.save({"config": config, "state": model.state_dict()}, path)


def load(path: Path) -> tuple[EtchNet, dict]:
    """Load a checkpoint in eval mode, float64 (the precision truth tables are built in)."""
    ckpt = torch.load(path, map_location="cpu", weights_only=False)
    model = build_model(ckpt["config"])
    model.load_state_dict(ckpt["state"])
    return model.double().eval(), ckpt["config"]


def predict_np(model: EtchNet, X: np.ndarray) -> np.ndarray:
    """X: (N, n_inputs) uint8 bits -> (N,) int class ids."""
    dtype = next(model.parameters()).dtype
    return model.predict(torch.as_tensor(X, dtype=dtype)).cpu().numpy()


if __name__ == "__main__":
    # Self-check: lookup through enumerated truth tables == module forward, bit for bit.
    cfg = dict(n_inputs=23, n_classes=5, hidden=[16, 8], fan_in=[6, 6, 6], bits=[2, 2],
               out_bits=3, seed=0)
    m = build_model(cfg)
    m.train()
    m(torch.randint(0, 2, (256, 23)).float())  # populate BN running stats
    m = m.double().eval()
    X = torch.randint(0, 2, (2000, 23)).double()
    tables = [l.truth_table() for l in m.layers]
    act = X.long().numpy()
    for l, t in zip(m.layers, tables):
        idx = l.idx.numpy()
        row = sum(act[:, idx[:, k]] << (l.in_bits * k) for k in range(l.fan_in))  # (N, out)
        act = t[np.arange(t.shape[0])[None, :], row]
    ref = m(X).long().numpy()
    assert (act == ref).all(), "truth-table lookup diverged from forward"
    print("ok: truth tables bit-exact on", len(X), "vectors")
