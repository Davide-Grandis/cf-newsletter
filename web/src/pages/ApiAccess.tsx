import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../api';
import { ConfirmDialog } from '../components/ConfirmDialog';

type Level = 'read' | 'edit';
interface Grant { scope: 'account' | 'newsletter'; newsletter_id?: string; newsletter_name?: string | null; level: Level }
interface Client {
  id: string; client_id: string; name: string; status: 'active' | 'disabled' | 'expired'; disabled: boolean;
  expires_at: string | null; created_by: string; created_at: string; last_used_at: string | null; last_ip: string | null; grants: Grant[];
}
interface Status {
  enabled: boolean;
  ready: { access_configured: boolean; token_configured: boolean; account_configured: boolean };
  permission_error: string | null;
  max_clients: number;
  expiry_days: number[];
  clients: Client[];
}
interface Secret { name: string; client_id: string; client_secret: string; expires_at?: string | null }
interface Row { scope: 'account' | 'newsletter'; newsletter_id: string; level: Level }

const DOCS_URL = 'https://developers.cf-newsletter.com';
const button = 'rounded border border-slate-300 px-3 py-1.5 text-sm disabled:opacity-40 dark:border-slate-600';
const primary = 'rounded bg-slate-900 px-4 py-2 text-sm text-white disabled:opacity-40 dark:bg-slate-100 dark:text-slate-900';
const input = 'rounded border border-slate-300 bg-white px-2 py-1.5 text-sm dark:border-slate-600 dark:bg-slate-900';
const badge = { active: 'bg-emerald-100 text-emerald-800 dark:bg-emerald-900/30 dark:text-emerald-300', disabled: 'bg-slate-200 text-slate-700 dark:bg-slate-700 dark:text-slate-200', expired: 'bg-red-100 text-red-800 dark:bg-red-900/30 dark:text-red-300' };

const when = (v: string | null) => (v ? new Date(v.replace(' ', 'T') + 'Z').toLocaleString() : 'never');

function describe(g: Grant): string {
  const level = g.level === 'edit' ? 'Edit' : 'Read';
  return g.scope === 'account' ? `${level}: all newsletters` : `${level}: ${g.newsletter_name ?? g.newsletter_id}`;
}

function CopyField({ label, value }: { label: string; value: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="space-y-1">
      <div className="text-xs font-medium text-slate-500 dark:text-slate-400">{label}</div>
      <div className="flex gap-2">
        <input readOnly value={value} className={`${input} flex-1 font-mono text-xs`} onFocus={(e) => e.currentTarget.select()} />
        <button type="button" className={button} onClick={() => { void navigator.clipboard.writeText(value).then(() => setCopied(true)); }}>
          {copied ? 'Copied' : 'Copy'}
        </button>
      </div>
    </div>
  );
}

function SecretPanel({ secret, onDone }: { secret: Secret; onDone: () => void }) {
  const curl = `curl ${window.location.origin}/api/v1/newsletters \\\n  -H "CF-Access-Client-Id: ${secret.client_id}" \\\n  -H "CF-Access-Client-Secret: ${secret.client_secret}"`;
  return (
    <div role="alert" className="space-y-3 rounded-lg border border-amber-300 bg-amber-50 p-4 dark:border-amber-800 dark:bg-amber-900/20">
      <h3 className="text-sm font-semibold">Copy the credentials for “{secret.name}” now</h3>
      <p className="text-xs text-amber-900 dark:text-amber-200">
        The client secret is shown only once and cannot be retrieved later. If you lose it, rotate the token to get a new one.
      </p>
      <CopyField label="Client ID" value={secret.client_id} />
      <CopyField label="Client secret" value={secret.client_secret} />
      <div className="space-y-1">
        <div className="text-xs font-medium text-slate-500 dark:text-slate-400">Try it</div>
        <pre className="overflow-x-auto rounded bg-slate-900 p-3 text-xs text-slate-100">{curl}</pre>
      </div>
      <button type="button" className={primary} onClick={onDone}>I have saved the credentials</button>
    </div>
  );
}

