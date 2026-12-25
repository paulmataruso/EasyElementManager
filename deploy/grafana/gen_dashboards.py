#!/usr/bin/env python3
"""Generate the provisioned Grafana dashboards of EasyElementManager (stdlib only).

Run from the project root:

    python3 deploy/grafana/gen_dashboards.py

Writes deploy/grafana/dashboards/{overview,lte,nr,hardware,pm-explorer}.json
(deterministic, 2-space indent). Edit this file, not the JSON.

Metric contract: METRICS_SPEC (ericsson_pm_<counter>, ericsson_kpi, bbu_*).
PM/KPI data is sparse (one sample per 15-min ROP, timestamp = ROP end), so
every PM panel sets a 15m min interval and wraps selectors in *_over_time
over $__interval; ratios are sum(num)/sum(den) aggregated `by (cell)` first
(the `counter` label differs between counters, so raw series never match).
"""
import json
import os
import sys

OUT_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "dashboards")

DS = {"type": "prometheus", "uid": "bbu-prometheus"}
PM_INTERVAL = "15m"            # one ROP
# Grafana inserts nulls where points are missing and bridges a gap only when
# its width is strictly < spanNulls. One missing ROP = 30 min between points,
# two missing = 45 min -> 45 min bridges exactly one missing ROP.
SPAN_NULLS_MS = 45 * 60 * 1000
ROP_SECONDS = 900

# NR units are not confirmed on the node yet. Throughput = volume * 8 / time;
# with bytes and milliseconds that is kbit/s, /1000 -> Mbit/s.
NR_THP_FACTOR = "8 / 1000"

# Legend helper: strip the obvious parent RDN from `mo` into label `mo_short`.
MO_PREFIX_RE = "(?:(?:Equipment|NodeSupport|Transport|SystemFunctions)=1,)?(.+)"

DEV = 'device=~"$device"'
LTE_CELL = ('group=~"EUtranCell(FDD|TDD)"', 'cell=~"$cell"')
NR_CU = ('group="NRCellCU_GNBCUCP"', 'cell=~"NRCellCU=$nrcell"')
NR_DU = ('group="NRCellDU_GNBDU"', 'cell=~"NRCellDU=$nrcell"')
NR_NODE = ('group="GNBCUCPFunction_GNBCUCP"',)

KPI_CALCS = ["mean", "lastNotNull", "max"]


# --------------------------------------------------------------------------
# PromQL helpers
# --------------------------------------------------------------------------
def sel(metric, *matchers):
    return "%s{%s}" % (metric, ", ".join(m for m in matchers if m))


def pm(counters, *matchers):
    """Selector for one raw PM counter, or several via __name__ regex."""
    if isinstance(counters, str):
        counters = [counters]
    if len(counters) == 1:
        return sel("ericsson_pm_" + counters[0], DEV, *matchers)
    name = '__name__=~"ericsson_pm_(%s)"' % "|".join(counters)
    return sel("", name, DEV, *matchers)


def kpi(kpi_id, *matchers):
    return sel("ericsson_kpi", DEV, 'kpi="%s"' % kpi_id, *matchers)


def over(fn, selector, window="$__interval"):
    return "%s_over_time(%s[%s])" % (fn, selector, window)


def agg(op, labels, expr):
    return "%s by (%s) (%s)" % (op, labels, expr)


def short_mo(expr):
    return 'label_replace(%s, "mo_short", "$1", "mo", "%s")' % (expr, MO_PREFIX_RE)


def or_zero(expr, labels, base):
    """expr, or 0 for every series of `base` (used where 0 is meaningful)."""
    return "%s or (0 * max by (%s) (%s))" % (expr, labels, base)


def cell_kpi(kpi_id, op="avg"):
    """LTE per-cell KPI series, one per cell."""
    return agg(op, "cell", over(op, kpi(kpi_id, *LTE_CELL)))


def nsum(counters, scope, labels="cell"):
    """sum by (cell) of sum_over_time of one or more counters."""
    return agg("sum", labels, over("sum", pm(counters, *scope)))


def nper_rop(counters, scope, labels="cell"):
    """Mean value per ROP (exact per ROP at the 15m min interval)."""
    return agg("sum", labels, over("avg", pm(counters, *scope)))


def lic_users(labels):
    """Mean licensed connected users per ROP (pmLicConnectedUsersLevSum / LevSamp), node level."""
    scope = 'group="ENodeBFunction"'
    return frac(agg("sum", labels, over("sum", pm("pmLicConnectedUsersLevSum", scope))),
                agg("sum", labels, over("sum", pm("pmLicConnectedUsersLevSamp", scope))))


def pct(num, den):
    return "100 * %s / (%s > 0)" % (num, den)


def frac(num, den):
    return "(%s / (%s > 0))" % (num, den)


def diff(a, b):
    return "(%s - %s)" % (a, b)


# --------------------------------------------------------------------------
# Panel helpers
# --------------------------------------------------------------------------
def target(expr, legend="__auto", ref="A", instant=False, table=False):
    return {
        "datasource": DS,
        "editorMode": "code",
        "expr": expr,
        "format": "table" if table else "time_series",
        "instant": instant,
        "legendFormat": legend,
        "range": not instant,
        "refId": ref,
    }


def targets(*specs, instant=False, table=False):
    """specs: (expr, legend) tuples -> targets with refIds A, B, C..."""
    out = []
    for i, spec in enumerate(specs):
        expr, legend = spec if isinstance(spec, tuple) else (spec, "__auto")
        out.append(target(expr, legend, chr(ord("A") + i), instant, table))
    return out


def thresholds(*steps):
    """thresholds("green", (1, "red")) -> absolute steps."""
    base, rest = steps[0], steps[1:]
    out = [{"color": base, "value": None}]
    out += [{"color": c, "value": v} for v, c in rest]
    return {"mode": "absolute", "steps": out}


NEUTRAL = thresholds("green")


def value_map(mapping):
    """{raw: (text, color)} -> one Grafana value mapping."""
    opts = {}
    for i, (raw, (text, color)) in enumerate(mapping.items()):
        opts[str(raw)] = {"color": color, "index": i, "text": text}
    return [{"options": opts, "type": "value"}]


def bool_map(on, off, on_color="green", off_color="red"):
    return value_map({1: (on, on_color), 0: (off, off_color)})


UP_DOWN = bool_map("UP", "DOWN")
ENABLED = bool_map("ENABLED", "DISABLED")
UNLOCKED = bool_map("UNLOCKED", "LOCKED")
SEVERITY_COLORS = [
    ("critical", "red"), ("major", "orange"), ("minor", "yellow"),
    ("warning", "blue"), ("indeterminate", "purple"),
]
SEVERITY_MAP = value_map(dict(
    [(s, (s.upper(), c)) for s, c in SEVERITY_COLORS]
    + [(s.upper(), (s.upper(), c)) for s, c in SEVERITY_COLORS]))


def _base(ptype, title, desc):
    return {"type": ptype, "title": title, "description": desc, "datasource": DS}


