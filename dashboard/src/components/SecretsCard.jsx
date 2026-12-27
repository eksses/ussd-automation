import { useEffect, useRef, useState } from 'react';
import { Copy, Eye, EyeOff, KeyRound, Save, Trash2 } from 'lucide-react';
import { api } from '../lib/api';
import { useStore } from '../store/useStore';

// Values stay hidden on the page until an admin asks to reveal them. Every reveal is recorded
// in the audit log on the server. A revealed value hides itself again after REVEAL_MS.
const REVEAL_MS = 30_000;

function PinSection() {
  const toast = useStore((s) => s.toast);
  const [status, setStatus] = useState(null);
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);

  const load = async () => {
    try {
      setStatus(await api.pinStatus());
    } catch (err) {
      toast(err.message || 'Could not load PIN status', 'error');
    }
  };

  useEffect(() => {
    load();
  }, []);

  const save = async (e) => {
    e.preventDefault();
    if (!/^\d{4,8}$/.test(draft)) {
      toast('PIN must be 4 to 8 digits', 'error');
      return;
    }
    setBusy(true);
    try {
      setStatus(await api.setPin(draft));
      setDraft('');
      toast('PIN saved (encrypted)', 'success');
    } catch (err) {
      toast(err.message || 'Could not save PIN', 'error');
    } finally {
      setBusy(false);
    }
  };

  const clear = async () => {
    setBusy(true);
    try {
      setStatus(await api.clearPin());
      toast('PIN removed', 'success');
    } catch (err) {
      toast(err.message || 'Could not remove PIN', 'error');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="border-t border-slate-100 pt-2.5">
      <div className="flex items-center justify-between gap-2">
        <div className="min-w-0">
          <div className="text-xs font-medium text-slate-700">bKash PIN</div>
          <div className="text-[11px] text-slate-400">Stored encrypted. Never shown again after saving.</div>
        </div>
        <span className={`text-xs font-medium ${status?.configured ? 'text-emerald-700' : 'text-amber-600'}`}>
          {status == null ? '…' : status.configured ? 'Set' : 'Not set'}
        </span>
      </div>
      {status && !status.encryption_ready && (
        <p className="text-[11px] text-rose-600 mt-1.5">
          Server needs PIN_ENCRYPTION_KEY (32+ characters) before a PIN can be saved.
        </p>
      )}
      <form onSubmit={save} className="mt-2 flex items-center gap-2">
        <input
          type="password"
          inputMode="numeric"
          autoComplete="off"
          maxLength={8}
          value={draft}
          onChange={(e) => setDraft(e.target.value.replace(/\D/g, ''))}
          placeholder={status?.configured ? 'Enter a new PIN to replace' : 'Enter PIN'}
          className="h-9 flex-1 min-w-0 px-3 rounded-xl border border-slate-200 font-mono text-sm outline-none focus:border-slate-900"
        />
        <button
          type="submit"
          disabled={busy || !draft || !status?.encryption_ready}
          className="h-9 px-3 rounded-xl bg-slate-900 text-white text-xs font-semibold inline-flex items-center gap-1 disabled:opacity-40"
        >
          <Save className="w-3.5 h-3.5" />
          Save
        </button>
        {status?.configured && (
          <button
            type="button"
            onClick={clear}
            disabled={busy}
            aria-label="Remove PIN"
            className="w-9 h-9 rounded-xl text-rose-600 hover:bg-rose-50 flex items-center justify-center disabled:opacity-40"
          >
            <Trash2 className="w-3.5 h-3.5" />
          </button>
        )}
      </form>
    </div>
  );
}

export function SecretsCard() {
  const toast = useStore((s) => s.toast);
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [revealed, setRevealed] = useState({});
  const timers = useRef({});

  const load = async () => {
    try {
      setData(await api.secrets());
      setError('');
    } catch (err) {
      setError(err.message || 'Could not load secrets');
    }
  };

  useEffect(() => {
    load();
    const active = timers.current;
    return () => Object.values(active).forEach(clearTimeout);
  }, []);

  const hide = (key) => {
    clearTimeout(timers.current[key]);
    delete timers.current[key];
    setRevealed((prev) => {
      const next = { ...prev };
      delete next[key];
      return next;
    });
  };

  const reveal = async (key, body) => {
    try {
      const res = await api.revealSecret(body);
      setRevealed((prev) => ({ ...prev, [key]: res.value }));
      clearTimeout(timers.current[key]);
      timers.current[key] = setTimeout(() => hide(key), REVEAL_MS);
      return res.value;
    } catch (err) {
      toast(err.message || 'Reveal failed', 'error');
      return null;
    }
  };

  const toggle = (key, body) => (revealed[key] ? hide(key) : reveal(key, body));

  const copy = async (value) => {
    try {
      await navigator.clipboard.writeText(value);
      toast('Copied', 'success');
    } catch {
      toast('Copy failed', 'error');
    }
  };

  const rows = [];
  if (data) {
    rows.push({
      key: 'webhook',
      label: 'Webhook signing secret',
      sub: 'WEBHOOK_SECRET · signs payment webhooks',
      masked: data.webhook_secret.configured ? data.webhook_secret.masked : null,
      body: { kind: 'webhook' },
    });
    data.device_tokens.forEach((d) => {
      rows.push({
        key: `device:${d.index}`,
        label: d.device_id ? `Phone token: ${d.device_id}` : `Shared phone token #${d.index + 1}`,
        sub: d.device_id ? 'Bound to this phone only' : 'Any phone can use this token',
        masked: d.masked,
        body: { kind: 'device', index: d.index },
      });
    });
  }

  return (
    <div className="card p-4 space-y-3">
      <div className="flex items-center gap-2">
        <KeyRound className="w-4 h-4 text-slate-500" />
        <span className="text-xs font-semibold text-slate-500 uppercase">Secrets</span>
      </div>
      {error && <p className="text-xs text-rose-600">{error}</p>}
      {!data && !error && <p className="text-xs text-slate-400">Loading…</p>}
      {rows.map((row) => {
        const value = revealed[row.key];
        const shown = value ?? row.masked;
        return (
          <div key={row.key} className="border-t border-slate-100 pt-2.5 first:border-0 first:pt-0">
            <div className="flex items-center justify-between gap-2">
              <div className="min-w-0">
                <div className="text-xs font-medium text-slate-700">{row.label}</div>
                <div className="text-[11px] text-slate-400">{row.sub}</div>
              </div>
              <div className="flex items-center gap-1 shrink-0">
                {row.masked && (
                  <button
                    type="button"
                    aria-label={value ? 'Hide' : 'Reveal'}
                    onClick={() => toggle(row.key, row.body)}
                    className="w-7 h-7 rounded-lg text-slate-400 hover:bg-slate-100 flex items-center justify-center"
                  >
                    {value ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
                  </button>
                )}
                {value && (
                  <button
                    type="button"
                    aria-label="Copy"
                    onClick={() => copy(value)}
                    className="w-7 h-7 rounded-lg text-slate-400 hover:bg-slate-100 flex items-center justify-center"
                  >
                    <Copy className="w-3.5 h-3.5" />
                  </button>
                )}
              </div>
            </div>
            <div className="mt-1.5 p-2.5 rounded-xl bg-slate-50 border border-slate-200 font-mono text-xs text-slate-700 break-all">
              {shown || 'Not set in env'}
            </div>
          </div>
        );
      })}
      <PinSection />
      {data && (
        <p className="text-[11px] text-slate-400">
          Values are hidden by default and hide again after 30 seconds. Each reveal is recorded in the
          audit log. Change secrets in the server environment, not here.
        </p>
      )}
    </div>
  );
}
