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
REPO=${GPU_D1_REPO:-/home/user/sagebrush-gpu/.git}   # (CI: the checkout's .git, with full history)
SHA=fb8c5676b371fb302ddf3b5a5af9f94c3c84cb32   # sagebrush-gpu main after #166 (r8: #131's 0039 is in; 0001-0039, 34 files)
REQUIRE="0027_org_payments.sql 0031_vast_providers.sql 0032_d1_patterns.sql 0033_rowid_kept.sql *_credit_reference_once.sql"   # by name (0039 is #131's)
HERE=$(cd "$(dirname "$0")" && pwd)
source "$HERE/gpu-d1-lib.sh"
main