def ts(title, desc, tgts, unit, *, min=None, max=None, decimals=None,
       legend="table", pm_data=True, fill=10):
    """Time series. legend: 'table' (mean/last/max), 'list' or 'hidden'."""
    defaults = {
        "color": {"mode": "palette-classic"},
        "custom": {
            "axisBorderShow": False,
            "axisCenteredZero": False,
            "axisColorMode": "text",
            "axisLabel": "",
            "axisPlacement": "left",
            "barAlignment": 0,
            "barWidthFactor": 0.6,
            "drawStyle": "line",
            "fillOpacity": fill,
            "gradientMode": "none",
            "hideFrom": {"legend": False, "tooltip": False, "viz": False},
            "insertNulls": False,
            "lineInterpolation": "linear",
            "lineWidth": 2,
            "pointSize": 4,
            "scaleDistribution": {"type": "linear"},
            "showPoints": "auto",
            "spanNulls": SPAN_NULLS_MS,
            "stacking": {"group": "A", "mode": "none"},
            "thresholdsStyle": {"mode": "off"},
        },
        "mappings": [],
        "thresholds": NEUTRAL,
        "unit": unit,
    }
    if min is not None:
        defaults["min"] = min
    if max is not None:
        defaults["max"] = max
    if decimals is not None:
        defaults["decimals"] = decimals
    p = _base("timeseries", title, desc)
    if pm_data:
        p["interval"] = PM_INTERVAL
    p["targets"] = tgts
    p["fieldConfig"] = {"defaults": defaults, "overrides": []}
    p["options"] = {
        "legend": {
            "calcs": KPI_CALCS if legend == "table" else [],
            "displayMode": "table" if legend == "table" else "list",
            "placement": "bottom",
            "showLegend": legend != "hidden",
        },
        "tooltip": {"hideZeros": False, "mode": "multi", "sort": "desc"},
    }
    return p


def pct_ts(title, desc, tgts, success=True, **kw):
    """Percent time series; success rates are pinned to 0..100."""
    if success:
        kw.setdefault("fill", 0)    # a filled area under ~100 % reads as a solid block
    return ts(title, desc, tgts, "percent", min=0, max=100 if success else None, **kw)


def stat(title, desc, tgts, unit="short", *, kind="plain", mappings=None,
         steps=None, decimals=None, pm_data=False, text_mode="auto"):
    """kind: 'kpi' (sparkline, neutral colour), 'status' (mapped/threshold
    colours), 'plain' (text only)."""
    if kind == "status":
        color = {"mode": "thresholds"}
    elif kind == "kpi":
        color = {"fixedColor": "blue", "mode": "fixed"}
    else:
        color = {"fixedColor": "text", "mode": "fixed"}
    defaults = {
        "color": color,
        "mappings": mappings or [],
        "thresholds": steps or NEUTRAL,
        "unit": unit,
    }
    if decimals is not None:
        defaults["decimals"] = decimals
    p = _base("stat", title, desc)
    if pm_data:
        p["interval"] = PM_INTERVAL
    p["targets"] = tgts
    p["fieldConfig"] = {"defaults": defaults, "overrides": []}
    p["options"] = {
        "colorMode": "value" if kind == "status" else "none",
        "graphMode": "area" if kind == "kpi" else "none",
        "justifyMode": "auto",
        "orientation": "auto",
        "percentChangeColorMode": "standard",
        "reduceOptions": {
            "calcs": ["lastNotNull"] if pm_data else ["last"],
            "fields": "",
            "values": False,
        },
        "showPercentChange": False,
        "textMode": text_mode,
        "wideLayout": True,
    }
    return p


def value_field(ref, n_targets):
    """Name of the value column Grafana gives a Prometheus table query."""
    return "Value" if n_targets == 1 else "Value #" + ref


def organize(columns, n_targets, exclude=()):
    """columns: [(source_field, display_name)] in display order. 'Time' and
    anything in `exclude` are hidden. Value fields may be given as '#A'."""
    def src(name):
        return value_field(name[1:], n_targets) if name.startswith("#") else name

    rename, index = {}, {}
    for i, (source, display) in enumerate(columns):
        rename[src(source)] = display
        index[src(source)] = i
    excl = {"Time": True}
    for e in exclude:
        excl[src(e)] = True
    return {"id": "organize", "options": {
        "excludeByName": excl, "includeByName": {},
        "indexByName": index, "renameByName": rename}}


def col_status(name, mappings):
    return {"matcher": {"id": "byName", "options": name}, "properties": [
        {"id": "mappings", "value": mappings},
        {"id": "custom.cellOptions", "value": {"type": "color-text"}},
    ]}


def col_threshold(name, steps):
    return {"matcher": {"id": "byName", "options": name}, "properties": [
        {"id": "color", "value": {"mode": "thresholds"}},
        {"id": "thresholds", "value": steps},
        {"id": "custom.cellOptions", "value": {"type": "color-text"}},
    ]}


def col_unit(name, unit, decimals=None):
    props = [{"id": "unit", "value": unit}]
    if decimals is not None:
        props.append({"id": "decimals", "value": decimals})
    return {"matcher": {"id": "byName", "options": name}, "properties": props}


def table(title, desc, tgts, columns, *, exclude=(), overrides=(), sort_by=None):
    """Instant table queries merged into one table (rows merge on the label
    columns all queries share), then organized/renamed."""
    n = len(tgts)
    trans = []
    if n > 1:
        trans.append({"id": "merge", "options": {}})
    trans.append(organize(columns, n, exclude))
    p = _base("table", title, desc)
    p["targets"] = tgts
    p["transformations"] = trans
    p["fieldConfig"] = {
        "defaults": {
            "color": {"mode": "thresholds"},
            "custom": {
                "align": "auto",
                "cellOptions": {"type": "auto"},
                "filterable": True,
                "inspect": False,
            },
            "mappings": [],
            "thresholds": NEUTRAL,
        },
        "overrides": list(overrides),
    }
    p["options"] = {
        "cellHeight": "sm",
        "footer": {"countRows": False, "fields": "", "reducer": ["sum"], "show": False},
        "showHeader": True,
        "sortBy": [{"desc": d, "displayName": c} for c, d in (sort_by or [])],
    }
    return p


def bargauge(title, desc, tgts, unit="short"):
    p = _base("bargauge", title, desc)
    p["targets"] = tgts
    p["fieldConfig"] = {
        "defaults": {
            "color": {"mode": "palette-classic"},
            "mappings": [],
            "min": 0,
            "thresholds": NEUTRAL,
            "unit": unit,
        },
        "overrides": [],
    }
    p["options"] = {
        "displayMode": "basic",
        "legend": {"calcs": [], "displayMode": "list", "placement": "bottom", "showLegend": False},
        "maxVizHeight": 36,
        "minVizHeight": 16,
        "minVizWidth": 8,
        "namePlacement": "top",
        "orientation": "horizontal",
        "reduceOptions": {"calcs": ["lastNotNull"], "fields": "", "values": False},
        "showUnfilled": True,
        "sizing": "manual",
        "text": {"titleSize": 13, "valueSize": 16},
        "valueMode": "text",
    }
    return p


def text(title, desc, content):
    return {"type": "text", "title": title, "description": desc, "options": {
        "code": {"language": "plaintext", "showLineNumbers": False, "showMiniMap": False},
        "content": content, "mode": "markdown"}}


# --------------------------------------------------------------------------
# Variables
# --------------------------------------------------------------------------
ALL_CURRENT = {"selected": True, "text": ["All"], "value": ["$__all"]}


