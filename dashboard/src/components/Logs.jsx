import { useEffect, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import {
  ArrowLeft,
  Radio,
  FileText,
  ScrollText,
  RefreshCw,
  Search,
  Copy,
  X,
} from 'lucide-react';
import { api } from '../lib/api';
import { formatTime } from '../lib/format';
import { useStore } from '../store/useStore';

export function Logs() {
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const initialTab = ['hits', 'device', 'audit'].includes(params.get('tab'))
    ? params.get('tab')
    : 'hits';

  const [tab, setTab] = useState(initialTab);
  const [hitFilter, setHitFilter] = useState(
    ['all', 'device', 'errors'].includes(params.get('scope')) ? params.get('scope') : 'all'
  );
  const [deviceFilter, setDeviceFilter] = useState('');
  const [query, setQuery] = useState('');

  const devices = useStore((s) => s.devices);
  const auditLogs = useStore((s) => s.auditLogs);
  const deviceLogs = useStore((s) => s.deviceLogs);
  const syncing = useStore((s) => s.syncing);
  const syncAll = useStore((s) => s.syncAll);
  const toast = useStore((s) => s.toast);

  const [fullAudit, setFullAudit] = useState([]);
  const [auditLoading, setAuditLoading] = useState(false);

  const switchTab = (next) => {
    setTab(next);
    setParams({ tab: next }, { replace: true });
  };

  const loadAudit = async () => {
    setAuditLoading(true);
    try {
      const rows = await api.getAuditLogs(200);
      setFullAudit(Array.isArray(rows) ? rows : []);
    } catch {
      setFullAudit([]);
    } finally {
      setAuditLoading(false);
    }
  };

  useEffect(() => {
    if (tab === 'audit') loadAudit();
  }, [tab]);

  const q = query.trim().toLowerCase();

  const httpHits = auditLogs.filter((r) => r.action === 'http.hit' || r.action === 'http.error');
  const visibleHits = httpHits.filter((r) => {
    if (hitFilter === 'errors' && r.action !== 'http.error') return false;
    if (hitFilter === 'device') {
      const t = String(r.target || '');
      const isDev =
        r.role === 'device' ||
        t.includes('/api/device/') ||
        t.includes('/api/ussd/pending') ||
        t.includes('/api/ussd/response');
      if (!isDev) return false;
    }
    if (q) {
      return (
        String(r.target || '').toLowerCase().includes(q) ||
        String(r.actor || '').toLowerCase().includes(q) ||
        String(r.detail || '').toLowerCase().includes(q) ||
        String(r.ip || '').toLowerCase().includes(q)
      );
    }
    return true;
  });

  const visibleDeviceLogs = deviceLogs.filter((l) => {
    if (deviceFilter && l.device_id !== deviceFilter) return false;
    if (q) {
      return (
        String(l.device_id || '').toLowerCase().includes(q) ||
        String(l.message || '').toLowerCase().includes(q)
      );
    }
    return true;
  });

  const auditSource = fullAudit.length > 0 ? fullAudit : auditLogs;
  const visibleAudit = auditSource
    .filter((a) => a.action !== 'http.hit')
    .filter((a) => {
      if (!q) return true;
      return (
        String(a.action || '').toLowerCase().includes(q) ||
        String(a.target || '').toLowerCase().includes(q) ||
        String(a.actor || '').toLowerCase().includes(q) ||
        String(a.detail || '').toLowerCase().includes(q)
      );
    });

  const copyVisible = async () => {
    const text =
      tab === 'hits'
        ? visibleHits
            .slice(0, 100)
            .map((h) => `${formatTime(h.timestamp)} ${h.target} · ${h.actor || 'anon'} · ${h.detail || ''}`)
            .join('\n')
        : tab === 'device'
        ? visibleDeviceLogs
            .slice(0, 100)
            .map((l) => `${formatTime(l.timestamp)} [${l.device_id}] ${l.message}`)
            .join('\n')
        : visibleAudit
            .slice(0, 100)
            .map((a) => `${formatTime(a.timestamp)} ${a.action} ${a.target || ''} · ${a.actor || ''} · ${a.detail || ''}`)
            .join('\n');
    try {
      await navigator.clipboard.writeText(text || '');
      toast('Logs copied', 'success');
    } catch {
      toast('Clipboard unavailable', 'error');
    }
  };

  return (
    <div className="space-y-3.5">
      {/* Header */}
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => navigate('/setup')}
            aria-label="Back to Setup"
            className="w-9 h-9 rounded-xl bg-white border border-slate-200 text-slate-600 flex items-center justify-center hover:bg-slate-50 tap"
          >
            <ArrowLeft className="w-4 h-4" />
          </button>
          <div>
            <h1 className="text-[15px] font-bold text-slate-900 leading-tight">
              System Logs
            </h1>
            <p className="text-[11px] text-slate-500">
              HTTP hits, remote phone debug logs &amp; audit trail
            </p>
          </div>
        </div>
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={copyVisible}
            title="Copy visible logs"
            className="h-9 px-2.5 rounded-xl bg-white border border-slate-200 text-slate-600 text-xs font-medium inline-flex items-center gap-1 hover:bg-slate-50 tap"
          >
            <Copy className="w-3.5 h-3.5" />
            <span className="hidden sm:inline">Copy</span>
          </button>
          <button
            type="button"
            onClick={() => (tab === 'audit' ? loadAudit() : syncAll(false))}
            title="Refresh logs"
            className="w-9 h-9 rounded-xl bg-white border border-slate-200 text-slate-600 flex items-center justify-center hover:bg-slate-50 tap"
          >
            <RefreshCw className={`w-4 h-4 ${syncing || auditLoading ? 'animate-spin' : ''}`} />
          </button>
        </div>
      </div>

      {/* Tabs */}
      <div className="grid grid-cols-3 gap-1 bg-white border border-slate-200 p-1 rounded-xl">
        {[
          ['hits', 'Server Hits', Radio, httpHits.length],
          ['device', 'Device', FileText, deviceLogs.length],
          ['audit', 'Audit', ScrollText, visibleAudit.length],
        ].map(([id, label, Icon, count]) => (
          <button
            key={id}
            type="button"
            onClick={() => switchTab(id)}
            className={`h-8 px-2 rounded-lg text-xs font-semibold inline-flex items-center justify-center gap-1.5 tap ${
              tab === id ? 'bg-slate-900 text-white' : 'text-slate-500'
            }`}
          >
            <Icon className="w-3.5 h-3.5 shrink-0" />
            <span className="truncate">{label}</span>
            <span className="text-[10px] opacity-70">{count}</span>
          </button>
        ))}
      </div>

      {/* Search + sub-filters */}
      <div className="flex flex-wrap items-center gap-2">
        <div className="relative flex-1 min-w-[180px]">
          <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
          <input
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Filter logs…"
            className="w-full h-9 pl-9 pr-8 rounded-xl bg-white border border-slate-200 text-xs text-slate-900 placeholder:text-slate-400 focus:outline-none focus:border-slate-400"
          />
          {query && (
            <button
              type="button"
              onClick={() => setQuery('')}
              className="absolute right-2 top-1/2 -translate-y-1/2 w-5 h-5 rounded-full flex items-center justify-center text-slate-400 hover:bg-slate-100"
            >
              <X className="w-3 h-3" />
            </button>
          )}
        </div>

        {tab === 'hits' && (
          <div className="flex items-center gap-1">
            {[
              ['all', 'All'],
              ['device', 'Phone hits'],
              ['errors', 'Errors'],
            ].map(([id, label]) => (
              <button
                key={id}
                type="button"
                onClick={() => setHitFilter(id)}
                className={`h-8 px-2.5 rounded-full text-[11px] font-medium border tap ${
                  hitFilter === id
                    ? 'bg-slate-800 text-white border-slate-800'
                    : 'bg-white text-slate-500 border-slate-200'
                }`}
              >
                {label}
              </button>
            ))}
          </div>
        )}

        {tab === 'device' && devices.length > 0 && (
          <select
            value={deviceFilter}
            onChange={(e) => setDeviceFilter(e.target.value)}
            className="h-9 px-2.5 rounded-xl bg-white border border-slate-200 text-xs text-slate-700"
          >
            <option value="">All phones</option>
            {devices.map((d) => (
              <option key={d.device_id} value={d.device_id}>
                {d.device_id}
              </option>
            ))}
          </select>
        )}
      </div>

      {/* Log Output Card */}
      <div className="card divide-y divide-slate-100 overflow-hidden">
        {tab === 'hits' &&
          (visibleHits.length === 0 ? (
            <div className="p-8 text-center space-y-1">
              <div className="text-sm text-slate-400">No server hits recorded yet</div>
              <p className="text-[11px] text-slate-400">
                Phone heartbeats, auth rejections (401/403/503), SMS uploads, and API calls appear here automatically.
              </p>
            </div>
          ) : (
            visibleHits.slice(0, 150).map((h) => {
              const statusNum = parseInt(String(h.detail || ''), 10) || 0;
              const isErr = h.action === 'http.error' || statusNum >= 400;
              const badgeCls =
                statusNum >= 500
                  ? 'bg-rose-50 text-rose-700 border-rose-200'
                  : statusNum >= 400 || isErr
                  ? 'bg-amber-50 text-amber-800 border-amber-200'
                  : 'bg-emerald-50 text-emerald-700 border-emerald-200';
              return (
                <div key={h.id} className="px-4 py-2.5 space-y-1">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-mono font-semibold text-slate-900 truncate">
                      {h.target || '—'}
                    </span>
                    <div className="flex items-center gap-1.5 shrink-0">
                      <span
                        className={`text-[10px] font-mono font-semibold px-1.5 py-0.5 rounded border ${badgeCls}`}
                      >
                        {statusNum || (isErr ? 'ERR' : 'OK')}
                      </span>
                      <span className="text-[10px] text-slate-400">
                        {formatTime(h.timestamp)}
                      </span>
                    </div>
                  </div>
                  <div className="flex items-center justify-between gap-2 text-[11px] font-mono text-slate-500">
                    <span className="truncate">
                      {h.actor || 'anon'} · {h.detail || ''}
                    </span>
                    {h.ip && <span className="text-[10px] text-slate-400 shrink-0">{h.ip}</span>}
                  </div>
                </div>
              );
            })
          ))}

        {tab === 'device' &&
          (visibleDeviceLogs.length === 0 ? (
            <div className="p-8 text-center space-y-1">
              <div className="text-sm text-slate-400">No device debug logs yet</div>
              <p className="text-[11px] text-slate-400">
                Enable &ldquo;Remote debug logs&rdquo; inside a phone&apos;s Config sheet or Android Setup to forward live log lines.
              </p>
            </div>
          ) : (
            visibleDeviceLogs.slice(0, 150).map((l) => (
              <div key={l.id} className="px-4 py-2 flex items-start justify-between gap-2 text-xs">
                <div className="font-mono text-slate-700 break-words flex-1">
                  <span className="text-slate-400 mr-1.5">[{l.device_id}]</span>
                  {l.message}
                </div>
                <span className="text-[10px] text-slate-400 shrink-0">
                  {formatTime(l.timestamp)}
                </span>
              </div>
            ))
          ))}

        {tab === 'audit' &&
          (auditLoading && visibleAudit.length === 0 ? (
            <div className="p-8 text-center text-sm text-slate-400">Loading audit log…</div>
          ) : visibleAudit.length === 0 ? (
            <div className="p-8 text-center text-sm text-slate-400">No audit events found</div>
          ) : (
            visibleAudit.slice(0, 150).map((a) => (
              <div key={a.id} className="px-4 py-2.5 space-y-0.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-mono font-semibold text-slate-900 truncate">
                    {a.action}
                    {a.target ? ` · ${a.target}` : ''}
                  </span>
                  <span className="text-[10px] text-slate-400 shrink-0">
                    {formatTime(a.timestamp)}
                  </span>
                </div>
                <div className="text-[11px] text-slate-500 font-mono truncate">
                  {a.actor || 'system'}
                  {a.detail ? ` · ${a.detail}` : ''}
                  {a.ip ? ` · ${a.ip}` : ''}
                </div>
              </div>
            ))
          ))}
      </div>
    </div>
  );
}
