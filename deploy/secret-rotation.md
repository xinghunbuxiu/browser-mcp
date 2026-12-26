# Deployment secret rotation runbook

This runbook covers the secrets currently consumed by the single-host Compose deployment. It is an operator procedure, not an automated rotation service. Perform it in a maintenance window, keep a verified database/artifact backup, and never paste secret values into tickets, chat, shell command arguments or CI logs.

## Secret inventory and behavior

| Secret / setting | Consumers | Rotation behavior |
| --- | --- | --- |
| `LIXH_BROWSER_DATABASE_PASSWORD` | PostgreSQL role and Gateway connection URL | The PostgreSQL image reads `POSTGRES_PASSWORD` only when initializing an empty data directory. Changing the Compose environment alone does **not** change the password stored in an existing database. |
| `LIXH_BROWSER_WORKER_TOKEN` | Gateway and Browser Runtime | Both processes must switch together. A mismatch rejects Gateway-to-Runtime calls. Restarting Runtime invalidates all in-memory browser contexts. |
| Confidential OAuth client secret | External confidential MCP client and Gateway hash | There is no in-place secret-rotation endpoint. Register a replacement client, migrate the consumer, then disable the old client. Disabling revokes its access tokens, refresh tokens and consents. |
| `LIXH_BROWSER_BOOTSTRAP_PASSWORD` | Gateway bootstrap on an empty database only | It is not a live administrator password setting. Once any user exists, changing this environment variable does not change an existing password. |
| Backup encryption/KMS key | External backup storage/operator | Managed outside this application. Re-encrypt retained backups or use the storage provider's documented key-rotation workflow before retiring an old key. |

The OAuth issuer, resource audience, Console origin and CIMD host allowlist are configuration/identity boundaries, not ordinary rotating secrets. Do not change them as part of a routine credential rotation.

## Before any rotation

1. Schedule a maintenance window and notify any active MCP clients.
2. Close active browser sessions through Console. Runtime contexts are in memory and are not restored after a Runtime restart.
3. Create and verify a paired PostgreSQL plus Runtime-artifact backup using [backup-restore.md](backup-restore.md). Keep the backup off-host and encrypted.
4. Confirm access to the host, Docker Compose project, secret manager and the current administrator account.
5. Generate replacement values independently. For example, generate random bytes with `openssl rand -hex 32`; do not reuse one value across credentials.
6. Update the protected secret-manager record and deployment `.env` with restrictive permissions (for example, `chmod 600 .env`). Do not commit `.env`.

Use the same Compose project and `--env-file` for every command if the deployment does not use the default project or environment-file location.

## Rotate the PostgreSQL password

The role password in PostgreSQL must be changed explicitly; updating `.env` alone is insufficient.

1. Stop application services while leaving the database running:

   ```sh
   docker compose -f compose.yaml stop console mcp gateway
   ```

2. Open an interactive PostgreSQL session using the local container socket:

   ```sh
   docker compose -f compose.yaml exec database psql -U lixh_browser -d lixh_browser
   ```

3. At the `psql` prompt, run `\password lixh_browser`. Enter the new value at the hidden prompts. Do not use an `ALTER ROLE ... PASSWORD '...'` command containing a literal secret in shell history or logs. Exit with `\q`.

4. Update `LIXH_BROWSER_DATABASE_PASSWORD` in the secret manager and protected `.env` to exactly the new value. The Compose URL embeds this value; avoid characters that require URI percent-encoding, or correctly percent-encode it before use.

5. Recreate the application services with the new environment:

   ```sh
   docker compose -f compose.yaml up -d gateway mcp console
   ```

6. Verify Gateway and MCP health, administrator login, OAuth token validation and a complete MCP browser-session workflow. If Gateway cannot connect, keep ingress unavailable and correct the role/environment mismatch before reopening access.

Do not delete or recreate the database volume. The database container's initialization variable is not the authoritative password after first initialization.

## Rotate the Gateway–Runtime shared token

1. Close all active sessions and stop the services that use the token:

   ```sh
   docker compose -f compose.yaml stop console mcp gateway browser-runtime
   ```

2. Generate a new independent `LIXH_BROWSER_WORKER_TOKEN` and update the protected secret-manager record and `.env`.
3. Start Runtime first, then Gateway and its dependants:

   ```sh
   docker compose -f compose.yaml up -d browser-runtime
   docker compose -f compose.yaml up -d gateway mcp console
   ```

4. Verify Runtime readiness, Gateway health, MCP health, and a full create/navigate/snapshot/screenshot/close workflow. Confirm no old token remains in deployment configuration or operator-managed secret stores.

Runtime restart destroys all live BrowserContexts. Do not promise that tabs, cookies or local storage survive this rotation.

## Rotate a confidential OAuth client credential

There is no in-place client-secret replacement endpoint. Use a replacement-client migration:

1. In Console, register a new confidential OAuth client with the required redirect URIs, scopes and resource audience. Store the newly returned secret in the consuming client's secret manager; it is shown only at creation.
2. Configure the consumer to use the new client ID and secret. Complete a fresh authorization and user consent flow.
3. Verify token exchange, refresh-token rotation and the required MCP operations with the replacement client.
4. Disable the old client in Console only after the consumer has migrated. This revokes that client's outstanding access tokens, refresh tokens and consents; existing sessions using those tokens will no longer authorize requests.
5. Remove the old secret from the consumer and operator-managed secret stores after confirming it is no longer needed.

Do not disable the old client before the replacement has been verified unless immediate revocation is the intended incident response.

## Rotate an administrator or user password

For an account whose current password is known, use the Console's **修改密码** action. The Gateway verifies the current password, enforces a 12-1024 character replacement, stores a fresh scrypt hash and writes a security audit event.

A successful change:
- Revokes every Console login session for that account, including the current session.
- Revokes the account's OAuth access tokens, refresh tokens and consents.
- Marks the account's active browser sessions closed and asks Runtime to close those contexts.
- Clears the current session cookie and requires a fresh login using the new password.

The change is atomic in PostgreSQL. If the Runtime close request fails, the account credentials and authorization revocations remain committed; the browser session is already inaccessible through Gateway and Runtime cleanup can be handled operationally. The bootstrap password environment variable is not involved.

This is a self-service change flow, not an administrator-forced reset for a user who has forgotten their password. For a forgotten password, use the documented recovery/incident process; do not update `password_hash` manually in SQL.

## Backup-key limitations

- Backup encryption keys are not managed by this Compose stack. Follow the external KMS/backup provider's key rotation and re-encryption procedure, retain recovery access to old keys for backups still encrypted with them, and test a restore before retiring an old key.
- Do not rotate OAuth issuer/resource audience or public Console origin as if they were secrets. Such changes affect client registration, token audience and redirect/Origin validation and require a separate migration plan.
- Backup encryption keys are not managed by this Compose stack. Follow the external KMS/backup provider's key rotation and re-encryption procedure, retain recovery access to old keys for backups still encrypted with them, and test a restore before retiring an old key.
- Do not rotate OAuth issuer/resource audience or public Console origin as if they were secrets. Such changes affect client registration, token audience and redirect/Origin validation and require a separate migration plan.

## Completion record

Record the rotation timestamp, affected secret class, operator, deployment commit, backup identifier/checksum, service health results and MCP smoke-test result. Never record secret values. If validation fails, keep public ingress closed and follow the normal backup/restore and incident procedures; do not silently roll back only one side of a shared credential.
