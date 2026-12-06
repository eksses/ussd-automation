import { useEffect, useState } from 'react';
import { Radio, Server, ArrowRight, Eye, EyeOff, AlertTriangle } from 'lucide-react';
import { api, getApiBase, setApiBase } from '../lib/api';
import { useStore } from '../store/useStore';

export function Login() {
  const setSession = useStore((s) => s.setSession);
  const startRealtime = useStore((s) => s.startRealtime);
  const [username, setUsername] = useState('admin');
  const [password, setPassword] = useState('');
  const [showPass, setShowPass] = useState(false);
  const [showHost, setShowHost] = useState(false);
  const [host, setHost] = useState(getApiBase());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [health, setHealth] = useState(null);

  useEffect(() => {
    api.health().then(setHealth).catch(() => setHealth(null));
  }, []);

  const submit = async (e) => {
    e.preventDefault();
    if (busy) return;
    setError('');
    setApiBase(host);
    setBusy(true);
    try {
      const res = await api.login(username.trim(), password);
      setSession(res.token, res.username || username.trim());
      startRealtime();
    } catch (err) {
      setError(err.message || 'Sign in failed');
    } finally {
      setBusy(false);
    }
  };

  const envMissing =
    health && (!health.auth_configured || health.storage === 'unconfigured');

  return (
    <div className="min-h-[100dvh] bg-[#f4f6f8] flex flex-col items-center justify-center p-5 safe-top safe-bottom safe-x">
      <div className="w-full max-w-sm">
        <div className="flex flex-col items-center mb-6">
          <div className="w-14 h-14 rounded-2xl bg-slate-900 text-white flex items-center justify-center shadow-sm mb-3">
            <Radio className="w-7 h-7" />
          </div>
          <h1 className="text-xl font-bold tracking-tight text-slate-900">EPA Gateway</h1>
          {health?.engine && (
            <span className="mt-1 text-[11px] font-medium text-slate-400 uppercase tracking-wide">
              {health.engine} · {health.storage}
            </span>
          )}
        </div>

        <form onSubmit={submit} className="card p-5 space-y-3.5 shadow-xs">
          {envMissing && (
            <div className="flex items-start gap-2 p-3 rounded-xl bg-amber-50 border border-amber-200 text-amber-800 text-xs">
              <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
              <span>
                Set env vars:{' '}
                {[
                  ...(health.missing_env || []),
                  ...(health.storage === 'unconfigured' ? ['POSTGRES_URL or MONGODB_URI'] : []),
                ].join(', ')}
              </span>
            </div>
          )}

          {error && (
            <div className="p-3 rounded-xl bg-rose-50 border border-rose-200 text-rose-700 text-xs font-medium">
              {error}
            </div>
          )}

          <div>
            <label className="block text-xs font-medium text-slate-500 mb-1">Username</label>
            <input
              type="text"
              autoComplete="username"
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              required
              className="w-full h-11 px-3.5 rounded-xl border border-slate-200 bg-slate-50/50 focus:bg-white focus:border-slate-900 outline-none text-sm"
            />
          </div>

          <div>
            <label className="block text-xs font-medium text-slate-500 mb-1">Password</label>
            <div className="relative">
              <input
                type={showPass ? 'text' : 'password'}
                autoComplete="current-password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder="••••••••"
                required
                className="w-full h-11 pl-3.5 pr-11 rounded-xl border border-slate-200 bg-slate-50/50 focus:bg-white focus:border-slate-900 outline-none text-sm"
              />
              <button
                type="button"
                onClick={() => setShowPass((v) => !v)}
                aria-label="Toggle password"
                className="absolute right-1 top-1 w-9 h-9 rounded-lg flex items-center justify-center text-slate-400 hover:text-slate-700"
              >
                {showPass ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
              </button>
            </div>
          </div>

          {showHost && (
            <div>
              <label className="block text-xs font-medium text-slate-500 mb-1">Server URL</label>
              <input
                type="url"
                value={host}
                onChange={(e) => setHost(e.target.value)}
                placeholder={window.location.origin}
                className="w-full h-11 px-3.5 rounded-xl border border-slate-200 bg-slate-50/50 focus:bg-white focus:border-slate-900 outline-none text-sm"
              />
            </div>
          )}

          <button
            type="submit"
            disabled={busy}
            className="w-full h-11 rounded-xl bg-slate-900 text-white text-sm font-semibold flex items-center justify-center gap-2 hover:bg-slate-800 disabled:opacity-60 tap"
          >
            <span>{busy ? 'Signing in…' : 'Sign in'}</span>
            <ArrowRight className="w-4 h-4" />
          </button>

          <button
            type="button"
            onClick={() => setShowHost((v) => !v)}
            className="w-full pt-1 flex items-center justify-center gap-1.5 text-xs text-slate-400 hover:text-slate-700"
          >
            <Server className="w-3.5 h-3.5" />
            <span>{showHost ? 'Hide server' : 'Custom server'}</span>
          </button>
        </form>
      </div>
    </div>
  );
}
