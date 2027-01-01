# Changelog

All notable changes are listed here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/); versions follow
[Semantic Versioning](https://semver.org/).

## [Unreleased]

## [2.21.1] - 2027-01-01

### Added
- **Output power in the Cells card.** The dashboard Cells table now has a **Tx power** column, showing each
  cell's configured maximum in watts and dBm, read from its sector carrier.
- **Richer topology cards.** Expanding a cell now also shows **Output power** (W · dBm), **Antennas** (e.g.
  `2T2R`) and **Cell range**; expanding a radio now also shows its **State** (oper · admin) and **RF ports**.

### Fixed
- **Output-power slider can now be dragged.** The context menu suppressed mouse-down on everything that
  wasn't a button, which stopped the range input's thumb from moving. Inputs and the power panel are now
  excluded, so the slider drags normally.
- **Cell range no longer shows `0.0 km`.** `cellRange` was divided by 1000 though it is already in
  kilometres; it now renders the raw value (e.g. `15 km`).

## [2.21.0] - 2027-01-01

### Added
- **Reboot from the toolbar.** Next to *Block RAN*: **Reboot BBU** restarts the baseband unit (reboots the
  whole node), and **Reboot radios** restarts only the radio units (shown when the node has separate radios).
  Both run the node's `restartUnit` action through the shared action dialog — real restart-rank and
  restart-reason choices and a typed confirmation — so nothing reboots without an explicit, deliberate step.

### Changed
- **Output power is now reachable from a cell, not just its carrier.** Right-clicking an LTE or NR cell now
  also offers **Output power…** (resolved to the cell's sector carrier), alongside the carrier itself.

### Fixed
- **Backups — removed the coloured side-tab on the danger panel.** The delete/retention panel used a thick
  accent border down one edge; it is now a plain hairline, consistent with the rest of the dark theme.

## [2.20.0] - 2027-01-01

### Added
- **Output power on a slider, straight from the diagram.** Right-click a radio carrier (LTE `SectorCarrier`
  or NR `NRSectorCarrier`) → **Output power…** opens a visual power slider inline in the context menu. It
  reads the carrier's current power and the radio's hardware limit, and applies the chosen value through the
  existing output-power task, so the cell is locked for the change and unlocked afterwards, a backup is taken
  first, and the change is undoable from the Tasks page.

### Changed
- **Tasks page is now a set of tables, not a card wall.** Each category (Network moves, Transport and IP,
  LTE cells, …) is its own table; every task is a row that expands in place to explain what it does — its
  purpose, a "how this works" note read from the node, the traffic impact and scope — with an **Open this
  task** button to start the wizard.
- **Default topology layout is now Symmetric (Compact).** New browsers open the diagram in the symmetric
  layout; anyone who has picked a layout keeps their choice.

## [2.19.0] - 2027-01-01

### Added
- **Set time-source priority** task (Transport and IP): rank the node's synchronization references
  (GPS/GNSS, NTP, SyncE, PTP) by priority, and — when the node has no GPS reference yet — provision the
  whole GNSS chain (the sync port, a `TimeSyncIO` and an unlocked GNSS reference) in one backed-up change.
  A reference's type is derived by the node from what it connects to, so the task builds the right
  encapsulation instead of asking for a type.
- **Break a bridge** task (`bridge-remove`): tear a VLAN bridge down and move the IP back onto a single
  port — the inverse of the VLAN-trunk task.
- **Device editing on the Devices page**: rename a node and change its IP/host, service ports
  (NETCONF/ECLI/COLI/SFTP/HTTPS) and node credentials in place; the Edit button is always available.

### Changed
- **Professional visual refactor across the whole app (dark theme kept).** Removed the glassmorphism
  blur, the dotted background mesh and page gradient, the status-pip glow halos, and the oversized
  drop-shadows and gloss highlights; panels are now flat solid surfaces with hairline borders, and real
  depth is reserved for surfaces that actually float (modals, drawers, toasts, tooltips). The topology
  diagram is unchanged.
- **Fleet page rebuilt into a status wallboard** — a worst-wins status banner, a fleet KPI band (nodes
  online, cells up, critical/major alarms) and an enriched node grid; `/api/fleet` now also reports cell
  totals, monitored/reporting counts and a node-health breakdown.
- **VLAN-trunk task redesigned** — bridge any number of ports, choose which IP terminates on the bridge
  (the BVI) or keep it layer-2-only, with an in-form explanation of the bridge/BVI concept; the blocking
  link-check was removed so a trunk can be configured before the cables are plugged in.

## [2.18.0] - 2026-12-31

### Added
- **Connected UEs** (Monitor → Connected UEs): a live, per-UE view read straight from the node over COLI.
  Each attached UE is listed with the identifiers the radio node actually holds — S-TMSI, C-RNTI, the MME
  UE-S1AP IDs, PLMN (MCC-MNC) and SPID — together with its EN-DC capability, serving and secondary (carrier-
  aggregation) cells, and its data radio bearers (E-RAB, QCI, ARP, GBR). Expanding a UE pulls its live radio
  measurements (RSRP/RSRQ/CQI/timing advance) and capabilities on demand. The eNodeB holds no subscriber IMSI
  — that lives in the core — so the page says so and identifies UEs the way the node can. The raw COLI output
  is always one click away, and the page only reads: no UE trace or other commands are issued.

### Changed
- **RF tuning advisor — deeper analysis.** The advisor now reads fifteen KPIs per cell (adding cell
  availability, S1/E-RAB/added-E-RAB setup success, uplink throughput, DL latency, uplink loss and EN-DC
  setup) alongside per-cell activity — mean concurrent UEs, DL/UL volume and ROP count — so a recommendation
  is drawn from a cell that was actually loaded, not an idle or locked sector. New checks cover UE-context
  drop, cell downtime, latency, uplink quality, EN-DC, low throughput under load, an accessibility breakdown
  that names the weakest setup stage, and a DRX-profile-versus-drxActive sanity check. Still advisory: every
  change is staged for review, never applied automatically.

### Fixed
- **Config-drift detection no longer reports the node's own system-created MOs as outside changes.** MOs the
  model marks `systemCreated` (for example `PmUlInterferenceReport`, which the node creates per RF branch when
  the Uplink Interference Reporting licence is active) are created and removed by the node itself. Their bare
  appearance or disappearance is now hidden from change reports and detection, the same way active-alarm MOs
  already are, so the Changes module stops flagging them as changes made outside this manager.

## [2.17.0] - 2026-12-30

### Added
- **Active UEs per cell on the Overview diagram.** Each LTE cell card now shows a connected-UE count
  next to its status. RadioNode reports no real-time per-cell UE gauge, so the figure is the average
  number of RRC-connected UEs over the latest 15-minute PM period, derived from `pmSessionTimeUe`
  (aggregate UE connected-session seconds) ÷ ROP length; it reads 0 on an idle cell and rises with
  traffic. The card's detail popup shows the precise average.

## [2.16.0] - 2026-12-30

### Added
- **Carrier aggregation on the Overview diagram.** Cells that aggregate together are wrapped in a labelled box
  tagged with the standard 3GPP CA configuration name (for example `CA_2A-48A`), worked out from each cell's band
  and bandwidth class (one carrier per band is class A, contiguous carriers step C, D, E…); each aggregated cell
  also gets a ring. A **Break CA** button on the box stages the teardown — every SCell candidate under the PCell
  goes back to `sCellCandidate = NOT_ALLOWED`, and any supplementary-downlink `isDlOnly` is cleared — into the
  changeset for review, so aggregation is undone only when you commit. The frequency and neighbour relations are
  left in place (they also serve handover). The box is drawn in every diagram layout.

## [2.15.0] - 2026-12-30

A release about diagnosing and operating a node, not only configuring it: a timing doctor, a
root-cause explainer, the node's own self-test, outbound alerting, config-drift checks and a
packet capture; plus guided pages for the transport features that still lived only in the setup
wizard. Everything that changes a node is staged to one reviewable changeset and committed as a
single transaction, as before; the two exceptions are called out below.

### Added

- **Synchronization (Sync Doctor)** (Configure → Synchronization): the whole timing chain in one
  panel. The reference-priority chain as a diagram with each reference tile coloured by
  availability, the RadioEquipmentClock state (`radioClockState`, operational and settled quality),
  NtpFrequencySync and PTP detail, and a live COLI section for the stratum, offset and packet delay
  the MOs do not expose. Status codes are turned into a findings list, each with a plain-English
  cause and a suggested fix. Refreshes every 30 s.
- **Diagnostics — "Why is this red?"** (Monitor → Diagnostics): given a failed or degraded MO, it
  walks the dependency graph from the symptom to the deepest MO that is actually at fault, shows the
  symptom-to-root-cause hops, correlates them with the governing active alarm, and renders a
  diagnosis read from the node's own model text. Reached from a **Why is this red?** button on the
  Alarms detail pane and the same item in the topology right-click menu (only on warning and
  critical cards).
- **Diagnostics — guided runbooks** (same page): a library of scripted, read-mostly diagnostic
  runbooks, one per common fault. Pick a runbook and an optional target MO, run it, and see the
  evidence trail and a verdict.
- **Node self-test** (Monitor → Self-test): a Run button drives the node's own HealthCheckM / HcRule
  framework (the job-based RcsHcm model) and shows a per-rule pass/fail table with the node's own
  detail text.
- **SyncE** (Configure → SyncE): MO-level configuration of Synchronous Ethernet input —
  Synchronization (`telecomStandard`, `fixedPosition`), SyncEthInput (its Ethernet-port
  `encapsulation`, with the read-only status alongside) and RadioEquipmentClock
  (`selectionProcessMode`, `freqDeviationThreshold`, `bfnOffset`), with the live clock state shown.
  The model has no SyncE output object, so input is what is configured.
- **OSPF** (Configure → OSPF): configuration of Ospfv2 (router id, reference bandwidth, admin
  distances, hold times), its Areas, their Interface / Stub / Nssa children and Redistribute.
  IPv4 only; the model has no OSPFv3.
- **IPsec** (Configure → IPsec): one form stages the whole RtnIpsec tree — IpsecProposalProfile,
  Ikev2PolicyProfile, PeerIPv4, IpsecTunnel, Ikev2Session and IpsecPolicy — from a name, router,
  local address, peer gateway, local and remote subnets and optional credential and trust category,
  with crypto defaults of AES-256-CBC / SHA2-256 / DH-14. A certificate card installs CA trust from a
  URI, stages a TrustCategory and NodeCredential, installs a `.p12` from a URI or runs online CMPv2
  enrolment, and flags that the certificate is a prerequisite for the tunnel to come up.
- **Carrier aggregation page** (Configure → Carrier aggregation): pick a PCell and one or more
  SCells, each DL+UL, DL-only or auto, and stage the whole setup as one changeset — SCell
  `isDlOnly`, the EUtranFrequency for each SCell downlink, EUtranFreqRelation, the EUtranCellRelation
  flags (`sCellCandidate`, `asmSCellDlOnlyAllowed`) and mode-aware CarrierAggregationFunction
  settings. Frequencies shared across the batch are created once.
- **RF tuning advisor** (Configure → RF tuning advisor): reads each cell's KPIs (accessibility,
  RRC / ERAB / UE-context, handover success, downlink throughput) over a chosen window and pairs
  them with the live mobility settings (UeMeasControl A3/A5 offsets, hysteresis, time-to-trigger,
  `qRxLevMin`, DRX), then emits ranked recommendations, each with a rationale, a stated confidence
  and a stageable change.
- **Fast Lab** (Configure → Fast Lab): one-shot provisioning of a fresh BBU — TN port (all physical
  TN ports offered), node IP and optional gateway, MME IP, a node-wide TAC, and per-radio PCI,
  EARFCN, bandwidth, 256-QAM and power, with "auto-configure CA" and "leave unlocked" options. It
  stages transport, S1/MME and every cell's settings as one changeset, locking and unlocking per
  cell for the attributes that need it. (Renamed from "Fast lab config".)
- **Alerting** (Tools → Alerting): outbound notifications over email (SMTP), Slack and generic
  webhook, each with a Test button; alarm-severity rules and KPI-threshold rules (a KPI id with an
  optional per-cell scope); and a persisted notification log.
- **Compliance** (Maintain → Compliance): capture a golden baseline from the live node, check the
  running configuration against it, list the drift, and **Stage remediation** to build the
  corrections into a changeset for review. Nothing is applied automatically.
- **Fleet view** (from the landing device selector): an at-a-glance state of every added node, with
  a NOC **wallboard** variant that refreshes every 15 s.
- **Packet capture** (Tools → Packet capture): run a capture on a chosen interface with protocol
  filters (the node's `ip-dump` COLI command) and read it in a three-pane, Wireshark-style viewer —
  a packet list, a collapsible decode tree (Frame, Ethernet, IPv4 with checksum, IPv6, ARP, TCP,
  UDP, SCTP, ICMP, each field tied to its byte offset) and a hex pane with field-to-byte
  highlighting. A real `.pcap` is synthesised (it opens in Wireshark or tshark); download as pcap,
  text or JSON. Saved captures can be viewed, downloaded or deleted.
- **Rename a create-only MO** (topology right-click → Rename…): works out the full blast radius of
  renaming a create-only MO — its subtree and every MO that refers to it — shows a reviewable plan
  (the old→new DN map, what is created, repointed and deleted), refuses with a reason when it cannot
  be done safely, and applies it atomically behind a type-to-confirm box, with undo.
- **Transport — Guided setup** (Configure → Transport, a new tab): guided IPv6 dual-stack, SyncE on
  an Ethernet port and an Ospfv2 instance, each validated and previewed before it is staged. The IP
  tab also gained a live routing-table view.
- **Site report — licences** (Monitor → Site report): the licences section is now three tables —
  active and enabled, licensed but not active (can be turned on with no new key) and not licensed
  (a key is needed) — each with a note on what it means.
- **Block RAN** (header, every page): an emergency RF cut that locks every LTE and NR cell and
  flashes red until it is released. This is applied live, not staged, behind a "BLOCK"
  type-to-confirm; RF state is polled every 10 s.
- **Cancel pending** (header): discard every staged change at once, after a confirmation.

### Changed

- **MO attribute editor** (Configuration and Bulk edit): each attribute's description is now a
  full-width caption below the name, value and type, with the whole text shown and a Descriptions
  toggle; an editable value is always a bordered input box instead of appearing only on hover.
- **New identity**: refreshed logo, marks, favicons, app icons and social-preview image.
- Site-report tiles use a status dot instead of a left-accent bar.

## [2.10.0] - 2026-12-27

### Added
- **Edit button on the diagram's cards.** Each main card on the Overview diagram (cell, sector carrier, router,
  MME/AMF, NTP, sync reference, baseband, radio, IRU, peer, TN port) has an Edit button (shown on hover or focus,
  always on touch screens; also the E key on a focused card and "Edit settings…" in the right-click menu). It opens a
  short form with just that card's settings, read live from the node and typed and described by the node's model:
  - Cell: name, frequencies, bandwidth, PCI, TAC, cell id, downlink/uplink QAM, minimum RX level, and its sector
    carrier's output power. NR cell: PCI, TAC, SSB, QAM and its NR sector carrier.
  - Router: interface MTU, IPv4 address, VLAN id and the default gateway. MME: addresses. NTP: server. Sync: priority
    and quality level, and the NTP server of an NTP frequency reference. Radio: RF port VSWR supervision. Baseband:
    node name and site location.
  - Only changed values are sent, as one transaction after a confirmation that lists each old and new value; it is
    journaled and can be undone from History. Changes that need a lock say so. A change to the address, VLAN, MTU
    or gateway the manager reaches the node through gets a warning first.
- **Modulation on the diagram.** LTE and NR cell cards show how far up the downlink and uplink modulation goes
  (16, 64 or 256-QAM), worked out from the cell's settings, whether the feature is licensed and active, and whether
  the radio supports it. A setting that the hardware or licence holds back is marked, and the tooltip explains why.
- **Power slider.** Every output-power field (Configuration, Create, the Edit form, the power tasks, the NR wizard
  and the site generator) has a slider next to the number field. Its scale is marked in W and dBm, and the readout
  also gives mW. The slider ends at the radio's hardware power (availableHwOutputPower) when that is known, with a
  warning above it.

### Changed
- Text settings with a format in the model (addresses, for example) are checked before they are sent, and the hint
  says "IPv4 address, e.g. 192.0.2.1" instead of showing the raw pattern.

## [2.9.0] - 2026-12-27

### Added
- **Site generator, Expert mode: the whole model.** Add setting now opens every class of the node's model as a tree
  from ManagedElement (following what contains what), with search by name or description. Each class shows what it
  is, whether you create it or the node does, and how many settings it has. Any class becomes a form:
  - Where it goes: create a new one under a parent the new node will have, or change one it has. When there is no
    parent yet, "Add a <parent> first" puts a form for it above; the child follows the parent's id.
  - Settings: the required ones first (when it is created), then every other writable attribute with its type,
    unit and the model's description; tick one to set it, with filters for name, description and "only the ones
    set".
  - References offer the MOs the new node will have (its own and the ones the files create), not the connected
    node's.
  - Checks: the parent and the MO being changed must be on the new node, the id must be valid, and a new MO needs
    every mandatory attribute.
- The ready-made blocks stay, as a second tab of the same dialog; "Same setting on every cell" uses the same
  settings form.

### Changed
- Struct values with no member set count as unset, and unset members are not written.

## [2.8.0] - 2026-12-27

### Added
- **Site generator, Expert mode**: the Advanced wizard plus **Add setting** on each step. Each block does one whole
  job and writes every MO it needs, placed in the file for its area; an MO the files already write gets the extra
  attributes on its first write.
  - Node & access: more maintenance users; SNMP (agent, v2c and v3 managers); management ports and OAM DSCP; login
    banner and failed-login wait; log upload to SFTP.
  - Transport: synchronization from GPS on the SYNC port or from an NTP server (sync port, time input, radio clock
    and its reference).
  - Radios & sectors: external alarm inputs; VSWR and antenna supervision on every RF port.
  - LTE: feature activation (the connected node's feature list, with what is active and licensed there); X2
    neighbour eNodeBs; neighbour relations both ways between the site's cells; the same attributes on every cell.
  - Any step: any attribute of any MO, typed by the model, on an MO the files write or a new one under it.
- Explanations everywhere: every block field has help, every block lists each MO it writes and what it is for, the
  typed editors show the model's description of each class and attribute, and a new **Explain** tab (in every
  mode) describes every MO and attribute in the generated files. Every field of the existing forms has a hint.

### Fixed
- moshell files no longer put a value with line breaks on one line; it stays in the NETCONF file, with a note.

## [2.7.0] - 2026-12-27

### Added
- **Site generator** (Configure > Site generator): integration files for a new node, written and checked against
  the connected node's own model. Nothing is sent to a node.
  - **Remote management**: one short form gives a factory-fresh BBU just enough to be reached for moshell work. It
    covers the maintenance user, NTP and time zone, OAM port and speed, VLAN, address, gateway and DNS, the OAM
    access point and the node name. The licence fingerprint is optional and goes in its own first session.
  - **Simple** wizard: the whole site, using defaults.
    - Equipment: radios with 2 or 4 branches, or an IRU with Radio Dots on chosen RDI ports, and the baseband RI port
      each one is cabled to.
    - LTE: the eNodeB with PLMN and eNB id, S1 on the OAM address, and the MMEs.
    - Cells: chosen by band and EARFCN (shown in MHz), with bandwidth, PCI, cell id, TAC, antennas and power, and
      the TDD subframe settings this release allows.
  - **Advanced** wizard: the same, with every option. Several ports, routers, interfaces and addresses; static
    routes and DHCP; transport licences and QoS marking; all ids and RF ports; carrier ids and RACH root; the S1
    address; the NETCONF element style, session layout and ebase version; and custom MO attributes.
  - Files: Site Basic, Site Equipment, LTE radio network and a separate cell-unlock file, all as NETCONF session
    scripts; the LMT Site Installation file; and the same changes as a moshell command file, which creates parents
    first and sets cross-references last.
  - Checks: every file is parsed back and checked the way imported config files are: classes, attributes, values,
    mandatory attributes and references.
  - Download: one zip with a README and the site values as CIQ variables.
  - **Start from this node** fills the form from the connected node's setup: transport, NTP, user name, sectors,
    eNodeB, MMEs and cells. It never reads a password.
  - Integration Unlock and Emergency Unlock are never written.

## [2.6.0] - 2026-12-26

### Added
- **Right-click menu on the topology diagram.** Right-click, long-press, or press the Context Menu key (or
  Shift+F10) on any box, port light or link line for its common tasks: lock, unlock and soft-lock; restart a radio
  (typed confirmation) or the node (an extra warning first); the unit's alarms; its other model actions; the matching
  task wizards (PCI, EARFCN, TAC, speed and duplex, NTP and MME addresses, NR cell tasks, …); and links to its
  Configuration page, its app page and everything connected to it. Items appear only when the node's model allows
  them; the rest are greyed with the reason. Service-affecting items are red, sit below a divider, and are never the
  first focused item. Every change goes through the app's usual confirmation and is journaled and undoable. The same
  menu is on the Table view rows.

## [2.5.0] - 2026-12-26

### Added
- **Changes page: change reports on demand.** Compare any two configurations: saved ones (read now, pin, name and
  note), automatic snapshots, the manager's read at each node backup, an imported JSON export, or the running
  configuration read now. Each change shows the MO, attribute, before and after, grouped by area, and who made it:
  the journal entry through this manager, "possibly a console command", or "not made through this manager".
  Configuration only by default, with an "Include state" switch; values the node changes by itself are hidden.
  Export the report as a standalone HTML page (prints to PDF), CSV or JSON.
- **Detection of outside changes**: after each automatic snapshot, changes the journal does not explain are
  recorded (also those made while the manager was down), the two snapshots are kept until you acknowledge the
  record, and the Overview shows a notice that links to the report. On by default, per device.
- **Site report** (Monitor → Site report): one printable document read fresh from the node: cover, summary,
  hardware with SFPs and radios, software with releases, licences, cells and sectors, transport, alarms, backups
  and recent changes. Sections can be switched off; Print / Save as PDF (A4 or Letter, page numbers) or download a
  single offline HTML file.
- **Upgrade packages with their release** on the File server and Software pages: each package shows its release
  (e.g. 24.Q2, read from the package description or its NMS file), whether it is complete, its MD5 check and
  whether it supports every unit on this node, with a per-unit table. Upload a package zip (plain or signed) and it is
  checked (signature manifest, description, files, MD5, hardware) before it is unpacked on the server; a package
  that fails is not added and the reason is shown. The upgrade task only offers packages that pass. File lists in
  the upgrade folder show the release too.
- **Radio pictures on cells**: the Overview's Cells card and the Radio page's sector table show the radio unit
  behind each cell or sector, with its picture and name.
- **Fields with several items as small tables**: in an MO's attributes (and staged changes), a struct such as
  `productData` is a member/value table, and a list of structs (such as `additionalPlmnList`) is a table with one
  row per item. Member descriptions show on hover. On phones the member names sit above their values.

### Changed
- A bundled hardware photo is only shown for the exact model it shows. The Radio 4479 photo no longer stands in
  for other radios (such as the Radio 2208), and the AIR photo, whose exact model is unknown, was removed. Other
  units show an outline until you add your own photo (Equipment → Units → Add photo).

### Fixed
- Reads that asked for a class and a class under it in one request (for example units and their SFP modules)
  lost every parent without that child: the node answers such a request with only the parents that have it.
  These paths are now read in separate requests.
- The manager's version is available inside the container (`EEM_VERSION`), shown on the site report's cover.
- Configuration on phones: the attribute table left the value column 0 px wide, and the attribute list had about
  120 px of height under the detail header. The Type column is hidden on phones and the page scrolls instead.
- Upgrade task: real Ericsson packages write the product number as `CXP9024418_15` in their description; it is now
  read as `CXP9024418/15`, so the task names the upgrade package the way the node does (`UpgradePackage=CXP9024418/15-…`).

## [2.4.0] - 2026-12-26

### Added
- **Guided software upgrade** (task "Upgrade the node software", also from the Software page): from a package on this
  manager's file server, or one already on the node, through create, prepare (download), verify, activate (the node
  restarts) and confirm before the fallback timer runs out, with progress from the node. Stop after prepare or verify
  to activate later; confirm automatically or leave it to you, with the fallback deadline shown. Activation needs the
  typed text `UPGRADE <revision>` and takes a backup first; failures show the node's reason and the state it is left
  in; a run in progress continues across the restart. The running package is refused.
