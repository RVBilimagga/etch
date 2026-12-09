"""python -m etch_flow runs/<id> [--openlane]  -> synth + layout (+ OpenLane if requested)."""
import sys
import time
from pathlib import Path

from . import layout, openlane, synth

if len(sys.argv) < 2:
    sys.exit(__doc__)
run = Path(sys.argv[1])
t = time.time()
synth(run)
layout(run)
if "--openlane" in sys.argv:
    print(openlane(run))
print(f"[etch_flow] done in {time.time() - t:.1f} s")
