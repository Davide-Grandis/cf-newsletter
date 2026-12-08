# cf-newsletter Admin Console — Help

This console manages one or more **newsletters**. Each newsletter is an
independent mailing list with its own inbound email address, author allow-list
and subscriber list. Authors send an issue by emailing the newsletter's inbound
address; the pipeline validates, archives and fans it out to subscribers.

## Pages

- **Dashboard** — subscriber/campaign/event overview.
- **Newsletters** — create newsletters and manage each one's subscribers and authors.
- **Campaigns** — every issue that has been ingested, with delivery stats. A
  campaign's page shows **Dispatched** (subscribers handed off for sending so
  far, on any day) and **Paused** (subscribers waiting for a later day's
  sending budget, set by warmup and the Cloudflare quota, or for a retry after a
  temporary error), with when the next share is dispatched. Both update as each
  day's share is sent; the **Pending** filter in the **Logs** tab lists the
  paused subscribers. A campaign that hasn't finished shows as
  **sending** only while a batch is out for delivery, **scheduled** while the
  rest waits for a later day's budget (or a retry), and **paused** while
  sending is held after a Cloudflare sending limit or account error.
  **Started at** is when the campaign began, in your local time.
- **Bounces** — recent hard/soft bounces.
- **Settings** — global runtime configuration (sending identity, domains, limits). The **Email sending** tab also shows live **Sending usage**: the account's daily quota, emails sent, the current warmup week and the weekly progression. See *Initial setup*.
- **Help** — this document.

## Newsletters

A newsletter has a **name**, a unique **inbound address**, an **enabled** toggle,
and its own subscribers and authors.

- **Inbound address** — mail sent here is routed to the ingest worker. The
  console creates/updates/deletes the matching Email Routing rule automatically
  (see *Requirements*). Disabling a newsletter makes the ingest worker reject
  incoming mail for it.
- **Authors** — only addresses on this list may send the newsletter. Inbound
  mail from anyone else is rejected. Lookup is case-insensitive and uses the
  email's visible **From** address. That address must also be authenticated
  for its domain (DMARC, or aligned DKIM/SPF when the domain has no DMARC
  policy), so an author's address can't be forged. Mail sent normally from the
  author's own mailbox passes; a rejection is logged on the **Logs** page as
  `sender_not_authenticated`, typically when the message was relayed through a
  third-party service that sends on the author's behalf.
- **Subscribers** — recipients, scoped to the newsletter. Add individually
  (verified defaults to **False**), import from CSV, or export the current list
  to CSV. See *Subscriber CSV import* and *Subscriber statuses* below.
- **Signup** — enable a hosted **public subscribe page** for the newsletter and
  get its URL and an embed snippet. See *Public signup* below.

## Campaign approval and author notifications

On a newsletter's **Authors** tab, **Require approval before sending** holds every
campaign emailed to that newsletter until a super admin or an admin with edit
permission approves it in the console. Waiting campaigns appear in a banner, as a
count next to **Campaigns** and with an **Awaiting approval** status; open one to
review its content, then **Approve and send** or **Reject**. Unapproved campaigns
expire after 7 days. Requiring approval also emails the author when the campaign
starts (with an estimated completion date) and when it is complete (with
statistics). A super admin can require approval for all newsletters, or turn on
author notifications alone, in **Settings -> Email ingestion**.

## Mail merge

Open a newsletter's **Mail Merge** tab (before **Footer**) and click **Edit**.
Enable mail merge, then choose how the personalized greeting is provided:

- **Header is included in the incoming email** (checked by default): write
  `Hello {{first_name}},` directly in the email you send to the newsletter.
  The app substitutes the name in the original HTML and plain-text body,
  preserving its formatting. No separate header is added, including when the
  incoming email has no placeholder. The second switch is greyed out while
  the main mail merge switch is off.
- **Unchecked**: enter an HTML header and/or a plain-text header in the console,
  as before. The matching header is inserted before the original email body.
  The editors and previews are shown for this mode.

Save to apply your choice. Switching modes preserves your saved separate
header templates. The existing footer and unsubscribe link stay unchanged.

Three variables are supported (spaces inside the braces are allowed):

| Variable | Value for Jane Doe | Value for Cher (no last name) |
| --- | --- | --- |
| `{{first_name}}` | `Jane` | `Cher` |
| `{{last_name}}` | `Doe` | *(empty)* |
| `{{full_name}}` | `Jane Doe` | `Cher` |

