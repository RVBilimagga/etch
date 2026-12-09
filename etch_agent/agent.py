"""Co-design agent: Optuna TPE backbone + an LLM (or rule-based) reasoner.

Each iteration the reasoner reads the measured trials and the constraints, writes a short
reasoning trace and proposes the next config, which is enqueued into the Optuna study
(`study.enqueue_trial`). When everything is feasible it may hand the step to TPE ("explore").
Every candidate is really built by `tools.evaluate`; thoughts may only cite numbers taken from
those results (checked by `uncited_numbers`). Output: Pareto frontier (max F1, min area),
best feasible design, markdown report, runs/agent_latest.json.
"""
from __future__ import annotations

import json
import os
import re
import secrets
import time
import warnings
from pathlib import Path

import optuna

from etch_agent import pipeline, tools

GROQ_URL = "https://api.groq.com/openai/v1/chat/completions"
MODEL = os.environ.get("ETCH_LLM_MODEL", "openai/gpt-oss-120b")


def groq_key() -> str | None:
    """GROQ_API_KEY from the environment, else from a gitignored .env at the repo root."""
    if os.environ.get("GROQ_API_KEY"):
        return os.environ["GROQ_API_KEY"]
    env = Path(__file__).resolve().parents[1] / ".env"
    if env.exists():
        for line in env.read_text().splitlines():
            k, _, v = line.partition("=")
            if k.strip() == "GROQ_API_KEY" and v.strip():
                return v.strip().strip("\"'")
    return None
SYSTEM_PROMPT = (Path(__file__).parent / "prompts" / "system.md").read_text()
# First trial: a mid-size design that synthesises in seconds (the 117-neuron default takes minutes)
START_CONFIG = {"hidden": [32, 16], "fan_in": [6, 5, 5], "bits": [2, 2], "out_bits": 3, "epochs": 12}
DEFAULT_CONSTRAINTS = {"max_area_um2": None, "min_clock_mhz": 100, "min_attack_recall": 0.9}
CHOICES = {"h0": [16, 24, 32, 48, 64], "h1": [8, 12, 16, 24, 32], "h2": [0, 8, 12, 16]}
RANGES = {"f0": (3, 8), "f1": (2, 6), "f2": (2, 6), "f_out": (2, 6), "bits": (1, 3),
          "out_bits": (2, 4), "epochs": (8, 15)}
SEARCH_TABLE_BITS = 10
SEARCH_SPACE_TEXT = (f"hidden layer sizes: layer0 in {CHOICES['h0']}, layer1 in {CHOICES['h1']}, "
                     f"optional layer2 in {CHOICES['h2'][1:]} (or absent); fan_in layer0 in 3-8, "
                     "other layers 2-6 with fan_in*bits <= 10; bits 1-3 (same for every hidden layer); out_bits 2-4; "
                     "epochs 8-15.")
optuna.logging.set_verbosity(optuna.logging.WARNING)
warnings.filterwarnings("ignore", category=optuna.exceptions.ExperimentalWarning)


# ---- search space <-> config -------------------------------------------------------------------
def suggest(trial: optuna.Trial) -> dict:
    p = {k: trial.suggest_categorical(k, v) for k, v in CHOICES.items()}
    p |= {k: trial.suggest_int(k, lo, hi) for k, (lo, hi) in RANGES.items()}
    return p


