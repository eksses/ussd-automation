import { AlertTriangle } from 'lucide-react';
import { Sheet } from './Sheet';

export function ConfirmSheet({
  open,
  onClose,
  onConfirm,
  title = 'Confirm action',
  message = 'Are you sure?',
  confirmLabel = 'Confirm',
  tone = 'danger',
  busy = false,
}) {
  const btnCls =
    tone === 'danger'
      ? 'bg-rose-600 hover:bg-rose-700 text-white'
      : 'bg-slate-900 hover:bg-slate-800 text-white';

  return (
    <Sheet open={open} onClose={onClose} title={title} icon={AlertTriangle} maxWidth="sm:max-w-sm">
      <div className="space-y-4">
        <p className="text-sm text-slate-600 leading-relaxed">{message}</p>
        <div className="grid grid-cols-2 gap-2.5">
          <button
            type="button"
            disabled={busy}
            onClick={onClose}
            className="h-10 rounded-xl border border-slate-200 bg-white text-slate-700 text-sm font-semibold hover:bg-slate-50 tap"
          >
            Cancel
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={onConfirm}
            className={`h-10 rounded-xl text-sm font-semibold disabled:opacity-60 tap ${btnCls}`}
          >
            {busy ? 'Working…' : confirmLabel}
          </button>
        </div>
      </div>
    </Sheet>
  );
}