The full name is always derived from the first and last name. For example,
`Hello {{first_name}},` becomes `Hello Jane,`. Missing values become empty
text. In incoming
email mode, keep the placeholder as one text token (do not format individual
characters); it is replaced in visible body text, not links, HTML attributes,
styles, or scripts. For separate headers, use the preview name field to check
different first and last names, including empty ones, before saving. Separate header HTML
is sanitized and subscriber names are escaped in HTML output in both modes.

Mail merge starts disabled. Disabling it stops personalization but keeps
the templates for later reuse. Each newsletter has its own settings; there is
no global default header. Read-only admins can view but cannot change them.

## Public signup

Each newsletter can expose a **hosted subscribe page** so anyone can sign up,
using **double opt-in** (the new subscriber must click a confirmation link in an
email before they are added — so they never receive mail until confirmed).

Configure it on the newsletter's **Signup** tab:

- **Enable the public subscribe page** — off by default. While off, the public
  URL returns *not found*.
- **URL slug** — the public identifier in `…/subscribe/<slug>`. Auto-generated
  from the newsletter name; editable (lowercase letters, numbers and single
  hyphens). Leave the field empty when saving to re-generate it from the name.
- **Public subscribe URL** — the live link to share.
- **Embed snippet** — an `<iframe>` you can paste into any website to embed the
  form (it includes the bot-protection widget when Turnstile is enabled).

How it works:

1. A visitor enters their email, first name (required) and last name
   (optional). When tracking is on both in Settings and on the newsletter's
   **Tracking** tab, the form also shows an unticked **Allow open and click
   tracking** checkbox. When Turnstile
   protection is enabled, they also pass the **Cloudflare Turnstile** bot check.
2. The pipeline records a *pending* subscriber and emails them a confirmation
   link. The response is always the same neutral "check your inbox" message, so
   it can't be used to probe who is subscribed.
3. Clicking the link confirms the subscription (and re-activates a previously
   unsubscribed/bounced address). Only then do they start receiving mail.

**Turnstile setup (super admin):** Fresh installations automatically create a
managed widget for the tracking hostname and enable protection after its site
key and matching secret have been installed on the tracker. This optional step
uses the installation token's Account: Turnstile Edit permission. If it fails,
installation still completes, protection stays off, and a warning directs you
to **Settings → Subscribe**.

On existing installations, or to finish setup, create a widget for the tracking
hostname and enter its public site key in **Settings → Subscribe**. The app uses
its stored runtime automation token, which requires Account: Turnstile Edit and
Workers Scripts Edit on this account; no token entry is required in Subscribe.
Existing operators must add these permissions to their runtime token. The app
validates the widget and hostname, retrieves the matching secret, and configures
the tracker before enabling protection.
Disabling requires confirmation: it deletes the widget from Cloudflare and
removes both keys from the tracker and the saved public key from the app.
Other applications sharing that widget will also be affected by its deletion.

## Subscriber CSV import

Use **Template** in the newsletter's Subscribers tab to get a CSV
with field explanations, a sample record, generation date, program version, and column headers.
Lines beginning with `#` are ignored during import. The first non-comment line
is the column header; recognised column names are matched regardless of order.

| Field | Notes |
| --- | --- |
| **Email** | Required. Rows with an empty email are skipped. |
| **First name** | Required. Rows without a first name are rejected. |
| **Last name** | Optional. |
| **Verified** | Optional; `True`/`False`, `1`/`0`, or `yes`/`no`. Blank defaults to False. |
| **Date subscribed** | Optional UTC timestamp (`YYYY-MM-DD HH:MM:SS`). Blank or absent defaults to the import time. |
| **Tracking consent** | Optional; `True`/`False`, `1`/`0`, or `yes`/`no`. Blank defaults to False. Only set it to True when the subscriber opted in to open/click tracking. |

**Duplicates are skipped, not updated.** An email already present in the list
(case-insensitive), or repeated within the file, is counted as a duplicate. A
popup reports `Subscribers added: X`, `Duplicated: Y` and
`Rejected (missing first name): Z` when the import finishes.

Example file:

