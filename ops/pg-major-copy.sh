#!/usr/bin/env bash
# Make a logical copy on an isolated PG19 volume. The live cluster is read-only
# to this script. Stop all writers before the final copy used for promotion.
set -Eeuo pipefail
umask 077
: "${PG19_IMAGE:?Provide the verified postgres:19 image by digest}"
: "${UPGRADE_ARCHIVES:?Provide a private absolute backup directory}"
[[ $UPGRADE_ARCHIVES == /* && $PG19_IMAGE == *@sha256:* ]]
src=${SOURCE_CONTAINER:-labelmod-db-1}
owner=labelmod
stamp=$(date -u +%Y%m%dT%H%M%SZ)
dest="labelmod-upgrade-$stamp"
volume="labelmod_pg19_$stamp"
install -d -m 0700 "$UPGRADE_ARCHIVES"
dir=$(mktemp -d "$UPGRADE_ARCHIVES/$stamp.XXXXXX")
[[ $(docker exec "$src" psql -XAtU "$owner" -d postgres -c 'SHOW server_version_num') =~ ^16[0-9]{4}$ ]]
[[ $(docker run --rm --network none --entrypoint postgres "$PG19_IMAGE" --version) =~ PostgreSQL\)\ 19\. ]]
# Logical dumps cannot transport replication state, prepared transactions or
# external tablespace contents without a dedicated plan.
srcsql() { docker exec "$src" psql -XAtqU "$owner" -d postgres -v ON_ERROR_STOP=1 -c "$1"; }
[[ $(srcsql "SELECT (SELECT count(*) FROM pg_replication_slots)+(SELECT count(*) FROM pg_prepared_xacts)+(SELECT count(*) FROM pg_tablespace WHERE spcname NOT IN ('pg_default','pg_global'))+(SELECT count(*) FROM pg_subscription)") == 0 ]]
[[ $(srcsql "SELECT count(*) FROM pg_database WHERE NOT datallowconn AND datname <> 'template0'") == 0 ]]
[[ $(srcsql "SELECT count(*) FROM pg_authid WHERE rolpassword LIKE 'md5%'") == 0 ]]
srcsql "SELECT datname FROM pg_database ORDER BY datname COLLATE \"C\"" >"$dir/databases"
docker exec "$src" pg_dumpall -U "$owner" --quote-all-identifiers | gzip -1 >"$dir/cluster.sql.gz"
gzip -t "$dir/cluster.sql.gz"
(cd "$dir" && sha256sum cluster.sql.gz > SHA256SUMS && sha256sum -c SHA256SUMS)
docker volume inspect "$volume" >/dev/null 2>&1 && { echo "Volume already exists" >&2; exit 1; }
docker volume create --label com.docker.compose.project=labelmod --label com.docker.compose.volume=pgdata "$volume" >/dev/null
# Keep matching bootstrap ownership (OID 10) on both clusters. The real
# password verifier, memberships and role attributes are restored from SQL.
POSTGRES_PASSWORD=$(openssl rand -hex 32)
export POSTGRES_PASSWORD
docker run -d --name "$dest" --network none -e POSTGRES_PASSWORD -e POSTGRES_USER="$owner" -e POSTGRES_DB=postgres \
  -e PGDATA=/var/lib/postgresql/data -v "$volume:/var/lib/postgresql/data" "$PG19_IMAGE" >/dev/null
unset POSTGRES_PASSWORD
cleanup() { docker stop "$dest" >/dev/null || true; }
trap cleanup EXIT
for ((i=0;i<90;i++)); do
  # TCP readiness ignores the socket-only temporary initdb server.
  if docker exec "$dest" pg_isready -q -h 127.0.0.1 -U "$owner" -d postgres; then break; fi
  sleep 1
done
docker exec "$dest" pg_isready -q -h 127.0.0.1 -U "$owner" -d postgres
# Suppress only the bootstrap CREATE in the roles section (before any table
# data); still apply ALTER ROLE, including the original password verifier.
gzip -dc "$dir/cluster.sql.gz" | awk '
  !done && $0 == "CREATE ROLE \"labelmod\";" { done=1; next }
  {print}
  END {if (!done) exit 1}
' | docker exec -i "$dest" psql -Xq -v ON_ERROR_STOP=1 -U "$owner" -d postgres >"$dir/restore.log" 2>&1
docker exec "$dest" psql -XAtqU "$owner" -d postgres -c 'SELECT datname FROM pg_database ORDER BY datname COLLATE "C"' | diff - "$dir/databases"
verify=$(dirname "$0")/pg-major-compare.sql
for host in "$src" "$dest"; do
  docker exec -i "$host" psql -XqAt -v ON_ERROR_STOP=1 -U "$owner" -d labelmod <"$verify" >"$dir/$host.check"
done
diff -u "$dir/$src.check" "$dir/$dest.check" >"$dir/comparison.diff" || { echo "Data changed during copy or a difference was found. See $dir/comparison.diff"; exit 1; }
printf 'Verified copy. Archive %s | Volume %s | Offline container %s\n' "$dir" "$volume" "$dest"
