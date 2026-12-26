"""NR (5G) radio facts shared by the NR tasks, the configuration-file import and the pickers.

Pure functions over 3GPP tables plus a few readers of the MO index (``mos``: DN -> {"q", "a"}, as in node.index.mos
and tasks.Ctx.mos). Values follow 3GPP TS 38.104 (NR-ARFCN, channel raster, bands) and TS 38.101-1 / -2 (channel
bandwidths, SSB subcarrier spacing), Rel-15/16 common values. The node's own model and its radios have the final
word: a radio reports the NR bands it supports in SectorEquipmentFunction.nRFqBands ("Band2: full on all").
"""
from __future__ import annotations

import math
import re
from typing import Any

ME = "ManagedElement=1"

# (band, duplex, DL MHz low, DL MHz high, UL MHz low, UL MHz high); TDD bands have no separate uplink
NR_BANDS: list[tuple] = [
    (1, "FDD", 2110, 2170, 1920, 1980), (2, "FDD", 1930, 1990, 1850, 1910), (3, "FDD", 1805, 1880, 1710, 1785),
    (5, "FDD", 869, 894, 824, 849), (7, "FDD", 2620, 2690, 2500, 2570), (8, "FDD", 925, 960, 880, 915),
    (12, "FDD", 729, 746, 699, 716), (14, "FDD", 758, 768, 788, 798), (20, "FDD", 791, 821, 832, 862),
    (25, "FDD", 1930, 1995, 1850, 1915), (26, "FDD", 859, 894, 814, 849), (28, "FDD", 758, 803, 703, 748),
    (30, "FDD", 2350, 2360, 2305, 2315), (66, "FDD", 2110, 2200, 1710, 1780), (70, "FDD", 1995, 2020, 1695, 1710),
    (71, "FDD", 617, 652, 663, 698), (34, "TDD", 2010, 2025, None, None), (38, "TDD", 2570, 2620, None, None),
    (39, "TDD", 1880, 1920, None, None), (40, "TDD", 2300, 2400, None, None), (41, "TDD", 2496, 2690, None, None),
    (48, "TDD", 3550, 3700, None, None), (50, "TDD", 1432, 1517, None, None), (77, "TDD", 3300, 4200, None, None),
    (78, "TDD", 3300, 3800, None, None), (79, "TDD", 4400, 5000, None, None), (257, "TDD", 26500, 29500, None, None),
    (258, "TDD", 24250, 27500, None, None), (260, "TDD", 37000, 40000, None, None), (261, "TDD", 27500, 28350, None, None),
]
BAND = {b[0]: b for b in NR_BANDS}

# channel raster (kHz) per band, TS 38.104 table 5.4.2.3-1; bands not listed use 100 kHz
RASTER_KHZ: dict[int, tuple[int, ...]] = {41: (15, 30), 48: (15, 30), 77: (15, 30), 78: (15, 30), 79: (15, 30),
                                          257: (60, 120), 258: (60, 120), 260: (60, 120), 261: (60, 120)}

