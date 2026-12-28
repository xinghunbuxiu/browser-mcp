import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, chmod, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));
const sourceScript = join(repoRoot, "deploy/backup-create.sh");

async function fixture(t, failures = {}) {
  const root = await mkdtemp(join(tmpdir(), "lixh-backup-test-"));
  const bin = join(root, "bin");
  const deploy = join(root, "repo", "deploy");
  const backupRoot = join(root, "backups");
  await mkdir(bin, { recursive: true });
  await mkdir(deploy, { recursive: true });
  await writeFile(join(deploy, "backup-create.sh"), await readFile(sourceScript));
  await writeFile(join(deploy, ".env"), "TEST=1\n", { mode: 0o600 });
  const recipient = join(root, "recipient.txt");
  await writeFile(recipient, "age1testrecipient000000000000000000000000000000000000000000000\n");
  const log = join(root, "commands.log");

  const docker = `#!/usr/bin/env bash
set -e
printf '%s\\n' "$*" >> "${log}"
if [ "\${1:-}" = "compose" ]; then
  shift 5
  command="\${1:-}"; shift || true
  case "$command" in
    stop) exit 0 ;;
    exec)
      if [ "\${MOCK_FAIL:-}" = "pg_dump" ]; then exit 31; fi
      printf 'mock-postgres-dump'
      ;;
    ps) echo runtime-container ;;
    up) exit 0 ;;
    *) exit 32 ;;
  esac
elif [ "\${1:-}" = "inspect" ]; then
  echo test-compose-project
elif [ "\${1:-}" = "volume" ]; then
  echo test-artifact-volume
elif [ "\${1:-}" = "run" ]; then
  if [ "\${MOCK_FAIL:-}" = "artifact" ]; then exit 33; fi
  for arg in "$@"; do
    case "$arg" in *:/backup) dest="\${arg%:/backup}" ;; esac
  done
  mkdir -p "$dest"
  printf 'mock-artifacts' > "$dest/artifacts.tar.gz"
else
  exit 34
fi
`;
  const age = `#!/usr/bin/env bash
set -e
if [ "\${MOCK_FAIL:-}" = "age" ]; then printf partial > "$4"; exit 41; fi
while [ "$#" -gt 0 ]; do
  if [ "$1" = "-o" ]; then output="$2"; shift 2; else shift; fi
done
cat > "$output"
`;
  const rclone = `#!/usr/bin/env bash
set -e
if [ "\${MOCK_FAIL:-}" = "rclone" ]; then exit 51; fi
case "$1" in
  copyto)
    shift
    if [ "$1" = "--immutable" ]; then shift; fi
    mkdir -p "$(dirname "$2")"
    cp "$1" "$2"
    ;;
  cat) cat "$2" ;;
  *) exit 52 ;;
esac
`;
  for (const [name, script] of Object.entries({ docker, age, rclone })) {
    const path = join(bin, name);
    await writeFile(path, script, { mode: 0o700 });
    await chmod(path, 0o700);
  }
  const run = (failure = "", remote = "") => spawnSync("bash", [join(deploy, "backup-create.sh")], {
    cwd: join(root, "repo"),
    encoding: "utf8",
    env: {
      ...process.env,
      PATH: bin + ":" + process.env.PATH,
      HOME: root,
      LIXH_BACKUP_ROOT: backupRoot,
      LIXH_BACKUP_AGE_RECIPIENT_FILE: recipient,
      LIXH_BACKUP_RCLONE_DEST: remote,
      MOCK_FAIL: failure,
      MOCK_LOG: log
    }
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  return { root, backupRoot, log, run };
}

async function backupFiles(root) {
  try { return await readdir(root); } catch { return []; }
}

test("encrypted backup creates ciphertext and checksum, removes plaintext and restarts services", async (t) => {
  const f = await fixture(t);
  const result = f.run();
  assert.equal(result.status, 0, result.stderr);
  const files = await backupFiles(f.backupRoot);
  assert.equal(files.filter((name) => name.endsWith(".tar.gz.age")).length, 1);
  assert.equal(files.filter((name) => name.endsWith(".tar.gz.age.sha256")).length, 1);
  assert.equal(files.some((name) => name.startsWith(".lixh-backup.")), false);
  const log = await readFile(f.log, "utf8");
  assert.match(log, /compose.*up -d/);
});

for (const failure of ["pg_dump", "artifact", "age"]) {
  test(`backup failure at ${failure} removes plaintext and attempts service restart`, async (t) => {
    const f = await fixture(t);
    const result = f.run(failure);
    assert.notEqual(result.status, 0);
    assert.match(await readFile(f.log, "utf8"), /compose.*up -d/);
    assert.equal((await backupFiles(f.backupRoot)).some((name) => name.startsWith(".lixh-backup.")), false);
    if (failure === "age") assert.equal((await backupFiles(f.backupRoot)).some((name) => name.endsWith(".tar.gz.age")), false);
  });
}

test("remote upload failure returns nonzero but preserves the completed local encrypted backup", async (t) => {
  const f = await fixture(t);
  const result = f.run("rclone", "mock-remote:lixh-backups");
  assert.notEqual(result.status, 0);
  const files = await backupFiles(f.backupRoot);
  assert.equal(files.filter((name) => name.endsWith(".tar.gz.age")).length, 1);
  assert.equal(files.some((name) => name.startsWith(".lixh-backup.")), false);
});

test("remote upload copies ciphertext and checksum and verifies both streams", async (t) => {
  const f = await fixture(t);
  const remote = join(f.root, "remote");
  const result = f.run("", remote);
  assert.equal(result.status, 0, result.stderr);
  const localFiles = await backupFiles(f.backupRoot);
  const remoteFiles = await backupFiles(remote);
  assert.equal(remoteFiles.length, 2);
  assert.deepEqual([...remoteFiles].sort(), [...localFiles].sort());
});