```csv
# Email: required; unique subscriber email address
# First name: required; rows without a first name are rejected
# Last name: optional
# Verified: optional; True/False, 1/0 or yes/no (defaults to False)
# Date subscribed: optional; UTC YYYY-MM-DD HH:MM:SS (defaults to import time)
# Tracking consent: optional; True/False, 1/0 or yes/no (defaults to False). Only set True if the subscriber opted in to open/click tracking
# Example record (not imported): alice@example.com,Alice,Smith,True,2026-05-01 09:00:00,False
# Existing email addresses and duplicates in this file are skipped; subscribers are not overwritten
# Generated at: 2026-10-04T12:00:00.000Z
# cf-newsletter version: 2.3.0-rc.2
Email,First name,Last name,Verified,Date subscribed,Tracking consent
alice@example.com,Alice,Smith,True,2026-05-01 09:00:00,True
bob@example.com,Bob,,False,,
```

**Export** includes additional subscriber columns and honours the current
status/search filters. Its named columns are recognised on re-import.

## Subscriber statuses

Each subscriber has a **status** that controls deliverability. Only **active**
subscribers receive a campaign.

| Status | Meaning |
| --- | --- |
| **active** | Normal subscriber; included in every send. |
| **unsubscribed** | Opted out (via the unsubscribe link in an email). Excluded from sends. |
| **bounced** | The address hard-bounced; set automatically by the bounce handler. Excluded from sends. |
| **complained** | Marked a message as spam; set automatically from complaint feedback. Excluded from sends. |

The separate **verified** flag indicates whether the address has been confirmed;
it is independent of status and defaults to False for newly added subscribers.

## Email tracking & content transformation

Before each copy is sent, the consumer worker can **transform the HTML body** of
the campaign so engagement can be measured and large files delivered. Tracking
starts disabled; link rewriting and the open pixel are added only when enabled.
The original
issue the author sent is archived untouched; only the per-recipient outgoing copy
is rewritten. The transformations are:

- **Link rewriting (click tracking).** Every `http(s)` link in the HTML
  (`<a href="…">`) is replaced with a *signed* redirect through the tracker
  worker: `https://<tracking-base>/c/<campaign>/<subscriber>?u=<destination>&sig=…`.
  When the recipient clicks, the tracker verifies the signature, records a
  **click** event, then `302`-redirects to the original destination. The
  plain-text alternative and non-`http(s)` links (e.g. `mailto:`) are left
  unchanged.
- **Open pixel (open tracking).** A transparent 1×1 GIF is appended to the HTML:
  `<img src="https://<tracking-base>/o/<campaign>/<subscriber>.gif">`. When the
  mail client loads remote images, that request records an **open**. This is an
  approximate signal — clients that block images undercount, and privacy proxies
  (e.g. Apple Mail Privacy Protection) can prefetch it and overcount.
- **Large attachments (link mode).** When a campaign's combined attachment size
  exceeds the *Link-mode threshold*, the files are **not** attached to the email.
  Instead an **Attachments** list of signed download links is appended
  (`…/a/<campaign>/<subscriber>/<attachmentId>?sig=…`); the tracker verifies the
  signature, streams the file from R2, and records a **download**. Smaller
  attachments (and inline images) are embedded in the message as normal.
- **Unsubscribe.** A `List-Unsubscribe` header is added so mail clients can show
  a native unsubscribe button. It offers two methods: a one-click HTTPS `POST`
  to `…/u/<subscriber>?t=<token>` (RFC 8058, handled by the tracker), and a
  `mailto:unsubscribe+<id>.<token>@…` fallback (handled by the bounce worker via the
  existing catch-all inbound route — no extra routing rule needed). The same
  `…/u/<subscriber>?t=<token>` link is also used by the footer's unsubscribe
  link. Both methods mark the subscriber unsubscribed.

### Turning tracking off

The **Settings → Tracking & bounce → Tracking** toggle (`TRACKING_ENABLED`)
controls only the first two transformations and starts off by default. When
**off**:

- Links are sent **unmodified** (recipients see and click your real URLs), and
- the open pixel is **omitted**.

When **on**, it is a master switch: tracking must also be enabled on each
newsletter's **Tracking** tab (off by default; it can't be turned on while the
global toggle is off), and even then applies only to subscribers whose
**Tracking** consent is True (the Subscribers tab shows it). Everyone else
receives unmodified links and no pixel. Consent is read when each email is
sent. Turning the global toggle off stops tracking everywhere; each
newsletter's own setting is kept for when it is turned back on.

