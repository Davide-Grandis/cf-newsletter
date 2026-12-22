# Campaign notifications and approval

What happens when an author emails a campaign: authors are always notified, and
approval is an optional control.

## Author notifications

Always on. The author receives, from the console sender address and with the
console or branding logo:

- **Campaign launched**: the number of recipients and an **estimated** completion
  date, clearly marked as an estimate, with the planned sends per UTC day.
- **Campaign completed**, about 3 hours after the last message was sent, so
  bounces have had time to arrive: delivered, bounced (permanent, temporary,
  policy), failed (with the main reasons), skipped subscribers, unsubscribes,
  complaints, downloads, sends per day and, when tracking is on, unique opens and
  clicks and the top links. Bounces and engagement can still change afterwards.

- **Email not accepted**, when the ingest worker refuses an email from an
  authenticated author because of its attachments (count, file size, total size,
  file type) or its overall size. It states the reason and what to change, and no
  campaign is created. Emails from unknown or unauthenticated senders, or sent to
  an unknown or disabled newsletter, are only rejected over SMTP: nobody is
  emailed, so a forged sender address cannot be used to send mail to someone else.
  The author's own mail server still returns its usual undeliverable notice.

The estimate replays the dispatcher: today's remaining budget (the smaller of the
warmup cap and the account quota, minus what was sent), then the warmup ramp each
UTC day, with older campaigns served first. Pauses, retries, other campaigns and
subscribers who leave can move it.

Campaigns that finished before this feature was installed are never announced.

## Approval

Approval is off by default. When it is required, a campaign is held instead of
started:

1. The author is told it is waiting (administrators are not emailed). No email link
   approves a campaign; approval always happens in the console behind Cloudflare
   Access.
2. The console shows a notice (and a count on **Campaigns**) to everyone who can
   decide. The campaign page shows the content as subscribers will see it (remote
   images and scripts are not loaded), the audience and the estimate.
3. **Approve and send** starts the campaign: its recipients are the subscribers
   at that moment, and it queues behind campaigns released earlier. **Reject**
   tells the author, with an optional reason.
4. A campaign not approved within 7 days expires. Nothing is sent and nobody is emailed.

It can be required for every newsletter by a super admin (**Settings -> Email
ingestion -> Campaign workflow**), in which case newsletters cannot turn it off,
or per newsletter by an admin with edit permission (newsletter -> **Authors**),
who can turn it on and off unless it is required globally. A newsletter needs at
least one author to require approval.

### Link review

The **Links** tab lists every link in the campaign, with where it goes and why it may
be suspicious. Nothing is fetched. Some details:

- A link whose shown text names a different site than its destination is flagged
  as dangerous, except for the click-tracking redirects of known newsletter
  platforms (Substack `link.sbstck.com/redirect/` and `substack.com/redirect/`,
  Mailchimp `*.list-manage.com/track/click`). Those get an informational
  **Click-tracking redirect (destination not verified)** note instead. The match is
  on the exact host over https and the redirect path, so look-alike hosts are still
  flagged.
- `{{unsubscribe_url}}`, also as mail clients mangle it (`http://{{unsubscribe_url}}`),
  is the placeholder the system replaces with the real https unsubscribe link when
  sending. It is listed as **Unsubscribe link (added by the system)**, with no
  insecure-http warning.
- **Show N image sources** adds the addresses the email loads pictures from (the
  `src` of each `<img>`), not the pictures themselves; they are hidden by default
  because most newsletters have many logos and icons. A remote image tells its
  server that the email was opened, and tiny or hidden images are flagged.
- A URL in the plain-text part is reported as **Only in the plain-text version**
  only when the HTML part neither links to it nor shows it as visible text.

## Updating existing installations

This feature adds two bindings: the admin Worker gets the queue producer (to wake
the consumer after a decision) and the consumer gets the branding bucket (for the
logo). The update engine adds them from the installation's own consumer and admin
bindings, so no resources change. It needs updater engine 1.2.0; if the console
reports that the updater engine must be updated first, run the hosted updater
once. Until then approvals cannot be decided (the console says so) and emails use
the built-in logo.