def query_var(name, label, query, *, multi=False, include_all=False,
              all_value=None, regex="", hide=0, qry_type=5):
    v = {
        "current": ALL_CURRENT if include_all else {},
        "datasource": DS,
        "definition": query,
        "hide": hide,
        "includeAll": include_all,
        "label": label,
        "multi": multi,
        "name": name,
        "options": [],
        "query": {"qryType": qry_type, "query": query,
                  "refId": "PrometheusVariableQueryEditor-VariableQuery"},
        "refresh": 2,
        "regex": regex,
        "skipUrlSync": False,
        "sort": 1,
        "type": "query",
    }
    if include_all and all_value is not None:
        v["allValue"] = all_value
    return v


def device_var(multi):
    # query_result() renders `name{l1="v1",l2="v2"} value ts` (labels sorted,
    # joined with "," and NO space in Grafana 11.6), so don't rely on ", ".
    return query_var(
        "device", "Device", "query_result(bbu_device_up)",
        multi=multi, include_all=multi, all_value=".*" if multi else None,
        regex='/device="(?<value>[^"]+)".*?device_name="(?<text>[^"]+)"/',
        qry_type=3)


# --------------------------------------------------------------------------
# Dashboard builder with programmatic grid layout
# --------------------------------------------------------------------------
class Board:
    def __init__(self, uid, title, desc):
        self.uid, self.title, self.desc = uid, title, desc
        self.panels = []
        self.variables = []
        self._id = 0
        self._x = self._y = self._line_h = 0
        self._row = None          # open collapsed row collecting children

    def _next_id(self):
        self._id += 1
        return self._id

    def newline(self):
        if self._x:
            self._y += self._line_h
        self._x = self._line_h = 0

    def add(self, panel, w=12, h=8):
        if self._x + w > 24:
            self.newline()
        panel = dict(panel)
        panel["id"] = self._next_id()
        panel["gridPos"] = {"h": h, "w": w, "x": self._x, "y": self._y}
        self._x += w
        self._line_h = max(self._line_h, h)
        (self._row["panels"] if self._row else self.panels).append(panel)
        return panel

    def line(self, panels_widths, h=8):
        """Add [(panel, w), ...] then start a new line."""
        self.newline()
        for panel, w in panels_widths:
            self.add(panel, w, h)
        self.newline()

    def row(self, title, desc, collapsed=True):
        self._close_row()
        self.newline()
        r = {"collapsed": collapsed, "description": desc,
             "gridPos": {"h": 1, "w": 24, "x": 0, "y": self._y},
             "id": self._next_id(), "panels": [], "title": title, "type": "row"}
        self.panels.append(r)
        self._y += 1
        self._row = r if collapsed else None
        self._row_y = r["gridPos"]["y"]

    def _close_row(self):
        if self._row is not None:
            # a collapsed row occupies one grid unit; children keep their
            # relative positions below it for when it is expanded
            self.newline()
            self._y = self._row_y + 1
            self._row = None

    def to_json(self):
        self._close_row()
        return {
            "annotations": {"list": [{
                "builtIn": 1,
                "datasource": {"type": "grafana", "uid": "-- Grafana --"},
                "enable": True, "hide": True,
                "iconColor": "rgba(0, 211, 255, 1)",
                "name": "Annotations & Alerts", "type": "dashboard"}]},
            "description": self.desc,
            "editable": True,
            "fiscalYearStartMonth": 0,
            "graphTooltip": 1,
            "links": [{
                "asDropdown": False, "icon": "external link", "includeVars": True,
                "keepTime": True, "tags": ["bbu"], "targetBlank": False,
                "title": "EasyElementManager dashboards", "tooltip": "", "type": "dashboards", "url": ""}],
            "panels": self.panels,
            "refresh": "1m",
            "schemaVersion": 41,
            "tags": ["bbu"],
            "templating": {"list": self.variables},
            "time": {"from": "now-24h", "to": "now"},
            "timepicker": {},
            "timezone": "browser",
            "title": self.title,
            "uid": self.uid,
            "version": 1,
            "weekStart": "",
        }


