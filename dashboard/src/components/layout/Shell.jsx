import { NavLink, useLocation, useNavigate } from 'react-router-dom';
import {
  LayoutGrid,
  Smartphone,
  MessageSquare,
  Wallet,
  Play,
  Settings,
  RefreshCw,
  LogOut,
  Radio,
} from 'lucide-react';
import { useStore } from '../../store/useStore';

const PRIMARY_NAV = [
  { to: '/', label: 'Home', icon: LayoutGrid, end: true },
  { to: '/devices', label: 'Phones', icon: Smartphone },
  { to: '/sms', label: 'SMS', icon: MessageSquare },
  { to: '/payments', label: 'Pay', icon: Wallet },
  { to: '/run', label: 'Run', icon: Play },
];

export function Shell({ children }) {
  const location = useLocation();
  const navigate = useNavigate();
  const linkState = useStore((s) => s.linkState);
  const syncing = useStore((s) => s.syncing);
  const syncAll = useStore((s) => s.syncAll);
  const logout = useStore((s) => s.logout);
  const meta = useStore((s) => s.meta);
  const devices = useStore((s) => s.devices);

  const onlineCount = devices.filter((d) => d.status === 'online').length;
  const isSetup =
    location.pathname.startsWith('/setup') || location.pathname.startsWith('/logs');

  const dotCls =
    linkState === 'ws' || linkState === 'poll'
      ? 'bg-emerald-500'
      : linkState === 'offline'
      ? 'bg-rose-500'
      : 'bg-slate-300';

  const linkTag =
    linkState === 'ws' ? 'WS' : linkState === 'poll' ? 'Poll' : linkState === 'offline' ? 'Off' : '';

  return (
    <div className="min-h-[100dvh] flex bg-[#f4f6f8] text-slate-900">
      {/* Slim classic desktop sidebar */}
      <aside className="hidden lg:flex lg:flex-col lg:w-56 lg:shrink-0 lg:sticky lg:top-0 lg:h-[100dvh] bg-white border-r border-slate-200">
        <div className="h-14 px-4 flex items-center justify-between border-b border-slate-100">
          <div className="flex items-center gap-2.5">
            <span className="w-8 h-8 rounded-xl bg-slate-900 text-white flex items-center justify-center">
              <Radio className="w-4 h-4" />
            </span>
            <span className="font-bold text-[15px] tracking-tight">EPA</span>
          </div>
          <span className="inline-flex items-center gap-1.5 text-[11px] font-medium text-slate-500 bg-slate-100 px-2 py-0.5 rounded-full">
            <span className={`w-1.5 h-1.5 rounded-full ${dotCls}`} />
            {linkTag || '—'}
          </span>
        </div>

        <nav className="flex-1 p-2.5 space-y-1">
          {[...PRIMARY_NAV, { to: '/setup', label: 'Setup', icon: Settings }].map((item) => {
            const Icon = item.icon;
            return (
              <NavLink
                key={item.to}
                to={item.to}
                end={item.end}
                className={({ isActive }) =>
                  `flex items-center gap-3 px-3 h-10 rounded-xl text-[13.5px] font-medium tap ${
                    isActive
                      ? 'bg-slate-900 text-white'
                      : 'text-slate-600 hover:bg-slate-100 hover:text-slate-900'
                  }`
                }
              >
                <Icon className="w-[18px] h-[18px]" />
                <span className="flex-1">{item.label}</span>
                {item.to === '/devices' && devices.length > 0 && (
                  <span className="text-[11px] opacity-75">
                    {onlineCount}/{devices.length}
                  </span>
                )}
              </NavLink>
            );
          })}
        </nav>

        <div className="p-3 border-t border-slate-100 flex items-center justify-between gap-2">
          <span className="text-[11px] text-slate-400 truncate uppercase">
            {[meta.engine, meta.storage].filter(Boolean).join(' · ') || 'v2.1'}
          </span>
          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={() => syncAll(false)}
              title="Refresh"
              className="w-8 h-8 rounded-lg flex items-center justify-center text-slate-500 hover:bg-slate-100 tap"
            >
              <RefreshCw className={`w-4 h-4 ${syncing ? 'animate-spin' : ''}`} />
            </button>
            <button
              type="button"
              onClick={logout}
              title="Sign out"
              className="w-8 h-8 rounded-lg flex items-center justify-center text-slate-500 hover:bg-rose-50 hover:text-rose-600 tap"
            >
              <LogOut className="w-4 h-4" />
            </button>
          </div>
        </div>
      </aside>

      {/* Main content column */}
      <div className="flex-1 min-w-0 flex flex-col">
        {/* Safe-area mobile top bar */}
        <header className="lg:hidden sticky top-0 z-30 bg-white/95 backdrop-blur-md border-b border-slate-200 safe-header">
          <div className="h-[52px] px-3.5 flex items-center justify-between">
            <button
              type="button"
              onClick={() => navigate('/')}
              className="flex items-center gap-2 tap"
            >
              <span className="w-7 h-7 rounded-lg bg-slate-900 text-white flex items-center justify-center">
                <Radio className="w-3.5 h-3.5" />
              </span>
              <span className="font-bold text-[15px] tracking-tight">EPA</span>
              <span className={`w-2 h-2 rounded-full ${dotCls}`} />
              {linkTag && (
                <span className="text-[11px] font-medium text-slate-400">{linkTag}</span>
              )}
            </button>

            <div className="flex items-center gap-0.5">
              <button
                type="button"
                onClick={() => syncAll(false)}
                aria-label="Refresh"
                className="w-10 h-10 rounded-full flex items-center justify-center text-slate-600 active:bg-slate-100 tap"
              >
                <RefreshCw className={`w-[18px] h-[18px] ${syncing ? 'animate-spin' : ''}`} />
              </button>
              <button
                type="button"
                onClick={() => navigate('/setup')}
                aria-label="Setup"
                className={`w-10 h-10 rounded-full flex items-center justify-center tap ${
                  isSetup ? 'bg-slate-900 text-white' : 'text-slate-600 active:bg-slate-100'
                }`}
              >
                <Settings className="w-[18px] h-[18px]" />
              </button>
              <button
                type="button"
                onClick={logout}
                aria-label="Sign out"
                className="w-10 h-10 rounded-full flex items-center justify-center text-slate-500 active:bg-rose-50 active:text-rose-600 tap"
              >
                <LogOut className="w-[18px] h-[18px]" />
              </button>
            </div>
          </div>
        </header>

        <main className="flex-1 w-full max-w-5xl mx-auto safe-main">
          {children}
        </main>
      </div>

      {/* Native-app safe-area mobile bottom dock (5 crisp 1-word tabs) */}
      <nav
        aria-label="Primary"
        className="lg:hidden fixed bottom-0 inset-x-0 z-30 bg-white/95 backdrop-blur-md border-t border-slate-200 safe-dock"
      >
        <div className="grid grid-cols-5 h-[60px] max-w-lg mx-auto px-1">
          {PRIMARY_NAV.map((item) => {
            const Icon = item.icon;
            return (
              <NavLink
                key={item.to}
                to={item.to}
                end={item.end}
                className={({ isActive }) =>
                  `relative flex flex-col items-center justify-center gap-0.5 text-[11px] font-medium tap ${
                    isActive ? 'text-slate-900' : 'text-slate-400'
                  }`
                }
              >
                {({ isActive }) => (
                  <>
                    <span
                      className={`w-11 h-7 rounded-full flex items-center justify-center transition-colors ${
                        isActive ? 'bg-slate-900 text-white' : ''
                      }`}
                    >
                      <Icon className="w-[18px] h-[18px]" />
                    </span>
                    <span className="leading-none mt-0.5">{item.label}</span>
                  </>
                )}
              </NavLink>
            );
          })}
        </div>
      </nav>
    </div>
  );
}
