import { useNavigate } from 'react-router-dom';
import {
  Smartphone,
  Wallet,
  CheckCircle2,
  MessageSquare,
  ChevronRight,
  Play,
  Plus,
  BatteryCharging,
  Battery,
  Lock,
  AlertCircle,
} from 'lucide-react';
import { useStore } from '../store/useStore';
import { StatusBadge } from './common/StatusBadge';
import { formatAmount, formatShortTime, timeAgo } from '../lib/format';

export function Home() {
  const navigate = useNavigate();
  const devices = useStore((s) => s.devices);
  const payments = useStore((s) => s.payments);
  const ussdLogs = useStore((s) => s.ussdLogs);
  const activeCommands = useStore((s) => s.activeCommands);
  const smsLogs = useStore((s) => s.smsLogs);
  const smsTotal = useStore((s) => s.smsTotal);
  const auditLogs = useStore((s) => s.auditLogs);

  const latestRuns = (() => {
    const map = new Map();
    for (const row of ussdLogs) {
      const k = row.execution_id || row.id;
      const prev = map.get(k);
      if (!prev || (row.timestamp || 0) > (prev.timestamp || 0)) map.set(k, row);
    }
    return Array.from(map.values())
      .sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0))
      .slice(0, 5);
  })();

  const errorHitCount = auditLogs
    .filter((r) => r.action === 'http.error')
    .slice(0, 20).length;

  const online = devices.filter((d) => d.status === 'online').length;
  const unused = payments.filter((p) => p.status === 'UNUSED');
  const claimed = payments.filter((p) => p.status === 'CLAIMED');
  const unusedTotal = unused.reduce((sum, p) => sum + (Number(p.amount_minor) || 0), 0) / 100;
  const displaySmsCount = smsTotal || smsLogs.length;

  const stats = [
    {
      label: 'Online',
      value: `${online}/${devices.length}`,
      icon: Smartphone,
      tone: online > 0 ? 'text-emerald-600 bg-emerald-50' : 'text-slate-500 bg-slate-100',
      to: '/devices',
    },
    {
      label: 'Unused',
      value: String(unused.length),
      sub: unusedTotal > 0 ? formatAmount(unusedTotal) : null,
      icon: Wallet,
      tone: 'text-emerald-600 bg-emerald-50',
      to: '/payments',
    },
    {
      label: 'Claimed',
      value: String(claimed.length),
      icon: CheckCircle2,
      tone: 'text-slate-700 bg-slate-100',
      to: '/payments',
    },
    {
      label: 'SMS Box',
      value: String(displaySmsCount),
      icon: MessageSquare,
      tone: 'text-blue-600 bg-blue-50',
      to: '/sms',
    },
  ];

  return (
    <div className="space-y-4">
      {/* 4 Crisp Icon KPI Tiles */}
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5 sm:gap-3">
        {stats.map((st) => {
          const Icon = st.icon;
          return (
            <button
              key={st.label}
              type="button"
              onClick={() => navigate(st.to)}
              className="card p-3.5 text-left flex flex-col gap-2 hover:border-slate-300 tap"
            >
              <div className="flex items-center justify-between">
                <span className={`w-8 h-8 rounded-xl flex items-center justify-center ${st.tone}`}>
                  <Icon className="w-4 h-4" />
                </span>
                <span className="text-[11px] font-medium text-slate-400">{st.label}</span>
              </div>
              <div className="flex items-baseline justify-between gap-1">
                <span className="text-xl font-bold tracking-tight text-slate-900">{st.value}</span>
                {st.sub && (
                  <span className="text-[11px] font-medium text-emerald-600 truncate">
                    {st.sub}
                  </span>
                )}
              </div>
            </button>
          );
        })}
      </div>

      {/* Quick Action Bar */}
      <div className="grid grid-cols-2 gap-2.5">
        <button
          type="button"
          onClick={() => navigate('/run')}
          className="h-12 rounded-2xl bg-slate-900 text-white text-sm font-semibold flex items-center justify-center gap-2 tap"
        >
          <Play className="w-4 h-4 fill-current" />
          <span>Run USSD</span>
        </button>
        <button
          type="button"
          onClick={() => navigate('/devices?pair=1')}
          className="h-12 rounded-2xl bg-white border border-slate-200 text-slate-900 text-sm font-semibold flex items-center justify-center gap-2 hover:border-slate-300 tap"
        >
          <Plus className="w-4 h-4" />
          <span>Pair Phone</span>
        </button>
      </div>

      {/* Horizontal Phone Strip */}
      <section className="card overflow-hidden">
        <button
          type="button"
          onClick={() => navigate('/devices')}
          className="w-full px-4 py-3 flex items-center justify-between border-b border-slate-100"
        >
          <span className="text-xs font-semibold uppercase tracking-wider text-slate-500">
            Phones
          </span>
          <ChevronRight className="w-4 h-4 text-slate-400" />
        </button>
        {devices.length === 0 ? (
          <div className="p-6 text-center text-sm text-slate-400">No phones paired</div>
        ) : (
          <div className="flex gap-2.5 p-3 overflow-x-auto no-scrollbar">
            {devices.map((d) => {
              const isOn = d.status === 'online';
              const paused = d.config?.paused;
              const BatIcon = d.is_charging ? BatteryCharging : Battery;
              return (
                <button
                  key={d.device_id}
                  type="button"
                  onClick={() => navigate('/devices')}
                  className="shrink-0 w-44 p-3 rounded-xl border border-slate-200 bg-slate-50/50 text-left space-y-2 tap"
                >
                  <div className="flex items-center gap-2">
                    <span
                      className={`w-2 h-2 rounded-full shrink-0 ${
                        paused ? 'bg-amber-500' : isOn ? 'bg-emerald-500' : 'bg-slate-300'
                      }`}
                    />
                    <span className="text-xs font-semibold text-slate-900 truncate flex-1">
                      {d.device_id}
                    </span>
                    {d.is_device_secure && (
                      <Lock className="w-3 h-3 text-amber-500 shrink-0" title="PIN lock set" />
                    )}
                  </div>
                  <div className="flex items-center justify-between text-[11px] text-slate-500">
                    <span className="inline-flex items-center gap-1">
                      <BatIcon className="w-3.5 h-3.5" />
                      {d.battery_level != null ? `${d.battery_level}%` : '—'}
                    </span>
                    <span>{d.sims?.length || 0} SIM</span>
                    <span>{timeAgo(d.last_seen)}</span>
                  </div>
                </button>
              );
            })}
          </div>
        )}
      </section>

      {/* Two-column recent payments + recent USSD */}
      <div className="grid lg:grid-cols-2 gap-3.5">
        <section className="card overflow-hidden">
          <button
            type="button"
            onClick={() => navigate('/payments')}
            className="w-full px-4 py-3 flex items-center justify-between border-b border-slate-100"
          >
            <span className="text-xs font-semibold uppercase tracking-wider text-slate-500">
              Latest Payments
            </span>
            <ChevronRight className="w-4 h-4 text-slate-400" />
          </button>
          {payments.length === 0 ? (
            <div className="p-6 text-center text-sm text-slate-400">No payments yet</div>
          ) : (
            <div className="divide-y divide-slate-100">
              {payments.slice(0, 5).map((p) => (
                <button
                  key={p.internal_id || p.id}
                  type="button"
                  onClick={() => navigate('/payments')}
                  className="w-full px-4 py-2.5 flex items-center justify-between gap-3 text-left hover:bg-slate-50"
                >
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <span className="text-sm font-semibold text-slate-900">
                        {formatAmount(p.amount)}
                      </span>
                      <span className="text-[11px] font-medium uppercase text-slate-400">
                        {p.method}
                      </span>
                    </div>
                    <div className="text-[11px] font-mono text-slate-400 truncate">
                      {p.trx_id || p.sender || '—'}
                    </div>
                  </div>
                  <div className="flex flex-col items-end gap-0.5 shrink-0">
                    <StatusBadge status={p.status} />
                    <span className="text-[10px] text-slate-400">
                      {formatShortTime(p.timestamp)}
                    </span>
                  </div>
                </button>
              ))}
            </div>
          )}
        </section>

        <section className="card overflow-hidden">
          <button
            type="button"
            onClick={() => navigate('/run?tab=feed&feed=ussd')}
            className="w-full px-4 py-3 flex items-center justify-between border-b border-slate-100"
          >
            <div className="flex items-center gap-2">
              <span className="text-xs font-semibold uppercase tracking-wider text-slate-500">
                Latest Runs
              </span>
              {activeCommands.length > 0 && (
                <span className="text-[10px] font-semibold px-1.5 py-0.5 rounded-full bg-blue-50 text-blue-700 border border-blue-200">
                  {activeCommands.length} active
                </span>
              )}
            </div>
            <ChevronRight className="w-4 h-4 text-slate-400" />
          </button>
          {latestRuns.length === 0 ? (
            <div className="p-6 text-center text-sm text-slate-400">No USSD runs yet</div>
          ) : (
            <div className="divide-y divide-slate-100">
              {latestRuns.map((l) => (
                <div key={l.execution_id || l.id} className="px-4 py-2.5 flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <div className="text-xs font-medium text-slate-900 truncate">
                      {l.device_id || '—'}
                    </div>
                    <div className="text-xs text-slate-500 truncate mt-0.5">
                      {l.response || '—'}
                    </div>
                  </div>
                  <div className="flex flex-col items-end gap-0.5 shrink-0">
                    <StatusBadge status={l.status} />
                    <span className="text-[10px] text-slate-400">
                      {formatShortTime(l.timestamp)}
                    </span>
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>
      </div>

      {/* Compact SMS Box Preview (raw server logs moved to deep /logs page) */}
      <section className="card overflow-hidden">
        <button
          type="button"
          onClick={() => navigate('/sms')}
          className="w-full px-4 py-3 flex items-center justify-between border-b border-slate-100"
        >
          <div className="flex items-center gap-2">
            <span className="text-xs font-semibold uppercase tracking-wider text-slate-500">
              SMS Box
            </span>
            {displaySmsCount > 0 && (
              <span className="text-[10px] font-semibold px-1.5 py-0.5 rounded-full bg-slate-100 text-slate-600">
                {displaySmsCount.toLocaleString()}
              </span>
            )}
          </div>
          <ChevronRight className="w-4 h-4 text-slate-400" />
        </button>
        {smsLogs.length === 0 ? (
          <button
            type="button"
            onClick={() => navigate('/sms')}
            className="w-full p-5 text-center text-xs text-slate-400 hover:bg-slate-50"
          >
            No SMS synced yet — open SMS Box to sync from phone
          </button>
        ) : (
          <div className="divide-y divide-slate-100">
            {smsLogs.slice(0, 4).map((s) => (
              <button
                key={s.id}
                type="button"
                onClick={() => navigate('/sms')}
                className="w-full px-4 py-2.5 flex items-start justify-between gap-3 text-left hover:bg-slate-50"
              >
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-1.5">
                    <span className="text-xs font-semibold text-slate-900 truncate">
                      {s.sender || 'Unknown'}
                    </span>
                    {s.is_payment && (
                      <span className="text-[10px] px-1.5 py-0.5 rounded bg-emerald-50 text-emerald-700 font-medium">
                        Pay
                      </span>
                    )}
                    {s.device_id && (
                      <span className="text-[10px] text-slate-400 truncate">
                        · {s.device_id}
                      </span>
                    )}
                  </div>
                  <p className="text-xs text-slate-500 truncate mt-0.5">{s.body || '—'}</p>
                </div>
                <span className="text-[10px] text-slate-400 shrink-0 mt-0.5">
                  {formatShortTime(s.timestamp)}
                </span>
              </button>
            ))}
          </div>
        )}
      </section>

      {/* Subtle error-only deep link to System Logs (never clutters Home when healthy) */}
      {errorHitCount > 0 && (
        <button
          type="button"
          onClick={() => navigate('/logs?tab=hits&scope=errors')}
          className="w-full px-3.5 py-2.5 rounded-xl bg-rose-50/70 border border-rose-200/80 text-rose-700 text-xs font-medium flex items-center justify-between gap-2 hover:bg-rose-50 tap"
        >
          <span className="inline-flex items-center gap-2">
            <AlertCircle className="w-4 h-4 shrink-0" />
            <span>
              {errorHitCount} recent API error{errorHitCount === 1 ? '' : 's'}
            </span>
          </span>
          <span className="inline-flex items-center gap-0.5 font-semibold">
            View Logs
            <ChevronRight className="w-3.5 h-3.5" />
          </span>
        </button>
      )}
    </div>
  );
}