# --------------------------------------------------------------------------
# 1. Overview
# --------------------------------------------------------------------------
def overview():
    b = Board("bbu-overview", "EasyElementManager overview",
              "Live status, inventory, alarms and headline KPIs of the managed BBUs.")
    b.variables = [device_var(multi=True)]
    by_dev = "device_name"

    def live(metric, op="max"):
        return targets((agg(op, by_dev, sel(metric, DEV)), "{{device_name}}"), instant=True)

    b.row("Status", "Connectivity, data freshness and active alarms.", collapsed=False)
    b.line([
        (stat("Device", "bbu_device_up: the app can reach the node.",
              live("bbu_device_up"), kind="status", mappings=UP_DOWN,
              steps=thresholds("red", (1, "green"))), 3),
        (stat("NETCONF", "bbu_netconf_up: NETCONF session to the node.",
              live("bbu_netconf_up"), kind="status", mappings=UP_DOWN,
              steps=thresholds("red", (1, "green"))), 3),
        (stat("Notifications", "bbu_notifications_up: NETCONF notification subscription.",
              live("bbu_notifications_up"), kind="status", mappings=UP_DOWN,
              steps=thresholds("red", (1, "green"))), 4),
        (stat("PM collector", "bbu_pm_collector_ok: last PM (ROP) collection succeeded.",
              live("bbu_pm_collector_ok"), kind="status",
              mappings=bool_map("OK", "FAILING"), steps=thresholds("red", (1, "green"))), 4),
        (stat("MOs", "bbu_mo_count: managed objects in the app's index of the node.",
              live("bbu_mo_count"), "short"), 3),
        (stat("Index age", "bbu_index_age_seconds: time since the MO index was refreshed.",
              live("bbu_index_age_seconds"), "s"), 3),
        (stat("Last ROP age",
              "time() - bbu_pm_last_rop_timestamp_seconds: age of the newest stored 15-min "
              "ROP (end time). Up to ~50 min is normal (ROPs arrive 5-35 min late); "
              "orange above 1 h, red above 2 h.",
              targets((agg("max", by_dev, "time() - " + sel("bbu_pm_last_rop_timestamp_seconds", DEV)),
                       "{{device_name}}"), instant=True),
              "s", kind="status", steps=thresholds("green", (3600, "orange"), (7200, "red"))), 4),
    ], h=4)
    sev_panels = []
    for i, (sev, color) in enumerate(SEVERITY_COLORS):
        sev_panels.append((stat(
            "%s alarms" % sev.capitalize(),
            "bbu_alarms_active{severity=\"%s\"}: active %s alarms." % (sev, sev),
            targets((agg("sum", by_dev, sel("bbu_alarms_active", DEV, 'severity="%s"' % sev)),
                     "{{device_name}}"), instant=True),
            "short", kind="status", decimals=0,
            steps=thresholds("green", (1, color))), 5 if i < 4 else 4))
    b.line(sev_panels, h=4)

    b.row("KPIs", "Latest ROP value per device with 15-min sparkline (from ericsson_kpi).",
          collapsed=False)

    def kpi_stat(title, desc, kpi_id, op, unit):
        expr = agg(op, by_dev, over("avg", kpi(kpi_id)))
        return (stat(title, desc, targets((expr, "{{device_name}}")), unit,
                     kind="kpi", pm_data=True), 6)

    b.line([
        kpi_stat("Accessibility", "accessibility (%), mean of the device's cells.", "accessibility", "avg", "percent"),
        kpi_stat("E-RAB drop", "erab_drop (%), mean of the device's cells.", "erab_drop", "avg", "percent"),
        kpi_stat("DL UE throughput", "dl_ue_thp (Mbit/s), mean of the device's cells.", "dl_ue_thp", "avg", "Mbits"),
        kpi_stat("UL UE throughput", "ul_ue_thp (Mbit/s), mean of the device's cells.", "ul_ue_thp", "avg", "Mbits"),
    ], h=5)
    b.line([
        kpi_stat("DL volume / ROP", "dl_vol (MB per 15-min ROP), sum of the device's cells.", "dl_vol", "sum", "decmbytes"),
        (stat("Connected users",
              "Mean RRC-connected UEs per ROP, node level: conn_users (pmRrcConnBrEnbLevSum/Samp), or the "
              "licensed connected-users level (pmLicConnectedUsersLevSum/Samp) when the node does not step "
              "the BrEnb counters.",
              targets(("%s or %s" % (agg("sum", by_dev, over("avg", kpi("conn_users"))), lic_users(by_dev)),
                       "{{device_name}}")),
              "short", kind="kpi", pm_data=True), 6),
        kpi_stat("Cell availability", "cell_avail (%), mean of the device's cells.", "cell_avail", "avg", "percent"),
        kpi_stat("Power", "power (W, ConsumedEnergyMeasurement), sum per device.", "power", "sum", "watt"),
    ], h=5)

    b.row("Inventory", "Devices, active alarms and cells (live state).", collapsed=False)
    dd = "device, device_name"
    up_base = sel("bbu_device_up", DEV)
    b.line([(table(
        "Devices", "One row per managed BBU: identity, reachability, alarm and cell counts.",
        targets(
            agg("max", dd + ", product, sw, release", sel("bbu_info", DEV)),
            agg("max", dd, up_base),
            agg("sum", dd, sel("bbu_alarms_active", DEV)),
            or_zero(agg("count", dd, sel("bbu_cell_info", DEV)), dd, up_base),
            or_zero(agg("sum", dd, sel("bbu_cell_admin_unlocked", DEV)), dd, up_base),
            or_zero(agg("sum", dd, sel("bbu_cell_operational_enabled", DEV)), dd, up_base),
            instant=True, table=True),
        [("device_name", "Name"), ("device", "Device ID"), ("product", "Product"),
         ("sw", "Software"), ("release", "Release"), ("#B", "Status"),
         ("#C", "Active alarms"), ("#D", "Cells"), ("#E", "Cells unlocked"),
         ("#F", "Cells enabled")],
        exclude=["#A"],
        overrides=[col_status("Status", UP_DOWN),
                   col_threshold("Active alarms", thresholds("green", (1, "red")))],
        sort_by=[("Name", False)]), 24)], h=5)

    alarm_labels = "device_name, severity, specific_problem, source, event_type, alarm_id"
    b.line([(table(
        "Active alarms", "bbu_alarm with the time of its last event (bbu_alarm_last_event_timestamp_seconds).",
        targets(
            agg("max", alarm_labels, sel("bbu_alarm", DEV)),
            "1000 * " + agg("max", alarm_labels, sel("bbu_alarm_last_event_timestamp_seconds", DEV)),
            instant=True, table=True),
        [("#B", "Last event"), ("severity", "Severity"), ("specific_problem", "Specific problem"),
         ("source", "Source"), ("event_type", "Event type"), ("device_name", "Device"),
         ("alarm_id", "Alarm ID")],
        exclude=["#A"],
        overrides=[col_unit("Last event", "dateTimeAsIso"),
                   col_status("Severity", SEVERITY_MAP)],
        sort_by=[("Last event", True)]), 24)], h=6)

    cl = dd + ", cell"
    b.line([(table(
        "Cells", "bbu_cell_info merged with administrative and operational state.",
        targets(
            agg("max", cl + ", rat, cell_type, label, cell_id, earfcn, bandwidth", sel("bbu_cell_info", DEV)),
            agg("max", cl, sel("bbu_cell_admin_unlocked", DEV)),
            agg("max", cl, sel("bbu_cell_operational_enabled", DEV)),
            instant=True, table=True),
        [("device_name", "Device"), ("cell", "Cell"), ("label", "Label"), ("rat", "RAT"),
         ("cell_type", "Type"), ("cell_id", "Cell ID"), ("earfcn", "(E)ARFCN"),
         ("bandwidth", "Bandwidth (kHz)"), ("#B", "Admin state"), ("#C", "Operational state")],
        exclude=["#A", "device"],
        overrides=[col_status("Admin state", UNLOCKED),
                   col_status("Operational state", ENABLED)],
        sort_by=[("Cell", False)]), 24)], h=6)

    return b


