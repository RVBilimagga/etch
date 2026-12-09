"""ETCH command line.

  python etch_cli.py run [--config f.json] [--id name] [--stages train,compile,...]
  python etch_cli.py agent --iterations N [--max-area UM2] [--min-clock MHZ] [--min-recall R]
  python etch_cli.py serve [--port 8000]
"""
from __future__ import annotations

import argparse
import json
import sys


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(prog="etch")
    sub = ap.add_subparsers(dest="cmd", required=True)
    r = sub.add_parser("run", help="config -> trained model -> Verilog -> verified -> synthesised chip")
    r.add_argument("--config", help="JSON file with a (partial) run config")
    r.add_argument("--id", help="run id (runs/<id>/)")
    r.add_argument("--stages", help="comma-separated subset of: train,compile,verify_rtl,synth,"
                                    "verify_gate,layout,openlane")
    a = sub.add_parser("agent", help="co-design search over model/hardware configs")
    a.add_argument("--iterations", type=int, default=8)
    a.add_argument("--max-area", type=float, help="max area in um2")
    a.add_argument("--min-clock", type=float, default=100, help="min clock in MHz")
    a.add_argument("--min-recall", type=float, default=0.9, help="min recall over attack classes")
    a.add_argument("--rule-based", action="store_true", help="skip the LLM even if a key is set")
    s = sub.add_parser("serve", help="dashboard API on http://localhost:PORT")
    s.add_argument("--port", type=int, default=8000)
    args = ap.parse_args(argv)

    if args.cmd == "run":
        from etch_agent.pipeline import ALL_STAGES, run_pipeline
        cfg = json.load(open(args.config)) if args.config else {}
        stages = tuple(args.stages.split(",")) if args.stages else ALL_STAGES
        summary = run_pipeline(cfg, run_id=args.id, stages=stages)
        print(f"\nrun {summary['id']}: {summary['status']}" + (f" ({summary['error']})" if summary["error"] else ""))
        return 0 if summary["status"] == "done" else 1
    if args.cmd == "agent":
        from etch_agent.agent import run_agent
        state = run_agent({"max_area_um2": args.max_area, "min_clock_mhz": args.min_clock,
                           "min_attack_recall": args.min_recall}, iterations=args.iterations,
                          use_llm=False if args.rule_based else None)
        print("\n" + state["report"])
        return 0
    import uvicorn
    uvicorn.run("dashboard.api.main:app", host="127.0.0.1", port=args.port)
    return 0


if __name__ == "__main__":
    sys.exit(main())
