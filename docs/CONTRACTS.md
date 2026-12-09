# ETCH internal contracts

Every module agrees on these. Run everything from the repo root (`python -m ...`).
Python 3.11, Windows + Linux. No Docker, Verilator or native Yosys on the dev box:
- Verilog simulation: **Icarus Verilog** (`iverilog`, `vvp` on PATH).
- Synthesis: **yowasp-yosys** (pip, WebAssembly Yosys + ABC; `yowasp-yosys` CLI / `yowasp_yosys.run_yosys`).
- OpenLane: only via Docker when present; otherwise the step is skipped with a clear message.

## 1. Feature vector (23 bits) — `etch_features`

`features[i]` is bit i of the Verilog `features[22:0]` port, and column i of the numpy `X` (uint8 0/1).

| bits | field | encoding |
|---|---|---|
| 0-1 | IP protocol | 0 TCP, 1 UDP, 2 ICMP, 3 other (bit0 = LSB) |
| 2-7 | TCP flags | FIN, SYN, RST, PSH, ACK, URG (one bit each, 0 if not TCP) |
| 8-10 | dst port class | 3-bit bucket code (see `etch_features/buckets.json`) |
| 11-12 | src port class | 2-bit bucket code |
| 13-15 | IP total length | 3-bit bucket code |
| 16-17 | TTL | 2-bit bucket code |
| 18-19 | TCP window | 2-bit bucket code (0 if not TCP) |
| 20 | IP options present | IHL > 5 |
| 21-22 | DF, MF fragment flags | one bit each |

Multi-bit codes are stored LSB first at the lower bit index.

Classes (index = `class_out` value): `0 benign, 1 port_scan, 2 syn_flood, 3 udp_flood, 4 malformed`.

API:
- `etch_features.extract.features_from_frame(frame: bytes) -> np.ndarray` shape (23,), uint8. Input is a raw Ethernet frame.
- `etch_features.pcap.read_pcap(path) -> list[bytes]`, `write_pcap(path, frames)` (stdlib `struct`, classic libpcap format, linktype 1).
- `etch_features.traffic.generate(kind: str, n: int, seed: int) -> list[bytes]` synthetic frames per class.
- `etch_features.dataset.load_dataset(seed=0) -> dict` with keys `X_train,y_train,X_val,y_val,X_test,y_test` (X uint8 (N,23), y int64) and `classes` (list[str]). Cached at `data/dataset.npz`.
- Demo pcaps: `data/pcaps/<class>.pcap` and `data/pcaps/mixed_demo.pcap` with labels in `data/pcaps/mixed_demo.labels` (one int per line).

## 2. Model — `etch_train/model.py` (DONE, do not change semantics)

`EtchNet(n_inputs, n_classes, hidden, fan_in, bits, out_bits, seed)`; `build_model(config)`, `save(model, path, config)`, `load(path) -> (model float64 eval, config)`, `predict_np(model, X)`.
Each `SparseQuantLayer` has `idx` (out, fan_in), `in_bits`, `out_bits`, `fan_in`, and `truth_table() -> (out, 2**(fan_in*in_bits))`.
Row index: `row = sum(level_k << (in_bits*k))`, neuron input 0 in the LSBs. Prediction = argmax of output-layer scores, ties -> lowest index.

Run config (JSON; the co-design agent edits it):
```json
{"n_inputs": 23, "n_classes": 5, "classes": ["benign","port_scan","syn_flood","udp_flood","malformed"],
 "hidden": [64, 32, 16], "fan_in": [6, 6, 6, 6], "bits": [2, 2, 2], "out_bits": 3, "seed": 0,
 "epochs": 30, "lr": 0.01, "batch_size": 512, "clock_mhz": 100}
```

## 3. Run directory — `runs/<run_id>/`

