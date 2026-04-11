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
      title: 'Settlement',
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
    <aside className="w-64 bg-[var(--core-navy)] h-screen sticky top-0 flex flex-col p-8 hidden lg:flex border-r border-white/5">
      <div className="flex items-center gap-3 mb-10 px-1">
        <div className="w-8 h-8 bg-[var(--action-blue)] rounded-lg flex items-center justify-center text-white font-black text-xs shadow-lg shadow-blue-500/20">E</div>
        <span className="text-white font-black tracking-tighter text-xl">EPA</span>
      </div>

      <nav className="flex-1 space-y-8">
        {groups.map((group) => (
          <div key={group.title} className="space-y-3">
            <h5 className="label-micro !text-blue-300/20 pl-1">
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
                    className={`w-full flex items-center gap-3 px-3.5 py-2 rounded-xl text-[10px] font-black transition-all duration-300 uppercase tracking-tight ${
                      isActive 
                        ? 'bg-[var(--action-blue)] text-white shadow-xl shadow-blue-500/10' 
                        : 'text-slate-500 hover:text-white hover:bg-white/5'
                    }`}
                  >
                    <Icon size={14} strokeWidth={isActive ? 3 : 2} />
                    {item.label}
                  </button>
                );
              })}
            </div>
          </div>
        ))}
      </nav>

      <div className="pt-6 border-t border-white/5 space-y-1">
        <button className="w-full h-10 px-4 rounded-xl flex items-center gap-3 label-micro !text-slate-500 hover:text-white hover:bg-white/5 transition-all">
          <Settings size={12} strokeWidth={3} /> SYSTEM
        </button>
        <button className="w-full h-10 px-4 rounded-xl flex items-center gap-3 label-micro !text-slate-500 hover:text-white hover:bg-white/5 transition-all">
          <HelpCircle size={12} strokeWidth={3} /> SUPPORT
        </button>
      </div>
    </aside>
  );
};

export default Sidebar;
