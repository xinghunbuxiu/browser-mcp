# Encrypted off-host backup procedure

This document defines the encryption and storage layer for the paired PostgreSQL + Runtime-artifact backup described in `backup-restore.md`. It does not create backups on a schedule; scheduling and monitoring remain operator responsibilities.

## Key model

- Use age recipient encryption for client-side encryption before data leaves the host.
- The age recipient (public key) may be present on the backup host. The age identity (private decryption key) must not be present on the production host, in the backup directory, or in object storage.
- Keep two recovery copies of the identity in separate protected locations. At least one copy should be offline and physically separate. Test recovery from a copy, not only from the primary workstation.
- Store object-storage credentials separately from application secrets and the age identity.
- If the age identity is lost, the backups cannot be decrypted. If it is exposed, treat all backups encrypted to that identity as compromised and rotate to a new identity.

## Create the recovery identity

Run once on a trusted operator workstation:

```sh
mkdir -p "$HOME/.config/age"
age-keygen -o "$HOME/.config/age/lixh-backup-identity.txt"
chmod 600 "$HOME/.config/age/lixh-backup-identity.txt"
age-keygen -y "$HOME/.config/age/lixh-backup-identity.txt" > "$HOME/.config/age/lixh-backup-recipient.txt"
chmod 600 "$HOME/.config/age/lixh-backup-recipient.txt"
```

Transfer only the public recipient to the backup host. Do not transfer the identity file.

## Encrypt a completed backup

On the production host, prefer `bash deploy/backup-create.sh` from the repository root. It reads the public recipient, encrypts the paired database/artifact backup, and optionally uploads and compares the remote ciphertext. The private age identity must remain on a separate recovery host. For a manual packaging workflow, first create and verify the plaintext backup directory using `backup-restore.md`, then package and encrypt it:

```sh
set -euo pipefail
backup_root="${LIXH_BACKUP_ROOT:-$HOME/lixh-browser-backups}"
timestamp="YYYYMMDDTHHMMSSZ"
backup_dir="$backup_root/$timestamp"
recipient="$(cat "$HOME/.config/age/lixh-backup-recipient.txt")"
encrypted="$backup_root/$timestamp.tar.gz.age"

tar -C "$backup_root" -czf - "$timestamp" | age -r "$recipient" -o "$encrypted"
chmod 600 "$encrypted"
sha256sum "$encrypted" > "$encrypted.sha256"
```

Upload only the `.age` ciphertext and its `.sha256` file. Do not upload plaintext dumps, artifact archives, the `.env` file, the age identity, or an unencrypted tarball.

## Off-host storage requirements

- Use a private object-storage bucket/container with least-privilege access, encryption in transit, versioning and immutable retention/object lock where supported.
- Keep a second encrypted copy in a different account or failure domain. A second bucket in the same account and region is not independent disaster recovery.
- Keep object-storage credentials outside the application `.env`; scope them to the backup prefix and deny public access.
- Example upload after configuring an `rclone` remote:

```sh
rclone copy --immutable "$encrypted" "$encrypted.sha256" remote:lixh-browser-backups/
```

Suggested initial retention for a low-volume self-hosted instance: 7 daily, 4 weekly and 12 monthly restore points. Treat this as an initial policy, not a measured requirement; adjust it to the actual recovery-point objective and storage budget. Never prune the newest known-good backup before a newer backup has passed checksum and restore validation.

## Verify and decrypt

Download the ciphertext and checksum to a restricted recovery host that holds an escrowed identity copy. The production backup script intentionally does not perform a decryption test because the private identity must not be installed on the production host. On the recovery host:

```sh
set -euo pipefail
cd /path/to/recovery-directory
sha256sum -c backup.tar.gz.age.sha256
age -d -i "$HOME/.config/age/lixh-backup-identity.txt" -o backup.tar.gz backup.tar.gz.age
mkdir restored
tar -xzf backup.tar.gz -C restored
cd restored/*
sha256sum -c SHA256SUMS
```

The outer checksum detects ciphertext corruption. Successful age decryption proves that the selected identity can unlock the object. The inner checksum validates the database dump and artifact archive. Neither check replaces a database + artifact restore drill.

Delete temporary plaintext files according to the recovery host's storage characteristics. Ordinary deletion is not guaranteed secure erasure on SSDs, snapshots or copy-on-write filesystems.

## Recovery-key rotation

1. Create a new age identity on a trusted workstation and escrow two recovery copies.
2. Test the new identity with a disposable encrypted test archive and a recovery copy.
3. Encrypt all new backups to the new recipient. During transition, optionally encrypt to both old and new recipients so both identities can decrypt new backups.
4. Re-encrypt retained backups to the new recipient, verify them, and upload replacements before retiring the old identity.
5. Keep the old identity until every retained backup has been verified under the new identity and the retention policy no longer requires the old ciphertext.
6. Record key identifier, creation/retirement dates and verification results. Never record private key material.

## Operational acceptance

- A scheduled backup job reports success only after PostgreSQL dump, artifact archive, inner checksums, encryption, off-host upload and remote checksum verification all succeed.
- Alert if no new verified off-host backup exists within the configured backup interval.
- At least quarterly, restore one randomly selected off-host backup on an isolated test host, including decryption-key recovery, PostgreSQL restore, artifact restore, owner checks and a fresh browser workflow.
- Record actual RPO and RTO from backup timestamps and measured restore duration. Do not claim point-in-time recovery; the current system provides paired logical/file backups, not continuous WAL archiving or replication.