- **File server page**: this manager's SFTP server, seen from the node's side. Address and port (it can listen on one
  address, e.g. `192.0.2.10`), login for other SFTP clients, host key, recent activity (logins, downloads, uploads,
  files the node asked for that are not here), disk space; the node's software paths (`SwM.defaultUri`, each upgrade package's location) and whether they point
  here, with a journaled "Point here" change; upgrade packages on the server (upload and unpack); the
  "Software Management Lost Connection to File Server" alarm explained.
- Setting `sftp_server_host` (environment `SFTP_SERVER_HOST`, Settings, File server page): the address the SFTP server
  listens on; when set it is also the address the node is given. Changing address or port restarts the server.
- **Hardware pictures** in the Overview's Hardware card and on the Equipment page (a new Units card): freely licensed
  photos for the Radio and AIR families (Wikimedia Commons, credited in the app and in
  `frontend/src/components/gear/CREDITS.md`), a plain silhouette for others, and your own photo per product
  ("Add photo" on a unit), kept in this installation's data folder only.
- Simulation mode simulates the SwM state machine (timed prepare, verify, activation with a restart, confirm,
  fallback, injected failures) for testing upgrades without a node.

### Changed
- Tasks: a run can skip the backup with a stated reason; typed confirmation for disruptive changes that keep the
  connection; runs with only actions no longer offer an Undo they cannot do.

