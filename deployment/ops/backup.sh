#!/bin/sh
set -eu

umask 077
backups=${GRM_BACKUP_DIR:-/backups}
status=${GRM_BACKUP_STATUS_DIR:-/status}
interval=${GRM_BACKUP_INTERVAL_SECONDS:-86400}
retention=${GRM_BACKUP_RETENTION_DAYS:-14}

case "$interval" in ''|*[!0-9]*) exit 2 ;; esac
case "$retention" in ''|*[!0-9]*) exit 2 ;; esac
if [ "$interval" -lt 60 ] || [ "$interval" -gt 604800 ] || [ "$retention" -lt 1 ] || [ "$retention" -gt 3650 ]; then
  echo 'Set backup interval to 60–604800 seconds and retention to 1–3650 days.' >&2
  exit 2
fi
mkdir -p "$backups" "$status"
chmod 0755 "$status"

utc() { date -u '+%Y-%m-%dT%H:%M:%SZ'; }

record() {
  report_date=$(utc)
  for marker in "$@"; do
    marker_tmp=$(mktemp "$status/.marker.XXXXXX")
    printf '{"status":"%s","at":"%s"}\n' "$outcome" "$report_date" > "$marker_tmp"
    chmod 0644 "$marker_tmp"
    mv "$marker_tmp" "$status/$marker"
  done
}

snapshot() (
  stamp=$(date -u '+%Y%m%dT%H%M%SZ')
  staging=$(mktemp "$backups/.grm-$stamp-XXXXXX")
  trap 'rm -f -- "$staging"' EXIT
  trap 'exit 1' INT TERM
  archive="$backups/${staging##*/.}.dump"
  if pg_dump --no-password --format=custom --no-owner --no-acl --file="$staging" &&
     pg_restore --list "$staging" >/dev/null &&
     mv "$staging" "$archive"; then
    outcome=ok
    record backup-success.json backup.json
    find "$backups" -maxdepth 1 -type f -name 'grm-????????T??????Z-??????.dump' -mtime "+$retention" -exec rm -f -- {} +
    printf '%s\n' "$archive"
  else
    outcome=failed
    record backup.json
    echo 'Database backup failed.' >&2
    exit 1
  fi
)

case "${1:-}" in
  once) snapshot ;;
  loop)
    trap 'exit 0' INT TERM
    if [ -f "$status/backup-success.json" ]; then
      last_modified=$(stat -c %Y "$status/backup-success.json")
      remaining=$((last_modified + interval - $(date +%s)))
      if [ "$remaining" -gt 0 ]; then
        sleep "$remaining" & wait "$!"
      fi
    fi
    while :; do
      if snapshot; then delay=$interval; else delay=300; fi
      sleep "$delay" & wait "$!"
    done ;;
  *) echo 'Usage: backup.sh once|loop' >&2; exit 2 ;;
esac
