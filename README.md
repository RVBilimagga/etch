# ETCH — burning an AI firewall straight into silicon

ETCH compiles a trained neural network into a chip. Every neuron becomes a
truth table, every truth table becomes logic gates, and the gates are mapped to
real SkyWater SKY130 standard cells. The flagship design is a packet firewall
that classifies one packet per clock cycle with **zero weight memory**: the
model isn't running on the chip, the model *is* the chip.

```
pcap ─▶ etch_features ─▶ etch_train ─▶ etch_compile ─▶ Yosys + ABC (SKY130) ─▶ layout preview / OpenLane
           23 header bits   sparse 2-bit    truth tables      cells, area, STA          GDS
                            QAT network     ─▶ Verilog
                                               │
                                               └─▶ Icarus RTL + gate-level sim: bit-exact vs PyTorch
                 ▲                                                                  │
                 └──────────── etch_agent (Optuna + LLM co-design) ◀────────────────┘
```

## Results (`runs/baseline`, measured on this repo)

| Metric | Value |
|---|---|
| Model | 23 input bits → 64 → 32 → 16 → 5 classes, fan-in 6, 2-bit activations |
| Macro-F1 (quantised, = chip) | **0.924** (float MLP baseline 0.943) |
| Per-class recall | benign 0.924 · port scan 0.933 · SYN flood 0.969 · UDP flood 0.953 · malformed 0.898 |
| Bit-exact match, RTL sim | **3600 / 3600 (100%)** |
| Bit-exact match, gate-level sim | **3600 / 3600 (100%)** |
| Neurons → truth tables | 117 neurons, 112 logic LUTs, 221,184 table rows |
| SKY130 HD cells / flip-flops | 14,723 / 231 |
| Cell area | 79,007 µm² |
| Critical path / fmax | 4.78 ns / **≈209 MHz** (timing met at 100 MHz, +5.2 ns slack) |
| Latency | 5 cycles ≈ **24 ns** at fmax (50 ns at 100 MHz) |
| Throughput | 1 decision per clock ≈ 209 M packets/s per copy |
| Weight memory | **0 bytes** |
| Live replay (`mixed_demo.pcap`, 2000 packets) | chip = model on every packet, accuracy 0.929 vs labels |

Co-design agent (`runs/agent_latest.json`, 10 designs, budget ≤ 20,000 µm², ≥ 150 MHz,
attack recall ≥ 0.80): chose hidden [64, 16], fan-in [6, 5, 5] — macro-F1 0.896, attack recall 0.84,
**18,124 µm² (4.4× smaller than baseline)**, 3,087 cells, ≈240 MHz, 4-cycle latency, 100% bit-exact.

Honesty notes:
- **Timing and area are post-synthesis, pre-layout** estimates at the SKY130 typical
  corner, from our own static timing analysis over the mapped netlist using the
  liberty NLDM tables. Post-route signoff needs OpenLane (Docker); `etch_flow`
  generates the config and runs it when Docker is present.
- **The layout view is a placement preview** (real cell widths, real rows, not routed).
- **Traffic is synthetic.** The CIC-IDS2017 / UNSW-NB15 pcaps are many GB, so
  `etch_features.traffic` builds real Ethernet/IPv4/TCP/UDP/ICMP frames byte by byte,
  modelled on those attack families, with deliberate class overlap. The extractor reads
  any classic pcap, so real captures plug in unchanged.

## Quickstart

Requirements: Python 3.11, Node 20+, [Icarus Verilog](https://bleyer.org/icarus/) on PATH.

```bash
pip install torch numpy scikit-learn fastapi uvicorn websockets optuna yowasp-yosys gdstk pytest
python -m etch_flow.pdk                 # fetch + clean the SKY130 HD liberty (once)
python -m etch_features.dataset         # build dataset + demo pcaps (~1 s)
python etch_cli.py run --id my_run      # train -> compile -> RTL sim -> synth -> gate sim -> layout
python etch_cli.py agent --iterations 12 --max-area 45000 --min-recall 0.86
python -m pytest                        # 26 tests
```

Dashboard:

```bash
cd dashboard/web && npm install && npm run build && cd ../..
python etch_cli.py serve                # http://localhost:8000
# dev mode: npm run dev in dashboard/web (http://localhost:5173, proxies to :8000)
```

Each stage also runs alone: `python -m etch_train.train runs/x`, `python -m etch_compile runs/x`,
`python -m etch_sim runs/x --gate`, `python -m etch_flow runs/x [--openlane]`.

## How it works

1. **Features** (`etch_features`): 23 header bits per packet — protocol, TCP flags, bucketed
   ports, length, TTL, window, IP options, fragment flags. Available the instant a header arrives.
2. **Training** (`etch_train`): `EtchNet` — every neuron sees a fixed sparse set of 6 inputs, and
   activations are quantised to 2 bits with straight-through rounding. Batch-norm and the
   quantiser fold into each neuron's truth table.
3. **Compilation** (`etch_compile`): each neuron has `2^(fan_in × bits)` input combinations
   (at most 4096). The compiler enumerates them through the *same* PyTorch module used at
   inference, simplifies (constant propagation, unused inputs, dead neurons), and emits each table
   as a shared multiplexer tree, with a pipeline register after every layer and a registered argmax.
4. **Verification** (`etch_sim`): an Icarus testbench streams one vector per clock and compares
   every output to PyTorch, for both the RTL and the Yosys gate netlist.
5. **Silicon** (`etch_flow`): Yosys + ABC map to SKY130 HD cells with buffering and sizing,
   a Python STA reports the critical path, and a placer draws the die.
6. **Co-design agent** (`etch_agent`): Optuna TPE searches widths, fan-in and bit-widths;
   an LLM on Groq (`openai/gpt-oss-120b` by default, `ETCH_LLM_MODEL` to change; key from `GROQ_API_KEY` or a gitignored `.env`; a labelled rule-based reasoner otherwise)
   reads the real reports and proposes the next design. A guard rejects any reasoning that
   cites a number not returned by a tool. Output: Pareto frontier of F1 vs area plus a report.

Interfaces between modules: [docs/CONTRACTS.md](docs/CONTRACTS.md). Full pitch and plan:
[docs/ETCH_idea_doc.md](docs/ETCH_idea_doc.md).

## Repository

```
etch_features/  pcap I/O, synthetic traffic, header -> 23-bit features, dataset
etch_train/     EtchNet (sparse quantised model), training
etch_compile/   truth tables, Verilog emitter, golden vectors
etch_sim/       Icarus RTL / gate-level bit-exact sim, pcap replay
etch_flow/      SKY130 liberty fetch, Yosys/ABC synth + STA, layout preview, OpenLane
etch_agent/     pipeline, tools, Optuna + LLM co-design agent
dashboard/api   FastAPI + WebSockets      dashboard/web  React + Vite + Tailwind
etch_cli.py     run | agent | serve
tests/          pytest suite
```

## Prior art

LogicNets (Xilinx, 2020) proved neurons can become FPGA lookup tables; Taalas HC1 proved
hardwired models win commercially. ETCH is the open, end-to-end path to an ASIC netlist, with
bit-exact packet-level verification and an agent that co-designs the model and the chip.

Datasets referenced: CIC-IDS2017 (Canadian Institute for Cybersecurity, UNB), UNSW-NB15 (UNSW Canberra).
