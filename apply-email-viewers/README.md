# Application viewer email

Emails the viewers of a closed hybrid application in BCC batches of 50 with the
fixed viewer disclaimer. Recipient addresses and message contents are never
logged.

Every database call uses the caller's JWT (`SUPABASE_URL` and
`SUPABASE_ANON_KEY`), not the service role:

- `claim_application_email` runs before anything is sent. It checks
  `is_apply_admin_for`, refuses full-anonymity, draft and open applications and
  lists under 5 viewers, and refuses a real send within 10 minutes of the last
  one or with the same subject and body as an earlier one. It logs the recipient
  count, subject and a SHA-256 of the body, sets `viewers_read_at` (which stops
  the application reopening) and returns active viewers' emails. It computes the
  count itself, so a direct call can't log a false one. Bodies are validated
  first, so a bad request reads nothing.

Errors are JSON `{ error, code }`:

| Status | code         | When                                   |
| ------ | ------------ | -------------------------------------- |
| 400    | `invalid`    | bad JSON, application, subject or body |
| 405    | `invalid`    | not POST                               |
| 401    | `forbidden`  | missing or rejected JWT                |
| 403    | `forbidden`  | not an admin for this application      |
| 404    | `not_found`  | no such application                    |
| 400    | `not_hybrid` | full-anonymity application             |
| 409    | `open`       | application still open or a draft      |
| 409    | `too_few`    | fewer than 5 viewers                   |
| 429    | `cooldown`   | a real send in the last 10 minutes     |
| 409    | `duplicate`  | the same subject and body already sent |
| 502    | `failed`     | SMTP stopped part way                  |
| 500    | `failed`     | anything else                          |

A 404 without a `code` means the function itself is not deployed.

Real email is sent only when the server sets `APPLY_EMAIL_MODE=send`
(`mode.ts`). Unset or any other value means dry-run, which never imports the
SMTP module. Never set it on a local stack. A request body with
`dry_run: true` always forces a dry run; the frontend sets it on localhost or
127.0.0.1. Dry-run responses contain `sent: 0`, `recipients`, `batches` and
`dry_run: true`; logs contain counts only.

Batches go through one pooled SMTP connection set, closed after the request.
Messages are addressed `To:` the sender, with viewers in BCC.

Partial SMTP failure returns HTTP 502 with `sent` (confirmed earlier batches),
`failed_batch` (one-based) and a sanitized `error`; later batches stop. Check
provider delivery before retrying the full list, because the failed batch may
have an uncertain outcome.

Run `deno test apply-email-viewers/handler_test.ts`. No credentials or network
access are needed. No production deployment is authorized.
