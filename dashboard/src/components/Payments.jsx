import { useEffect, useMemo, useState } from 'react';
import {
  Search,
  ShieldCheck,
  Download,
  Copy,
  Wallet,
  CheckCircle2,
  AlertCircle,
  RefreshCw,
} from 'lucide-react';
import { api } from '../lib/api';
import { exportPaymentsCsv, formatAmount, formatShortTime, formatTime } from '../lib/format';
import { useStore } from '../store/useStore';
import { StatusBadge } from './common/StatusBadge';
import { Sheet } from './common/Sheet';

const FILTERS = ['ALL', 'UNUSED', 'CLAIMED', 'RECORDED', 'VOID', 'REFUNDED', 'EXPIRED'];
const MANUAL_STATUSES = ['UNUSED', 'CLAIMED', 'VOID', 'REFUNDED'];
const PAGE_SIZE = 50;

export function Payments() {
  const storePayments = useStore((s) => s.payments);
  const methods = useStore((s) => s.methods);
  const syncAll = useStore((s) => s.syncAll);
  const toast = useStore((s) => s.toast);

  const [filter, setFilter] = useState('ALL');
  const [methodFilter, setMethodFilter] = useState('all');
  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState(null);
  const [noteDraft, setNoteDraft] = useState('');
  const [updatingStatus, setUpdatingStatus] = useState(false);
  const [retryingHook, setRetryingHook] = useState(false);

  // Server pagination support beyond initial /api/sync slice (M12)
  const [extraRows, setExtraRows] = useState([]);
  const [loadingMore, setLoadingMore] = useState(false);
  const [hasMore, setHasMore] = useState(true);

  const [verifyOpen, setVerifyOpen] = useState(false);
  const [trxId, setTrxId] = useState('');
  const [suffix, setSuffix] = useState('');
  const [vMethod, setVMethod] = useState('');
  const [orderId, setOrderId] = useState('');
  const [exactAmount, setExactAmount] = useState(false);
  const [amount, setAmount] = useState('');
  const [verifying, setVerifying] = useState(false);
  const [verifyResult, setVerifyResult] = useState(null);

  useEffect(() => {
    setExtraRows([]);
    setHasMore(storePayments.length >= PAGE_SIZE);
  }, [filter, methodFilter, query, storePayments.length]);

  const combined = useMemo(() => {
    const map = new Map();
    for (const p of storePayments) map.set(p.internal_id || p.id, p);
    for (const p of extraRows) {
      const k = p.internal_id || p.id;
      if (!map.has(k)) map.set(k, p);
    }
    return Array.from(map.values()).sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0));
  }, [storePayments, extraRows]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return combined.filter((p) => {
      if (filter !== 'ALL' && p.status !== filter) return false;
      if (methodFilter !== 'all' && String(p.method || '').toLowerCase() !== methodFilter) {
        return false;
      }
      if (!q) return true;
      return (
        String(p.trx_id || '').toLowerCase().includes(q) ||
        String(p.sender || '').toLowerCase().includes(q) ||
        String(p.sms_sender || '').toLowerCase().includes(q) ||
        String(p.method || '').toLowerCase().includes(q) ||
        String(p.amount || '').toLowerCase().includes(q) ||
        String(p.claimed_reference || '').toLowerCase().includes(q) ||
        String(p.device_id || '').toLowerCase().includes(q)
      );
    });
  }, [combined, filter, methodFilter, query]);

  const loadMore = async () => {
    if (loadingMore) return;
    setLoadingMore(true);
    try {
      const rows = await api.listPayments({
        status: filter,
        method: methodFilter,
        q: query.trim() || undefined,
        limit: PAGE_SIZE,
        offset: filtered.length,
      });
      if (Array.isArray(rows) && rows.length > 0) {
        setExtraRows((prev) => [...prev, ...rows]);
        setHasMore(rows.length >= PAGE_SIZE);
      } else {
        setHasMore(false);
        toast('All matching payments loaded', 'info');
      }
    } catch (err) {
      toast(err.message || 'Load failed', 'error');
    } finally {
      setLoadingMore(false);
    }
  };

  const handleExportCsv = async () => {
    try {
      await api.downloadPaymentsCsv({
        status: filter,
        method: methodFilter,
        q: query.trim() || undefined,
      });
    } catch {
      // Fallback to client-side formula-escaped CSV
      exportPaymentsCsv(filtered);
    }
  };

  const openDetails = (p) => {
    setSelected(p);
    setNoteDraft(p.note || '');
  };

  const applyManualStatus = async (nextStatus) => {
    if (!selected || updatingStatus) return;
    setUpdatingStatus(true);
    try {
      const id = selected.internal_id || selected.id;
      const res = await api.updatePaymentStatus(id, nextStatus, noteDraft);
      if (res?.payment) setSelected(res.payment);
      toast(`Marked ${nextStatus}`, 'success');
      syncAll(true);
    } catch (err) {
      toast(err.message || 'Status update failed', 'error');
    } finally {
      setUpdatingStatus(false);
    }
  };

  const retryWebhook = async () => {
    if (!selected || retryingHook) return;
    setRetryingHook(true);
    try {
      const id = selected.internal_id || selected.id;
      const res = await api.retryPaymentWebhook(id);
      toast(res?.delivered ? 'Webhook delivered' : res?.message || 'Webhook queued', 'success');
      syncAll(true);
    } catch (err) {
      toast(err.message || 'Webhook retry unsupported or failed', 'error');
    } finally {
      setRetryingHook(false);
    }
  };

  const submitVerify = async (e) => {
    e.preventDefault();
    if (verifying) return;
    setVerifyResult(null);
    setVerifying(true);
    try {
      const res = await api.verifyPayment({
        trx_id: trxId.trim() || undefined,
        sender_suffix: suffix.trim() || undefined,
        method: vMethod || undefined,
        order_id: orderId.trim() || undefined,
        exact_amount: exactAmount,
        amount: amount.trim(),
      });
      const overStr =
        res.overpaid_minor > 0 ? ` (+${(res.overpaid_minor / 100).toFixed(2)} overpaid)` : '';
      const replayStr = res.replayed ? ' · replayed by order_id' : '';
      setVerifyResult({
        ok: true,
        message: `Claimed ${res.payment.amount}${overStr}${replayStr}`,
        payment: res.payment,
      });
      toast(res.replayed ? 'Replayed existing claim' : 'Payment claimed', 'success');
      syncAll(true);
    } catch (err) {
      setVerifyResult({ ok: false, code: err.code, message: err.message });
    } finally {
      setVerifying(false);
    }
  };

  const copyText = async (txt) => {
    try {
      await navigator.clipboard.writeText(txt);
      toast('Copied', 'success');
    } catch {
      // ignore
    }
  };

  return (
    <div className="space-y-3.5">
      <div className="flex items-center justify-between gap-2">
        <h1 className="text-lg font-bold tracking-tight">Payments</h1>
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={handleExportCsv}
            disabled={filtered.length === 0}
            title="Export CSV"
            aria-label="Export CSV"
            className="w-10 h-10 rounded-xl bg-white border border-slate-200 text-slate-600 flex items-center justify-center disabled:opacity-40 tap"
          >
            <Download className="w-4 h-4" />
          </button>
          <button
            type="button"
            onClick={() => {
              setVerifyResult(null);
              setVerifyOpen(true);
            }}
            className="h-10 px-3.5 rounded-xl bg-slate-900 text-white text-xs font-semibold inline-flex items-center gap-1.5 tap"
          >
            <ShieldCheck className="w-4 h-4" />
            <span>Verify</span>
          </button>
        </div>
      </div>

      {/* Search + method select + compact filter pills */}
      <div className="flex flex-col gap-2">
        <div className="flex gap-2">
          <div className="relative flex-1">
            <Search className="w-4 h-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2" />
            <input
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="TrxID, sender, order ID, phone…"
              className="w-full h-10 pl-9 pr-3 rounded-xl bg-white border border-slate-200 text-sm outline-none focus:border-slate-900"
            />
          </div>
          {methods.length > 0 && (
            <select
              value={methodFilter}
              onChange={(e) => setMethodFilter(e.target.value)}
              aria-label="Filter by method"
              className="h-10 px-2.5 rounded-xl bg-white border border-slate-200 text-xs font-medium text-slate-700 outline-none focus:border-slate-900"
            >
              <option value="all">All methods</option>
              {methods.map((m) => (
                <option key={m.identifier} value={m.identifier}>
                  {m.name}
                </option>
              ))}
            </select>
          )}
        </div>
        <div className="flex gap-1 bg-white border border-slate-200 p-1 rounded-xl overflow-x-auto no-scrollbar">
          {FILTERS.map((st) => (
            <button
              key={st}
              type="button"
              onClick={() => setFilter(st)}
              className={`px-2.5 h-8 rounded-lg text-[11px] font-semibold whitespace-nowrap tap ${
                filter === st ? 'bg-slate-900 text-white' : 'text-slate-500'
              }`}
            >
              {st === 'ALL' ? 'All' : st.charAt(0) + st.slice(1).toLowerCase()}
            </button>
          ))}
        </div>
      </div>

      {filtered.length === 0 ? (
        <div className="card p-10 text-center space-y-2">
          <Wallet className="w-6 h-6 text-slate-300 mx-auto" />
          <p className="text-sm text-slate-400">No payments</p>
        </div>
      ) : (
        <div className="space-y-2.5">
          <div className="card divide-y divide-slate-100 overflow-hidden">
            {filtered.map((p) => (
              <button
                key={p.internal_id || p.id}
                type="button"
                onClick={() => openDetails(p)}
                className="w-full px-4 py-3 flex items-center justify-between gap-3 text-left hover:bg-slate-50 active:bg-slate-100/70"
              >
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-1.5 flex-wrap">
                    <span className="text-[15px] font-bold text-slate-900">
                      {formatAmount(p.amount)}
                    </span>
                    <span className="text-[10px] font-semibold uppercase px-1.5 py-0.5 rounded bg-slate-100 text-slate-600">
                      {p.method}
                    </span>
                    {p.category === 'DEBIT' && (
                      <span className="text-[10px] font-semibold uppercase px-1.5 py-0.5 rounded bg-indigo-50 text-indigo-700">
                        Debit
                      </span>
                    )}
                    {p.sim_slot !== null && p.sim_slot !== undefined && (
                      <span className="text-[10px] font-medium px-1.5 py-0.5 rounded bg-slate-50 border border-slate-200 text-slate-500">
                        SIM {Number(p.sim_slot) + 1}
                      </span>
                    )}
                  </div>
                  <div className="text-xs text-slate-500 font-mono truncate mt-0.5">
                    {p.trx_id || '—'} · {p.sender || '—'}
                    {p.claimed_reference ? ` · #${p.claimed_reference}` : ''}
                  </div>
                </div>
                <div className="flex flex-col items-end gap-1 shrink-0">
                  <StatusBadge status={p.status} />
                  <span className="text-[10px] text-slate-400">
                    {formatShortTime(p.timestamp)}
                  </span>
                </div>
              </button>
            ))}
          </div>

          {hasMore && (
            <button
              type="button"
              onClick={loadMore}
              disabled={loadingMore}
              className="w-full h-10 rounded-xl bg-white border border-slate-200 text-xs font-semibold text-slate-600 hover:bg-slate-50 disabled:opacity-50 tap"
            >
              {loadingMore ? 'Loading…' : 'Load more'}
            </button>
          )}
        </div>
      )}

      {/* Verify Sheet (M3 enhanced) */}
      <Sheet
        open={verifyOpen}
        onClose={() => setVerifyOpen(false)}
        title="Verify & Claim"
        icon={ShieldCheck}
      >
        <form onSubmit={submitVerify} className="space-y-3">
          {verifyResult && (
            <div
              className={`flex items-start gap-2 p-3 rounded-xl border text-xs font-medium ${
                verifyResult.ok
                  ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
                  : 'bg-rose-50 border-rose-200 text-rose-700'
              }`}
            >
              {verifyResult.ok ? (
                <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5" />
              ) : (
                <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
              )}
              <span>
                {verifyResult.code ? `${verifyResult.code}: ` : ''}
                {verifyResult.message}
              </span>
            </div>
          )}
          <input
            type="text"
            value={trxId}
            onChange={(e) => setTrxId(e.target.value)}
            placeholder="TrxID (e.g. BK99X1)"
            className="w-full h-11 px-3.5 rounded-xl border border-slate-200 text-sm font-mono outline-none focus:border-slate-900"
          />
          <div className="grid grid-cols-2 gap-2.5">
            <input
              type="text"
              value={suffix}
              onChange={(e) => setSuffix(e.target.value)}
              placeholder="Sender last 4+ digits"
              className="w-full h-11 px-3.5 rounded-xl border border-slate-200 text-sm outline-none focus:border-slate-900"
            />
            <input
              type="text"
              inputMode="decimal"
              required
              value={amount}
              onChange={(e) => setAmount(e.target.value)}
              placeholder="Amount (e.g. 500.00)"
              className="w-full h-11 px-3.5 rounded-xl border border-slate-200 text-sm outline-none focus:border-slate-900"
            />
          </div>
          <div className="grid grid-cols-2 gap-2.5">
            <select
              value={vMethod}
              onChange={(e) => setVMethod(e.target.value)}
              className="w-full h-10 px-3 rounded-xl border border-slate-200 bg-white text-xs text-slate-700 outline-none focus:border-slate-900"
            >
              <option value="">Any method</option>
              {methods.map((m) => (
                <option key={m.identifier} value={m.identifier}>
                  {m.name}
                </option>
              ))}
            </select>
            <input
              type="text"
              value={orderId}
              onChange={(e) => setOrderId(e.target.value)}
              placeholder="Order ID (idempotent)"
              className="w-full h-10 px-3 rounded-xl border border-slate-200 text-xs font-mono outline-none focus:border-slate-900"
            />
          </div>
          <label className="flex items-center justify-between px-1 py-0.5 text-xs text-slate-600">
            <span>Require exact amount (reject overpaid)</span>
            <input
              type="checkbox"
              checked={exactAmount}
              onChange={(e) => setExactAmount(e.target.checked)}
              className="w-4 h-4 accent-slate-900"
            />
          </label>
          <button
            type="submit"
            disabled={verifying}
            className="w-full h-11 rounded-xl bg-slate-900 text-white text-sm font-semibold disabled:opacity-60 tap"
          >
            {verifying ? 'Checking…' : 'Verify & Claim'}
          </button>
        </form>
      </Sheet>

      {/* Payment Details + Manual Override Sheet */}
      <Sheet
        open={Boolean(selected)}
        onClose={() => setSelected(null)}
        title={selected ? formatAmount(selected.amount) : ''}
        icon={Wallet}
      >
        {selected && (
          <div className="space-y-3.5 text-xs">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <span className="uppercase font-semibold text-slate-500">{selected.method}</span>
                {selected.category && (
                  <span className="text-[10px] font-semibold px-1.5 py-0.5 rounded bg-slate-100 text-slate-600">
                    {selected.category}
                  </span>
                )}
              </div>
              <StatusBadge status={selected.status} />
            </div>

            <div className="grid grid-cols-2 gap-2 bg-slate-50 p-3 rounded-xl border border-slate-200">
              <DetailCell
                label="TrxID"
                value={selected.trx_id || '—'}
                mono
                onCopy={selected.trx_id ? () => copyText(selected.trx_id) : null}
              />
              <DetailCell label="Sender" value={selected.sender || '—'} mono />
              <DetailCell label="Phone" value={selected.device_id || '—'} />
              <DetailCell label="Time" value={formatTime(selected.timestamp)} />
              {selected.sms_sender && <DetailCell label="SMS From" value={selected.sms_sender} mono />}
              {selected.sim_slot !== null && selected.sim_slot !== undefined && (
                <DetailCell label="SIM" value={`SIM ${Number(selected.sim_slot) + 1}`} />
              )}
              {selected.claimed_reference && (
                <DetailCell label="Order ID" value={selected.claimed_reference} mono />
              )}
              {selected.webhook_status && (
                <DetailCell label="Webhook" value={selected.webhook_status} mono />
              )}
              {selected.fee && <DetailCell label="Fee" value={selected.fee} />}
              {selected.balance && <DetailCell label="Balance" value={selected.balance} />}
            </div>

            <div className="p-3 rounded-xl bg-slate-50 border border-slate-200 font-mono text-[11px] text-slate-700 whitespace-pre-wrap break-words">
              {selected.raw_log || '—'}
            </div>

            {/* Admin Manual Status Override & Webhook Retry */}
            <div className="pt-2 border-t border-slate-100 space-y-2">
              <input
                type="text"
                value={noteDraft}
                onChange={(e) => setNoteDraft(e.target.value)}
                placeholder="Admin note (optional)"
                className="w-full h-9 px-3 rounded-xl border border-slate-200 text-xs outline-none focus:border-slate-900"
              />
              <div className="grid grid-cols-4 gap-1.5">
                {MANUAL_STATUSES.map((st) => (
                  <button
                    key={st}
                    type="button"
                    disabled={updatingStatus || selected.status === st}
                    onClick={() => applyManualStatus(st)}
                    className={`h-8 rounded-lg text-[10px] font-semibold border tap disabled:opacity-40 ${
                      st === 'VOID'
                        ? 'border-rose-200 text-rose-700 hover:bg-rose-50'
                        : st === 'REFUNDED'
                        ? 'border-amber-200 text-amber-700 hover:bg-amber-50'
                        : 'border-slate-200 text-slate-700 hover:bg-slate-50'
                    }`}
                  >
                    {st}
                  </button>
                ))}
              </div>
              {selected.category !== 'DEBIT' && (
                <button
                  type="button"
                  disabled={retryingHook}
                  onClick={retryWebhook}
                  className="w-full h-9 rounded-xl border border-slate-200 bg-white text-slate-700 text-xs font-semibold inline-flex items-center justify-center gap-1.5 hover:bg-slate-50 disabled:opacity-50 tap"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${retryingHook ? 'animate-spin' : ''}`} />
                  <span>{retryingHook ? 'Sending…' : 'Retry Webhook'}</span>
                </button>
              )}
            </div>
          </div>
        )}
      </Sheet>
    </div>
  );
}

function DetailCell({ label, value, mono, onCopy }) {
  return (
    <div className="min-w-0">
      <div className="text-[10px] text-slate-400 uppercase">{label}</div>
      <div className="flex items-center gap-1 mt-0.5">
        <span className={`text-slate-900 font-medium truncate ${mono ? 'font-mono' : ''}`}>
          {value}
        </span>
        {onCopy && (
          <button type="button" onClick={onCopy} className="text-slate-400 hover:text-slate-800">
            <Copy className="w-3 h-3" />
          </button>
        )}
      </div>
    </div>
  );
}
