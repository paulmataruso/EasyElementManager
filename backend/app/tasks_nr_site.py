"""NR site lifecycle tasks: add an NR cell, move a carrier to another radio, F1/NG/X2/Xn addresses, remove a cell or the gNodeB.

Registers its tasks into ``tasks.TASKS`` (tasks.py imports this module at its end). Shared NR facts (bands, NR-ARFCN
raster, bandwidths, the radios' NR band support) live in ``nr.py``.
"""
from __future__ import annotations

from . import nr  # noqa: F401
from .tasks import (ME, AF, F, Ctx, Plan, Task, Vals, opt, parent, rcls, register, rid, short)  # noqa: F401

CAT = "NR site"
