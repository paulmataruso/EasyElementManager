# Architecture

EasyElementManager is one Python process (FastAPI) that serves a React single-page app and holds
the connections to every managed node, plus Prometheus and Grafana for long-term statistics. All
three run as Docker containers with host networking.

![Architecture diagram](assets/architecture.svg)

## Components

| Component | Container | Role |
|---|---|---|
| Web UI | `easyelementmanager` | React 18 + TypeScript SPA (built with Vite), served by the backend from `/app/static`. Pages per device live under `/d/<device>/…`. |
| Backend | `easyelementmanager` | FastAPI on `APP_PORT` (uvicorn). REST API under `/api`, WebSockets under `/ws` (terminals, live events), `/metrics` for Prometheus, `/healthz`. OpenAPI docs at `/api/docs`. |
| Device runtimes | `easyelementmanager` | One runtime per device: NETCONF session pool, notification subscription, MO index, PM collector, snapshot scheduler, backup policy. Background work (PM, notifications, snapshots) runs for devices with background monitoring on. |
| Embedded SFTP server | `easyelementmanager` | asyncssh server on `SFTP_SERVER_PORT`; the nodes push exports to it and pull imports from it. One generated account, jailed to `data/transfer/`. |
| Prometheus | `eem-prometheus` | Scrapes `/metrics` every 30 s with a bearer token; a wrapper script imports PM history exported by the manager (promtool → TSDB blocks). Loopback only. |
| Grafana | `eem-grafana` | Five provisioned dashboards over the Prometheus data source. |

## Talking to a node

| Protocol | Port | Used for |
|---|---|---|
| NETCONF over SSH (ncclient) | 830 | `get`/`get-config` reads, `edit-config` writes, MO actions, notification subscription |
| HTTPS | 443 | download of the node's model files (MOM) on first contact and after a software change |
| SSH (asyncssh/paramiko) | 2023 | ECLI terminal |
| SSH | 4192 | COLI terminal and read-only COLI diagnostics |
| SFTP | 2024 | PM ROP files (`/rop`), node file browser |
| SFTP back to the manager | 2222 | the node exports logs, backups and ESI bundles to the manager, and imports upgrade packages and backups from it |

The callback address the node uses for 2222 is detected from the route to each node
(`CALLBACK_HOST` overrides it). The SFTP server listens on every address unless `SFTP_SERVER_HOST` (or the
setting on the File server page) names one; that address is then also the one the node is given.

### Sessions and commits

Ericsson COM keeps one transaction per NETCONF session and commits it when the session **closes**: an
`edit-config` answered `<ok/>` is invisible to every other session (moshell, ENM, the node's own applications)
until then, while the editing session already reads it back. The manager therefore uses its pooled sessions for
reads only. Every edit and every action runs on its own session, which is closed before the result is reported;
a refusal at close is reported as an error. After a commit the changed MOs are read back on a pooled session, and a
value that still shows the old value is reported as a warning.

### The model drives everything

On first contact the manager downloads the node's MOM (the managed object model: classes,
attributes, types, ranges, enumerations, structs, references, actions, containment) and caches it
per software version in `data/mom/`. The configuration browser, the type-aware attribute editors,
create-child forms, action parameter forms, the NETCONF encoder and the Model coverage page are
all generated from it, so every class the node supports is reachable without per-class code.

### Read path

- At start (and on demand) the manager reads the full configuration once and builds an **MO index**
  (10k+ MOs on a typical node) used for the tree, search and references.
- Pages read individual MOs or subtrees over NETCONF, with short-lived caching.
- NETCONF notifications (AVC, create/delete, alarms) keep the index and the UI current; the browser
  receives them over a WebSocket.
- Automatic **snapshots** of the full configuration (`AUTO_SNAPSHOT_MINUTES`) feed the Changes page:
  change reports between any two configurations (saved, automatic, at a node backup, imported, or running
  now), each change attributed to the journal entry that made it, and detection of changes made outside the
  manager after each automatic snapshot. Snapshots also export as JSON or moshell `.mos`.
- One NETCONF get never asks for a class together with a class under it: COM then returns only the parents
  that have that child. `node.multi_get` splits such paths into separate requests.

### Write path

1. Edits are **staged** in a changeset in the browser (per device): set, create (with nested
   children), delete, action.
2. The preview shows the exact NETCONF `edit-config` and the moshell equivalent.
3. Commit: the backend records the current values, then sends one `edit-config` with
   `rollback-on-error`, so the whole changeset applies or nothing does.
4. Every commit, action, RPC and CLI command is written to the **journal** with its undo data;
   History can undo a commit.

Quick operations (lock/unlock, feature activation) commit immediately after a confirmation;
service-affecting actions (restart, restore, activate, delete) require typing the action name.

### Simulation mode (development only)

Setting `EEM_SIMULATE` to a JSON file of extra MOs (`{"mos": {dn: attributes}}`) merges them into the index as if
the node had them, for example a 5G site on a node without one (`tools/sim/nr_site.py` writes one). While it is
set, nothing but reads reaches the node:

- every simulated MO is checked against the node's model when it loads (class path, attribute names, mandatory
  attributes, value encoding); problems appear under `/api/status` → `simulation.errors`;
- commits, task runs, undo and actions get the node's checks (the model; plus already exists, missing parent,
  references to MOs that do not exist, deleting an MO something still refers to), are applied to an in-memory copy
  and journaled as `[simulated]`; task runs skip the node backup;
