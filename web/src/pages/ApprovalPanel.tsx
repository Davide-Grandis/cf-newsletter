import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { api } from '../api';
import { canEditNewsletter, useIdentity } from '../auth';
import { ConfirmDialog } from '../components/ConfirmDialog';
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
  const preview = useQuery({
    queryKey: ['campaign-preview', campaignId],
    queryFn: () => api<{ html: string; text: string }>(`/api/campaigns/${campaignId}/preview`),
  });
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
  const e = info?.estimate;
  const when = !e ? '' : !e.completionDate ? 'more than 60 days' : e.today ? 'today' : fmtDate(e.completionDate);
  const srcDoc =
    '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; img-src data:; style-src \'unsafe-inline\'">' +
    '<base target="_blank"><style>body{font-family:system-ui,sans-serif;margin:12px}</style>' + (preview.data?.html ?? '');

  return (
    <section className="rounded-lg border border-orange-200 bg-orange-50 p-4 dark:border-orange-900 dark:bg-orange-950/40">
      <h2 className="text-base font-semibold text-orange-900 dark:text-orange-100">This campaign is waiting for approval</h2>
      <p className="mt-1 text-sm text-orange-900/80 dark:text-orange-100/80">
        Sent by <strong>{author}</strong>. Nothing is sent to subscribers until it is approved. Approval expires on {fmtDate(expiresAt)}.
      </p>
      {info && (
        <p className="mt-2 text-sm">
          If approved now it goes to <strong>{info.recipients.toLocaleString()}</strong> subscribers
          {e && <>; estimated completion <strong>{when}</strong> (an estimate, UTC)</>}.
        </p>
      )}
      <div className="mt-3">
        <div className="mb-1 text-xs text-slate-500 dark:text-slate-400">Preview (remote images and scripts are not loaded)</div>
        {preview.isLoading ? (
          <div className="text-sm text-slate-500">Loading preview…</div>
        ) : (
          <iframe title="Campaign preview" sandbox="" srcDoc={srcDoc} className="h-96 w-full rounded border border-slate-200 bg-white dark:border-slate-700" />
        )}
      </div>
      {err && <p className="mt-3 text-sm text-red-600">{err}</p>}
      <div className="mt-3 flex flex-wrap items-center gap-3">
        <button
          type="button"
          disabled={!canDecide || decide.isPending}
          onClick={() => setConfirm('approve')}
          className="rounded bg-emerald-600 px-4 py-1.5 text-sm font-medium text-white hover:bg-emerald-700 disabled:opacity-50"
        >Approve and send</button>
        <button
          type="button"
          disabled={!canDecide || decide.isPending}
          onClick={() => setConfirm('reject')}
          className="rounded border border-red-300 bg-white px-4 py-1.5 text-sm font-medium text-red-700 hover:bg-red-50 disabled:opacity-50 dark:border-red-800 dark:bg-slate-900 dark:text-red-400"
        >Reject</button>
        {!canDecide && <span className="text-xs text-slate-500">Only admins with edit permission can decide.</span>}
      </div>
      <ConfirmDialog
        open={confirm === 'approve'}
        title="Approve campaign"
        message={`Send this campaign to ${info ? info.recipients.toLocaleString() : 'all active'} subscribers? Sending starts within seconds and cannot be undone.`}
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
            <p>The campaign will not be sent and the author will be told.</p>
            <textarea
              value={note}
              onChange={(ev) => setNote(ev.target.value)}
              maxLength={500}
              rows={3}
              placeholder="Optional reason for the author"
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
