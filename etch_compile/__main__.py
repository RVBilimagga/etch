import sys

from . import compile_run

if len(sys.argv) != 2:
    sys.exit("usage: python -m etch_compile runs/<id>")
compile_run(sys.argv[1])
