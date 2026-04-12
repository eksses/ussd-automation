import React from 'react';
import { 
  LayoutGrid, 
  ArrowRightLeft, 
  Smartphone, 
  Cpu, 
  ShieldCheck, 
  Zap, 
  Terminal, 
  Key,
  Database
} from 'lucide-react';

const Sidebar = ({ activeTab, setActiveTab }) => {
  const menuItems = [
    { id: 'dashboard', label: 'Monitor', icon: LayoutGrid, group: 'Operations' },
    { id: 'transactions', label: 'Ledger', icon: ArrowRightLeft, group: 'Operations' },
    { id: 'fleet', label: 'Fleet Nodes', icon: Smartphone, group: 'Operations' },
    
    { id: 'scripts', label: 'Protocols', icon: Cpu, group: 'Engineering' },
    { id: 'registry', label: 'Extraction', icon: Database, group: 'Engineering' },
    { id: 'developer', label: 'API & Keys', icon: Key, group: 'Engineering' },
    { id: 'debug', label: 'Live Console', icon: Terminal, group: 'Engineering' },
  ];

  const groups = ['Operations', 'Engineering'];

  return (
    <aside className="hidden lg:flex w-64 h-screen bg-white border-r border-[var(--border-subtle)] flex-col sticky top-0 shrink-0">
      <div className="p-8">
        <div className="flex items-center gap-3 mb-10">
           <div className="w-9 h-9 bg-[var(--core-navy)] rounded-xl flex items-center justify-center text-white shadow-lg">
             <ShieldCheck size={18} strokeWidth={2.5} />
           </div>
           <div>
             <h1 className="text-sm font-black tracking-tighter text-[var(--core-navy)] uppercase leading-none">Eksses Gate</h1>
             <p className="text-[9px] font-extrabold text-[var(--slate-400)] uppercase tracking-widest mt-1">Enterprise</p>
           </div>
        </div>

        <nav className="space-y-8">
          {groups.map(group => (
            <div key={group} className="space-y-3">
              <h3 className="label-micro px-3">{group}</h3>
              <div className="space-y-1">
                {menuItems.filter(item => item.group === group).map((item) => (
                  <button
                    key={item.id}
                    onClick={() => setActiveTab(item.id)}
                    className={`sidebar-link w-full ${activeTab === item.id ? 'active' : ''}`}
                  >
                    <item.icon size={16} strokeWidth={activeTab === item.id ? 2.5 : 2} />
                    <span>{item.label}</span>
                  </button>
                ))}
              </div>
            </div>
          ))}
        </nav>
      </div>

      <div className="mt-auto p-8 border-t border-[var(--border-subtle)] bg-slate-50/30">
         <div className="flex items-center gap-3">
            <div className="w-8 h-8 rounded-full bg-white border border-slate-100 flex items-center justify-center shadow-sm">
                <Zap size={12} className="text-[var(--success)]" />
            </div>
            <div className="flex-1 min-w-0">
              <p className="text-[11px] font-black text-[var(--core-navy)] truncate uppercase">Admin Shell</p>
              <p className="text-[9px] font-bold text-[var(--slate-400)] uppercase">Live Session</p>
            </div>
         </div>
      </div>
    </aside>
  );
};

export default Sidebar;
