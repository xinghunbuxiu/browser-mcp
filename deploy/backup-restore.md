# Single-host backup and restore runbook

This runbook covers the persistent state in the current Docker Compose deployment. It is an operator procedure, not an automated backup service. Perform a restore drill on a separate test host before relying on these backups.

## What must be backed up

| Data | Location | Required |
| --- | --- | --- |
| Gateway identity, OAuth grants/tokens, session ownership, configuration and audit records | PostgreSQL volume `gateway-database` | Yes |
| Closed-session screenshots, trace ZIPs, timelines and manifests | Runtime volume `worker-artifacts` | Yes |
| Deployment secrets and public-origin configuration | The operator's secret manager / protected offline copy of `.env` | Yes, separately |

The database and artifact volume are a pair. Restoring only one can leave database archive records pointing to missing files, or files without matching ownership records. Never put the production `.env` file in the same unencrypted backup directory as the database dump.

Browser contexts are in-memory and cannot be restored. Close active browser sessions before taking a backup. A Runtime restart invalidates any remaining active contexts; it does not restore tabs, cookies or local storage.

## Create a backup

Run from the `deploy/` directory on the Compose host. Schedule a maintenance window and stop ingress first so no new Console or MCP operations arrive. Then close active sessions from Console and stop the application services. Keep PostgreSQL running for the dump.

```sh
set -euo pipefail
cd /path/to/browser-mcp/deploy

backup_root="${LIXH_BACKUP_ROOT:-$HOME/lixh-browser-backups}"
timestamp="$(date -u +%Y%m%dT%H%M%SZ)"
backup_dir="$backup_root/$timestamp"
mkdir -p "$backup_dir"
chmod 700 "$backup_root" "$backup_dir"

docker compose -f compose.yaml stop console mcp gateway browser-runtime

docker compose -f compose.yaml exec -T database \
  pg_dump -U lixh_browser -d lixh_browser -Fc > "$backup_dir/database.dump"

runtime_container="$(docker compose -f compose.yaml ps -a -q browser-runtime)"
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

backup_dir="$(cd "$backup_dir" && pwd -P)"
docker run --rm \
  -v "$artifact_volume:/data:ro" \
  -v "$backup_dir:/backup" \
  alpine:3.21 \
  tar -czf /backup/artifacts.tar.gz -C /data .

(
  cd "$backup_dir"
  sha256sum database.dump artifacts.tar.gz > SHA256SUMS
)
chmod 600 "$backup_dir"/*
echo "Backup created at $backup_dir"
```

Keep the services stopped until both backup files and the checksum file exist. If any command fails, do not label the backup complete. Restart the stack with `docker compose -f compose.yaml up -d` after resolving the failure.

Encrypt the completed backup before it leaves the host. Follow [backup-encryption.md](backup-encryption.md) for age client-side encryption, recovery-key escrow, off-host object-storage controls, verification, retention and key rotation. Preserve the matching `.env` secrets separately in a secret manager. The bootstrap password is not a substitute for the current administrator password hash stored in PostgreSQL.

## Create an encrypted backup with the automation script

The repository includes `backup-create.sh`. It creates the paired database/artifact backup, writes a non-secret manifest and checksums, encrypts the package with the configured age recipient, optionally uploads the ciphertext with rclone, and verifies the uploaded bytes. It removes its temporary plaintext working directory and restarts the application services on success or failure.

Prerequisites: Docker Compose, `age`, `sha256sum`, `tar`, a configured `deploy/.env`, and a public age recipient file. The private age identity is deliberately not required or accepted on the production host.

```sh
cd /path/to/browser-mcp
export LIXH_BACKUP_AGE_RECIPIENT_FILE="$HOME/.config/age/lixh-backup-recipient.txt"
export LIXH_BACKUP_ROOT="$HOME/lixh-browser-backups"
# Optional: configure an rclone remote and destination prefix first.
export LIXH_BACKUP_RCLONE_DEST="remote:lixh-browser-backups"
bash deploy/backup-create.sh
```

If `LIXH_BACKUP_RCLONE_DEST` is unset, the encrypted archive and checksum remain local; the script does not claim an off-host backup exists. If it is set, rclone uploads both files and performs download-backed comparisons. Configure bucket versioning, immutable retention and a second failure-domain copy at the storage provider; the script does not create those provider policies or prune backups.

