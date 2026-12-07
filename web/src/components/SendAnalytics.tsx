import { useQuery } from '@tanstack/react-query';
import { useMemo, useState } from 'react';
import { Bar, BarChart, CartesianGrid, ResponsiveContainer, Tooltip as ChartTooltip, XAxis, YAxis } from 'recharts';
import { api } from '../api';

const RANGES = [
  { hours: 24, label: 'Last 24 hours' },
  { hours: 72, label: 'Last 3 days' },
  { hours: 168, label: 'Last 7 days' },
  { hours: 336, label: 'Last 14 days' },
  { hours: 720, label: 'Last 30 days' },
];

const COLORS = { total: '#94a3b8', delivered: '#15803d', bounced: '#b91c1c' };

type Hourly = { hour: string; delivered: number; bounced: number };
type Point = { label: string; full: string; total: number; delivered: number; bounced: number };

const pad = (n: number) => String(n).padStart(2, '0');

function buildSeries(items: Hourly[], hours: number): Point[] {
  const hourly = hours <= 24;
  const key = (d: Date) =>
    `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}${hourly ? ` ${pad(d.getHours())}` : ''}`;
  const label = (d: Date) =>
    hourly ? `${pad(d.getHours())}:00` : d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  const full = (d: Date) =>
    hourly ? `${d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}, ${pad(d.getHours())}:00` : label(d);
  const map = new Map<string, Point>();
  const end = new Date();
  const cur = new Date(end.getTime() - hours * 3_600_000);
  if (hourly) cur.setMinutes(0, 0, 0);
  else cur.setHours(0, 0, 0, 0);
  while (cur <= end) {
    map.set(key(cur), { label: label(cur), full: full(cur), total: 0, delivered: 0, bounced: 0 });
    if (hourly) cur.setHours(cur.getHours() + 1);
    else cur.setDate(cur.getDate() + 1);
  }
  for (const it of items) {
    const pt = map.get(key(new Date(it.hour)));
    if (!pt) continue;
    pt.delivered += it.delivered;
    pt.bounced += it.bounced;
    pt.total += it.delivered + it.bounced;
  }
  return [...map.values()];
}

const fmt = (n: number) => (n >= 10_000 ? `${(n / 1000).toFixed(1)}k` : n.toLocaleString());

export default function SendAnalytics() {
  const [hours, setHours] = useState(168);
  const q = useQuery({
    queryKey: ['logs-analytics', hours],
    refetchInterval: 60_000,
    queryFn: () => api<{ items: Hourly[] }>(`/api/logs/analytics?hours=${hours}`),
  });
  const series = useMemo(() => buildSeries(q.data?.items ?? [], hours), [q.data, hours]);
  const totals = series.reduce(
    (a, p) => ({ total: a.total + p.total, delivered: a.delivered + p.delivered, bounced: a.bounced + p.bounced }),
    { total: 0, delivered: 0, bounced: 0 },
  );
  const pct = (n: number) => (totals.total ? (n / totals.total) * 100 : 0);

  return (
    <div className="bg-white border border-slate-200 rounded-lg p-4 dark:bg-slate-900 dark:border-slate-800">
      <div className="flex items-center justify-between mb-4">
        <h1 className="text-xl font-semibold">Analytics</h1>
        <select
          value={hours}
          onChange={(e) => setHours(Number(e.target.value))}
          className="border border-slate-300 rounded px-3 py-1.5 text-sm bg-white text-slate-900 dark:bg-slate-800 dark:border-slate-700 dark:text-slate-100"
        >
          {RANGES.map((r) => (
            <option key={r.hours} value={r.hours}>{r.label}</option>
          ))}
        </select>
      </div>

      <div className="flex flex-wrap gap-x-6 gap-y-1 text-sm text-slate-500 dark:text-slate-400">
        <Legend color={COLORS.total} label="Total sent" value={fmt(totals.total)} />
        <Legend color={COLORS.delivered} label="Delivered" value={fmt(totals.delivered)} percent={pct(totals.delivered)} />
        <Legend color={COLORS.bounced} label="Bounced" value={fmt(totals.bounced)} percent={pct(totals.bounced)} />
      </div>

      <div className="flex h-6 mt-3 rounded overflow-hidden bg-slate-100 dark:bg-slate-800">
        <div style={{ width: `${pct(totals.delivered)}%`, background: COLORS.delivered }} />
        <div style={{ width: `${pct(totals.bounced)}%`, background: COLORS.bounced }} />
      </div>

      <div className="h-56 mt-4">
        <ResponsiveContainer width="100%" height="100%">
          <BarChart data={series} margin={{ top: 8, right: 8, bottom: 0, left: 0 }}>
            <CartesianGrid strokeDasharray="3 3" stroke="#94a3b8" strokeOpacity={0.3} vertical={false} />
            <XAxis dataKey="label" tick={{ fontSize: 12 }} interval="preserveStartEnd" minTickGap={24} />
            <YAxis allowDecimals={false} tick={{ fontSize: 12 }} width={40} tickFormatter={(v: number) => (v >= 1000 ? `${v / 1000}k` : String(v))} />
            <ChartTooltip
              cursor={{ fill: '#94a3b8', fillOpacity: 0.15 }}
              content={<ChartTip />}
              wrapperStyle={{ outline: 'none' }}
            />
            <Bar dataKey="delivered" name="Delivered" stackId="sent" fill={COLORS.delivered} />
            <Bar dataKey="bounced" name="Bounced" stackId="sent" fill={COLORS.bounced} />
          </BarChart>
        </ResponsiveContainer>
      </div>
    </div>
  );
}

function Legend({ color, label, value, percent }: { color: string; label: string; value: string; percent?: number }) {
  return (
    <span className="inline-flex items-center gap-1.5">
      <span className="inline-block w-2.5 h-2.5 rounded-full" style={{ background: color }} />
      {label}
      <span className="font-medium text-slate-900 dark:text-slate-100">{value}</span>
      {percent !== undefined && <span>({percent.toFixed(1)}%)</span>}
    </span>
  );
}

function ChartTip({ active, payload }: { active?: boolean; payload?: Array<{ payload: Point }> }) {
  const p = payload?.[0]?.payload;
  if (!active || !p) return null;
  const row = (label: string, value: number, color: string) => (
    <div style={{ color }}>{label} : {value.toLocaleString()}</div>
  );
  return (
    <div style={{ background: '#0f172a', border: '1px solid #334155', borderRadius: 6, padding: '4px 8px', fontSize: 11, lineHeight: 1.3 }}>
      <div style={{ color: '#cbd5e1', marginBottom: 2 }}>{p.full}</div>
      {row('Total sent', p.total, COLORS.total)}
      {row('Delivered', p.delivered, COLORS.delivered)}
      {row('Bounced', p.bounced, COLORS.bounced)}
    </div>
  );
}
