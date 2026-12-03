#!/bin/bash
# sagebrush-gpu control D1, DEV: apply every migration file the database doesn't have yet, from the pinned commit.
# A fresh database (control never deployed) gets all of them; a partly applied one gets the rest, only if what it
# has is exactly a prefix of the pinned ordered list. Planned: one first DEV deploy at #131's merge (re-pin SHA). Runs in William's session (no Cloudflare sign-in elsewhere).
# The repo's wrangler.json is a template (database_id all zeros), so the database id is an explicit input, and
# the script checks that the account's D1 list maps that id to the DEV name below before doing anything.
# Default: list only (read-only). APPLY=1: apply, failing closed unless
#   - the database id is the DEV database by name,
#   - every migration file exported from the pinned commit matches its pinned sha256,
#   - the pending set is EXACTLY the rest of the pinned ordered list, and what's applied EXACTLY its prefix,
#   - the read-only PRAGMA foreign_key_check is empty (an orphan row would fail a rebuild whole),
# then read-only post-checks (nothing pending, foreign keys clean, the 0031 and 0032 schema facts).
# r9 (DEV only): r8 re-pinned to main with 0041_agent_host.sql and 0042_launch_credential.sql (main's code needs both);
# every check is r8's. PROD stays at r8 (gpu-d1-prod.sh, SUMS.prod) until William's per-file OK.
# Ordering (r8): #131's migration landed as 0039 (numbered above main's highest, as ruled), so DEV applies the
# pinned list strictly in name order; nothing is applied out of order.
# CF_DIR: a fresh directory where cf-package.json and cf-package-lock.json (copied as package.json and
# package-lock.json) were installed with `npm ci --ignore-scripts`; the script checks both files' sums.
#   DB_ID=<uuid> CF_DIR=<dir> bash gpu-d1-dev.sh            # list
#   DB_ID=<uuid> CF_DIR=<dir> APPLY=1 bash gpu-d1-dev.sh    # apply
set -uo pipefail
die() { echo "FAILED: $*"; exit 1; }
ENVNAME=DEV
DBNAME=sbgpu-control
REPO=${GPU_D1_REPO:-$(git -C "$(dirname "$0")" rev-parse --path-format=absolute --git-common-dir)}   # (default: this checkout's .git, which has the full history; CI sets it too)
SHA=9fc418809d7fbdbfae3a7f2ddffd07077c219aa0   # sagebrush-gpu main after the sign-out fix (r9: 0001-0042, 36 files; 0041 and 0042 are new)
REQUIRE="0027_org_payments.sql 0031_vast_providers.sql 0032_d1_patterns.sql 0033_rowid_kept.sql *_credit_reference_once.sql 0041_agent_host.sql 0042_launch_credential.sql"   # by name (0039 is #131's)
HERE=$(cd "$(dirname "$0")" && pwd)
source "$HERE/gpu-d1-lib.sh"
main
