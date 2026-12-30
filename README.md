<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/brand/eem-lockup-dark.svg">
    <img src="docs/brand/eem-lockup-light.svg" alt="EasyElementManager" width="460">
  </picture>
</p>

<p align="center"><strong>A web element manager for Ericsson Baseband (BBU) units: many nodes, one browser tab.</strong></p>

<p align="center">
  <img alt="Deploy: Docker Compose" src="https://img.shields.io/badge/deploy-docker%20compose-2563eb">
  <img alt="Backend: Python 3.12 + FastAPI" src="https://img.shields.io/badge/backend-python%203.12%20%C2%B7%20fastapi-2563eb">
  <img alt="Frontend: React 18 + TypeScript" src="https://img.shields.io/badge/frontend-react%2018%20%C2%B7%20typescript-2563eb">
  <img alt="Metrics: Prometheus + Grafana" src="https://img.shields.io/badge/metrics-prometheus%20%C2%B7%20grafana-2563eb">
  <img alt="Tested on Baseband 5216, release 20.Q4" src="https://img.shields.io/badge/tested-baseband%205216%20%C2%B7%2020.Q4-0e7490">
  <img alt="License: none (all rights reserved)" src="https://img.shields.io/badge/license-none%20%C2%B7%20all%20rights%20reserved-64748b">
  <a href="https://github.com/paulmataruso/EasyElementManager/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/paulmataruso/EasyElementManager/actions/workflows/ci.yml/badge.svg"></a>
</p>

EasyElementManager manages **Ericsson Baseband units (BBUs) running RadioNode software** from a
browser. It is built for these nodes only, not as a generic element manager: it works from the
node's own Ericsson managed-object model and uses its NETCONF interface, ECLI and COLI.

**Supported hardware:** built and tested on an Ericsson **Baseband 5216** with release **20.Q4**.
Other Baseband models run the same RadioNode software (for example 5212, 6630, 6648 and 6651) and
should work because everything is read from each node's own model, but they have not been tested
yet. Other vendors' equipment and older Ericsson DU nodes are not supported.

It talks to each node over NETCONF, SSH (ECLI and COLI), SFTP and
HTTPS, signs you in with the node's own accounts, and runs as Docker containers: the manager
itself, plus Prometheus and Grafana for the statistics.

<p align="center">
  <img src="docs/screenshots/overview.png" alt="Overview: live topology of the active configuration, from core network and transport through the baseband to radios and cells, with the carrier-aggregated cells wrapped in a box tagged CA_2A-48A and status tiles below" width="100%">
</p>

## Screenshots

| | |
|---|---|
| ![Configuration: MO tree and attribute table with types, ranges and model descriptions](docs/screenshots/config.png) **Configuration**: every MO, every attribute, type-aware editors | ![Statistics: LTE KPIs per cell from 15-minute PM ROP files](docs/screenshots/statistics.png) **Statistics**: KPIs and counters from the node's PM ROP files |
| ![Radio and cells: LTE FDD and TDD cells with state and actions](docs/screenshots/radio.png) **Radio & cells**: LTE and NR cells, carriers, EN-DC, NR wizard | ![Alarms: active alarm list with severity counts](docs/screenshots/alarms.png) **Alarms**: active list, alarm log, live notifications |
| ![Backups: node backups, off-node vault, policy and safety nets](docs/screenshots/backups.png) **Backups**: node backups, off-node vault, schedules, safety nets | ![Terminals: ECLI session in the browser](docs/screenshots/terminals.png) **Terminals**: moshell, ECLI, COLI and NETCONF in the browser |
| ![Model coverage: what can be read, created, changed, deleted and run on this node](docs/screenshots/coverage.png) **Model coverage**: counted from the node's own model | ![Grafana overview dashboard](docs/screenshots/grafana.png) **Grafana**: five provisioned dashboards |
| ![Tasks: guided wizards for common changes, each with a backup first](docs/screenshots/tasks.png) **Tasks**: 72 guided changes (IP, VLAN, port moves, PLMN, EARFCN, carrier aggregation, X2 neighbours, EN-DC, 5G cells, core and neighbours…), backup first, undoable | ![MO graph: the MO tree as a top-to-bottom diagram](docs/screenshots/mograph.png) **MO graph**: the whole tree with containment, reference and reservedBy links |
| ![Landing page: device tree and device details](docs/screenshots/landing.png) **Devices**: a folder tree of every managed node | ![Sign-in page for one device](docs/screenshots/login.png) **Sign in** with an account of the node |
| ![Fast Lab: one-shot BBU bring-up form with node IP, MME, TAC and per-radio cell settings](docs/screenshots/fastlab.png) **Fast Lab**: one-shot BBU bring-up, every detected radio at its best settings, staged for review | ![Packet capture: Wireshark-style packet list with protocol colours and pcap export](docs/screenshots/capture.png) **Packet capture**: run a capture and read it Wireshark-style, export a `.pcap` |
| ![SyncE: Synchronous Ethernet profile, frequency inputs and the radio equipment clock](docs/screenshots/synce.png) **SyncE**: Synchronous Ethernet input and the radio equipment clock, typed from the model | ![OSPF: OSPFv2 instances, areas and route redistribution](docs/screenshots/ospf.png) **OSPF**: OSPFv2 instances, areas, interfaces and redistribution, staged to the changeset |