### Fixed
- Refresh on the Overview and Alarms pages gave no sign of working when nothing had changed; it now shows
  "Reading…" and then "Updated <time>" (the time the data was read from the node).
- SFTP uploads and downloads were told apart by the wrong flags (a download was logged as an upload).

## [2.3.1] - 2026-12-26

### Fixed
- **Changes now reach the node straight away.** Ericsson COM commits a NETCONF session's edits only when that session
  closes: another session (moshell, ENM, the node's own applications) does not see an edit answered `<ok/>` until then.
  The manager sent edits on its long-lived pooled sessions, so a change could stay uncommitted until that session was
  recycled, while the manager's own reads already showed it (seen with the software paths in `SwM`; changes were
  committed later, when the session closed, and none was lost). Every edit now runs on its own session, closed (=
  committed) before the result is reported; a refusal at that point is reported as an error. Actions and the NETCONF
  console also report a refusal on commit, and the confirmed-commit path (nodes with a candidate datastore) never
  uses a pooled session.
- After a commit, a value the node still shows unchanged is reported as a warning (change set, quick actions, task
  runs) instead of a silent success.

## [2.3.0] - 2026-12-26

5G (NR) configuration support: the manager can now create, change, import, export and remove everything a 5G site
needs. A node still needs an NR licence before a gNodeB carries traffic; the tasks and the wizard show the licences
and features each change needs.

