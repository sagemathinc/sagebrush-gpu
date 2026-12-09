# Control's migrations: the PROD checklist

Control has never been deployed to PROD. D1 migrations reach PROD only with William's OK, in his session,
after they have run on DEV (control's first DEV deploy applies them all, in order). Before launch there is
no per-file OK: William, Nov 30, 2026 (07:53 PST): "At this stage I'm ok with these migrations: we still have
0 users and if anything went wrong could just reset everything." So the first PROD deploy takes ONE OK for
the whole pinned list, given on one packet (below), and William runs the PROD script in his session; PROD
deploys stay his call. After launch, each new file needs its own OK again. A new migration adds its line here
in the same PR (a test checks that every file in this directory is listed).

The order, each step as soon as the one before is done and its reviews are CLEAR (no step waits for a date; the first pilot starts Feb 1, 2027):
- **DEV.** Control's first DEV deploy runs at one pinned main commit. DEV counts as never
  deployed. The DEV script pins the full ordered list of files at that commit, and stops unless the files
  DEV has applied are the first files of that list (none is fine) and its pending files are exactly the rest.
- **Packet to William** (sent when the pilot needs PROD, not before). The pinned list, a summary of each
  file's DEV evidence, the PROD script's hash, and the restore-point step; one OK covers the list. Once it's
  sent, no new migrations except fixes; a fix sent after the packet needs its own OK.
- **PROD.** Control's first PROD deploy applies every file below, in name order, under
  William's one OK, in his session. The PROD script, at the hash in the packet, stops unless PROD has applied none of them and
  its pending files are exactly the pinned list, and it records a restore point before applying. This comes
  before the load run and drills. With it, William runs `scripts/alerts-reader-token.sh prod OUTFILE` once (it sets
  the alerts-reader secret's hash and writes the token to a 0600 file outside any repo), so a watcher can see PROD's
  holds from the first day.

| File | What it does |
|---|---|
| 0001_ledger.sql | The ledger and what it charges against. |
| 0002_auth.sql | People and sign-in. |
| 0003_members.sql | Invariants of members and allocations, enforced by the database. |
| 0004_availability.sql | The availability record: provider listings and real launch attempts. |
| 0005_teams.sql | Teams: groups of a project's members with a shared allocation. |
| 0006_projects.sql | Organizations' credit, and projects' policy and display labels. |
| 0007_sessions.sql | Sign-in moves to WorkOS AuthKit. |
| 0008_identities.sql | Sign-in through WorkOS AuthKit: who signed in is a WorkOS identity. |
| 0009_vm_launches.sql | VM mode: a launch's public facts. |
| 0010_vm_launch_intent.sql | VM mode: a launch is recorded before its create request. |
| 0011_billing_mode.sql | How an organization pays for machines: resold or BYOK. |
| 0012_vm_enroll.sql | VM enroll: a launch pins the agent's hash at its intent. |
| 0013_agent_heartbeat.sql | The agent's heartbeat. |
| 0014_launches.sql | One launch record for both launch modes. |
| 0015_launch_rates.sql | A launch's pinned rate. |
| 0016_provider_credentials.sql | An organization's own provider keys, sealed. |
| 0017_area_restores.sql | Workspace snapshots: restore's exclusion. |
| 0018_heartbeat_all_modes.sql | The heartbeat watchdog covers every enrolled launch. |
| 0019_start_admission.sql | Starting a machine: admission. |
| 0020_container_lifetime.sql | The hard lifetime of a container launch. |
| 0021_credential_assurance.sql | Recent reauthentication with MFA proven per session. |
| 0022_stripe_ledger.sql | GPU billing: an individual's prepaid balance through Stripe, and their plan (money). |
| 0023_allocation_commitments.sql | An allocation never gives back money it has already committed (money). |
| 0024, 0025 | Never used: the open PRs that held them took numbers above main's highest (the machine stops are 0038). |
| 0026_allocations_kept.sql | An allocation is never deleted (money). |
| 0027_org_payments.sql | Organization payments through Stripe, credited net (money; with #125). |
| 0028_pending_checks.sql | When the pending top-up re-fetch last asked Stripe about each marker. Holds no money; nothing credits from it. |
| 0030_sweep_attempts.sql | When the orphan sweep last tried to end each orphan machine, for its back-off. Scheduling only: holds no money; nothing launches or charges from it. |
| 0031_vast_providers.sql | Vast is a provider control knows: 'vast' admitted wherever a provider is checked (container mode only), by rebuilding those tables with every row, index and trigger kept. Every row is put back with its foreign keys checked, so a row whose parent is missing fails the whole file and changes nothing; `PRAGMA foreign_key_check` (read-only) shows none beforehand. |
| 0032_d1_patterns.sql | The area-key and snapshot-id CHECKs on machines and area_restores in patterns D1 can evaluate (D1 refuses a pattern over 50 bytes, so before it no machine could be stored with its area keys). Accepts the same values; goes with 0031 in the same OK. Rebuilds both tables as 0031 does, so the same note applies: a row whose parent is missing fails the whole file and changes nothing. |
| 0033_rowid_kept.sql | Kept rows can't be replaced through SQLite's row identity: every kept table refuses an insert naming a kept row's rowid (or, for credential_events, its id), and keeps rowids positive. Only triggers are added; no row is touched. |
| 0036_storage_mints.sql | Every storage credential control mints: machine, incarnation, purpose, access key id and expiry (never a secret), written before the credential is answered. Append-only and kept. Holds no money; nothing launches or charges from it. (0034 and 0035 belong to open PRs.) |
| 0037_machine_commands.sql | The commands control sends a machine's agent (a save, a stop after a save), delivered in heartbeats and closed once by the agent's answer. At most one open per op per incarnation; kept. Holds no money; nothing launches or charges from it. (0034 and 0035 belong to open PRs.) |
| 0038_machine_stops.sql | Who asked a machine's incarnation to stop (its member or staff) and whether the final save was skipped, written once in the stop's own batch, never changed, removed or replaced (a kept table under 0033's rule). Holds no money; nothing launches or charges from it. |
| 0039_credit_reference_once.sql | An operator credit is keyed by its reference, once per organization; a replay credits nothing (money). 0039 normalizes the operator references already stored, refusing collisions and non-ASCII. Belt and braces: before applying 0039 on PROD, count the credit events that show 0039 would change or refuse something. The count is nonzero exactly when 0039 would: it counts any credit reference with a NUL, an operator reference not in the normalized form, with a reserved prefix in another case, or in the opening balance's text, and any credit whose trimmed, upper-cased reference repeats within its organization (a pair that differs only in inner whitespace is caught by the first, so the count may be lower than the rows 0039 groups): `SELECT count(*) FROM credit_events c WHERE c.kind = 'credit' AND (instr(CAST(c.reference AS BLOB), x'00') > 0 OR (substr(c.reference, 1, 7) NOT IN ('stripe:', 'manual:') AND c.reference <> 'opening balance: project budgets before credit accounting' AND (c.reference <> upper(trim(c.reference)) OR instr(c.reference, '  ') > 0 OR c.reference GLOB '*[^ -~]*' OR lower(substr(ltrim(c.reference), 1, 7)) IN ('stripe:', 'manual:') OR c.reference = 'OPENING BALANCE: PROJECT BUDGETS BEFORE CREDIT ACCOUNTING')) OR EXISTS (SELECT 1 FROM credit_events d WHERE d.kind = 'credit' AND d.org_id = c.org_id AND d.id <> c.id AND CASE WHEN substr(d.reference, 1, 7) IN ('stripe:', 'manual:') OR d.reference = 'opening balance: project budgets before credit accounting' THEN d.reference ELSE upper(trim(d.reference)) END = CASE WHEN substr(c.reference, 1, 7) IN ('stripe:', 'manual:') OR c.reference = 'opening balance: project budgets before credit accounting' THEN c.reference ELSE upper(trim(c.reference)) END))`. Expected 0 (pre-customer); if not 0, stop. |
| 0041_agent_host.sql | The agent host: each user's own fleet and SSH public keys (settings the user replaces), and each machine incarnation's pairing code or paired state. Three new tables, no row touched. Holds no money; nothing launches or charges from it. (0040 belongs to an open PR.) |
| 0042_launch_credential.sql | Which organization key a launch on an organization's own key was made with: the key's id and version, set exactly for such a launch, fixed once written, and at the intent that organization's checked key for the launch's provider (triggers). Two nullable columns added to launches and three triggers; no row is touched (no launch has used an organization's key before this). Holds no money; nothing charges from it. |
| 0043_final_save_progress.sql | The final save's progress (per machine incarnation: the bytes uploaded and when control saw them move, which extends the stop's deadline up to its hour) and the save hold (a first final save that didn't finish keeps its pod up to 24 hours; a kept record). Two new tables, no row touched. Holds no money; nothing charges from it beyond the saving machine's own accrual. |
| 0045_launch_ssh_endpoint.sql | Where a container pod's own sshd is published (host and port), recorded at first running for the student's ssh line. Three nullable columns on launches (host, port, and the reading's time); no row is changed. Holds no money; nothing launches or charges from it. (First numbered 0040.) |
| 0046_restore_stage.sql | The restore stage at start and the backup engine's snapshot ids: machine_heartbeats.save_state also takes restoring and awaiting_key, and its progress may report bytes done with the total unknown; machine_commands.snapshot_id also takes 64-hex ids. Both tables rebuilt (0032's pattern): every row kept as it is, every trigger and index recreated from its text. No money. |
| 0047_save_first_stops.sql | Every stop saves first: machine_stops.reason (why control stopped a machine itself: its time limit or its money; NULL for a person's stop) and launches.heartbeat_lost_ms (when its agent was first found silent; the pod is kept for a grace before it ends). Two nullable columns added; no row changes. No money. |
| 0048_staff_alerts.sql | Control's alerts kept for staff: staff_alerts (one row per alert, ids only: kind, machine and incarnation, member, a hold's end; never the alert's text; prunable, not a kept record) and alerts_feed_polls (the alerts-reader token's one-minute request counts). Two new tables, no row touched. Holds no money. |
| 0049_machine_setup.sql | The host install at boot (Dec 4-6): launches.setup_required (whether the release's agent reports its install; 0 for every launch before) and machine_setup, one row per machine incarnation whose install was reported (installing, then done or failed, both final; the step, and on failure a word from a closed list). One column with a default, one new table and one trigger, and machine_heartbeats' ordering trigger replaced (uptime first, then arrival); no row changed. No money. |
| 0050_team_save.sql | The team folder's save (layout C, Dec 5-6): launches.team_save (whether the release saves the team folder; 0 for every launch before) and launches.team_id (the launch's team, fixed at enroll; null before), teams.repo_key_id (written once at the team repository's creation), machine_heartbeats.team_state, and six new tables: team_leases (the current writer per team), team_lease_events, team_snapshots, team_mints and team_rescues (append-only records), and storage_locks (the deploy's lock-rule check, per bucket). No row changed. No money. |
| 0051_harness_signin.sql | The DEV rehearsal harness's sign-in (DEV only: the Worker refuses SBGPU_HARNESS anywhere else): sessions.kind (null for every existing session) and harness_signins (an append-only audit, with the kept-row guards). On PROD both stay empty and unused. No row changed. No money. |
| 0052_cached_starts.sql | The record of a start admitted on a cached listing (the start's fresh provider listing failed, so it used the last one that succeeded within 30 s): its machine and incarnation, the listing's time, when it was admitted and the rate admitted at, so a charge at a stale rate can be found and reconciled. A new append-only table with the kept-row guards. No existing row changes. No money moves (it records; the ledger charges as before). |
| 0053_machine_restart.sql | A stopped machine started again (restartMachine): the admitted rate, provider, data center, area keys and incarnation change only together, in the restart from stopped into starting at incarnation + 1 (one trigger replaces machines_admitted_rate_fixed and machines_area_keys_pinned; no code changed those columns otherwise). machines.started_ms, backfilled to created_ms, so the stale-start cleanup times a restart from its admission. Existing rows keep every value. Money: a restart is admitted like a start (its own rate, the allocation CAS, the caps), with the pinned minute held at the dearer rate. |
| 0054_sweep_attempts_machine.sql | Adds the machine an orphan sweep attempt belongs to (nullable; the sweep writes it from the pod's name), so deleting a machine is refused while the sweep is still ending its pod. Scheduling and visibility only: no money; existing rows keep NULL and block nothing. |
| 0055_setup_preflight_detail.sql | A failed boot preflight may name which check failed (no_gpu, driver, python, torch, tools), with error = 'preflight'; 0049's install_failed words unchanged; a word with no error is now refused (0049's pair check let error NULL through). machine_setup is rebuilt with its rows and its forward-only trigger (SQLite can't change a CHECK in place). No row changes value; no money, nothing launches from it. |
| 0056_abort_claim.sql | A container launch records which agent abort claimed it (launches.abort_claim, a random 32-hex id written by the abort's claim batch), so an abort whose answer was lost takes only its own claim. One nullable column; no row changes; no money, nothing launches from it. |
| 0057_paired_host.sql | When the agent reports its host paired, the host key the code was shown with is kept as the machine's paired host (machine_pairings.paired_host_fingerprint), so the member's card links to that one host on the hosts page. One nullable column in 0041's fingerprint shape; cleared by a new code; no row changes; no money, nothing launches from it. |
| 0058_paired_host_ms.sql | The paired host id's own time (machine_pairings.paired_host_ms): the view shows a host id only when it was taken at the row's current paired time, so an id an older Worker never saw is never shown during deploy skew. One nullable column; no row changes; no money, nothing launches from it. Rows paired before it show no host id until the machine pairs again. |

Skipped numbers. A migration that merges after main has a higher one is renumbered above it (the Nov 28, 2026
ruling; CI refuses one added at or below the base's highest), so these numbers are never used: 0024, 0025, 0029, 0034, 0035, 0040 and 0044 (the credit reference key, first 0029 then 0034,
merged as 0039; machine stops, first 0035, merged as 0038; the ssh endpoint, first 0040, merged as 0045; the restore
stage, first 0044, merged as 0046).
