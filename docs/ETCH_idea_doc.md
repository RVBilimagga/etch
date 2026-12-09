# ETCH — Burning an AI Firewall Straight into Silicon

> **One-liner:** ETCH is a compiler that turns a trained neural network into a ready-to-manufacture chip layout. Our flagship demo: an AI network firewall that judges every packet in nanoseconds, because the model isn't *running* on the chip — the model **is** the chip.

**Hackathon:** NovaStark Hacks 2026 · **Track:** Open Innovation (Developer Tools + CyberSec, semiconductor core)
**Type:** 100% software — ML training, a compiler, open-source chip-design (EDA) tools and simulation. No physical hardware.

---

## Table of contents

1. [The idea in 60 seconds](#1-the-idea-in-60-seconds)
2. [The problem](#2-the-problem)
3. [Inspiration: what Taalas proved](#3-inspiration-what-taalas-proved)
4. [The core insight: weights become wires](#4-the-core-insight-weights-become-wires)
5. [What we are building](#5-what-we-are-building)
6. [System architecture](#6-system-architecture)
7. [How each stage works (in detail)](#7-how-each-stage-works-in-detail)
8. [The co-design agent](#8-the-co-design-agent)
9. [Numbers: why nanoseconds matter](#9-numbers-why-nanoseconds-matter)
10. [Tech stack](#10-tech-stack)
11. [Repository structure](#11-repository-structure)
12. [The demo (5 min pitch + 2 min Q&A)](#12-the-demo)
13. [Stage 1 submission plan (PPT + GitHub)](#13-stage-1-submission-plan)
14. [Build plan to the finale](#14-build-plan-to-the-finale)
15. [Team split](#15-team-split)
16. [What exists already, and what is new](#16-what-exists-already-and-what-is-new)
17. [Risks, limitations and mitigations](#17-risks-limitations-and-mitigations)
18. [Judge Q&A defence](#18-judge-qa-defence)
19. [Business case and roadmap](#19-business-case-and-roadmap)
20. [Glossary](#20-glossary)
21. [References](#21-references)

---

## 1. The idea in 60 seconds

- Networks today run at 100–400 Gbps. At 400 Gbps, a new minimum-size packet arrives roughly **every 1.7 nanoseconds**.
- Running a neural network on every packet is impossible in software: a CPU or GPU spends microseconds just *moving* the data.
- So we stop *running* the model. We **etch** it.
- ETCH takes a tiny, hardware-aware neural network trained to spot malicious packets, converts every neuron into pure logic gates (no multipliers, no memory), and pushes it through a real open-source chip-design flow to produce a **GDS file** — the actual layout a foundry manufactures.
- We prove it works by streaming real attack traffic through a **clock-accurate simulation of the synthesised chip**, and show it matches the PyTorch model bit-for-bit.
- An **LLM co-design agent** reads the chip's area/timing reports and the model's accuracy, then retunes the model and re-compiles — automating weeks of manual hardware-engineering trade-offs.

**The tagline:** *"Taalas hardwired an LLM. We hardwired a firewall. One click, any small model, any open foundry."*

---

## 2. The problem

### 2.1 Line-rate security is a speed problem

| Link speed | Min packet on wire (64 B frame + 20 B preamble/gap = 84 B) | Packets per second | Time per packet |
|---|---|---|---|
| 10 Gbps | 672 bits | ~14.9 million | ~67 ns |
| 100 Gbps | 672 bits | ~149 million | ~6.7 ns |
| 400 Gbps | 672 bits | ~595 million | ~1.7 ns |

(Calculation: packets/s = link rate ÷ 672 bits.)

A software intrusion-detection system (Snort, Suricata, or a Python ML model) cannot make an ML decision in under 2 ns. Today's choices are:

- **Sample the traffic** (inspect 1 in N packets) → attacks slip through.
- **Use simple static rules** (port/IP blocklists) → can't catch new patterns.
- **Send traffic to a GPU box** → adds microseconds of latency, high power, expensive.

### 2.2 The deeper reason: the memory wall

Most of the energy and time in AI inference is spent **moving weights from memory to compute**, not doing the maths. For a fixed model, that movement is pure waste — the weights never change.

### 2.3 Chip design is slow and expert-only

Even if you wanted a custom chip for your model, turning a model into hardware takes skilled engineers weeks of iteration: quantise, write Verilog, synthesise, fix timing, shrink area, repeat. **That manual loop is what ETCH automates.**

---

## 3. Inspiration: what Taalas proved

Taalas (Toronto, founded by Tenstorrent's Ljubisa Bajic) built **HC1**, a chip that runs only one model — Llama 3.1 8B — with the weights effectively hardwired into the silicon.

- Reported ~17,000 tokens/s per user, versus ~230 tokens/s on an NVIDIA H200 for the same model (by their numbers).
- Built on TSMC 6 nm, 815 mm² die, ~53 billion transistors.
- The trade-off: zero flexibility. The chip runs that one model forever (with some LoRA adapter support).

**Their thesis:** once a model is stable, specialisation beats flexibility, because you delete the memory–compute boundary.

**Our move:** apply the same thesis where nanoseconds matter even more than for chatbots — **the network edge** — and make it accessible with **open-source chip tools** instead of a $100M tape-out.

---

## 4. The core insight: weights become wires

In a normal accelerator, a weight `w` is a number loaded from memory, and the chip computes `x × w` with a general multiplier.

In ETCH, every weight is a **compile-time constant**. That changes everything:

| Weight | What the chip-design tool turns it into |
|---|---|
| `× 0` | Nothing. The wire is deleted. |
| `× 1` | A plain wire. |
| `× 2, × 4, × 8` | A shift = just re-wiring bits. Zero gates. |
| `× 5` | One shift + one adder. |
| `× −3` | A few gates for shift, add, negate. |

Go one step further (the **LogicNets** idea): if a neuron's inputs are tiny (say 2-bit activations) and it only has a few inputs (say 6), then the neuron has only `2^(6×2) = 4,096` possible input combinations. We can **pre-compute the neuron's output for every combination** and store it as a truth table. A truth table is pure combinational logic. Logic-minimisation tools (ABC) then crush it into a small set of gates.

So the final chip has:

- **No multipliers**
- **No weight memory**
- **No instruction fetch, no software**
- Just layers of logic with pipeline registers between them, producing **one decision per clock cycle**.

> *The trained function is literally the circuit.*

---

## 5. What we are building

ETCH has four deliverables:

### 5.1 `etch-train` — hardware-aware model training
Trains a packet classifier that is *born small*: 2–3-bit quantised activations, sparse connections, limited fan-in per neuron. Built on PyTorch + Brevitas.

### 5.2 `etch-compile` — the model-to-Verilog compiler (our core IP)
Reads the trained model, enumerates every neuron's truth table, and emits clean, pipelined, synthesisable Verilog plus a testbench.

### 5.3 `etch-flow` — the silicon backend
Wraps open-source EDA tools: Yosys + ABC (synthesis and logic minimisation) → OpenLane 2 / LibreLane (floorplan, placement, clock tree, routing) on the SkyWater SKY130 open process design kit → GDS layout + timing/area/power reports. Verilator + cocotb for simulation.

### 5.4 `etch-agent` + dashboard — the co-design loop and the demo UI
An LLM agent that reads all reports and decides what to change next, plus a web dashboard showing: compile logs, the chip layout render, a live packet-replay view, and the accuracy-vs-area trade-off curve.

**Flagship application:** `etch-firewall` — a hardwired intrusion detector that classifies each packet from its header as benign or one of several attack classes (port scan, SYN flood, other DoS, malformed/probe).

---

## 6. System architecture

```mermaid
flowchart TD
    A[Attack traffic dataset<br/>pcaps + labels] --> B[Feature extractor<br/>header fields to 2-3 bit codes]
    B --> C[etch-train<br/>quantised, sparse, low fan-in model]
    C --> D[etch-compile<br/>neurons to truth tables to Verilog]
    D --> E[Yosys + ABC<br/>synthesis and logic minimisation]
    E --> F[OpenLane 2 on SKY130<br/>place, route, timing]
    F --> G[GDS layout + area/timing/power reports]
    D --> H[Verilator + cocotb<br/>bit-exact packet replay]
    G --> I[etch-agent<br/>LLM co-design]
    H --> I
    C -->|accuracy, F1| I
    I -->|new bit-width / fan-in / pruning / pipeline config| C
    G --> J[Dashboard<br/>layout render, live replay, Pareto curve]
    H --> J
```

ASCII version (for the PPT if Mermaid doesn't render):

```
 pcaps + labels
      |
      v
 [Feature extractor] --> [etch-train] --> [etch-compile] --> [Yosys+ABC] --> [OpenLane/SKY130] --> GDS + reports
                              ^                 |                                                     |
                              |                 +--> [Verilator replay: bit-exact check] -------------+
                              |                                                                       |
                              +------------------------- [etch-agent: retune] <-----------------------+
```

---

## 7. How each stage works (in detail)

### 7.1 Data and features

**Datasets (public, labelled):**
- **CIC-IDS2017** (Canadian Institute for Cybersecurity) — has raw pcaps plus labelled flows: benign, DoS/DDoS, port scan, brute force, etc.
- **UNSW-NB15** — pcaps plus ground truth, nine attack families.
- (Optional) **CICIoT2023** for an IoT angle.

**Packet-level labels:** the datasets label *flows* (5-tuple + time window). We map each packet to its flow (same src/dst IP, src/dst port, protocol, within the flow's time window) and inherit the flow's label. This is documented as a known simplification.

**Features (header-only, so they're available the instant a packet arrives):**

| Feature | Raw | Encoding (bits) |
|---|---|---|
| IP protocol | TCP/UDP/ICMP/other | 2 |
| TCP flags | SYN, ACK, FIN, RST, PSH, URG | 6 (one bit each) |
| Destination port | 0–65535 | 3 (bucketed: well-known web, SSH/Telnet, DNS, other <1024, ephemeral, …) |
| Source port class | 0–65535 | 2 |
| IP total length | 20–65535 | 3 (log buckets) |
| TTL | 0–255 | 2 (bucketed around common OS defaults 64/128/255) |
| TCP window size | 0–65535 | 2 |
| IP header length / options present | — | 1 |
| Fragment flags | DF/MF | 2 |

→ roughly **23 input bits** per packet. Buckets are chosen by quantile on the training set and frozen (they become constants in the chip too).

### 7.2 `etch-train`: a model born for silicon

Architecture (starting point; the agent will tune it):

```
Input: ~23 bits
Layer 1: 64 neurons, each sees 6 inputs (sparse), 2-bit output
Layer 2: 32 neurons, fan-in 6, 2-bit output
Layer 3: 16 neurons, fan-in 6, 2-bit output
Output:  N classes (benign + attack families), argmax computed in logic
```

Key training tricks:
- **Quantisation-aware training (QAT)** with Brevitas, so the model learns *at* 2-bit precision instead of being crushed after training.
- **Fixed sparse connectivity** chosen up front (random-with-seed or learned via a mask), limiting each neuron to `F` inputs. This is what keeps truth tables small: a neuron's table has `2^(F × b)` rows, where `F` = fan-in and `b` = bits per input. With `F = 6, b = 2` → 4,096 rows. With `F = 8, b = 3` → 16.7 million rows (too big). **Fan-in × bits is the most important number in the whole project.**
- **Batch-norm folded into thresholds** so it disappears into the truth table.
- **Class weighting** because attacks are rare compared to benign traffic.

Output: a quantised model, its connectivity masks, and its quantisation thresholds, saved as JSON + weights.

### 7.3 `etch-compile`: neurons → truth tables → Verilog

For every neuron:

1. Get its `F` input indices and the quantisation levels of each input.
2. Enumerate all `2^(F × b)` input combinations.
3. Run the *exact* quantised neuron (dot product + bias + folded batch-norm + activation quantiser) in integer arithmetic.
4. Record the `b`-bit output → a truth table.
5. Emit Verilog for the neuron as a `case` statement (or as per-output-bit sum-of-products).

Pseudo-code:

```python
for layer in model.layers:
    for n, neuron in enumerate(layer.neurons):
        in_idx = neuron.input_indices          # e.g. 6 inputs
        table = {}
        for combo in itertools.product(range(2**b), repeat=len(in_idx)):
            table[combo] = neuron.forward_int(combo)   # exact integer math
        emit_verilog_case(layer.name, n, in_idx, table)
emit_pipeline_registers_between_layers()
emit_argmax_logic(output_layer)
emit_top_module(ports=["clk", "rst_n", "valid_in", "features[22:0]", "valid_out", "class_out"])
```

Generated module shape:

```verilog
module etch_firewall (
    input  wire        clk,
    input  wire        rst_n,
    input  wire        valid_in,
    input  wire [22:0] features,
    output reg         valid_out,
    output reg  [2:0]  class_out   // 0 = benign, 1..N = attack family
);
    // layer1: 64 truth-table neurons (combinational)
    // pipeline register
    // layer2: 32 neurons
    // pipeline register
    // layer3 + argmax
    // pipeline register -> class_out
endmodule
```

**Pipelining:** a register between each layer means the chip accepts a **new packet every clock cycle**. Latency is the number of pipeline stages × clock period.

**Self-check:** the compiler also emits a golden test-vector file (inputs and expected outputs from the PyTorch model) that the simulator must match exactly.

### 7.4 `etch-flow`: Verilog → real chip layout

1. **Yosys** reads the Verilog and synthesises it to generic logic; **ABC** minimises it and maps it to SKY130 standard cells (real transistor-level gates from the SkyWater 130 nm library).
2. **OpenLane 2 / LibreLane** runs the physical design: floorplan → placement → clock-tree synthesis → routing → static timing analysis (OpenSTA) → design-rule check (DRC) and layout-versus-schematic (LVS).
3. Outputs:
   - **GDS** file (the layout itself)
   - **Cell count / area** (µm²)
   - **Timing:** worst negative slack at the target clock → maximum clock frequency
   - **Power estimate**
4. **KLayout** (Python API) renders the GDS to a high-resolution PNG/SVG for the dashboard and slides.

All tools run in Docker (OpenLane ships an official image), so any teammate can reproduce the flow.

### 7.5 Verification: proving the chip equals the model

Three levels, each must match bit-for-bit:

1. **PyTorch quantised model** (reference)
2. **RTL simulation** of the generated Verilog in Verilator
3. **Gate-level simulation** of the synthesised netlist (post-Yosys)

The **packet replay harness**:
- Scapy reads a real attack pcap → feature extractor → feeds features into the Verilator model one per clock via cocotb.
- Logs each decision, the cycle it came out, and the ground-truth label.
- Reports: match rate vs PyTorch (target 100%), accuracy/F1, confusion matrix, latency in cycles → nanoseconds using the post-layout clock period.

---

## 8. The co-design agent

### 8.1 What it does

The agent's job is the thing hardware engineers spend weeks on: **balancing accuracy against chip area and timing.**

**Inputs it reads each iteration:**
- Model metrics: accuracy, macro-F1, per-class recall (especially on attacks)
- Synthesis: cell count, area per layer, which neurons are biggest
- Timing: worst slack at the target clock, critical path location
- Constraint file: e.g. `area ≤ X µm²`, `clock ≥ 100 MHz`, `attack recall ≥ 95%`

**Tools it can call:**

| Tool | Effect |
|---|---|
| `train(config)` | Retrain with new bit-width, fan-in, layer sizes, pruning |
| `compile()` | Regenerate Verilog |
| `synth()` | Yosys + ABC, return area/cells |
| `pnr()` | OpenLane full run (slow — called sparingly) |
| `simulate(pcap)` | Replay + bit-exact check |
| `read_report(name)` | Parse a specific report |
| `add_pipeline_stage(layer)` | Fix timing failures |
| `prune_neurons(layer, k)` | Remove the least useful neurons |

**Example reasoning trace shown in the demo:**
> "Timing fails at 100 MHz: critical path is inside layer 1 neuron 41 (large truth table). Options: (a) add a pipeline stage after layer 1, (b) reduce fan-in of layer 1 from 6 to 5. Layer 1 consumes 58% of area but removing 16 neurons costs only 0.4% F1 in the last ablation. Action: reduce layer-1 fan-in to 5 and prune 16 neurons, then re-synthesise."

### 8.2 Making it reliable (not just an LLM guessing)

- A deterministic **search backbone** (Optuna) explores configurations; the LLM proposes promising directions, explains trade-offs, and handles failures (timing, DRC) using rules plus report-reading.
- Every proposed configuration is **actually built and measured** — the agent never reports a number it didn't get from a tool.
- Final output: a **Pareto frontier plot** (accuracy vs area, coloured by max clock), with the chosen design highlighted and a plain-English design report.

---

## 9. Numbers: why nanoseconds matter

These are **targets to measure**, not results yet. Every number in the final pitch must come from our own runs.

| Metric | How we measure | Target |
|---|---|---|
| Bit-exact match (model vs chip sim) | Verilator replay on test set | 100% |
| Attack detection (macro-F1) | Held-out test pcaps | Within a few points of the full-precision model |
| Clock frequency | OpenSTA post-layout timing on SKY130 | ≥ 100 MHz |
| Throughput | 1 decision per clock | ≥ 100 million packets/s per copy |
| Latency | pipeline stages × clock period | Tens of nanoseconds |
| Area | OpenLane report | Small enough for a few Tiny Tapeout tiles (stretch) |
| Memory used for weights | — | **Zero** (by construction) |

**Scaling story:** one copy at 100 MHz handles ~100M packets/s ≈ 67 Gbps of worst-case minimum-size packets. To cover 400 Gbps worst case (~595M packets/s), place **6 copies in parallel** — area is cheap because each copy is tiny. On a modern process node (not 130 nm), clock rates would be several times higher.

---

## 10. Tech stack

| Layer | Tool | Why |
|---|---|---|
| Language | Python 3.11 | ML + orchestration |
| Training | PyTorch + Brevitas | Quantisation-aware training |
| Packet parsing | Scapy, dpkt | Read pcaps, extract header features |
| Datasets | CIC-IDS2017, UNSW-NB15 | Public, labelled, include pcaps |
| Compiler | Our own Python package | Core IP: truth tables to Verilog |
| HDL | Verilog-2005 (synthesisable subset) | Widest tool support |
| Synthesis | Yosys + ABC | Open-source, industry-respected |
| Physical design | OpenLane 2 / LibreLane (Docker) | Verilog to GDS automatically |
| Process | SkyWater SKY130 open PDK | Real, manufacturable 130 nm process |
| Simulation | Verilator + cocotb | Fast, cycle-accurate, Python testbenches |
| Layout render | KLayout (Python API) | GDS to PNG/SVG |
| Search | Optuna | Configuration search backbone |
| Agent | LLM API with tool calling | Report reading + decisions |
| Backend | FastAPI + WebSockets | Stream logs and replay live |
| Frontend | React (or Next.js) + Recharts | Dashboard |
| Infra | Docker Compose | One-command reproducibility |
| Compute | Laptop + Kaggle/Colab for training | Models are tiny; training is quick |

---

## 11. Repository structure

```
etch/
├── README.md                  # pitch, architecture diagram, quickstart, results table
├── docker-compose.yml
├── data/
│   ├── download.sh            # fetch CIC-IDS2017 / UNSW-NB15 subsets
│   └── README.md              # licence + citation notes
├── etch_features/
│   ├── extract.py             # pcap -> header features -> bit codes
│   └── buckets.json           # frozen quantile buckets
├── etch_train/
│   ├── model.py               # sparse, quantised, low-fan-in network (Brevitas)
│   ├── train.py
│   └── export.py              # weights, masks, thresholds -> JSON
├── etch_compile/
│   ├── truth_tables.py        # enumerate neurons
│   ├── verilog_emit.py        # case statements, pipeline, argmax, top module
│   ├── golden_vectors.py      # expected outputs for verification
│   └── templates/
├── etch_flow/
│   ├── yosys_synth.ys
│   ├── openlane_config.json   # SKY130 config, clock target, die area
│   ├── run_flow.py
│   └── render_gds.py          # KLayout -> PNG/SVG
├── etch_sim/
│   ├── test_bitexact.py       # cocotb: RTL vs PyTorch
│   ├── test_gate_level.py
│   └── replay_pcap.py         # live packet replay through Verilator
├── etch_agent/
│   ├── tools.py               # train/compile/synth/pnr/simulate wrappers
│   ├── agent.py               # LLM loop + Optuna backbone
│   └── prompts/
├── dashboard/
│   ├── api/                   # FastAPI
│   └── web/                   # React
├── results/                   # cached runs, GDS renders, Pareto plots (for the demo)
└── docs/
    ├── architecture.md
    └── ETCH_idea_doc.md       # this document
```

---

## 12. The demo

**Format:** 5-minute live screen share + 2-minute judge Q&A.

**Golden rule:** OpenLane runs take minutes to tens of minutes, so the full place-and-route is **pre-computed and cached**. The demo replays real logs from a real run, then shows live replay of packets through the real simulated chip. Say this openly — judges respect honesty about pre-baked steps.

### Minute-by-minute

| Time | What's on screen | What we say |
|---|---|---|
| 0:00–0:40 | Title slide → one slide: "400 Gbps = a packet every 1.7 ns" | "Software can't think that fast. GPUs can't either — they spend microseconds just moving data. So we stopped *running* the AI. We **etched** it." |
| 0:40–1:00 | Taalas HC1 slide (one image, one number) | "A startup just proved hardwired models beat GPUs by 10×. We built the open, one-click version for the network edge." |
| 1:00–2:00 | Dashboard: click **"Etch it"**. Logs stream: training → "Converting 112 neurons → truth tables" → Yosys cell count → OpenLane stages | "Model in. Verilog out. Real transistors out. No human in the loop." |
| 2:00–2:50 | **The money shot:** chip layout render, zoom from full die down to individual standard cells | "This is the firewall. There is no software. Every gate you see *is* a piece of the trained network." |
| 2:50–3:50 | Live replay: a real port-scan / SYN-flood pcap streams through the Verilator chip. Packets turn red/green, counters show: decisions/s, latency **in ns**, bit-exact match = 100% | "This is the actual synthesised circuit, clock by clock, judging real attack traffic." |
| 3:50–4:30 | Agent panel: reasoning trace + Pareto curve (accuracy vs area) | "Our agent did weeks of hardware trade-offs in minutes: it pruned layer 1, fixed timing, and kept 9x% F1 at y% of the area." (real numbers) |
| 4:30–5:00 | Closing slide: "Any small model. Any open foundry. One click." + roadmap (Tiny Tapeout, 5G edge, satellites) | "We want to be the Taalas compiler for the edge." |

### Demo safety net

- Record a full backup video of the demo; if anything breaks, switch to it within 5 seconds.
- Keep the dashboard running locally (no dependency on Wi-Fi except the LLM API; cache the agent trace too).
- Have the GDS render and Pareto plot as static images in the slides.

---

## 13. Stage 1 submission plan

**Deadline:** 10 Dec 2026, 11:59 PM IST. Required: **PPT** (problem, architecture, tech stack) + **public GitHub repo / walkthrough**. Judged on technical feasibility, innovation, architecture.

### Minimum viable proof for Stage 1

The repo must show the idea is *real*, not a slide:

1. Train a tiny quantised model on a small subset of CIC-IDS2017 or UNSW-NB15 (even 2 layers).
2. `etch_compile` emits Verilog for it.
3. Yosys synthesises it and prints the **cell count** (no OpenLane needed yet).
4. A Verilator/cocotb test confirms bit-exact match on ~1,000 packets.
5. README with architecture diagram, how to run, and the first numbers.

If that runs, our feasibility score is strong. Everything else is roadmap until the finale.

### PPT outline (10–12 slides)

1. **Title** — ETCH: Burning an AI firewall into silicon. Team names, college.
2. **The problem** — 400 Gbps = 1.7 ns per packet; software IDS samples or misses.
3. **The insight** — Memory wall; Taalas proved hardwiring works (HC1 numbers).
4. **Our idea** — Weights become wires; the model *is* the chip.
5. **How it works** — The architecture diagram (Section 6).
6. **The compiler** — Truth-table conversion, with a picture: one neuron → table → gates.
7. **The silicon flow** — Yosys → OpenLane → SKY130 → GDS (with a layout image).
8. **The co-design agent** — Loop diagram + example reasoning trace.
9. **Verification** — Bit-exact replay of real attack pcaps.
10. **Tech stack** — Table from Section 10.
11. **Novelty vs prior art** — LogicNets / hls4ml / Taalas comparison table (Section 16).
12. **Roadmap + impact** — Tiny Tapeout, edge firewalls, 5G, satellite links; team.

---

## 14. Build plan to the finale

| Dates | Goal |
|---|---|
| 9–10 Dec | Stage 1: minimal model → Verilog → Yosys cell count → bit-exact test. Deck + README. Submit. |
| 11–13 Dec | Full feature extractor, proper dataset split, QAT model with good F1. OpenLane running on SKY130 in Docker. |
| 14 Dec | Top-75 announcement. |
| 14–16 Dec | Packet replay harness, gate-level sim, GDS rendering. First full end-to-end run. |
| 16–18 Dec | Co-design agent + Optuna; Pareto curve; dashboard. |
| 18–19 Dec | Polish, cache all demo runs, record backup video, rehearse 5-min pitch ×5, rehearse Q&A. |
| 20 Dec | Grand finale. |

---

## 15. Team split

| Member | Owns | Key output |
|---|---|---|
| Darshan | `etch_compile` (truth tables → Verilog), pipelining, timing closure | The compiler — core IP |
| Member 2 | `etch_features` + `etch_train` (dataset, buckets, QAT model) | Model with strong F1 at 2-bit |
| Member 3 | `etch_flow` + `etch_sim` (Yosys, OpenLane, Verilator, cocotb, pcap replay) | GDS + bit-exact proof |
| Member 4 | `etch_agent` + dashboard + deck + demo video | The show |

Everyone: rehearses the pitch and owns at least two Q&A answers.

---

## 16. What exists already, and what is new

We are honest about prior art — it makes the pitch *stronger*.

| Work | What it does | Gap ETCH fills |
|---|---|---|
| **Taalas HC1** | Hardwires a full LLM into a custom 6 nm chip | Closed, enormous budget, LLM-only, not a public tool |
| **LogicNets** (Xilinx Research, 2020) | Trains networks whose neurons map to FPGA lookup tables; demoed network intrusion detection at ~15 ns latency | FPGA-only, research code; no ASIC flow, no automated co-design agent |
| **hls4ml** | Converts small models to FPGA firmware via high-level synthesis | Multipliers + memory remain; FPGA-focused |
| **Tiny classifier circuits** (Nature Electronics, 2024) | Evolves sub-300-gate classifier circuits for tabular data | Evolutionary search, tabular only; not a general compiler |
| **Logic-gate networks** (DiffLogicNet, LILogicNet, DWN) | Train networks made directly of logic gates | Research models, not an end-to-end tape-out toolchain |
| **In-network ML** (P4 switches, SmartNICs) | Run tiny decision trees inside switches | Strict resource limits; not a neural network per clock |

**ETCH's novelty:**
1. **End-to-end to ASIC layout** with fully open tools (model → GDS), not just FPGA.
2. **Agentic co-design** of model *and* chip together, measured by real synthesis/timing, not estimates.
3. **Bit-exact, packet-level verification** on real attack traffic.
4. **Packaged as a product**: one command / one click, for any small model.

**Positioning line:** *"LogicNets proved the maths. Taalas proved the business. ETCH is the open compiler that connects them."*

---

## 17. Risks, limitations and mitigations

| Risk | Impact | Mitigation |
|---|---|---|
| Header-only features miss slow, multi-packet attacks | Lower recall on some classes | Scope clearly: scans, floods, malformed/probe traffic. v2 adds per-flow counters (small on-chip state). |
| Packet labels inherited from flow labels are noisy | Accuracy ceiling | Document it; evaluate on cleanly separable attack days; report per-class metrics. |
| Truth tables explode if fan-in × bits is too large | Area/timing blow-up | Hard cap fan-in × bits ≤ 12 in the compiler; agent enforces it. |
| OpenLane run fails (DRC, timing, routing congestion) | No GDS | Start with a generous die area and a low clock target (e.g. 50 MHz), then tighten. Keep a known-good config cached. |
| OpenLane is slow | Demo risk | Pre-compute and cache; show real logs; live part is the simulation. |
| Fixed model can't be updated after manufacture | Business objection | Same trade-off as Taalas. Path: FPGA deployment for updatable sites, ASIC once stable, plus a small programmable threshold/allow-list register. |
| Simulation is not silicon | Credibility | Say it explicitly. Numbers come from post-layout static timing on a real PDK, which is how chip teams sign off before manufacture. |
| LLM agent hallucinates numbers | Credibility | Agent can only report values returned by tools; every claim links to a report file. |
| Dataset licence | Compliance | Use datasets per their published terms; cite them in the README. |

---

## 18. Judge Q&A defence

**"Isn't this just LogicNets?"**
LogicNets proved neurons can become lookup tables on FPGAs. We built the full open-source path to a manufacturable ASIC layout, plus an agent that co-designs the model and the chip using real synthesis and timing results, plus bit-exact verification on live attack traffic.

**"Why not run the model on a SmartNIC, P4 switch or FPGA?"**
Switches and SmartNICs only fit tiny decision trees under strict resource limits. FPGAs work (and are our update path), but an ASIC is smaller, cheaper at volume and lower power. Our compiler targets both.

**"How accurate is a 2-bit model?"**
Show our measured macro-F1 vs a full-precision baseline on the same test set, plus per-class recall. Attack detection from headers is a fairly low-dimensional problem, which is why tiny models work.

**"What happens when attackers change tactics?"**
Hardwired chips handle the high-volume, well-understood attacks at line rate, filtering most traffic before it reaches slower, smarter software IDS behind them. It's a first line of defence, not the only one. Plus a programmable register for thresholds and allow-lists.

**"Is the speed real?"**
The latency comes from post-layout static timing analysis on the SkyWater 130 nm PDK, the same sign-off method chip teams use before manufacture. Throughput is one decision per clock by construction (fully pipelined).

**"Could you actually manufacture it?"**
Yes, in principle: SKY130 is a real foundry process, and shared shuttles like Tiny Tapeout fabricate small student designs. If it fits the tile budget, a tape-out is our next step.

**"Why is this an 'AI' project and not just hardware?"**
Three AI pieces: the quantisation-aware learned classifier, the learned sparse connectivity, and the LLM co-design agent that automates hardware trade-offs.

**"What's the business?"**
A compiler-as-a-service for edge silicon: firewalls, 5G base stations, satellite ground links, IoT gateways, industrial control networks — anywhere latency and power matter more than flexibility.

---

## 19. Business case and roadmap

**Who pays:**
- Network-equipment makers (edge firewalls, SmartNIC vendors)
- Telecom operators (5G/6G base stations, DDoS scrubbing at the edge)
- Satellite and defence communications (power-constrained, latency-critical)
- IoT gateway makers
- Chip design teams wanting a fast "model-to-RTL" path for any small model (sensors, anomaly detection, keyword spotting)

**Model:** compiler licence + per-design services; open-core (open compiler, paid agent/optimisation and support).

**Roadmap:**
1. **v1 (hackathon):** header-only packet classifier → SKY130 GDS, simulated.
2. **v2:** per-flow state (counters), multi-copy parallel layout for 400G, FPGA deployment target.
3. **v3:** Tiny Tapeout / open shuttle tape-out; real silicon measurements.
4. **v4:** general "any small model" compiler (anomaly detection, keyword spotting, sensor fusion), commercial process nodes via partners.

---

## 20. Glossary

| Term | Meaning |
|---|---|
| **ASIC** | Application-Specific Integrated Circuit — a custom chip built for one job. |
| **FPGA** | A reprogrammable chip; slower and larger than an ASIC but updatable. |
| **RTL / Verilog** | Hardware description code describing the circuit. |
| **Synthesis** | Turning Verilog into a network of real logic gates (Yosys). |
| **Place and route** | Positioning those gates on the die and wiring them (OpenLane). |
| **GDS** | The final layout file a foundry uses to manufacture the chip. |
| **PDK** | Process Design Kit — the foundry's rules and standard cells (SKY130 is open). |
| **Standard cell** | A pre-designed transistor-level gate (AND, flip-flop, etc.). |
| **Static timing analysis** | Checking every signal path meets the clock deadline (OpenSTA). |
| **Slack** | How much spare time a path has; negative slack = timing fails. |
| **Quantisation** | Representing numbers with very few bits (e.g. 2-bit). |
| **QAT** | Quantisation-aware training — training while simulating low precision. |
| **Fan-in** | How many inputs a neuron takes. |
| **Truth table** | A complete list of outputs for every possible input combination. |
| **Pipeline** | Registers between stages so a new input can enter every clock cycle. |
| **Bit-exact** | The hardware output equals the software output in every bit. |
| **pcap** | A file of captured network packets. |
| **Pareto frontier** | The set of designs where you can't improve one metric without worsening another. |

---

## 21. References

- Taalas HC1 coverage — CNX Software (Feb 2026): https://www.cnx-software.com/2026/02/22/taalas-hc1-hardwired-llama-3-1-8b-ai-accelerator-delivers-up-to-17000-tokens-s/
- Taalas HC1 analysis — NYU Shanghai RITS: https://rits.shanghai.nyu.edu/ai/taalas-hc1-hardwiring-llama-3-1-into-silicon-for-17000-tokens-second/
- Umuroglu et al., *LogicNets: Co-Designed Neural Networks and Circuits for Extreme-Throughput Applications* (Xilinx Research, 2020): https://arxiv.org/abs/2004.03021
- Iordanou et al., *Low-cost and efficient prediction hardware for tabular data using tiny classifier circuits*, Nature Electronics (2024): https://iordanouki.github.io/publication/natelectron_2024
- *Logic Design of Neural Networks for High-Throughput and Low-Power Applications* (weights embedded in MAC logic): https://arxiv.org/abs/2309.10510
- *Differentiable Weightless Neural Networks* (DWN): https://arxiv.org/abs/2410.11112
- LILogicNet (learnable-interconnect logic-gate networks): https://arxiv.org/abs/2511.12340
- Tiny Tapeout (shared open-source chip shuttles): https://tinytapeout.com/
- OpenLane / LibreLane, Yosys, Verilator, cocotb, KLayout, Brevitas — official project docs
- CIC-IDS2017 dataset — Canadian Institute for Cybersecurity, University of New Brunswick
- UNSW-NB15 dataset — UNSW Canberra Cyber
