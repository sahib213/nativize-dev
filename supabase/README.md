# Supabase Billing Setup

This folder replaces the old license-key flow with GitHub sign-in, Supabase billing state, and Stripe Checkout using Stripe Managed Payments.

## 1. Database

Run `supabase/migrations/202606270001_billing.sql` in the Supabase SQL editor.
For Migration Hub, also run `supabase/migrations/202607100001_migration_hub.sql`.

It creates:

- `billing_customers`: Supabase user to Stripe customer mapping.
- `billing_entitlements`: the current paid plan, populated by Stripe webhooks.
- `app_activations`: one row per GitHub repo a user has activated.
- `get_billing_status()`: client-readable plan status.
- `activate_app(repo)`: server-side app-limit enforcement.

## 2. Edge Function Secrets

Set these Supabase edge function secrets:

```bash
supabase secrets set STRIPE_SECRET_KEY=sk_live_...
supabase secrets set STRIPE_WEBHOOK_SECRET=whsec_...
supabase secrets set STRIPE_PRICE_STARTER=price_...
supabase secrets set STRIPE_PRICE_PRO=price_...
supabase secrets set STRIPE_PRICE_MAX=price_...
supabase secrets set STRIPE_PRICE_MIGRATION=price_... # one-time Single Migration product
supabase secrets set SITE_URL=https://nativize.dev
supabase secrets set STRIPE_BRANDING_LOGO_FILE=file_... # optional
supabase secrets set STRIPE_BRANDING_ICON_FILE=file_... # optional
supabase secrets set SUPABASE_SERVICE_ROLE_KEY=...
```

`SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` are provided automatically by Supabase in hosted edge functions. If you run locally, set them too.

For support auto-replies and owner escalations, create a Resend API key and set:

```bash
supabase secrets set RESEND_API_KEY=re_...
supabase secrets set SUPPORT_FROM_EMAIL="Nativize Support <support@nativize.dev>"
supabase secrets set SUPPORT_TO_EMAIL=you@example.com
supabase secrets set SUPPORT_REPLY_TO_EMAIL=you@example.com # optional
```

If these email secrets are missing, `feedback-submit` still saves the request and
stores the bot's suggested reply in Supabase, but it will not send email yet.

The current Stripe sandbox setup uses CAD prices:

- Starter: $12 CAD one-time
- Pro: $29 CAD/month
- Max: $79 CAD/month

Products use Stripe tax code `txcd_10103001` for SaaS/software business use.

Create matching CAD products/prices in Stripe, then set these Supabase secrets to
the new live price IDs:

- Starter: `STRIPE_PRICE_STARTER`
- Pro: `STRIPE_PRICE_PRO`
- Max: `STRIPE_PRICE_MAX`
- Single Migration: `STRIPE_PRICE_MIGRATION` (one-time price; choose the amount in Stripe)

Live webhook destination:

```text
https://gaaxcbarmiwtojblkkyh.supabase.co/functions/v1/stripe-webhook
```

Endpoint ID: `we_1TmrFZLmsun3ElyeUzLEoshP`

## 3. Deploy Functions

```bash
supabase functions deploy create-checkout-session
supabase functions deploy cancel-subscription
supabase functions deploy stripe-webhook
supabase functions deploy feedback-submit
supabase functions deploy artifact-download
```

In Stripe, add a webhook endpoint pointing to:

```text
https://<project-ref>.supabase.co/functions/v1/stripe-webhook
```

Subscribe it to:

- `checkout.session.completed`
- `customer.subscription.created`
- `customer.subscription.updated`
- `customer.subscription.deleted`

The extension and website use the publishable Supabase anon key only. Stripe secret keys and webhook secrets stay in Supabase.

## Migration background worker and Studio release tools

The website, `migration-run`, and the generated source helper should be upgraded together. Previous source helpers still support regular copies, but cannot provide the new inventory, verification or final-sync actions. Foreground migrations do not require a queue.

For an isolated staging project first:

1. On a new project, load `website/supabase-feedback.sql` before running the numbered migrations; security hardening expects its base feedback tables. Then apply the numbered migrations through `20261212075515_migration_background_jobs.sql`. The job table and claim function are restricted to `service_role`.
2. Deploy `migration-run` and `push-test` with `--no-verify-jwt`. They validate browser bearer tokens using Supabase Auth themselves. The worker additionally accepts only its separate `MIGRATION_RUNNER_TOKEN` for `background_tick`.
3. Generate independent secrets: `MIGRATION_QUEUE_KEY` is 32 random bytes encoded in base64 (for example `openssl rand -base64 32`); `MIGRATION_RUNNER_TOKEN` should be at least 40 random ASCII characters (for example `openssl rand -hex 32`). Store them as Edge Function secrets. Store only the runner token and function URL in Vault for the scheduled call; never set credentials in the checked-in SQL.
4. Enable `pg_cron` and `pg_net` and schedule a request every minute, even when intake is disabled. In Vault, use the names `nativize_migration_runner_token` and `nativize_migration_runner_url` (the latter is the full `/functions/v1/migration-run` URL). Run the following in the staging SQL editor:

```sql
select cron.schedule('nativize-migration-worker', '* * * * *', $job$
  select net.http_post(
    url := (select decrypted_secret from vault.decrypted_secrets where name='nativize_migration_runner_url' limit 1),
    headers := jsonb_build_object('Content-Type','application/json','Authorization','Bearer ' ||
      (select decrypted_secret from vault.decrypted_secrets where name='nativize_migration_runner_token' limit 1)),
    body := '{"phase":"background_tick"}'::jsonb,
    timeout_milliseconds := 120000
  );
$job$);
```

5. Verify the scheduled response, then set `MIGRATION_BACKGROUND_ENABLED=true` to allow new jobs. Test start/close/reopen, cancellation, credential erasure, and notification on an isolated transfer. Keep the worker running when turning off intake so it can finish or expire existing jobs. Email uses the existing Resend configuration and only sends to a confirmed account email. Rotate the queue key only after draining active jobs.
6. Test the Studio relay with a paid account, Firebase HTTP v1 permission, a short-lived Google access token, and the registration token from your test app. Acceptance by Google is separate from delivery on-device. See [Firebase HTTP v1](https://firebase.google.com/docs/cloud-messaging/send/v1-api) and [Supabase scheduled Edge Functions](https://supabase.com/docs/guides/functions/schedule-functions).

Background status records retain a compact summary without credentials. A failed terminal job is not resumed automatically. Use a fresh destination when restarting a failed transfer, and review any partial writes in the original destination first. Verification currently compares counts, policy counts and storage file names/sizes. Verify login, RLS behavior and file contents separately.

### Integration test without production credentials

With PostgreSQL server tools, Node, and Deno installed, run `bash tools/test-migration-postgres.sh`. Set `PGBIN` to the PostgreSQL binaries directory if `pg_config` points to a client-only installation. The script starts a private throwaway cluster, calls the generated helper against the source, and verifies real writes, RLS, foreign key actions, final sync, synthetic sandbox fixture replay, and removal of worker credentials. It also exercises the generated restore script against a real database dump and checks the recovered file bytes. Storage HTTP, PostgREST, and S3 transport use fixtures. A separate hosted run must still prove the scheduler, real Supabase Storage and S3, Resend, and device delivery.

The sandbox never reads production records to generate seed data. It downloads a reviewed SQL script from destination schema metadata, which writes only to empty compatible tables when manually run. Preflight checks known bucket limits and an optional global upload limit supplied from the destination dashboard; plan quotas are still a dashboard check. The optional Auth URLs deployment file targets the selected project using the [Supabase Auth config API](https://supabase.com/docs/reference/api/v1-update-auth-service-config). It does not carry provider credentials or recreate database webhooks.

### Hosted staging smoke test

Run `NATIVIZE_STAGE_WORKDIR=/absolute/path/to/staging-cli-workdir node tools/test-hosted-staging.cjs` after applying the staging configuration above. The script refuses a different project ref and creates only synthetic accounts, migration records and a private Storage object. It verifies live Auth, entitlements and one-credit consumption, project ownership, private Storage, and scheduled cleanup of an expired job. It does not send a Firebase push or a Resend email, and it cannot substitute for a complete transfer between two isolated projects or a real AWS archive run.

For a Chrome check of the source and destination screens, set `NATIVIZE_STAGE_WORKDIR` and `NATIVIZE_STAGE_HELPER_KEY_FILE` and run `node tools/serve-migration-staging.cjs`. The preview serves the checked-out wizard on loopback, uses a generated staging-only Max test account, and points its API calls to staging. It expects a temporary `migrate-helper` already deployed to staging. Use a ping-only helper if testing the source screen without a separate empty target. Never copy the production billing app database as a fixture. Close the preview server and remove temporary helper access afterward.