# channel bandwidths (MHz) per band and subcarrier spacing (kHz), TS 38.101-1 table 5.3.5-1 / 38.101-2 table 5.3.5-1
_FDD_20 = {15: (5, 10, 15, 20), 30: (10, 15, 20)}
BANDWIDTHS: dict[int, dict[int, tuple[int, ...]]] = {
    1: _FDD_20, 2: _FDD_20, 3: {15: (5, 10, 15, 20, 25, 30), 30: (10, 15, 20, 25, 30)}, 5: _FDD_20, 7: _FDD_20,
    8: _FDD_20, 12: {15: (5, 10, 15), 30: (10, 15)}, 14: {15: (5, 10), 30: (10,)}, 20: _FDD_20, 25: _FDD_20,
    26: {15: (5, 10, 15, 20), 30: (10, 15, 20)}, 28: _FDD_20, 30: {15: (5, 10), 30: (10,)},
    66: {15: (5, 10, 15, 20, 40), 30: (10, 15, 20, 40)}, 70: {15: (5, 10, 15, 20, 25), 30: (10, 15, 20, 25)},
    71: _FDD_20, 34: {15: (5, 10, 15), 30: (10, 15)}, 38: _FDD_20, 39: {15: (5, 10, 15, 20, 25, 30, 40), 30: (10, 15, 20, 25, 30, 40)},
    40: {15: (5, 10, 15, 20, 25, 30, 40, 50), 30: (10, 15, 20, 25, 30, 40, 50, 60, 80)},
    41: {15: (10, 15, 20, 40, 50), 30: (10, 15, 20, 40, 50, 60, 80, 90, 100)},
    48: {15: (5, 10, 15, 20, 40), 30: (10, 15, 20, 40)}, 50: {15: (5, 10, 15, 20, 40, 50), 30: (10, 15, 20, 40, 50, 60, 80)},
    77: {15: (10, 15, 20, 40, 50), 30: (10, 15, 20, 40, 50, 60, 80, 90, 100)},
    78: {15: (10, 15, 20, 40, 50), 30: (10, 15, 20, 40, 50, 60, 80, 90, 100)},
    79: {15: (40, 50), 30: (40, 50, 60, 80, 100)},
    257: {60: (50, 100, 200), 120: (50, 100, 200, 400)}, 258: {60: (50, 100, 200), 120: (50, 100, 200, 400)},
    260: {60: (50, 100, 200), 120: (50, 100, 200, 400)}, 261: {60: (50, 100, 200), 120: (50, 100, 200, 400)},
}

# SSB subcarrier spacing (kHz) per band, TS 38.101-1 table 5.4.3.3-1 / 38.101-2 table 5.4.3.3-1
SSB_SCS: dict[int, tuple[int, ...]] = {5: (15, 30), 66: (15, 30), 41: (15, 30), 48: (30,), 77: (30,), 78: (30,), 79: (30,),
                                       257: (120, 240), 258: (120, 240), 260: (120, 240), 261: (120, 240)}

PCI_MAX = 1007
TAC_MAX = 16777215


# ======================================================================= NR-ARFCN (TS 38.104 5.4.2.1)
def arfcn_to_mhz(n: int) -> float:
    if n < 600000:
        return n * 0.005
    if n < 2016667:
        return 3000 + (n - 600000) * 0.015
    return 24250.08 + (n - 2016667) * 0.06


def mhz_to_arfcn(f: float) -> int:
    if f < 3000:
        return round(f / 0.005)
    if f < 24250:
        return 600000 + round((f - 3000) / 0.015)
    return 2016667 + round((f - 24250.08) / 0.06)


def duplex(band: int) -> str | None:
    b = BAND.get(band)
    return b[1] if b else None


def is_fr2(band: int) -> bool:
    return band >= 257


