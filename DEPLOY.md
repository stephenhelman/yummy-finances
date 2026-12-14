# Deploying to production

Run these in order. Do not skip ahead: step 6 is the first time a real bank is touched.

**Ground rules**

- Production is the Neon **default branch**. Dev is the Neon **`dev` branch**. Their endpoints differ; always check the host the tool prints before you let it write.
- The production database URL is never put in `.env`. It lives in Vercel, and for the two commands that need it on your machine (steps 2 and 3) it lives in a one-off shell variable.
- Migrate production only with `npm run db:deploy -- --target prod` (it checks the Neon endpoint against `YUMMY_PROD_ENDPOINT` first and wraps `prisma migrate deploy`). Never `migrate dev`, `migrate reset` or `db push`.
- Use Node 22 locally (`.nvmrc`; the project pins `22.x`).

---

## 0. Before you start

| You need | Why |
|---|---|
| The **Apps Script mailer deployed** (step 0b): its web app URL and shared secret | Emailed magic links are the way into production, and the monthly report is sent through it. `preflight` **fails in production** if it is missing or doesn't answer a ping. `DEV_AUTH_BYPASS` is inert on Vercel (see below). |
| A **Vercel project** (no custom domain needed) | The app lives at its `https://<project>.vercel.app` address. Use that address wherever the steps below say `<project>.vercel.app`. |
| **Plaid** production credentials (client id + the **production** secret; it differs from the sandbox secret) | Real bank connection |
| The **Plaid redirect URI registered** (step 1b) | Banks that use OAuth (many large US banks) send the user to the bank's own site and back. Plaid refuses to create the link token until the return address is registered. |
| Your Clover API token and merchant id (same ones as dev) | Revenue sync |

`DEV_AUTH_BYPASS` is inert on Vercel: it is ignored when `NODE_ENV=production` and when `VERCEL_ENV` is `production` or `preview`. Do not set it there anyway; `preflight` warns if you do.

### 0b. Deploy the Apps Script mailer (on Stephen's Google account)

Follow [`apps-script/README.md`](apps-script/README.md): paste `Code.gs` and `appsscript.json` into a new Apps Script project, set the `APPS_SCRIPT_SECRET` (and optional `DRIVE_FOLDER_ID`) script properties, authorize once, and deploy as a Web app (**Execute as: Me**, **Who has access: Anyone**). Keep the `/exec` URL and the secret for step 1. The script, the report workbooks and the Drive folder (`DRIVE_FOLDER_ID`) all live on **Stephen's** Google account, with the folder **shared with the owner** so they can open the reports. It can be moved to the shop's account later by redeploying it there and updating `APPS_SCRIPT_URL`/`APPS_SCRIPT_SECRET`. Sign-in emails and monthly reports are sent from Stephen's Google account (about 100 emails/day on a free Gmail account).

---

## 1. Set the Vercel environment

Vercel → Project → Settings → Environment Variables → **Production**.