def params_to_config(p: dict) -> dict:
    hidden = [p["h0"], p["h1"]] + ([p["h2"]] if p["h2"] else [])
    fan_in = [p["f0"], p["f1"]] + ([p["f2"]] if p["h2"] else []) + [p["f_out"]]
    # ponytail: search caps tables at 2**10 rows (hard limit 2**12) so each trial synthesises in seconds
    fan_in = [fan_in[0]] + [min(f, SEARCH_TABLE_BITS // p["bits"]) for f in fan_in[1:]]
    return tools.clamp_config({"hidden": hidden, "fan_in": fan_in, "bits": [p["bits"]] * len(hidden),
                               "out_bits": p["out_bits"], "epochs": p["epochs"]})


def config_to_params(cfg: dict) -> dict:
    near = lambda v, opts: min(opts, key=lambda o: (abs(o - v), o))  # noqa: E731
    clip = lambda k, v: max(RANGES[k][0], min(RANGES[k][1], int(v)))  # noqa: E731
    h, f = list(cfg["hidden"]), list(cfg["fan_in"])
    three = len(h) >= 3
    return {"h0": near(h[0], CHOICES["h0"]), "h1": near(h[1] if len(h) > 1 else 8, CHOICES["h1"]),
            "h2": near(h[2], CHOICES["h2"][1:]) if three else 0,
            "f0": clip("f0", f[0]), "f1": clip("f1", f[1] if len(f) > 2 else f[-1]),
            "f2": clip("f2", f[2] if three else 2), "f_out": clip("f_out", f[-1]),
            "bits": clip("bits", max(cfg["bits"])), "out_bits": clip("out_bits", cfg["out_bits"]),
            "epochs": clip("epochs", cfg.get("epochs", 10))}


def core(cfg: dict) -> dict:
    return {k: cfg[k] for k in ("hidden", "fan_in", "bits", "out_bits", "epochs")}


# ---- feasibility / pareto --------------------------------------------------------------------
def violations(m: dict, c: dict) -> list[str]:
    v = []
    if c.get("max_area_um2") and m["area_um2"] > c["max_area_um2"]:
        v.append("area")
    if c.get("min_clock_mhz") and (m["fmax_mhz"] or 0) < c["min_clock_mhz"]:
        v.append("timing")
    if c.get("min_attack_recall") and m["attack_recall"] < c["min_attack_recall"]:
        v.append("recall")
    if m.get("match_rate") is not None and m["match_rate"] < 1.0:
        v.append("bit-exact")
    return v


def pareto_set(trials: list[dict]) -> set[int]:
    pts = [(t["n"], t["metrics"]["macro_f1"], t["metrics"]["area_um2"]) for t in trials if t["metrics"]]
    return {n for n, f, a in pts
            if not any(f2 >= f and a2 <= a and (f2 > f or a2 < a) for _, f2, a2 in pts)}


def pick_best(trials: list[dict]) -> dict | None:
    built = [t for t in trials if t["metrics"]]
    if not built:
        return None
    pool = [t for t in built if t["feasible"]]
    if not pool:  # nothing feasible: closest designs (fewest violated constraints)
        fewest = min(len(t["violations"]) for t in built)
        pool = [t for t in built if len(t["violations"]) == fewest]
    return max(pool, key=lambda t: (round(t["metrics"]["macro_f1"], 3), -t["metrics"]["area_um2"]))


# ---- reasoning -----------------------------------------------------------------------------
def _area_shares(m: dict) -> dict:
    total = sum(m["area_by_layer"].values()) or 1
    return {k: round(100 * v / total, 1) for k, v in m["area_by_layer"].items()}


def trial_brief(t: dict) -> dict:
    """What the reasoner sees about one trial: only measured numbers."""
    if not t["metrics"]:
        return {"trial": t["n"], "config": core(t["config"]), "error": t.get("error")}
    m = t["metrics"]
    keys = ("macro_f1", "accuracy", "attack_recall", "per_class_recall", "area_um2", "cells",
            "fmax_mhz", "critical_path_ns", "match_rate", "area_by_layer")
    return {"trial": t["n"], "config": core(t["config"]), **{k: m.get(k) for k in keys},
            "area_share_pct": _area_shares(m), "feasible": t["feasible"],
            "violations": t["violations"]}


def uncited_numbers(text: str, context: str) -> list[str]:
    """Numbers in `text` that do not appear (up to rounding / as a percentage) in `context`."""
    known = [float(x) for x in re.findall(r"-?\d+(?:\.\d+)?", context)]
    bad = []
    for s in re.findall(r"\d+(?:\.\d+)?", text):
        x = float(s)
        tol = 0.5 * 10 ** -(len(s.split(".")[1]) if "." in s else 0) + 1e-9
        if x <= 9 and "." not in s:
            continue  # layer / trial indices and small counts
        if not any(abs(k - x) <= tol or abs(100 * k - x) <= tol for k in known):
            bad.append(s)
    return bad


def snap(cfg: dict) -> dict:
    """Project a config onto the search space (what will actually be built)."""
    return params_to_config(config_to_params(cfg))


def _changes(old: dict, new: dict) -> list[str]:
    out = []
    for k, (a, b) in enumerate(zip(old["fan_in"], new["fan_in"])):
        if a != b:
            out.append(f"{'reduce' if b < a else 'raise'} layer-{k} fan-in from {a} to {b}")
    if old["hidden"] != new["hidden"]:
        out.append(f"resize hidden layers from {old['hidden']} to {new['hidden']}")
    for key, what in (("bits", "activation bits"), ("out_bits", "output bits"), ("epochs", "epochs")):
        a, b = (max(old[key]), max(new[key])) if key == "bits" else (old[key], new[key])
        if a != b:
            out.append(f"change {what} from {a} to {b}")
    return out


def rule_based(trials: list[dict], c: dict) -> tuple[str, dict | None]:
    """Deterministic reasoner: fix the worst violation of the last trial, else let TPE explore."""
    last = trials[-1]
    best = pick_best(trials)
    if not last["metrics"]:
        if not best:
            return (f"(rule-based) Trial {last['n']} failed ({last.get('error')}). No design has been "
                    "measured yet, so the optimiser samples a fresh point.", None)
        cfg = snap(tools.prune_neurons(best["config"], 0, best["config"]["hidden"][0] // 4))
        return (f"(rule-based) Trial {last['n']} failed ({last.get('error')}). Retreating to trial "
                f"{best['n']} (F1 {best['metrics']['macro_f1']}) with a smaller layer 0. "
                f"Action: {' and '.join(_changes(best['config'], cfg)) or 'rebuild it'}.", cfg)
    m, cfg, v = last["metrics"], last["config"], last["violations"]
    n_hidden = len(cfg["hidden"])
    shares = {int(re.sub(r"\D", "", k)): s for k, s in _area_shares(m).items()
              if re.sub(r"\D", "", k) and int(re.sub(r"\D", "", k)) <= n_hidden}
    said, candidates, why = [], [], ""
    if "timing" in v:
        said.append(f"Timing fails at {c['min_clock_mhz']} MHz: fmax is {m['fmax_mhz']} MHz "
                    f"(critical path {m['critical_path_ns']} ns).")
    if "area" in v:
        said.append(f"Area {m['area_um2']} um2 exceeds the {c['max_area_um2']} um2 budget.")
    if "timing" in v or "area" in v:  # shrink the biggest layer that can still shrink
        for k in sorted(shares, key=shares.get, reverse=True) or [n_hidden]:
            new = tools.add_pipeline_stage(cfg, k)
            if "area" in v and k < n_hidden:
                new = tools.prune_neurons(new, k, cfg["hidden"][k] // 4)
            candidates.append((f"Layer {k} holds {shares.get(k, 0)}% of the area and its truth tables "
                               "can still shrink.", new))
    elif "recall" in v:
        weak = min((x for x in m["per_class_recall"].items() if x[0] != "benign"), key=lambda x: x[1])
        said.append(f"Attack recall is {m['attack_recall']} (weakest class {weak[0]}), below the "
                    f"{c['min_attack_recall']} target, while area is {m['area_um2']} um2.")
        if best["n"] != last["n"]:  # last step did not help: branch from the best design instead
            said.append(f"Trial {best['n']} is still the best (F1 {best['metrics']['macro_f1']}, attack "
                        f"recall {best['metrics']['attack_recall']}), so edits start from it.")
            cfg = best["config"]
        b = max(cfg["bits"])
        if all(f * (b + 1) <= SEARCH_TABLE_BITS for f in cfg["fan_in"][1:]):  # only if fan-in survives
            candidates.append(("More activation resolution is the cheapest accuracy lever.",
                               dict(cfg, bits=[b + 1] * n_hidden)))
        candidates += [("A wider first layer sees more feature combinations.",
                        dict(cfg, hidden=[cfg["hidden"][0] + 16] + cfg["hidden"][1:])),
                       ("Longer training costs no area.", dict(cfg, epochs=cfg["epochs"] + 3))]
    new = None
    for why, cand in candidates:
        cand = snap(cand)
        if core(cand) != core(cfg) and not any(core(cand) == core(t["config"]) for t in trials):
            new = cand
            break
    if "bit-exact" in v:
        said.append(f"RTL match rate is {m['match_rate']}: the chip disagrees with the model, a compiler "
                    "bug to report; this design is excluded.")
    if new is None:
        lead = (f"Trial {last['n']} meets every constraint: F1 {m['macro_f1']}, attack recall "
                f"{m['attack_recall']}, area {m['area_um2']} um2, fmax {m['fmax_mhz']} MHz." if not v
                else " ".join(said) + " No untried edit of this design remains in the search space.")
        return (f"(rule-based) {lead} Best so far is trial {best['n']} (F1 {best['metrics']['macro_f1']}, "
                f"area {best['metrics']['area_um2']} um2). Action: let TPE explore the next point.", None)
    return (f"(rule-based) {' '.join(said)} {why} Action: {' and '.join(_changes(cfg, new))}, "
            "then re-synthesise.", new)


def groq_chat(system: str, user: str) -> str:
    """One Groq chat completion in JSON mode (OpenAI-compatible API, stdlib HTTP)."""
    import urllib.request
    body = {"model": MODEL, "temperature": 0.2, "max_completion_tokens": 4000,
            "response_format": {"type": "json_object"},
            "messages": [{"role": "system", "content": system}, {"role": "user", "content": user}]}
    req = urllib.request.Request(GROQ_URL, data=json.dumps(body).encode(), method="POST", headers={
        "Authorization": f"Bearer {groq_key()}", "Content-Type": "application/json",
        "User-Agent": "etch-agent/1.0"})  # Groq's edge rejects the default urllib agent
    with urllib.request.urlopen(req, timeout=120) as r:
        return json.loads(r.read())["choices"][0]["message"]["content"]


def llm_propose(trials: list[dict], c: dict) -> tuple[str, dict | None]:
    context = json.dumps({"constraints": c, "search_space": SEARCH_SPACE_TEXT,
                          "trials": [trial_brief(t) for t in trials[-8:]],
                          "best_so_far": (pick_best(trials) or {}).get("n")}, indent=1)
    schema = {"type": "object", "additionalProperties": False,
              "required": ["thought", "action", "hidden", "fan_in", "bits", "out_bits", "epochs"],
              "properties": {"thought": {"type": "string"},
                             "action": {"type": "string", "enum": ["propose", "explore"]},
                             "hidden": {"type": "array", "items": {"type": "integer"}},
                             "fan_in": {"type": "array", "items": {"type": "integer"}},
                             "bits": {"type": "integer"}, "out_bits": {"type": "integer"},
                             "epochs": {"type": "integer"}}}
    user = (f"Measured data (JSON):\n{context}\n\nPropose the next design. Reply with one JSON object "
            f"matching this JSON schema exactly:\n{json.dumps(schema)}")
    out = json.loads(groq_chat(SYSTEM_PROMPT, user))
    missing = set(schema["required"]) - out.keys()
    if missing or out["action"] not in ("propose", "explore"):
        raise ValueError(f"malformed LLM reply (missing {sorted(missing)})")
    cfg = None
    if out["action"] == "propose":
        cfg = snap({**out, "bits": [out["bits"]]})
        if [cfg["hidden"], cfg["fan_in"], cfg["epochs"]] != [out["hidden"], out["fan_in"], out["epochs"]]:
            out["thought"] += (f" [snapped to search space: hidden {cfg['hidden']}, fan_in {cfg['fan_in']}, "
                               f"epochs {cfg['epochs']}]")
    bad = uncited_numbers(out["thought"], context + json.dumps(core(cfg) if cfg else {})
                           + json.dumps({k: v for k, v in out.items() if k != "thought"}))
    if bad:
        raise ValueError(f"thought cites numbers not in tool results: {bad}")
    return f"({MODEL}) {out['thought']}", cfg


# ---- report --------------------------------------------------------------------------------
def _row(t: dict) -> str:
    c, m = t["config"], t["metrics"]
    head = f"| {t['n']} | {c['hidden']} | {c['fan_in']} | {c['bits'][0]} | {c['out_bits']} | {c['epochs']} |"
    if not m:
        return head + " failed | | | | |"
    return head + (f" {m['macro_f1']} | {round(m['attack_recall'], 4)} | {m['area_um2']} | {m['fmax_mhz']} |"
                   f" {'yes' if t['feasible'] else 'no (' + ', '.join(t['violations']) + ')'} |")


def write_report(state: dict) -> str:
    trials, best, c = state["trials"], state["best"], state["constraints"]
    head = "| trial | hidden | fan_in | bits | out_bits | epochs | macro-F1 | attack recall | area um2 | fmax MHz | feasible |\n|" + "---|" * 11
    lines = [f"# ETCH co-design report ({state['session_id']})", "",
             f"Reasoner: {state['reasoner']}. Search backbone: Optuna TPE (seed 0). "
             f"{len(trials)} designs built and measured; every number below comes from a real "
             "train / compile / RTL-sim / synthesis run.", "", "## Constraints", "",
             f"- max area: {c.get('max_area_um2') or 'none'} um2",
             f"- min clock: {c.get('min_clock_mhz')} MHz",
             f"- min attack recall: {c.get('min_attack_recall')}", ""]
    if best:
        m, ref = best["metrics"], next((t for t in trials if t["metrics"]), None)
        lines += ["## Chosen design", "", f"Trial {best['n']} ({'feasible' if best['feasible'] else 'closest to feasible'}), "
                  f"run `{m['run_id']}`: hidden {best['config']['hidden']}, fan_in {best['config']['fan_in']}, "
                  f"bits {best['config']['bits']}, out_bits {best['config']['out_bits']}.", "",
                  f"- macro-F1 {m['macro_f1']}, attack recall {round(m['attack_recall'], 4)}",
                  f"- area {m['area_um2']} um2, {m['cells']} cells, fmax {m['fmax_mhz']} MHz",
                  f"- RTL bit-exact match rate {m['match_rate']}"]
        if ref and ref is not best and ref["metrics"]["area_um2"]:
            r = ref["metrics"]
            lines.append(f"- vs. trial {ref['n']} (reference): F1 {m['macro_f1']} vs {r['macro_f1']} at "
                         f"{round(100 * m['area_um2'] / r['area_um2'], 1)}% of its area")
        lines.append("")
    else:
        lines += ["## Chosen design", "", "No design was built successfully.", ""]
    front = sorted((t for t in trials if t["n"] in state["pareto"]), key=lambda t: t["metrics"]["area_um2"])
    lines += ["## Pareto frontier (max macro-F1, min area)", "", head, *map(_row, front), "",
              "## All trials", "", head, *map(_row, trials), "", "## Reasoning trace", ""]
    lines += [f"{i}. {e['text']}" for i, e in enumerate((e for e in state["trace"] if e["type"] == "thought"), 1)]
    return "\n".join(lines) + "\n"


# ---- main loop -------------------------------------------------------------------------------
def run_agent(constraints: dict | None = None, iterations: int = 8, session_id: str | None = None,
              emit=None, log=print, use_llm: bool | None = None) -> dict:
    emit = emit or (lambda e: None)
    session_id = pipeline.check_id(session_id) if session_id else secrets.token_hex(4)
    c = DEFAULT_CONSTRAINTS | {k: v for k, v in (constraints or {}).items() if v is not None}
    if use_llm is None:
        use_llm = bool(groq_key())
    state = {"session_id": session_id, "constraints": c, "started": time.strftime("%Y-%m-%dT%H:%M:%S"),
             "reasoner": f"LLM {MODEL} on Groq with rule-based fallback" if use_llm else "rule-based (no GROQ_API_KEY)",
             "trials": [], "trace": [], "best": None, "pareto": [], "report": ""}

    def say(ev):
        if ev["type"] in ("thought", "tool"):
            state["trace"].append(ev)
        if ev["type"] == "thought":
            log(f"[agent] {ev['text']}")
        emit(ev)

    def constraint_values(t):  # Optuna convention: <= 0 is feasible
        return t.user_attrs.get("c", [1.0])

    sampler = optuna.samplers.TPESampler(seed=0, n_startup_trials=4, constraints_func=constraint_values)
    study = optuna.create_study(directions=["maximize", "minimize"], sampler=sampler)

    for i in range(iterations):
        n = i + 1
        if i == 0:
            cfg = snap(START_CONFIG)
            text = (f"(rule-based) Iteration 1: measure a mid-size reference design first (hidden {cfg['hidden']}, "
                    f"fan_in {cfg['fan_in']}, bits {cfg['bits'][0]}, {cfg['epochs']} epochs) to get real "
                    "area, timing and recall numbers to reason from.")
        else:
            text, cfg = None, None
            if use_llm:
                try:
                    text, cfg = llm_propose(state["trials"], c)
                except Exception as e:  # never fail: fall back to rules
                    log(f"[agent] LLM unavailable ({type(e).__name__}: {e}); using rule-based reasoner")
            if text is None:
                text, cfg = rule_based(state["trials"], c)
            if cfg and any(core(cfg) == core(t["config"]) for t in state["trials"]):
                text += " That design was already built, so TPE samples a new point instead."
                cfg = None
        say({"type": "thought", "text": text})
        source = "reasoner" if cfg else "tpe"
        if cfg:
            study.enqueue_trial(config_to_params(cfg))
        trial = study.ask()
        cfg = params_to_config(suggest(trial))
        run_id = f"agent_{session_id}_t{n}"
        say({"type": "tool", "name": "evaluate", "args": {"run_id": run_id, "config": core(cfg),
                                                           "source": source}})

        def inner(ev, _rid=run_id):
            if ev["type"] == "stage" and ev["status"] == "start":
                say({"type": "tool", "name": ev["stage"], "args": {"run_id": _rid, **({"step": ev["step"]} if "step" in ev else {})}})

        rec = {"n": n, "config": cfg, "metrics": None, "feasible": False, "pareto": False,
               "violations": [], "run_id": run_id}
        try:
            m = tools.evaluate(cfg, run_id=run_id, log=lambda s: None, emit=inner)
            if m.get("area_um2") is None or m.get("fmax_mhz") is None:
                raise RuntimeError("synthesis returned no area/fmax")
            rec["metrics"] = m
            rec["violations"] = violations(m, c)
            rec["feasible"] = not rec["violations"]
            trial.set_user_attr("c", [
                (m["area_um2"] - c["max_area_um2"]) if c.get("max_area_um2") else -1.0,
                (c["min_clock_mhz"] or 0) - m["fmax_mhz"],
                (c["min_attack_recall"] or 0) - m["attack_recall"],
                0.0 if (m.get("match_rate") in (None, 1.0)) else 1.0])
            study.tell(trial, [m["macro_f1"], m["area_um2"]])
        except Exception as e:
            rec["error"] = f"{type(e).__name__}: {str(e)[:300]}"
            study.tell(trial, state=optuna.trial.TrialState.FAIL)
            log(f"[agent] trial {n} failed: {rec['error']}")
        state["trials"].append(rec)
        front = pareto_set(state["trials"])
        for t in state["trials"]:
            t["pareto"] = t["n"] in front
        m = rec["metrics"] or {}
        say({"type": "trial", "n": n, "config": core(cfg),
             "metrics": {k: m.get(k) for k in ("macro_f1", "attack_recall", "area_um2", "fmax_mhz", "cells")},
             "feasible": rec["feasible"], "pareto": rec["pareto"], "violations": rec["violations"],
             "run_id": run_id, **({"error": rec["error"]} if "error" in rec else {})})

    state["pareto"] = sorted(pareto_set(state["trials"]))
    best = pick_best(state["trials"])
    state["best"] = best and {"n": best["n"], "config": core(best["config"]), "metrics": best["metrics"],
                              "feasible": best["feasible"], "run_id": best["run_id"]}
    state["report"] = write_report(state | {"best": best})
    state["finished"] = time.strftime("%Y-%m-%dT%H:%M:%S")
    pipeline.RUNS_DIR.mkdir(parents=True, exist_ok=True)
    (pipeline.RUNS_DIR / "agent_latest.json").write_text(json.dumps(state, indent=2, default=str))
    emit({"type": "done", "best": state["best"], "report": state["report"]})
    return state
