import PostalMime from 'postal-mime';
import {
  validateAttachments,
  sanitizeFilename,
  sha256Hex,
  putAttachment,
  r2KeyForAttachment,
  type AttachmentInput,
  type AttachmentLimits,
} from '../../../shared/attachments';
import { estimateRawSize } from '../../../shared/mime';
import { writeLog } from '../../../shared/db';
import { createPendingSends, requestDispatch } from '../../../shared/dispatch';
import { approvalExpiry, requestSweep, sqlNow } from '../../../shared/approval';
import { approvalRequired, loadSettings } from '../../../shared/settings';
import { verifyAuthorAuthentication } from '../../../shared/sender-auth';
import { DirectoryError, refreshInternalAudience, type DirectorySecrets } from '../../../shared/directory';
import type { QueueMessage } from '../../../shared/types';

const DISPATCH_START_DELAY_S = 30;

export interface Env extends DirectorySecrets {
  DB: D1Database;
  ARCHIVE: R2Bucket;
  QUEUE: Queue<QueueMessage>;
  MAX_ATTACHMENT_BYTES: string;
  MAX_TOTAL_ATTACHMENT_BYTES: string;
  MAX_ATTACHMENT_COUNT: string;
  ALLOWED_MIME: string;
  BLOCKED_EXTENSIONS: string;
  ATTACHMENT_LINK_THRESHOLD_BYTES: string;
  MAX_RAW_BYTES: string;
}