With tracking off, **opens and clicks are no longer recorded** and the Analytics page
shows none for sends made while tracking is off. Large-attachment **download
links are unaffected** — they are a delivery mechanism, not tracking, so they
remain (and a download may still be logged). The toggle takes effect on the next
campaign sent.

## Email footer

Every email carries a **footer** in both its HTML and plain-text parts, and
always an **unsubscribe link** (in addition to the `List-Unsubscribe` header
mail clients use for their native button). Unlike mail merge, the footer can't
be turned off. On a newsletter's **Footer** tab choose how it is provided:

- **Add footer** (default) — the footer configured below is appended to every
  email.
- **Footer is included in the incoming email** — write the footer yourself in
  the email you send to the newsletter, using the same tokens, e.g.
  `<a href="{{unsubscribe_url}}">Unsubscribe</a>`. Nothing else is appended.
  Links inserted with a mail client's link dialog that turn the token into
  `http://{{unsubscribe_url}}` or `%7B%7Bunsubscribe_url%7D%7D` still work, and
  a token in plain text becomes a clickable link. `{{newsletter_name}}` and
  `{{email}}` are replaced in visible text only. The unsubscribe link is never
  click-tracked.

If `{{unsubscribe_url}}` is missing from a part — from the footer in the first
mode, or from the incoming email in the second — an unsubscribe line is
appended to that part automatically. In **Add footer** mode the Footer tab
shows a red warning as you edit a footer that lacks it.

- **Global default** — set under **Settings → Email sending → Default footer**
  (`DEFAULT_FOOTER_HTML` / `DEFAULT_FOOTER_TEXT`). Used for any newsletter that
  has no footer of its own.
- **Per-newsletter footer** — in **Add footer** mode the Footer tab lets you
  override the default with HTML and plain-text specific to that
  newsletter, with a **live preview**. Leave both fields empty to inherit the
  global default.
- **Tokens** — `{{unsubscribe_url}}`, `{{newsletter_name}}` and `{{email}}` are
  substituted per recipient. If you omit `{{unsubscribe_url}}`, an unsubscribe
  line is appended automatically, so an unsubscribe link is always present.
- **Safety** — footer HTML is sanitized to a safe allow-list of formatting tags
  when saved (scripts, event handlers and unsafe URLs are stripped). The footer
  is added *after* tracking instrumentation, so its links are **not**
  click-tracked.

## Bounces

### Detection

The platform (Cloudflare Email Sending) accepts outgoing messages asynchronously — `env.SEND_EMAIL.send()` resolves successfully even for invalid addresses, because the actual delivery attempt happens after the Worker returns. There is no synchronous delivery status.

Bounce detection runs in the bounce worker (cron every 30 minutes) using Cloudflare's **GraphQL Analytics API** (`emailSendingAdaptive` dataset). Each sync fetches all `deliveryFailed` events from the past 25 hours and matches them against the `sends` table by recipient email address. The query is **zone-wide** — one sync covers every campaign at once — so the worker uses a single global counter rather than tracking each campaign separately.

Syncs are triggered two ways:

1. **Post-send burst** — whenever a campaign sends, the global counter (`checks_to_go`) is reset to **6** (capped, never higher). Each 30-minute tick where the counter is positive runs one sync and decrements it — i.e. **6 checks over ~3 hours** of coverage. This catches the bulk of bounces (which surface within minutes to a couple of hours) without waiting for the next day. A still-sending campaign keeps the counter topped up, so the 3-hour countdown only begins once sending activity stops.
2. **Daily safety net** — a full sync runs once per day (~04:00 UTC) regardless of the counter, catching slow or delayed bounces that arrive after the burst window (some receiving servers retry for up to 24 h before giving up).

Together these give close to complete bounce coverage.

For each matched failure the bounce worker performs these steps:

1. **Classifies** the failure as **hard**, **soft**, or **block** (see Classification below).
2. **Increments counters** on the subscriber:
   - `bounce_count` (lifetime total, always)
   - `hard_bounce_count` / `soft_bounce_count` / `block_bounce_count` (type-specific)
   - Updates `last_bounce_type`, `last_bounce_code`, and `last_bounce_at`.