function GrantsEditor({ rows, setRows, newsletters }: { rows: Row[]; setRows: (rows: Row[]) => void; newsletters: Array<{ id: string; name: string }> }) {
  const update = (i: number, patch: Partial<Row>) => setRows(rows.map((r, j) => (j === i ? { ...r, ...patch } : r)));
  return (
    <div className="space-y-2">
      <div className="text-xs font-medium text-slate-500 dark:text-slate-400">Permissions</div>
      {rows.map((r, i) => (
        <div key={i} className="flex flex-wrap items-center gap-2">
          <select aria-label="Scope" className={input} value={r.scope} onChange={(e) => update(i, { scope: e.target.value as Row['scope'] })}>
            <option value="account">All newsletters (account)</option>
            <option value="newsletter">Specific newsletter</option>
          </select>
          {r.scope === 'newsletter' && (
            <select aria-label="Newsletter" className={input} value={r.newsletter_id} onChange={(e) => update(i, { newsletter_id: e.target.value })}>
              <option value="">Choose a newsletter…</option>
              {newsletters.map((n) => <option key={n.id} value={n.id}>{n.name}</option>)}
            </select>
          )}
          <select aria-label="Level" className={input} value={r.level} onChange={(e) => update(i, { level: e.target.value as Level })}>
            <option value="read">Read</option>
            <option value="edit">Edit</option>
          </select>
          {rows.length > 1 && <button type="button" className={button} onClick={() => setRows(rows.filter((_, j) => j !== i))}>Remove</button>}
        </div>
      ))}
      <button type="button" className={button} onClick={() => setRows([...rows, { scope: 'newsletter', newsletter_id: '', level: 'read' }])}>Add permission</button>
      <p className="text-xs text-slate-500 dark:text-slate-400">
        Read lists and views. Edit also changes settings, authors and subscribers. Only account-level Edit can create or delete newsletters.
      </p>
    </div>
  );
}

function toRows(grants: Grant[]): Row[] {
  return grants.map((g) => ({ scope: g.scope, newsletter_id: g.newsletter_id ?? '', level: g.level }));
}
const toGrants = (rows: Row[]) => rows.map((r) => (r.scope === 'account' ? { scope: 'account', level: r.level } : { scope: 'newsletter', newsletter_id: r.newsletter_id, level: r.level }));