## Features

| Area | What it covers |
|---|---|
| **Devices** | landing page with a folder tree of every node added to the manager; pick a node by name or IP, then sign in to it |
| **Overview** | a live diagram of the active configuration (core and peers → transport → baseband → radios → cells, with live state and alarms, and each cell's downlink and uplink modulation; click any box to open its MO; **Edit** on a card opens a short form with just that card's settings (a cell and its power, the router's address, VLAN and gateway, the MME, NTP, sync, radio ports) and applies them as one undoable change; right-click or long-press it for common tasks such as lock, unlock, restart, alarms and the matching task wizards; six layouts to choose from: Grid by default, Chains, Top-down, Backplane, Symmetric and Classic; cells in carrier aggregation are wrapped in a box tagged with the standard 3GPP CA name, e.g. `CA_2A-48A`, with a **Break CA** button that stages the teardown for review), plus alarm, cell, hardware, S1, sync, software and climate tiles |
| **Alarms** | active alarm list, alarm history (node AlarmLog), live alarm notifications |
| **Diagnostics** | a **"Why is this red?"** root-cause explainer that walks the dependency graph from a failed MO to the one actually at fault, correlates it with the governing alarm and reads the diagnosis from the node's own model text (reached from an alarm or the topology right-click menu); plus guided, read-mostly **runbooks** for common faults, each with an evidence trail and a verdict |
| **Self-test** | runs the node's own HealthCheckM / HcRule framework on demand and shows a per-rule pass/fail table with the node's own detail text |
| **Statistics** | PM ROP files collected every 15 min: LTE and NR KPIs per cell or node total, counter explorer, latest values, file list, "Open in Grafana" |
| **Logs & diagnostics** | any node log exported and parsed, read-only COLI diagnostics plus a custom-command box, ESI support bundle |
| **Radio & cells** | LTE FDD/TDD and NR cells, sector carriers and equipment, eNodeB and gNodeB functions, NR interfaces (NG, X2/Xn), NR mobility, **NR neighbours** (per NR cell: NR and LTE neighbours, neighbour gNodeBs and eNodeBs) and **NR links** (NG, F1, Xn, X2 with state and lock/unlock), EN-DC, LTE neighbours; an **NR deployment wizard** (SA, NSA/EN-DC or both) that stages a complete gNodeB for review, including an address of its own for the gNodeB when it needs one |
| **Fast Lab** | one-shot bring-up of a fresh BBU: TN port, node IP and gateway, MME, a node-wide TAC and every detected radio at sane per-band defaults (PCI, EARFCN, bandwidth, 256-QAM, power), with optional carrier aggregation and a leave-unlocked option, all staged as one reviewable changeset |
| **Carrier aggregation** | pick a PCell and its SCells (DL+UL, DL-only or auto) and stage the whole setup — SCell flags, the SCell frequencies, the frequency and cell relations and the aggregation function — as one changeset, with shared frequencies created once |
| **RF tuning advisor** | reads each cell's KPIs over a chosen window, pairs them with the live mobility settings (A3/A5 offsets, hysteresis, time-to-trigger, qRxLevMin, DRX) and emits ranked recommendations, each with a rationale, a stated confidence and a stageable change |
| **Equipment & sync** | FRUs (lock, restart), HW inventory, RI links/ports/SFPs, radio clock, references, GNSS, climate and power |
| **Synchronization** | a **sync doctor**: the reference-priority chain as a diagram, the radio equipment clock state and quality, NTP and PTP detail and a live COLI view of stratum, offset and packet delay, with status codes turned into findings that name a likely cause and a fix |
| **SyncE** | Synchronous Ethernet input: the Synchronization profile (telecom standard, fixed position), SyncEthInput on an Ethernet port and the radio equipment clock, each typed and described by the model |
| **OSPF** | OSPFv2 routing on the virtual routers: instances (router id, reference bandwidth, admin distances, hold times), areas, their interfaces and route redistribution, staged to the changeset (IPv4 only — the model has no OSPFv3) |
| **IPsec** | one form stages the whole IPsec tree (proposal and IKEv2 profiles, peer, tunnel, session and policy) with sane crypto defaults, plus a **certificate card** to install CA trust and node credentials, install a `.p12` or run online CMPv2 enrolment |
| **Transport** | Ethernet, VLAN, routers, IPv4/IPv6 interfaces and addresses, static routes, SCTP, QoS/IPsec/ACL; a **Guided setup** tab that plans IPv6 dual-stack, SyncE on a port and an OSPFv2 instance and stages each to the changeset, and a live routing-table view |
| **Configuration** | the **whole MO tree** (10k+ MOs): browse, search by DN/attribute/value, edit **any writable attribute** with type-aware editors driven by the node's own MOM (enums, ranges, structs, sequences, references, passwords; output power with a slider marked in W and dBm that ends at the radio's hardware power), create any creatable child MO (parents and children in one commit), delete subtrees, run any MO action with typed parameters. Click a value to edit it in place; reference attributes open a **visual MO picker** that works out which classes fit (from the model description, the class's validation rules and how other MOs are set) and previews the link. Pickers and the create dialog also offer hardware the node has but has no MO for yet (for example unconfigured TN ports, found with the node's own `show port details`), and list the MOs a new MO **needs first**, with a button to create each one in the same changeset; a **References** filter lists the settings that point at other MOs, or only the unassigned ones |
| **Model documentation** | the node's own model text on every MO and setting: a one-line description under each attribute, a hover card with range, unit, default, format, takes-effect, dependencies, disturbances and every enum value, plus the **625 validation rules** of the model shown next to the settings they constrain |
| **MO graph** | the whole MO tree as a diagram, with containment, reference and reservedBy links and an integrity check that flags dangling references and reservedBy lists that disagree with the references |
| **Tasks** | 72 wizard-driven changes (licensed features a task needs are offered for activation first; a feature without a licence is blocked with a pointer to the Licenses page): IP address, VLAN, routes, move one interface or **all networking to another TN port**, **management / U-plane / C-plane separation**, **carrier aggregation**, **neighbour eNodeBs for X2 handover** (add and remove), **EN-DC** with an external gNodeB, **uplink/downlink modulation (QAM)** per cell, PLMN, eNB ID, MME, EARFCN, PCI, TAC, bandwidth, power, NTP, sync priority, SNMP, a **full software upgrade** (prepare, verify, activate with restart, confirm before the fallback timer) and more. **5G (NR)**: 30 tasks for NR cells (lock, NR-ARFCN, bandwidth, SSB, spacing, TDD pattern, power, range, QAM, PCI, TAC, cell id, PLMN, gNodeB id), the 5G core and neighbours (AMF, NG address, Xn neighbour gNodeBs, NR↔LTE neighbours and relations) and the site (add, move and remove NR cells, gNodeB addresses, remove the gNodeB), each checked against the radios' own NR bands and the node's model. Every run checks the node, takes a backup, applies the change in journaled steps (locks and unlocks where the model needs them), verifies it and can be undone; a rehearsal shows the exact XML without sending anything |
| **Site generator** | integration files for a **new** node, written and checked against the connected node's own model; nothing is sent to a node. **Remote management**: one short form (maintenance user, NTP, time zone, OAM port, speed, VLAN, address, gateway, DNS, node name) gives the minimum a factory-fresh BBU needs to be reachable, so the rest can be done in moshell. **Simple** and **Advanced** wizards add the whole site: radios and IRUs with Radio Dots, antenna branches and sectors, the eNodeB, S1, MMEs, frequencies and cells (created locked, with a separate unlock file); Advanced exposes several ports, routers, interfaces and static routes, DHCP, ids, RF ports, carriers, the NETCONF element style and session layout, and custom MO attributes. **Expert** is Advanced plus **Add setting** on each step, which opens the whole model: every class (671 on a 20.Q4 baseband) as a tree that follows what contains what, with search by name or description. Any class becomes a form: where it goes (a parent the new node will have, with "add the parent first" when there is none), its required settings and every optional one, each typed and described by the model; references offer the new node's own MOs. Ready-made blocks do whole jobs in one go (more maintenance users, SNMP v2c/v3, management ports and DSCP, login banner, log upload, GPS or NTP synchronization, external alarm inputs, RF port supervision, feature activation, X2 neighbours, neighbour relations between the site's cells, one setting on every cell). Every field explains itself, every block lists the MOs it writes and why, and the **Explain** tab describes every MO and attribute in the generated files. Output: NETCONF session scripts (Site Basic, Site Equipment, LTE radio network, cell unlock), the LMT Site Installation file and the same changes as a moshell command file, in one zip with a README and the site values as CIQ variables. "Start from this node" fills the form from the connected node's own setup (never a password) |
| **Config files** | **import** NETCONF session scripts, plain `<config>` files, 3GPP Bulk CM and zipped integration packages: every MO is checked against the node (create, change, unchanged, or why it is refused), site values such as node name, PLMN, IDs, frequencies, sectors and addresses can be replaced (CIQ placeholders included), and the chosen changes go to the changeset for review. **Export** the NR site, the LTE radio network or any subtrees as a NETCONF session or Bulk CM file |
| **Bulk edit** | moshell-style `set`/`lset`, delete and action over many MOs selected by class, DN pattern and attribute filter |
| **Software** | software versions, upgrade packages (create → prepare → verify → activate → confirm), UP upload, guided upgrade |
| **File server** | this manager's SFTP server (listen address and port, login for other clients, host key, recent activity, disk), the node's software paths and whether they point here (one journaled change to point them here), upgrade packages on the server, the file-server alarm explained; **upgrade packages** with their release, completeness, MD5 and hardware-support checks, checked uploads |
| **Backups** | node backups (create, export, delete, restore with failsafe and rollback timer), an off-node **vault** on the manager with sha256 verification, import back to the node, a backup **policy** (schedule, export, rotation; off by default), the node's own scheduler, and a backup of the manager itself |
| **Licenses** | license manager, features (activate/deactivate), capacities, keys, key-file install |
| **History** | journal of every edit/action/RPC/CLI command made through the manager, with **undo**; NETCONF notification log |
| **Changes** | **change reports** between any two configurations (saved, automatic, at a node backup, imported, or running now), each change attributed to the journal entry that made it or flagged as made outside the manager; **detection of outside changes** after each automatic snapshot, with an Overview notice; export as HTML/PDF, CSV, JSON, `.mos` |
| **Compliance** | capture a golden baseline from the live node, check the running configuration against it, list the drift and **stage remediation** into the changeset for review; nothing is applied automatically |
| **Site report** | one printable document read fresh from the node: identity, summary, hardware, software with releases, licences (active and enabled, licensed-not-active, not licensed), cells, transport, alarms, backups, recent changes; Print / Save as PDF or a single offline HTML file |
| **Terminals** | in-browser moshell, ECLI, COLI and raw NETCONF sessions; raw RPC console; batch moshell |
| **Files** | node file system over SFTP; the manager's transfer area |
| **Model coverage** | what the manager can read, create, change, delete and run on this node, counted from the node's MOM, plus a round-trip audit that proves the encoder against the running configuration |
| **Packet capture** | run a transport capture on a chosen interface with protocol filters (the node's `ip-dump`) and read it in a Wireshark-style three-pane viewer — a packet list, a decode tree with per-field byte offsets and a hex pane; synthesise a real `.pcap` (it opens in Wireshark or tshark) or download text or JSON |
| **Alerting** | outbound notifications over email (SMTP), Slack and generic webhook, each with a test; alarm-severity rules and KPI-threshold rules (a KPI with an optional per-cell scope); and a notification log |
| **Fleet view** | an at-a-glance state of every node added to the manager, with a NOC **wallboard** that refreshes on its own |
| **Rename** | rename a create-only MO safely: the manager works out the full blast radius (its subtree and every MO that refers to it), shows a reviewable plan (the old→new DN map, what is created, repointed and deleted) and applies it atomically with undo, or refuses with a reason |
| **Block RAN** | an emergency RF cut in the header of every page: one guarded action locks every LTE and NR cell and flashes red until it is released |

### How changes are applied

Configuration edits are **staged** in a changeset (kept in the browser, per device). You can preview
the exact NETCONF `edit-config` and the moshell equivalent, then commit. A commit is one NETCONF
transaction with `rollback-on-error`: every change applies or none does. Before committing, the
manager records the previous values, so every commit can be undone from **History**. Quick
operations (lock/unlock, feature activation) ask for confirmation and commit immediately; actions
that can take service down (restart, restore, activate, delete) require typing the action name.
Passwords are masked in previews and in the journal.

## Quick start

Requirements: a Linux host with Docker Engine and the Compose plugin, IP reachability to the nodes
(and from the nodes back to this host on port 2222). The full guide is in
[docs/INSTALL.md](docs/INSTALL.md).

**Option 1: published image** (linux/amd64 and linux/arm64, from the
[releases](https://github.com/paulmataruso/EasyElementManager/releases)):

```bash
git clone https://github.com/paulmataruso/EasyElementManager.git easyelementmanager && cd easyelementmanager
git checkout v2.17.0                    # or the latest release tag
cp .env.example .env
sed -i "s|^EEM_IMAGE=.*|EEM_IMAGE=ghcr.io/paulmataruso/easyelementmanager:2.17.0|" .env
# required: a Grafana admin password
sed -i "s|^GRAFANA_ADMIN_PASSWORD=.*|GRAFANA_ADMIN_PASSWORD=$(openssl rand -base64 24 | tr -d '/+=')|" .env
docker compose pull && docker compose up -d
```

Each release also has a small `easyelementmanager-<version>-deploy.tar.gz` with only the files
needed to run the published image (Compose file, `.env.example`, Prometheus and Grafana
configuration, docs), if you prefer not to clone.

**Option 2: build from source:** the same, without setting `EEM_IMAGE`, and start with
`docker compose up -d --build`.

Optional in `.env`: the first node (`NODE_*`). For the moshell terminal, install your own moshell
as described in [docs/INSTALL.md, section 4](docs/INSTALL.md#4-moshell-optional).

Open `http://<this-host>:8090`. The landing page lists the devices; pick one and sign in with an
**account of that node** (the same one used for moshell or the Element Manager). The node checks the
password itself; the manager has no password of its own. A session is per device and lasts 12 hours;
failed sign-ins are rate-limited.

Add more nodes with **Add device** on the landing page (address, display name, folder such as
`Lab/Rack 1`, and a service account the manager uses for background monitoring). Service passwords
are stored encrypted in `data/devices.json` (key in `data/.devkey`).

## Architecture

<p align="center"><img src="docs/assets/architecture.svg" alt="Architecture: the browser reaches the manager on 8090 and Grafana on 3000; the manager reaches each node over NETCONF 830, HTTPS 443, SSH 2023 and 4192 and SFTP 2024; nodes push exports to the manager's SFTP server on 2222; Prometheus scrapes the manager and Grafana queries Prometheus" width="100%"></p>

The manager container uses **host networking**. Nodes push log exports, backups and ESI bundles to
the manager's embedded SFTP server (port `2222`), and pull upgrade packages and backups from it.
The address the nodes call back on is detected from the route to each node; set `CALLBACK_HOST` if
that is wrong (for example behind NAT). More in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

### Ports

| Port | Service | Direction |
|---|---|---|
| `8090` | web UI and API (`APP_PORT`) | browsers → manager |
| `2222` | embedded SFTP server (`SFTP_SERVER_PORT`) | nodes → manager |
| `3000` | Grafana (`GRAFANA_PORT`) | browsers → manager host |
| `127.0.0.1:9090` | Prometheus (this host only) | Grafana → Prometheus |
| `830`, `2023`, `4192`, `2024`, `443` | NETCONF, ECLI, COLI, SFTP and HTTPS on each node | manager → nodes |

### Statistics in Grafana

Prometheus scrapes the manager's `/metrics` endpoint (bearer token `METRICS_TOKEN`, or one generated
into `data/prometheus/token`). PM counters and KPIs carry the real ROP end time; stored PM history
is exported once and bulk-imported, so Grafana shows the full history from the first start. Live
state (cells, alarms, links, sync, temperature, backups) is exported as `bbu_*` series.

Grafana (`http://<this-host>:3000`, user `admin`, password `GRAFANA_ADMIN_PASSWORD`) has five
provisioned dashboards in the **EasyElementManager** folder: Overview, LTE cell KPIs, NR cell KPIs,
Hardware & power, and PM counter explorer. Dashboards are generated by
`deploy/grafana/gen_dashboards.py`.

### Data

Everything persists in `./data`:

- `devices.json`, `.devkey`: the device registry and the key for its encrypted passwords
- `devices/<device>/`: per device: `app.db` (journal, events, PM counters, log index), `snapshots/`, `pm/` (mirrored ROP files), backup vault
- `transfer/<device>/`: the SFTP transfer area per device (logs, backups, esi, upgrade, uploads, misc)
- `mom/`: each node's MOM, downloaded from the node and cached per software version
- `prometheus/`: the scrape token and PM history files for Prometheus
- `settings.json`: manager-wide settings saved from the UI (these override `.env`)

Prometheus and Grafana keep their own data in the named volumes
`<EEM_VOLUME_PREFIX>_prometheus-data` and `<EEM_VOLUME_PREFIX>_grafana-data`.
Data from the single-node version is migrated automatically on first start.

### moshell (optional)

The moshell terminal and batch runner use **your own** moshell installation, mounted at
`/opt/moshell` (`MOSHELL_DIR`). moshell is proprietary and never bundled with this project. The
image includes Java 17, Perl and expect. Everything else in the manager works without moshell.

## Security notes

- Anyone who can reach port 8090 sees the device list, but managing a device needs a valid account
  on that node. **The UI has full write access to live base stations.**
- The web server speaks plain HTTP. Put it behind a TLS reverse proxy if it is reachable from
  outside a lab network (`--proxy-headers` is enabled).
- The SFTP server only accepts its own generated account and is jailed to the transfer area.
- Grafana refuses to start without `GRAFANA_ADMIN_PASSWORD`; anonymous access and sign-up are off.
  Prometheus listens on loopback only.
- `data/` holds the device registry, the key that decrypts the stored service passwords, and
  session secrets: protect it and its backups.

See [docs/SECURITY.md](docs/SECURITY.md) for reporting vulnerabilities and hardening advice.

## Documentation

- [Installation guide](docs/INSTALL.md): prerequisites, setup, first login, upgrades, backup, troubleshooting
- [Configuration reference](docs/CONFIGURATION.md): every `.env` variable
- [Architecture](docs/ARCHITECTURE.md): components, data flows, storage, code layout
- [Contributing](CONTRIBUTING.md) · [Changelog](CHANGELOG.md) · [Security policy](docs/SECURITY.md)
- Product page: [`docs/index.html`](docs/index.html) (publish with GitHub Pages from the `/docs` folder)

## Development

```bash
# backend (Python 3.12)
cd backend && pip install -r requirements.txt
DATA_DIR=./data uvicorn app.main:app --port 8090
# frontend (Node 22), proxies /api and /ws to :8090
cd frontend && npm install && npm run dev
```

`BBU_LIGHT=1` starts the backend without PM collection, notifications, the startup full read and
automatic snapshots (one NETCONF session, index from the latest snapshot): useful for a second,
development instance next to a running one. `EEM_SIMULATE=<overlay.json>` adds simulated MOs (for example a 5G site from
`tools/sim/nr_site.py`) and keeps every write in memory, so tasks and imports can be tried end to end on a node
that lacks the configuration; see [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md). See [CONTRIBUTING.md](CONTRIBUTING.md) for the code
layout, checks and the screenshot and brand tooling in `tools/`.

## License

No license is granted: all rights are reserved by the author. You may view the source here, but
copying, modifying or redistributing it requires the author's permission.

EasyElementManager is an independent project, not affiliated with or endorsed by Ericsson.
Ericsson, RadioNode, Baseband and moshell are trademarks of their respective owners and are named
here only to describe compatibility. moshell is proprietary software and is not included.
