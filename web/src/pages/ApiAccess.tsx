import { useEffect, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../api';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { Pagination } from '../components/Pagination';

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
interface Secret { kind: 'created' | 'rotated'; name: string; client_id: string; client_secret: string; expires_at?: string | null }
interface Row { scope: 'account' | 'newsletter'; newsletter_id: string; level: Level }

const DOCS_URL = 'https://developers.cf-newsletter.com';
const button = 'rounded border border-slate-300 px-3 py-1.5 text-sm disabled:opacity-40 dark:border-slate-600';
const primary = 'rounded bg-slate-900 px-3 py-1.5 text-sm text-white disabled:opacity-40 dark:bg-slate-100 dark:text-slate-900';
const input = 'rounded border border-slate-300 bg-white px-2 py-1.5 text-sm dark:border-slate-600 dark:bg-slate-900';

function describe(g: Grant): string {
  const level = g.level === 'edit' ? 'Edit' : 'Read';
  return g.scope === 'account' ? `${level}: all newsletters` : `${level}: ${g.newsletter_name ?? g.newsletter_id}`;
}

function CopyButton({ value, label, className }: { value: string; label: string; className: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button type="button" aria-label={`Copy ${label}`} title={copied ? 'Copied' : 'Copy'} className={className}
      onClick={() => { void navigator.clipboard.writeText(value).then(() => { setCopied(true); setTimeout(() => setCopied(false), 1500); }); }}>
      {copied ? (
        <svg viewBox="0 0 24 24" className="h-4 w-4 text-emerald-500" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M20 6 9 17l-5-5" /></svg>
      ) : (
        <svg viewBox="0 0 24 24" className="h-4 w-4" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><rect x="9" y="9" width="12" height="12" rx="2" /><path d="M5 15V5a2 2 0 0 1 2-2h10" /></svg>
      )}
    </button>
  );
}

function CopyField({ label, value }: { label: string; value: string }) {
  return (
    <div className="space-y-1.5">
      <div className="text-sm text-slate-500 dark:text-slate-400">{label}</div>
      <div className="relative">
        <input readOnly value={value} aria-label={label} onFocus={(e) => e.currentTarget.select()}
          className="w-full rounded-lg border border-slate-200 bg-white py-3 pl-4 pr-14 font-mono text-sm dark:border-slate-700 dark:bg-slate-900/60" />
        <CopyButton value={value} label={label}
          className="absolute inset-y-0 right-0 flex w-12 items-center justify-center rounded-r-lg border-l border-slate-200 text-slate-500 hover:text-slate-900 dark:border-slate-700 dark:hover:text-slate-100" />
      </div>
    </div>
  );
}

function TokenCreatedPage({ secret, onDone }: { secret: Secret; onDone: () => void }) {
  useEffect(() => { document.querySelector('main')?.scrollTo({ top: 0 }); }, []);
  const cmd = 'text-amber-700 dark:text-amber-300';
  const flag = 'text-sky-700 dark:text-sky-300';
  const str = 'text-emerald-700 dark:text-emerald-300';
  const example = `curl -X GET "${window.location.origin}/api/v1/me" \\\n  -H "CF-Access-Client-Id: ${secret.client_id}" \\\n  -H "CF-Access-Client-Secret: ${secret.client_secret}"`;
  return (
    <section className="overflow-hidden rounded-lg border border-slate-200 dark:border-slate-700">
      <div className="border-b border-slate-200 bg-slate-50 px-4 py-3 dark:border-slate-700 dark:bg-slate-800/60">
        <h2 className="text-base font-medium">
          {secret.kind === 'created' ? `${secret.name} API token was successfully created` : `New secret generated for the ${secret.name} API token`}
        </h2>
      </div>
      <div className="space-y-5 p-4">
        <CopyField label="Client ID" value={secret.client_id} />
        <div className="space-y-2">
          <CopyField label="Client secret" value={secret.client_secret} />
          <p className="text-sm text-slate-500 dark:text-slate-400">Make sure to copy your secret now — you will not be able to see it again.</p>
        </div>
        <div className="space-y-2">
          <div className="text-sm font-medium">Example usage</div>
          <div className="relative">
          <CopyButton value={example} label="example usage"
            className="absolute right-2 top-2 flex h-8 w-8 items-center justify-center rounded-md border border-slate-200 bg-white/80 text-slate-500 hover:text-slate-900 dark:border-slate-700 dark:bg-slate-900/80 dark:hover:text-slate-100" />
          <pre className="overflow-x-auto rounded-lg border border-slate-200 bg-slate-100 p-4 pr-12 font-mono text-sm leading-relaxed dark:border-slate-700 dark:bg-slate-950">
            <span className={cmd}>curl</span> <span className={flag}>-X GET</span> <span className={str}>&quot;{window.location.origin}/api/v1/me&quot;</span> \{'\n'}
            {'  '}<span className={flag}>-H</span> <span className={str}>&quot;CF-Access-Client-Id: {secret.client_id}&quot;</span> \{'\n'}
            {'  '}<span className={flag}>-H</span> <span className={str}>&quot;CF-Access-Client-Secret: {secret.client_secret}&quot;</span>
          </pre>
          </div>
        </div>
        <div className="flex justify-end"><button type="button" className={button} onClick={onDone}>View all API tokens</button></div>
      </div>
    </section>
  );
}

function toRows(grants: Grant[]): Row[] {
  return grants.map((g) => ({ scope: g.scope, newsletter_id: g.newsletter_id ?? '', level: g.level }));
}
const toGrants = (rows: Row[]) => rows.map((r) => (r.scope === 'account' ? { scope: 'account', level: r.level } : { scope: 'newsletter', newsletter_id: r.newsletter_id, level: r.level }));

const card = 'rounded-lg border border-slate-200 bg-white dark:border-slate-700 dark:bg-slate-900/60';
const footerButton = 'inline-flex h-8 w-32 items-center justify-center gap-2 rounded px-3 text-sm disabled:opacity-40';

function Hourglass() {
  return (
    <svg viewBox="0 0 24 24" className="h-4 w-4 animate-spin" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M5 22h14M5 2h14M17 22v-4.172a2 2 0 0 0-.586-1.414L12 12l-4.414 4.414A2 2 0 0 0 7 17.828V22M7 2v4.172a2 2 0 0 0 .586 1.414L12 12l4.414-4.414A2 2 0 0 0 17 6.172V2" />
    </svg>
  );
}
const cardTitle = 'text-sm font-medium';

const PRESETS: Array<{ id: string; label: string; hint: string; rows: Row[] }> = [
  { id: 'read-all', label: 'Read all newsletters', hint: '1 permission', rows: [{ scope: 'account', newsletter_id: '', level: 'read' }] },
  { id: 'read-some', label: 'Read specific newsletters', hint: 'Choose below', rows: [{ scope: 'newsletter', newsletter_id: '', level: 'read' }] },
  { id: 'edit-all', label: 'Edit all newsletters, create and delete newsletters', hint: '1 permission', rows: [{ scope: 'account', newsletter_id: '', level: 'edit' }] },
  { id: 'edit-some', label: 'Edit specific newsletters', hint: 'Choose below', rows: [{ scope: 'newsletter', newsletter_id: '', level: 'edit' }] },
];
const sameRows = (a: Row[], b: Row[]) => a.length === b.length && a.every((r, i) => r.scope === b[i]!.scope && r.level === b[i]!.level && (r.scope === 'account' || r.newsletter_id === ''));

function Permissions({ rows, setRows, newsletters }: { rows: Row[]; setRows: (rows: Row[]) => void; newsletters: Array<{ id: string; name: string }> }) {
  const update = (i: number, patch: Partial<Row>) => setRows(rows.map((r, j) => (j === i ? { ...r, ...patch } : r)));
  const active = PRESETS.find((p) => sameRows(rows, p.rows))?.id ?? 'custom';
  const rowStyle = 'flex items-center justify-between gap-4 border-b border-dashed border-slate-200 px-4 py-2.5 text-left text-sm last:border-b-0 dark:border-slate-700';
  return (
    <div className="space-y-4">
      <div className="overflow-hidden rounded-md border border-slate-200 dark:border-slate-700">
        {PRESETS.map((p) => (
          <button key={p.id} type="button" onClick={() => setRows(p.rows)} aria-pressed={active === p.id}
            className={`${rowStyle} w-full hover:bg-slate-50 dark:hover:bg-slate-800/60`}>
            <span>{p.label}</span>
            <span className={active === p.id ? 'shrink-0 whitespace-nowrap rounded-full bg-slate-900 px-2.5 py-0.5 text-xs font-medium text-white dark:bg-slate-100 dark:text-slate-900' : 'shrink-0 whitespace-nowrap text-xs text-slate-500 dark:text-slate-400'}>
              {active === p.id ? 'Selected' : p.hint}
            </span>
          </button>
        ))}
        <div className={`${rowStyle} ${active === 'custom' ? 'bg-slate-50 dark:bg-slate-800/40' : ''}`}>
          <span>Custom combination</span>
          <span className={active === 'custom' ? 'shrink-0 whitespace-nowrap rounded-full bg-slate-900 px-2.5 py-0.5 text-xs font-medium text-white dark:bg-slate-100 dark:text-slate-900' : 'shrink-0 whitespace-nowrap text-xs text-slate-500 dark:text-slate-400'}>
            {active === 'custom' ? 'Selected' : 'Edit below'}
          </span>
        </div>
      </div>

      <div className="overflow-hidden rounded-md border border-slate-200 dark:border-slate-700">
        {rows.map((r, i) => (
          <div key={i} className="flex flex-wrap items-center gap-2 border-b border-dashed border-slate-200 px-4 py-2.5 dark:border-slate-700">
            <select aria-label="Scope" className={`${input} w-52 max-w-full`} value={r.scope} onChange={(e) => update(i, { scope: e.target.value as Row['scope'] })}>
              <option value="account">All newsletters</option>
              <option value="newsletter">Specific newsletter</option>
            </select>
            {r.scope === 'newsletter' && (
              <select aria-label="Newsletter" className={`${input} w-[27rem] max-w-full`} value={r.newsletter_id} onChange={(e) => update(i, { newsletter_id: e.target.value })}>
                <option value="">Choose a newsletter…</option>
                {newsletters.map((n) => <option key={n.id} value={n.id}>{n.name}</option>)}
              </select>
            )}
            <select aria-label="Level" className={input} value={r.level} onChange={(e) => update(i, { level: e.target.value as Level })}>
              <option value="read">Read</option>
              <option value="edit">Edit</option>
            </select>
            {rows.length > 1 && (
              <button type="button" aria-label="Remove permission" className="ml-auto rounded px-2 py-1 text-slate-500 hover:bg-slate-100 hover:text-slate-900 dark:hover:bg-slate-800 dark:hover:text-slate-100" onClick={() => setRows(rows.filter((_, j) => j !== i))}>×</button>
            )}
          </div>
        ))}
        <button type="button" className="flex w-full items-center gap-2 px-4 py-2.5 text-left text-sm hover:bg-slate-50 dark:hover:bg-slate-800/60"
          onClick={() => setRows([...rows, { scope: 'newsletter', newsletter_id: '', level: 'read' }])}>
          <span aria-hidden="true">+</span> Add permission
        </button>
      </div>
    </div>
  );
}

function CreateTokenPage({ status, newsletters, client, onSaved, onCancel }: {
  status: Status; newsletters: Array<{ id: string; name: string }>; client?: Client;
  onSaved: (secret?: Secret) => void; onCancel: () => void;
}) {
  useEffect(() => { document.querySelector('main')?.scrollTo({ top: 0 }); }, []);
  const [name, setName] = useState(client?.name ?? '');
  const [days, setDays] = useState<number | null>(status.expiry_days.includes(90) ? 90 : status.expiry_days[0]!);
  const [rows, setRows] = useState<Row[]>(client ? toRows(client.grants) : PRESETS[0]!.rows);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const invalid = name.trim().length < 3 || rows.some((r) => r.scope === 'newsletter' && !r.newsletter_id);
  const label = (d: number | null) => (d === null ? 'No expiration' : d === 365 ? '1 year' : `${d} days`);

  async function submit() {
    setBusy(true);
    setError(null);
    try {
      if (client) {
        await api(`/api/api-access/clients/${encodeURIComponent(client.id)}`, { method: 'PATCH', body: JSON.stringify({ name, grants: toGrants(rows) }) });
        onSaved();
      } else {
        const res = await api<{ client_id: string; client_secret: string; expires_at: string | null }>('/api/api-access/clients', {
          method: 'POST', body: JSON.stringify({ name, grants: toGrants(rows), expires_in_days: days }),
        });
        onSaved({ kind: 'created', name: name.trim(), client_id: res.client_id, client_secret: res.client_secret, expires_at: res.expires_at });
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'The token could not be saved.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="overflow-hidden rounded-lg border border-slate-200 dark:border-slate-700">
      <div className="border-b border-slate-200 bg-slate-50 px-4 py-3 dark:border-slate-700 dark:bg-slate-800/60">
        <div className="flex items-center gap-3">
          <h2 className="text-base font-medium">{client ? 'Edit token' : 'Create token'}</h2>
          <a href={DOCS_URL} target="_blank" rel="noreferrer" className="rounded-full border border-slate-300 px-2.5 py-0.5 text-xs font-normal hover:bg-slate-100 dark:border-slate-600 dark:hover:bg-slate-800">View docs</a>
        </div>
        <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
          Choose what this token can access{client ? '' : ' and how long it stays valid'}.
        </p>
      </div>
      <div className="space-y-4 p-4">

      <div className={`${card} flex flex-wrap items-center justify-between gap-4 px-4 py-4`}>
        <label htmlFor="api-token-name" className={cardTitle}>Token name</label>
        <input id="api-token-name" className={`${input} w-full sm:w-3/5`} value={name} maxLength={60} placeholder="Enter token name" onChange={(e) => setName(e.target.value)} />
      </div>

      <div className={`${card} space-y-3 p-4`}>
        <h3 className={cardTitle}>Permissions</h3>
        <Permissions rows={rows} setRows={setRows} newsletters={newsletters} />
      </div>

      {!client && (
        <div className={`${card} flex flex-wrap items-center justify-between gap-4 px-4 py-4`}>
          <h3 className={cardTitle} id="api-token-expiry">Token expiration</h3>
          <div role="radiogroup" aria-labelledby="api-token-expiry" className="inline-flex max-w-full overflow-x-auto rounded-md border border-slate-300 dark:border-slate-600">
            {[null, ...status.expiry_days].map((d) => (
              <button key={String(d)} type="button" role="radio" aria-checked={days === d} onClick={() => setDays(d)}
                className={`whitespace-nowrap border-r border-slate-300 px-3 py-1.5 text-sm last:border-r-0 dark:border-slate-600 ${days === d ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900' : 'hover:bg-slate-50 dark:hover:bg-slate-800'}`}>
                {label(d)}
              </button>
            ))}
          </div>
        </div>
      )}

      {error && <p role="alert" className="text-sm text-red-600">{error}</p>}
      <div className="flex items-center justify-end gap-3">
        <button type="button" className={`${footerButton} border border-slate-300 dark:border-slate-600`} disabled={busy} onClick={onCancel}>Cancel</button>
        <button type="button" className={`${footerButton} bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900`} disabled={busy || invalid} onClick={() => void submit()}>
          {busy ? (<><Hourglass /> Saving…</>) : client ? 'Save changes' : 'Create token'}
        </button>
      </div>
      </div>
    </section>
  );
}

const TOKENS_PER_PAGE = 5;
const dateOf = (v: string) => new Date(v.replace(' ', 'T') + 'Z');
const dot = { active: 'bg-emerald-500', disabled: 'bg-slate-400', expired: 'bg-red-500' };

function span(ms: number): string {
  const m = Math.floor(ms / 60_000);
  if (m < 1) return 'less than a minute';
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h`;
  const d = Math.floor(h / 24);
  return d < 60 ? `${d}d` : `${Math.floor(d / 30)}mo`;
}
const ago = (v: string | null) => (v ? (Date.now() - dateOf(v).getTime() < 60_000 ? 'just now' : `${span(Date.now() - dateOf(v).getTime())} ago`) : '—');
const until = (v: string | null) => (!v ? 'Never' : dateOf(v).getTime() <= Date.now() ? `${span(Date.now() - dateOf(v).getTime())} ago` : `in ${span(dateOf(v).getTime() - Date.now())}`);

function RowMenu({ client, busy, onEdit, onToggle, onRotate, onRevoke }: {
  client: Client; busy: boolean; onEdit: () => void; onToggle: () => void; onRotate: () => void; onRevoke: () => void;
}) {
  const [at, setAt] = useState<{ top: number; right: number } | null>(null);
  useEffect(() => {
    if (!at) return;
    const close = () => setAt(null);
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape') close(); };
    window.addEventListener('click', close);
    window.addEventListener('resize', close);
    window.addEventListener('keydown', key);
    document.querySelector('main')?.addEventListener('scroll', close);
    return () => {
      window.removeEventListener('click', close);
      window.removeEventListener('resize', close);
      window.removeEventListener('keydown', key);
      document.querySelector('main')?.removeEventListener('scroll', close);
    };
  }, [at]);
  const item = 'block w-full px-3 py-2 text-left text-sm hover:bg-slate-100 dark:hover:bg-slate-800';
  const pick = (action: () => void) => () => { setAt(null); action(); };
  return (
    <>
      <button type="button" aria-label={`Actions for ${client.name}`} aria-haspopup="menu" aria-expanded={at !== null} disabled={busy}
        className="rounded px-2 py-1 text-slate-600 dark:text-slate-300 hover:bg-slate-100 hover:text-slate-900 disabled:opacity-40 dark:hover:bg-slate-800 dark:hover:text-slate-100"
        onClick={(e) => {
          e.stopPropagation();
          const r = e.currentTarget.getBoundingClientRect();
          setAt(at ? null : { top: r.bottom + 4, right: window.innerWidth - r.right });
        }}>
        <svg viewBox="0 0 24 24" className="h-4 w-4" fill="currentColor" aria-hidden="true"><circle cx="5" cy="12" r="1.6" /><circle cx="12" cy="12" r="1.6" /><circle cx="19" cy="12" r="1.6" /></svg>
      </button>
      {at && (
        <div role="menu" style={{ position: 'fixed', top: at.top, right: at.right }} onClick={(e) => e.stopPropagation()}
          className="z-50 w-44 overflow-hidden rounded-md border border-slate-200 bg-white py-1 shadow-lg dark:border-slate-700 dark:bg-slate-900">
          <button role="menuitem" type="button" className={item} onClick={pick(onEdit)}>Edit</button>
          <button role="menuitem" type="button" className={item} onClick={pick(onToggle)}>{client.disabled ? 'Enable' : 'Disable'}</button>
          <button role="menuitem" type="button" className={item} onClick={pick(onRotate)}>Rotate secret</button>
          <button role="menuitem" type="button" className={`${item} text-red-600 dark:text-red-400`} onClick={pick(onRevoke)}>Revoke</button>
        </div>
      )}
    </>
  );
}

function TokensTable({ clients, busy, onEdit, onToggle, onRotate, onRevoke }: {
  clients: Client[]; busy: boolean; onEdit: (c: Client) => void; onToggle: (c: Client) => void; onRotate: (c: Client) => void; onRevoke: (c: Client) => void;
}) {
  const [requested, setPage] = useState(0);
  const page = Math.min(requested, Math.max(0, Math.ceil(clients.length / TOKENS_PER_PAGE) - 1));
  const rows = clients.slice(page * TOKENS_PER_PAGE, (page + 1) * TOKENS_PER_PAGE);
  const th = 'whitespace-nowrap px-2 py-2 text-left';
  const thWide = th;
  const td = 'px-2 py-2 align-middle';
  const tdDate = 'whitespace-nowrap px-2 py-2 align-middle text-slate-500 dark:text-slate-400';
  return (
    <div className="space-y-3 p-4">
      <div className="overflow-x-auto bg-white border border-slate-200 rounded dark:bg-slate-900 dark:border-slate-800">
        <table className="w-full min-w-[66rem] table-fixed text-sm">
          <colgroup>
            <col style={{ width: '17.625rem' }} /><col style={{ width: '12.175rem' }} /><col />
            <col style={{ width: '6.675rem' }} /><col style={{ width: '6.675rem' }} /><col style={{ width: '6.675rem' }} /><col style={{ width: '2.5rem' }} />
          </colgroup>
          <thead className="bg-slate-50 text-slate-600 dark:bg-slate-800/60 dark:text-slate-300">
            <tr>
              <th className={th}>Name</th><th className={th}>Client ID</th><th className={th}>Permissions</th>
              <th className={thWide}>Last used</th><th className={thWide}>Created</th><th className={thWide}>Expires</th><th className={th}><span className="sr-only">Actions</span></th>
            </tr>
          </thead>
          <tbody>
            {rows.map((c) => (
              <tr key={c.id} className="border-t border-slate-100 hover:bg-slate-50 dark:border-slate-800 dark:hover:bg-slate-800/50">
                <td className={`${td} overflow-hidden`}>
                  <span className="flex min-w-0 items-center gap-2.5">
                    <span className={`h-2 w-2 shrink-0 rounded-full ${dot[c.status]}`} title={c.status} aria-label={c.status} />
                    <span className="min-w-0 max-w-[15.75rem] truncate font-medium" title={c.name}>{c.name}</span>
                    {c.status !== 'active' && <span className="rounded bg-slate-100 px-1.5 py-0.5 text-[11px] text-slate-600 dark:bg-slate-800 dark:text-slate-300">{c.status}</span>}
                  </span>
                </td>
                <td className={td}>
                  <span className="flex items-center gap-1.5">
                    <span className="whitespace-nowrap font-mono text-xs text-slate-600 dark:text-slate-300" title={c.client_id}>{c.client_id.length > 22 ? `${c.client_id.slice(0, 6)}…${c.client_id.slice(-10)}` : c.client_id}</span>
                    <CopyButton value={c.client_id} label="Client ID" className="flex h-6 w-6 shrink-0 items-center justify-center rounded text-slate-400 hover:bg-slate-100 hover:text-slate-900 dark:hover:bg-slate-800 dark:hover:text-slate-100" />
                  </span>
                </td>
                <td className={`${td} overflow-hidden`} title={c.grants.map(describe).join('\n')}>
                  <span className="flex min-w-0 items-center gap-2">
                    <span className="min-w-0 truncate">{c.grants[0] ? describe(c.grants[0]) : '—'}</span>
                    {c.grants.length > 1 && <span className="shrink-0 text-xs text-slate-500 dark:text-slate-400">+{c.grants.length - 1}</span>}
                  </span>
                </td>
                <td className={tdDate} title={c.last_used_at ? `${dateOf(c.last_used_at).toLocaleString()}${c.last_ip ? ` from ${c.last_ip}` : ''}` : 'Never used'}>{ago(c.last_used_at)}</td>
                <td className={tdDate} title={`${dateOf(c.created_at).toLocaleString()} by ${c.created_by}`}>{ago(c.created_at)}</td>
                <td className={tdDate} title={c.expires_at ? dateOf(c.expires_at).toLocaleString() : 'No expiration'}>{until(c.expires_at)}</td>
                <td className={`${td} text-right`}>
                  <RowMenu client={c} busy={busy} onEdit={() => onEdit(c)} onToggle={() => onToggle(c)} onRotate={() => onRotate(c)} onRevoke={() => onRevoke(c)} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <Pagination page={page} total={clients.length} itemCount={rows.length} pageSize={TOKENS_PER_PAGE} onPage={setPage} />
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

  if (secret) return <TokenCreatedPage secret={secret} onDone={() => setSecret(null)} />;

  if (form && data.enabled) {
    return (
      <CreateTokenPage
        status={data} newsletters={list} client={form === 'new' ? undefined : form}
        onCancel={() => setForm(null)}
        onSaved={(s) => { setForm(null); if (s) setSecret(s); void refresh(); }}
      />
    );
  }

  return (
    <section className="space-y-4">
      <div className="overflow-hidden rounded-lg border border-slate-200 dark:border-slate-700">
        <div className="border-b border-slate-200 bg-slate-50 px-4 py-3 dark:border-slate-700 dark:bg-slate-800/60">
          <div className="flex items-center gap-3">
            <h2 className="text-base font-medium">API access</h2>
            <a href={DOCS_URL} target="_blank" rel="noreferrer" className="rounded-full border border-slate-300 px-2.5 py-0.5 text-xs font-normal hover:bg-slate-100 dark:border-slate-600 dark:hover:bg-slate-800">View docs</a>
          </div>
          <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
            Let external systems manage newsletters, authors and subscribers over a secured HTTP API.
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

            <div className="overflow-hidden rounded-lg border border-slate-200 dark:border-slate-700">
        <div className="flex items-center justify-between border-b border-slate-200 bg-slate-50 px-4 py-3 dark:border-slate-700 dark:bg-slate-800/60">
          <h3 className="text-base font-medium">API tokens</h3>
          <button type="button" className={primary} disabled={!data.enabled || busy || data.clients.length >= data.max_clients || form !== null || !!secret} onClick={() => setForm('new')}>Create token</button>
        </div>
        {data.clients.length >= data.max_clients && (
          <p role="status" className="border-b border-slate-200 bg-amber-50 px-4 py-2 text-xs text-amber-900 dark:border-slate-700 dark:bg-amber-900/20 dark:text-amber-200">
            Limit reached: a console can have at most {data.max_clients} API tokens. Revoke one to create another.
          </p>
        )}
        {data.clients.length === 0 ? (
          <p className="p-4 text-sm text-slate-500">No API tokens yet.</p>
        ) : (
          <TokensTable
            clients={data.clients} busy={busy}
            onEdit={(c) => { if (form === null) setForm(c); }}
            onToggle={(c) => void run(async () => { await api(`/api/api-access/clients/${encodeURIComponent(c.id)}`, { method: 'PATCH', body: JSON.stringify({ disabled: !c.disabled }) }); }, c.disabled ? 'Token enabled.' : 'Token disabled.')}
            onRotate={(c) => setConfirm({ kind: 'rotate', client: c })}
            onRevoke={(c) => setConfirm({ kind: 'revoke', client: c })}
          />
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
          setSecret({ kind: 'rotated', name: c.name, client_id: res.client_id, client_secret: res.client_secret });
        }); }}
      />
    </section>
  );
}