| file | written by |
|---|---|
| `config.json` | pipeline |
| `model.pt`, `metrics.json` | `etch_train.train.train` |
| `tables.json`, `etch_firewall.v`, `compile.json` | `etch_compile.compile_run` |
| `vectors.hex`, `expected.hex`, `labels.txt` | `etch_compile.golden_vectors.write_vectors` |
| `sim_rtl.json`, `sim_gate.json` | `etch_sim` |
| `netlist_generic.v`, `netlist_sky130.v`, `synth.json`, `synth.log` | `etch_flow.synth` |
| `layout.gds`, `layout.svg`, `layout.json` | `etch_flow.layout` |
| `openlane.json` / `openlane/` | `etch_flow.openlane` (Docker only) |

`metrics.json`: `{"accuracy", "macro_f1", "per_class_recall": {cls: r}, "confusion": [[...]], "float_baseline": {"accuracy","macro_f1"}, "n_test", "train_seconds"}`

`compile.json`: `{"neurons", "layers": [{"neurons","fan_in","in_bits","out_bits","rows"}], "table_rows_total", "latency_cycles", "verilog_lines", "n_inputs", "class_bits"}`

`synth.json`: `{"cells", "area_um2", "cell_types": {name: count}, "area_by_layer": {"layer0": um2, ...}, "critical_path_ns", "fmax_mhz", "clock_mhz", "slack_ns", "timing_met", "flops", "note"}`

`sim_rtl.json` / `sim_gate.json`: `{"n", "match", "match_rate", "mismatches": [first 20], "latency_cycles", "throughput_per_cycle", "accuracy_vs_labels"}`

Every stage function: `fn(run_dir: Path, log: Callable[[str], None] = print, **kw) -> dict` (also writes its json), raises on failure.

## 4. Verilog top (emitted by `etch_compile`)

```verilog
module etch_firewall (
  input  wire        clk, rst_n, valid_in,
  input  wire [N_IN-1:0] features,
  output reg         valid_out,
  output reg  [CB-1:0] class_out);
```
Pipeline register after every layer; argmax registered into `class_out`. `latency_cycles` = cycles from `valid_in` to `valid_out`; one new packet per clock.
Golden vectors: `vectors.hex` one feature vector per line (hex, zero-padded), `expected.hex` one class id per line (hex).

## 5. HTTP API — `dashboard/api` (FastAPI, port 8000, all under `/api`, CORS open for localhost:5173)

- `GET /api/runs` -> `[{"id","created","config","metrics","synth","sim","status"}]`
- `GET /api/runs/{id}` -> `{"id","config","metrics","compile","synth","sim_rtl","sim_gate","layout","status"}` (missing parts = null)
- `GET /api/runs/{id}/verilog` -> text/plain; `GET /api/runs/{id}/layout.svg` -> image/svg+xml
- `GET /api/pcaps` -> `["mixed_demo", "port_scan", ...]`
- `POST /api/etch` body = config (partial ok, merged into default) -> `{"run_id"}`
- `WS /ws/etch/{run_id}` events:
  `{"type":"stage","stage":"train|compile|verify|synth|layout|openlane","status":"start|done|skipped|error","result":{...}}`,
  `{"type":"log","stage":..,"msg":..}`, `{"type":"done","run_id":..}`, `{"type":"error","msg":..}`
- `WS /ws/replay/{run_id}?pcap=mixed_demo&rate=200` events:
  `{"type":"meta","n","clock_mhz","latency_cycles","latency_ns"}`, then per packet
  `{"type":"packet","i","proto","src_port","dst_port","flags":"S|A|F|R|P|U letters","length","label","chip","model","match","cycle"}`,
  finally `{"type":"summary","n","match_rate","accuracy","per_class":{...},"decisions_per_s_chip"}`.
  `chip` comes from the Icarus simulation of the generated Verilog, `model` from the PyTorch model.
- `POST /api/agent` body `{"constraints":{"max_area_um2","min_clock_mhz","min_attack_recall"},"iterations":N}` -> `{"session_id"}`
- `WS /ws/agent/{session_id}` events: `{"type":"thought","text"}`, `{"type":"tool","name","args"}`,
  `{"type":"trial","n","config","metrics":{"macro_f1","attack_recall","area_um2","fmax_mhz","cells"},"feasible","pareto"}`, `{"type":"done","best":{...},"report":"markdown"}`
- `GET /api/agent/latest` -> last finished agent session (trials, best, report, trace) — cached in `runs/agent_latest.json`.
