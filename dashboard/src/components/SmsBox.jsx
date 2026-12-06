import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import {
  MessageSquare,
  Search,
  RefreshCw,
  DownloadCloud,
  Copy,
  Trash2,
  KeyRound,
  Wallet,
  ChevronRight,
  ChevronLeft,
  Smartphone,
  X,
  Users,
  List,
} from 'lucide-react';
import { api } from '../lib/api';
import { formatShortTime, formatTime, timeAgo } from '../lib/format';
import { useStore } from '../store/useStore';
import { Sheet } from './common/Sheet';
import { ConfirmSheet } from './common/ConfirmSheet';

const OTP_REGEX =
  /\b(?:otp|code|pin|verification|verify|passcode|token)[^\d]{0,16}(\d{4,8})\b|\b(\d{4,8})\b(?=\s+(?:is your|is the|verification|otp|code))/i;

function extractOtp(body) {
  if (!body) return null;
  const m = String(body).match(OTP_REGEX);
  return m ? m[1] || m[2] || null : null;
}

function senderInitials(sender) {
  const clean = String(sender || '?').trim();
  if (!clean) return '?';
  const letters = clean.replace(/[^a-zA-Z0-9]/g, '');
  if (/^\d+$/.test(letters)) return letters.slice(-2);
  return letters.slice(0, 2).toUpperCase() || clean.slice(0, 1).toUpperCase();
}

const PAGE_SIZE = 100;