export default {
  async email(message: ForwardableEmailMessage, rawEnv: Env, _ctx: ExecutionContext): Promise<void> {
    // Resolve tunables (batch size, attachment limits) against the D1
    // `settings` table, falling back to env vars then built-in defaults.
    const env = await loadSettings(rawEnv.DB, rawEnv);

    // 1. Resolve the target newsletter from the recipient address.
    //    Email Routing points one address per newsletter at this worker; the
    //    recipient (`message.to`) is matched against `newsletters.inbound_address`
    //    (case-insensitive). A disabled or unknown newsletter is rejected.
    const recipient = (message.to ?? '').toLowerCase();
    const sender = (message.from ?? '').toLowerCase();
    await writeLog(env.DB, {
      source: 'ingest',
      event: 'ingest.received',
      message: `Inbound email from ${sender || '(unknown)'} to ${recipient || '(unknown)'}`,
      detail: { from: sender, to: recipient },
    });
    const newsletter = await env.DB
      .prepare('SELECT id, enabled, reply_to_address, reply_to_author, require_approval FROM newsletters WHERE inbound_address = ? LIMIT 1')
      .bind(recipient)
      .first<{ id: string; enabled: number; reply_to_address: string | null; reply_to_author: number; require_approval: number }>();
    if (!newsletter) {
      await writeLog(env.DB, {
        level: 'warn',
        source: 'ingest',
        event: 'ingest.rejected',
        message: `Rejected: unknown newsletter address ${recipient}`,
        detail: { reason: 'unknown_newsletter', to: recipient },
      });
      message.setReject('Unknown newsletter address');
      return;
    }
    if (!newsletter.enabled) {
      await writeLog(env.DB, {
        level: 'warn',
        source: 'ingest',
        event: 'ingest.rejected',
        newsletterId: newsletter.id,
        message: `Rejected: newsletter ${recipient} is disabled`,
        detail: { reason: 'newsletter_disabled', to: recipient },
      });
      message.setReject('Newsletter is disabled');
      return;
    }
    const newsletterId = newsletter.id;

    // 2. Read and parse the raw MIME (also archived to R2). The author check
    //    below needs the parsed `From:` header and the authentication results.
    const raw = new Uint8Array(await streamToArrayBuffer(message.raw));
    const parsed = await PostalMime.parse(raw);

    // 3. Author allow-list + authentication, scoped to this newsletter.
    //    The allow-list (D1 `authors`, managed from the console) is matched
    //    against the visible `From:` address, not the SMTP envelope sender, and
    //    that address must be DMARC-aligned per Email Routing's own
    //    Authentication-Results header (see shared/sender-auth.ts). Email
    //    Routing alone only requires SPF *or* DKIM to pass for *some* domain,
    //    so an allow-list match without alignment is not proof of authorship.
    const from = (parsed.from && 'address' in parsed.from ? parsed.from.address ?? '' : '').trim().toLowerCase();
    const authorRow = from
      ? await env.DB
          .prepare('SELECT 1 AS ok FROM authors WHERE newsletter_id = ? AND email = ? LIMIT 1')
          .bind(newsletterId, from)
          .first<{ ok: number }>()
      : null;
    if (!authorRow) {
      await writeLog(env.DB, {
        level: 'warn',
        source: 'ingest',
        event: 'ingest.rejected',
        newsletterId,
        message: `Rejected: ${from || '(no From address)'} not authorized for this newsletter`,
        detail: { reason: 'sender_not_authorized', from, envelopeFrom: sender },
      });
      message.setReject('Sender not authorized for this newsletter');
      return;
    }
    const auth = verifyAuthorAuthentication(raw, from);
    if (!auth.ok) {
      await writeLog(env.DB, {
        level: 'warn',
        source: 'ingest',
        event: 'ingest.rejected',
        newsletterId,
        message: `Rejected: ${from} could not be authenticated (${auth.reason})`,
        detail: { reason: 'sender_not_authenticated', check: auth.reason, from, envelopeFrom: sender },
      });
      message.setReject('Sender could not be authenticated (DMARC/DKIM/SPF alignment failed)');
      return;
    }

    const subject = parsed.subject ?? '(no subject)';
    const html = parsed.html ?? '';
    const text = parsed.text ?? htmlToText(html);

    // 4. Validate attachments
    const limits: AttachmentLimits = {
      maxBytes: Number(env.MAX_ATTACHMENT_BYTES),
      maxTotalBytes: Number(env.MAX_TOTAL_ATTACHMENT_BYTES),
      maxCount: Number(env.MAX_ATTACHMENT_COUNT),
      allowedMime: env.ALLOWED_MIME.split(',').map((s) => s.trim()),
      blockedExt: env.BLOCKED_EXTENSIONS.split(',').map((s) => s.trim().toLowerCase()),
    };
    const inputs: AttachmentInput[] = (parsed.attachments ?? []).map((a) => ({
      filename: sanitizeFilename(a.filename ?? 'file'),
      contentType: a.mimeType ?? 'application/octet-stream',
      bytes: toUint8(a.content),
      contentId: a.contentId?.replace(/[<>]/g, ''),
      disposition: (a.disposition === 'inline' ? 'inline' : 'attachment') as 'inline' | 'attachment',
    }));
    try {
      validateAttachments(inputs, limits);
    } catch (e) {
      await writeLog(env.DB, {
        level: 'warn',
        source: 'ingest',
        event: 'ingest.rejected',
        newsletterId,
        message: `Rejected: attachment validation failed — ${(e as Error).message}`,
        detail: { reason: 'attachment_rejected', error: (e as Error).message },
      });
      await recordRejection(env, newsletterId, from, subject, 'attachments', (e as Error).message, parsed.messageId);
      message.setReject(`Attachment rejected: ${(e as Error).message}`);
      return;
    }

    // 5. Persist campaign + archive raw
    const campaignId = crypto.randomUUID();
    const totalAttBytes = inputs.reduce((s, a) => s + a.bytes.byteLength, 0);
    const linkMode = totalAttBytes > Number(env.ATTACHMENT_LINK_THRESHOLD_BYTES);

    // Primary message-size guard. The final MIME size is a campaign-level
    // property (the per-recipient tracking/unsubscribe delta is negligible), so
    // we estimate it once here — before persisting the campaign or fanning out
    // to the queue — and reject oversize mail back to the author. In link mode
    // large attachments are served as links, so they don't count toward the raw
    // size; only inline parts (and html/text) do.
    const sizeParts = inputs.filter((a) => !linkMode || a.disposition === 'inline');
    const estimate = estimateRawSize(text.length, html.length, sizeParts);
    if (estimate > Number(env.MAX_RAW_BYTES)) {
      await writeLog(env.DB, {
        level: 'warn',
        source: 'ingest',
        event: 'ingest.rejected',
        newsletterId,
        message: `Rejected: message too large (~${estimate} bytes; limit ${env.MAX_RAW_BYTES})`,
        detail: { reason: 'message_too_large', estimate, limit: Number(env.MAX_RAW_BYTES), linkMode },
      });
      await recordRejection(
        env, newsletterId, from, subject, 'too_large',
        `The message is about ${(estimate / 1048576).toFixed(1)} MiB; the limit is ${(Number(env.MAX_RAW_BYTES) / 1048576).toFixed(1)} MiB.`,
        parsed.messageId,
      );
      message.setReject(
        `Message too large: estimated ${estimate} bytes exceeds the ${env.MAX_RAW_BYTES}-byte limit. ` +
          'Reduce the content or attachment size and resend.',
      );
      return;
    }

    // Internal newsletter: the audience is the expansion of its mailing lists,
    // computed now. If it cannot be (credentials, list not readable, empty), the
    // email is refused rather than sent to a stale or wrong audience.
    try {
      const synced = await refreshInternalAudience(env.DB, env, newsletterId);
      if (synced) {
        await writeLog(env.DB, {
          source: 'ingest',
          event: 'ingest.directory_synced',
          newsletterId,
          message: `Mailing lists expanded: ${synced.members} member(s), ${synced.deactivated} no longer in the lists`,
          detail: synced,
        });
      }
    } catch (err) {
      const reason = err instanceof DirectoryError ? err.message : `Could not expand the mailing lists: ${(err as Error).message}`;
      await writeLog(env.DB, {
        level: 'error',
        source: 'ingest',
        event: 'ingest.rejected',
        newsletterId,
        message: `Rejected: ${reason}`,
        detail: { reason: 'directory_unavailable', error: reason },
      });
      message.setReject(`Mailing lists could not be expanded, nothing was sent: ${reason}`.slice(0, 480));
      return;
    }

    await env.ARCHIVE.put(`campaigns/${campaignId}/raw.eml`, raw);
    // Whether this campaign waits for a console admin's approval is decided once
    // here and stored on the campaign. Its author is always notified (the flag
    // keeps campaigns created before this feature from being announced late).
    const needsApproval = approvalRequired(env, newsletter);
    await env.DB
      .prepare(
        'INSERT INTO campaigns (id, newsletter_id, subject, html, text, sent_by, reply_to_address, status, attachment_count, attachment_total_bytes, link_mode, ' +
          'source_message_id, notify_author, approval_state, approval_requested_at, approval_expires_at) ' +
          "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .bind(
        campaignId,
        newsletterId,
        subject,
        html,
        text,
        from,
        newsletter.reply_to_author ? from : newsletter.reply_to_address,
        needsApproval ? 'queued' : 'sending',
        inputs.length,
        totalAttBytes,
        linkMode ? 1 : 0,
        parsed.messageId ?? null,
        1,
        needsApproval ? 'pending' : null,
        needsApproval ? sqlNow() : null,
        needsApproval ? approvalExpiry() : null,
      )
      .run();
    await writeLog(env.DB, {
      source: 'ingest',
      event: 'ingest.campaign_created',
      campaignId,
      newsletterId,
      message: `Campaign created: "${subject}" (${inputs.length} attachment(s)${linkMode ? ', link mode' : ''})`,
      detail: { subject, from, attachments: inputs.length, attachmentBytes: totalAttBytes, linkMode },
    });

    // 6. Store attachments in R2 + D1 (deduped by sha256 within this campaign)
    const seen = new Set<string>();
    for (const a of inputs) {
      const sha = await sha256Hex(a.bytes);
      const key = r2KeyForAttachment(campaignId, sha);
      if (!seen.has(sha)) {
        await putAttachment(env.ARCHIVE, key, a.bytes, {
          filename: a.filename,
          contentType: a.contentType,
          contentId: a.contentId,
        });
        seen.add(sha);
      }
      await env.DB
        .prepare(
          'INSERT INTO attachments (campaign_id, r2_key, filename, content_type, size, sha256, content_id, disposition) ' +
            'VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        )
        .bind(
          campaignId,
          key,
          a.filename,
          a.contentType,
          a.bytes.byteLength,
          sha,
          a.contentId ?? null,
          a.disposition,
        )
        .run();
    }

    // 7. Record one pending send per recipient. The consumer's dispatcher sends
    //    them within the daily budget (shared/dispatch.ts); nothing waits in the
    //    queue. The short delay lets a consumer deployed in the same update
    //    start first, so the dispatch request never reaches an older consumer.
    //    A campaign awaiting approval gets no sends yet: they are recorded when it is
    //    approved, so the audience is the subscriber list at that moment.
    if (needsApproval) {
      await writeLog(env.DB, {
        source: 'ingest',
        event: 'ingest.awaiting_approval',
        campaignId,
        newsletterId,
        message: 'Campaign is waiting for approval in the console',
        detail: { approvalExpiresAt: approvalExpiry() },
      });
      await requestSweep(env.QUEUE, DISPATCH_START_DELAY_S);
      return;
    }
    const total = await createPendingSends(env.DB, campaignId, newsletterId);
    if (total > 0) await requestDispatch(env.QUEUE, DISPATCH_START_DELAY_S);

    await env.DB
      .prepare(
        "UPDATE campaigns SET total_recipients = ?, recipients_at_start = ?, released_at = datetime('now'), status = CASE WHEN ? = 0 AND status = 'sending' THEN 'done' ELSE status END, " +
          "completed_at = CASE WHEN ? = 0 AND status = 'sending' THEN datetime('now') ELSE completed_at END, " +
          "delivery_state = CASE WHEN ? > 0 THEN 'scheduled' END WHERE id = ?",
      )
      .bind(total, total, total, total, total, campaignId)
      .run();
    await requestSweep(env.QUEUE, DISPATCH_START_DELAY_S);
    await writeLog(env.DB, {
      source: 'ingest',
      event: 'ingest.queued',
      campaignId,
      newsletterId,
      message: total === 0
        ? 'No active subscribers — nothing to send'
        : `Scheduled ${total} recipient(s) for dispatch within the daily sending budget`,
      detail: { total },
    });
  },
};

// Remember a refused email from an authenticated author so the consumer's sweep
// can tell them why. Best effort: the SMTP rejection must go out regardless.
async function recordRejection(
  env: { DB: D1Database; QUEUE: Queue<QueueMessage> },
  newsletterId: string,
  from: string,
  subject: string,
  reason: 'attachments' | 'too_large',
  detail: string,
  messageId: string | undefined,
): Promise<void> {
  try {
    await env.DB
      .prepare('INSERT INTO ingest_rejections (newsletter_id, sent_by, subject, reason, detail, source_message_id) VALUES (?, ?, ?, ?, ?, ?)')
      .bind(newsletterId, from, subject, reason, detail, messageId ?? null)
      .run();
    await requestSweep(env.QUEUE);
  } catch (err) {
    console.error('Could not record the rejected email', err);
  }
}

async function streamToArrayBuffer(stream: ReadableStream<Uint8Array>): Promise<ArrayBuffer> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) {
      chunks.push(value);
      total += value.byteLength;
    }
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.byteLength;
  }
  return out.buffer;
}

function toUint8(content: ArrayBuffer | Uint8Array | string): Uint8Array {
  if (typeof content === 'string') return new TextEncoder().encode(content);
  if (content instanceof Uint8Array) return content;
  return new Uint8Array(content);
}

function htmlToText(html: string): string {
  return html.replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<[^>]+>/g, '')
    .replace(/\s+\n/g, '\n')
    .trim();
}
