(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.NativizeProjectOperations = factory();
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";
  var validRef = /^[a-z0-9]{18,24}$/;
  var lines = function (items) { return items.join("\n") + "\n"; };

  function authSettings(site, redirects) {
    if (!site && !redirects) return null;
    function https(value, root) {
      if (/[*\s]/.test(value)) throw new Error("Use explicit HTTPS URLs without wildcards.");
      var url;
      try { url = new URL(value); } catch (_e) { throw new Error("Enter a valid HTTPS site or redirect URL."); }
      if (url.protocol !== "https:" || !url.hostname.includes(".") || url.username || url.password || url.hash || (root && url.search)) throw new Error("Use public HTTPS URLs without credentials or fragments.");
      return url.href;
    }
    var result = {};
    if (site) result.site_url = https(site.trim(), true);
    if (redirects) {
      var entries = redirects.split(/\s+/).filter(Boolean);
      if (entries.length > 30 || redirects.length > 4000) throw new Error("Enter up to 30 redirect URLs.");
      if (entries.length) result.uri_allow_list = Array.from(new Set(entries.map(function (url) { return https(url, false); }))).join(",");
    }
    return Object.keys(result).length ? result : null;
  }

  function deploymentKit(ref, functions, settings) {
    if (!validRef.test(ref)) throw new Error("Enter a destination Supabase project reference.");
    var names = functions.map(function (entry) { return entry.name; });
    if ((!names.length && !settings) || names.some(function (name) { return !/^[a-z][a-z0-9_-]{0,62}$/.test(name); })) throw new Error("Scan for supported functions or enter destination Auth settings.");
    var workflow = lines([
      "name: Deploy selected Supabase functions", "on: workflow_dispatch", "permissions:", "  contents: read", "jobs:", "  deploy:",
      "    runs-on: ubuntu-latest", "    timeout-minutes: 20", "    environment: nativize-functions", "    steps:",
      "      - uses: actions/checkout@v4"
    ].concat(names.length ? ["      - uses: supabase/setup-cli@v1", "        with:", "          version: 2.109.1",
      "      - name: Deploy to the reviewed project", "        env:", "          SUPABASE_ACCESS_TOKEN: ${{ secrets.NATIVIZE_SUPABASE_ACCESS_TOKEN }}",
      "        run: |"
    ].concat(names.map(function (name) { return "          supabase functions deploy " + name + " --project-ref " + ref + " --use-api"; })) : []).concat(settings ? [
      "      - name: Apply reviewed Auth URLs", "        env:", "          SUPABASE_ACCESS_TOKEN: ${{ secrets.NATIVIZE_SUPABASE_ACCESS_TOKEN }}", "        run: |",
      "          curl --fail --silent --show-error --max-time 30 --output /dev/null --request PATCH",
      "            --header \"Authorization: Bearer $SUPABASE_ACCESS_TOKEN\" --header 'Content-Type: application/json'",
      "            --data-binary @nativize/auth-settings.json https://api.supabase.com/v1/projects/" + ref + "/config/auth"
    ].map(function (line, i, all) { return i >= all.length - 3 && i < all.length - 1 ? line + " \\" : line; }) : []));
    var files = {
      ".github/workflows/nativize-deploy-functions.yml": workflow,
      "NATIVIZE-SETTINGS.md": lines(["# Supabase function switch-over", "", "Destination: `" + ref + "`", "",
        "1. Create a GitHub environment named `nativize-functions` and add `NATIVIZE_SUPABASE_ACCESS_TOKEN` as an environment secret. Use a token scoped for function deployment to this destination.",
        "2. Add the values of these secret names in the destination's Edge Functions settings. Obtain values from their providers. Do not commit them.", ""]
        .concat(functions.map(function (entry) { return "- `" + entry.name + "`: " + (entry.secrets.length ? entry.secrets.map(function (key) { return '`' + key + '`'; }).join(", ") : "No literal environment keys detected. Check shared modules and dynamic lookups."); }))
        .concat(["", "3. Confirm each function's JWT configuration in `supabase/config.toml`. Remove the temporary migration helper after the transfer.",
          "4. Review the workflow, merge it, and run it from GitHub Actions. Check function logs and test with a non-production request.",
          settings ? "5. This workflow patches the explicitly provided Auth URLs. If you supplied redirect URLs, that list replaces the destination list. Review `nativize/auth-settings.json` and grant Auth configuration write permission for this destination. Recreate other provider settings, webhooks and scheduled jobs manually." : "5. Copy Auth URLs, identity provider settings, Database Webhooks, and scheduled jobs manually. Verify each with a test account."]))
    };
    if (settings) files["nativize/auth-settings.json"] = JSON.stringify(settings, null, 2) + "\n";
    return files;
  }

  function backupKit(ref, weekday) {
    if (!validRef.test(ref)) throw new Error("Enter a Supabase project reference.");
    if (!["daily", "weekly"].includes(weekday)) throw new Error("Choose daily or weekly backups.");
    var workflow = lines([
      "name: Nativize database and storage backup", "on:", "  workflow_dispatch:", "  schedule:", "    - cron: '17 5 * * " + (weekday === "weekly" ? "0" : "*") + "'",
      "permissions:", "  contents: read", "concurrency:", "  group: nativize-backup", "  cancel-in-progress: false", "jobs:", "  backup:",
      "    runs-on: ubuntu-latest", "    environment: nativize-backups", "    timeout-minutes: 120", "    steps:", "      - uses: actions/checkout@v4",
      "      - name: Copy Supabase into the private archive", "        env:", "          SOURCE_DB_URL: ${{ secrets.NATIVIZE_BACKUP_DB_URL }}",
      "          SOURCE_ACCESS_KEY: ${{ secrets.NATIVIZE_STORAGE_ACCESS_KEY }}", "          SOURCE_SECRET: ${{ secrets.NATIVIZE_STORAGE_SECRET }}", "          SOURCE_REGION: ${{ vars.NATIVIZE_STORAGE_REGION }}",
      "          ARCHIVE_ACCESS_KEY: ${{ secrets.NATIVIZE_ARCHIVE_ACCESS_KEY }}", "          ARCHIVE_SECRET: ${{ secrets.NATIVIZE_ARCHIVE_SECRET }}",
      "          ARCHIVE_BUCKET: ${{ vars.NATIVIZE_ARCHIVE_BUCKET }}", "          ARCHIVE_REGION: ${{ vars.NATIVIZE_ARCHIVE_REGION }}",
      "          SNAPSHOT_ID: ${{ github.run_id }}-${{ github.run_attempt }}", "        run: bash nativize/backup.sh"
    ]);
    var script = lines([
      "#!/usr/bin/env bash", "set -euo pipefail", "umask 077", "export AWS_PAGER='' AWS_EC2_METADATA_DISABLED=true", "work=$(mktemp -d)", "trap 'rm -rf -- \"$work\"' EXIT",
      "endpoint=https://" + ref + ".storage.supabase.co/storage/v1/s3", "[[ ${SOURCE_DB_URL:?} == *'@db." + ref + ".supabase.co:'* || $SOURCE_DB_URL == *'://postgres." + ref + ":'* ]] || { echo 'Database URL does not match the configured project.'; exit 1; }",
      "[[ ${ARCHIVE_BUCKET:?} =~ ^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$ && ${SNAPSHOT_ID:?} =~ ^[0-9]+-[0-9]+$ ]] || exit 1",
      "prefix=s3://$ARCHIVE_BUCKET/nativize/" + ref + "/$SNAPSHOT_ID",
      "PGSSLMODE=require docker run --rm -e SOURCE_DB_URL -e PGSSLMODE -v \"$work:/snapshot\" -u \"$(id -u):$(id -g)\" postgres:18-alpine sh -c 'exec pg_dump --dbname=\"$SOURCE_DB_URL\" --schema=public --format=custom --no-owner --no-privileges --file=/snapshot/public.dump'",
      "source_s3() { AWS_ACCESS_KEY_ID=\"${SOURCE_ACCESS_KEY:?}\" AWS_SECRET_ACCESS_KEY=\"${SOURCE_SECRET:?}\" aws --region \"${SOURCE_REGION:?}\" --endpoint-url \"$endpoint\" s3 \"$@\"; }",
      "dest_s3() { AWS_ACCESS_KEY_ID=\"${ARCHIVE_ACCESS_KEY:?}\" AWS_SECRET_ACCESS_KEY=\"${ARCHIVE_SECRET:?}\" aws --region \"${ARCHIVE_REGION:?}\" s3 \"$@\"; }",
      "source_s3 ls > \"$work/buckets.txt\"", "while read -r date time bucket extra; do",
      "  [[ -n ${bucket:-} && $bucket =~ ^[a-zA-Z0-9._-]+$ && $bucket != '.' && $bucket != '..' && -z ${extra:-} ]] || { echo 'Unsupported source bucket name.'; exit 1; }",
      "  staging=$(mktemp -d \"$work/objects.XXXXXX\")", "  source_s3 sync \"s3://$bucket/\" \"$staging/\" --no-follow-symlinks --only-show-errors",
      "  dest_s3 sync \"$staging/\" \"$prefix/storage/$bucket/\" --no-follow-symlinks --only-show-errors", "  rm -rf -- \"$staging\"", "done < \"$work/buckets.txt\"",
      "dest_s3 cp \"$work/public.dump\" \"$prefix/public.dump\" --only-show-errors", "dest_s3 cp \"$work/buckets.txt\" \"$prefix/buckets.txt\" --only-show-errors",
      "printf 'project=%s\\nsnapshot=%s\\n' '" + ref + "' \"$SNAPSHOT_ID\" > \"$work/COMPLETE\"", "dest_s3 cp \"$work/COMPLETE\" \"$prefix/COMPLETE\" --only-show-errors", "echo 'Snapshot uploaded with a completion marker.'"
    ]);
    var restore = lines([
      "#!/usr/bin/env bash", "set -euo pipefail", "umask 077", "export AWS_PAGER='' AWS_EC2_METADATA_DISABLED=true PGSSLMODE=require", "work=$(mktemp -d)", "trap 'rm -rf -- \"$work\"' EXIT",
      "mode=${1:-}; snapshot=${2:-}", "[[ $snapshot =~ ^[0-9]+-[0-9]+$ && ${ARCHIVE_BUCKET:?} =~ ^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$ ]] || { echo 'Usage: restore.sh inspect|table|file RUN-ATTEMPT [item] [destination]'; exit 1; }",
      "prefix=s3://$ARCHIVE_BUCKET/nativize/" + ref + "/$snapshot", "archive() { aws --region \"${ARCHIVE_REGION:?}\" s3 \"$@\"; }",
      "archive cp \"$prefix/COMPLETE\" \"$work/COMPLETE\" --only-show-errors", "case $mode in",
      "  inspect) archive ls \"$prefix/\" --recursive ;;",
      "  table)", "    [[ ${3:-} =~ ^[a-zA-Z0-9_]{1,63}$ && ${RESTORE_DB_URL:?} != *'" + ref + "'* ]] || { echo 'Use a separate staging database and an exact public table name.'; exit 1; }",
      "    archive cp \"$prefix/public.dump\" \"$work/public.dump\" --only-show-errors", "    pg_restore --dbname=\"$RESTORE_DB_URL\" --exit-on-error --single-transaction --no-owner --no-privileges --schema=public --table=\"$3\" \"$work/public.dump\" ;;",
      "  file)", "    [[ ${3:-} == */* && -n ${4:-} && ! -e $4 && ! -L $4 ]] || { echo 'Provide bucket/path and a new local output file.'; exit 1; }",
      "    archive cp \"$prefix/storage/$3\" \"$work/object\" --only-show-errors", "    (set -o noclobber; cp \"$work/object\" /dev/stdout > \"$4\") ;;",
      "  *) echo 'Select inspect, table or file.'; exit 1 ;;", "esac"
    ]);
    var guide = lines(["# Customer-owned Supabase backups", "", "This workflow writes to **your private AWS S3 bucket**. Nativize never receives the backup credentials or copies.", "",
      "Create the `nativize-backups` GitHub environment. Add the secrets and variables shown in the workflow. Use a source Supabase session pooler connection for the database, and enable S3 access keys in Storage. Grant the archive key only the required S3 access and enable encryption, versioning and a lifecycle policy. Use a database endpoint and archive bucket you own.", "",
      "Scope: public schema and its data, and Storage file bytes. It does not restore Auth, Storage policies, bucket visibility, database roles, or other schemas. Use a Supabase-managed database backup for auth and platform-level recovery. The database and files are captured at different times. Large archives require enough runner disk space. Run and inspect a manual job before relying on the schedule.", "",
      "Set `ARCHIVE_BUCKET`, `ARCHIVE_REGION` and your own AWS CLI credentials before using `bash nativize/restore.sh`.", "",
      "- Preview: `bash nativize/restore.sh inspect RUN-ATTEMPT`", "- File: `bash nativize/restore.sh file RUN-ATTEMPT bucket/path ./recovered-file`", "- Public table: set `RESTORE_DB_URL` to a separate staging database, then `bash nativize/restore.sh table RUN-ATTEMPT table_name`. Use PostgreSQL 18 client tools and recreate any prerequisite types or extensions first.",
      "", "Only snapshots with a `COMPLETE` marker are accepted. A staging restore is the recovery test; an uploaded snapshot alone is not proof of recoverability."]);
    return { ".github/workflows/nativize-backups.yml": workflow, "nativize/backup.sh": script, "nativize/restore.sh": restore, "NATIVIZE-BACKUPS.md": guide };
  }
  return { authSettings: authSettings, deploymentKit: deploymentKit, backupKit: backupKit };
});
