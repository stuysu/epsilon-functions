# Epsilon Functions

Supabase Edge Functions (TypeScript on Deno) behind
[Epsilon](https://github.com/stuysu/epsilon). They do the work the browser
can't be trusted with: approvals, room reservations, strikes, invites and
sending email.

Each folder with an `index.ts` is one function, served at
`/functions/v1/<folder name>`. `main/` is the router used on the self-hosted
server: it checks the JWT (when `VERIFY_JWT=true`) and hands the request to
the right function. `calendar-feed` (opened by calendar apps),
`export-voters` (checks the vote site's own token), `fetch-schedule` (a public
read) and `apply-notify` (checks callers itself) skip that check. `_shared/`
holds code used by several functions, for example CORS headers (`cors.ts`),
the service-role client (`supabaseAdmin.ts`), the mail transport (`emailTransport.ts`), HTTP responses (`http.ts`) and
common helpers (`utils.ts`).

## Local development

See `docs/local-setup.md` in the site repo for running these against a local
Supabase stack, with Mailpit catching email.

Before you push:

```sh
deno fmt            # CI runs deno fmt --check
deno lint
deno check ./*/index.ts
deno test --allow-env   # unit tests: _shared/*_test.ts
```

CI (`.github/workflows/ci.yml`) runs the same four on every PR and on
`master`, with the Deno version pinned there.

## Deploying

**Merging to `master` deploys to production.** A GitHub webhook tells the
server to pull and reload the functions. There is no staging and no automatic
rollback; to undo, revert the merge on `master`.

So the CI check should be required before merging (Settings → Branches →
protect `master` → require the `check` status). If a release also needs a
migration, apply the migration first. See the site repo's
`docs/release-checklist.md`.

## Environment variables

Set on the server's edge runtime. A local `supabase functions serve` provides
the `SUPABASE_*` ones itself.

| Name                                                      | Used for                                                                                          |
| --------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| `SUPABASE_URL`                                            | API URL for the Supabase clients                                                                  |
| `SUPABASE_ANON_KEY`                                       | Client that acts as the calling user                                                              |
| `SUPABASE_SERVICE_ROLE_KEY`                               | Admin client in `_shared/supabaseAdmin.ts`                                                        |
| `SUPABASE_PUBLIC_URL`                                     | Optional: public API URL for storage links, when `SUPABASE_URL` is an internal address            |
| `NODEMAILER_HOST`, `NODEMAILER_PORT`, `NODEMAILER_SECURE` | SMTP server (`NODEMAILER_SECURE=true` for TLS)                                                    |
| `NODEMAILER_EMAIL`, `NODEMAILER_PASSWORD`                 | SMTP login                                                                                        |
| `NODEMAILER_FROM`                                         | From address on outgoing mail                                                                     |
| `SITE_URL`                                                | Links in emails, e.g. `https://epsilon.stuysu.org`                                                |
| `JWT_SECRET`                                              | `main/` router: verifies JWTs signed with this secret                                             |
| `SUPABASE_JWKS`                                           | `main/` router: optional JWKS (JSON) used instead of `JWT_SECRET`                                 |
| `VERIFY_JWT`                                              | `main/` router: `true` to reject requests without a valid JWT                                     |
| `NOTIFICATION_WEBHOOK`                                    | Optional, `export-voters`: Discord-style webhook told who exported                                |
| `VOTE_PUBLIC_KEY`                                         | `export-voters`: optional fallback RS256 public key (PEM) used if vote.stuysu.org cannot be read. |

## Dependencies

Dependabot can't update Deno imports, only the Actions versions. Bump
`deno.json` imports by hand and commit the updated `deno.lock`.

## SU Applications: apply-notify

Sends the emails queued by migration 067: "You have an update" when organizers
message a student's ID or post to everyone, and "Your result is ready" on
release. Each email names the application and links to it; the update and the
result stay on Epsilon. One email per person per batch. The site calls it after
organizers send a message or release results, and the database calls it every
minute while emails are waiting (migration 071), so nothing depends on an open
tab. Any signed-in user can call it; it only sends what is already queued. The
database's call has no JWT, so the router lets it through and the function
checks its secret.

It uses the service role key to claim the queue. Like apply-email-viewers it
only sends with `APPLY_EMAIL_MODE=send`; otherwise it is a dry run that leaves
the queue pending. Deploy after migration 067.

The site requests batches of 25 until the queue drains; the database's call
sends every batch it can in 35 seconds. Failed sends and interrupted claims are
retried after 30 minutes, and anything unsent for 3 days is dropped. SMTP
acceptance followed by a crash before confirmation
can cause a duplicate email.

```bash
deno test apply-notify/handler_test.ts
deno check apply-notify/index.ts
```

## SU Applications: apply-email-viewers

POST a JSON body containing `application_id`, `subject`, `body`, and optionally
`dry_run: true`. The function verifies the caller JWT with Supabase Auth, then
checks global ADMIN/APPLICATIONS permission through the server client. Only
hybrid applications are eligible. Recipients come from the viewer list; viewing
is not proof of applying. Messages use BCC batches of at most 50 and the fixed
viewer disclaimer. Addresses, message content and tokens are never logged.

Success returns `{ sent, dry_run }`; a dry run additionally returns `recipients`
and `batches`, with `sent: 0`. After a send-batch failure, HTTP 502 returns
`{ sent, failed_batch, error, dry_run: false }`: `sent` counts only completed
batches and `failed_batch` is one-based. No later batch is attempted. The failed
SMTP transaction can have an uncertain outcome. The UI displays partial counts
and requires confirmation before retrying the **whole** viewer list; it does not
resume or deduplicate a prior attempt. Check provider delivery before retrying.

### Server environment

| Variable                                                  | Purpose                                                    |
| --------------------------------------------------------- | ---------------------------------------------------------- |
| `SUPABASE_URL`                                            | The intended stack’s API URL, internal where appropriate   |
| `SUPABASE_SERVICE_ROLE_KEY`                               | Server-only service credential; never frontend env         |
| `APPLY_EMAIL_MODE`                                        | `send` sends real email; unset or anything else is dry-run |
| `NODEMAILER_FROM`                                         | Sender address for real sends                              |
| `NODEMAILER_HOST`, `NODEMAILER_PORT`, `NODEMAILER_SECURE` | Existing shared SMTP configuration                         |
| `NODEMAILER_EMAIL`, `NODEMAILER_PASSWORD`                 | Server-only SMTP credentials                               |

Keep the existing main runtime’s JWT/JWKS verification configuration. This worker
independently verifies the user even when the local main gateway skips its outer
JWT check. Never copy local demo credentials into a production configuration.

The function sends real email only when `APPLY_EMAIL_MODE=send` is set on the
server. Unset or any other value is **dry-run**, and no SMTP module is imported.
Never set it on a local stack. A request with `dry_run: true` always forces
dry-run, even when sending is enabled; the frontend sets that flag when served
from localhost or 127.0.0.1. Actual SMTP sending has not been tested yet.

### Deploy order and verification

Complete migration 067, the `apply` bucket/policies and approved permission grants
before deploying this function. The existing contributor guide describes a
`master` webhook deployment into the functions volume (historically
`/srv/supabase/supabase/docker/volumes/functions`); the owner must verify that
current pipeline/path before use. This task does not push, deploy or contact the
production server. If a different hosted Supabase deployment is chosen, use its
normal Edge Functions deployment process with these same server-only variables.

Deploy `apply-email-viewers/` alongside the unchanged `_shared/` and `main/`
folders with `APPLY_EMAIL_MODE` unset. Check preflight, missing/invalid login,
non-admin denial, full-anonymity denial and an admin hybrid dry run returning
`sent: 0`. Then set `APPLY_EMAIL_MODE=send`, restart the functions container, and
send one test to a hybrid application that only you have viewed. Never exercise
real delivery locally.

Run:

```bash
deno test apply-email-viewers/handler_test.ts
deno check apply-email-viewers/index.ts
```

Tests use a mock sender for the BCC/footer/partial-failure path and cannot send
email. See epsilon-database/README.md for the complete owner-run setup order,
including the offline Drive-file-ID import. Real Drive verification, credential
rotation, live bucket creation and old-site cutover remain owner actions.
