import React, { useState, useEffect } from 'react';
import { ShieldCheck, Layout, Bell, Wifi, WifiOff, LogIn } from 'lucide-react';
import useStore from './store/useStore';
import Sidebar from './components/layout/Sidebar';
import BottomDock from './components/layout/BottomDock';
import Dashboard from './components/Dashboard';
import Fleet from './components/Fleet';
import Payments from './components/Payments';
import Scripts from './components/Scripts';
import Registry from './components/Registry';
import Debug from './components/Debug';

const App = () => {
  const [activeTab, setActiveTab] = useState('dashboard');
  const [isLogin, setIsLogin] = useState(false);
  const [auth, setAuth] = useState({ user: '', pass: '' });
  
  const { isConnected, setConnected, addLog } = useStore();

  const handleLogin = (e) => {
    e.preventDefault();
    if (auth.user === 'samir' && auth.pass === 'samir') {
      setIsLogin(true);
    } else {
      alert('Unauthorized');
    }
  };

  useEffect(() => {
    const wsUrl = import.meta.env.VITE_WS_BASE_URL || 'ws://localhost:3000';
    const ws = new WebSocket(`${wsUrl}/ui`);
    ws.onopen = () => setConnected(true);
    ws.onclose = () => setConnected(false);
    ws.onmessage = (e) => {
      try {
        const data = JSON.parse(e.data);
        addLog(data);
      } catch (err) {
        console.error("Failed to parse message:", err);
      }
    };
    return () => ws.close();
  }, []);

  if (!isLogin) {
    return (
      <div className="min-h-screen bg-[var(--subtle-gray)] flex items-center justify-center p-4">
        <div className="w-full max-w-sm animate-in fade-in zoom-in-95 duration-500">
           <div className="text-center mb-8">
              <div className="w-14 h-14 bg-[var(--action-blue)] rounded-[1.5rem] mx-auto flex items-center justify-center text-white mb-4 shadow-[0_10px_30px_rgba(26,115,232,0.2)]">
                <ShieldCheck size={28} strokeWidth={3} />
              </div>
              <h1 className="text-2xl font-black tracking-tighter text-[var(--core-navy)] uppercase">Eksses Gate</h1>
              <p className="label-micro !text-[var(--slate-400)] !tracking-[0.2em] mt-2">Protocol Command</p>
           </div>

           <div className="native-surface p-6 lg:p-10 shadow-[0_20px_60px_rgba(0,0,0,0.05)]">
             <form onSubmit={handleLogin} className="space-y-4">
                <div className="space-y-1">
                  <label className="label-micro !text-slate-300 ml-1">Access Identifier</label>
                  <input 
                    className="w-full bg-slate-50 border border-slate-100 rounded-xl p-3 text-[11px] font-black focus:border-[var(--action-blue)] focus:bg-white outline-none transition-all uppercase"
                    placeholder="ENTER ID"
                    value={auth.user}
                    onChange={e => setAuth({...auth, user: e.target.value})}
                  />
                </div>
                <div className="space-y-1">
                  <label className="label-micro !text-slate-300 ml-1">Security Key</label>
                  <input 
                    type="password"
                    className="w-full bg-slate-50 border border-slate-100 rounded-xl p-3 text-[11px] font-black focus:border-[var(--action-blue)] focus:bg-white outline-none transition-all"
                    placeholder="••••••••"
                    value={auth.pass}
                    onChange={e => setAuth({...auth, pass: e.target.value})}
                  />
                </div>
                <button 
                  type="submit"
                  className="w-full btn-primary flex items-center justify-center gap-2 mt-4 !py-4"
                >
                  INITIALIZE SESSION
                </button>
             </form>
           </div>
           
           <div className="mt-10 flex flex-col items-center gap-2">
              <div className="w-8 h-px bg-slate-200" />
              <p className="label-micro !text-slate-300">Eksses v4.0.2 / Production</p>
           </div>
        </div>
      </div>
    );
  }

  return (
    <div className="flex min-h-screen bg-[var(--subtle-gray)]">
      <Sidebar activeTab={activeTab} setActiveTab={setActiveTab} />
      
      <main className="flex-1 flex flex-col pb-24 lg:pb-0 overflow-hidden">
        {/* Universal Header - Native Optimized */}
        <header className="h-10 lg:h-20 bg-white border-b border-[var(--border-subtle)] flex items-center justify-between px-[var(--mobile-px)] lg:px-10 sticky top-0 z-40 w-full">
           <div className="flex items-center gap-2 lg:hidden">
              <div className="w-6 h-6 bg-[var(--action-blue)] rounded-lg flex items-center justify-center text-white font-black text-[9px]">E</div>
              <h2 className="label-micro !text-[var(--core-navy)]">{activeTab}</h2>
           </div>
           
           <div className="hidden lg:flex items-center gap-2">
              <h2 className="text-xl font-black tracking-tighter text-[var(--core-navy)] uppercase">{activeTab}</h2>
              <div className="w-1 h-1 rounded-full bg-slate-200 mx-2" />
              <span className="label-micro !tracking-[0.2em] opacity-40">Network Command</span>
           </div>

           <div className="flex items-center gap-3 lg:gap-4">
              <div className="flex items-center gap-2 bg-slate-50 border border-slate-100 px-2.5 py-1 rounded-full">
                <div className={`w-1 h-1 rounded-full ${isConnected ? 'bg-[var(--success)] animate-pulse shadow-[0_0_8px_rgba(39,174,96,0.4)]' : 'bg-[var(--error)]'}`} />
                <span className="label-micro opacity-60">
                  {isConnected ? 'LIVE' : 'DOWN'}
                </span>
              </div>
              <button className="w-8 h-8 rounded-xl bg-white border border-[var(--border-subtle)] flex items-center justify-center text-[var(--slate-600)]">
                 <Bell size={12} />
              </button>
           </div>
        </header>

        {/* Dynamic Viewport - Perfect Framed Scaling */}
        <section className="px-[var(--mobile-px)] py-[var(--mobile-py)] lg:p-10 max-w-7xl mx-auto w-full animate-in fade-in slide-in-from-bottom-2 duration-700 overflow-hidden space-y-4">
          {activeTab === 'dashboard' && <Dashboard />}
          {activeTab === 'fleet' && <Fleet />}
          {activeTab === 'payments' && <Payments />}
          {activeTab === 'scripts' && <Scripts />}
          {activeTab === 'registry' && <Registry />}
          {activeTab === 'debug' && <Debug />}
        </section>

        <BottomDock activeTab={activeTab} setActiveTab={setActiveTab} />
      </main>
    </div>
  );
};

export default App;