### Added

- **5G cell tasks** (NR cells, 16): lock / unlock / shut down, name, NR-ARFCN, bandwidth, power, SSB (frequency,
  periodicity, measurement window), subcarrier spacing, TDD slot pattern and LTE coexistence, cell range, 256-QAM,
  cell id, cell PLMNs, gNodeB PLMN, PCI, TAC and gNodeB id. Bands, rasters, SSB positions and lock needs come from
  the radios' own NR bands and the node's model, and the CU cell, NR frequency, relations and the LTE side's EN-DC
  records follow each change.
- **5G core and neighbour tasks** (9): add, change and remove an AMF; the NG address; neighbour gNodeBs over Xn with
  their cells, frequencies and relations; NR to LTE neighbours; LTE to NR relations; removing a neighbour gNodeB or
  eNodeB. Missing prerequisites (endpoint resources, SCTP endpoints, frequencies) are created in the same run.
- **5G site tasks** (5): add an NR cell on any radio that supports the band, move an NR carrier to another radio,
  choose the gNodeB's local addresses, remove an NR cell, and remove the whole gNodeB (typed confirmation). Removal
  goes one MO per change, so undo rebuilds everything.
- **Radio page**: *NR neighbours* (per NR cell its frequencies, NR and LTE neighbours; neighbour gNodeBs and eNodeBs
  with their links; LTE to NR relations) and *NR links* (NG, F1, Xn, X2 with state, lock / unlock and the matching
  task).