3. **Updates the `sends` row** to `status = 'bounced'` with the raw error stored in `error`.
4. **Inserts a `bounce` event** (visible on the campaign's Logs page and the Bounces page).
5. **Suppresses the subscriber** (only for hard bounces): if `hard_bounce_count` reaches `HARD_BOUNCE_THRESHOLD` (default **1**), the subscriber's `status` is set to `bounced` and they are excluded from all future sends.

Soft and block bounces increment counters and log the event but **do not suppress** the subscriber.

### Classification

Bounces are classified into three types using the following priority (block is checked first):

#### Block (policy/reputation rejection)
The recipient address is presumed valid, but the receiving server rejected the message due to a sending-policy issue (blocklist, IP/domain reputation, spam filtering, DMARC). The subscriber is **not** suppressed — the fix is on the sender side (improve reputation, fix DMARC/SPF, request blocklist removal).

Block is checked **first**, before soft and hard, so it takes priority even over 5xx SMTP codes (a `550 5.7.1` would otherwise be classified as hard, but block wins).

**Trigger 1 — Enhanced status code subject `7`**

The enhanced code format is `class.subject.detail`. Subject `7` always means security or policy. Both 4xx (transient) and 5xx (permanent) variants qualify:

| Enhanced code | Typical SMTP | Example situation |
|:---:|:---:|---|
| `4.7.0` | 421 | Temporary policy rejection, greylisting |
| `4.7.1` | 450 | Temporary auth/IP block |
| `5.7.0` | 554 | Permanent policy rejection |
| `5.7.1` | 550 | DMARC failure, spam filter, blocklist |
| `5.7.x` | 550 | Any other security/policy refusal |

**Trigger 2 — Keyword match** in `errorCause` or `errorDetail`:

| Pattern | Matches |
|---|---|
| `blacklist` / `blocklist` / `denylist` | Explicit blocklist mentions |
| `blocked` | Generic block language |
| `spam polic*` / `polic* reject` | Spam policy / policy rejection |
| `barred` | Barred sender/domain |
| `reputation` | IP or domain reputation |
| `spamhaus` / `barracuda` | Named blocklist services |

#### Soft (transient failure)
Temporary failure — the address is valid but delivery is not possible right now (full mailbox, server overloaded). The subscriber is **not** suppressed.

Detected (after ruling out block) by:
1. **SMTP reply code** `4xx` extracted from `errorDetail`.
2. **Keyword match** in `errorCause` (when no numeric code): `temp`, `timeout`, `quota`, `full`, `over limit`, `too many`, `slow down`, `defer`, `try again`.

#### Hard (permanent failure)
The address does not exist or is permanently unreachable. The subscriber is **suppressed** once `hard_bounce_count ≥ HARD_BOUNCE_THRESHOLD` (default 1 — immediate suppression on the first hard bounce).

Detected (after ruling out block and soft) by:
1. **SMTP reply code** `5xx` (except `5.7.x` which is block).
2. **Fallback** — anything not matching block or soft patterns is treated as hard.

#### Impact comparison

| Action | Hard | Soft | Block |
|---|:---:|:---:|:---:|
| `bounce_count` +1 | ✅ | ✅ | ✅ |
| `hard_bounce_count` +1 | ✅ | — | — |
| `soft_bounce_count` +1 | — | ✅ | — |
| `block_bounce_count` +1 | — | — | ✅ |
| `last_bounce_type` updated | ✅ | ✅ | ✅ |
| `sends` row → `bounced` | ✅ | ✅ | ✅ |
| `bounce` event logged | ✅ | ✅ | ✅ |
| **Subscriber suppressed** | ✅ (on first bounce by default) | ❌ | ❌ |

### Most common SMTP and enhanced status codes

**SMTP reply code** ([RFC 5321](https://www.rfc-editor.org/rfc/rfc5321), 3-digit) · **Enhanced status code** ([RFC 3463](https://www.rfc-editor.org/rfc/rfc3463), `class.subject.detail`)

| SMTP | Enhanced | Enhanced detail | Class | Meaning |
|:----:|:--------:|-----------------|:-----:|---------|
| 421 | 4.3.2 | 4 = transient failure<br>3 = mail system<br>2 = system not accepting network messages | **Soft** | Service temporarily unavailable; try again later. |
| 450 | 4.2.1 | 4 = transient failure<br>2 = mailbox<br>1 = mailbox disabled, not accepting messages | **Soft** | Mailbox temporarily unavailable. |
| 451 | 4.3.0 | 4 = transient failure<br>3 = mail system<br>0 = other / undefined status | **Soft** | Requested action aborted — local processing error at the receiving server. |
| 452 | 4.2.2 | 4 = transient failure<br>2 = mailbox<br>2 = mailbox full | **Soft** | Insufficient system storage at the receiving server. |
| 421 | 4.7.0 | 4 = transient failure<br>7 = security or policy<br>0 = other security status | **Block** | Transient policy rejection (e.g. greylisting, temporary IP block). Try again later. |
| 450 | 4.7.1 | 4 = transient failure<br>7 = security or policy<br>1 = delivery not authorised | **Block** | Temporary policy rejection — delivery not authorised right now. |
| 550 | 5.1.1 | 5 = permanent failure<br>1 = addressing<br>1 = bad destination mailbox address | **Hard** | Mailbox does not exist. The most common permanent bounce — the address is invalid. |
| 550 | 5.1.2 | 5 = permanent failure<br>1 = addressing<br>2 = bad destination system address | **Hard** | Bad destination mailbox address. |
| 550 | 5.2.1 | 5 = permanent failure<br>2 = mailbox<br>1 = mailbox disabled | **Hard** | Mailbox disabled; not accepting messages. |
| 550 | 5.5.1 | 5 = permanent failure<br>5 = mail delivery protocol<br>1 = invalid command | **Hard** | Invalid SMTP command (protocol error). In practice also returned when the destination domain does not exist (e.g. a misspelled domain). |
| 550 | 5.7.1 | 5 = permanent failure<br>7 = security or policy<br>1 = delivery not authorised | **Block** | Delivery not authorised — receiving server's policy rejected the message (spam filter, DMARC failure, blocklist). Address likely valid; investigate sender reputation. |
| 551 | 5.1.6 | 5 = permanent failure<br>1 = addressing<br>6 = destination mailbox has moved, no forwarding address | **Hard** | User not local; forwarding not permitted. |
| 552 | 5.2.2 | 5 = permanent failure<br>2 = mailbox<br>2 = mailbox full | **Soft** | Mailbox full / over quota. Transient — the address exists but cannot receive right now. |
| 553 | 5.1.3 | 5 = permanent failure<br>1 = addressing<br>3 = bad destination mailbox address syntax | **Hard** | Bad destination mailbox syntax. |
| 554 | 5.7.0 | 5 = permanent failure<br>7 = security or policy<br>0 = other / undefined security status | **Block** | Transaction failed; message rejected for policy reasons (spam, blocklist, content filter). |

Cloudflare may also return a string `errorCause` without a numeric code (e.g. `mailbox_gmail_unknown`, `unknown`). These are treated as **hard** unless a recognised soft or block keyword is present.

### Out-of-office auto-replies

Auto-replies (vacation notices, OOO messages) are **not detected** and have **no effect** on subscriber status. When a subscriber's server sends an OOO reply it does so after accepting the original message, so Cloudflare records a successful delivery — no `deliveryFailed` event is produced. The auto-reply email itself arrives at the inbound address but is not a bounce and is silently ignored. The subscriber remains `active` and continues receiving future campaigns normally.

## Data retention & cleanup

A daily cleanup cron enforces the **Retention (days)** setting
(`RETENTION_DAYS`). Once a campaign is older than the retention window it is
**permanently deleted**, and the deletion is comprehensive:

- The campaign row is removed; `ON DELETE CASCADE` also removes its
  **attachments**, **sends** and **engagement events** from the database.
- The stored files in R2 are deleted: every attachment blob **and** the archived
  raw inbound email (`campaigns/<id>/raw.eml`).

**Is the content still available afterwards? No.** After cleanup runs:

- **Attachment download links return “not found” (404)** — both the database row
  and the R2 object are gone, so previously sent link-mode download links stop
  working.
- The campaign **no longer appears** in the Campaigns or Analytics pages, and its
  history (opens, clicks, downloads, per-recipient sends) is gone.
- **Click links still redirect** to their original destination — the signed
  redirect is stateless and doesn't depend on stored data — but the click is
  **no longer recorded**. The open pixel likewise still returns an image but is
  no longer tied to a live campaign.

Subscribers, authors and newsletters are **not** affected by retention; only
campaign-scoped data is purged. Set a longer retention window if you need
attachment links or analytics to remain available for longer.

## Initial setup

The installer records the deployment values: the Cloudflare account, the
**sending domain** (the zone newsletters send from and receive inbound mail on),
its Email Routing zone, and the Zero Trust Emails list. **Settings → Deployment
details** shows them read-only; only the **Emails list** can be changed, in
case the list is recreated. Changing the account or domain means re-running the
installer.

Outgoing mail uses fixed senders on the sending domain: newsletters without
their own sender send from `newsletter@<domain>`, and console notifications
(users added or removed) from `cf-newsletter-console@<domain>`.

Tracking, unsubscribe and download links use the tracker's address, also
recorded by the installer (`https://track.<domain>` by default). It isn't
editable, because changing it would break links in emails already sent.

Before the first campaign, review the other **Settings**:

- **Public signup (optional)** — enable signup per newsletter. Fresh installs
  automatically attempt Turnstile setup; use **Settings → Subscribe** to enable,
  repair, or remove protection. The app validates and configures the widget's
  keys; no manual Worker-secret setup is needed. (The
  `mailto:` unsubscribe fallback needs no extra routing — the bounce worker
  already receives it via the catch-all inbound route.)

Each field is **locked until you click Edit**. A saved value is stored in the
database and overrides the built-in default (defined in `shared/settings.ts`);
**Reset** reverts a field to that default. Fields with no built-in default (the
Emails list) have no Reset.

### Why the Email Routing zone ID is needed (and how it's set)

When you create, rename or delete a newsletter, the console automatically
creates/moves/deletes the matching **Email Routing rule** that forwards the
newsletter's inbound address to the ingest worker — so authors can email a new
newsletter without anyone touching the Cloudflare dashboard. Cloudflare's Email
Routing API is **scoped per zone**, so this automation needs the Email Routing
zone ID to know which zone's routing table to edit (together with the
`CF_API_TOKEN` secret for permission). Every rule targets the ingest worker,
`cf-newsletter-ingest`.

You don't enter the zone ID: the installer records it together with the
sending domain, so the field isn't shown. It is only needed for that
automation, not for sending. If it is missing or a token lacks scope, the
console shows a warning and you must add each newsletter's Email Routing rule
manually in the Cloudflare dashboard.

## Requirements

- **Cloudflare Access** — the console must sit behind an Access application. It
  trusts the `Cf-Access-Authenticated-User-Email` header injected at the edge
  and has no other authentication; every `/api/*` call without it returns 401.
- **API token for newsletter email addresses** — to manage Email Routing rules
  automatically (create/update/delete a rule whenever a newsletter's inbound
  address changes), the admin worker needs a Cloudflare API token with
  **Zone → Email Routing Rules → Edit** on the newsletter domain. Store it as
  the `CF_API_TOKEN` secret:

  ```bash
  cd workers/admin && npx wrangler secret put CF_API_TOKEN
  ```

  Rules always target the `cf-newsletter-ingest` worker; the zone ID is
  recorded by the installer (see below).
  Without the token, newsletter management still works but routing rules are
  **not** updated — the console shows a warning and you must add the Email
  Routing rule manually.
- **Read-only API token** — used to show the account name on **Settings →
  Deployment details** and read sending quota and stats. It is stored as the
  `CF_READ_API_TOKEN` secret:

  ```bash
  cd workers/admin && npx wrangler secret put CF_READ_API_TOKEN
  ```

  Use an account-scoped **Read all resources** token. Without it, the account
  ID is shown instead of its name and the stats are unavailable.
- **API token to sync console users** — adding/removing console users keeps the
  Cloudflare Access "Emails" list in sync. This uses an account-scoped token
  with **Zero Trust → Edit**, stored as the `CF_ZT_API_TOKEN` secret:

  ```bash
  cd workers/admin && npx wrangler secret put CF_ZT_API_TOKEN
  ```

  All three admin-worker tokens are stored as encrypted Wrangler **secrets** and
  appear in the dashboard under **Settings → Variables and Secrets** (not under
  *Bindings*).
- **Signing keys** — the consumer and tracker workers share `LINK_SIGNING_KEY`
  and `ATTACHMENT_SIGNING_KEY` secrets (identical on both) for signed tracking
  and attachment links.
