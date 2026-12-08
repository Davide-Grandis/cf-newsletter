import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { Link, useSearchParams } from 'react-router-dom';
import { useState } from 'react';
import { api, Campaign, Page } from '../api';
import { fmtDate } from '../utils/date';
import { Tooltip } from '../components/Tooltip';
import { PAGE_SIZE, Pagination } from '../components/Pagination';
import { RefreshIcon } from './Dashboard';

// Every column except Subject has a fixed width. Subject takes what is left of a
// table that is 30% narrower than the page: table = fixed + 0.7 * (page - fixed).
const COL_WIDTHS = [150, 130, 110, 64, 70, 86, 150, 150];
const FIXED_COLS_PX = COL_WIDTHS.reduce((a, b) => a + b, 0);
const TABLE_WIDTH = `max(${FIXED_COLS_PX}px, calc(${FIXED_COLS_PX}px + 0.7 * (100% - ${FIXED_COLS_PX}px)))`;

export default function Campaigns() {
  const [page, setPage] = useState(0);
  const [params, setParams] = useSearchParams();
  const pendingOnly = params.get('approval') === 'pending';
  const { data, isLoading, isFetching, refetch } = useQuery({
    queryKey: ['campaigns', page, pendingOnly],
    placeholderData: keepPreviousData,
    refetchInterval: 60_000,
    queryFn: () =>
      api<Page<Campaign>>(`/api/campaigns?limit=${PAGE_SIZE}&cursor=${page * PAGE_SIZE}${pendingOnly ? '&approval=pending' : ''}`),
  });

  return (
    <div className="mx-auto max-w-full space-y-6" style={{ width: TABLE_WIDTH }}>
      <div className="flex items-center gap-3">
        <h1 className="text-xl font-semibold">Campaigns</h1>
        <button
          type="button"
          onClick={() => refetch()}
          disabled={isFetching}
          className="ml-auto inline-flex items-center gap-1.5 text-sm border border-slate-200 rounded px-3 py-1.5 bg-white hover:bg-slate-50 disabled:opacity-50 dark:bg-slate-900 dark:border-slate-700 dark:hover:bg-slate-800"
        >
          <RefreshIcon spinning={isFetching} />
          Refresh
        </button>
      </div>
      {pendingOnly && (
        <div className="flex items-center gap-3 rounded border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900 dark:border-amber-900 dark:bg-amber-950 dark:text-amber-100">
          Showing campaigns awaiting approval.
          <button type="button" onClick={() => { setPage(0); setParams({}); }} className="underline underline-offset-2">Show all campaigns</button>
        </div>
      )}
      {isLoading ? (
        <div className="text-sm text-slate-500 dark:text-slate-400">Loading…</div>
      ) : (
        <div className="overflow-x-auto bg-white border border-slate-200 rounded dark:bg-slate-900 dark:border-slate-800">
          <table className="w-full table-fixed text-sm">
            <colgroup>
              <col />
              {COL_WIDTHS.map((w, i) => <col key={i} style={{ width: w }} />)}
            </colgroup>
            <thead className="bg-slate-50 text-slate-600 dark:bg-slate-800/60 dark:text-slate-300">
              <tr>
                <Th align="left" label="Subject" hint="(click for details)" tip="Campaign email subject line" />
                <Th align="left" label="Newsletter" tip="Newsletter this campaign belongs to" />
                <Th align="left" label="Status" tip="Current lifecycle state of the campaign" />
                <Th align="right" label="Subscribers" tip="Number of subscribers this campaign is sent to" className="px-4" />
                <Th align="right" label="Sent" tip="Emails successfully accepted for delivery" className="px-4" />
                <Th align="right" label="Failed" tip="Emails that failed to send" className="px-4" />
                <Th align="right" label="Bounces" tip="Delivery failures reported by the receiving mail server (detected asynchronously)" className="px-4" />
                <Th align="left" label="Started at" tip="When the campaign started, in your local time" className="px-4 whitespace-nowrap" />
                <Th align="left" label="Completed at" tip="When the last email of a finished campaign was sent, in your local time" className="px-4 whitespace-nowrap" />
              </tr>
            </thead>
            <tbody>
              {data?.items.map((c) => (
                <tr key={c.id} className="border-t border-slate-100 hover:bg-slate-50 dark:border-slate-800 dark:hover:bg-slate-800/50">
                  <td className="p-2 break-words">
                    <Link to={`/campaigns/${c.id}`} className="text-slate-900 hover:underline dark:text-slate-100">
                      {c.subject || '(no subject)'}
                    </Link>
                    {c.link_mode === 1 && (
                      <span className="ml-2 text-[10px] uppercase tracking-wide bg-amber-100 text-amber-800 px-1 rounded">link mode</span>
                    )}
                  </td>
                  <td className="p-2 text-slate-500 dark:text-slate-400">{c.newsletter_name ?? '—'}</td>
                  <td className="p-2"><CampaignStatus status={c.status} /></td>
                  <td className="px-4 py-2 text-right">{c.total_recipients}</td>
                  <td className="px-4 py-2 text-right text-emerald-700 dark:text-emerald-400">{c.sent_count}</td>
                  <td className="px-4 py-2 text-right text-red-700 dark:text-red-400">{c.failed_count}</td>
                  <td className="px-4 py-2 text-right text-amber-700 dark:text-amber-400">{c.bounce_count || '—'}</td>
                  <td className="px-4 py-2 whitespace-nowrap text-slate-500 dark:text-slate-400">{fmtDate(c.started_at) || '—'}</td>
                  <td className="px-4 py-2 whitespace-nowrap text-slate-500 dark:text-slate-400">{fmtDate(c.completed_at) || '—'}</td>
                </tr>
              ))}
              {data && data.items.length === 0 && (
                <tr><td colSpan={9} className="p-4 text-center text-slate-500 dark:text-slate-400">No campaigns yet.</td></tr>
              )}
            </tbody>
          </table>
        </div>
      )}
      {!isLoading && (
        <Pagination
          page={page}
          total={data?.total ?? 0}
          itemCount={data?.items.length ?? 0}
          busy={isLoading}
          onPage={setPage}
        />
      )}
    </div>
  );
}


