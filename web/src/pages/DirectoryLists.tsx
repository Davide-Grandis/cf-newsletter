import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../api';
import { useIdentity } from '../auth';
import Subscribers from './Subscribers';
import { fmtDate } from '../utils/date';

type Directory = {
  provider: string;
  configured: boolean;
  auth: { mode: 'service_account'; account: string } | { mode: 'oauth' } | null;
  connection: { connected_by: string; status: 'active' | 'expired'; connected_at: string } | null;
  lists: string[];
  synced_at: string | null;
  active_members: number;
};
type Expansion = { ok: true; members: number; per_list: { address: string; members: number }[]; sample?: string[]; deactivated?: number };

export default function DirectoryLists({ newsletterId, canEdit }: { newsletterId: string; canEdit: boolean }) {
  const qc = useQueryClient();
  const base = `/api/newsletters/${newsletterId}/directory`;
  const [address, setAddress] = useState('');
  const [result, setResult] = useState<Expansion | null>(null);
  const [error, setError] = useState<string | null>(null);

  const isSuper = useIdentity().data?.role === 'super_admin';
  const flag = new URLSearchParams(window.location.search).get('google');
  const flagText: Record<string, string> = {
    connected: 'Google account connected.',
    denied: 'The Google consent was cancelled.',
    missing_scope: 'The permission to read Google Groups was not granted. Connect again and keep every permission ticked.',
    invalid_state: 'The connection attempt expired. Try again.',
    missing_code: 'Google did not return an authorization code. Try again.',
    failed: 'Google rejected the connection. Check the console log for details.',
  };
  const disconnect = useMutation({
    mutationFn: () => api('/api/integrations/google/disconnect', { method: 'POST' }),
    onSuccess: refreshAll,
    onError: (e) => setError((e as Error).message),
  });
  const connectUrl = `/api/integrations/google/connect?next=${encodeURIComponent(window.location.pathname)}`;

  const dir = useQuery({ queryKey: ['directory', newsletterId], queryFn: () => api<Directory>(base) });
  function refreshAll() { refresh(); }
  const refresh = () => {
    qc.invalidateQueries({ queryKey: ['directory', newsletterId] });
    qc.invalidateQueries({ queryKey: ['subs', newsletterId] });
    qc.invalidateQueries({ queryKey: ['newsletter', newsletterId] });
  };
  const useAction = <T,>(fn: () => Promise<T>, done?: (r: T) => void) =>
    useMutation({
      mutationFn: fn,
      onMutate: () => setError(null),
      onSuccess: (r) => { done?.(r); refresh(); },
      onError: (e) => setError((e as Error).message),
    });

  const add = useAction(
    () => api(`${base}/lists`, { method: 'POST', body: JSON.stringify({ address }) }),
    () => { setAddress(''); setResult(null); },
  );
  const remove = useMutation({
    mutationFn: (a: string) => api(`${base}/lists?address=${encodeURIComponent(a)}`, { method: 'DELETE' }),
    onMutate: () => setError(null),
    onSuccess: () => { setResult(null); refresh(); },
    onError: (e) => setError((e as Error).message),
  });
  const test = useAction(() => api<Expansion>(`${base}/test`, { method: 'POST' }), setResult);
  const sync = useAction(() => api<Expansion>(`${base}/sync`, { method: 'POST' }), setResult);

  const d = dir.data;
  const busy = add.isPending || remove.isPending || test.isPending || sync.isPending;

  return (
    <div className="space-y-6">
      <div className="space-y-3">
        <p className="text-sm text-slate-500 dark:text-slate-400">
          The recipients of this internal newsletter are the members of these Google Groups (nested groups included),
          expanded when an email is received.
        </p>
        {flag && flagText[flag] && (
          <div className={`text-xs ${flag === 'connected' ? 'text-green-700 dark:text-green-400' : 'text-red-600'}`}>{flagText[flag]}</div>
        )}
        {d && !d.configured && (
          <div className="rounded border border-amber-200 bg-amber-50 p-2 text-xs text-amber-800 dark:border-amber-800/60 dark:bg-amber-900/30 dark:text-amber-300">
            Google access is not configured. Set the GOOGLE_SA_KEY secret (a service account with the Workspace
            "Groups Reader" admin role) on the admin, ingest and consumer Workers. Emails to this newsletter are refused until then.
          </div>
        )}
        {d?.auth?.mode === 'service_account' && (
          <div className="rounded border border-slate-200 p-2 text-xs dark:border-slate-800">
            Reading groups as the service account <strong>{d.auth.account}</strong>.
          </div>
        )}
        {d?.auth?.mode === 'oauth' && (
          <div className="flex flex-wrap items-center gap-2 rounded border border-slate-200 p-2 text-xs dark:border-slate-800">
            {d.connection?.status === 'active' ? (
              <span>Reading groups as <strong>{d.connection.connected_by}</strong> (connected {fmtDate(d.connection.connected_at)}).</span>
            ) : (
              <span className="text-amber-700 dark:text-amber-400">
                {d.connection ? 'The Google connection expired or was revoked.' : 'No Google account is connected.'} Emails to this newsletter are refused until it is {d.connection ? 'reconnected' : 'connected'}.
              </span>
            )}
            {isSuper ? (
              <>
                <a href={connectUrl} className="rounded border border-slate-300 px-2 py-0.5 dark:border-slate-600">
                  {d.connection ? 'Reconnect' : 'Connect Google account'}
                </a>
                {d.connection && (
                  <button disabled={disconnect.isPending} onClick={() => disconnect.mutate()} className="text-red-600 hover:underline disabled:opacity-50">
                    Disconnect
                  </button>
                )}
              </>
            ) : (
              !d.connection || d.connection.status !== 'active' ? <span>Ask a super admin to connect it.</span> : null
            )}
          </div>
        )}
        <ul className="divide-y divide-slate-200 rounded border border-slate-200 text-sm dark:divide-slate-800 dark:border-slate-800">
          {d?.lists.length === 0 && <li className="p-2 text-slate-500 dark:text-slate-400">No mailing list yet.</li>}
          {d?.lists.map((l) => {
            const found = result?.per_list.find((p) => p.address === l);
            return (
              <li key={l} className="flex items-center gap-2 p-2">
                <span className="flex-1">{l}</span>
                {found && <span className="text-xs text-slate-500 dark:text-slate-400">{found.members} member(s)</span>}
                {canEdit && (
                  <button disabled={busy} onClick={() => remove.mutate(l)} className="text-xs text-red-600 hover:underline disabled:opacity-50">
                    remove
                  </button>
                )}
              </li>
            );
          })}
        </ul>
        {canEdit && (
          <form
            className="flex flex-wrap items-center gap-2"
            onSubmit={(e) => { e.preventDefault(); if (address.trim()) add.mutate(); }}
          >
            <input
              type="email"
              value={address}
              onChange={(e) => setAddress(e.target.value)}
              placeholder="all-staff@yourcompany.com"
              className="w-72 rounded border border-slate-300 px-2 py-1 text-sm dark:border-slate-600 dark:bg-slate-900"
            />
            <button disabled={busy || !address.trim()} className="rounded border border-slate-300 px-3 py-1 text-sm disabled:opacity-50 dark:border-slate-600">
              Add list
            </button>
            <button type="button" disabled={busy || !d?.lists.length} onClick={() => test.mutate()} className="rounded border border-slate-300 px-3 py-1 text-sm disabled:opacity-50 dark:border-slate-600">
              Test expansion
            </button>
            <button type="button" disabled={busy || !d?.lists.length} onClick={() => sync.mutate()} className="rounded border border-slate-300 px-3 py-1 text-sm disabled:opacity-50 dark:border-slate-600">
              Sync now
            </button>
          </form>
        )}
        {error && <div className="text-sm text-red-600">{error}</div>}
        {result && (
          <div className="text-sm text-slate-600 dark:text-slate-300">
            {result.members} distinct member(s)
            {result.sample ? ` (test only, nothing saved), for example ${result.sample.slice(0, 3).join(', ')}` : ` synced${result.deactivated ? `, ${result.deactivated} no longer in the lists` : ''}`}.
          </div>
        )}
        {d && (
          <div className="text-xs text-slate-500 dark:text-slate-400">
            {d.active_members} active member(s) · last synced {d.synced_at ? fmtDate(d.synced_at) : 'never'}
          </div>
        )}
      </div>
      <div>
        <h2 className="mb-2 text-sm font-medium">Members at last sync</h2>
        <Subscribers newsletterId={newsletterId} canEdit={false} />
      </div>
    </div>
  );
}
