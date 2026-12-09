<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/img/hero-dark.jpg">
  <img alt="ETCH dashboard: 400 Gbps is a packet every 1.7 ns" src="docs/img/hero-light.jpg" width="100%">
</picture>

# ETCH

**Compile a trained neural network into a chip.**<br>
An AI packet firewall etched into SkyWater SKY130 logic. No multipliers, no weight memory, one verdict per clock.

[**Live demo**](https://etch-sooty-two.vercel.app) &nbsp;·&nbsp;
[**Demo video (2:34)**](https://github.com/RVBilimagga/etch/releases/download/v1.0/etch_demo.mp4) &nbsp;·&nbsp;
[How it works](#how-it-works) &nbsp;·&nbsp;
[Quickstart](#quickstart) &nbsp;·&nbsp;
[Results](#results)

`PyTorch` · `Verilog` · `Yosys + ABC` · `SKY130` · `Icarus` · `Optuna` · `Groq` · `FastAPI` · `React`

</div>

---

At 400 Gbps a new minimum-size packet arrives every **1.7 ns**. Software intrusion detection
cannot make an ML decision that fast, and a GPU spends microseconds just moving data. So ETCH
stops *running* the model and **etches** it: every neuron becomes a truth table, every truth
table becomes logic gates, and the gates become real standard cells. The trained function is
literally the circuit.

<table>
<tr>
<td width="25%" valign="top"><sub>MACRO-F1 · 5 CLASSES</sub><br><b><code>0.924</code></b><br><sub>float model: 0.943</sub></td>
<td width="25%" valign="top"><sub>BIT-EXACT VS PYTORCH</sub><br><b><code>3600/3600</code></b><br><sub>RTL and gate level</sub></td>
<td width="25%" valign="top"><sub>MAX CLOCK · SKY130</sub><br><b><code>≈209 MHz</code></b><br><sub>5-cycle pipeline</sub></td>
<td width="25%" valign="top"><sub>WEIGHT MEMORY</sub><br><b><code>0 B</code></b><br><sub>weights became wires</sub></td>
</tr>
</table>

## How it works

```
 pcap ──▶ features ──▶ train ──▶ compile ──────────▶ Yosys + ABC ──▶ STA + placement ──▶ (OpenLane GDS)
          23 header    sparse     neuron = truth       SKY130 HD       critical path,
          bits         2-bit QAT  table → mux tree     cells           die preview
                                  → pipelined Verilog
                                      │
                                      └──▶ Icarus RTL + gate-level sim ── bit-exact vs PyTorch
            ▲                                                                   │
            └──────────── co-design agent: Optuna + LLM reads real reports ◀────┘
```

| Stage | Module | What happens |
|---|---|---|
| **01 Features** | `etch_features` | 23 header bits per packet: protocol, TCP flags, bucketed ports, length, TTL, window, IP options, fragment flags. Ready the instant a header arrives. |
| **02 Train** | `etch_train` | `EtchNet`: every neuron sees a fixed sparse set of 6 inputs, activations quantised to 2 bits with straight-through rounding. Batch-norm folds into the table. |
| **03 Compile** | `etch_compile` | Each neuron has at most `2^(6×2) = 4096` input combinations. The compiler enumerates all of them through the same PyTorch module used at inference, simplifies, and emits shared mux trees with a register after every layer and a registered argmax. |
| **04 Verify** | `etch_sim` | An Icarus testbench streams one vector per clock through the RTL and the Yosys gate netlist and checks every output against PyTorch. |
| **05 Silicon** | `etch_flow` | Yosys + ABC map to SKY130 HD cells with buffering and sizing; a Python STA over the liberty NLDM tables reports the critical path; a placer draws the die. |
| **06 Co-design** | `etch_agent` | Optuna TPE plus an LLM on Groq read the real area, timing and recall reports and propose the next design. A guard rejects any thought that quotes a number no tool returned. |

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/img/layout-dark.jpg">
  <img alt="Chip layout: 14,723 SKY130 cells, one pipeline layer per band" src="docs/img/layout-light.jpg" width="100%">
</picture>

<sub>The chip: 14,723 SKY130 standard cells on a 408 × 411 µm die, one pipeline layer per band, flowing left to right.</sub>

## Live packet replay

Real packet captures go through the Icarus simulation of the generated Verilog, one packet per
clock, and every verdict is checked against the PyTorch model.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/img/replay-dark.jpg">
  <img alt="Live packet replay through the simulated chip" src="docs/img/replay-light.jpg" width="100%">
</picture>

## Co-design agent

Give it an area budget. It retrains, recompiles and resynthesises, reads the real reports, and
keeps the best design that fits.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/img/agent-dark.jpg">
  <img alt="Co-design agent: Pareto front of accuracy against area with reasoning trace" src="docs/img/agent-light.jpg" width="100%">
</picture>

## Results

Measured on `runs/baseline` (23 → 64 → 32 → 16 → 5, fan-in 6, 2-bit activations):

| Metric | Value |
|---|---|
| Macro-F1 (quantised = chip) | **0.924** (float MLP baseline 0.943) |
| Per-class recall | benign 0.924 · port scan 0.933 · SYN flood 0.969 · UDP flood 0.953 · malformed 0.898 |
| Bit-exact, RTL / gate-level | **3600 / 3600** and **3600 / 3600** |
| Neurons → tables | 117 neurons, 112 logic LUTs, 221,184 table rows |
| SKY130 HD cells / flip-flops | 14,723 / 231 |
| Cell area | 79,007 µm² |
| Critical path / fmax | 4.78 ns / **≈209 MHz** (timing met at 100 MHz, +5.2 ns slack) |
| Latency | 5 cycles ≈ **24 ns** at fmax |
| Throughput | 1 decision per clock ≈ 209 M packets/s per copy |
| Live replay (2,000 packets) | chip = model on every packet, 92.9% accuracy vs labels |

**Co-design agent** (10 designs, budget ≤ 20,000 µm², ≥ 150 MHz, attack recall ≥ 0.80): chose
hidden [64, 16], fan-in [6, 5, 5]: macro-F1 0.896, **18,124 µm² (4.4× smaller)**, ≈240 MHz,
100% bit-exact.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/img/metrics-dark.jpg">
  <img alt="Measurements: confusion matrix, recall by class, area by layer" src="docs/img/metrics-light.jpg" width="100%">
</picture>

> [!NOTE]
> **What is and isn't measured.** Timing and area are post-synthesis, pre-layout estimates at the
> SKY130 typical corner; OpenLane sign-off runs when Docker is available. The layout is a placement
> preview (real cells and rows, not routed). Traffic is synthetic, built byte by byte and modelled on
> CIC-IDS2017 attack families; the extractor reads any classic pcap, so real captures plug in unchanged.

## Quickstart

Requirements: Python 3.11, Node 20+, [Icarus Verilog](https://bleyer.org/icarus/) on `PATH`.

```bash
pip install -r requirements.txt
python -m etch_flow.pdk                 # fetch + clean the SKY130 HD liberty (once)
python -m etch_features.dataset         # dataset + demo pcaps (~1 s)
python etch_cli.py run --id my_run      # train → compile → RTL sim → synth → gate sim → layout
python etch_cli.py agent --iterations 10 --max-area 20000 --min-clock 150 --min-recall 0.80
python -m pytest                        # 27 tests
```

Dashboard:

```bash
cd dashboard/web && npm install && npm run build && cd ../..
python etch_cli.py serve                # http://localhost:8000
```

LLM reasoning for the agent: put `GROQ_API_KEY=...` in a `.env` at the repo root (gitignored).
Without it the agent runs a clearly labelled rule-based reasoner.

The [hosted demo](https://etch-sooty-two.vercel.app) is a static build (`npm run build:static`)
that replays results recorded from a real run (`python -m dashboard.export_snapshot baseline`).

## Repository

```
etch_features/   pcap I/O, synthetic traffic, header → 23-bit features, dataset
etch_train/      EtchNet (sparse quantised model), training
etch_compile/    truth tables, Verilog emitter, golden vectors
etch_sim/        Icarus RTL / gate-level bit-exact sim, pcap replay
etch_flow/       SKY130 liberty, Yosys/ABC synth + STA, layout preview, OpenLane
etch_agent/      pipeline, tools, Optuna + LLM co-design agent
dashboard/       FastAPI + WebSockets backend, React + Vite + Tailwind web app
demo/            narration script and recorder for the demo video
etch_cli.py      run | agent | serve
```

Module interfaces: [docs/CONTRACTS.md](docs/CONTRACTS.md) · Full pitch: [docs/ETCH_idea_doc.md](docs/ETCH_idea_doc.md)

## Prior art

LogicNets (Xilinx Research, 2020) showed neurons can become FPGA lookup tables. Taalas HC1 showed
hardwired models win commercially. ETCH is the open, end-to-end path from a trained model to an ASIC
netlist, with bit-exact packet-level verification and an agent that co-designs the model and the chip.

<div align="center"><sub>Any small model. Any open foundry. One click.</sub></div>
