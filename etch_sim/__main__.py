import sys

from . import run_gate, run_rtl

if len(sys.argv) < 2:
    sys.exit("usage: python -m etch_sim runs/<id> [--gate]")
run_rtl(sys.argv[1])
if "--gate" in sys.argv:
    run_gate(sys.argv[1])
