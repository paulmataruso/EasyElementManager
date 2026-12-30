# Proposed Features — Design Specs

Design specs for the next wave of EasyElementManager features. EEM today is an excellent
**configuration** manager (model-driven browser, 100+ task/NR wizards, changesets with undo, site
generator, backups). The whitespace is the **operate / diagnose / fleet** side: telling the operator
*why* something is wrong, running the node's own diagnostics, doing it across more than one node, and
reaching out when something breaks.

These seven features share a theme and, in three cases, a common engine (see
[Shared: the diagnostics engine](#shared-the-diagnostics-engine)). They are written to reuse EEM's
existing building blocks rather than add parallel machinery:

| Reused building block | Module |
|---|---|
| Read-only COLI diagnostics (port 4192) | `ssh.py` `ColiRunner`, catalog in `logs.py` |
| MO reads / subtrees / split gets | `node.py` `Node.multi_get`, the MO index |
| availabilityStatus → tone mapping | `topology.py` (`_CRIT` / `_WARN`, "Dependency failed/locked") |
| reference / reservedBy graph | `mograph.py`, `components/MoGraph*` |
| Guided, backed-up, journaled, undoable runs | `tasks.py` (`backups.start_job`, phases `edit`/`action`/`check`/`fixup`) |
| Live node events (AVC, alarms, create/delete) | `notify.py` `NotificationListener` |
| State + KPIs as series; thresholds | `metrics.py` (`bbu_*`), `pm.py` |
| Full-config snapshots + change reports | `changes.py`, `node.py` snapshots |
| Per-device SQLite (journal, events, kv) | `db.py` |

Conventions assumed below: one new backend module per feature with an `APIRouter` under `/api/…`
(as every page has today), one new page under `frontend/src/pages/` plus shared components, and
anything that *writes* to a node goes through the existing changeset / `tasks.py` job pipeline
(backup first, journaled, undoable, typed confirmation for service-affecting actions). Effort is a
T-shirt size with the reasoning, not a schedule.

---

## Shared: the diagnostics engine

Features **1 (Sync Doctor)**, **2 (Root-cause explainer)** and **6 (Guided runbooks)** are three
faces of one thing: *read evidence, interpret it against the model, name a cause, suggest a fix*.
Build the engine once.

**`backend/app/diag.py`** — a small rules framework, deliberately shaped like `tasks.py` but
read-only by default:

- **Evidence collectors**: named, cached, read-only. An MO-attribute collector (over `node.multi_get`),
  a COLI collector (over `ColiRunner`, from the `logs.py` catalog), a notification/alarm collector
  (active `AlarmLog` + the live feed). Each records *what it read and from where*, so every verdict is
  traceable (this mirrors how REA-style evidence is cited — the operator can always see the raw read
  behind a conclusion).
- **Rules**: `when(evidence) -> Finding`. A `Finding` has severity, a one-line cause, the MO(s) and
  attribute values it is based on, a plain-English explanation sourced from the **node's own model
  text** (EEM already surfaces per-attribute descriptions and the 625 validation rules — reuse that
  corpus so explanations stay version-accurate), and an optional **suggested action** that is either
  advisory or a handle to a `tasks.py` plan.
- **Verdicts carry provenance**, never bare strings: `{cause, severity, evidence[], modelRefs[], fix?}`.

Rules are small and testable; the engine is what features 1/2/6 call. This is the single most
leveraged piece of work here — do it first.

---

## 1. Sync Doctor  *(recommended first feature)*

**Problem.** Synchronization faults are a top operational pain and the hardest to read: the symptom
("Dependency failed", a cell that will not settle) is far from the cause (an NTP server whose stratum
is too high to be a frequency reference). Today EEM reads GPS (`/netsync/gpsstatus`) but has no
consolidated sync view, so diagnosis is a manual walk of three MOs plus COLI.

**What it does.** One panel that reads the whole timing chain, shows its state as a diagram, and
translates the status codes into a cause and a fix.

**Data sources** (all already reachable):

- `Transport=1,Synchronization=1,RadioEquipmentClock=1` — `radioClockState`
  (`RNT_TIME_LOCKED` / `FREQUENCY_HOLDOVER` / …), `clockOperQuality`, `clockSettledQuality`,
  `radioClockPriorityTable`, `selectionProcessMode`.
- `…,RadioEquipmentClockReference=*` — `syncRefType` (`GNSS_RECEIVER`, `NTP_FREQUENCY`, `PTP`, …),
  `referenceStatus` (`NO_FAULT` / `NTP_FAULT` / …), `operQualityLevel`, `receivedQualityLevel`,
  `availabilityStatus`, `administrativeState`, `priority`.
- `Transport=1,Ntp=1,NtpFrequencySync=*` — `ntpFrequencySyncStatus` (`LOW_STRATUM`, …),
  `syncServerNtpIpAddress`, `addressIPv4Reference`, `dscp`, `operationalState`.
- PTP equivalents where present; `TimeSyncIO` / `FrequencySyncIO`; GNSS via `/netsync/gpsstatus`.
- COLI runtime detail: `/netsync/synccentral`, `/netsync/syncntpcentral`, `/netsync/syncptpcentral`
  (already in the `logs.py` COLI catalog) — these carry the live stratum / offset / packet-delay
  numbers the MOs do not expose.

**Interpretation (engine rules).** e.g. `NtpFrequencySync.ntpFrequencySyncStatus = LOW_STRATUM`
→ *"NTP server `<addr>` stratum is too high to qualify as a frequency reference. NTP-frequency sync
needs a low-stratum (effectively stratum-1, GPS/PTP-disciplined) source. Fix the server, point
`NtpFrequencySync` at a qualified one, or give this node GPS."* Each rule names the exact attribute
it read.

**UX.** A **Sync** section on the Equipment page (`pages/Equipment.tsx`, the "Equipment & sync" area)
or its own `pages/Sync.tsx`: the reference-priority chain as a small diagram (reuse `topo/`
primitives), each reference tile coloured by `topology.py` tones, the clock state, and a findings
list with cause + suggested fix. A "copy evidence" button emits the raw reads to hand to whoever owns
the NTP/PTP/GNSS source. Where a fix maps to a task (e.g. *NTP*, *sync priority* — both exist in
`tasks.py`), link straight to it.

**Backend.** `sync.py` (`/api/sync`): one assembled read of the chain + COLI detail, cached briefly,
returning the engine's findings. No writes of its own; remediation is existing tasks.

**Reuses.** `diag.py`, `ColiRunner`, `node.multi_get`, `topology.py` tones, model text, `tasks.py`.
**Effort: M** (mostly rules + one read assembler + a focused panel). **Depends on:** the engine.

---

## 2. Alarm & availabilityStatus root-cause explainer

**Problem.** A "Dependency, failed" / `DEPENDENCY_FAILED` is raised on a *dependent* MO, not on the
resource that actually failed. Operators chase the wrong object (e.g. a transport-port change for a
fault that is really in the sync chain). EEM already colours MOs by `availabilityStatus` and has the
reference / reservedBy graph — it just does not connect the two.

**What it does.** "Why is this red?" on any failed/degraded MO (a topology box, an alarm row, an MO
in the tree): walk the dependency graph to the **root-cause MO**, tie it to the alarm that reports it,
and explain it.

**Algorithm.**
1. Start at the flagged MO (critical/warn tone from `topology.py`).
2. Walk `reservedBy` / reference edges *downward* through `mograph.py`'s graph to the operational
   resources it depends on; find the deepest MO that is itself failed/degraded with no failed
   dependency of its own → the root cause.
3. Correlate with active alarms (`AlarmLog`) by MO DN and `probableCause` / `specificProblem`.
4. Run `diag.py` rules on the root-cause MO for the plain-English cause and suggested fix.

**UX.** A "Why is this red?" action in three places that already exist: the topology context menu
(`topo/ContextMenu.tsx`), the Alarms page (`pages/Alarms.tsx`), and the MO graph
(`components/MoGraph*`, which already has an integrity check for dangling references — extend its
overlay to highlight the failed chain). Output: the chain from symptom → root cause, the governing
alarm, the explanation, and a fix link.

**Backend.** Extend `mograph.py` (or a thin `diag.py` helper) with a dependency-walk endpoint
`/api/diag/root-cause?dn=…`.

**Reuses.** `mograph.py`, `topology.py`, `AlarmLog`, `diag.py`.
**Effort: M.** **Depends on:** the engine; pairs with #6.

---

## 3. Node self-test: run HealthCheckM / HcRules

**Problem.** The node ships its own health-check framework — `SystemFunctions=1,HealthCheckM=1` with
~40 `HcRule` MOs (`…CheckSynchronizationReference`, `…CheckS1LinkStatus`,
`…CheckRiSfpModuleValidation`, `…CheckFruStatus`, …). EEM never runs it; it only appears as an icon in
the MO graph and as `HealthCheckLog` in the log catalog. This is high value for low effort — the node
does the work.

**What it does.** A "Run health check" button that triggers the node's checks and renders a pass/fail
self-test report, per rule, with the node's own detail text, and (via the engine) a suggested fix for
each failure.

**Mechanism.** Invoke the `HealthCheckM` run action (confirm the exact action name and parameters —
e.g. run-all vs. per-`HcRule` — from the node's MOM via the existing MOM parser; EEM calls any action
generically through `Node.action`). Poll the resulting state / read `HealthCheckLog` over the existing
log pipeline, and present results per `HcRule`.

**UX.** New `pages/Health.tsx` (or a card on the Dashboard and a section in the Site report): run,
progress, a table of rules with status + detail, failures expandable to an engine finding. Schedule
it via feature #4/#7's scheduler or the existing backup-policy scheduler pattern.

**Backend.** `health.py` (`/api/health`): list `HcRule` MOs, trigger the run (journaled action),
collect results from `HealthCheckLog`. Export into the `report.py` site report as a new section.

**Reuses.** `Node.action`, `mom.py` (action signature), `logs.py` (`HealthCheckLog`), `report.py`,
`diag.py` for fix suggestions.
**Effort: S–M.** The node does the checking; EEM triggers, collects, renders. **Depends on:**
confirming the action name from the MOM. Independent of the engine (nice-to-have integration).

---

## 4. Fleet / multi-node layer

**Problem.** Everything is per-device: you sign in to one node and work it. With two or more BBUs
there is no cross-node view and no way to act on several at once — in this project's own lab you must
pick between nodes by hand. There is zero cross-node code today.

**What it does.** A layer *above* the per-device shell:

- **Fleet dashboard** — one board over all added devices (`data/devices.json`): per node, aggregate
  alarm counts, sync state (feature #1), SW version, cell up/down, last backup, reachability. Drill in
  to the existing device pages. A read-only **wallboard** variant for a NOC screen.
- **Fleet actions (mobatch-style)** — run one existing task or config change across a selected set of
  nodes, each staged and previewed, applied node-by-node through each device's own job pipeline
  (backup first, journaled, undoable per node), with a per-node result matrix. This is `tasks.py` and
  the batch-moshell idea lifted to N nodes.
- **Compare two nodes** — reuse `changes.py` diff machinery across devices, not just across time on
  one device, to see where two nodes' configs differ.

**Architecture notes.** Today pages live under `/d/<device>/…` with a per-device session cookie and a
per-device service account for background work. The fleet layer needs an **above-device scope**:
routes under `/fleet/…`, and a fleet API that fans out to the per-device runtimes already held in the
registry (`devices.py` `manager`). Background monitoring already runs per device when enabled, so the
dashboard mostly *aggregates existing runtime state* rather than adding collectors. Auth is the open
question — per-device sign-in does not cover a cross-device view; see #5/#7 on an optional manager-side
identity for read-only fleet + alerting. Start **read-only** (aggregate what runtimes already expose
to `/metrics` and `/api/status`); add fleet-write (mobatch) as a second phase.

**Backend.** `fleet.py` (`/api/fleet`): device roster + aggregated state; phase 2 adds fan-out task
runs. **Frontend.** `pages/Fleet.tsx` + a wallboard route; extend `Landing.tsx` (the device tree) into
the fleet entry point.

**Reuses.** `devices.py` registry + runtimes, `metrics.py` `bbu_*` state, `topology.py`/sync for tiles,
`tasks.py` for fan-out, `changes.py` for node-vs-node diff.
**Effort: L (read-only dashboard) → XL (with fan-out writes).** Biggest-ticket item here; highest
leverage once you run more than one node. **Depends on:** nothing technically; benefits from #1 and #5.

---

## 5. Outbound alerting / notifications

**Problem.** EEM listens to node notifications **inbound** (`notify.py` subscribes to AVC / alarm /
create-delete and pushes them to the browser over WebSocket) and exposes state to Prometheus, but
nothing goes **outbound** when something breaks. The operator has to be looking at the page. No
email/Slack/webhook/trap-forwarding exists.

**What it does.** A rules engine that turns events into outbound notifications:

- **Triggers**: an alarm raised/ceased at/above a severity (from the live `NotificationListener`
  feed), an MO going failed/degraded (feature #2's tones), a sync fault (feature #1), a failed health
  check (feature #3), a KPI threshold breach (from `pm.py` / `metrics.py` series — e.g. DL throughput,
  drop rate, RRC success per cell), reachability loss, a cert nearing expiry.
- **Channels**: email (SMTP), Slack / generic webhook, and SNMP-trap **forwarding** (relay the node's
  alarms as traps to an existing manager). Per-rule routing and severity thresholds.
- **Hygiene**: debounce / flap damping, a maintenance-window mute (shared with #7), de-duplication,
  and an outbound **notification log** alongside the existing NETCONF notification log.

**Privacy / safety.** Outbound messages leave the system — treat recipient lists and endpoints as
config, never log secrets, and keep SMTP/webhook credentials encrypted like the per-device service
account (Fernet, `data/.devkey`). Default **off**, like the backup policy.

**Backend.** `alerting.py` (`/api/alerting`): rule CRUD (stored in `db.py` kv per device, or a new
fleet-level store for #4), a dispatcher subscribed to `NotificationListener` + a periodic KPI/threshold
evaluator reusing `metrics.py`. **Frontend.** A section in `pages/Settings.tsx` (rules, channels, test
button) and an outbound log view.

**Reuses.** `notify.py` as the event source, `metrics.py`/`pm.py` for thresholds, `db.py` for rules +
log, the `diag.py` findings as message bodies.
**Effort: M–L** (M for one channel + alarm triggers; L with KPI thresholds, trap forwarding, flap
damping). **Depends on:** nothing hard; richer with #1/#2/#3 as trigger sources and #4 for fleet scope.

---

## 6. Guided diagnostic runbooks

**Problem.** The 72 task wizards all make *changes*; there is no guided *diagnosis*. The session that
prompted this doc — walk sync MOs, read COLI, test a theory, conclude — is exactly the kind of thing
an operator repeats by hand for every alarm class.

**What it does.** A library of runbooks, one per common fault, each a scripted read-mostly sequence
that ends at a cause and a recommended action. Think `tasks.py`, but the default phases are `check`
(read + assert) rather than `edit`/`action`, and the output is a diagnosis.

**Starter set** (each maps to MOs/COLI EEM already reaches):

- **Sync not locking** → feature #1's chain (this is the runbook form of Sync Doctor).
- **Transport link down** → `EthernetPort` admOperatingMode/operOperatingMode/autoNeg, `SfpModule`
  presence/speed/compatibility, `TnPort`, loss-of-signal.
- **SFP mismatch** → `SfpModule` product data vs. port capabilities; the node's own
  `…CheckRiSfpModuleValidation` / `…CheckRiSfpBoardCompatibility` health rules (feature #3).
- **Cell will not enable** → `EUtranCellFDD/TDD` / NR cell op-state, sector carrier, sync dependency
  (feature #2 chain), licence (feature already: Licenses).
- **S1 / NG / X2 / Xn down** → the relevant TermPoint / SctpEndpoint / link MOs.
- **GNSS loss**, **VSWR / RF port**, **external power / climate**.

**Safe-action step.** A runbook may offer a **reversible** remediation (e.g. "lock/unlock the sync
reference to force re-acquire" — which this session showed is the right first move, not a reboot).
Service-affecting steps go through the same typed-confirmation + backup pipeline as tasks; a runbook
never reboots or takes service down without the standard guardrails.

**UX.** `pages/Diagnostics.tsx` (sibling to Tasks): pick a fault or arrive pre-selected from an alarm
(#2) — run — see the evidence trail and the verdict — act. Each runbook is a small declarative file,
like a task.

**Backend.** Runbooks live in `diag.py` / a `runbooks/` set, exposed at `/api/diag/runbooks`.
**Reuses.** The engine, `ColiRunner`, `tasks.py` for any remediation, #2's root-cause walk, #3's
health rules.
**Effort: M** for the framework + 3–4 runbooks; grows linearly per runbook after. **Depends on:** the
engine; shares UI with #2.

---

## 7. Golden-config / drift compliance

**Problem.** EEM has change reports and detects changes made outside the manager after each snapshot,
but there is no concept of an **expected** configuration. "Did anyone change X" is answerable;
"is this node still built the way its role requires" is not.

**What it does.**

- Define a **baseline** per node role — captured from a known-good node ("Start from this node",
  like the site generator already does) or authored as a set of MO/attribute expectations, with
  wildcards and per-attribute rules (exact, range, one-of, present/absent).
- **Continuously check drift**: on each automatic snapshot (the hook `changes.py` already runs),
  evaluate the live config against the baseline and record violations with severity.
- **Surface**: a compliance tile on the Dashboard / Fleet board, a violations list with the offending
  MO + expected-vs-actual, and **one-click remediate** that stages the corrections into a changeset
  for review (never silent auto-fix).

**Backend.** `compliance.py` (`/api/compliance`): baseline CRUD (store in `db.py`; a baseline is
essentially a saved snapshot + rule overlay, so reuse the snapshot format from `node.py`/`changes.py`),
an evaluator invoked from the snapshot hook, and a "remediate → changeset" builder reusing the write
path. **Frontend.** `pages/Compliance.tsx`; tiles on Dashboard/Fleet.

**Reuses.** `changes.py` diff + snapshot hook, `node.py` snapshots, the site generator's
"start from this node", the changeset/commit pipeline for remediation, `alerting.py` (#5) to notify on
drift.
**Effort: L.** The diff engine exists; the new work is the rule/expectation model and the evaluator.
**Depends on:** nothing hard; best paired with #4 (fleet-wide compliance board) and #5 (drift alerts).

---

## 8. Rename a create-only MO (delete → recreate → repoint, atomic)

**Problem.** Many ECIM MOs are **create-only**: the RDN name is fixed at creation and a `set` cannot
change it (e.g. `Equipment=1,FieldReplaceableUnit=Radio-S1-1` → `RadioBranch-S1`). "Renaming" one means
deleting and recreating it — but it is almost never alone. It has **children** whose DNs all change
with it, it carries non-default **attributes** that must be reproduced, and other MOs across the model
**reserve / reference** it *and its children* by DN. A naive delete orphans those references and can
drop service. Operators avoid it, or do it by hand and get it wrong.

**What it does.** A "Rename…" action on any create-only MO: compute the full blast radius, build one
reviewed, **atomic** plan that recreates the subtree under the new name and repoints every referrer,
validate it on the node, back up first, apply it as a single transaction, and keep it undoable.

**The hard parts (what "rock solid" must cover).**

1. **Whole subtree, not one MO.** Renaming a parent changes the DN of every descendant. Capture the
   entire subtree depth-first: each MO's class, RDN, and all attributes.
2. **Attribute fidelity.** Reproduce only what is reproducible: settable attrs with current values,
   create-only attrs supplied at create; skip read-only / system / derived; preserve and restore
   `administrativeState` and friends on the new MOs.
3. **System-created children.** Children the node auto-creates with the parent (`systemCreated`) are
   **not** re-created explicitly — but they still get a new DN, so references to them repoint to the
   node-made instances, and any non-default attrs on them are re-applied after the parent exists.
4. **Find every referrer.** Collect `reservedBy` for the target **and each descendant**, corroborated
   by a MOM scan of all reference attributes (MoRef, list-of-MoRef, refs nested in struct/sequence)
   for any value equal to an old DN — `reservedBy` is the hint, the MOM scan is the guarantee.
   Self-references inside the subtree repoint internally.
5. **The ordering fork — the crux.** A **mandatory** reference cannot be nulled, so you cannot
   delete-then-recreate when one points in. **Cardinality** (from the MOM `max`) decides:
   - `max > 1`: create the **new** MO alongside the old, repoint all referrers old→new, then delete
     the old — mandatory refs never dangle.
   - `max = 1` (**singleton**): old and new cannot coexist, so the old must go first — only safe if
     every inbound ref is optional, or the referrers are folded into the same plan.
   - **mandatory + singleton + external mandatory referrer**: cascade the referrer into the plan
     (recreate/repoint, or recursively rename if its ref attr is itself create-only), else **refuse
     with a clear reason** rather than half-apply.
6. **Atomicity is the safety net.** Do it as **one transaction** (candidate edit + single commit, or
   the existing changeset commit path): create-new-subtree + repoint-refs + delete-old in one
   edit-config so the node checks referential integrity **at commit**, never mid-way. Never a sequence
   of independently-committed edits. If a single atomic commit for the whole set is not available, fall
   back to create-new-first ordering and still never leave a mandatory ref dangling; if even that is
   impossible, refuse.
7. **Non-renamable MOs.** A create-only MO that is also non-deletable / fully systemCreated **cannot**
   be renamed — detect from the MOM (`isDeletable`, `systemCreated`) and say so up front.

**Plan → preview → validate → apply → undo.**
- **Plan** (read-only): old→new **DN map** for the whole subtree; per-MO create ops (attrs, create-only
  attrs, admin-state to restore); per-referrer repoint ops (exact attribute + the element changed
  inside a list/struct); the cardinality / mandatory analysis + chosen ordering; lock/restore steps;
  any cascade or refusal.
- **Preview**: render it like a changeset — every create, every repoint (old DN → new DN, per
  attribute), every delete — with a blast-radius summary (N descendants, M referrers across K MOs).
- **Validate**: dry-run on the node (NETCONF `validate` / candidate commit-test) before anything is
  applied; surface node validation errors against the plan.
- **Apply**: **backup first** (reuse the backup-before-change pipeline), typed confirmation like
  service-affecting tasks, single atomic commit, journaled.
- **Undo**: one symmetric reverse plan (recreate old name, repoint back, delete new).

**Backend.** `rename.py` (`/api/rename`): `plan(dn, newName)` → full plan + analysis (read-only),
`validate(plan)` → node dry-run, `apply(plan, signature)` → atomic commit via the existing write path,
`undo`. Leans entirely on the MOM for create-only / cardinality / mandatory / systemCreated / reference
facts, and on `reservedBy` + a model-wide reference scan for referrers.

**Frontend.** A "Rename…" action wherever an MO is actionable (MO graph context menu, tree,
Equipment/tables) → a wizard: new name → blast-radius preview (reuse the changeset/diff view and
`mograph` to highlight the affected chain) → validate → confirm → apply, with undo in run history.

**Reuses.** `mom.py` (single source of truth for create-only / cardinality / mandatory / systemCreated
/ ref attrs), `mograph.py` (`reservedBy` + reference graph + subtree walk), the changeset/commit
pipeline and `node.py` create/set/delete, the backup-before-change + journaled-run + undo machinery
from `tasks.py`/`changes.py`, `diag.py` for refusal explanations.
**Effort: L–XL.** The write primitives, the MOM, the reference graph and the atomic-commit path all
exist; the new work is subtree capture, the referrer scan, the cardinality/mandatory ordering solver,
and the preview/validate/undo wrapper. Highest-risk feature here — destructive by nature — so it ships
behind dry-run + backup + atomic commit + undo, and **refuses rather than half-applies**.
**Depends on:** MOM introspection + the atomic changeset-commit path (confirm both); pairs with #2's
dependency walk.

---

## Suggested ordering

1. **Diagnostics engine** (`diag.py`) — unblocks 1, 2, 6.
2. **Sync Doctor (#1)** — highest immediate value, smallest surface, proves the engine.
3. **Root-cause explainer (#2)** + **Guided runbooks (#6)** — shared UI and engine; ship together.
4. **Node self-test (#3)** — cheap, independent, feeds #6 and the site report.
5. **Fleet dashboard (#4, read-only)** — the big structural change; start read-only.
6. **Outbound alerting (#5)** — wire the triggers from 1/2/3 once they exist.
7. **Compliance (#7)** and **Fleet fan-out writes (#4 phase 2)** — the heaviest, built on everything
   above.

### Cross-cutting prerequisites to decide early

- **Above-device scope** (#4, #5, #7): the per-device session/auth model does not cover fleet-wide
  read, outbound alerting, or cross-node compliance. Decide whether to add an optional manager-side
  identity (even read-only) before building those three. This is the main architectural fork.
- **A shared scheduler + maintenance windows**: #3 (periodic self-test), #5 (mute windows, threshold
  evaluation) and #7 (drift checks run off the snapshot hook) all want scheduling. Generalise the
  backup-policy scheduler rather than add three.
