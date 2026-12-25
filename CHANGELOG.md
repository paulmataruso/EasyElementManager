# Changelog

All notable changes are listed here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/); versions follow
[Semantic Versioning](https://semver.org/).

## [Unreleased]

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
