#!/usr/bin/env bash
# =============================================================
# JSONL rotation — spec 001 T-107 (SC-006, FR-008)
#
# Age-split rotation: lines older than RETAIN_DAYS move out of each live
# data/*.jsonl into archive/<base>-YYYY-MM.jsonl.gz (grouped by the line's
# own ts month). The live file keeps the most recent RETAIN_DAYS so report
# readers (default ≤30-day lookback via readLog) never lose data — the
# whole-file-move style of rotation would cut their window mid-month.
#
# Idempotent: re-running moves nothing new. Archives append as additional
# gzip members (zcat reads multi-member transparently). Lines without a
# parseable ts are kept in the live file forever (never silently dropped).
#
# Usage:
#   rotate-logs.sh [--dry-run] [DATA_DIR]
# DATA_DIR defaults to the data/ dir next to this script (deploy/data).
# Cron (VPS, monthly): 0 3 1 * * /opt/agent-copilot/deploy/rotate-logs.sh
#
# Concurrency: lines appended by the server between the read and the final
# rename are lost. Cron runs 03:00 on the 1st when agent traffic is zero and
# no scheduler job writes JSONL (daily report 15:30, weekly 03:30 writes
# .json not .jsonl, reconcile 20:30) — keep it in that window.
# =============================================================
set -euo pipefail

DRY_RUN=0
if [ "${1:-}" = "--dry-run" ]; then DRY_RUN=1; shift; fi
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DATA_DIR="${1:-$SCRIPT_DIR/data}"
ARCHIVE_DIR="$DATA_DIR/archive"
RETAIN_DAYS="${RETAIN_DAYS:-90}"

[ -d "$DATA_DIR" ] || { echo "rotate-logs: no data dir at $DATA_DIR" >&2; exit 1; }
mkdir -p "$ARCHIVE_DIR"

shopt -s nullglob
for live in "$DATA_DIR"/*.jsonl; do
  base="$(basename "$live" .jsonl)"
  DRY_RUN="$DRY_RUN" RETAIN_DAYS="$RETAIN_DAYS" ARCHIVE_DIR="$ARCHIVE_DIR" \
  python3 - "$live" "$base" <<'PYEOF'
import gzip, json, os, sys
from datetime import datetime, timedelta, timezone

live, base = sys.argv[1], sys.argv[2]
dry = os.environ["DRY_RUN"] == "1"
archive_dir = os.environ["ARCHIVE_DIR"]
cutoff = datetime.now(timezone.utc) - timedelta(days=int(os.environ["RETAIN_DAYS"]))

keep, old_by_month = [], {}
with open(live, "r", encoding="utf-8") as f:
    for line in f:
        if not line.strip():
            continue
        month = None
        try:
            ts = datetime.fromisoformat(json.loads(line)["ts"])
            if ts.tzinfo is None:
                ts = ts.replace(tzinfo=timezone.utc)
            if ts < cutoff:
                month = ts.strftime("%Y-%m")
        except Exception:
            pass  # unparseable ts -> keep in live file, never drop
        if month:
            old_by_month.setdefault(month, []).append(line)
        else:
            keep.append(line)

moved = sum(len(v) for v in old_by_month.values())
print(f"{base}.jsonl: keep={len(keep)} archive={moved} months={sorted(old_by_month)}")
if dry or moved == 0:
    sys.exit(0)

# Archive first, then shrink the live file. A crash between the two leaves
# duplicate lines in archive+live (next run re-archives them) - never loss.
for month, lines in sorted(old_by_month.items()):
    path = os.path.join(archive_dir, f"{base}-{month}.jsonl.gz")
    with gzip.open(path, "at", encoding="utf-8") as gz:  # appends a new gzip member
        gz.writelines(lines)

tmp = live + ".rotate-tmp"
with open(tmp, "w", encoding="utf-8") as f:
    f.writelines(keep)
os.replace(tmp, live)
PYEOF
done

[ "$DRY_RUN" = "1" ] && echo "rotate-logs: DRY RUN — nothing written" || true