# --------------------------------------------------------------------------
# 2. LTE cell KPIs
# --------------------------------------------------------------------------
def lte():
    b = Board("bbu-lte", "LTE cell KPIs",
              "Per-cell LTE KPIs (ericsson_kpi) and raw counters, one point per 15-min ROP.")
    b.variables = [
        device_var(multi=False),
        query_var("cell", "Cell", 'label_values(bbu_cell_info{device=~"$device", rat="LTE"}, cell)',
                  multi=True, include_all=True, all_value=".*"),
    ]
    C = "{{cell}}"

    def kpi_ts(title, desc, kpi_id, unit, success=None, **kw):
        tg = targets((cell_kpi(kpi_id), C))
        if unit == "percent":
            return pct_ts(title, desc, tg, success=bool(success), **kw)
        return ts(title, desc, tg, unit, **kw)

    b.row("Accessibility", "Setup success rates per cell.", collapsed=False)
    b.line([
        (kpi_ts("RRC setup success rate", "rrc_sr: RRC connection establishment success (%).", "rrc_sr", "percent", True), 8),
        (kpi_ts("S1 signalling setup success rate", "s1_sr: S1 signalling connection establishment success (%).", "s1_sr", "percent", True), 8),
        (kpi_ts("E-RAB setup success rate", "erab_sr: initial E-RAB establishment success (%).", "erab_sr", "percent", True), 8),
    ])
    b.line([
        (kpi_ts("Added E-RAB setup success rate", "erab_add_sr: additional E-RAB establishment success (%).", "erab_add_sr", "percent", True), 12),
        (kpi_ts("Accessibility", "accessibility: combined RRC x S1 x E-RAB setup success (%).", "accessibility", "percent", True), 12),
    ])

    b.row("Retainability", "Abnormal release rates per cell.")
    b.line([
        (kpi_ts("E-RAB drop rate", "erab_drop: abnormally released E-RABs (%).", "erab_drop", "percent", False), 12),
        (kpi_ts("UE context drop rate", "ue_ctx_drop: abnormally released UE contexts (%).", "ue_ctx_drop", "percent", False), 12),
    ])

    b.row("Availability", "Cell availability and downtime.")
    b.line([
        (kpi_ts("Cell availability", "cell_avail: share of the ROP the cell was available (%).", "cell_avail", "percent", True), 12),
        (ts("Cell downtime per ROP",
            "pmCellDowntimeAuto / pmCellDowntimeMan: seconds of downtime per 15-min ROP "
            "(mean per ROP when zoomed out).",
            targets((nper_rop("pmCellDowntimeAuto", LTE_CELL), C + " · auto"),
                    (nper_rop("pmCellDowntimeMan", LTE_CELL), C + " · manual")),
            "s", min=0), 12),
    ])

    b.row("Integrity", "User throughput, volumes, latency and loss per cell.")
    b.line([
        (kpi_ts("DL UE throughput", "dl_ue_thp: mean downlink UE throughput (Mbit/s).", "dl_ue_thp", "Mbits", min=0), 12),
        (kpi_ts("UL UE throughput", "ul_ue_thp: mean uplink UE throughput (Mbit/s).", "ul_ue_thp", "Mbits", min=0), 12),
    ])
    b.line([
        (kpi_ts("DL volume per ROP", "dl_vol: downlink PDCP volume per 15-min ROP (MB).", "dl_vol", "decmbytes", min=0), 12),
        (kpi_ts("UL volume per ROP", "ul_vol: uplink PDCP volume per 15-min ROP (MB).", "ul_vol", "decmbytes", min=0), 12),
    ])
    b.line([
        (kpi_ts("DL latency", "dl_latency: mean downlink PDCP latency (ms).", "dl_latency", "ms", min=0), 12),
        (kpi_ts("UL packet loss", "ul_loss: uplink PDCP packet loss (%).", "ul_loss", "percent", False), 12),
    ])

    b.row("Mobility", "Handover and EN-DC success rates per cell.")
    b.line([
        (kpi_ts("Intra-frequency HO success rate", "ho_intra_sr: intra-frequency handover execution success (%).", "ho_intra_sr", "percent", True), 8),
        (kpi_ts("Inter-frequency HO success rate", "ho_inter_sr: inter-frequency handover execution success (%).", "ho_inter_sr", "percent", True), 8),
        (kpi_ts("EN-DC setup success rate", "endc_sr: EN-DC (NR leg) setup success (%).", "endc_sr", "percent", True), 8),
    ])

    b.row("Users & load", "Node-level users and PRB usage (not per cell).")
    node = lambda op, k: agg(op, "mo", over(op, kpi(k)))
    lic = 'group="ENodeBFunction"'
    b.line([
        (ts("Connected users (node level)",
            "RRC-connected UEs of ENodeBFunction=1 per ROP: conn_users / conn_users_max "
            "(pmRrcConnBrEnb*) and the licensed connected-users level (pmLicConnectedUsersLevSum/Samp, "
            "pmLicConnectedUsersMax), which this node steps when the BrEnb counters stay 0. "
            "Node-level, not filtered by the cell selection.",
            targets((node("avg", "conn_users"), "{{mo}} · mean"),
                    (node("max", "conn_users_max"), "{{mo}} · max"),
                    (lic_users("mo"), "{{mo}} · licensed mean"),
                    (agg("max", "mo", over("max", pm("pmLicConnectedUsersMax", lic))), "{{mo}} · licensed max")),
            "short", min=0), 12),
        (ts("PRB usage (node level)",
            "dl_prb / ul_prb: mean used PRBs per BbProcessingResource. Node-level, not "
            "filtered by the cell selection.",
            targets((node("avg", "dl_prb"), "{{mo}} · DL"),
                    (node("avg", "ul_prb"), "{{mo}} · UL")),
            "suffix: PRB", min=0), 12),
    ])

    b.row("Traffic counters", "Raw attempt/success counters per ROP.")
    b.line([
        (ts("RRC attempts / successes per ROP",
            "pmRrcConnEstabAtt / pmRrcConnEstabSucc per 15-min ROP (mean per ROP when zoomed out).",
            targets((nper_rop("pmRrcConnEstabAtt", LTE_CELL), C + " · attempts"),
                    (nper_rop("pmRrcConnEstabSucc", LTE_CELL), C + " · successes")),
            "short", min=0), 12),
        (ts("E-RAB attempts / successes per ROP",
            "pmErabEstabAttInit / pmErabEstabSuccInit per 15-min ROP (mean per ROP when zoomed out).",
            targets((nper_rop("pmErabEstabAttInit", LTE_CELL), C + " · attempts"),
                    (nper_rop("pmErabEstabSuccInit", LTE_CELL), C + " · successes")),
            "short", min=0), 12),
    ])
    return b


