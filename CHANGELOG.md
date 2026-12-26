# Changelog

All notable changes are listed here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/); versions follow
[Semantic Versioning](https://semver.org/).

## [Unreleased]

### Added

- **NR deployment wizard: the gNodeB's own address, inline.** Every address list offers *New address on
  an interface…*, which plans an AddressIPv4 created with the rest of the deployment (checked for format,
  duplicates and subnet). EN-DC on a node with one address no longer means leaving the wizard: the eNodeB
  dials a gNodeB on X2AP port 36422, which its own endpoint already binds. Checks can carry a one-click fix:
  an endpoint that peers dial moves to a new address, and one that dials out takes the next free port.
- **Simulation mode** (development only): `EEM_SIMULATE` names a file of extra MOs (for example a 5G
  site from `tools/sim/nr_site.py`) merged into the index as if the node had them. Commits, tasks, undo
  and actions are checked like the node would and applied to an in-memory copy; nothing but reads
  reaches the node. See docs/ARCHITECTURE.md.

### Fixed

- **A node with a gNodeB lost its gNB-CU-CP and gNB-CU-UP rows and its Xn peers in the live
  topology**: the NR model stores the PLMN as text ("010"), and the diagram expected numbers. Tasks
  showed such an MNC without its leading zero.
- **Live topology**: a gNodeB or eNodeB whose core links are all locked (a new site, maintenance)
  is shown as degraded instead of failed.

## [2.2.0] - 2026-12-26

### Added

- **Live topology layouts**: a Layout switcher on the Overview diagram with six layouts; **Grid** is
  the default and a browser keeps the layout you pick. Classic is the previous layout; the others keep
  cards and rows aligned and let the links bend instead:
  - **Grid**: fixed-width lanes on one row rhythm, every row on a shared grid line.
  - **Chains**: one horizontal band per radio chain (RI port, radio, sector, cells), like table rows.
  - **Top-down**: layers as bands from top to bottom, rows as chips; a single readable column on phones.
  - **Backplane**: still columns with the links dressed in cable trays between them.
  - **Symmetric**: the baseband at the centre, every lane centred on one midline.

## [2.1.3] - 2026-12-25

### Fixed

- **Port speed and other live state stayed stale after a change** (e.g. the diagram kept showing
  1G after a successful change to 10G): the changed MOs were read once, straight after the edit,
  while the port was still renegotiating, and the node does not notify read-only state such as
  operOperatingMode. Changed MOs are now re-read about 5, 20 and 60 s after a write; when a value
  moved, open diagrams reload and the hardware discovery collects the port details again (it also
  treats its facts as stale after any configuration change, and pages ask again while it refreshes).

## [2.1.2] - 2026-12-25

### Fixed

- **A task's change could be refused right after its backup** with "Not allowed to mix
  set/create/delete with action in the same transaction": the node keeps an action's transaction
  open on the NETCONF session that sent it, and the backup's export action shared a pooled session
  with the edit that followed. Actions (backups, task actions, the NETCONF console) now run on a
  session of their own that is closed afterwards; an edit still refused this way is retried once on
  a fresh session (the node rejected it whole, so nothing was half-applied).

## [2.1.1] - 2026-12-25

### Changed

- **Ethernet port speed task knows the hardware**: it offers only the speeds the TN connector
  supports (from the node's port details, e.g. 1G and 10G on an SFP+ port), refuses others,
  switches auto-negotiation off for speeds the port can only run fixed (10G), and warns as soon
  as a speed is picked that the fitted SFP module cannot run, or when no module is fitted.

## [2.1.0] - 2026-12-25

### Added

- **Carrier aggregation task**: choose which cells act as PCell and, per PCell, which cells serve
  as SCell (DL + UL, DL only, Auto with Automatic SCell Management, or not an SCell); an
  **Advanced settings** section with the node's current CA settings (SCell activation and
  deactivation, uplink CA, SCell selection, per-cell settings, SCell and frequency priorities),
  each with the model's range, unit and default; only changed values are written.
- **Licensed features first, in every task**: tasks list the features they rely on while you fill
  in the values. A feature that is licensed but off is activated in its own step right after the
  backup (ticked by default); a feature without a licence is blocked with a link to the Licenses
  page. A run stops if a licence or feature state changed since the review.

### Changed

- **MO graph**: more spacing; links routed on a grid in a background worker with separate ports,
  clear of cards, and crossings weighted by colour (a reference never crosses a reservedBy line
  in practice; reference crossings down 55-83 %); a reference and its matching reservedBy are one
  line; Expand all no longer freezes the page.
- **MO graph shows only MOs the node has**: no class groups or cards for MOs that do not exist;
  dangling references are a struck-through row on the MO that holds them.

## [2.0.0] - 2026-12-25

First release as **EasyElementManager** (previously "BBU Manager"), a web element manager for
**Ericsson Baseband (BBU) units running RadioNode software**, tested on a Baseband 5216 with 20.Q4.

### Added

- **Multiple devices**: landing page with a folder tree of nodes; add, edit and remove devices;
  per-device sessions, runtimes, history and transfer areas. Data from the single-node version is
  migrated on first start.
- **Sign-in with the node's own accounts**; no manager password. Encrypted service accounts for
  background monitoring.
- Overview **live topology** of the active configuration (core and peers, transport, baseband,
  radios, cells) with live state and alarms.
- **Configuration** of the whole MO tree from the node's MOM: type-aware editors, create child,
  delete, actions; staged **changesets** committed as one NETCONF transaction with undo from
  History. Values are edited in place with a click; the MO tree collapses to a rail.
- **MO picker** for reference attributes (which classes fit and why, instances by parent, state,
  reserved-by, a link preview) and a **References** filter (all, or only unassigned).
- **Model documentation** on every MO and setting: descriptions, constraints, enum values,
  status, spec references and the model's validation rules.
- **MO graph**: the whole MO tree with containment, reference and reservedBy links and an
  integrity check.
- **NR deployment wizard** (SA, NSA/EN-DC or both), **bulk edit**, **model coverage** with a
  round-trip encoder audit.
- **Backups**: off-node vault with sha256 verification, backup policy, node scheduler, safety nets
  (failsafe, rollback timer), manager self-backup.
- **Statistics** in **Prometheus and Grafana**: `/metrics` exporter with PM history backfill, five
  provisioned dashboards.
- **Tasks**: 45 wizard-driven common changes (IP address, VLAN, routes, move all networking to
  another TN port, management / U-plane / C-plane separation, carrier aggregation, neighbour
  eNodeBs for X2 handover, EN-DC with an external gNodeB, uplink/downlink modulation per cell, PLMN, eNB ID, MME, EARFCN, PCI, TAC,
  bandwidth, power, NTP, sync priority, SNMP and more). Each run checks the node, takes a backup,
  applies journaled steps, verifies and can be undone; a rehearsal sends nothing.
- **Hardware discovery and inline prerequisites**: pickers and the create dialog offer hardware
  the node has but has no MO for (for example unconfigured TN ports) and list the MOs a new MO
  needs first, with a button to create each one in the same changeset.
- Terminals (moshell, ECLI, COLI, NETCONF), alarms, logs and diagnostics, software, licenses,
  files.
- **Published images** for linux/amd64 and linux/arm64 on `ghcr.io/paulmataruso/easyelementmanager`
  (`EEM_IMAGE` in `.env`) and a deploy bundle on each GitHub release.
- Step-by-step moshell installation guide (moshell itself is not included).
- New logo and identity, favicons, product page (`docs/index.html`), installation, configuration
  and architecture guides, CI workflow.

### Changed

- Renamed to EasyElementManager. Compose service and container `bbu-manager` →
  `easyelementmanager`; `bbu-prometheus` → `eem-prometheus`; `bbu-grafana` → `eem-grafana`;
  image `easyelementmanager:latest`. Grafana folder "EasyElementManager" (dashboard UIDs unchanged).
- Prometheus and Grafana volumes have explicit names `${EEM_VOLUME_PREFIX}_prometheus-data` and
  `${EEM_VOLUME_PREFIX}_grafana-data`.

### Upgrade notes

- Existing installs: set `EEM_VOLUME_PREFIX` to the old Compose project name to keep the
  Prometheus and Grafana data, and run `docker compose up -d --build --remove-orphans` so the old
  `bbu-manager` container (which holds ports 8090 and 2222) is removed. See
  [docs/INSTALL.md](docs/INSTALL.md#upgrading-from-bbu-manager-before-the-rename).
- Environment variables, `./data`, cookies, API paths and metric names are unchanged.

## [1.0.0]

- Single-node "BBU Manager": configuration browser and editor, alarms, PM statistics, logs,
  terminals, backups and software management for one Baseband node.

[Unreleased]: #unreleased
[2.0.0]: #200---2026-12-25
[1.0.0]: #100
