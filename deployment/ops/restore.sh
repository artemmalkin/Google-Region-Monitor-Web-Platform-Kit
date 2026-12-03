#!/bin/sh
set -eu

archive=${1:-}
target=${2:-}
if [ ! -f "$archive" ] || [ ${#target} -gt 63 ]; then
  echo 'Usage: restore.sh /path/to/backup.dump new_database_name' >&2
  exit 2
fi
case "$target" in
  grm_restore_[a-z0-9]*) ;;
  *) echo 'Use a new database name starting with grm_restore_.' >&2; exit 2 ;;
esac
case "$target" in *[!a-z0-9_]*) exit 2 ;; esac

export PGUSER=${PGUSER:-${POSTGRES_USER:-grm}}
pg_restore --list "$archive" >/dev/null
# createdb fails if the name is already in use. The existing database is untouched.
createdb --no-password --maintenance-db=postgres "$target"
if ! pg_restore --no-password --single-transaction --exit-on-error --no-owner --no-acl --dbname="$target" "$archive"; then
  echo 'Restore failed. The new database is isolated. Restore again using another new name.' >&2
  exit 1
fi

psql --no-password --set=ON_ERROR_STOP=1 --dbname="$target" <<'SQL'
SELECT 'users' AS items, count(*) FROM "User"
UNION ALL SELECT 'permission_groups', count(*) FROM "PermissionGroup"
UNION ALL SELECT 'profiles', count(*) FROM "Profile"
UNION ALL SELECT 'report_versions', count(*) FROM "ReportVersion"
UNION ALL SELECT 'tasks', count(*) FROM "Task"
UNION ALL SELECT 'confirmed_provider_costs', count(*) FROM "ProviderUsage";
SQL