# --------------------------------------------------------------------------
# 3. NR cell KPIs (raw counters; empty until a gNodeB is configured)
# --------------------------------------------------------------------------
def nr():
    b = Board("bbu-nr", "NR cell KPIs",
              "Per-cell NR KPIs computed from raw GNBDU/GNBCUCP PM counters.")
    # $nrcell: value = cell id X, text = NRCellDU=X; DU panels filter
    # cell=~"NRCellDU=$nrcell", CU panels cell=~"NRCellCU=$nrcell".
    # Multi -> NRCellDU=(X|Y); All -> NRCellDU=.* (both full-anchored regexes).
    b.variables = [
        device_var(multi=False),
        query_var("nrcell", "NR cell", 'label_values(ericsson_pm_pmMacVolDl{device=~"$device"}, cell)',
                  multi=True, include_all=True, all_value=".*",
                  regex="/(?<text>NRCellDU=(?<value>.+))/"),
    ]
    C = "{{cell}}"
    b.add(text("About these panels", "Why the NR panels may be empty.",
               "**NR panels fill once a gNodeB (GNBDUFunction / GNBCUCPFunction) is configured** "
               "on the node and its first 15-min ROP has been collected; until then they show "
               "*No data*. KPIs are computed here from raw counters (`NRCellDU_GNBDU`, "
               "`NRCellCU_GNBCUCP`, `GNBCUCPFunction_GNBCUCP`). NR byte/time units are not yet "
               "confirmed on this node, so panels marked *(relative)* are for trends only."),
          24, 4)

    rrc_den = diff(nsum("pmRrcConnEstabAtt", NR_CU), nsum("pmRrcConnEstabAttReatt", NR_CU))
    rrc = (nsum("pmRrcConnEstabSucc", NR_CU), rrc_den)
    ng = (nsum("pmNgSigConnEstabSucc", NR_CU), nsum("pmNgSigConnEstabAtt", NR_CU))
    drb = (nsum("pmDrbEstabSucc5qi", NR_CU), nsum("pmDrbEstabAtt5qi", NR_CU))
    uectx = (nsum("pmUeCtxtEstabSucc", NR_CU), nsum("pmUeCtxtEstabAtt", NR_CU))

    b.row("Accessibility", "Setup success rates per NR cell (NRCellCU counters).", collapsed=False)
    b.line([
        (pct_ts("RRC setup success rate",
                "pmRrcConnEstabSucc / (pmRrcConnEstabAtt - pmRrcConnEstabAttReatt) (%).",
                targets((pct(*rrc), C))), 8),
        (pct_ts("NG signalling setup success rate", "pmNgSigConnEstabSucc / pmNgSigConnEstabAtt (%).",
                targets((pct(*ng), C))), 8),
        (pct_ts("DRB setup success rate", "pmDrbEstabSucc5qi / pmDrbEstabAtt5qi, all 5QIs (%).",
                targets((pct(*drb), C))), 8),
    ])
    b.line([
        (pct_ts("UE context setup success rate", "pmUeCtxtEstabSucc / pmUeCtxtEstabAtt (%).",
                targets((pct(*uectx), C))), 12),
        (pct_ts("Accessibility", "RRC x NG signalling x DRB setup success rate (%).",
                targets(("100 * %s * %s * %s" % (frac(*rrc), frac(*ng), frac(*drb)), C))), 12),
    ])

    b.row("Retainability", "Abnormal release rates per NR cell (NRCellCU counters).")
    b.line([
        (pct_ts("DRB drop rate",
                "(pmDrbRelAbnormalGnbAct5qi + pmDrbRelAbnormalAmfAct5qi) / (pmDrbRelNormal5qi + "
                "pmDrbRelAbnormalGnb5qi + pmDrbRelAbnormalAmf5qi) (%).",
                targets((pct(nsum(["pmDrbRelAbnormalGnbAct5qi", "pmDrbRelAbnormalAmfAct5qi"], NR_CU),
                             nsum(["pmDrbRelNormal5qi", "pmDrbRelAbnormalGnb5qi", "pmDrbRelAbnormalAmf5qi"], NR_CU)),
                         C)), success=False), 12),
        (pct_ts("UE context drop rate",
                "(pmUeCtxtRelAbnormalGnb + pmUeCtxtRelAbnormalAmf) / (pmUeCtxtRelNormal + "
                "pmUeCtxtRelAbnormalGnb + pmUeCtxtRelAbnormalAmf) (%).",
                targets((pct(nsum(["pmUeCtxtRelAbnormalGnb", "pmUeCtxtRelAbnormalAmf"], NR_CU),
                             nsum(["pmUeCtxtRelNormal", "pmUeCtxtRelAbnormalGnb", "pmUeCtxtRelAbnormalAmf"], NR_CU)),
                         C)), success=False), 12),
    ])

    b.row("Availability", "NR cell availability from DU downtime counters.")
    downtime = nsum(["pmCellDowntimeAuto", "pmCellDowntimeMan"], NR_DU)
    rops = agg("sum", "cell", over("count", pm("pmCellDowntimeAuto", *NR_DU)))
    b.line([
        (pct_ts("Cell availability",
                "100 x (1 - (pmCellDowntimeAuto + pmCellDowntimeMan) / (900 s x ROPs)), NRCellDU (%).",
                targets(("clamp(100 * (1 - %s / (%d * %s)), 0, 100)" % (downtime, ROP_SECONDS, rops), C))), 12),
        (ts("Cell downtime per ROP",
            "pmCellDowntimeAuto / pmCellDowntimeMan (NRCellDU): seconds of downtime per 15-min ROP.",
            targets((nper_rop("pmCellDowntimeAuto", NR_DU), C + " · auto"),
                    (nper_rop("pmCellDowntimeMan", NR_DU), C + " · manual")),
            "s", min=0), 12),
    ])

    b.row("Integrity", "MAC throughput and volume per NR cell (NRCellDU counters).")
    dl_thp = "%s * %s / (%s > 0)" % (
        NR_THP_FACTOR,
        diff(nsum("pmMacVolDlDrb", NR_DU), nsum("pmMacVolDlDrbLastSlot", NR_DU)),
        nsum("pmMacTimeDlDrb", NR_DU))
    ul_thp = "%s * %s / (%s > 0)" % (
        NR_THP_FACTOR, nsum("pmMacVolUlResUe", NR_DU), nsum("pmMacTimeUlResUe", NR_DU))
    b.line([
        (ts("DL UE throughput (relative)",
            "(pmMacVolDlDrb - pmMacVolDlDrbLastSlot) x 8 / pmMacTimeDlDrb / 1000. Assumes bytes and "
            "ms (-> Mbit/s); units not yet confirmed, compare trends only.",
            targets((dl_thp, C)), "Mbits", min=0), 12),
        (ts("UL UE throughput (relative)",
            "pmMacVolUlResUe x 8 / pmMacTimeUlResUe / 1000. Assumes bytes and ms (-> Mbit/s); "
            "units not yet confirmed, compare trends only.",
            targets((ul_thp, C)), "Mbits", min=0), 12),
    ])
    b.line([
        (ts("DL MAC volume per ROP", "pmMacVolDl per 15-min ROP (assumed bytes).",
            targets((nper_rop("pmMacVolDl", NR_DU), C)), "decbytes", min=0), 12),
        (ts("UL MAC volume per ROP", "pmMacVolUl per 15-min ROP (assumed bytes).",
            targets((nper_rop("pmMacVolUl", NR_DU), C)), "decbytes", min=0), 12),
    ])

    b.row("Mobility", "Handover and EN-DC success rates per NR cell (NRCellCU counters).")
    ho = lambda kind: pct(nsum("pmHoExeSuccOut" + kind, NR_CU), nsum("pmHoExeAttOut" + kind, NR_CU))
    b.line([
        (pct_ts("Intra-gNB HO success rate", "pmHoExeSuccOutIntraGnb / pmHoExeAttOutIntraGnb (%).",
                targets((ho("IntraGnb"), C))), 8),
        (pct_ts("Inter-gNB HO success rate", "pmHoExeSuccOutInterGnb / pmHoExeAttOutInterGnb (%).",
                targets((ho("InterGnb"), C))), 8),
        (pct_ts("NR to LTE HO success rate", "pmHoExeSuccOutEutran / pmHoExeAttOutEutran (%).",
                targets((ho("Eutran"), C))), 8),
    ])
    b.line([
        (pct_ts("EN-DC setup success rate", "pmEndcSetupUeSucc / pmEndcSetupUeAtt (%).",
                targets((pct(nsum("pmEndcSetupUeSucc", NR_CU), nsum("pmEndcSetupUeAtt", NR_CU)), C))), 24),
    ])

    b.row("Users & load", "Active UEs per DU cell and node-level RRC connections.")

    def mean_max(prefix, scope, labels="cell", legend=C):
        mean = "%s / (%s > 0)" % (nsum(prefix + "Sum", scope, labels), nsum(prefix + "Samp", scope, labels))
        mx = agg("max", labels, over("max", pm(prefix + "Max", *scope)))
        return targets((mean, legend + " · mean"), (mx, legend + " · max"))

    lvl = lambda kind: "%s / (%s > 0)" % (nsum("pmRrcConnLevelSum" + kind, NR_NODE, "mo"),
                                           nsum("pmRrcConnLevelSamp", NR_NODE, "mo"))
    lvl_max = lambda kind: agg("max", "mo", over("max", pm("pmRrcConnLevelMax" + kind, *NR_NODE)))
    b.line([
        (ts("Active UEs DL", "pmActiveUeDlSum / pmActiveUeDlSamp (mean) and pmActiveUeDlMax per DU cell.",
            mean_max("pmActiveUeDl", NR_DU), "short", min=0), 12),
        (ts("Active UEs UL", "pmActiveUeUlSum / pmActiveUeUlSamp (mean) and pmActiveUeUlMax per DU cell.",
            mean_max("pmActiveUeUl", NR_DU), "short", min=0), 12),
    ])
    b.line([
        (ts("UE contexts allocated", "pmUeCtxtAllocatedSum / Samp (mean) and pmUeCtxtAllocatedMax per DU cell.",
            mean_max("pmUeCtxtAllocated", NR_DU), "short", min=0), 12),
        (ts("RRC connected users (node level)",
            "GNBCUCPFunction=1: pmRrcConnLevelSumSa|EnDc / pmRrcConnLevelSamp (mean) and "
            "pmRrcConnLevelMaxSa|EnDc. Node-level, not filtered by the cell selection.",
            targets((lvl("Sa"), "SA · mean"), (lvl("EnDc"), "EN-DC · mean"),
                    (lvl_max("Sa"), "SA · max"), (lvl_max("EnDc"), "EN-DC · max")),
            "short", min=0), 12),
    ])

    b.row("Traffic counters", "Raw NR counters per ROP.")
    b.line([
        (ts("RRC attempts / successes per ROP", "pmRrcConnEstabAtt / pmRrcConnEstabSucc (NRCellCU) per 15-min ROP.",
            targets((nper_rop("pmRrcConnEstabAtt", NR_CU), C + " · attempts"),
                    (nper_rop("pmRrcConnEstabSucc", NR_CU), C + " · successes")),
            "short", min=0), 12),
        (ts("DRB attempts / successes per ROP", "pmDrbEstabAtt5qi / pmDrbEstabSucc5qi (NRCellCU) per 15-min ROP.",
            targets((nper_rop("pmDrbEstabAtt5qi", NR_CU), C + " · attempts"),
                    (nper_rop("pmDrbEstabSucc5qi", NR_CU), C + " · successes")),
            "short", min=0), 12),
    ])
    b.line([
        (ts("HARQ failures per ROP", "pmMacHarqDlFail / pmMacHarqUlFail (NRCellDU) per 15-min ROP.",
            targets((nper_rop("pmMacHarqDlFail", NR_DU), C + " · DL"),
                    (nper_rop("pmMacHarqUlFail", NR_DU), C + " · UL")),
            "short", min=0), 12),
        (ts("RB-symbols available per ROP", "pmMacRBSymAvailDl / pmMacRBSymAvailUl (NRCellDU) per 15-min ROP.",
            targets((nper_rop("pmMacRBSymAvailDl", NR_DU), C + " · DL"),
                    (nper_rop("pmMacRBSymAvailUl", NR_DU), C + " · UL")),
            "short", min=0), 12),
    ])
    return b