- the NETCONF session pool refuses every RPC other than `get` / `get-config` as a second guard;
- the top bar shows a **Simulation** badge. Snapshots keep the real node only; a restart resets the copy.

Never set it on a production instance.

### Sessions and authentication

There are no manager accounts. Signing in to a device checks the user's credentials against the
node itself (an SSH/NETCONF login). Sessions are per device, kept in a signed session cookie (12 hours;
signing key in `data/.secret`). Failed sign-ins are rate-limited per client address. Background monitoring uses
a separate **service account** per device, stored encrypted (Fernet) in `data/devices.json` with the
key in `data/.devkey`.

## Statistics pipeline

```text
node /rop/*.xml.gz ──SFTP 2024──▶ data/devices/<id>/pm/ ──parse──▶ app.db (counters)
                                                                     │
                       KPIs on demand (Statistics page) ◀────────────┤
                                                                     ▼
              /metrics (live ROPs, bbu_* state) ──scrape──▶ Prometheus ◀── backfill import
                                                                ▲          (data/prometheus/backfill)
                                                     Grafana ───┘
```

- The node writes 15-minute measurement files (3GPP TS 32.435). The manager mirrors them
  (`PM_POLL_MINUTES`), parses every counter into SQLite and computes LTE/NR KPIs on request.
- `/metrics` exposes PM counters and KPIs with the real ROP end time as the sample timestamp, and
  live state (cells, alarms, links, sync, temperature, backups) as `bbu_*` series.
- ROPs younger than `METRICS_REPLAY_HOURS` are replayed one per scrape after an outage; older
  history is exported as OpenMetrics files and bulk-imported by the Prometheus wrapper, so a new
  Prometheus shows the full stored history.

## Storage

All state is in `./data` (bind-mounted at `/data`), described in
[CONFIGURATION.md](CONFIGURATION.md#files-in-data). Per device, `app.db` is a SQLite database with
the journal, events, PM counters, log index and key/value state. Prometheus and Grafana keep their
own data in named volumes.

## Code layout

```text
backend/app/          FastAPI application
  main.py             app setup, startup/shutdown, static files, /healthz
  devices.py          device registry, per-device runtimes, sign-in and sessions
  config.py           settings from the environment and data/settings.json
  mom.py              MOM download and parser
  netconf.py          NETCONF codec and session pool
  node.py             reads, writes, MO index, snapshots
  notify.py           NETCONF notification subscription
  pm.py               ROP collection, parsing, KPIs
  nr.py               NR facts: NR-ARFCN and channel raster, bands, bandwidths, the radios' NR bands
  tasks*.py           guided tasks (wizards); tasks_ran / tasks_nr_* for the radio network and NR
  cfgfiles.py         configuration files: import to the changeset, export
  sitegen.py          /api/sitegen: integration files for a new node (meta, generate, zip); writes to no node
  sitegen_core.py     the plan (files, sessions, RPCs, MOs), NETCONF and moshell writers, checks via cfgfiles
  sitegen_basic.py    Site Basic (user, time, transport, OAM access, node name) and the LMT Site Installation file
  sitegen_ran.py      Site Equipment (baseband, radios, IRU and Dots, antenna branches, sectors) and LTE + unlock
  sitegen_expert.py   expert blocks: catalog (forms with help, the MOs each writes), checks, MO writes
  tasks_swup.py       guided software upgrade (SwM); sim_swm.py simulates SwM in simulation mode
  fileserver.py       /api/fileserver: the SFTP server, the node's software paths, upgrade packages
  pkgcheck.py         upgrade package checks: release, format, MD5, hardware support; add/unpack jobs
  changes.py          /api/changes: change reports, saved configurations, outside-change detection
  report.py           /api/report/<section>: the printable site report (reads only)
  gear.py             /api/gear-images: hardware photos the user adds (data folder, not the repo)
  topology.py         configuration diagram for the Overview page
  mograph.py          whole-tree MO graph
  backups.py          node backups, vault, policy, manager self-backup
  coverage.py         model coverage and round-trip audit
  metrics.py          Prometheus exporter and history backfill
  logs.py ssh.py      log export/parsing, SSH terminals and COLI commands
  sftp_server.py      embedded SFTP server
  api.py ws.py        REST endpoints and WebSockets
frontend/src/         React + TypeScript (Vite)
  App.tsx             device shell: sidebar, top bar, routes
  pages/              one file per page (Dashboard, Config, Radio, Stats, Backups, …)
  components/         shared components (MO editors, topology, charts, NR wizard, …)
                      topo/ContextMenu.tsx: the diagram's right-click menu; offers only what the node's model
                      allows, and writes through the same confirmations as the rest of the app
                      topo/EditCard.tsx: a card's Edit form (that card's settings, read live, sent as one commit)
                      Power.tsx: the output-power slider (W / dBm scale, ends at the radio's hardware power)
  styles.css          theme tokens and base styles; styles/ holds page-specific CSS
deploy/
  prometheus/         prometheus.yml and the backfill-importing entrypoint
  grafana/            provisioning, generated dashboards, gen_dashboards.py
tools/                brand asset build, documentation screenshots, simulation overlays (dev only)
docs/                 documentation, product page (GitHub Pages), brand assets, screenshots
```
