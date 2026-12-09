# NovaStark Hacks 2026 — submission fields

**Project name:** ETCH

**Theme:** Open Innovation (Developer Tools + CyberSec, semiconductor core)

**One-line pitch (≤140):**
ETCH compiles a trained neural network into a chip: an AI firewall that judges a packet every clock, with zero weight memory.

**Description (≤300 words):**
At 400 Gbps a new packet arrives every 1.7 ns. Software intrusion detection cannot make an ML decision that fast, so today's networks sample traffic or fall back to static rules, and attacks slip through.

ETCH stops running the model and etches it. We train a tiny, hardware-aware packet classifier: 23 header bits in, every neuron limited to 6 inputs and 2-bit activations. Each neuron therefore has at most 4,096 possible inputs, so our compiler enumerates its complete truth table, turns every table into logic, and emits pipelined Verilog. Yosys and ABC map it to real SkyWater SKY130 standard cells, our static timing analysis reports the critical path, and a placer draws the die. No multipliers, no weight memory, no software: the trained function is literally the circuit.

We prove the chip equals the model. An Icarus Verilog testbench streams one packet per clock through both the RTL and the gate-level netlist, and every decision matches PyTorch bit for bit: 3,600 of 3,600 test packets. The baseline design is 14,723 cells, about 209 MHz, 5-cycle latency, one decision per clock, macro-F1 0.924 against 0.943 for a float model.

A co-design agent (Optuna search plus an LLM on Groq) reads the real synthesis and accuracy reports, proposes the next design and rebuilds it. It found a design 4.4× smaller (18,124 µm², F1 0.896) under an area budget, and it may only quote numbers its tools returned.

The dashboard shows the whole flow live: etch a model, inspect the Verilog and the chip layout, replay attack traffic through the simulated chip, and watch the agent trade accuracy for area. Traffic is synthetic and modelled on CIC-IDS2017 attack families; timing is pre-layout; OpenLane sign-off runs when Docker is available.

**Tech stack:**
Python, PyTorch, Verilog, Yosys, ABC, SkyWater SKY130 PDK, Icarus Verilog, gdstk, Optuna, Groq, FastAPI, WebSockets, React, TypeScript, Vite, Tailwind CSS, three.js

**Repository:** https://github.com/RVBilimagga/etch

**Live demo:** https://etch-sooty-two.vercel.app

**Demo video:** https://github.com/RVBilimagga/etch/releases/download/v1.0/etch_demo.mp4
