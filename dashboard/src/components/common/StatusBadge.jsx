const STYLES = {
  online: 'bg-emerald-50 text-emerald-700 border-emerald-200',
  offline: 'bg-slate-100 text-slate-500 border-slate-200',
  paused: 'bg-amber-50 text-amber-700 border-amber-200',
  unused: 'bg-emerald-50 text-emerald-700 border-emerald-200',
  claimed: 'bg-slate-100 text-slate-700 border-slate-200',
  recorded: 'bg-indigo-50 text-indigo-700 border-indigo-200',
  void: 'bg-rose-50 text-rose-700 border-rose-200',
  refunded: 'bg-amber-50 text-amber-700 border-amber-200',
  expired: 'bg-slate-100 text-slate-400 border-slate-200',
  success: 'bg-emerald-50 text-emerald-700 border-emerald-200',
  success_forced: 'bg-emerald-50 text-emerald-700 border-emerald-200',
  running: 'bg-blue-50 text-blue-700 border-blue-200',
  queued: 'bg-amber-50 text-amber-700 border-amber-200',
  dispatched: 'bg-blue-50 text-blue-700 border-blue-200',
  timeout: 'bg-amber-50 text-amber-700 border-amber-200',
  cancelled: 'bg-slate-100 text-slate-500 border-slate-200',
  failed: 'bg-rose-50 text-rose-700 border-rose-200',
  error: 'bg-rose-50 text-rose-700 border-rose-200',
};

const DOTS = {
  online: 'bg-emerald-500',
  offline: 'bg-slate-400',
  paused: 'bg-amber-500',
  unused: 'bg-emerald-500',
  claimed: 'bg-slate-500',
  recorded: 'bg-indigo-500',
  void: 'bg-rose-500',
  refunded: 'bg-amber-500',
  expired: 'bg-slate-300',
  success: 'bg-emerald-500',
  success_forced: 'bg-emerald-500',
  running: 'bg-blue-500',
  queued: 'bg-amber-500',
  dispatched: 'bg-blue-500',
  timeout: 'bg-amber-500',
  cancelled: 'bg-slate-400',
  failed: 'bg-rose-500',
  error: 'bg-rose-500',
};

const LABELS = {
  success_forced: 'OK',
  success: 'OK',
  dispatched: 'Sent',
  cancelled: 'Cancel',
};

export function StatusBadge({ status, label }) {
  const key = String(status || '').toLowerCase();
  const cls = STYLES[key] || 'bg-slate-100 text-slate-600 border-slate-200';
  const dot = DOTS[key] || 'bg-slate-400';
  const text = label || LABELS[key] || (key ? key.charAt(0).toUpperCase() + key.slice(1) : '—');
  return (
    <span
      className={`inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full text-[11px] font-medium border whitespace-nowrap ${cls}`}
    >
      <span className={`w-1.5 h-1.5 rounded-full ${dot}`} />
      {text}
    </span>
  );
}
