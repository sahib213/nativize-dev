# Nativize feature suite implementation plan

**Goal:** Expand Migration and Studio with the ten approved workflows while preserving existing paid access and credential cleanup.

**Architecture:** Keep transient requests and the current browser runner compatible. Put durable jobs behind a server-only queue, and run customer-owned ongoing backups and function deployments from their GitHub repository.

**Tech stack:** Static browser JS, Supabase Postgres and Deno Edge Functions, GitHub Actions, Firebase HTTP v1.

## Global constraints

- Preserve paid migration ownership, source read-only access and explicit destination selection.
- Never publish an app, write to the default Git branch, delete source data, or collect live backup credentials in Nativize.
- Expire background credentials and clear them on completion or cancellation. Surface incomplete checks and transfer limits.

## Migration

- [x] Add read-only inventory and paginated verification in `migration-run/runner.ts` and `migration-helper-code.js`. Put preflight on review and verification before credential cleanup.
- [x] Add a service-only leased queue with encrypted credentials, bounded retry, expiry, and terminal cleanup. Reuse phase actions and route progress and cancellation through the existing paid project. Verify with isolated SQL and worker fixtures before hosting.
- [x] Add a controlled final sweep and explicit schema-only sandbox mode. Verify that the sandbox never requests auth, table rows or storage objects. Final sync orders foreign-key dependencies and never mirrors source deletions.

## GitHub and operations

- [x] Scan exact Supabase references on a pinned commit and offer explicit review before creating a draft PR. Test that the base branch is not written and key files receive no secret values.
- [x] Expose customer-owned workflows for function deployment and scheduled backups, and explicit file and table restore commands. Validate generated YAML, shell syntax and the restore boundary.

## Studio

- [x] Add a local readiness report driven by the current kit configuration, separating static checks from device / store checks.
- [x] Add a signed-in paid FCM test sender accepting a short-lived scoped Google token. Verify the single-device request contract with fixtures. Real delivery is a separate device gate.

## Verification

- [x] Run `npm test`, `npm run seo:audit`, Deno checks and local browser smoke tests. Check queue permissions, leases, expiry and a one-table backup restore in isolated Postgres.
- [ ] Run an isolated hosted migration through finish, final sync and restore. Confirm hosted scheduling, email, real repository draft/function workflow and Firebase delivery before publishing.