function ClientForm({ status, newsletters, client, onSaved, onCancel }: {
  status: Status; newsletters: Array<{ id: string; name: string }>; client?: Client;
  onSaved: (secret?: Secret) => void; onCancel: () => void;
}) {
  const [name, setName] = useState(client?.name ?? '');
  const [days, setDays] = useState<string>('90');
  const [rows, setRows] = useState<Row[]>(client ? toRows(client.grants) : [{ scope: 'account', newsletter_id: '', level: 'read' }]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const invalid = name.trim().length < 3 || rows.some((r) => r.scope === 'newsletter' && !r.newsletter_id);

  async function submit() {
    setBusy(true);
    setError(null);
    try {
      if (client) {
        await api(`/api/api-access/clients/${encodeURIComponent(client.id)}`, { method: 'PATCH', body: JSON.stringify({ name, grants: toGrants(rows) }) });
        onSaved();
      } else {
        const res = await api<{ client_id: string; client_secret: string; expires_at: string | null }>('/api/api-access/clients', {
          method: 'POST', body: JSON.stringify({ name, grants: toGrants(rows), expires_in_days: Number(days) }),
        });
        onSaved({ name: name.trim(), client_id: res.client_id, client_secret: res.client_secret, expires_at: res.expires_at });
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'The token could not be saved.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-4 rounded-lg border border-slate-200 p-4 dark:border-slate-700">
      <h3 className="text-sm font-medium">{client ? `Edit “${client.name}”` : 'Create API token'}</h3>
      <label className="block space-y-1">
        <span className="text-xs font-medium text-slate-500 dark:text-slate-400">Name</span>
        <input className={`${input} w-full max-w-sm`} value={name} maxLength={60} placeholder="e.g. CRM subscriber sync" onChange={(e) => setName(e.target.value)} />
      </label>
      <GrantsEditor rows={rows} setRows={setRows} newsletters={newsletters} />
      {!client && (
        <label className="block space-y-1">
          <span className="text-xs font-medium text-slate-500 dark:text-slate-400">Expires after</span>
          <select className={input} value={days} onChange={(e) => setDays(e.target.value)}>
            {status.expiry_days.map((d) => <option key={d} value={d}>{d} days</option>)}
          </select>
        </label>
      )}
      {error && <p role="alert" className="text-sm text-red-600">{error}</p>}
      <div className="flex gap-2">
        <button type="button" className={primary} disabled={busy || invalid} onClick={() => void submit()}>{busy ? 'Saving…' : client ? 'Save' : 'Create token'}</button>
        <button type="button" className={button} disabled={busy} onClick={onCancel}>Cancel</button>
      </div>
    </div>
  );
}

export default function ApiAccess() {
  const qc = useQueryClient();
  const status = useQuery({ queryKey: ['api-access'], queryFn: () => api<Status>('/api/api-access') });
  const newsletters = useQuery({ queryKey: ['api-access-newsletters'], queryFn: () => api<{ items: Array<{ id: string; name: string }> }>('/api/newsletters?limit=1000') });
  const [form, setForm] = useState<'new' | Client | null>(null);
  const [secret, setSecret] = useState<Secret | null>(null);
  const [confirm, setConfirm] = useState<{ kind: 'revoke' | 'rotate' | 'disable-all'; client?: Client } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);

  const refresh = () => qc.invalidateQueries({ queryKey: ['api-access'] });

  async function run(task: () => Promise<void>, done?: string) {
    setBusy(true);
    setError(null);
    setMessage(null);
    try {
      await task();
      if (done) setMessage(done);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'The operation failed.');
    } finally {
      setConfirm(null);
      await refresh();
      setBusy(false);
    }
  }

  if (status.isLoading) return <p className="text-sm text-slate-500">Loading API access…</p>;
  if (status.error) return <p role="alert" className="text-sm text-red-600">{status.error.message}</p>;
  const data = status.data!;
  const prerequisitesMet = data.ready.access_configured && data.ready.token_configured && data.ready.account_configured && !data.permission_error;
  const list = newsletters.data?.items ?? [];

  return (
    <section className="space-y-4">
      <div className="overflow-hidden rounded-lg border border-slate-200 dark:border-slate-700">
        <div className="border-b border-slate-200 bg-slate-50 px-4 py-3 dark:border-slate-700 dark:bg-slate-800/60">
          <h2 className="text-base font-medium">API access</h2>
          <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
            Let external systems manage newsletters, authors and subscribers over a secured HTTP API. Each token is a Cloudflare Access service token that you scope to all newsletters or to specific ones.{' '}
            <a className="underline" href={DOCS_URL} target="_blank" rel="noreferrer">API documentation</a>
          </p>
        </div>
        <div className="space-y-3 p-4">
          <div className="flex items-start justify-between gap-4">
            <div>
              <h3 id="api-access-label" className="text-sm font-medium">Enable API access</h3>
              <p className="text-xs text-slate-500 dark:text-slate-400">When off, every API token is refused. Tokens and their permissions are kept.</p>
            </div>
            <button
              type="button" role="switch" aria-labelledby="api-access-label" aria-checked={data.enabled} aria-busy={busy}
              disabled={busy || (!data.enabled && !prerequisitesMet)}
              onClick={() => void run(async () => { await api('/api/api-access', { method: 'PUT', body: JSON.stringify({ enabled: !data.enabled }) }); }, data.enabled ? 'API access disabled.' : 'API access enabled.')}
              className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sky-600 disabled:opacity-50 ${data.enabled ? 'bg-emerald-500' : 'bg-slate-300 dark:bg-slate-600'}`}
            >
              <span className={`inline-block h-4 w-4 transform rounded-full bg-white shadow transition-transform ${data.enabled ? 'translate-x-4' : 'translate-x-0.5'}`} />
            </button>
          </div>
          {!data.ready.access_configured && <p className="text-xs text-amber-700 dark:text-amber-300">The console&apos;s Access application is not recorded yet (Deployment details). Re-run the installer or update before enabling.</p>}
          {!data.ready.token_configured && <p className="text-xs text-amber-700 dark:text-amber-300">The Zero Trust API token (CF_ZT_API_TOKEN) is not configured on this console.</p>}
          {data.permission_error && <p role="alert" className="text-xs text-amber-700 dark:text-amber-300">{data.permission_error}</p>}
          {error && <p role="alert" className="text-sm text-red-600">{error}</p>}
          {message && <p role="status" className="text-sm text-emerald-700 dark:text-emerald-400">{message}</p>}
        </div>
      </div>

      {secret && <SecretPanel secret={secret} onDone={() => setSecret(null)} />}

      {data.enabled && !secret && form && (
        <ClientForm
          status={data} newsletters={list} client={form === 'new' ? undefined : form}
          onCancel={() => setForm(null)}
          onSaved={(s) => { setForm(null); if (s) setSecret(s); void refresh(); }}
        />
      )}

      <div className="overflow-hidden rounded-lg border border-slate-200 dark:border-slate-700">
        <div className="flex items-center justify-between border-b border-slate-200 bg-slate-50 px-4 py-3 dark:border-slate-700 dark:bg-slate-800/60">
          <h3 className="text-base font-medium">API tokens ({data.clients.length}/{data.max_clients})</h3>
          <button type="button" className={primary} disabled={!data.enabled || busy || data.clients.length >= data.max_clients || form !== null || !!secret} onClick={() => setForm('new')}>Create token</button>
        </div>
        {data.clients.length === 0 ? (
          <p className="p-4 text-sm text-slate-500">No API tokens yet.</p>
        ) : (
          <ul className="divide-y divide-slate-200 dark:divide-slate-700">
            {data.clients.map((c) => (
              <li key={c.id} className="space-y-2 p-4">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-sm font-medium">{c.name}</span>
                  <span className={`rounded px-2 py-0.5 text-xs ${badge[c.status]}`}>{c.status}</span>
                </div>
                <ul className="flex flex-wrap gap-1.5">
                  {c.grants.map((g, i) => <li key={i} className="rounded bg-slate-100 px-2 py-0.5 text-xs dark:bg-slate-800">{describe(g)}</li>)}
                </ul>
                <dl className="grid gap-x-6 gap-y-1 text-xs text-slate-500 sm:grid-cols-2 dark:text-slate-400">
                  <div>Client ID: <span className="font-mono">{c.client_id}</span></div>
                  <div>Expires: {when(c.expires_at)}</div>
                  <div>Created: {when(c.created_at)} by {c.created_by}</div>
                  <div>Last used: {when(c.last_used_at)}{c.last_ip ? ` from ${c.last_ip}` : ''}</div>
                </dl>
                <div className="flex flex-wrap gap-2">
                  <button type="button" className={button} disabled={busy || form !== null} onClick={() => setForm(c)}>Edit</button>
                  <button type="button" className={button} disabled={busy}
                    onClick={() => void run(async () => { await api(`/api/api-access/clients/${encodeURIComponent(c.id)}`, { method: 'PATCH', body: JSON.stringify({ disabled: !c.disabled }) }); }, c.disabled ? 'Token enabled.' : 'Token disabled.')}>
                    {c.disabled ? 'Enable' : 'Disable'}
                  </button>
                  <button type="button" className={button} disabled={busy} onClick={() => setConfirm({ kind: 'rotate', client: c })}>Rotate secret</button>
                  <button type="button" className={`${button} text-red-700 dark:text-red-400`} disabled={busy} onClick={() => setConfirm({ kind: 'revoke', client: c })}>Revoke</button>
                </div>
              </li>
            ))}
          </ul>
        )}
      </div>

      <ConfirmDialog
        open={confirm?.kind === 'revoke'} danger busy={busy} title="Revoke this API token?" confirmLabel="Revoke token"
        message={<>“{confirm?.client?.name}” will stop working immediately and its Cloudflare service token is deleted. This cannot be undone.</>}
        onCancel={() => setConfirm(null)}
        onConfirm={() => { const c = confirm!.client!; void run(async () => {
          const res = await api<{ warning?: string }>(`/api/api-access/clients/${encodeURIComponent(c.id)}`, { method: 'DELETE' });
          if (res.warning) throw new Error(`Token revoked, but Cloudflare reported: ${res.warning}`);
        }, 'Token revoked.'); }}
      />
      <ConfirmDialog
        open={confirm?.kind === 'rotate'} busy={busy} title="Rotate the client secret?" confirmLabel="Rotate secret"
        message={<>A new secret is generated for “{confirm?.client?.name}”. Integrations using the old secret stop working, so update them right after.</>}
        onCancel={() => setConfirm(null)}
        onConfirm={() => { const c = confirm!.client!; void run(async () => {
          const res = await api<{ client_id: string; client_secret: string }>(`/api/api-access/clients/${encodeURIComponent(c.id)}/rotate`, { method: 'POST', body: '{}' });
          setSecret({ name: c.name, client_id: res.client_id, client_secret: res.client_secret });
        }); }}
      />
    </section>
  );
}