# --------------------------------------------------------------------------
# 4. Hardware & power
# --------------------------------------------------------------------------
def hardware():
    b = Board("bbu-hardware", "Hardware & power",
              "FRUs, power, climate, SFP optics, RI/transport links, sync and Ethernet ports.")
    b.variables = [device_var(multi=False)]
    M = "{{mo_short}}"

    def per_mo(counter, group=None, op="avg", fn="avg"):
        scope = ('group="%s"' % group,) if group else ()
        return agg(op, "mo", over(fn, pm(counter, *scope)))

    def multi(counters, group, op="avg"):
        return agg(op, "mo, counter", over("avg", pm(counters, 'group="%s"' % group)))

    b.row("Inventory", "Field replaceable units.", collapsed=False)
    b.line([(table(
        "Field replaceable units", "bbu_fru_info merged with bbu_fru_operational_enabled.",
        targets(
            agg("max", "fru, product, product_number, revision, serial", sel("bbu_fru_info", DEV)),
            agg("max", "fru", sel("bbu_fru_operational_enabled", DEV)),
            instant=True, table=True),
        [("fru", "FRU"), ("product", "Product"), ("product_number", "Product number"),
         ("revision", "Revision"), ("serial", "Serial"), ("#B", "Operational state")],
        exclude=["#A"],
        overrides=[col_status("Operational state", ENABLED)],
        sort_by=[("FRU", False)]), 24)], h=9)

    b.row("Power", "Power consumption, voltage and power failures (PM).")
    b.line([
        (ts("Power consumption",
            "pmPowerConsumption (mean W per ROP) and pmConsumedEnergy x 4 (Wh per 15-min ROP -> W).",
            targets((short_mo(per_mo("pmPowerConsumption")), M + " · pmPowerConsumption"),
                    (short_mo("4 * " + per_mo("pmConsumedEnergy", op="sum")), M + " · pmConsumedEnergy x 4")),
            "watt", min=0), 8),
        (ts("Supply voltage", "pmVoltage of each EnergyMeter (V).",
            targets((short_mo(per_mo("pmVoltage", "EnergyMeter")), M)), "volt", legend="list"), 8),
        (ts("FRU power failures per ROP", "pmPowerFailure per FieldReplaceableUnit per 15-min ROP.",
            targets((short_mo(per_mo("pmPowerFailure", "FieldReplaceableUnit", op="sum")), M)),
            "short", min=0, legend="list"), 8),
    ])

    b.row("Climate", "Cabinet temperature, fans and unit temperature level.")
    b.line([
        (ts("Cabinet temperature",
            "Live bbu_cabinet_temperature_celsius and PM pmCabinetTemperature - 1000 (degC).",
            [target(short_mo(agg("avg", "mo", sel("bbu_cabinet_temperature_celsius", DEV))), M + " · live", "A"),
             target(short_mo(per_mo("pmCabinetTemperature", "Climate") + " - 1000"), M + " · PM", "B")],
            "celsius"), 12),
        (ts("Cabinet fan speed", "pmCabinetFanSpeed (% of max speed).",
            targets((short_mo(per_mo("pmCabinetFanSpeed", "Climate")), M)),
            "percent", min=0, max=100, legend="list"), 12),
    ])
    b.line([
        (ts("Support unit fan speed", "pmFanSpeed per SupportUnit (raw value, unit per node model).",
            targets((short_mo(per_mo("pmFanSpeed", "SupportUnit")), M)), "short", min=0, legend="list"), 12),
        (ts("Unit temperature level",
            "pmUnitTemperatureLevel per FieldReplaceableUnit (level code; max per interval).",
            targets((short_mo(per_mo("pmUnitTemperatureLevel", "FieldReplaceableUnit", op="max", fn="max")), M)),
            "short", min=0, decimals=0, legend="list"), 12),
    ])

    b.row("SFP optics", "SFP module and channel readings; empty slots (raw 0) are filtered out.")

    def sfp(counter, group, offset, divisor):
        expr = "(%s > 0)" % per_mo(counter, group)
        if offset:
            expr = "(%s - %d)" % (expr, offset)
        if divisor != 1:
            expr = "%s / %d" % (expr, divisor)
        return targets((short_mo(expr), M))

    b.line([
        (ts("SFP temperature", "pmSfpTemperature: (value - 1000) / 10 degC.",
            sfp("pmSfpTemperature", "SfpModule", 1000, 10), "celsius", legend="list"), 12),
        (ts("SFP voltage", "pmSfpVoltage: value / 10000 V.",
            sfp("pmSfpVoltage", "SfpModule", 0, 10000), "volt", legend="list"), 12),
    ])
    b.line([
        (ts("SFP RX power", "pmChannelRxPower: (value - 3000) / 100 dBm.",
            sfp("pmChannelRxPower", "SfpChannel", 3000, 100), "dBm", legend="list"), 8),
        (ts("SFP TX power", "pmChannelTxPower: (value - 3000) / 100 dBm.",
            sfp("pmChannelTxPower", "SfpChannel", 3000, 100), "dBm", legend="list"), 8),
        (ts("SFP TX bias", "pmChannelTxBias: value / 100 mA.",
            sfp("pmChannelTxBias", "SfpChannel", 0, 100), "mamp", min=0, legend="list"), 8),
    ])

    b.row("RI links", "CPRI/radio interface links to the radio units.")
    b.line([(stat(
        "RI link state", "bbu_link_up{kind=\"RiLink\"}: live state per RI link.",
        targets((agg("max", "name", sel("bbu_link_up", DEV, 'kind="RiLink"')), "{{name}}"), instant=True),
        kind="status", mappings=UP_DOWN, steps=thresholds("red", (1, "green")),
        text_mode="value_and_name"), 24)], h=4)
    b.line([
        (ts("RI link delay", "pmLinkDelayHigh / pmLinkDelayLow per RI link (ns).",
            targets((short_mo(multi(["pmLinkDelayHigh", "pmLinkDelayLow"], "RiLink")), M + " · {{counter}}")),
            "ns", legend="list"), 12),
        (ts("RI link restarts / stability errors per ROP",
            "pmLinkRestart / pmLinkStabilityError per RI link per 15-min ROP.",
            targets((short_mo(multi(["pmLinkRestart", "pmLinkStabilityError"], "RiLink", "sum")),
                     M + " · {{counter}}")),
            "short", min=0, legend="list"), 12),
    ])

    b.row("Transport links", "S1/X2/NG/Xn termination points (TermPointTo*).")
    b.line([(stat(
        "Transport link state", "bbu_link_up for every non-RI link kind (TermPointToMme, ...ToENB, ...ToGNB, ...).",
        targets((agg("max", "kind, name", sel("bbu_link_up", DEV, 'kind!="RiLink"')), "{{kind}} {{name}}"),
                instant=True),
        kind="status", mappings=UP_DOWN, steps=thresholds("red", (1, "green")),
        text_mode="value_and_name"), 24)], h=4)

    b.row("Synchronisation", "Clock lock state and quality.")
    b.line([
        (stat("Sync locked", "bbu_sync_locked per clock source.",
              targets((agg("max", "clock", sel("bbu_sync_locked", DEV)), "{{clock}}"), instant=True),
              kind="status", mappings=bool_map("LOCKED", "UNLOCKED"),
              steps=thresholds("red", (1, "green")), text_mode="value_and_name"), 8),
        (table("Sync state", "bbu_sync_state: current state and quality per clock.",
               targets(agg("max", "clock, state, quality", sel("bbu_sync_state", DEV)), instant=True, table=True),
               [("clock", "Clock"), ("state", "State"), ("quality", "Quality")],
               exclude=["#A"], sort_by=[("Clock", False)]), 16),
    ], h=4)

    b.row("Ethernet", "Ethernet port traffic and errors (PM).")
    rate = lambda c: short_mo("8 / %d * %s" % (ROP_SECONDS, per_mo(c, "EthernetPort", op="sum")))
    b.line([
        (ts("Ethernet throughput",
            "ifHCInOctets / ifHCOutOctets: bytes per 15-min ROP x 8 / 900 -> mean bit/s.",
            targets((rate("ifHCInOctets"), M + " · in"), (rate("ifHCOutOctets"), M + " · out")),
            "bps", min=0), 12),
        (ts("Ethernet errors / discards per ROP",
            "ifInErrors, ifOutErrors, ifInDiscards, ifOutDiscards per 15-min ROP.",
            targets((short_mo(multi(["ifInErrors", "ifOutErrors", "ifInDiscards", "ifOutDiscards"],
                                    "EthernetPort", "sum")), M + " · {{counter}}")),
            "short", min=0, legend="list"), 12),
    ])
    return b


