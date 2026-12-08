// Emails about a campaign's life cycle: sent to the author (awaiting approval,
// started, completed, rejected, expired) and to approvers (approval needed).
// Email-safe markup: tables, inline styles, no external images (the logo is an
// inline attachment referenced by cid). Everything dynamic is escaped.

import type { CampaignStats } from './campaign-stats';
import type { Estimate } from './estimate';

export interface RenderedEmail { subject: string; text: string; html: string }

const APP_NAME = 'Newsletter Console';
const ACCENT = '#ea580c';
const GREEN = '#059669';
const AMBER = '#d97706';
const RED = '#dc2626';
const SLATE = '#64748b';
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

export function esc(value: string): string {
  return value.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
}

export const num = (n: number): string => Math.round(n).toLocaleString('en-US');
const pct = (part: number, whole: number): string => (whole > 0 ? `${((part / whole) * 100).toFixed(1)}%` : '–');

/** 'YYYY-MM-DD' or SQLite UTC text -> 'Tue 9 Dec 2026'. */
export function fmtDate(value: string): string {
  const d = new Date(value.length <= 10 ? `${value}T00:00:00Z` : `${value.replace(' ', 'T')}Z`);
  return `${WEEKDAYS[d.getUTCDay()]} ${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
}

/** SQLite UTC text -> 'Tue 9 Dec 2026, 14:05 UTC'. */
export function fmtDateTime(value: string): string {
  const d = new Date(`${value.replace(' ', 'T')}Z`);
  return `${fmtDate(value)}, ${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')} UTC`;
}

function duration(from: string, to: string): string {
  const ms = Math.max(0, Date.parse(`${to.replace(' ', 'T')}Z`) - Date.parse(`${from.replace(' ', 'T')}Z`));
  const mins = Math.round(ms / 60_000);
  if (mins < 60) return `${Math.max(mins, 1)} min`;
  const hours = mins / 60;
  if (hours < 48) return `${hours.toFixed(hours < 10 ? 1 : 0)} h`;
  return `${Math.round(hours / 24)} days`;
}

interface Layout {
  subject: string;
  preheader: string;
  accent: string;
  logoCid?: string;
  badge?: { label: string; bg: string; fg: string };
  title: string;
  body: string;
  footer: string;
}

function layout(l: Layout): string {
  const logo = l.logoCid
    ? `<img src="cid:${esc(l.logoCid)}" width="40" height="40" alt="" style="display:block;width:40px;height:40px;border:0;object-fit:contain">`
    : '';
  const badge = l.badge
    ? `<p style="margin:0 0 12px"><span style="display:inline-block;padding:4px 10px;border-radius:999px;font-size:12px;font-weight:700;letter-spacing:.04em;background:${l.badge.bg};color:${l.badge.fg}">${esc(l.badge.label)}</span></p>`
    : '';
  return (
    `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">` +
    `<meta name="color-scheme" content="light dark"><meta name="supported-color-schemes" content="light dark"><title>${esc(l.subject)}</title>` +
    `<style>@media (max-width:520px){.outer{padding:16px 8px!important}.card{padding:20px!important}.stat{display:block!important;width:100%!important;box-sizing:border-box}}` +
    `@media (prefers-color-scheme:dark){body,.bg{background:#0f172a!important}.card{background:#1e293b!important;border-color:#334155!important}.t1{color:#f1f5f9!important}.t2{color:#cbd5e1!important}.box{background:#0f172a!important;border-color:#334155!important}}</style></head>` +
    `<body class="bg" style="margin:0;padding:0;background:#f1f5f9">` +
    `<div style="display:none;max-height:0;overflow:hidden;opacity:0;color:transparent">${esc(l.preheader)}</div>` +
    `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" class="bg" style="background:#f1f5f9"><tr><td class="outer" align="center" style="padding:32px 16px">` +
    `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:600px;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;font-size:15px;line-height:22px;color:#334155">` +
    `<tr><td style="padding:0 4px 16px"><table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr>` +
    (logo ? `<td style="padding-right:12px;vertical-align:middle">${logo}</td>` : '') +
    `<td class="t1" style="vertical-align:middle;font-size:17px;font-weight:600;color:#0f172a">${APP_NAME}</td></tr></table></td></tr>` +
    `<tr><td class="card t2" style="word-break:break-word;overflow-wrap:anywhere;background:#ffffff;border:1px solid #e2e8f0;border-top:4px solid ${l.accent};border-radius:8px;padding:28px">` +
    `${badge}<h1 class="t1" style="margin:0 0 16px;font-size:22px;line-height:30px;color:#0f172a">${l.title}</h1>${l.body}</td></tr>` +
    `<tr><td style="padding:16px 4px 0;font-size:12px;line-height:18px;color:#94a3b8">${l.footer}</td></tr>` +
    `</table></td></tr></table></body></html>`
  );
}

function para(html: string, extra = ''): string {
  return `<p style="margin:0 0 16px;${extra}">${html}</p>`;
}

function strong(value: string): string {
  return `<strong class="t1" style="color:#0f172a">${esc(value)}</strong>`;
}

/** A row of big numbers. */
function stats(cells: Array<{ value: string; label: string; color?: string }>): string {
  const width = Math.floor(100 / cells.length);
  return (
    `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 20px"><tr>` +
    cells.map((c, i) =>
      `<td class="stat" width="${width}%" style="padding:${i === 0 ? '0 6px 0 0' : i === cells.length - 1 ? '0 0 0 6px' : '0 6px'}">` +
      `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" class="box" style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:8px"><tr><td align="center" style="padding:14px 8px">` +
      `<div style="font-size:24px;line-height:28px;font-weight:700;color:${c.color ?? '#0f172a'}">${esc(c.value)}</div>` +
      `<div style="font-size:12px;line-height:16px;color:${SLATE};margin-top:2px">${esc(c.label)}</div></td></tr></table></td>`,
    ).join('') +
    `</tr></table>`
  );
}

/** Label/value rows. */
function rows(items: Array<[string, string]>): string {
  return (
    `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 20px;font-size:14px">` +
    items.map(([k, v], i) =>
      `<tr><td style="padding:7px 0;${i ? 'border-top:1px solid #e2e8f0;' : ''}color:${SLATE};width:46%">${esc(k)}</td>` +
      `<td class="t1" style="padding:7px 0;${i ? 'border-top:1px solid #e2e8f0;' : ''}color:#0f172a;text-align:right;font-weight:600">${v}</td></tr>`,
    ).join('') +
    `</table>`
  );
}

function heading(value: string): string {
  return `<h2 class="t1" style="margin:24px 0 8px;font-size:15px;line-height:22px;color:#0f172a;text-transform:uppercase;letter-spacing:.05em">${esc(value)}</h2>`;
}

function button(url: string, label: string, color = ACCENT): string {
  return (
    `<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:8px 0 8px"><tr>` +
    `<td bgcolor="${color}" style="border-radius:6px"><a href="${esc(url)}" style="display:inline-block;padding:10px 22px;font-size:15px;font-weight:600;color:#ffffff;text-decoration:none;border-radius:6px">${esc(label)}</a></td></tr></table>`
  );
}

function note(html: string): string {
  return `<p style="margin:16px 0 0;font-size:13px;line-height:20px;color:${SLATE}">${html}</p>`;
}

/** Horizontal bars, one per day. */
function bars(items: Array<{ label: string; value: number }>, color: string): string {
  const max = Math.max(1, ...items.map((i) => i.value));
  return (
    `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 20px;font-size:13px">` +
    items.map((i) => {
      const w = Math.max(2, Math.round((i.value / max) * 100));
      return `<tr><td style="padding:4px 10px 4px 0;white-space:nowrap;color:${SLATE};width:1%">${esc(i.label)}</td>` +
        `<td style="padding:4px 0"><table role="presentation" width="${w}%" cellpadding="0" cellspacing="0" border="0"><tr><td bgcolor="${color}" style="height:14px;line-height:14px;font-size:1px;border-radius:3px">&nbsp;</td></tr></table></td>` +
        `<td class="t1" style="padding:4px 0 4px 10px;text-align:right;white-space:nowrap;color:#0f172a;font-weight:600;width:1%">${num(i.value)}</td></tr>`;
    }).join('') +
    `</table>`
  );
}

function estimateLabel(e: Estimate): string {
  if (!e.completionDate) return 'More than 60 days';
  return e.today ? 'Today' : fmtDate(e.completionDate);
}

function estimateBlock(e: Estimate, html: boolean): string {
  const schedule = e.days.map((d) => ({ label: fmtDate(d.date), value: d.emails }));
  if (!html) {
    return (
      `ESTIMATE - not a guarantee.\nExpected completion: ${estimateLabel(e)} (UTC)\n` +
      e.days.map((d) => `  ${fmtDate(d.date)}: ${num(d.emails)} emails`).join('\n') + '\n' +
      `Based on a daily sending budget of ${num(e.capToday)} emails (warmup day ${e.warmupDay ?? 0}). ` +
      `Pauses, retries, other campaigns and subscribers who leave can change this.\n`
    );
  }
  return (
    `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 20px;background:#fffbeb;border:1px solid #fde68a;border-radius:8px"><tr><td style="padding:16px">` +
    `<p style="margin:0 0 8px"><span style="display:inline-block;padding:3px 9px;border-radius:999px;font-size:11px;font-weight:700;letter-spacing:.06em;background:#fef3c7;color:#92400e">ESTIMATE</span></p>` +
    `<p style="margin:0 0 10px;font-size:14px;color:#78350f">Expected completion: <strong style="color:#78350f;font-size:16px">${esc(estimateLabel(e))}</strong> <span style="color:#a16207">(UTC)</span></p>` +
    (schedule.length > 1 ? bars(schedule, AMBER) : '') +
    `<p style="margin:0;font-size:12px;line-height:18px;color:#92400e">This is an estimate, not a guarantee. It assumes a daily sending budget of ${esc(num(e.capToday))} emails (warmup day ${e.warmupDay ?? 0}). ` +
    `Pauses, retries, other campaigns and subscribers who leave can change it.</p></td></tr></table>`
  );
}

export interface CampaignInfo {
  newsletterName: string;
  subject: string;
  logoCid?: string;
  /** Console campaign page, only when the reader can open the console. */
  consoleUrl?: string;
}

const NO_REPLY = 'This is an automated message; replies are not monitored.';

export function startedEmail(i: CampaignInfo & { recipients: number; estimate: Estimate; approvedBy?: string | null }): RenderedEmail {
  const subject = `Campaign started: ${i.subject}`;
  const e = i.estimate;
  const body =
    para(`Your campaign ${strong(i.subject)} for ${strong(i.newsletterName)} has started sending.`) +
    stats([
      { value: num(i.recipients), label: 'recipients' },
      { value: num(e.remainingToday), label: 'sendable today' },
      { value: estimateLabel(e), label: 'estimated completion', color: AMBER },
    ]) +
    estimateBlock(e, true) +
    (i.approvedBy ? para(`Approved by ${strong(i.approvedBy)}.`, 'font-size:14px') : '') +
    para('You will receive another email with the final statistics about 3 hours after the last message has been sent.') +
    (i.consoleUrl ? button(i.consoleUrl, 'View campaign in the console') : '');
  const text =
    `Your campaign "${i.subject}" for ${i.newsletterName} has started sending.\n\n` +
    `Recipients: ${num(i.recipients)}\nSendable today: ${num(e.remainingToday)}\n\n${estimateBlock(e, false)}\n` +
    (i.approvedBy ? `Approved by ${i.approvedBy}.\n\n` : '') +
    `You will receive another email with the final statistics about 3 hours after the last message has been sent.\n` +
    (i.consoleUrl ? `\nView the campaign: ${i.consoleUrl}\n` : '') + `\n${NO_REPLY}\n`;
  return {
    subject, text,
    html: layout({ subject, preheader: `Estimated completion: ${estimateLabel(e)} (UTC). ${num(i.recipients)} recipients.`, accent: ACCENT, logoCid: i.logoCid,
      badge: { label: 'CAMPAIGN STARTED', bg: '#ffedd5', fg: '#9a3412' }, title: 'Your campaign has started', body, footer: NO_REPLY }),
  };
}

export function awaitingApprovalEmail(i: CampaignInfo & { recipients: number; estimate: Estimate; expiresAt: string }): RenderedEmail {
  const subject = `Awaiting approval: ${i.subject}`;
  const body =
    para(`Your campaign ${strong(i.subject)} for ${strong(i.newsletterName)} was received. ${esc('It will not be sent until a console administrator approves it.')}`) +
    stats([
      { value: num(i.recipients), label: 'recipients if approved now' },
      { value: fmtDate(i.expiresAt), label: 'approval expires', color: AMBER },
    ]) +
    para('If it is approved now, this is the estimate for the completion:') +
    estimateBlock(i.estimate, true) +
    para('Approvers have been notified. You will be told when the campaign starts, or if it is declined or expires.');
  const text =
    `Your campaign "${i.subject}" for ${i.newsletterName} was received and will not be sent until a console administrator approves it.\n\n` +
    `Recipients if approved now: ${num(i.recipients)}\nApproval expires: ${fmtDate(i.expiresAt)}\n\n${estimateBlock(i.estimate, false)}\n` +
    `Approvers have been notified. You will be told when the campaign starts, or if it is declined or expires.\n\n${NO_REPLY}\n`;
  return {
    subject, text,
    html: layout({ subject, preheader: `Waiting for an administrator to approve it. Expires ${fmtDate(i.expiresAt)}.`, accent: AMBER, logoCid: i.logoCid,
      badge: { label: 'AWAITING APPROVAL', bg: '#fef3c7', fg: '#92400e' }, title: 'Your campaign is waiting for approval', body, footer: NO_REPLY }),
  };
}

export function approvalRequestEmail(i: CampaignInfo & { author: string; recipients: number; estimate: Estimate; expiresAt: string; attachments: number }): RenderedEmail {
  const subject = `Approval needed: ${i.subject}`;
  const url = i.consoleUrl ?? '';
  const body =
    para(`${strong(i.author)} sent a campaign to ${strong(i.newsletterName)}. It is held until you approve it in the console.`) +
    rows([
      ['Subject', esc(i.subject)],
      ['Newsletter', esc(i.newsletterName)],
      ['From', esc(i.author)],
      ['Recipients if approved now', num(i.recipients)],
      ['Attachments', num(i.attachments)],
      ['Estimated completion', esc(estimateLabel(i.estimate))],
      ['Approval expires', esc(fmtDate(i.expiresAt))],
    ]) +
    (url ? button(url, 'Review and approve') : '') +
    note('Review the content in the console, then approve or reject it there. For security, no email link approves a campaign.');
  const text =
    `${i.author} sent a campaign to ${i.newsletterName}. It is held until you approve it in the console.\n\n` +
    `Subject: ${i.subject}\nRecipients if approved now: ${num(i.recipients)}\nAttachments: ${i.attachments}\n` +
    `Estimated completion: ${estimateLabel(i.estimate)} (UTC, estimate)\nApproval expires: ${fmtDate(i.expiresAt)}\n\n` +
    (url ? `Review and approve: ${url}\n\n` : '') + `For security, no email link approves a campaign.\n\n${NO_REPLY}\n`;
  return {
    subject, text,
    html: layout({ subject, preheader: `${i.author} is waiting to send to ${num(i.recipients)} recipients.`, accent: ACCENT, logoCid: i.logoCid,
      badge: { label: 'APPROVAL NEEDED', bg: '#ffedd5', fg: '#9a3412' }, title: 'A campaign needs your approval', body, footer: NO_REPLY }),
  };
}

export function declinedEmail(i: CampaignInfo & { kind: 'rejected' | 'expired'; decidedBy?: string | null; note?: string | null }): RenderedEmail {
  const rejected = i.kind === 'rejected';
  const subject = `${rejected ? 'Campaign declined' : 'Campaign expired'}: ${i.subject}`;
  const reason = i.note?.trim();
  const body =
    para(rejected
      ? `Your campaign ${strong(i.subject)} for ${strong(i.newsletterName)} was declined${i.decidedBy ? ` by ${strong(i.decidedBy)}` : ''}. It was not sent to any subscriber.`
      : `Your campaign ${strong(i.subject)} for ${strong(i.newsletterName)} was not approved in time and has expired. It was not sent to any subscriber.`) +
    (reason ? `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 16px"><tr><td class="box" style="padding:12px 14px;background:#f8fafc;border-left:4px solid ${RED};font-size:14px;color:#334155">${esc(reason)}</td></tr></table>` : '') +
    para('To send it, email the campaign again.');
  const text = rejected
    ? `Your campaign "${i.subject}" for ${i.newsletterName} was declined${i.decidedBy ? ` by ${i.decidedBy}` : ''}. It was not sent to any subscriber.\n${reason ? `\nReason: ${reason}\n` : ''}\nTo send it, email the campaign again.\n\n${NO_REPLY}\n`
    : `Your campaign "${i.subject}" for ${i.newsletterName} was not approved in time and has expired. It was not sent to any subscriber.\n\nTo send it, email the campaign again.\n\n${NO_REPLY}\n`;
  return {
    subject, text,
    html: layout({ subject, preheader: 'The campaign was not sent.', accent: rejected ? RED : '#94a3b8', logoCid: i.logoCid,
      badge: { label: rejected ? 'DECLINED' : 'EXPIRED', bg: rejected ? '#fee2e2' : '#f1f5f9', fg: rejected ? '#991b1b' : '#475569' },
      title: rejected ? 'Your campaign was declined' : 'Your campaign expired', body, footer: NO_REPLY }),
  };
}

export interface CompletedInput extends CampaignInfo {
  stats: CampaignStats;
  startedAt: string;
  completedAt: string;
  statsAt: string;
  approvedBy?: string | null;
  trackingOn: boolean;
}

export function completedEmail(i: CompletedInput): RenderedEmail {
  const s = i.stats;
  const bouncedTotal = s.bounced.hard + s.bounced.soft + s.bounced.block + s.bounced.other;
  const delivered = Math.max(0, s.sent - bouncedTotal);
  const subject = `Campaign completed: ${i.subject}`;
  const allFailed = s.sent === 0 && s.failed > 0;
  const accent = allFailed ? RED : GREEN;
  const lines: Array<[string, string]> = [
    ['Recipients at start', num(s.recipientsAtStart)],
    ['Accepted for delivery', `${num(s.sent)} (${pct(s.sent, s.recipientsAtStart)})`],
    ['Bounced afterwards', `${num(bouncedTotal)} (${pct(bouncedTotal, s.sent)})`],
    ['Failed to send', num(s.failed)],
  ];
  if (s.skipped > 0) lines.push(['Skipped (left before delivery)', num(s.skipped)]);
  const bounceDetail = bouncedTotal
    ? note(`Bounces: ${num(s.bounced.hard)} permanent, ${num(s.bounced.soft)} temporary, ${num(s.bounced.block)} blocked by policy${s.bounced.other ? `, ${num(s.bounced.other)} other` : ''}.`)
    : '';
  const reasons = s.failureReasons.length
    ? heading('Failure reasons') + `<ul style="margin:0 0 16px;padding-left:20px;font-size:14px">${s.failureReasons.map((r) => `<li>${esc(r.reason)} <span style="color:${SLATE}">(${num(r.count)})</span></li>`).join('')}</ul>`
    : '';
  const engagement = i.trackingOn && s.trackedSends > 0
    ? heading('Engagement') +
      stats([
        { value: pct(s.uniqueOpens, s.trackedSends), label: `unique opens (${num(s.uniqueOpens)})` },
        { value: pct(s.uniqueClicks, s.trackedSends), label: `unique clicks (${num(s.uniqueClicks)})` },
      ]) +
      note(`Measured on the ${num(s.trackedSends)} recipients who agreed to tracking, out of ${num(s.sent)}. Opens and clicks keep arriving for days.`) +
      (s.topLinks.length
        ? heading('Top links') + `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 8px;font-size:13px">${s.topLinks.map((l) => `<tr><td style="padding:5px 10px 5px 0;color:#334155;word-break:break-all">${esc(l.url.length > 80 ? `${l.url.slice(0, 77)}...` : l.url)}</td><td class="t1" style="padding:5px 0;text-align:right;white-space:nowrap;font-weight:600;color:#0f172a">${num(l.clicks)}</td></tr>`).join('')}</table>`
        : '')
    : '';
  const other = rows([
    ['Unsubscribes', num(s.unsubscribes)],
    ['Spam complaints', num(s.complaints)],
    ...(s.downloads ? [['Attachment downloads', num(s.downloads)] as [string, string]] : []),
  ]);
  const perDay = s.perDay.length > 1
    ? heading('Sent per day (UTC)') + bars(s.perDay.map((d) => ({ label: fmtDate(d.date), value: d.sent })), accent)
    : '';
  const body =
    para(allFailed
      ? `Your campaign ${strong(i.subject)} for ${strong(i.newsletterName)} finished, but no message could be sent.`
      : `Your campaign ${strong(i.subject)} for ${strong(i.newsletterName)} has been sent to all recipients.`) +
    stats([
      { value: num(delivered), label: 'delivered', color: accent },
      { value: num(bouncedTotal + s.failed), label: 'bounced or failed', color: bouncedTotal + s.failed ? AMBER : '#0f172a' },
      { value: duration(i.startedAt, i.completedAt), label: 'sending time' },
    ]) +
    heading('Delivery') + rows(lines) + bounceDetail + reasons + engagement + heading('Other') + other + perDay +
    heading('Timeline') +
    rows([
      ['Started', esc(fmtDateTime(i.startedAt))],
      ['Finished', esc(fmtDateTime(i.completedAt))],
      ...(i.approvedBy ? [['Approved by', esc(i.approvedBy)] as [string, string]] : []),
    ]) +
    note(`Figures as of ${esc(fmtDateTime(i.statsAt))}, about 3 hours after the last message. Bounces and engagement can still change.`) +
    (i.consoleUrl ? button(i.consoleUrl, 'View full statistics in the console', accent) : '');
  const text =
    `Your campaign "${i.subject}" for ${i.newsletterName} ${allFailed ? 'finished, but no message could be sent' : 'has been sent to all recipients'}.\n\n` +
    `DELIVERY\n` + lines.map(([k, v]) => `  ${k}: ${v}`).join('\n') + '\n' +
    (bouncedTotal ? `  Bounces: ${s.bounced.hard} permanent, ${s.bounced.soft} temporary, ${s.bounced.block} blocked by policy${s.bounced.other ? `, ${s.bounced.other} other` : ''}\n` : '') +
    (s.failureReasons.length ? `\nFAILURE REASONS\n${s.failureReasons.map((r) => `  ${r.reason} (${r.count})`).join('\n')}\n` : '') +
    (i.trackingOn && s.trackedSends > 0
      ? `\nENGAGEMENT (${num(s.trackedSends)} tracked recipients)\n  Unique opens: ${num(s.uniqueOpens)} (${pct(s.uniqueOpens, s.trackedSends)})\n  Unique clicks: ${num(s.uniqueClicks)} (${pct(s.uniqueClicks, s.trackedSends)})\n` +
        (s.topLinks.length ? `\nTOP LINKS\n${s.topLinks.map((l) => `  ${l.clicks} x ${l.url}`).join('\n')}\n` : '')
      : '') +
    `\nOTHER\n  Unsubscribes: ${s.unsubscribes}\n  Spam complaints: ${s.complaints}\n` + (s.downloads ? `  Attachment downloads: ${s.downloads}\n` : '') +
    (s.perDay.length > 1 ? `\nSENT PER DAY (UTC)\n${s.perDay.map((d) => `  ${fmtDate(d.date)}: ${num(d.sent)}`).join('\n')}\n` : '') +
    `\nTIMELINE\n  Started: ${fmtDateTime(i.startedAt)}\n  Finished: ${fmtDateTime(i.completedAt)}\n` + (i.approvedBy ? `  Approved by: ${i.approvedBy}\n` : '') +
    `\nFigures as of ${fmtDateTime(i.statsAt)}, about 3 hours after the last message. Bounces and engagement can still change.\n` +
    (i.consoleUrl ? `\nFull statistics: ${i.consoleUrl}\n` : '') + `\n${NO_REPLY}\n`;
  return {
    subject, text,
    html: layout({ subject, preheader: `${num(delivered)} delivered, ${num(bouncedTotal + s.failed)} bounced or failed.`, accent, logoCid: i.logoCid,
      badge: { label: allFailed ? 'CAMPAIGN FAILED' : 'CAMPAIGN COMPLETED', bg: allFailed ? '#fee2e2' : '#d1fae5', fg: allFailed ? '#991b1b' : '#065f46' },
      title: allFailed ? 'Your campaign could not be sent' : 'Your campaign is complete', body, footer: NO_REPLY }),
  };
}