- **Config files** page: import NETCONF session scripts, plain `<config>` files, 3GPP Bulk CM and zipped integration
  packages. Every MO is checked against the node (create, change, unchanged, or why it is refused: model, existing
  or missing MOs, references, system-created MOs); site values (CIQ placeholders, node name, PLMN, IDs, frequencies,
  sector, addresses, new names) can be replaced; the chosen changes go to the changeset. Export the NR site, the LTE
  radio network or any subtrees as a NETCONF session or Bulk CM file. Files with DTDs or entities, unsafe archives
  and oversized input are refused; secrets are masked.
- **NR deployment wizard: the gNodeB's own address, inline.** Every address list offers *New address on an
  interface…*, which plans an AddressIPv4 created with the rest of the deployment. EN-DC on a node with one address
  no longer means leaving the wizard: the eNodeB dials a gNodeB on X2AP port 36422, which its own endpoint already
  binds. Checks can carry a one-click fix.
- **EN-DC task**: creates the gNodeB's X2 local endpoint itself when it is missing.
- Task links can open a task on a given target (`?target=`).
- **Simulation mode** (development only): `EEM_SIMULATE` names a file of extra MOs (for example a 5G site from
  `tools/sim/nr_site.py`) merged into the index as if the node had them. Commits, tasks, undo and actions are checked
  like the node would and applied to an in-memory copy; nothing but reads reaches the node. See
  docs/ARCHITECTURE.md. `tools/sim/examples/` holds made-up files for the configuration import.

