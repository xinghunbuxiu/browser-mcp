#!/usr/bin/env bash
set -Eeuo pipefail
umask 077

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
cd "$repo_root"

backup_root="${LIXH_BACKUP_ROOT:-$HOME/lixh-browser-backups}"
recipient_file="${LIXH_BACKUP_AGE_RECIPIENT_FILE:-$HOME/.config/age/lixh-backup-recipient.txt}"
rclone_destination="${LIXH_BACKUP_RCLONE_DEST:-}"
timestamp="$(date -u +%Y%m%dT%H%M%SZ)"
backup_name="lixh-browser-$timestamp"
encrypted="$backup_root/$backup_name.tar.gz.age"
compose=(docker compose --env-file deploy/.env -f deploy/compose.yaml)
if [ "${LIXH_BROWSER_DNS_REBINDING_COMPOSE:-0}" = "1" ]; then
  compose+=(-f deploy/compose.dns-rebinding.yaml)
fi

for command in docker age sha256sum tar; do
  command -v "$command" >/dev/null 2>&1 || { echo "Missing required command: $command" >&2; exit 1; }
done
[ -f deploy/.env ] || { echo "Missing deploy/.env" >&2; exit 1; }
[ -f "$recipient_file" ] || { echo "Missing age recipient file: $recipient_file" >&2; exit 1; }
[ -s "$recipient_file" ] || { echo "Age recipient file is empty" >&2; exit 1; }
mkdir -p "$backup_root"
chmod 700 "$backup_root"
[ ! -e "$encrypted" ] && [ ! -e "$encrypted.sha256" ] || { echo "Backup or checksum already exists: $encrypted" >&2; exit 1; }

work_dir="$(mktemp -d "$backup_root/.lixh-backup.XXXXXX")"
services_stopped=0
backup_complete=0
cleanup() {
  status=$?
  if [ "$status" -ne 0 ] && [ "$backup_complete" -eq 0 ]; then
    rm -f "$encrypted" "$encrypted.sha256"
  fi
  if [ "$services_stopped" -eq 1 ]; then
    echo "Restarting original Compose services..." >&2
    "${compose[@]}" up -d >/dev/null || status=1
  fi
  rm -rf "$work_dir"
  if [ "$status" -ne 0 ]; then
    echo "Backup failed; plaintext work files were removed. Check service state and logs." >&2
  fi
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

services_stopped=1
"${compose[@]}" stop console mcp gateway browser-runtime
"${compose[@]}" exec -T database pg_dump -U lixh_browser -d lixh_browser -Fc > "$work_dir/database.dump"
[ -s "$work_dir/database.dump" ] || { echo "PostgreSQL dump is empty" >&2; exit 1; }

runtime_container="$("${compose[@]}" ps -a -q browser-runtime)"
[ -n "$runtime_container" ] || { echo "Could not identify Browser Runtime container" >&2; exit 1; }
compose_project="$(docker inspect --format '{{ index .Config.Labels "com.docker.compose.project" }}' "$runtime_container")"
[ -n "$compose_project" ] || { echo "Runtime container has no Compose project label" >&2; exit 1; }
artifact_volume="$(docker volume ls -q --filter "label=com.docker.compose.project=$compose_project" --filter label=com.docker.compose.volume=worker-artifacts)"
if [ -z "$artifact_volume" ] || [ "$(printf '%s\n' "$artifact_volume" | wc -l | tr -d ' ')" != "1" ]; then
  echo "Expected exactly one worker-artifacts volume; found: $artifact_volume" >&2
  exit 1
fi

docker run --rm -v "$artifact_volume:/data:ro" -v "$work_dir:/backup" alpine:3.21 tar -czf /backup/artifacts.tar.gz -C /data .
[ -s "$work_dir/artifacts.tar.gz" ] || { echo "Runtime artifact archive is empty" >&2; exit 1; }

git_commit="$(git -C "$repo_root" rev-parse HEAD 2>/dev/null || printf unknown)"
cat > "$work_dir/backup-manifest.txt" <<EOF
backup_name=$backup_name
created_at_utc=$timestamp
repository_commit=$git_commit
compose_project=$compose_project
contents=database.dump,artifacts.tar.gz
EOF
chmod 600 "$work_dir"/*
(cd "$work_dir" && sha256sum database.dump artifacts.tar.gz backup-manifest.txt > SHA256SUMS && sha256sum -c SHA256SUMS)

recipient="$(tr -d '\r\n' < "$recipient_file")"
case "$recipient" in age1*) ;; *) echo "Recipient file does not contain an age public recipient" >&2; exit 1 ;; esac
tar -C "$work_dir" -czf - . | age -r "$recipient" -o "$encrypted"
chmod 600 "$encrypted"
sha256sum "$encrypted" > "$encrypted.sha256"
chmod 600 "$encrypted.sha256"
backup_complete=1

# Verify that the produced ciphertext can be decrypted and contains a readable archive.
# The production host deliberately has no decryption identity. Decryption is verified on a separate recovery host.

if [ -n "$rclone_destination" ]; then
  command -v rclone >/dev/null 2>&1 || { echo "LIXH_BACKUP_RCLONE_DEST is set but rclone is missing" >&2; exit 1; }
  remote_cipher="${rclone_destination%/}/$(basename "$encrypted")"
  remote_checksum="$remote_cipher.sha256"
  rclone copyto --immutable "$encrypted" "$remote_cipher"
  rclone copyto --immutable "$encrypted.sha256" "$remote_checksum"
  local_cipher_hash="$(sha256sum "$encrypted" | awk '{print $1}')"
  remote_cipher_hash="$(rclone cat "$remote_cipher" | sha256sum | awk '{print $1}')"
  local_checksum_hash="$(sha256sum "$encrypted.sha256" | awk '{print $1}')"
  remote_checksum_hash="$(rclone cat "$remote_checksum" | sha256sum | awk '{print $1}')"
  [ "$local_cipher_hash" = "$remote_cipher_hash" ] || { echo "Remote ciphertext checksum mismatch" >&2; exit 1; }
  [ "$local_checksum_hash" = "$remote_checksum_hash" ] || { echo "Remote checksum sidecar mismatch" >&2; exit 1; }
  echo "Encrypted backup uploaded and remotely verified: $remote_cipher"
else
  echo "No LIXH_BACKUP_RCLONE_DEST configured; encrypted backup remains local."
fi

rm -rf "$work_dir"
printf 'Encrypted backup created: %s\n' "$encrypted"
printf 'Ciphertext checksum: %s\n' "$encrypted.sha256"
printf 'Reminder: verify decryption and key escrow from a separate recovery host; the private identity must not be installed here.\n'
