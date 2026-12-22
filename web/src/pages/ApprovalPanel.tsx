import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { api } from '../api';
import { canEditNewsletter, useIdentity } from '../auth';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { Tooltip } from '../components/Tooltip';
import { fmtDate } from '../utils/date';

export interface PendingApprovals {
  count: number;
  items: Array<{
    id: string;
    subject: string;
    newsletter_id: string;
    newsletter_name: string | null;
    sent_by: string;
    approval_requested_at: string;
    approval_expires_at: string;
  }>;
}

// Campaigns waiting for the signed-in admin's decision. Shared by the notice,
// the navigation badge and the page title; refreshed every minute and on focus.
export function usePendingApprovals() {
  const me = useIdentity();
  const can = !!me.data?.role;
  return useQuery({
    queryKey: ['approvals-pending'],
    queryFn: () => api<PendingApprovals>('/api/approvals/pending'),
    enabled: can,
    refetchInterval: 60_000,
    refetchOnWindowFocus: true,
    staleTime: 30_000,
    retry: false,
  });
}

// Banner shown under the update notice while campaigns wait for approval. It is
// dismissed per set of pending campaigns, so a new one shows it again.
export function ApprovalNotice() {
  const pending = usePendingApprovals();
  const items = pending.data?.items ?? [];
  const count = pending.data?.count ?? 0;
  const signature = items.map((i) => i.id).join(',');
  const [dismissed, setDismissed] = useState<string | null>(null);

  useEffect(() => {
    const base = 'Newsletter Console';
    document.title = count > 0 ? `(${count}) ${base}` : base;
    return () => { document.title = base; };
  }, [count]);

  if (count === 0 || dismissed === signature) return null;
  const target = count === 1 ? `/campaigns/${items[0]!.id}` : '/campaigns?approval=pending';
  return (
    <div role="status" className="relative flex items-center justify-center border-b border-orange-200 bg-orange-50 px-10 py-2 text-center text-sm text-orange-900 dark:border-orange-900 dark:bg-orange-950 dark:text-orange-100">
      <button
        type="button"
        onClick={() => setDismissed(signature)}
        aria-label="Dismiss"
        title="Dismiss until another campaign needs approval"
        className="absolute right-4 text-orange-400 hover:text-orange-700 dark:hover:text-orange-200"
      >✕</button>
      <span>
        {count === 1
          ? <>A campaign is waiting for your approval: <strong>{items[0]!.subject || '(no subject)'}</strong>.</>
          : <>{count} campaigns are waiting for your approval.</>}{' '}
        <Link to={target} className="underline underline-offset-2">Review {count === 1 ? 'it' : 'them'}</Link>
      </span>
    </div>
  );
}

interface EstimateDto {
  completionDate: string | null;
  today: boolean;
  days: Array<{ date: string; emails: number }>;
  capToday: number;
  warmupDay: number | null;
}

export interface ApprovalInfo { recipients: number; estimate: EstimateDto }

type Severity = 'danger' | 'warn' | 'info';
interface ReviewedLink {
  url: string;
  kind: 'link' | 'image' | 'form' | 'text';
  text: string;
  scheme: string;
  domain: string;
  flags: string[];
  severity: Severity | null;
}
interface ContentReview {
  links: ReviewedLink[];
  total: number;
  counts: { danger: number; warn: number; info: number };
  domains: Array<{ domain: string; count: number; flagged: number }>;
  text: { onlyInText: number; onlyInHtml: number; containment: number | null; differs: boolean };
}

const FLAG_LABELS: Record<string, string> = {
  'dangerous-scheme': 'Unsafe link type',
  credentials: 'Username or password before the host',
  'text-mismatch': 'Shown text names a different site',
  'ip-address': 'Points to an IP address',
  'look-alike': 'Look-alike (international) characters in the domain',
  'insecure-http': 'Not encrypted (http)',
  shortener: 'URL shortener hides the destination',
  hidden: 'Hidden from the reader',
  'unusual-port': 'Unusual port',
  'only-in-text': 'Only in the plain-text version',
  relative: 'Relative link (will not work)',
  'tracking-pixel': 'Tiny image (tracking pixel)',
  'tracking-redirect': 'Click-tracking redirect (destination not verified)',
  unsubscribe: 'Unsubscribe link (added by the system)',
};
const SEVERITY_CLASS: Record<Severity, string> = {
  danger: 'bg-red-100 text-red-800 dark:bg-red-900/40 dark:text-red-300',
  warn: 'bg-amber-100 text-amber-800 dark:bg-amber-900/40 dark:text-amber-300',
  info: 'bg-slate-100 text-slate-700 dark:bg-slate-700 dark:text-slate-200',
};
const FLAG_SEVERITY: Record<string, Severity> = {
  'dangerous-scheme': 'danger', credentials: 'danger', 'text-mismatch': 'danger', 'ip-address': 'danger', 'look-alike': 'danger',
  'tracking-pixel': 'info', 'tracking-redirect': 'info', unsubscribe: 'info',
};

