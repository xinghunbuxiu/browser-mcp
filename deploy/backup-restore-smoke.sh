#!/usr/bin/env bash
set -euo pipefail

compose=(docker compose --env-file deploy/.env -f deploy/compose.yaml)
if [ "${LIXH_BROWSER_DNS_REBINDING_COMPOSE:-0}" = "1" ]; then
  compose+=(-f deploy/compose.dns-rebinding.yaml)
fi
backup_dir="$(mktemp -d)"
restore_db="lixh-restore-smoke-db-$$"
restore_volume=""
services_stopped=0
cleanup() {
  if [ "$services_stopped" -eq 1 ]; then
    "${compose[@]}" up -d >/dev/null 2>&1 || true
  fi
  docker rm -f "$restore_db" >/dev/null 2>&1 || true
  if [ -n "$restore_volume" ]; then docker volume rm "$restore_volume" >/dev/null 2>&1 || true; fi
  rm -rf "$backup_dir"
}
trap cleanup EXIT

services_stopped=1
"${compose[@]}" stop console mcp gateway browser-runtime

"${compose[@]}" exec -T database \
  pg_dump -U lixh_browser -d lixh_browser -Fc > "$backup_dir/database.dump"

runtime_container="$("${compose[@]}" ps -a -q browser-runtime)"
if [ -z "$runtime_container" ]; then
  echo "Could not identify the Compose Browser Runtime container" >&2
  exit 1
fi
compose_project="$(docker inspect --format '{{ index .Config.Labels "com.docker.compose.project" }}' "$runtime_container")"
if [ -z "$compose_project" ]; then
  echo "Browser Runtime container is missing its Compose project label" >&2
  exit 1
fi
artifact_volume="$(docker volume ls -q \
  --filter "label=com.docker.compose.project=$compose_project" \
  --filter label=com.docker.compose.volume=worker-artifacts)"
if [ -z "$artifact_volume" ] || [ "$(printf '%s\n' "$artifact_volume" | wc -l | tr -d ' ')" != "1" ]; then
  echo "Expected exactly one worker-artifacts volume for Compose project $compose_project; found: $artifact_volume" >&2
  exit 1
fi

docker run --rm \
  -v "$artifact_volume:/data:ro" \
  -v "$backup_dir:/backup" \
  alpine:3.21 \
  sh -ec 'tar -czf /backup/artifacts.tar.gz -C /data .'

(
  cd "$backup_dir"
  sha256sum database.dump artifacts.tar.gz > SHA256SUMS
  sha256sum -c SHA256SUMS
)

restore_password="lixh-restore-smoke-password"
docker run -d --name "$restore_db" \
  -e POSTGRES_PASSWORD="$restore_password" \
  -e POSTGRES_DB=restore_validation \
  postgres:16-bookworm >/dev/null

ready=0
for attempt in $(seq 1 60); do
  if docker exec "$restore_db" psql -U postgres -d restore_validation -Atc "SELECT 1" >/dev/null 2>&1; then
    ready=1
    break
  fi
  sleep 1
done
if [ "$ready" -ne 1 ]; then
  echo "Isolated restore PostgreSQL did not become ready" >&2
  exit 1
fi

docker exec -i "$restore_db" pg_restore \
  --exit-on-error --no-owner --no-privileges \
  -U postgres -d restore_validation < "$backup_dir/database.dump"

admin_count="$(docker exec "$restore_db" psql -U postgres -d restore_validation -Atc \
  "SELECT count(*) FROM app_users WHERE role = 'admin' AND status = 'active'")"
if [ "$admin_count" -lt 1 ]; then
  echo "Restored database is missing an active administrator" >&2
  exit 1
fi

restore_volume="$(docker volume create --label purpose=lixh-restore-smoke)"
docker run --rm \
  -v "$restore_volume:/data" \
  -v "$backup_dir:/backup:ro" \
  alpine:3.21 \
  sh -ec 'tar -xzf /backup/artifacts.tar.gz -C /data'

source_files="$(docker run --rm -v "$artifact_volume:/data:ro" alpine:3.21 \
  sh -ec 'cd /data && find . -type f -exec sha256sum {} + | sort')"
restored_files="$(docker run --rm -v "$restore_volume:/data:ro" alpine:3.21 \
  sh -ec 'cd /data && find . -type f -exec sha256sum {} + | sort')"
if [ -z "$source_files" ] || [ "$source_files" != "$restored_files" ]; then
  echo "Restored Runtime artifact files do not match the source volume" >&2
  diff -u <(printf '%s\n' "$source_files") <(printf '%s\n' "$restored_files") || true
  exit 1
fi

printf 'Backup/restore drill passed: PostgreSQL restored with %s active administrator(s); Runtime artifact file checksums match.\n' "$admin_count"

"${compose[@]}" up -d
services_stopped=0
printf 'Original Compose services restarted after isolated restore validation.\n'
