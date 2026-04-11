import React from 'react';
import { 
  Layout, Smartphone, Receipt, FileCode, Shield, Terminal, 
  Settings, HelpCircle 
} from 'lucide-react';

const Sidebar = ({ activeTab, setActiveTab }) => {
  const groups = [
    {
      title: 'Operations',
      items: [
        { id: 'dashboard', label: 'Monitor', icon: Layout },
        { id: 'fleet', label: 'Fleet Nodes', icon: Smartphone },
      ]
    },
    {
      title: 'Processing',
      items: [
        { id: 'payments', label: 'Verified', icon: Receipt },
        { id: 'registry', label: 'Extraction', icon: Shield },
      ]
    },
    {
      title: 'Engineering',
      items: [
        { id: 'scripts', label: 'Protocols', icon: FileCode },
        { id: 'debug', label: 'Terminal', icon: Terminal },
      ]
    }
  ];

  return (
    <aside className="w-64 bg-[var(--core-navy)] h-screen sticky top-0 flex flex-col p-6 hidden lg:flex">
      <div className="flex items-center gap-3 mb-12 px-2">
        <div className="w-8 h-8 bg-[var(--action-blue)] rounded-lg flex items-center justify-center text-white font-bold">E</div>
        <span className="text-white font-bold tracking-tight text-lg">Eksses_Gate</span>
      </div>

      <nav className="flex-1 space-y-10">
        {groups.map((group) => (
          <div key={group.title} className="space-y-4">
            <h5 className="text-[10px] font-black uppercase tracking-[0.2em] text-slate-500 pl-2">
              {group.title}
            </h5>
            <div className="space-y-1">
              {group.items.map((item) => {
                const Icon = item.icon;
                const isActive = activeTab === item.id;
                return (
                  <button
                    key={item.id}
                    onClick={() => setActiveTab(item.id)}
                    className={`w-full flex items-center gap-3 px-3 py-2.5 rounded-lg text-sm font-medium transition-all duration-200 ${
                      isActive 
                        ? 'bg-[var(--action-blue)] text-white shadow-lg shadow-blue-500/20' 
                        : 'text-slate-400 hover:text-white hover:bg-white/5'
                    }`}
                  >
                    <Icon size={18} />
                    {item.label}
                  </button>
                );
              })}
            </div>
          </div>
        ))}
      </nav>

      <div className="pt-6 border-t border-white/5 space-y-2">
        <button className="w-full flex items-center gap-3 px-3 py-2 text-xs text-slate-500 hover:text-white transition-colors">
          <Settings size={14} /> System Config
        </button>
        <button className="w-full flex items-center gap-3 px-3 py-2 text-xs text-slate-500 hover:text-white transition-colors">
          <HelpCircle size={14} /> API Docs
        </button>
      </div>
    </aside>
  );
};

export default Sidebar;