function LinksTable({ review }: { review: ContentReview }) {
  const [showImages, setShowImages] = useState(false);
  const rows = review.links.filter((l) => l.kind !== 'image');
  const images = review.links.filter((l) => l.kind === 'image');
  const shown = showImages ? [...rows, ...images] : rows;
  return (
    <div className="space-y-3">
      {review.domains.length > 0 && (
        <div className="flex flex-wrap gap-2 text-xs">
          {review.domains.map((d) => (
            <span key={d.domain} className={`rounded px-2 py-0.5 ${d.flagged ? SEVERITY_CLASS.warn : SEVERITY_CLASS.info}`}>
              {d.domain} <span className="opacity-70">×{d.count}</span>
            </span>
          ))}
        </div>
      )}
      <div className="max-h-96 overflow-auto rounded border border-slate-200 bg-white dark:border-slate-700 dark:bg-slate-900">
        <table className="w-full table-fixed text-sm">
          <colgroup><col style={{ width: '24%' }} /><col /><col style={{ width: '34%' }} /></colgroup>
          <thead className="sticky top-0 bg-slate-50 text-left text-xs text-slate-600 dark:bg-slate-800 dark:text-slate-300">
            <tr><th className="p-2">Shown to the reader</th><th className="p-2">Goes to</th><th className="p-2">Checks</th></tr>
          </thead>
          <tbody>
            {shown.map((l, i) => (
              <tr key={i} className="border-t border-slate-100 align-top dark:border-slate-800">
                <td className="break-words p-2 text-slate-700 dark:text-slate-200">
                  {l.text || <span className="text-slate-400">{l.kind === 'image' ? '(image)' : l.kind === 'form' ? '(form)' : '(no text)'}</span>}
                </td>
                <td className="break-all p-2" title={l.url}>
                  <span className="font-medium text-slate-900 dark:text-slate-100">{l.domain || '—'}</span>
                  <span className="text-xs text-slate-500 dark:text-slate-400"> {l.url.replace(/^[a-z]+:\/\/[^/?#]*/i, '')}</span>
                </td>
                <td className="p-2">
                  <div className="flex flex-wrap gap-1">
                    {l.flags.length === 0 && <span className="text-xs text-slate-400">—</span>}
                    {l.flags.map((f) => (
                      <span key={f} className={`rounded px-1.5 py-0.5 text-xs ${SEVERITY_CLASS[FLAG_SEVERITY[f] ?? 'warn']}`}>{FLAG_LABELS[f] ?? f}</span>
                    ))}
                  </div>
                </td>
              </tr>
            ))}
            {shown.length === 0 && <tr><td colSpan={3} className="p-3 text-center text-slate-500">No links.</td></tr>}
          </tbody>
        </table>
      </div>
      <div className="flex flex-wrap items-center gap-3 text-xs text-slate-500 dark:text-slate-400">
        {images.length > 0 && (
          <Tooltip text="Addresses the email loads pictures from (not the pictures themselves). A remote image tells its server that the email was opened.">
            <button type="button" onClick={() => setShowImages((v) => !v)} className="underline underline-offset-2">
              {showImages ? 'Hide' : 'Show'} {images.length} image source{images.length === 1 ? '' : 's'}
            </button>
          </Tooltip>
        )}
        {review.total > review.links.length && <span>Showing the first {review.links.length} of {review.total}.</span>}
        <span>Checked without opening any link. A link can still lead somewhere else than it appears.</span>
      </div>
    </div>
  );
}

// Shown on a campaign that waits for approval: what would be sent, the content
// as the subscribers will see it, and the approve / reject actions.
export function ApprovalPanel({
  campaignId, newsletterId, author, expiresAt, info,
}: { campaignId: string; newsletterId: string; author: string; expiresAt: string; info: ApprovalInfo | null }) {
  const me = useIdentity();
  const qc = useQueryClient();
  const canDecide = canEditNewsletter(me.data, newsletterId);
  const [confirm, setConfirm] = useState<'approve' | 'reject' | null>(null);
  const [note, setNote] = useState('');
  const [err, setErr] = useState<string | null>(null);
  const [tab, setTab] = useState<'preview' | 'text' | 'links'>('preview');
  const preview = useQuery({
    queryKey: ['campaign-preview', campaignId],
    queryFn: () => api<{ html: string; text: string; review: ContentReview }>(`/api/campaigns/${campaignId}/preview`),
  });
  const review = preview.data?.review;
  const attention = (review?.counts.danger ?? 0) + (review?.counts.warn ?? 0);
  const textDiffers = !!review?.text.differs;
  const decide = useMutation({
    mutationFn: (kind: 'approve' | 'reject') =>
      api(`/api/campaigns/${campaignId}/${kind}`, { method: 'POST', body: JSON.stringify(kind === 'reject' ? { note } : {}) }),
    onSuccess: () => {
      setConfirm(null);
      setErr(null);
      qc.invalidateQueries({ queryKey: ['campaign', campaignId] });
      qc.invalidateQueries({ queryKey: ['approvals-pending'] });
      qc.invalidateQueries({ queryKey: ['campaigns'] });
    },
    onError: (e) => { setConfirm(null); setErr((e as Error).message); },
  });
  const srcDoc =
    '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; img-src data:; style-src \'unsafe-inline\'">' +
    '<base target="_blank"><style>body{font-family:system-ui,sans-serif;margin:12px}</style>' + (preview.data?.html ?? '');

  return (
    <section className="rounded-lg border border-orange-200 bg-orange-50 p-4 dark:border-orange-900 dark:bg-orange-950/40">
      <h2 className="text-base font-semibold text-orange-900 dark:text-orange-100">
        This campaign is waiting for approval{' '}
        <span className="text-sm font-normal">(sent by <strong className="font-semibold">{author}</strong>, expires on {fmtDate(expiresAt)})</span>
      </h2>
      {review && (attention > 0 || textDiffers) && (
        <div role="alert" className="mt-3 flex flex-wrap items-center gap-2 rounded border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-900 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-100">
          <span aria-hidden>⚠</span>
          {attention > 0 && (
            <button type="button" onClick={() => setTab('links')} className="underline underline-offset-2">
              {review.counts.danger > 0 ? `${review.counts.danger} link${review.counts.danger === 1 ? ' looks' : 's look'} suspicious` : ''}
              {review.counts.danger > 0 && review.counts.warn > 0 ? ', ' : ''}
              {review.counts.warn > 0 ? `${review.counts.warn}${review.counts.danger > 0 ? '' : ` link${review.counts.warn === 1 ? '' : 's'}`} need${review.counts.warn === 1 ? 's' : ''} a look` : ''}
            </button>
          )}
          {textDiffers && (
            <button type="button" onClick={() => setTab('text')} className="underline underline-offset-2">
              The plain-text version differs from the HTML
            </button>
          )}
        </div>
      )}
      <div className="mt-3 flex gap-1 border-b border-orange-200 text-sm dark:border-orange-900" role="tablist">
        {([['preview', 'Preview'], ['text', 'Plain text'], ['links', `Links${review ? ` (${review.links.filter((l) => l.kind !== 'image').length})` : ''}`]] as const).map(([id, label]) => (
          <button
            key={id}
            type="button"
            role="tab"
            aria-selected={tab === id}
            onClick={() => setTab(id)}
            className={`-mb-px rounded-t border border-b-0 px-3 py-1.5 ${tab === id ? 'border-orange-200 bg-white font-medium dark:border-orange-900 dark:bg-slate-900' : 'border-transparent text-slate-600 hover:text-slate-900 dark:text-slate-300'}`}
          >
            {label}
            {id === 'links' && review && review.counts.danger > 0 && <span className="ml-1.5 rounded-full bg-red-500 px-1.5 text-xs font-semibold text-white">{review.counts.danger}</span>}
            {id === 'links' && review && review.counts.danger === 0 && review.counts.warn > 0 && <span className="ml-1.5 rounded-full bg-amber-500 px-1.5 text-xs font-semibold text-white">{review.counts.warn}</span>}
            {id === 'text' && textDiffers && <span className="ml-1.5 rounded-full bg-amber-500 px-1.5 text-xs font-semibold text-white">!</span>}
          </button>
        ))}
      </div>
      <div className="mt-3">
        {preview.isLoading ? (
          <div className="text-sm text-slate-500">Loading preview…</div>
        ) : tab === 'preview' ? (
          <iframe title="Campaign preview" sandbox="" srcDoc={srcDoc} className="h-96 w-full rounded border border-slate-200 bg-white dark:border-slate-700" />
        ) : tab === 'text' ? (
          <div className="space-y-2">
            <pre className="h-96 overflow-auto whitespace-pre-wrap break-words rounded border border-slate-200 bg-white p-3 font-sans text-sm text-slate-800 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100">{preview.data?.text?.trim() ? preview.data.text : '(this campaign has no plain-text version)'}</pre>
            {review && (
              <ul className="list-disc pl-5 text-xs text-slate-600 dark:text-slate-300">
                {textDiffers && <li className="text-amber-800 dark:text-amber-300">Most of the words in this version do not appear in the HTML version. Readers whose mail program shows plain text will see something different.</li>}
                {review.text.onlyInText > 0 && <li className="text-amber-800 dark:text-amber-300">{review.text.onlyInText} link{review.text.onlyInText === 1 ? '' : 's'} appear only in this version.</li>}
                {review.text.onlyInHtml > 0 && <li>{review.text.onlyInHtml} link{review.text.onlyInHtml === 1 ? '' : 's'} in the HTML version {review.text.onlyInHtml === 1 ? 'is' : 'are'} missing here.</li>}
              </ul>
            )}
          </div>
        ) : review ? (
          <LinksTable review={review} />
        ) : null}
        <div className="mt-4 flex flex-wrap items-start justify-between gap-3">
          <div className="text-left text-xs text-slate-500 dark:text-slate-400">
            {tab === 'preview' ? 'Preview (remote images and scripts are not loaded)' : tab === 'text' ? 'The plain-text version of the campaign' : ''}
            {!canDecide && <div className="mt-1">Only admins with edit permission can decide.</div>}
          </div>
          <div className="flex items-center gap-3">
            <button
              type="button"
              disabled={!canDecide || decide.isPending}
              onClick={() => setConfirm('reject')}
              className="rounded border border-red-300 bg-white px-4 py-1.5 text-sm font-medium text-red-700 hover:bg-red-50 disabled:opacity-50 dark:border-red-800 dark:bg-slate-900 dark:text-red-400"
            >Reject</button>
            <button
              type="button"
              disabled={!canDecide || decide.isPending}
              onClick={() => setConfirm('approve')}
              className="rounded bg-emerald-600 px-4 py-1.5 text-sm font-medium text-white hover:bg-emerald-700 disabled:opacity-50"
            >Approve and send</button>
          </div>
        </div>
      </div>
      {err && <p className="mt-3 text-sm text-red-600">{err}</p>}
      <ConfirmDialog
        open={confirm === 'approve'}
        title="Approve campaign"
        message={`Send this campaign to ${info ? info.recipients.toLocaleString() : 'all active'} subscribers? Sending starts within seconds and cannot be undone.${review && review.counts.danger > 0 ? ` ${review.counts.danger} link${review.counts.danger === 1 ? ' looks' : 's look'} suspicious: check the Links tab first.` : ''}`}
        confirmLabel="Approve and send"
        busy={decide.isPending}
        onConfirm={() => decide.mutate('approve')}
        onCancel={() => setConfirm(null)}
      />
      <ConfirmDialog
        open={confirm === 'reject'}
        title="Reject campaign"
        message={
          <div className="space-y-2">
            <p>The campaign will not be sent and the author will be notified.</p>
            <textarea
              value={note}
              onChange={(ev) => setNote(ev.target.value)}
              maxLength={500}
              rows={3}
              placeholder="Reason (optional)"
              className="block w-full rounded border border-slate-300 px-2 py-1 text-sm dark:border-slate-700 dark:bg-slate-800"
            />
          </div>
        }
        confirmLabel="Reject"
        danger
        busy={decide.isPending}
        onConfirm={() => decide.mutate('reject')}
        onCancel={() => setConfirm(null)}
      />
    </section>
  );
}
