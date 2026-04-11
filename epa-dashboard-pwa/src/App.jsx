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
    connect();
  }, []);

  if (!user) {
    return (
      <div className="min-h-screen bg-[var(--subtle-gray)] flex items-center justify-center p-6">
        <div className="w-full max-w-md animate-in fade-in zoom-in-95 duration-500">
           <div className="text-center mb-10">
              <div className="w-16 h-16 bg-[var(--action-blue)] rounded-3xl mx-auto flex items-center justify-center text-white mb-6 shadow-xl shadow-blue-500/20">
                <ShieldCheck size={32} />
              </div>
              <h1 className="text-3xl font-extrabold tracking-tight text-[var(--core-navy)]">Eksses_Gate</h1>
              <p className="text-[var(--slate-600)] mt-2 font-medium">Enterprise Payment Command</p>
           </div>

           <div className="bg-white border border-[var(--border-subtle)] rounded-2xl p-8 shadow-[0_8px_30px_rgb(0,0,0,0.04)]">
             <div className="space-y-5">
                <div className="space-y-1.5">
                  <label className="text-[10px] font-black uppercase tracking-widest text-[var(--slate-400)] ml-1">Access_Identifier</label>
                  <input 
                    className="w-full bg-[var(--subtle-gray)] border border-[var(--border-subtle)] rounded-xl p-4 text-sm focus:border-[var(--action-blue)] focus:ring-2 focus:ring-blue-500/10 outline-none transition-all"
                    placeholder="Enter ID..."
                    value={credentials.username}
                    onChange={e => setCredentials({...credentials, username: e.target.value})}
                  />
                </div>
                <div className="space-y-1.5">
                  <label className="text-[10px] font-black uppercase tracking-widest text-[var(--slate-400)] ml-1">Security_Key</label>
                  <input 
                    type="password"
                    className="w-full bg-[var(--subtle-gray)] border border-[var(--border-subtle)] rounded-xl p-4 text-sm focus:border-[var(--action-blue)] focus:ring-2 focus:ring-blue-500/10 outline-none transition-all"
                    placeholder="••••••••"
                    value={credentials.password}
                    onChange={e => setCredentials({...credentials, password: e.target.value})}
                  />
                </div>
                <button 
                  onClick={() => login(credentials.username, credentials.password)}
                  className="w-full btn-primary flex items-center justify-center gap-2 mt-4"
                >
                  <LogIn size={18} strokeWidth={2.5} /> INITIALIZE_SESSION
                </button>
             </div>
           </div>
           
           <p className="text-center mt-10 text-[10px] text-[var(--slate-400)] uppercase font-bold tracking-[0.2em]">Secured_By_Eksses_Protocol</p>
        </div>
      </div>
    );
  }

  return (
    <div className="flex min-h-screen bg-[var(--subtle-gray)]">
      <Sidebar activeTab={activeTab} setActiveTab={setActiveTab} />
      
      <main className="flex-1 flex flex-col pb-24 lg:pb-0">
        {/* Universal Header */}
        <header className="h-16 lg:h-20 bg-white/60 backdrop-blur-md border-b border-[var(--border-subtle)] flex items-center justify-between px-6 lg:px-10 sticky top-0 z-40">
           <div className="flex items-center gap-4 lg:hidden">
              <div className="w-8 h-8 bg-[var(--action-blue)] rounded-lg flex items-center justify-center text-white font-bold text-xs shadow-lg shadow-blue-500/20">E</div>
              <h2 className="text-sm font-bold uppercase tracking-tight text-[var(--core-navy)]">{activeTab}</h2>
           </div>
           
           <div className="hidden lg:flex items-center gap-2">
              <h2 className="text-xl font-extrabold tracking-tight text-[var(--core-navy)] capitalize">{activeTab.replace('_', ' ')}</h2>
              <div className="w-1.5 h-1.5 rounded-full bg-gray-300 mx-2" />
              <span className="text-xs font-bold text-[var(--slate-400)] uppercase tracking-widest">Network_Terminal</span>
           </div>

           <div className="flex items-center gap-4">
              <div className="flex items-center gap-2 bg-white border border-[var(--border-subtle)] px-3 py-1.5 rounded-full shadow-sm">
                <div className={`w-1.5 h-1.5 rounded-full ${isConnected ? 'bg-[var(--success)] animate-pulse' : 'bg-[var(--error)]'}`} />
                <span className="text-[9px] font-black uppercase tracking-widest text-[var(--slate-600)]">
                  {isConnected ? 'LIVE_STREAM' : 'DISCONNECTED'}
                </span>
                {isConnected ? <Wifi size={10} className="text-[var(--success)]" /> : <WifiOff size={10} className="text-[var(--error)]" />}
              </div>
              <button className="w-8 h-8 lg:w-10 lg:h-10 rounded-full bg-white border border-[var(--border-subtle)] flex items-center justify-center text-[var(--slate-600)] hover:bg-gray-50 transition-colors">
                <Bell size={16} />
              </button>
           </div>
        </header>

        {/* Dynamic Viewport */}
        <section className="p-4 lg:p-10 max-w-7xl mx-auto w-full animate-in fade-in slide-in-from-bottom-4 duration-700">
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