export function SmsBox() {
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();

  const devices = useStore((s) => s.devices);
  const storeSms = useStore((s) => s.smsLogs);
  const storeTotal = useStore((s) => s.smsTotal);
  const syncAll = useStore((s) => s.syncAll);
  const toast = useStore((s) => s.toast);

  const [deviceFilter, setDeviceFilter] = useState(params.get('device') || '');
  const [category, setCategory] = useState('all'); // 'all' | 'payments' | 'otp' | 'general'
  const [viewMode, setViewMode] = useState('messages'); // 'messages' | 'threads'
  const [query, setQuery] = useState('');
  const [debouncedQ, setDebouncedQ] = useState('');

  const [rows, setRows] = useState(storeSms);
  const [total, setTotal] = useState(storeTotal || storeSms.length);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [syncingPhones, setSyncingPhones] = useState(false);

  const [selectedSms, setSelectedSms] = useState(null);
  const [selectedSender, setSelectedSender] = useState(null);
  const [confirmDelete, setConfirmDelete] = useState(null);
  const [deleting, setDeleting] = useState(false);

  const pollTimerRef = useRef(null);
  const hasServerFilter = Boolean(deviceFilter || debouncedQ || category === 'payments' || category === 'general');

  // Keep query debounced for smooth typing
  useEffect(() => {
    const t = setTimeout(() => setDebouncedQ(query.trim()), 250);
    return () => clearTimeout(t);
  }, [query]);

  // Clean up background backfill watcher on unmount
  useEffect(() => () => {
    if (pollTimerRef.current) clearInterval(pollTimerRef.current);
  }, []);

  const fetchSms = useCallback(
    async ({ offset = 0, append = false, silent = false } = {}) => {
      if (append) setLoadingMore(true);
      else if (!silent) setLoading(true);
      try {
        const res = await api.listSms({
          limit: PAGE_SIZE,
          offset,
          device_id: deviceFilter || undefined,
          q: debouncedQ || undefined,
          payment:
            category === 'payments' ? '1' : category === 'general' ? '0' : undefined,
          paged: 1,
        });
        const items = Array.isArray(res?.items)
          ? res.items
          : Array.isArray(res)
          ? res
          : [];
        const cnt = typeof res?.total === 'number' ? res.total : items.length;
        setTotal(cnt);
        setRows((prev) => {
          if (!append) return items;
          const seen = new Set(prev.map((r) => r.id));
          return [...prev, ...items.filter((r) => !seen.has(r.id))];
        });
      } catch (err) {
        if (!silent) toast(err.message || 'Failed to load SMS', 'error');
      } finally {
        setLoading(false);
        setLoadingMore(false);
      }
    },
    [deviceFilter, debouncedQ, category, toast]
  );

  // Initial & filter-driven fetch
  useEffect(() => {
    fetchSms({ offset: 0, append: false, silent: false });
  }, [fetchSms]);

  // Reflect live WS arrivals when viewing unfiltered inbox
  useEffect(() => {
    if (!hasServerFilter && storeSms.length > 0) {
      setRows((prev) => {
        if (prev.length > PAGE_SIZE) {
          const seen = new Set(prev.map((r) => r.id));
          const fresh = storeSms.filter((r) => !seen.has(r.id));
          if (fresh.length === 0) return prev;
          return [...fresh, ...prev].sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0));
        }
        return storeSms;
      });
      if (storeTotal > 0) setTotal(storeTotal);
    }
  }, [storeSms, storeTotal, hasServerFilter]);

  const setDevice = (id) => {
    setDeviceFilter(id);
    setSelectedSender(null);
    const next = new URLSearchParams(params);
    if (id) next.set('device', id);
    else next.delete('device');
    setParams(next, { replace: true });
  };

  const visibleRows = useMemo(() => {
    if (category === 'otp') {
      return rows.filter((r) => Boolean(extractOtp(r.body)));
    }
    return rows;
  }, [rows, category]);

  const threads = useMemo(() => {
    const map = new Map();
    for (const r of visibleRows) {
      const key = `${r.device_id || ''}|${String(r.sender || 'Unknown').toLowerCase()}`;
      const existing = map.get(key);
      if (!existing) {
        map.set(key, {
          key,
          sender: r.sender || 'Unknown',
          device_id: r.device_id || '',
          latest: r,
          messages: [r],
          paymentCount: r.is_payment ? 1 : 0,
          hasOtp: Boolean(extractOtp(r.body)),
        });
      } else {
        existing.messages.push(r);
        if (r.is_payment) existing.paymentCount += 1;
        if (!existing.hasOtp && extractOtp(r.body)) existing.hasOtp = true;
        if ((r.timestamp || 0) > (existing.latest.timestamp || 0)) {
          existing.latest = r;
        }
      }
    }
    return Array.from(map.values()).sort(
      (a, b) => (b.latest.timestamp || 0) - (a.latest.timestamp || 0)
    );
  }, [visibleRows]);

  const activeThread = useMemo(() => {
    if (!selectedSender) return null;
    return threads.find((t) => t.key === selectedSender) || null;
  }, [threads, selectedSender]);

  const copyText = async (text, label = 'Copied') => {
    try {
      await navigator.clipboard.writeText(String(text || ''));
      toast(label, 'success');
    } catch {
      toast('Clipboard unavailable', 'error');
    }
  };

  const triggerSyncAll = async (mode = 'all') => {
    const targets = deviceFilter
      ? devices.filter((d) => d.device_id === deviceFilter)
      : devices.filter((d) => d.status === 'online');
    const fallbackTargets = targets.length > 0 ? targets : devices;
    if (fallbackTargets.length === 0) {
      toast('No phones paired yet', 'error');
      return;
    }

    const action = mode === 'all' ? 'sync_all_sms' : 'sync_sms';
    setSyncingPhones(true);
    let sent = 0;
    try {
      for (const d of fallbackTargets) {
        try {
          await api.deviceAction(d.device_id, action);
          sent += 1;
        } catch {
          // continue other phones
        }
      }
      if (sent === 0) {
        toast('Could not queue SMS sync', 'error');
        setSyncingPhones(false);
        return;
      }
      toast(
        mode === 'all'
          ? `Full SMS sync requested on ${sent} phone${sent > 1 ? 's' : ''}…`
          : `Quick SMS sync requested on ${sent} phone${sent > 1 ? 's' : ''}…`,
        'success'
      );

      // Refresh periodically while batches stream in from the phone
      if (pollTimerRef.current) clearInterval(pollTimerRef.current);
      let ticks = 0;
      pollTimerRef.current = setInterval(async () => {
        ticks += 1;
        await fetchSms({ offset: 0, append: false, silent: true });
        if (ticks >= 8) {
          clearInterval(pollTimerRef.current);
          pollTimerRef.current = null;
          setSyncingPhones(false);
          syncAll(true);
        }
      }, 3000);
    } catch (err) {
      setSyncingPhones(false);
      toast(err.message || 'Sync failed', 'error');
    }
  };

  const handleDeleteSms = async (sms) => {
    if (!sms || deleting) return;
    setDeleting(true);
    try {
      await api.deleteSms(sms.id);
      setRows((prev) => prev.filter((r) => r.id !== sms.id));
      setTotal((t) => Math.max(0, t - 1));
      if (selectedSms?.id === sms.id) setSelectedSms(null);
      setConfirmDelete(null);
      toast('SMS deleted', 'success');
    } catch (err) {
      toast(err.message || 'Delete failed', 'error');
    } finally {
      setDeleting(false);
    }
  };

  const onlineCount = devices.filter((d) => d.status === 'online').length;
  const canLoadMore = rows.length < total;

  return (
    <div className="space-y-3.5">
      {/* Header + Sync All Bar */}
      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <div className="flex items-center gap-2.5">
          <span className="w-9 h-9 rounded-xl bg-slate-900 text-white flex items-center justify-center shrink-0">
            <MessageSquare className="w-4 h-4" />
          </span>
          <div>
            <h1 className="text-[15px] font-bold text-slate-900 leading-tight">SMS Box</h1>
            <p className="text-[11px] text-slate-500">
              {total.toLocaleString()} synced
              {deviceFilter ? ` · ${deviceFilter}` : ` · ${onlineCount}/${devices.length} online`}
            </p>
          </div>
        </div>

        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={() => triggerSyncAll('all')}
            disabled={syncingPhones || devices.length === 0}
            className="h-9 px-3 rounded-xl bg-slate-900 text-white text-xs font-semibold inline-flex items-center gap-1.5 disabled:opacity-50 tap"
          >
            <DownloadCloud className={`w-3.5 h-3.5 ${syncingPhones ? 'animate-pulse' : ''}`} />
            <span>{syncingPhones ? 'Syncing…' : 'Sync All SMS'}</span>
          </button>
          <button
            type="button"
            onClick={() => fetchSms({ offset: 0, append: false, silent: false })}
            disabled={loading}
            title="Refresh inbox"
            className="h-9 w-9 rounded-xl bg-white border border-slate-200 text-slate-600 flex items-center justify-center hover:bg-slate-50 tap"
          >
            <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} />
          </button>
        </div>
      </div>

      {/* Phone selector pills (when > 0 phones) */}
      {devices.length > 0 && (
        <div className="flex gap-1.5 overflow-x-auto no-scrollbar">
          <button
            type="button"
            onClick={() => setDevice('')}
            className={`h-8 px-3 rounded-full text-xs font-medium inline-flex items-center gap-1.5 border shrink-0 tap ${
              !deviceFilter
                ? 'bg-slate-900 text-white border-slate-900'
                : 'bg-white text-slate-600 border-slate-200'
            }`}
          >
            <Smartphone className="w-3.5 h-3.5" />
            <span>All Phones</span>
          </button>
          {devices.map((d) => {
            const active = deviceFilter === d.device_id;
            const online = d.status === 'online';
            return (
              <button
                key={d.device_id}
                type="button"
                onClick={() => setDevice(d.device_id)}
                className={`h-8 px-3 rounded-full text-xs font-medium inline-flex items-center gap-1.5 border shrink-0 tap ${
                  active
                    ? 'bg-slate-900 text-white border-slate-900'
                    : 'bg-white text-slate-600 border-slate-200'
                }`}
              >
                <span
                  className={`w-1.5 h-1.5 rounded-full ${
                    online ? 'bg-emerald-500' : 'bg-slate-300'
                  }`}
                />
                <span>{d.device_id}</span>
              </button>
            );
          })}
        </div>
      )}

      {/* Search + View mode toggle */}
      <div className="flex items-center gap-2">
        <div className="relative flex-1 min-w-0">
          <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
          <input
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search sender, OTP, amount, text…"
            className="w-full h-10 pl-9 pr-8 rounded-xl bg-white border border-slate-200 text-sm text-slate-900 placeholder:text-slate-400 focus:outline-none focus:border-slate-400"
          />
          {query && (
            <button
              type="button"
              onClick={() => setQuery('')}
              aria-label="Clear search"
              className="absolute right-2 top-1/2 -translate-y-1/2 w-6 h-6 rounded-full flex items-center justify-center text-slate-400 hover:bg-slate-100"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          )}
        </div>

        <div className="flex bg-white border border-slate-200 p-0.5 rounded-xl shrink-0">
          <button
            type="button"
            onClick={() => {
              setViewMode('messages');
              setSelectedSender(null);
            }}
            title="All messages"
            className={`h-9 px-2.5 rounded-lg text-xs font-medium inline-flex items-center gap-1 tap ${
              viewMode === 'messages' ? 'bg-slate-900 text-white' : 'text-slate-500'
            }`}
          >
            <List className="w-3.5 h-3.5" />
            <span className="hidden sm:inline">Inbox</span>
          </button>
          <button
            type="button"
            onClick={() => setViewMode('threads')}
            title="Group by sender"
            className={`h-9 px-2.5 rounded-lg text-xs font-medium inline-flex items-center gap-1 tap ${
              viewMode === 'threads' ? 'bg-slate-900 text-white' : 'text-slate-500'
            }`}
          >
            <Users className="w-3.5 h-3.5" />
            <span className="hidden sm:inline">Senders</span>
          </button>
        </div>
      </div>

      {/* Category filter pills */}
      <div className="flex items-center gap-1.5 overflow-x-auto no-scrollbar">
        {[
          ['all', 'All'],
          ['payments', 'Payments'],
          ['otp', 'OTP / Codes'],
          ['general', 'General'],
        ].map(([id, label]) => (
          <button
            key={id}
            type="button"
            onClick={() => setCategory(id)}
            className={`h-7 px-3 rounded-full text-[11px] font-medium border shrink-0 tap ${
              category === id
                ? 'bg-slate-800 text-white border-slate-800'
                : 'bg-white text-slate-500 border-slate-200'
            }`}
          >
            {label}
          </button>
        ))}
      </div>

      {/* Active Sender Conversation Drilldown */}
      {viewMode === 'threads' && activeThread ? (
        <div className="card overflow-hidden">
          <div className="px-3.5 py-2.5 border-b border-slate-100 flex items-center justify-between gap-2 bg-slate-50/70">
            <button
              type="button"
              onClick={() => setSelectedSender(null)}
              className="inline-flex items-center gap-1 text-xs font-semibold text-slate-700 hover:text-slate-900 tap"
            >
              <ChevronLeft className="w-4 h-4" />
              <span>Senders</span>
            </button>
            <div className="min-w-0 text-center flex-1">
              <div className="text-xs font-bold text-slate-900 truncate">
                {activeThread.sender}
              </div>
              <div className="text-[10px] text-slate-400">
                {activeThread.messages.length} message{activeThread.messages.length === 1 ? '' : 's'}
                {activeThread.device_id ? ` · ${activeThread.device_id}` : ''}
              </div>
            </div>
            <div className="w-14" />
          </div>
          <div className="p-3.5 space-y-2.5 max-h-[65dvh] overflow-y-auto bg-[#f8fafc]">
            {activeThread.messages
              .slice()
              .sort((a, b) => (a.timestamp || 0) - (b.timestamp || 0))
              .map((m) => {
                const otp = extractOtp(m.body);
                return (
                  <div
                    key={m.id}
                    onClick={() => setSelectedSms(m)}
                    className="max-w-xl bg-white border border-slate-200 rounded-2xl rounded-tl-md p-3 space-y-1.5 cursor-pointer hover:border-slate-300"
                  >
                    <p className="text-[13px] text-slate-800 whitespace-pre-wrap break-words leading-relaxed">
                      {m.body}
                    </p>
                    <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
                      <div className="flex items-center gap-1.5">
                        {m.is_payment && (
                          <span className="text-[10px] px-1.5 py-0.5 rounded bg-emerald-50 text-emerald-700 font-semibold border border-emerald-200">
                            Pay
                          </span>
                        )}
                        {m.sim_slot != null && (
                          <span className="text-[10px] px-1.5 py-0.5 rounded bg-slate-100 text-slate-500 font-medium">
                            SIM {Number(m.sim_slot) + 1}
                          </span>
                        )}
                        {otp && (
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              copyText(otp, `OTP ${otp} copied`);
                            }}
                            className="text-[10px] px-2 py-0.5 rounded-full bg-blue-50 text-blue-700 border border-blue-200 font-mono font-semibold inline-flex items-center gap-1"
                          >
                            <KeyRound className="w-2.5 h-2.5" />
                            {otp}
                          </button>
                        )}
                      </div>
                      <span className="text-[10px] text-slate-400">
                        {formatTime(m.timestamp)}
                      </span>
                    </div>
                  </div>
                );
              })}
          </div>
        </div>
      ) : (
        /* Messages or Threads List */
        <div className="card divide-y divide-slate-100 overflow-hidden">
          {loading && visibleRows.length === 0 ? (
            <div className="p-10 text-center text-sm text-slate-400">Loading SMS inbox…</div>
          ) : visibleRows.length === 0 ? (
            <div className="p-10 text-center space-y-2.5">
              <div className="w-11 h-11 rounded-2xl bg-slate-100 text-slate-400 flex items-center justify-center mx-auto">
                <MessageSquare className="w-5 h-5" />
              </div>
              <div className="text-sm font-medium text-slate-700">
                {debouncedQ || category !== 'all' || deviceFilter
                  ? 'No matching SMS found'
                  : 'SMS inbox is empty'}
              </div>
              <p className="text-xs text-slate-400 max-w-xs mx-auto">
                {debouncedQ || category !== 'all'
                  ? 'Try clearing your search or filter.'
                  : 'Tap "Sync All SMS" above to pull all messages from your paired phone.'}
              </p>
              {!debouncedQ && category === 'all' && devices.length > 0 && (
                <button
                  type="button"
                  onClick={() => triggerSyncAll('all')}
                  disabled={syncingPhones}
                  className="mt-1 h-9 px-4 rounded-xl bg-slate-900 text-white text-xs font-semibold inline-flex items-center gap-1.5 tap"
                >
                  <DownloadCloud className="w-3.5 h-3.5" />
                  <span>Sync All SMS</span>
                </button>
              )}
            </div>
          ) : viewMode === 'threads' ? (
            threads.map((th) => (
              <button
                key={th.key}
                type="button"
                onClick={() => setSelectedSender(th.key)}
                className="w-full px-4 py-3 flex items-center gap-3 text-left hover:bg-slate-50 tap"
              >
                <span
                  className={`w-10 h-10 rounded-full text-xs font-bold flex items-center justify-center shrink-0 ${
                    th.paymentCount > 0
                      ? 'bg-emerald-50 text-emerald-700 border border-emerald-200'
                      : 'bg-slate-100 text-slate-700'
                  }`}
                >
                  {senderInitials(th.sender)}
                </span>
                <div className="min-w-0 flex-1">
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-1.5 min-w-0">
                      <span className="text-sm font-semibold text-slate-900 truncate">
                        {th.sender}
                      </span>
                      <span className="text-[10px] px-1.5 py-0.5 rounded-full bg-slate-100 text-slate-600 font-semibold">
                        {th.messages.length}
                      </span>
                      {th.paymentCount > 0 && (
                        <span className="text-[10px] px-1.5 py-0.5 rounded bg-emerald-50 text-emerald-700 font-medium">
                          Pay
                        </span>
                      )}
                    </div>
                    <span className="text-[10px] text-slate-400 shrink-0">
                      {timeAgo(th.latest.timestamp)}
                    </span>
                  </div>
                  <p className="text-xs text-slate-500 truncate mt-0.5">{th.latest.body}</p>
                </div>
                <ChevronRight className="w-4 h-4 text-slate-300 shrink-0" />
              </button>
            ))
          ) : (
            visibleRows.map((s) => {
              const otp = extractOtp(s.body);
              return (
                <div
                  key={s.id}
                  onClick={() => setSelectedSms(s)}
                  className="px-4 py-3 flex items-start gap-3 hover:bg-slate-50 cursor-pointer"
                >
                  <span
                    className={`w-9 h-9 rounded-full text-[11px] font-bold flex items-center justify-center shrink-0 mt-0.5 ${
                      s.is_payment
                        ? 'bg-emerald-50 text-emerald-700 border border-emerald-200'
                        : otp
                        ? 'bg-blue-50 text-blue-700 border border-blue-200'
                        : 'bg-slate-100 text-slate-600'
                    }`}
                  >
                    {senderInitials(s.sender)}
                  </span>
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-1.5 min-w-0 flex-wrap">
                        <span className="text-[13px] font-semibold text-slate-900 truncate">
                          {s.sender || 'Unknown'}
                        </span>
                        {s.is_payment && (
                          <span className="text-[10px] px-1.5 py-0.5 rounded bg-emerald-50 text-emerald-700 font-semibold">
                            Pay
                          </span>
                        )}
                        {s.sim_slot != null && (
                          <span className="text-[10px] px-1.5 py-0.5 rounded bg-slate-100 text-slate-500 font-medium">
                            SIM {Number(s.sim_slot) + 1}
                          </span>
                        )}
                        {!deviceFilter && s.device_id && (
                          <span className="text-[10px] text-slate-400 truncate max-w-[110px]">
                            {s.device_id}
                          </span>
                        )}
                      </div>
                      <span className="text-[10px] text-slate-400 shrink-0">
                        {formatShortTime(s.timestamp)}
                      </span>
                    </div>
                    <p className="text-xs text-slate-600 line-clamp-3 whitespace-pre-wrap break-words leading-relaxed">
                      {s.body}
                    </p>
                    {otp && (
                      <div className="pt-0.5">
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            copyText(otp, `OTP ${otp} copied`);
                          }}
                          className="h-6 px-2 rounded-full bg-blue-50 text-blue-700 border border-blue-200 text-[11px] font-mono font-semibold inline-flex items-center gap-1 hover:bg-blue-100 tap"
                        >
                          <KeyRound className="w-3 h-3" />
                          <span>Copy {otp}</span>
                        </button>
                      </div>
                    )}
                  </div>
                </div>
              );
            })
          )}
        </div>
      )}

      {/* Load More pagination */}
      {canLoadMore && !(viewMode === 'threads' && activeThread) && (
        <button
          type="button"
          onClick={() => fetchSms({ offset: rows.length, append: true, silent: true })}
          disabled={loadingMore}
          className="w-full h-10 rounded-xl bg-white border border-slate-200 text-xs font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-50 tap"
        >
          {loadingMore
            ? 'Loading more…'
            : `Load more (${(total - rows.length).toLocaleString()} remaining)`}
        </button>
      )}

      {/* Message Detail Sheet */}
      <Sheet
        open={Boolean(selectedSms)}
        onClose={() => setSelectedSms(null)}
        title={selectedSms?.sender || 'SMS'}
        icon={MessageSquare}
      >
        {selectedSms && (() => {
          const otp = extractOtp(selectedSms.body);
          return (
            <div className="space-y-4">
              <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-slate-500">
                <span className="px-2 py-0.5 rounded-full bg-slate-100 text-slate-700 font-medium">
                  {selectedSms.device_id || 'Unknown phone'}
                </span>
                {selectedSms.sim_slot != null && (
                  <span className="px-2 py-0.5 rounded-full bg-slate-100 text-slate-600 font-medium">
                    SIM {Number(selectedSms.sim_slot) + 1}
                  </span>
                )}
                {selectedSms.is_payment && (
                  <span className="px-2 py-0.5 rounded-full bg-emerald-50 text-emerald-700 border border-emerald-200 font-semibold">
                    Payment SMS
                  </span>
                )}
                <span className="ml-auto text-slate-400">
                  {formatTime(selectedSms.timestamp)}
                </span>
              </div>

              <div className="p-3.5 rounded-xl bg-slate-50 border border-slate-200 text-sm text-slate-800 whitespace-pre-wrap break-words leading-relaxed select-text">
                {selectedSms.body}
              </div>

              <div className="flex flex-wrap gap-2">
                {otp && (
                  <button
                    type="button"
                    onClick={() => copyText(otp, `OTP ${otp} copied`)}
                    className="flex-1 min-w-[120px] h-10 px-3 rounded-xl bg-blue-600 text-white text-xs font-semibold inline-flex items-center justify-center gap-1.5 tap"
                  >
                    <KeyRound className="w-3.5 h-3.5" />
                    <span>Copy OTP {otp}</span>
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => copyText(selectedSms.body, 'Message copied')}
                  className="flex-1 min-w-[120px] h-10 px-3 rounded-xl bg-slate-900 text-white text-xs font-semibold inline-flex items-center justify-center gap-1.5 tap"
                >
                  <Copy className="w-3.5 h-3.5" />
                  <span>Copy Text</span>
                </button>
              </div>

              <div className="flex items-center justify-between gap-2 pt-1 border-t border-slate-100">
                {selectedSms.is_payment ? (
                  <button
                    type="button"
                    onClick={() => {
                      setSelectedSms(null);
                      navigate('/payments');
                    }}
                    className="h-9 px-3 rounded-lg text-xs font-semibold text-emerald-700 hover:bg-emerald-50 inline-flex items-center gap-1.5"
                  >
                    <Wallet className="w-3.5 h-3.5" />
                    <span>View in Payments</span>
                  </button>
                ) : (
                  <span />
                )}
                <button
                  type="button"
                  onClick={() => setConfirmDelete(selectedSms)}
                  className="h-9 px-3 rounded-lg text-xs font-semibold text-rose-600 hover:bg-rose-50 inline-flex items-center gap-1.5"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                  <span>Delete</span>
                </button>
              </div>
            </div>
          );
        })()}
      </Sheet>

      <ConfirmSheet
        open={Boolean(confirmDelete)}
        onClose={() => setConfirmDelete(null)}
        title="Delete SMS?"
        message={`Remove this message from ${confirmDelete?.sender || 'sender'} from the server inbox? (It stays on the physical phone.)`}
        confirmLabel={deleting ? 'Deleting…' : 'Delete'}
        danger
        onConfirm={() => handleDeleteSms(confirmDelete)}
      />
    </div>
  );
}
