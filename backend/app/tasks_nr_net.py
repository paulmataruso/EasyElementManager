"""NR core and neighbour tasks: AMF, NG addresses, Xn and NR-NR relations, NR-LTE relations, LTE-to-NR relations.

Registers its tasks into ``tasks.TASKS`` (tasks.py imports this module at its end). Shared NR facts (bands, NR-ARFCN
raster, bandwidths, the radios' NR band support) live in ``nr.py``.
"""
from __future__ import annotations

from . import nr  # noqa: F401
from .tasks import (ME, AF, F, Ctx, Plan, Task, Vals, opt, parent, rcls, register, rid, short)  # noqa: F401

CAT = "NR core and neighbours"
