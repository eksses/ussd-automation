import { CheckCircle2, AlertCircle, Info, X } from 'lucide-react';
import { useStore } from '../../store/useStore';

export function ToastContainer() {
  const toasts = useStore((s) => s.toasts);
  const dismiss = useStore((s) => s.dismissToast);
  if (toasts.length === 0) return null;

  return (
    <div
      className="fixed left-1/2 -translate-x-1/2 z-[60] flex flex-col gap-2 w-[calc(100%-2rem)] max-w-sm pointer-events-none"
      style={{ top: 'calc(0.75rem + env(safe-area-inset-top, 0px))' }}
    >
      {toasts.map((t) => {
        const Icon = t.tone === 'error' ? AlertCircle : t.tone === 'success' ? CheckCircle2 : Info;
        const accent =
          t.tone === 'error'
            ? 'text-rose-400'
            : t.tone === 'success'
            ? 'text-emerald-400'
            : 'text-sky-400';
        return (
          <div
            key={t.id}
            className="pointer-events-auto flex items-center gap-2.5 bg-slate-900 text-white px-3.5 py-2.5 rounded-xl shadow-lg text-[13px] animate-sheet"
          >
            <Icon className={`w-4 h-4 shrink-0 ${accent}`} />
            <span className="flex-1 truncate">{t.message}</span>
            <button
              type="button"
              onClick={() => dismiss(t.id)}
              className="p-0.5 text-slate-400 hover:text-white"
              aria-label="Dismiss"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        );
      })}
    </div>
  );
}
