#!/bin/bash
# sagebrush-gpu control D1, PROD: control's first PROD deploy applies EVERY file in migrations/ (r8: 0001..0039,
# 34 files), in name order, ONLY with William's per-file OK for each and after each has run on DEV.
# r8 is pinned after #131 (its migration is 0039_credit_reference_once.sql). PROD also needs its own revision
# after the first DEV list capture, and a separate PROD Cloudflare account (SEC ruling (a)).
# Same checks as DEV: the database id must map to the PROD name; pinned commit and sums; the pending set exactly
# the rest of the pinned list after an exact prefix (PROD's pending list is checked first, in list mode); read-only foreign_key_check empty; then apply and
# read-only post-checks.
# CF_DIR: a fresh directory where cf-package.json and cf-package-lock.json (copied as package.json and
# package-lock.json) were installed with `npm ci --ignore-scripts`; the script checks both files' sums.
#   DB_ID=<uuid> CF_DIR=<dir> bash gpu-d1-prod.sh            # list
#   DB_ID=<uuid> CF_DIR=<dir> APPLY=1 bash gpu-d1-prod.sh    # apply
set -uo pipefail
die() { echo "FAILED: $*"; exit 1; }
ENVNAME=PROD
DBNAME=sbgpu-control-prod
REPO=${GPU_D1_REPO:-$(git -C "$(dirname "$0")" rev-parse --path-format=absolute --git-common-dir)}   # (default: this checkout's .git, which has the full history; CI sets it too)
SHA=fb8c5676b371fb302ddf3b5a5af9f94c3c84cb32   # sagebrush-gpu main after #166 (r8: #131's 0039 is in; 0001-0039, 34 files)
REQUIRE="0027_org_payments.sql 0031_vast_providers.sql 0032_d1_patterns.sql 0033_rowid_kept.sql *_credit_reference_once.sql"   # by name (0039 is #131's)
HERE=$(cd "$(dirname "$0")" && pwd)
source "$HERE/gpu-d1-lib.sh"
main