### Fixed

- **A node with a gNodeB lost its gNB-CU-CP and gNB-CU-UP rows and its Xn peers in the live topology**: the NR model
  stores the PLMN as text ("010"), and the diagram expected numbers. Tasks showed such an MNC without its leading
  zero.
- **Undo of a task run failed its verification** when the run created an MO and then changed it (for example adding
  an MME and unlocking it, or the EN-DC X2 link), or deleted and re-created one.
- **NR deployment wizard**: a new NRFrequency is named `arfcn-scs-periodicity-offset-duration` as the model requires
  (the short form only when the NR network allows it), and an existing one with the same SSB is reused.
- **Live topology**: a gNodeB or eNodeB whose core links are all locked (a new site, maintenance) is shown as degraded
  instead of failed.
- **Tasks page**: list fields honour unavailable choices and show why; long names in warnings and change lists wrap
  on phones instead of scrolling the page sideways; the licences and features list no longer clips its text.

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
[2.21.0]: #2210---2027-01-01
[2.20.0]: #2200---2027-01-01
[2.19.0]: #2190---2027-01-01
[2.18.0]: #2180---2026-12-31
[2.17.0]: #2170---2026-12-30
[2.16.0]: #2160---2026-12-30
[2.15.0]: #2150---2026-12-30
[2.0.0]: #200---2026-12-25
[1.0.0]: #100
