import React, { useState, useEffect } from 'react';
import { ShieldCheck, LayoutGrid, ArrowRightLeft, Smartphone, Key, Terminal, Wifi, WifiOff } from 'lucide-react';
import useStore from './store/useStore';
import Sidebar from './components/layout/Sidebar';
import BottomDock from './components/layout/BottomDock';
import Dashboard from './components/Dashboard';
import Fleet from './components/Fleet';
import Transactions from './components/Transactions';
import Scripts from './components/Scripts';
import Registry from './components/Registry';
import Developers from './components/Developers';
import Debug from './components/Debug';

const App = () => {
  const [activeTab, setActiveTab] = useState('dashboard');
  const [isLogin, setIsLogin] = useState(false);
  const [auth, setAuth] = useState({ user: '', pass: '' });
  const [loading, setLoading] = useState(false);
  
  const { isConnected, setConnected, addLog, setDevices, devices } = useStore();

  const handleLogin = async (e) => {
    e.preventDefault();
    setLoading(true);
    try {
      const baseUrl = import.meta.env.VITE_API_BASE_URL || 'http://localhost:3000';
      const res = await fetch(`${baseUrl}/api/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: auth.user, password: auth.pass })
      });
      const data = await res.json();
      if (res.ok) {
        localStorage.setItem('token', data.token);
        setIsLogin(true);
      } else {
        alert(data.error || 'Authentication failed');
      }
    } catch (err) {
      alert('Network error');
    } finally {
      setLoading(false);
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
        
        // Live Heartbeat Handlers with functional updates to avoid dependency churn
        if (data.type === 'DEVICE_ONLINE') {
          setDevices(prev => prev.includes(data.device_id) ? prev : [...prev, data.device_id]);
        } else if (data.type === 'DEVICE_OFFLINE') {
          setDevices(prev => prev.filter(id => id !== data.device_id));
        }

        addLog(data);
      } catch (err) {
        console.error("Link error:", err);
      }
    };

    return () => ws.close();
  }, [setConnected, setDevices, addLog]);

  if (!isLogin) {
    return (
      <div className="min-h-screen bg-[var(--subtle-gray)] flex items-center justify-center p-6">
        <div className="w-full max-w-[380px] animate-in fade-in zoom-in-95 duration-700">
           <div className="text-center mb-10">
              <div className="w-14 h-14 bg-[var(--core-navy)] rounded-2xl mx-auto flex items-center justify-center text-white mb-5 shadow-xl">
                <ShieldCheck size={28} strokeWidth={2.5} />
              </div>
              <h1 className="text-2xl font-black tracking-tighter text-[var(--core-navy)] uppercase">Eksses Gate</h1>
              <p className="label-micro mt-2">Enterprise Protocol Access</p>
           </div>

           <div className="native-surface">
             <form onSubmit={handleLogin} className="space-y-5">
                <div className="space-y-2">
                  <label className="label-micro">Account Identity</label>
                  <input 
                    className="w-full bg-slate-50 border border-slate-100 rounded-xl px-4 py-3 text-[11px] font-bold focus:border-[var(--action-blue)] focus:bg-white outline-none transition-all uppercase"
                    placeholder="ADMIN"
                    value={auth.user}
                    onChange={e => setAuth({...auth, user: e.target.value})}
                  />
                </div>
                <div className="space-y-2">
                  <label className="label-micro">Gateway Password</label>
                  <input 
                    type="password"
                    className="w-full bg-slate-50 border border-slate-100 rounded-xl px-4 py-3 text-[11px] font-bold focus:border-[var(--action-blue)] focus:bg-white outline-none transition-all"
                    placeholder="••••••••"
                    value={auth.pass}
                    onChange={e => setAuth({...auth, pass: e.target.value})}
                  />
                </div>
                <button 
                  type="submit"
                  disabled={loading}
                  className="w-full btn-primary disabled:opacity-50 mt-4"
                >
                  {loading ? 'INITIALIZING...' : 'AUTHORIZE SESSION'}
                </button>
             </form>
           </div>
           
           <div className="mt-12 text-center">
              <p className="text-[10px] font-bold text-slate-300 uppercase tracking-widest">Eksses v1.2 / SaaS Production</p>
           </div>
        </div>
      </div>
    );
  }

  return (
    <div className="flex min-h-screen bg-[var(--subtle-gray)]">
      <Sidebar activeTab={activeTab} setActiveTab={setActiveTab} />
      
      <main className="flex-1 flex flex-col pb-24 lg:pb-0 overflow-hidden">
        {/* SaaS Viewport Header */}
        <header className="h-16 lg:h-20 bg-white border-b border-[var(--border-subtle)] flex items-center justify-between px-6 lg:px-10 sticky top-0 z-40 w-full shrink-0">
           <div className="flex items-center gap-3">
              <h2 className="text-lg font-black tracking-tighter text-[var(--core-navy)] uppercase">{activeTab}</h2>
              <div className="w-1 h-1 rounded-full bg-slate-200" />
              <span className="label-micro opacity-40">Network Command</span>
           </div>

           <div className="flex items-center gap-4">
              <div className="hidden sm:flex items-center gap-2 bg-slate-50 border border-slate-100 px-3 py-1.5 rounded-full">
                <div className={`w-1.5 h-1.5 rounded-full ${isConnected ? 'bg-[var(--success)] animate-pulse' : 'bg-[var(--error)]'}`} />
                <span className="text-[9px] font-black uppercase text-slate-500">
                  {isConnected ? 'Pulse Nominal' : 'Link Interrupted'}
                </span>
              </div>
           </div>
        </header>

        {/* Scalable Activity Surface */}
        <section className="p-6 lg:p-10 max-w-7xl mx-auto w-full flex-1 overflow-y-auto">
          {activeTab === 'dashboard' && <Dashboard />}
          {activeTab === 'transactions' && <Transactions />}
          {activeTab === 'fleet' && <Fleet />}
          {activeTab === 'scripts' && <Scripts />}
          {activeTab === 'registry' && <Registry />}
          {activeTab === 'developer' && <Developers />}
          {activeTab === 'debug' && <Debug />}
        </section>

        <BottomDock activeTab={activeTab} setActiveTab={setActiveTab} />
      </main>
    </div>
  );
};

export default App;
