import React, { useState, useEffect } from 'react';
import { Layout, Smartphone, FileCode, Receipt, Shield, Terminal, Zap, Menu, X, Plus } from 'lucide-react';
import useStore from './store/useStore';
import Dashboard from './components/Dashboard';
import Methods from './components/Methods';
import Scripts from './components/Scripts';

const App = () => {
  const [activeTab, setActiveTab] = useState('dashboard');
  const [isLogin, setIsLogin] = useState(false);
  const [auth, setAuth] = useState({ user: '', pass: '' });
  const [sidebarOpen, setSidebarOpen] = useState(false);
  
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
    // Connect to Rust gateway (configurable via .env)
    const wsUrl = import.meta.env.VITE_WS_BASE_URL || 'ws://localhost:3000';
    const ws = new WebSocket(`${wsUrl}/ui`);
    ws.onopen = () => setConnected(true);
    ws.onclose = () => setConnected(false);
    ws.onmessage = (e) => {
      const data = JSON.parse(e.data);
      addLog(data);
    };
    return () => ws.close();
  }, []);


  if (!isLogin) {
    return (
      <div className="min-h-screen flex items-center justify-center p-6 bg-card-gradient">
        <div className="w-full max-w-md glass p-8 rounded-3xl teal-glow animate-in fade-in slide-in-from-bottom-8 duration-700">
          <div className="flex flex-col items-center mb-8">
            <div className="w-16 h-16 bg-teal-500/20 rounded-2xl flex items-center justify-center mb-4">
              <Shield className="text-teal-400 w-8 h-8" />
            </div>
            <h1 className="text-2xl font-bold tracking-tight text-white">EPA Gateway</h1>
            <p className="text-slate-400 text-sm">Secure Management Portal</p>
          </div>
          <form onSubmit={handleLogin} className="space-y-4">
            <input 
              type="text" placeholder="Username" 
              className="w-full bg-slate-900/50 border border-white/5 rounded-xl px-4 py-3 focus:outline-none focus:border-teal-500/50 transition-colors"
              value={auth.user} onChange={e => setAuth({...auth, user: e.target.value})}
            />
            <input 
              type="password" placeholder="Password" 
              className="w-full bg-slate-900/50 border border-white/5 rounded-xl px-4 py-3 focus:outline-none focus:border-teal-500/50 transition-colors"
              value={auth.pass} onChange={e => setAuth({...auth, pass: e.target.value})}
            />
            <button className="w-full bg-teal-500 hover:bg-teal-400 text-slate-900 font-bold py-3 rounded-xl transition-all active:scale-95">
              Access Dashboard
            </button>
          </form>
        </div>
      </div>
    );
  }

  const tabs = [
    { id: 'dashboard', label: 'Monitor', icon: Zap },
    { id: 'methods', label: 'Verification', icon: Shield },
    { id: 'scripts', label: 'Scripts', icon: FileCode },
  ];

  return (
    <div className="min-h-screen text-slate-200">
      {/* Sidebar / Overlay */}
      <div className={`fixed inset-0 z-40 transition-opacity duration-300 lg:hidden ${sidebarOpen ? 'opacity-100 bg-black/60' : 'opacity-0 pointer-events-none'}`} onClick={() => setSidebarOpen(false)} />
      
      <div className={`fixed inset-y-0 left-0 z-50 w-64 glass transform transition-transform duration-300 lg:translate-x-0 ${sidebarOpen ? 'translate-x-0' : '-translate-x-full'}`}>
        <div className="flex flex-col h-full p-6">
          <div className="flex items-center gap-3 mb-10 px-2 lg:px-0">
            <div className="w-8 h-8 bg-teal-500 rounded-lg flex items-center justify-center">
              <span className="text-slate-900 font-bold text-xs">EPA</span>
            </div>
            <span className="font-bold text-lg text-white">Dashboard</span>
          </div>
          
          <nav className="flex-1 space-y-2">
            {tabs.map(tab => (
              <button
                key={tab.id}
                onClick={() => { setActiveTab(tab.id); setSidebarOpen(false); }}
                className={`w-full flex items-center gap-3 px-4 py-3 rounded-xl transition-all ${activeTab === tab.id ? 'bg-teal-500/10 text-teal-400 font-semibold border-l-4 border-teal-500' : 'text-slate-400 hover:text-slate-200 hover:bg-white/5'}`}
              >
                <tab.icon size={18} />
                {tab.label}
              </button>
            ))}
          </nav>

          <div className="p-4 rounded-2xl bg-slate-900/30 border border-white/5">
            <div className="flex items-center gap-3 mb-2">
              <div className={`w-2 h-2 rounded-full ${isConnected ? 'bg-teal-500 animate-pulse' : 'bg-red-500'}`} />
              <span className="text-xs font-medium">{isConnected ? 'System Online' : 'Connecting...'}</span>
            </div>
            <p className="text-[10px] text-slate-500 truncate mb-1" title={import.meta.env.VITE_WS_BASE_URL || 'ws://localhost:3000'}>
              Target: {import.meta.env.VITE_WS_BASE_URL || 'ws://localhost:3000'}
            </p>
            <p className="text-[10px] text-slate-500">Rust Core v1.1 • Node PWA v1.1</p>
          </div>
        </div>
      </div>

      {/* Main Content */}
      <div className="lg:pl-64 min-h-screen flex flex-col">
        <header className="sticky top-0 z-30 flex items-center justify-between p-4 lg:p-6 glass lg:bg-transparent">
          <button className="lg:hidden p-2 text-slate-400 hover:text-white" onClick={() => setSidebarOpen(true)}>
            <Menu size={24} />
          </button>
          
          <h2 className="text-lg font-bold capitalize lg:text-2xl">{activeTab}</h2>
          
          <div className="flex items-center gap-3">
             <div className="hidden sm:block text-right">
                <p className="text-sm font-medium leading-none">Samir Bhuiyan</p>
                <p className="text-xs text-slate-500">Super Admin</p>
             </div>
             <div className="w-10 h-10 rounded-full bg-slate-700 border border-white/10 flex items-center justify-center uppercase font-bold text-teal-400">sb</div>
          </div>
        </header>

        <main className="flex-1 p-4 lg:p-8 max-w-7xl w-full mx-auto">
          {activeTab === 'dashboard' && <Dashboard />}
          {activeTab === 'methods' && <Methods />}
          {activeTab === 'scripts' && <Scripts />}
        </main>
      </div>
    </div>
  );
};

export default App;
