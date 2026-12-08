import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { api, fetchApi, Author, type Newsletter } from '../api';
import { Toggle } from './Newsletters';
import { fmtDate } from '../utils/date';
import { Tooltip } from '../components/Tooltip';
import { ConfirmDialog } from '../components/ConfirmDialog';

type ImportResult = { added: number; duplicated: number };

export interface ApprovalProps {
  newsletter: Newsletter;
  // Global switches: approval forced for every newsletter / notifications on everywhere.
  globalApproval: boolean;
  globalNotifications: boolean;
  onToggle: (require: boolean) => Promise<unknown>;
  saving: boolean;
}

export default function Authors({
  newsletterId,
  canEdit = true,
  approval,
}: {
  newsletterId: string;
  // Read-only admins can view the allow-list but not add/remove authors.
  canEdit?: boolean;
  approval?: ApprovalProps;
}) {
  const qc = useQueryClient();
  const base = `/api/newsletters/${newsletterId}/authors`;
  const list = useQuery({
    queryKey: ['authors', newsletterId],
    queryFn: () => api<{ items: Author[] }>(base),
  });

  const refresh = () => {
    qc.invalidateQueries({ queryKey: ['authors', newsletterId] });
    qc.invalidateQueries({ queryKey: ['newsletter', newsletterId] });
  };

  const add = useMutation({
    mutationFn: (body: { email: string; name?: string | null }) =>
      api(base, { method: 'POST', body: JSON.stringify(body) }),
    onSuccess: refresh,
  });

  const remove = useMutation({
    mutationFn: (email: string) =>
      api(`${base}/${encodeURIComponent(email)}`, { method: 'DELETE' }),
    onSuccess: refresh,
  });

  const [email, setEmail] = useState('');
  const [name, setName] = useState('');
  const [err, setErr] = useState<string | null>(null);
  const [toRemove, setToRemove] = useState<string | null>(null);
  const [importResult, setImportResult] = useState<ImportResult | null>(null);

  const upload = useMutation({
    mutationFn: async (file: File) => {
      const text = await file.text();
      return api<ImportResult>(`${base}/import`, {
        method: 'POST',
        body: JSON.stringify({ csv: text }),
      });
    },
    onSuccess: (res) => {
      setImportResult(res);
      refresh();
    },
  });

  const [exporting, setExporting] = useState(false);
  async function onExport() {
    setExporting(true);
    try {
      const res = await fetchApi(`${base}/export`);
      if (!res.ok) throw new Error(`export failed (${res.status})`);
      const blob = await res.blob();
      const href = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = href;
      a.download = `authors-${new Date().toISOString().slice(0, 10)}.csv`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(href);
    } finally {
      setExporting(false);
    }
  }

  function onAdd(e: React.FormEvent) {
    e.preventDefault();
    setErr(null);
    add.mutate(
      { email: email.trim(), name: name.trim() || null },
      {
        onSuccess: () => { setEmail(''); setName(''); },
        onError: (e) => setErr((e as Error).message),
      },
    );
  }

  return (
    <div className="space-y-6">
      {approval && <ApprovalCard {...approval} canEdit={canEdit} authorCount={list.data?.items.length ?? approval.newsletter.author_count ?? 0} />}
      <div className="flex items-center gap-2">
        <div>
          <h2 className="text-base font-medium">Authorized authors</h2>
          <p className="text-sm text-slate-500 mt-1 dark:text-slate-400">
            Inbound emails to this newsletter's address are rejected unless the
            sender's address is listed here. Lookup is case-insensitive.
          </p>
        </div>
        <button
          type="button"
          onClick={onExport}
          disabled={exporting}
          className="ml-auto text-sm bg-white border border-slate-200 rounded px-3 py-1.5 hover:bg-slate-50 disabled:opacity-50 dark:bg-slate-900 dark:border-slate-700 dark:hover:bg-slate-800"
        >
          {exporting ? 'Exporting…' : 'Export CSV'}
        </button>
        {canEdit && (
          <label className="text-sm cursor-pointer bg-white border border-slate-200 rounded px-3 py-1.5 hover:bg-slate-50 dark:bg-slate-900 dark:border-slate-700 dark:hover:bg-slate-800">
            Import CSV
            <input
              type="file"
              accept=".csv,text/csv"
              className="hidden"
              onChange={(e) => {
                const f = e.currentTarget.files?.[0];
                if (f) upload.mutate(f);
              }}
            />
          </label>
        )}
      </div>

      {importResult && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4">
          <div className="w-full max-w-sm bg-white rounded-lg shadow-lg p-5 dark:bg-slate-900 dark:border dark:border-slate-700">
            <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">Import complete</h2>
            <div className="mt-3 space-y-1 text-sm text-slate-700 dark:text-slate-200">
              <div>Authors added: <span className="font-semibold">{importResult.added}</span></div>
              <div>Duplicated: <span className="font-semibold">{importResult.duplicated}</span></div>
            </div>
            <div className="mt-4 flex justify-end">
              <button
                type="button"
                onClick={() => setImportResult(null)}
                className="text-sm rounded px-3 py-1.5 bg-slate-900 text-white hover:bg-slate-800 dark:bg-slate-100 dark:text-slate-900"
              >
                OK
              </button>
            </div>
          </div>
        </div>
      )}

      {canEdit && (
      <form onSubmit={onAdd} className="flex flex-wrap items-end gap-2 bg-white border border-slate-200 rounded p-3 dark:bg-slate-900 dark:border-slate-800">
        <div className="flex-1 min-w-[200px]">
          <label className="text-xs uppercase tracking-wide text-slate-500 dark:text-slate-400">Email</label>
          <input
            type="email"
            required
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            placeholder="author@example.com"
            className="block w-full border border-slate-300 rounded px-2 py-1 text-sm mt-0.5 bg-white text-slate-900 dark:bg-slate-800 dark:border-slate-700 dark:text-slate-100"
          />
        </div>
        <div className="flex-1 min-w-[160px]">
          <label className="text-xs uppercase tracking-wide text-slate-500 dark:text-slate-400">Name (optional)</label>
          <input
            type="text"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="Display name"
            className="block w-full border border-slate-300 rounded px-2 py-1 text-sm mt-0.5 bg-white text-slate-900 dark:bg-slate-800 dark:border-slate-700 dark:text-slate-100"
          />
        </div>
        <button
          type="submit"
          disabled={add.isPending}
          className="bg-slate-900 text-white text-sm rounded px-3 py-1.5 disabled:opacity-50 dark:bg-slate-100 dark:text-slate-900"
        >
          {add.isPending ? 'Adding…' : 'Add author'}
        </button>
        {err && <div className="basis-full text-xs text-red-600">{err}</div>}
      </form>
      )}

      <div className="bg-white border border-slate-200 rounded overflow-hidden dark:bg-slate-900 dark:border-slate-800">
        <table className="w-full text-sm">
          <thead className="bg-slate-50 text-slate-600 dark:bg-slate-800/60 dark:text-slate-300">
            <tr>
              <th className="text-left p-2">
                <Tooltip text="Authorized sender address. Inbound mail from this address is accepted (case-insensitive).">
                  <span>Email</span>
                </Tooltip>
              </th>
              <th className="text-left p-2">
                <Tooltip text="Author's display name (optional).">
                  <span>Name</span>
                </Tooltip>
              </th>
              <th className="text-left p-2">
                <Tooltip text="When this address was added to the allow-list.">
                  <span>Added</span>
                </Tooltip>
              </th>
              <th className="p-2 w-1" />
            </tr>
          </thead>
          <tbody>
            {list.isLoading && (
              <tr><td colSpan={4} className="p-4 text-center text-slate-500 dark:text-slate-400">Loading…</td></tr>
            )}
            {list.data?.items.map((a) => (
              <tr key={a.email} className="border-t border-slate-100 dark:border-slate-800">
                <td className="p-2 font-mono text-xs">{a.email}</td>
                <td className="p-2">{a.name ?? <span className="text-slate-400 dark:text-slate-500">—</span>}</td>
                <td className="p-2 text-slate-500 text-xs dark:text-slate-400">{fmtDate(a.created_at)}</td>
                <td className="p-2">
                  {canEdit && (
                    <button
                      onClick={() => setToRemove(a.email)}
                      className="text-xs text-red-700 hover:underline"
                    >
                      Remove
                    </button>
                  )}
                </td>
              </tr>
            ))}
            {list.data && list.data.items.length === 0 && (
              <tr>
                <td colSpan={4} className="p-4 text-center text-slate-500 dark:text-slate-400">
                  No authors yet — the ingest worker will reject every inbound email.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      <ConfirmDialog
        open={toRemove !== null}
        title="Remove author?"
        message={<>Remove <span className="font-medium">{toRemove}</span> from the allow-list? Inbound mail from this address will be rejected.</>}
        confirmLabel="Remove"
        danger
        busy={remove.isPending}
        onCancel={() => setToRemove(null)}
        onConfirm={() => {
          if (toRemove) remove.mutate(toRemove, { onSettled: () => setToRemove(null) });
        }}
      />
    </div>
  );
}

// Campaign workflow for this newsletter. Requiring approval also notifies the
// authors; both rows are locked (and shown on) while a super admin requires
// approval for every newsletter, and greyed out while there are no authors.
function ApprovalCard({
  newsletter, globalApproval, globalNotifications, onToggle, saving, canEdit, authorCount,
}: ApprovalProps & { canEdit: boolean; authorCount: number }) {
  const [err, setErr] = useState<string | null>(null);
  const approvalOn = globalApproval || newsletter.require_approval === 1;
  const notifyOn = approvalOn || newsletter.notify_authors === 1 || globalNotifications;
  const noAuthors = authorCount === 0;
  const disabled = !canEdit || globalApproval || noAuthors || saving;
  const hint = globalApproval
    ? 'Required for all newsletters by a super admin.'
    : noAuthors
      ? 'Add at least one author to configure approval.'
      : !canEdit
        ? 'Only admins with edit permission can change this.'
        : null;
  const change = async (next: boolean) => {
    setErr(null);
    try {
      await onToggle(next);
    } catch (e) {
      setErr((e as Error).message);
    }
  };
  return (
    <div className={`rounded-lg border border-slate-200 bg-white p-4 dark:border-slate-700 dark:bg-slate-900 ${noAuthors ? 'opacity-60' : ''}`}>
      <h2 className="text-base font-medium">Campaign approval</h2>
      <div className="mt-3 space-y-3">
        <div className="flex items-start justify-between gap-4">
          <div>
            <div className="text-sm font-medium">Require approval before sending</div>
            <p className="text-sm text-slate-500 dark:text-slate-400">
              A newsletter admin or super admin must confirm each campaign in the console before it is sent.
            </p>
          </div>
          <Toggle on={approvalOn} busy={disabled} onChange={change} />
        </div>
        <div className="flex items-start justify-between gap-4">
          <div>
            <div className="text-sm font-medium">Author notifications</div>
            <p className="text-sm text-slate-500 dark:text-slate-400">
              Authors are emailed when their campaign starts and when it is complete. Turned on together with approval.
            </p>
          </div>
          <Toggle on={notifyOn} busy onChange={() => {}} />
        </div>
      </div>
      {hint && <p className="mt-3 text-xs text-slate-500 dark:text-slate-400">{hint}</p>}
      {err && <p className="mt-3 text-xs text-red-600">{err}</p>}
    </div>
  );
}
