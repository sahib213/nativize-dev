// Invoked by test-migration-postgres.sh against the throwaway databases only.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { backupKit } = require("../website/lib/project-operations");

const root = process.env.PGINTEGRATION_ROOT;
const base = process.env.PGINTEGRATION_URL;
assert.match(root || "", /\/nativize-e2e\.[^/]+$/);
assert.match(base || "", /^postgresql:\/\/[^/]+@127\.0\.0\.1:\d+$/);
const ref = "abcdefghijklmnopqrst", snapshot = "1-1";
const archive = path.join(root, "nativize", ref, snapshot);
fs.mkdirSync(path.join(archive, "storage", "uploads"), { recursive: true });
fs.mkdirSync(path.join(root, "bin"));
const run = (cmd, args, options = {}) => {
  const result = spawnSync(cmd, args, { encoding: "utf8", ...options });
  assert.equal(result.status, 0, result.stderr || result.error?.message);
  return result.stdout;
};
run("pg_dump", ["--dbname=" + base + "/move_source", "--format=custom", "--schema=public", "--no-owner", "--no-privileges", "--file=" + path.join(archive, "public.dump")]);
fs.writeFileSync(path.join(archive, "storage", "uploads", "sample.txt"), "sample fixture\n");
fs.writeFileSync(path.join(root, "bin", "aws"), `#!/bin/bash
set -eu
[[ $1 == --region && $3 == s3 ]]
[[ $5 == s3://archive-fixture/nativize/* ]]
item="$PGINTEGRATION_ROOT/\${5#s3://archive-fixture/}"
case "$4" in
  ls) find "$item" -type f -print ;;
  cp) cp -- "$item" "$6" ;;
  *) exit 1 ;;
esac
`, { mode: 0o700 });
const script = path.join(root, "restore.sh");
fs.writeFileSync(script, backupKit(ref, "daily")["nativize/restore.sh"]);
const env = { ...process.env, ARCHIVE_BUCKET: "archive-fixture", ARCHIVE_REGION: "test-region", RESTORE_DB_URL: base + "/move_restore?sslmode=disable", PATH: path.join(root, "bin") + ":" + process.env.PATH };
assert.notEqual(spawnSync("bash", [script, "inspect", snapshot], { env }).status, 0, "Partial snapshots cannot be opened");
fs.writeFileSync(path.join(archive, "COMPLETE"), "completed fixture\n");
assert.match(run("bash", [script, "inspect", snapshot], { env }), /sample\.txt/);
const output = path.join(root, "restored-sample.txt");
run("bash", [script, "file", snapshot, "uploads/sample.txt", output], { env });
assert.equal(fs.readFileSync(output, "utf8"), "sample fixture\n");
assert.notEqual(spawnSync("bash", [script, "file", snapshot, "uploads/sample.txt", output], { env }).status, 0, "Existing files must not be overwritten");
run("bash", [script, "table", snapshot, "authors"], { env });
assert.equal(run("psql", ["--dbname=" + base + "/move_restore", "-AtXc", "select count(*) from public.authors"]).trim(), "2");
console.log("Generated restore kit rejected a partial snapshot, restored real Postgres rows and recovered the original file bytes. S3 used a filesystem fixture.");