def raster_steps(band: int) -> tuple[int, ...]:
    """Allowed NR-ARFCN step sizes on the band's channel raster."""
    b = BAND.get(band)
    lo = b[2] if b else 0
    g = 5 if lo < 3000 else 15 if lo < 24250 else 60   # the global raster granularity at the band's frequencies
    return tuple(max(1, r // g) for r in RASTER_KHZ.get(band, (100,)))


def arfcn_range(band: int, uplink: bool = False) -> tuple[int, int] | None:
    b = BAND.get(band)
    if not b:
        return None
    lo, hi = (b[4], b[5]) if uplink and b[1] == "FDD" else (b[2], b[3])
    return math.ceil(mhz_to_arfcn(lo) - 1e-9), math.floor(mhz_to_arfcn(hi) + 1e-9)


def bands_of_arfcn(n: int, uplink: bool = False) -> list[int]:
    f = arfcn_to_mhz(n)
    out = []
    for b in NR_BANDS:
        lo, hi = (b[4], b[5]) if uplink and b[1] == "FDD" else (b[2], b[3])
        if lo is not None and lo <= f <= hi:
            out.append(b[0])
    return out


def arfcn_problem(n: int, band: int | None = None, uplink: bool = False) -> str | None:
    """Why an NR-ARFCN is not usable (on a band, if given), or None."""
    if not 0 <= n <= 3279165:
        return "An NR-ARFCN is between 0 and 3279165."
    bands = [band] if band else bands_of_arfcn(n, uplink)
    if not bands:
        return f"NR-ARFCN {n} ({arfcn_to_mhz(n):.3f} MHz) is in no NR {'uplink' if uplink else 'downlink'} band."
    for b in bands:
        rng = arfcn_range(b, uplink)
        if not rng or not rng[0] <= n <= rng[1]:
            continue
        if any(n % s == 0 for s in raster_steps(b)):
            return None
    b = bands[0]
    rng = arfcn_range(b, uplink)
    if rng and not rng[0] <= n <= rng[1]:
        return f"NR-ARFCN {n} ({arfcn_to_mhz(n):.3f} MHz) is outside band n{b} ({rng[0]} to {rng[1]})."
    steps = " or ".join(str(s) for s in raster_steps(b))
    return f"NR-ARFCN {n} is not on band n{b}'s channel raster (a multiple of {steps})."


def fdd_uplink_for(dl: int, band: int) -> int | None:
    """The uplink NR-ARFCN paired with a downlink one at the band's duplex distance (FDD), else the same (TDD)."""
    b = BAND.get(band)
    if not b:
        return None
    if b[1] != "FDD":
        return dl
    return mhz_to_arfcn(arfcn_to_mhz(dl) - (b[2] - b[4]))


def bandwidths(band: int, scs: int) -> tuple[int, ...]:
    return BANDWIDTHS.get(band, {}).get(scs, ())


def scs_options(band: int) -> tuple[int, ...]:
    return tuple(BANDWIDTHS.get(band, {15: (), 30: ()}).keys())


def ssb_scs_options(band: int) -> tuple[int, ...]:
    return SSB_SCS.get(band, (120, 240) if is_fr2(band) else (15,))


def channel_fits(dl: int, bw_mhz: int, band: int) -> str | None:
    """Whether a carrier centred on ``dl`` with ``bw_mhz`` stays inside the band's downlink range."""
    b = BAND.get(band)
    if not b:
        return None
    f = arfcn_to_mhz(dl)
    lo, hi = f - bw_mhz / 2, f + bw_mhz / 2
    if lo < b[2] - 1e-6 or hi > b[3] + 1e-6:
        return (f"A {bw_mhz} MHz carrier at {f:.3f} MHz spans {lo:.2f} to {hi:.2f} MHz, outside band n{band} "
                f"({b[2]} to {b[3]} MHz).")
    return None


# ======================================================================= the radios' NR support
_FQ = re.compile(r"Band\s*([0-9]+)\s*:\s*(\w+)", re.I)


def parse_fq_bands(v: Any) -> list[dict]:
    """SectorEquipmentFunction.nRFqBands / eUtranFqBands ("Band2: full on all") -> [{band, support}]."""
    out = []
    for s in (v if isinstance(v, list) else [v] if v else []):
        m = _FQ.search(str(s))
        if m:
            out.append({"band": int(m.group(1)), "support": m.group(2).lower()})
    return out


def _refs(v: Any) -> list[str]:
    if isinstance(v, str) and v.startswith(ME):
        return [v]
    if isinstance(v, list):
        return [x for x in v if isinstance(x, str) and x.startswith(ME)]
    return []


def _fru(dn: str) -> str | None:
    m = re.match(r"(.*?,FieldReplaceableUnit=[^,]+)", dn)
    return m.group(1) if m else None


def radio_units(mos: dict, sef: str) -> list[dict]:
    """The radio units behind a sector (SectorEquipmentFunction.rfBranchRef -> RfBranch.rfPortRef /
    MulticastAntennaBranch.transceiverRef -> FieldReplaceableUnit)."""
    out, seen = [], set()
    for br in _refs(((mos.get(sef) or {}).get("a") or {}).get("rfBranchRef")):
        a = (mos.get(br) or {}).get("a") or {}
        for p in _refs(a.get("rfPortRef")) + _refs(a.get("transceiverRef")):
            f = _fru(p)
            if f and f not in seen:
                seen.add(f)
                pd = ((mos.get(f) or {}).get("a") or {}).get("productData") or {}
                out.append({"dn": f, "id": f.rsplit("=", 1)[-1], "product": pd.get("productName"),
                            "number": pd.get("productNumber")})
    return out


def sector_users(mos: dict, sef: str) -> dict:
    """Which carriers already use a sector: LTE SectorCarrier.sectorFunctionRef, NR NRSectorCarrier.sectorEquipmentFunctionRef."""
    lte, nr = [], []
    for dn, m in mos.items():
        a = (m or {}).get("a") or {}
        cls = dn.rsplit(",", 1)[-1].split("=", 1)[0]
        if cls == "SectorCarrier" and sef in _refs(a.get("sectorFunctionRef")):
            lte.append(dn)
        elif cls == "NRSectorCarrier" and sef in _refs(a.get("sectorEquipmentFunctionRef")):
            nr.append(dn)
    return {"lte": sorted(lte), "nr": sorted(nr)}


def nr_sectors(mos: dict) -> list[dict]:
    """Every SectorEquipmentFunction with the NR bands its radio supports, the radios behind it and what uses it."""
    out = []
    for dn in sorted(d for d in mos if d.rsplit(",", 1)[-1].startswith("SectorEquipmentFunction=")):
        a = (mos[dn] or {}).get("a") or {}
        out.append({"dn": dn, "id": dn.rsplit("=", 1)[-1], "label": a.get("userLabel") or dn.rsplit(",", 1)[-1],
                    "nr_bands": parse_fq_bands(a.get("nRFqBands")), "lte_bands": parse_fq_bands(a.get("eUtranFqBands")),
                    "radios": radio_units(mos, dn), "users": sector_users(mos, dn),
                    "power_mw": a.get("availableHwOutputPower"), "mixed_mode": a.get("mixedModeRadio"),
                    "state": a.get("operationalState")})
    return out


def sector_label(s: dict) -> str:
    radios = ", ".join(r["product"] or r["id"] for r in s["radios"]) or "no radio found"
    return f"{s['label']} · {radios}"


def sector_sub(s: dict) -> str:
    bands = ", ".join(f"n{b['band']}" + ("" if b["support"] == "full" else f" ({b['support']})") for b in s["nr_bands"])
    used = []
    if s["users"]["lte"]:
        used.append(f"LTE on it: {', '.join(x.rsplit('=', 1)[-1] for x in s['users']['lte'])}")
    if s["users"]["nr"]:
        used.append(f"NR on it: {', '.join(x.rsplit('=', 1)[-1] for x in s['users']['nr'])}")
    return " · ".join([f"NR bands {bands}" if bands else "this radio reports no NR band"] + used)


def sector_problem(s: dict, band: int | None = None) -> str | None:
    """Why a sector cannot carry NR (on a band), or None."""
    if not s["nr_bands"]:
        return "Its radio reports no NR band (SectorEquipmentFunction.nRFqBands is empty)."
    if band is not None and band not in {b["band"] for b in s["nr_bands"]}:
        have = ", ".join(f"n{b['band']}" for b in s["nr_bands"])
        return f"Its radio does not support band n{band} (it reports {have})."
    return None


def plmn_text(p: Any) -> str:
    if isinstance(p, dict):
        return f"{p.get('mcc')}-{p.get('mnc')}"
    return str(p)
