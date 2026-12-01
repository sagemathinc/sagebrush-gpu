# Control's migrations: the PROD checklist

Control has never been deployed to PROD. D1 migrations reach PROD only with William's OK for each file, in
his session, after they have run on DEV (control's first DEV deploy applies them all, in order). Before
control's first PROD deploy, every file below needs that OK. A new migration adds its line here in the same
PR (a test checks that every file in this directory is listed).

The order, each step as soon as the one before is done and its reviews are CLEAR (no step waits for a date; the first pilot starts Feb 1, 2027):
- **DEV.** Control's first DEV deploy runs at one pinned main commit. DEV counts as never
  deployed. The DEV script pins the full ordered list of files at that commit, and stops unless the files
  DEV has applied are the first files of that list (none is fine) and its pending files are exactly the rest.
- **Packet to William.** For each file: its DEV evidence. With them, the pinned list and the
  PROD script's hash. Once it's sent, no new migrations except fixes; a fix sent after the packet needs its own OK.
- **PROD.** Control's first PROD deploy applies every file below, in name order, each with
  William's OK. The PROD script, at the hash in the packet, stops unless PROD has applied none of them and
  its pending files are exactly the pinned list, and it records a restore point before applying. This comes
  before the load run and drills.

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
| 0039_start_calls.sql | Each start call a member made, recorded before its provider listing, so starts are bounded per user and per organization over a short window (SEC C1). Holds no money; nothing launches or charges from it; pruned past the window. |

Skipped numbers. A migration that merges after main has a higher one is renumbered above it (the Nov 28, 2026
ruling; CI refuses one added at or below the base's highest), so these numbers are never used: 0024, 0025. 0027
and 0029 belong to open PRs; if one is renumbered, its old number joins this list.