function Th({ align = 'left', label, hint, tip, className = '' }: {
  align?: 'left' | 'center' | 'right';
  label: string;
  hint?: string;
  tip?: string;
  className?: string;
}) {
  const content = tip ? <Tooltip text={tip}><span>{label}</span></Tooltip> : <span>{label}</span>;
  const alignCls = align === 'right' ? 'text-right' : align === 'center' ? 'text-center' : 'text-left';
  return (
    <th className={`p-2 ${alignCls} ${className}`}>
      <span className={`inline-flex items-center gap-1.5 ${align === 'right' ? 'flex-row-reverse' : align === 'center' ? 'justify-center' : ''}`}>
        {content}
        {hint && <span className="font-normal normal-case tracking-normal text-slate-400 dark:text-slate-500">{hint}</span>}
      </span>
    </th>
  );
}

// Statuses of a campaign that has not finished: `sending` while a batch is out
// for delivery, `scheduled` while the rest waits for a later day's sending
// budget (or a retry), `paused` while sending is held after a Cloudflare
// sending limit or account error.
export const ACTIVE_CAMPAIGN_STATUSES = ['sending', 'scheduled', 'paused', 'approved'];

// Coloured badge for a campaign's lifecycle status. Campaigns actually sending
// get an animated pulse so they stand out at a glance.
export function CampaignStatus({ status, large }: { status: string; large?: boolean }) {
  const cls: Record<string, string> = {
    queued: 'bg-slate-100 text-slate-700 dark:bg-slate-700 dark:text-slate-200',
    sending: 'bg-blue-100 text-blue-800 dark:bg-blue-900/40 dark:text-blue-300',
    scheduled: 'bg-indigo-100 text-indigo-800 dark:bg-indigo-900/40 dark:text-indigo-300',
    paused: 'bg-amber-100 text-amber-800 dark:bg-amber-900/40 dark:text-amber-300',
    done: 'bg-emerald-100 text-emerald-800 dark:bg-emerald-900/40 dark:text-emerald-300',
    failed: 'bg-red-100 text-red-800 dark:bg-red-900/40 dark:text-red-300',
    pending: 'bg-amber-100 text-amber-800 dark:bg-amber-900/40 dark:text-amber-300',
    approved: 'bg-indigo-100 text-indigo-800 dark:bg-indigo-900/40 dark:text-indigo-300',
    rejected: 'bg-red-100 text-red-800 dark:bg-red-900/40 dark:text-red-300',
    expired: 'bg-slate-200 text-slate-600 dark:bg-slate-700 dark:text-slate-300',
  };
  const label: Record<string, string> = { pending: 'awaiting approval', approved: 'approved', rejected: 'declined' };
  const running = status === 'sending';
  return (
    <span
      className={`inline-flex items-center gap-1 rounded ${large ? 'max-w-full whitespace-normal text-sm font-medium px-2.5 py-1' : 'whitespace-nowrap text-xs px-2 py-0.5'} ${
        cls[status] ?? 'bg-slate-100 text-slate-700 dark:bg-slate-700 dark:text-slate-200'
      }`}
    >
      {running && <span className="h-1.5 w-1.5 rounded-full bg-blue-500 animate-pulse" />}
      {label[status] ?? status}
    </span>
  );
}