| Variable | Value / how to get it |
|---|---|
| `DATABASE_URL` | **Production** Neon branch, **pooled** connection string (host contains `-pooler`) |
| `ENCRYPTION_KEY` | A **new** key for production: `openssl rand -base64 32`. Save it in your password manager. If it is lost, the stored bank token is unrecoverable and the bank must be connected again. Never reuse the dev key. To replace a key later, follow [Key rotation](#key-rotation). |
| `ENCRYPTION_KEY_PREVIOUS` | **Leave unset.** Set only for the duration of a [key rotation](#key-rotation): the OLD key, so existing tokens stay readable until they are re-encrypted. `preflight` warns while it is set. |
| `AUTH_SECRET` | `openssl rand -base64 48` (32+ characters) |
| `CRON_SECRET` | `openssl rand -base64 32` (16+ characters). Also guards `/api/preflight`. |
| `ADMIN_USER_EMAILS` | Comma-separated addresses (you and the owner). Only the [bootstrap](#first-users-and-memberships) reads it: it refuses addresses that are not listed. It does not let anyone sign in |
| `APP_URL` | The public **https** URL, no trailing slash, e.g. `https://yummy-finances.vercel.app` (the project's `*.vercel.app` address; use the **production** domain, not a per-deployment preview URL). Sign-in links are built from it. |
| `PLAID_CLIENT_ID` | Plaid Dashboard → Developers → Keys |
| `PLAID_SECRET` | The **production** secret |
| `PLAID_ENV` | `production` |
| `PLAID_REDIRECT_URI` | `https://<project>.vercel.app/plaid/oauth`: **exactly** `APP_URL` + `/plaid/oauth`, and registered in the Plaid Dashboard (step 1b). Required in production. |
| `ALLOW_PLAID_PRODUCTION` | `true`. Without exactly `true`, every Plaid call is refused. This is the guard that protects the Trial plan's 10 non-recyclable Items. |
| `CLOVER_API_BASE` | `https://api.clover.com` |
| `CLOVER_MERCHANT_ID` | Merchant id. Only the [one-off connector import](#clover-connector-milestone-3) reads it |
| `CLOVER_API_TOKEN` | Private API token. Only the connector import reads it; remove both once step 12 is live |
| `APPS_SCRIPT_URL` | The Apps Script web app URL (ends in `/exec`), from step 0b. **Required in production.** |
| `APPS_SCRIPT_SECRET` | The same shared secret you set as a script property in step 0b (at least 16 characters). **Required in production.** |
| `LOGIN_PASSCODE` | **Leave unset.** It is an emergency fallback only (see [Emergency access](#emergency-access)); unset means the passcode form and `/api/auth/passcode` are disabled (404). |
| `BUSINESS_TIMEZONE` | `America/Denver` (must equal Clover's `properties.timezone` and the Business row; preflight checks all three) |

### 1b. Register the OAuth return address with Plaid

Plaid only issues a link token for a redirect URI that is registered, so do this **before** the preflight:

1. Plaid Dashboard → **Developers → API → Allowed redirect URIs → Configure**.
2. Add `https://<project>.vercel.app/plaid/oauth` (https is required in production; it must match `PLAID_REDIRECT_URI` character for character).
3. For local sandbox testing you may also add `http://localhost:3000/plaid/oauth` (Plaid allows http://localhost in the sandbox only) and set it as `PLAID_REDIRECT_URI` in your dev `.env`.

The preflight proves the registration: it asks Plaid for a link token with the URI and fails with "not registered" if Plaid refuses.

**Do not set on Vercel:** `DIRECT_URL`, `BUSINESS_NAME` (a seed input that stays on your machine), `DEV_AUTH_BYPASS`. `OWNER_EMAIL` and `CC_EMAIL` are no longer read by anything: report recipients live on each business.

**Preview deployments get no database URL and are expected to fail closed.** A pushed branch must not reach real data, so set **no** variables for Preview. The build stops with `Preview build stopped: DATABASE_URL is not set` (`src/lib/preview-guard.ts`); a failed Preview deployment is the normal result.

These are **Production only**: `DATABASE_URL` (and any other database URL), `ENCRYPTION_KEY`, `ENCRYPTION_KEY_PREVIOUS`, `PLAID_CLIENT_ID`, `PLAID_SECRET`, `ALLOW_PLAID_PRODUCTION` and `CRON_SECRET`. Vercel can scope a variable to several environments at once, and a Neon integration can add database URLs to Preview on its own, so check after any change: `vercel env ls preview` (or Settings → Environment Variables, filtered to Preview) should list nothing.

Project settings: Node.js version **22.x** (also enforced by `engines` in `package.json`).

---

## 2. Migrate the production database

From your machine, in the repo, with Node 22. The production **direct** (non-pooled) URL goes in a one-off variable; `read -rs` does not echo it or write it to shell history.

**Never run `prisma migrate deploy` directly.** Use the guarded wrapper. It prints the Neon endpoint first and refuses unless `DIRECT_URL`'s endpoint ID equals `YUMMY_PROD_ENDPOINT` (or `YUMMY_DEV_ENDPOINT` for `--target dev`). Set both in your local `.env` once (the `ep-xxxx-xxxx-xxxxxxxx` part of each host, no `-pooler`; never on Vercel). This exists because Yummy migrations were once applied to another project's database.

```bash
read -rs PROD_DIRECT_URL        # paste the PRODUCTION direct URL, press Enter

DIRECT_URL="$PROD_DIRECT_URL" DATABASE_URL="$PROD_DIRECT_URL" npm run db:status -- --target prod
```

Read the `Endpoint:` line it prints and confirm it is the **production** endpoint for **this** app (not dev, `ep-shy-wave-…`, and not any other project). If it says `REFUSED`, stop; nothing ran.
The shell variables override `.env`, so your dev URL is not used. `DATABASE_URL` is set too because the guard also refuses when it points at a different endpoint than `DIRECT_URL` (the migration itself only uses `DIRECT_URL`).

Expected: some migrations already applied (the first three went to this branch early on), the rest pending.

**Take a Neon branch snapshot before every prod migration** (Neon console → create a branch from the production branch, named e.g. `pre-migrate-YYYY-MM-DD`). It is the way back if a migration goes wrong.

Then:

```bash
DIRECT_URL="$PROD_DIRECT_URL" DATABASE_URL="$PROD_DIRECT_URL" npm run db:deploy -- --target prod
DIRECT_URL="$PROD_DIRECT_URL" DATABASE_URL="$PROD_DIRECT_URL" npm run db:status -- --target prod    # "Database schema is up to date!"
```

`npm run predeploy -- --target prod` runs the check alone.

## 2b. Category template: production does NOT use `categories:seed`

On **production** the template and the move of your old categories into it happen in **one step**: the [Rules release](#rules-release) (the `apply-rules` call) seeds the template, stores the rules with their template categories, moves legacy categories on rules and on your own picks to the equivalent template line, re-sorts the rest, and only then writes its "backfill complete" marker. Production therefore never sits with old categories archived and nothing mapped. `npm run categories:seed` refuses `--target prod` for this reason; it exists for dev.

After the release, pull Clover payments, refunds and orders (orders carry the discounts). Clover's order **list** only returns roughly the last 90 days, so older orders are fetched by id (50 per request) from the payments we already have. On production this runs **inside Vercel**, three months per call, so each call stays well under the function limit (300 s; a quarter takes about a minute). Protected by `CRON_SECRET`; idempotent; the response is counts only.

```bash
read -rs CRON_SECRET            # paste the production CRON_SECRET
U=https://<project>.vercel.app/api/admin/backfill-clover
call() { curl -s -X POST -H "Authorization: Bearer $CRON_SECRET" -H "content-type: application/json" -d "$1" "$U" | jq -c '{ok,complete,clipped,stillMissing,months:[.months[]|{month,payments:.payments.created,refunds:.refunds.created,ordersById:.orders.byId,missing:.orders.stillMissing}]}'; }

# last year, for the year-over-year line (Net sales on the Year page)
for q in 1 2 3 4; do call "{\"year\":2025,\"quarter\":$q}"; done
# this year, so January to September have their discounts (the order list can't reach them)
for q in 1 2 3; do call "{\"year\":2026,\"quarter\":$q}"; done
# the current quarter is clipped to the months that exist; it normally gets its orders from the regular sync
call '{"year":2026,"quarter":4}'
unset CRON_SECRET
```

Each call takes `{ "year": 2025, "quarter": 1 }` or a month range `{ "from": "2026-01", "to": "2026-03" }` (at most three months; months after the current one are dropped). Check each response: `"ok": true` and `"complete": true` (`stillMissing` 0). If `complete` is `false`, call the same body again: it carries on from what is already stored. A `409 already_running` means another backfill is still in progress (it frees itself after 15 minutes). A second pass over everything should report `created` 0 and `ordersById` 0.

From your own machine against a dev database the same backfill is `npm run sync:clover-year -- --year=2025` (it refuses unless `DIRECT_URL` is the allowlisted endpoint for `--target`, default dev).

It is safe to repeat and to interrupt. A paid order with no stored detail shows as a warning on the report (Discounts may be understated; Net Income is not affected, because payments are already after discounts) instead of being silently left out.

Before the first production release, read the proposal for the data you actually have: `npm run propose:mapping -- --target dev` (read-only; it writes `probe-output/category-mapping-proposal.md`).

## Closing a month: Lock & send, and the monthly jobs

**By hand** (Reports → a month): **Lock & send…** opens a confirm page that shows the numbers and every warning (you tick a box to say you've read them), then locks the month and emails the PDF and the Sheet link to the business's report recipients (a business with none can't lock). The seed doesn't set recipients, so a fresh install has none until they are set on the business row. It is blocked for the current month and for a month that ended fewer than 3 days ago (late transactions). If sending fails the month stays **locked** and says "not sent": press **Re-send**. **Re-send** always sends the stored snapshot, never today's numbers. **Send test report** goes only to the signed-in owner or admin who pressed it (an emergency passcode sign-in has no address, so it can't), into a separate "{workbook name} TEST {year}" workbook, and everything in it says TEST; it locks nothing.

**Filing past months once:** Reports → **Lock & file past months** is a one-time catch-up for months reported by hand before the app existed. Choose a range (up to 12 months), review each month's numbers and warnings on the confirm page, tick each month's warnings, and it locks each month and writes its tab and the YTD Summary to the real workbook **without sending any email** (the Apps Script `noEmail` flag; publish the new version first). The same lock rules apply, and any month with unreviewed transactions makes the whole run refuse before anything is locked. Run it again after a failure or to refresh: locked months aren't locked twice, their tabs are simply rewritten from the saved numbers. A filed month shows "Locked and filed (no email sent)"; **Re-send** still emails it later.

**Automatically**, off unless `REPORTS_AUTO_SEND=true` (the master switch; set it in Vercel only after a test report has looked right) **and** the business has `autoSend` on. `vercel.json` schedules them (UTC; 15:00 UTC is 9 am in El Paso in summer, 8 am in winter):

| When | Route | What it does |
|---|---|---|
| 3rd (and 4th) | `/api/cron/review-nudge` | Emails each business's owners and admins how many of last month's bank transactions still need review (nothing if none). |
| 5th (to the 7th) | `/api/cron/monthly-close` | Syncs each bank login once and each business's Clover, then locks and sends last month's report to its recipients. It **refuses** to lock a month that still has unreviewed transactions, has no recipients, has a bank that needs attention or had a failed sync: it emails the owners and admins why and locks nothing. |

Businesses are handled one at a time, and one failing doesn't stop the others. A run starts new businesses only for the first 150 seconds; the rest are `deferred` to the next day's run, which skips whatever is already done. A failed or blocked month is not repeated by itself.

Both need `CRON_SECRET`, which Vercel Cron sends automatically. Add `?dryRun=1` to see what a run would do (it syncs, locks and sends nothing, and works with the switches off), or `?retry=1` to run failed and blocked months again:

```bash
curl -s -H "Authorization: Bearer $CRON_SECRET" "https://<project>.vercel.app/api/cron/monthly-close?dryRun=1" | jq
```

**The Apps Script must be updated first.** The `notice` type and test reports need a **new version of the existing deployment** (same `/exec` URL): follow "Changing the script later" in `apps-script/README.md`.

## 3. Seed production

Seeding creates the shop's Business row and the P&L categories. It is idempotent, touches no other tenant, and refuses to run if the shop's row has a different timezone.

Scripts that work on one tenant's data take `--tenant <slug>` and use the shop (`shop`) without it. Those that depend on the shop's Clover credentials, rules or category template refuse every other tenant.

```bash
DIRECT_URL="$PROD_DIRECT_URL" \
BUSINESS_TIMEZONE="America/Denver" \
BUSINESS_NAME="La Michoacana Yummy!" \
npx prisma db seed

unset PROD_DIRECT_URL
```

Expected output: `Created business …`, `Categories ensured: 32` and `Rules: 57 created, 0 updated, 0 unchanged (57 defined)`. On a database that already has the old category name it also prints `Renamed category "Ingredients and dairy" to "Dairy & ingredients"`.

> You do **not** need to run the seed on production for the rules: the [Rules release](#rules-release) (the `apply-rules` call) applies the category changes, stores the rules and categorizes existing transactions from inside Vercel, so production credentials stay there. The seed's rule step is for dev.

## 4. Deploy

Push to the branch Vercel deploys, or `vercel --prod`. The build runs `prisma generate` (needs no database) and `next build`. If the build fails, read the log; nothing has touched your bank yet.

## 5. Run the preflight against production

The preflight runs **inside** Vercel's production environment, so production secrets never leave Vercel:

```bash
read -rs CRON_SECRET            # paste the production CRON_SECRET
curl -s -H "Authorization: Bearer $CRON_SECRET" https://<project>.vercel.app/api/preflight | jq
unset CRON_SECRET
```

You want `"ok": true` and no `FAIL`. It checks, by name and outcome only (never values): required variables, secret lengths, `APP_URL` is public https, Plaid production guard, `DEV_AUTH_BYPASS` off, Node version, `ENCRYPTION_KEY` decodes to 32 bytes, database reachable, at least one tenant (Business row) including the one being checked (the shop, unless the CLI gets `--tenant`), no pending migrations, every stored bank token for this Plaid environment decrypts with the **current** key (a **fail** otherwise; a **warn** while `ENCRYPTION_KEY_PREVIOUS` is set or tokens still use it), Clover token reaches `/merchants/{mId}` and its timezone matches `BUSINESS_TIMEZONE`, the Plaid client builds for `production`, `PLAID_REDIRECT_URI` equals `APP_URL` + `/plaid/oauth` **and is registered with Plaid**, and the Apps Script mailer (when configured) answers a `ping` with the shared secret, and at least one login method is configured. In production it **fails** if the mailer variables are missing or the ping fails, and **warns** if `LOGIN_PASSCODE` is set.

Fix every `FAIL` before going on. A **"redirect URI registered"** failure means step 1b is not done. A `WARN` is worth reading.

(`npm run preflight` runs the same checks on your machine against whatever `.env` is loaded; use it on dev.)

## 6. Log in

Only users can sign in, so on a new database run [the bootstrap](#first-users-and-memberships) first. Then open `https://<project>.vercel.app/login`, enter your address, open the emailed link (valid 15 minutes, single use), click **Sign in**. An address with no user gets the same "check your email" screen and no email. There is no bypass on Vercel; if the email does not arrive, fix the Apps Script mailer (`preflight` tells you why; remember a script edit only goes live after **Manage deployments → New version**).

### Emergency access

Use this only if the mailer is broken and you cannot get a login email (for example the Apps Script authorization lapsed or its quota ran out).

1. In Vercel, set `LOGIN_PASSCODE` to a passphrase of **at least 20 characters** and redeploy.
2. Open `https://<project>.vercel.app/login`, enter it under **Passcode**, tap **Sign in with passcode**. Five wrong tries from one IP lock that IP out for 15 minutes. The audit log records every attempt (IP only, never the passcode) and the session as `passcode`. It signs in as the platform admin's user, so it needs [the bootstrap](#first-users-and-memberships) to have run.
3. When the mailer is fixed, **remove `LOGIN_PASSCODE` from Vercel and redeploy**. The passcode form and route turn off again and any passcode sessions stop working. (`preflight` warns while it is set in production.)

Changing the passcode does not sign out an existing passcode session; to force everyone out, change `AUTH_SECRET`.

## 7. Connect the bank (this uses a real, non-recyclable Plaid Item)

Banks are connected per person, on **My banks** (`/banks`), not per business. `/t/shop/connections` shows the shop's accounts and should say **Plaid environment: production**. Then:

1. Open `/banks`, click **Connect your bank** and complete Plaid Link with the owner's real credentials.
2. Confirm the institution, accounts and status **Connected** appear. New accounts start **Unassigned**.
3. Pick the business for each account (only businesses you own or administer are listed). Rows are stored either way; an unassigned account's rows belong to no business and appear in no report.
4. Depository and credit accounts are marked **synced** by default; loans and investments are not. Adjust on the business's Connections page.

Several banks can be connected (**Add another bank**), and a second login at the same bank is allowed. Connecting the same login again (an Item whose accounts match one you already have, by name, last four digits and type) is refused and the new Item is removed at Plaid. Each Item uses one of the Trial plan's 10 non-recyclable slots, so add banks deliberately. Only one connection can be in progress at a time. If connecting fails partway, the app removes the new Item at Plaid, so a slot is not silently lost.

> **OAuth banks.** If the owner's bank uses OAuth, Link sends him to the bank's own site to sign in, then back to `/plaid/oauth`, which re-opens Link, saves the connection and returns to Connections. This needs step 1b. Notes:
> - Keep the same browser tab through the whole flow (the in-progress connection is kept in that tab's session storage). If he opens the return link in a different browser, the page says so and asks him to start again; nothing is saved or lost.
> - Plaid's docs disagree on whether the free **Trial** plan reaches OAuth banks without full Production approval. If the bank does not appear in Link, check your plan in the Plaid Dashboard before assuming a bug.
> - The browser leg of this flow has only been tested up to the server side. Do a first run with the owner present.

## 8. First sync

Click **Sync now** on `/t/shop/connections` and keep the page open. It runs the Plaid transaction sync, then Clover for the current month plus the two before it, and prints the counts.

- First run: up to 730 days of bank history. It can take several minutes (limit 300 s). If it times out, run it again; it is idempotent and picks up where it left off.
- "Plaid is still preparing transactions" is normal for a brand-new Item. Wait a minute and run again.
- A second run should report almost no changes.

---

## Rules release

Use this whenever the rules or categories change (a new rule, a category rename), including the very first time on a database that has existing transactions. It runs **inside Vercel**, so production credentials never touch your machine. It is idempotent: calling it twice is safe, and the second call changes nothing.

**Order matters:**

**Take a Neon branch snapshot before every prod migration** (Neon console → create a branch from the production branch, named e.g. `pre-migrate-YYYY-MM-DD`). It is the way back if a migration goes wrong.

1. **Migrate production** (from your machine, as in step 2):
   ```bash
   DIRECT_URL="$PROD_DIRECT_URL" DATABASE_URL="$PROD_DIRECT_URL" npm run db:deploy -- --target prod
   DIRECT_URL="$PROD_DIRECT_URL" DATABASE_URL="$PROD_DIRECT_URL" npm run db:status -- --target prod      # "Database schema is up to date!"
   ```
   Do this **before** pushing: the new code expects the new columns.
2. **Push** (or `vercel --prod`).
3. **Wait for the deployment to be Ready** in Vercel. Calling the route while the old build is still live would run old code.
4. **Call `apply-rules`:**
   ```bash
   read -rs CRON_SECRET            # paste the production CRON_SECRET
   curl -s -X POST -H "Authorization: Bearer $CRON_SECRET" https://<project>.vercel.app/api/admin/apply-rules | jq
   unset CRON_SECRET
   ```
   It takes up to a few minutes on the first run (the limit is 300 s). If it times out, call it again: it picks up where it left off.
5. **Check the summary** in the response (counts only). On the first run expect:
   - `"ok": true`, `"alreadyUpToDate": false`
   - `categories`: `renamed` 1 (the old name becomes "Dairy & ingredients") and `added` 1 ("Candy & toppings")
   - `template`: `groups` 4, `created` about 35, `adopted` 2 (Rent and Utilities keep their rows), `legacyArchived` equal to the old categories not in the template
   - `rules`: `created` 57, `total` 57
   - `mapping`: `rulesMoved` and `manualMoved` match the proposal for your data (`npm run propose:mapping`); `manualSkippedLocked` 0 until a month is locked
   - `applied`: `changed` equal to `considered` (every row is categorized the first time), `skippedLocked` 0 (no month is locked yet), `legacyCleared` equal to the leftover default kinds
   - `summary.autoClassifiedPct` and `pnlClassifiedPct`: the share of outflow dollars sorted automatically. These depend on the real data; large drops from what you saw on dev mean something is off.
6. **Call it a second time**: it must report `"alreadyUpToDate": true` and zero changes.
7. **Run the preflight** (step 5). `rules: classification` should say **PASS** (rules stored, backfill completed). It is a **WARN** until the release has run.

What it does, in order (and stops at the first failure, leaving nothing half-done): applies the planned category changes (a rename keeps the same row, so nothing already linked to it is lost), **seeds the category template** (groups and categories; archives the old ones without moving data), stores the rules (written with their template categories), **maps** legacy categories on rules and on people's own MANUAL picks to the equivalent template line (picks stay MANUAL), categorizes every transaction, then writes a "backfill complete" marker. It never un-confirms or re-enables a rule that already exists, never overwrites a transaction a person categorized except to move a MANUAL pick to the equivalent category, never moves a row in a month that has been locked, and never re-points a rule or pick that already sits on a template category (a decision someone made later).

The template seed and the mapping are part of this one call on purpose: if the call fails or times out before the marker, call it again. It is safe to repeat at any point.

**Until it has run, nothing reads categories.** Transaction categories are marked "pending" until the release has completed: the marker is what `classificationReady` / `requireClassification` check, and a test fails if new code reads transactions without using them.

Rehearse it any time on dev with `npm run rehearse:release`. (The separate category rehearsal was one-time, for the Oct 31 template release; it is in `scripts/archive/` and is expected to fail on current data.)

If it fails: a message starting with `Category` or `Rule` names the problem (for example a rule that refers to a category that does not exist); anything else is "rules release failed" and the details are in the Vercel function log. A `409 already_running` means another call is in progress (a crashed call frees itself after 15 minutes).

---

## First users and memberships

Access is by membership only: nobody can sign in, by link or by passcode, until this has run. It creates the two users, makes them members of the shop (the owner as OWNER, the platform admin as ADMIN) and records the owner as the owner of the shop's connected banks. Both addresses must be in `ADMIN_USER_EMAILS`. There are two ways to run it; neither needs anyone to be signed in.

**From your machine** (the normal way). It reads `ADMIN_USER_EMAILS` and the `YUMMY_*_ENDPOINT` values from your local `.env`, and asks for the two addresses. For production both database variables are one-off shell values, as in [step 2](#2-migrate-the-production-database); the ones in `.env` are refused.

```bash
read -rs PROD_DIRECT_URL        # paste the PRODUCTION direct URL
DIRECT_URL="$PROD_DIRECT_URL" DATABASE_URL="$PROD_DIRECT_URL" npm run tenants:bootstrap -- --target prod
unset PROD_DIRECT_URL
```

On dev: `npm run tenants:bootstrap -- --target dev`.

**Backup: the deployed API route** (needs the new code to be deployed, and only `CRON_SECRET`):

```bash
read -rs CRON_SECRET            # paste the production CRON_SECRET
curl -s -X POST -H "Authorization: Bearer $CRON_SECRET" -H "Content-Type: application/json" \
  -d '{"platformAdminEmail":"<your address>","ownerEmail":"<the owner's address>"}' \
  https://<project>.vercel.app/api/admin/bootstrap-tenants | jq
unset CRON_SECRET
```

The first run answers with `users.created: 2`, `memberships.created: 2` and `plaidItems.updated` equal to the number of connected banks. Check which address is which before you send it: the first run cannot detect that they are swapped. Running it again is safe and reports everything as `unchanged`. A `wouldChange` count means something already differs (a role, the platform admin flag, or a bank's owner) and was left alone; add `"force":true` only if you mean to overwrite it. A bank connected or reconnected in the app records the signed-in user as its owner, and an owner already recorded is never replaced.

**Who can sign in.** Users with a membership. OWNER and ADMIN can do everything, VIEWER can only read. The passcode signs in as the platform admin's user. To remove someone's access, delete their membership: editing `ADMIN_USER_EMAILS` does not do it.

---

## Milestone 1 release: users, memberships and roles

One release with both tenant migrations. Both only add or relax things, and the bootstrap runs before the push, so the deployment that is live today keeps working until the new one takes over, with users already in place.

**Before you start**

- `ADMIN_USER_EMAILS` holds both addresses (yours and the owner's) in your local `.env`, which the bootstrap reads, and in Vercel (Production).
- `vercel env ls preview` lists nothing (step 1).
- The production database has exactly one `Business` row (Neon SQL editor: `SELECT count(*) FROM "Business";`). The first migration stops, changing nothing, if there are more.
- You have the merged `main` checked out locally, not yet pushed, with `npm ci` done.

**In order**

1. **Neon snapshot.** In the Neon console, create a branch from the production branch and name it `before-milestone-1`.
2. **Migrate production**, with the one-off URL from [step 2](#2-migrate-the-production-database): `npm run db:deploy -- --target prod`. Check the printed endpoint, and expect exactly two migrations: `20261209000000_tenants_users_memberships` and `20261210000000_tenant_free_logins`. Then `npm run db:status -- --target prod`.
3. **Bootstrap production** from your machine: `npm run tenants:bootstrap -- --target prod` ([commands](#first-users-and-memberships)). Check the endpoint, then confirm the counts: `users.created: 2`, `memberships.created: 2`, `plaidItems.updated: 2` (one per connected bank). Anything else: stop here, nothing is live yet.
4. **Push** `main`.
5. **Wait** until the Vercel Production deployment says **Ready**.
6. **Preflight** ([step 5](#5-run-the-preflight-against-production)). It must show `access: platform admin` **PASS**, `access: shop owner` **PASS** and `migrations` **PASS**, and no FAIL anywhere.
7. **Log in on your phone** with an emailed link, open the dashboard, and have the owner do the same. A phone that was already signed in stays signed in.

**If login fails**

1. Run the preflight (it needs no sign-in). If an `access:` check fails, run the bootstrap again, from your machine or through the API route, and read its answer. The passcode cannot help here: with no platform admin user it signs in as nobody and returns you to the sign-in page.
2. If the checks pass and only the email is the problem: set `LOGIN_PASSCODE` (20+ characters, [Emergency access](#emergency-access)) in Vercel, **redeploy**, sign in with it (you act as the platform admin), then investigate. Remove it and redeploy when done.
3. If you cannot get in either way: in Vercel, **roll back** to the previous Production deployment (Deployments → the one before → **Instant Rollback**). It works with the migrated database and signs people in by `ADMIN_USER_EMAILS` as before. Leave the database as it is, and investigate on dev.

If a migration itself fails, nothing in it is applied; Prisma records it as failed. With the same one-off `DIRECT_URL`: `npx prisma migrate resolve --rolled-back <migration name>`, after checking the endpoint, then fix and retry. Do not push until `db:status` is clean.

---

## Tenant URLs (milestone 2)

Every page of a business now lives under `/t/<slug>/…` (the shop is `/t/shop`). There is no migration, no new environment variable and nothing to change in Plaid: banks still return to `/plaid/oauth`.

- **Old addresses.** `/admin` and `/admin/…` redirect to `/t/shop/…`, so bookmarks and installed home-screen icons keep working. `/` opens the business last looked at.
- **Apps Script: no new version needed.** The app writes full links into the notice text, built from `APP_URL`, and the deployed script already sends that text as it is. Check that `APP_URL` is the production address: the preflight only checks that it is well formed.
- **Deploying.** A bank connection that is in the middle of its trip to the bank during the deploy can't be finished: start it again from Connections.
- **The redirects are temporary (307) for this first release**, so rolling back works: browsers remember permanent ones and would keep asking the old build for `/t/shop`.
- **To do about two weeks after milestone 2 has been live** (and no rollback is expected): make them permanent. In `next.config.ts` set `permanent: true` on the three `/admin` redirects, change `[307,` to `[308,` in `scripts/test-url-tenancy.ts`, run `npm test`, and deploy.

---

## Resetting the Neon dev branch from prod

Do this after prod has real data, to test against a realistic copy.

1. Neon console → the **dev** branch → **Reset from parent**. The connection strings normally stay the same; confirm `npm run preflight` still prints the dev host.
2. Dev now contains **real production data**: the real Plaid Item row, real bank transactions, real Clover payments.
3. Keep dev isolated from production secrets. Never copy prod's `ENCRYPTION_KEY`, `PLAID_SECRET` or `ALLOW_PLAID_PRODUCTION` into dev `.env`. Dev stays `PLAID_ENV=sandbox`.
4. What dev will do with the copied bank connection is handled, not an error: the Item belongs to the `production` environment and is encrypted with prod's key, so dev ignores it. `/t/shop/connections` says "Ignored here: … (production)", and `npm run sync:plaid` says it cannot use it. Connect a sandbox bank (`npm run plaid:sandbox-connect`) next to it.
5. Apply any migrations written after the last prod deploy to dev with `npx prisma migrate dev`.
6. If you do not want real transactions on a dev machine, wipe them on **dev only** (check the host first):
   ```sql
   DELETE FROM "BankTransaction"; DELETE FROM "BankAccount"; DELETE FROM "PlaidItem" WHERE environment = 'production';
   ```
   (Locked month snapshots cannot be deleted by design; a reset from parent is the only way to clear them.)

---

## Key rotation

Use this to replace `ENCRYPTION_KEY` (for example because prod and dev ended up sharing one, or the old key may have been exposed). Stored Plaid access tokens are encrypted with that key; rotation re-encrypts them under a new key **without disconnecting the bank**. It runs inside Vercel, so the production keys never touch your laptop.

How it works: while `ENCRYPTION_KEY_PREVIOUS` is set, the app reads a token with the current key and falls back to the previous one, but it always **writes** with the current key. `POST /api/admin/rotate-tokens` then moves every stored token onto the current key (idempotent; it returns counts only and never logs a token).

> **Order matters.** If you change `ENCRYPTION_KEY` *without* also setting `ENCRYPTION_KEY_PREVIOUS`, every stored token becomes unreadable until you put the old key back (`preflight` fails). Nothing is lost by that mistake, because the tokens are not modified, but syncing stops until it is fixed.

1. **Generate the new key** and save it in your password manager: `openssl rand -base64 32`. Keep the old key too, until step 7.
2. **In Vercel (Production)** set `ENCRYPTION_KEY` = the **new** key and `ENCRYPTION_KEY_PREVIOUS` = the **old** key.
3. **Redeploy.** Run the preflight (section 5): expect a **WARN** that rotation is in progress and a WARN that tokens still use the previous key. Any **FAIL** on `encryption:` means a key was pasted wrongly; fix it before going on.
4. **Rotate the tokens:**
   ```bash
   read -rs CRON_SECRET            # paste the production CRON_SECRET
   curl -s -X POST -H "Authorization: Bearer $CRON_SECRET" https://<project>.vercel.app/api/admin/rotate-tokens | jq
   unset CRON_SECRET
   ```
   Expected: `{"ok":true,"previousKeySet":true,"total":N,"rotated":N,"alreadyCurrent":0,"failed":0}`. Running it again is safe and should report `"rotated":0,"alreadyCurrent":N`.
5. **Confirm everything rotated:** `failed` must be `0` and `rotated + alreadyCurrent` must equal `total`. If `failed` is not 0 (HTTP 422), **stop**: a token is unreadable with both keys. Do not remove `ENCRYPTION_KEY_PREVIOUS`; check that you pasted the correct old key, or reconnect that bank from `/t/shop/connections`.
6. **Delete `ENCRYPTION_KEY_PREVIOUS`** in Vercel and **redeploy**.
7. **Run the preflight again.** The rotation warnings are gone and `encryption: stored bank tokens` says **PASS** (every token decrypts with the current key). From now on a token that cannot be read with the current key is a **FAIL**.
8. **Reset the Neon dev branch from prod** (see the next section). Dev's copies of the tokens are then encrypted with the new key, which dev does not have, so they are unreadable there. Dev keeps its own (old) key and must **not** be given the new one.

The same call also rotates the Clover connector credentials; the response breaks the counts down as `plaidItems` and `connectors`.

To rehearse the mechanics without changing anything: `npm run rehearse:rotation` rotates the tokens in the configured database inside a transaction that is always rolled back, and prints counts. (Run it against dev, never with a production URL on your laptop.)

**Old copies.** The previous ciphertexts still exist in Neon's history and backups, and in any earlier copy of the database, and the old key still reads them. If the old key may have leaked, also rotate the bank access tokens at Plaid itself (Plaid's `/item/access_token/invalidate` issues a new token and kills the old one); this app does not do that for you yet.

---

## If something goes wrong

| Symptom | Likely cause |
|---|---|
| `preflight` `FAIL migrations` | Step 2 not run or run against the wrong database |
| `preflight` `FAIL clover: timezone` | `BUSINESS_TIMEZONE` or the shop's Business row is not the Clover timezone |
| Link never opens / immediate Plaid error | Wrong Plaid secret for the environment, or `ALLOW_PLAID_PRODUCTION` is not exactly `true` |
| "The bank return address isn't registered with Plaid yet" | Step 1b: register `PLAID_REDIRECT_URI` in the Plaid Dashboard |
| Bank redirects back and the page says "can't be finished here" | The connection was started in another tab/browser, or session storage was cleared. Start again from Connections. |
| "stored bank token cannot be decrypted" | `ENCRYPTION_KEY` differs from the one that encrypted it. If you are mid-rotation, set `ENCRYPTION_KEY_PREVIOUS` to the old key. |
| `apply-rules` returns 500 `Category … does not exist` | A rule refers to a category the database lacks: the release creates the planned ones itself; any other missing name means a category was renamed or deleted by hand |
| `preflight` `WARN rules: classification` | The rules release has not run on this database yet: [Rules release](#rules-release) |
| `rotate-tokens` returns 422 / `failed` > 0 | A token is unreadable with both keys: check `ENCRYPTION_KEY_PREVIOUS` is the key that encrypted it, or reconnect that bank |
| `rotate-tokens` returns 500 `ENCRYPTION_KEY…` | A key variable is missing or not 32 bytes (the message names the variable, never its value) |
| Status `LOGIN_REQUIRED` | Normal after a bank password change or expiry: use **Reconnect bank** |
| Sync says "already running" | Another sync is in progress; a crashed run frees itself after 10 minutes |

## Clover connector (milestone 3)

Each tenant's Clover credentials are stored encrypted in the database. Production goes in **two pushes**, in this order. Do not skip ahead: step 12's code has no fallback to the environment, so it needs the connector to exist already.

1. **Neon snapshot** of production.
2. **Migrate** (steps 10 and 11): `npm run db:deploy -- --target prod`. Check the endpoint it prints.
3. **Push the first part** (steps 10 and 11, branch `milestone-3-connectors`) and wait for the deploy.
4. **Import** the credentials, inside Vercel:
   ```bash
   curl -s -X POST -H "Authorization: Bearer $CRON_SECRET" https://<project>.vercel.app/api/admin/import-clover-connector | jq
   ```
   Expected: `{"ok":true,"created":1,"updated":0,"unchanged":0,"verified":1}`. Anything else: stop. `verified: 0` means the credentials were stored but Clover did not accept the check.
5. **Preflight**: `clover: connector`, `clover: merchant` and `clover: timezone` must pass, with no fallback warning.
6. **Sync now**. It must succeed, and the function log must say `Clover sync: credentials from connector`.
7. Only then **push step 12** (branch `milestone-3-step-12`), and run preflight again.
8. Only after step 12 is live and preflight passes, remove `CLOVER_API_TOKEN` and `CLOVER_MERCHANT_ID` from Vercel.

Step 12 removes the environment fallback: Clover is read only through each tenant's connector, and preflight **fails** if a tenant that takes POS sales has no connector with status OK.

While the first part alone is live, the shop (only the shop) still falls back to those two variables while it has no connector.

**Changing the Clover token later** (until step 18 adds a screen for it): set `CLOVER_MERCHANT_ID` and `CLOVER_API_TOKEN` again, redeploy, call the import (expect `updated: 1`, `verified: 1`), then remove them. The import refuses a different merchant id.

On dev: `npm run clover:import-connector -- --target dev`.

## Reports per business (milestone 4)

1. **Publish the Apps Script** as a new version of the existing deployment (`apps-script/README.md`). It works with the app that is live now.
2. **Neon snapshot** of production.
3. **Migrate** (`20261212000000_reports_per_tenant`): `npm run db:deploy -- --target prod`. It changes no rows, and the live app keeps working with it. This must be done **before** the push: the new code needs the `AppLock` table to sync a bank.
4. **Push**, then run preflight: `apps script: version` and `reports: recipients` must not warn.
5. Run both crons with `?dryRun=1` and check the recipient count and workbook name.

`OWNER_EMAIL` and `CC_EMAIL` can be removed from Vercel after this is live.

## My banks (milestone 5)

Accounts, not bank logins, now belong to a business; a bank login belongs to a person.

1. **Neon snapshot** of production.
2. **Migrate before pushing**: `npm run db:deploy -- --target prod` applies `20261213000000_accounts_own_their_tenant` and `20261214000000_second_logins`. They change no rows. The new code needs the nullable tenant columns and the dropped constraints, so it fails against the old schema; the old code runs on the new one.
3. **Push.** The Plaid routes moved from `/api/t/<slug>/plaid/...` to `/api/banks/...` and Connect moved to `/banks`; a page left open across the deploy will get a 404 on its next bank button until it is reloaded.
4. **The shop's accounts stay assigned to the shop.** Check `/banks` as the person who connected them. A login with no recorded owner cannot be managed there (reconnect, health check, moving accounts): run the bootstrap (`bootstrap-tenants --force`) to record owners first.
5. **Plaid OAuth:** the redirect URI is unchanged (`/plaid/oauth`); the page now returns to `/banks`.
6. Moving an account is refused if any of its rows is in a month locked for the business it leaves or the one it joins. It asks for confirmation when hand-made categorizations would be lost; the rows arrive uncategorized and the target's rules apply.

## Statement uploads, part 1: years, accounts without Plaid, row source

Two migrations: `20261215000000_statement_only_accounts` and `20261216000000_transaction_source`. No row changes. The app
that is already deployed keeps working against the migrated database, so migrate first, then deploy. The new app does not
work without them.

1. Take a Neon snapshot of production.
2. `npm run db:status -- --target prod` should list exactly those two, then `npm run db:deploy -- --target prod`.
3. Deploy, then run the preflight (step 5).
4. Check that Review, Transactions and Reports offer earlier years, and that My banks looks as before.

Rolling the app back is safe: nothing creates a statement-only account or a statement row yet.

## Statement uploads, part 2: upload, import, coverage

Five migrations: `20261217000000_statements`, `20261218000000_superseded_by`,
`20261219000000_statement_line_key_at_commit`, `20261220000000_statement_txn_date` and
`20261221000000_statement_tenant_and_superseded_key`. They add tables, columns, keys and two triggers; no row changes. The new app does not
work without them.

1. Create a **private** Vercel Blob store and set `BLOB_READ_WRITE_TOKEN` for **Production only**.
2. Take a Neon snapshot of production.
3. `npm run db:status -- --target prod` should list exactly those five (plus part 1's two, if not yet applied), then
   `npm run db:deploy -- --target prod`.
4. Deploy, then run the preflight: `statements: file storage` must pass.
5. Upload one statement and read the preview before importing anything.

"Delete import" removes a statement's transactions; it is refused once any of them is in a locked month. Before rolling the
app back, delete any imports: older code does not know about superseding statement rows when a bank sync brings the same
transaction.
