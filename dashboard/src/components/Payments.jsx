import { useMemo, useState } from 'react';
import {
  Search,
  ShieldCheck,
  Download,
  Copy,
  Wallet,
  CheckCircle2,
  AlertCircle,
} from 'lucide-react';
import { api } from '../lib/api';
import { exportPaymentsCsv, formatAmount, formatShortTime, formatTime } from '../lib/format';
import { useStore } from '../store/useStore';
import { StatusBadge } from './common/StatusBadge';
import { Sheet } from './common/Sheet';

const FILTERS = ['ALL', 'UNUSED', 'CLAIMED', 'EXPIRED'];

export function Payments() {
  const payments = useStore((s) => s.payments);
  const syncAll = useStore((s) => s.syncAll);
  const toast = useStore((s) => s.toast);

  const [filter, setFilter] = useState('ALL');
  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState(null);

  const [verifyOpen, setVerifyOpen] = useState(false);
  const [trxId, setTrxId] = useState('');
  const [suffix, setSuffix] = useState('');
  const [amount, setAmount] = useState('');
  const [verifying, setVerifying] = useState(false);
  const [verifyResult, setVerifyResult] = useState(null);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return payments.filter((p) => {
      if (filter !== 'ALL' && p.status !== filter) return false;
      if (!q) return true;
      return (
        String(p.trx_id || '').toLowerCase().includes(q) ||
        String(p.sender || '').toLowerCase().includes(q) ||
        String(p.method || '').toLowerCase().includes(q) ||
        String(p.amount || '').toLowerCase().includes(q)
      );
    });
  }, [payments, filter, query]);

  const submitVerify = async (e) => {
    e.preventDefault();
    if (verifying) return;
    setVerifyResult(null);
    setVerifying(true);
    try {
      const res = await api.verifyPayment({
        trx_id: trxId.trim() || undefined,
        sender_suffix: suffix.trim() || undefined,
        amount: amount.trim(),
      });
      setVerifyResult({ ok: true, message: `Claimed ${res.payment.amount}`, payment: res.payment });
      toast('Payment claimed', 'success');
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
            onClick={() => exportPaymentsCsv(filtered)}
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

      {/* Search + compact filter pills */}
      <div className="flex flex-col sm:flex-row gap-2">
        <div className="relative flex-1">
          <Search className="w-4 h-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2" />
          <input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="TrxID, sender, method…"
            className="w-full h-10 pl-9 pr-3 rounded-xl bg-white border border-slate-200 text-sm outline-none focus:border-slate-900"
          />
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
        <div className="card divide-y divide-slate-100 overflow-hidden">
          {filtered.map((p) => (
            <button
              key={p.internal_id || p.id}
              type="button"
              onClick={() => setSelected(p)}
              className="w-full px-4 py-3 flex items-center justify-between gap-3 text-left hover:bg-slate-50 active:bg-slate-100/70"
            >
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2">
                  <span className="text-[15px] font-bold text-slate-900">
                    {formatAmount(p.amount)}
                  </span>
                  <span className="text-[10px] font-semibold uppercase px-1.5 py-0.5 rounded bg-slate-100 text-slate-600">
                    {p.method}
                  </span>
                </div>
                <div className="text-xs text-slate-500 font-mono truncate mt-0.5">
                  {p.trx_id || '—'} · {p.sender || '—'}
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
      )}

      {/* Verify Sheet */}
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
              <span>{verifyResult.message}</span>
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
              placeholder="Last 4 digits"
              className="w-full h-11 px-3.5 rounded-xl border border-slate-200 text-sm outline-none focus:border-slate-900"
            />
            <input
              type="text"
              inputMode="decimal"
              required
              value={amount}
              onChange={(e) => setAmount(e.target.value)}
              placeholder="Amount"
              className="w-full h-11 px-3.5 rounded-xl border border-slate-200 text-sm outline-none focus:border-slate-900"
            />
          </div>
          <button
            type="submit"
            disabled={verifying}
            className="w-full h-11 rounded-xl bg-slate-900 text-white text-sm font-semibold disabled:opacity-60 tap"
          >
            {verifying ? 'Checking…' : 'Verify'}
          </button>
        </form>
      </Sheet>

      {/* Payment Details Sheet */}
      <Sheet
        open={Boolean(selected)}
        onClose={() => setSelected(null)}
        title={selected ? formatAmount(selected.amount) : ''}
        icon={Wallet}
      >
        {selected && (
          <div className="space-y-3 text-xs">
            <div className="flex items-center justify-between">
              <span className="uppercase font-semibold text-slate-500">{selected.method}</span>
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
              {selected.fee && <DetailCell label="Fee" value={selected.fee} />}
              {selected.balance && <DetailCell label="Balance" value={selected.balance} />}
            </div>
            <div className="p-3 rounded-xl bg-slate-50 border border-slate-200 font-mono text-[11px] text-slate-700 whitespace-pre-wrap break-words">
              {selected.raw_log || '—'}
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