The script stops Console, MCP, Gateway and Runtime during the paired snapshot and attempts to restart them on every exit path. It does not stop an external reverse proxy, so the operator must place ingress into maintenance mode before running it. Do not run it against a production system without an approved maintenance window.

## Verify a backup

```sh
cd /path/to/backup-directory
sha256sum -c SHA256SUMS
```

A successful checksum proves file integrity only. It does not prove that PostgreSQL can restore the dump or that the artifact archive is complete. A restore drill is required.

## Run an isolated restore drill

The repository includes `backup-restore-smoke.sh` for a non-destructive validation on an isolated test Compose deployment. Run it from the repository root after the test stack has been started and has generated at least one closed-session archive:

```sh
bash deploy/backup-restore-smoke.sh
```

The script stops the application services while leaving the source PostgreSQL and artifact volumes intact. It creates a database dump and artifact archive, restores PostgreSQL into a separate temporary PostgreSQL container, extracts artifacts into a separate temporary Docker volume, verifies an active administrator exists, compares every restored artifact file checksum, then restarts the original Compose services. Temporary restore resources are removed on exit.

This drill validates the backup format and restore mechanics for the current schema and artifact layout. It is not a scheduled backup, does not validate off-host storage or encryption-key recovery, and is not a substitute for a production recovery exercise. Run it only on a test deployment or during an explicitly approved maintenance window; it causes application downtime while the source volumes are backed up.

## Restore on the same Compose project

**Destructive operation:** this replaces the current database contents and artifact volume contents. Confirm the target Compose project and backup directory before proceeding. Stop ingress and all application services first.

```sh
set -euo pipefail
cd /path/to/browser-mcp/deploy
backup_dir="/absolute/path/to/backup-directory"

(cd "$backup_dir" && sha256sum -c SHA256SUMS)

docker compose -f compose.yaml stop console mcp gateway browser-runtime
docker compose -f compose.yaml up -d database

docker compose -f compose.yaml exec -T database \
  pg_restore -U lixh_browser -d lixh_browser --clean --if-exists --no-owner \
  < "$backup_dir/database.dump"

runtime_container="$(docker compose -f compose.yaml ps -a -q browser-runtime)"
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
  -v "$artifact_volume:/data" \
  -v "$backup_dir:/backup:ro" \
  alpine:3.21 \
  sh -ec 'find /data -mindepth 1 -maxdepth 1 -exec rm -rf {} +; tar -xzf /backup/artifacts.tar.gz -C /data'

docker compose -f compose.yaml up -d
```

If `pg_restore` reports errors, stop and investigate rather than starting the application against a partially restored database. Do not use `docker compose down -v`; it deletes the named volumes.

## Post-restore validation

1. Confirm all Compose services become healthy: `docker compose -f compose.yaml ps`.
2. Sign in to Console with an existing administrator account from the restored database.
3. Confirm OAuth client registrations and consent records are present; verify an existing token is still accepted only if it was not revoked or expired at backup time.
4. Open the archive list and inspect several restored manifests, screenshots and trace ZIPs.
5. Confirm archive ownership remains correct using a non-admin user account.
6. Create a new browser session, navigate to a public HTTPS test page, take a screenshot, close it and verify its archive.
7. Confirm the Runtime is reachable only through Gateway and browser HTTPS egress still uses the proxy.

A restored database may contain records for sessions that were active at backup time. Those browser contexts cannot be resumed. Reconcile them as lost/closed according to the normal lifecycle behavior; do not treat a database row as proof that a browser process survived.

## Retention and recovery objectives

- Store at least one recent encrypted backup off-host and keep a second copy in a separate failure domain.
- Define an explicit retention policy and test that old backups can be removed without deleting the newest known-good backup.
- Record backup timestamp, repository commit, Compose project name and checksum with each backup.
- Establish RPO/RTO from actual scheduled backup frequency and measured restore drills; this repository does not currently provide continuous replication or point-in-time recovery.
- Rotate deployment secrets through a controlled maintenance procedure. Do not rotate database credentials, Worker shared tokens or OAuth issuer/resource identifiers as an ad-hoc response to a failed restore.
