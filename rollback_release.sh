#!/usr/bin/env bash
set -euo pipefail

usage() {
  cat <<'EOF'
Usage: rollback_release.sh <X.Y.Z|vX.Y.Z> [reason] [--yes|-y]
       (or set AGENTEAM_ROLLBACK_CONFIRM=1 in automation)

Points Cloudflare R2 releases/latest.json back to a previously published healthy version.
EOF
}

raw_version=${1:-}
if [[ -z "$raw_version" ]]; then
  usage >&2
  exit 2
fi
shift || true

reason=""
assume_yes=0
while [[ $# -gt 0 ]]; do
  case "$1" in
    --yes|-y)
      assume_yes=1
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      if [[ -n "$reason" ]]; then
        echo "Unexpected extra argument: $1" >&2
        usage >&2
        exit 2
      fi
      reason=$1
      ;;
  esac
  shift
done

version=${raw_version#v}
if [[ ! "$version" =~ ^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$ ]]; then
  echo "Invalid target version '$raw_version': expected strict 3-part numeric SemVer X.Y.Z" >&2
  exit 1
fi
if [[ -z "$reason" ]]; then
  reason=${ROLLBACK_REASON:-"operator rollback to $version"}
fi
if [[ -z "$reason" ]]; then
  echo "A non-empty audit reason is required" >&2
  exit 1
fi

cat >&2 <<EOF
WARNING: This dispatches flip-r2-latest.yml to point releases/latest.json to v${version}.
- It only blocks NOT-yet-upgraded clients from receiving the faulty version.
- Clients ALREADY upgraded to a newer version cannot be downgraded (updater allowDowngrades: false);
  recover those users with a forward-fix released as a higher version.
- Requires approval on the agenteam-signing Environment before the change lands.
EOF

if [[ "$assume_yes" -ne 1 && "${AGENTEAM_ROLLBACK_CONFIRM:-}" != "1" ]]; then
  if [[ -t 0 ]]; then
    read -r -p "Type the target version (${version}) to confirm rollback: " confirmation
    if [[ "$confirmation" != "$version" ]]; then
      echo "Rollback cancelled: confirmation did not match ${version}" >&2
      exit 1
    fi
  else
    echo "Confirmation required in non-interactive mode: pass --yes or set AGENTEAM_ROLLBACK_CONFIRM=1" >&2
    exit 1
  fi
fi

gh -R micsnq2yoma-lgtm/AgenTeam workflow run flip-r2-latest.yml \
  --ref main \
  -f "target_version=${version}" \
  -f "reason=${reason}"

echo "Dispatched flip-r2-latest.yml for v${version}. Monitor it with: gh -R micsnq2yoma-lgtm/AgenTeam run list --workflow flip-r2-latest.yml"