# --------------------------------------------------------------------------
# 5. PM counter explorer
# --------------------------------------------------------------------------
def pm_explorer():
    b = Board("bbu-pm-explorer", "PM counter explorer",
              "Browse any raw PM counter (ericsson_pm_*) by group, counter and MO.")
    any_pm = '{__name__=~"ericsson_pm_.+", device=~"$device"%s}'
    b.variables = [
        device_var(multi=False),
        query_var("group", "PM group", "label_values(%s, group)" % (any_pm % "")),
        query_var("counter", "Counter", "label_values(%s, counter)" % (any_pm % ', group=~"$group"'),
                  multi=True),
        query_var("mo", "MO", "label_values(%s, mo)" % (any_pm % ', group=~"$group"'),
                  multi=True, include_all=True, all_value=".*"),
    ]
    S = sel("", '__name__=~"ericsson_pm_(${counter:pipe})"', DEV, 'group=~"$group"', 'mo=~"$mo"')
    L = "{{counter}} · {{mo}}"
    b.line([(ts("Counter values per ROP",
                "Selected counters, one point per 15-min ROP (mean per ROP when zoomed out).",
                targets((over("avg", S), L)), "short"), 24)], h=10)
    cm = "counter, mo"
    b.line([
        (table("Counter summary (time range)",
               "Per counter and MO over the dashboard range: latest value, mean per ROP, sum and number of ROPs.",
               targets(agg("max", cm, over("last", S, "$__range")),
                       agg("max", cm, over("avg", S, "$__range")),
                       agg("max", cm, over("sum", S, "$__range")),
                       agg("max", cm, over("count", S, "$__range")),
                       instant=True, table=True),
               [("counter", "Counter"), ("mo", "MO"), ("#A", "Latest"), ("#B", "Mean per ROP"),
                ("#C", "Sum"), ("#D", "ROPs")],
               overrides=[col_unit("ROPs", "short", 0)],
               sort_by=[("Counter", False)]), 15),
        (bargauge("Sum over time range", "sum_over_time of each selected counter and MO over the dashboard range.",
                  targets((agg("sum", cm, over("sum", S, "$__range")), L), instant=True)), 9),
    ], h=10)
    return b


# --------------------------------------------------------------------------
# Output + self-check
# --------------------------------------------------------------------------
DASHBOARDS = [
    ("overview.json", overview),
    ("lte.json", lte),
    ("nr.json", nr),
    ("hardware.json", hardware),
    ("pm-explorer.json", pm_explorer),
]


def iter_panels(panels):
    for p in panels:
        yield p
        yield from iter_panels(p.get("panels", []))


def check(name, dash):
    errors = []
    ids = [p["id"] for p in iter_panels(dash["panels"])]
    if len(ids) != len(set(ids)):
        errors.append("duplicate panel ids")
    for p in iter_panels(dash["panels"]):
        where = "%s: panel %s %r" % (name, p["id"], p.get("title"))
        if not p.get("description"):
            errors.append(where + " has no description")
        if p["type"] not in ("row", "text") and p.get("datasource") != DS:
            errors.append(where + " has wrong datasource")
        g = p["gridPos"]
        if g["x"] + g["w"] > 24:
            errors.append(where + " overflows the grid")
        for t in p.get("targets", []):
            if t.get("datasource") != DS:
                errors.append(where + " target %s has wrong datasource" % t["refId"])
            if t["expr"].count("(") != t["expr"].count(")") or t["expr"].count("{") != t["expr"].count("}"):
                errors.append(where + " target %s has unbalanced brackets" % t["refId"])
    return errors


def main():
    os.makedirs(OUT_DIR, exist_ok=True)
    errors = []
    for fname, build in DASHBOARDS:
        dash = build().to_json()
        errors += check(fname, dash)
        with open(os.path.join(OUT_DIR, fname), "w", encoding="utf-8") as f:
            json.dump(dash, f, indent=2, ensure_ascii=False)
            f.write("\n")
        n = sum(1 for p in iter_panels(dash["panels"]) if p["type"] != "row")
        print("wrote %s (%d panels)" % (os.path.join(OUT_DIR, fname), n))
    if errors:
        print("\n".join(errors), file=sys.stderr)
        sys.exit(1)


if __name__ == "__main__":
    main()
