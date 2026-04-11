import React from 'react';
import { Layout, Smartphone, FileCode, Receipt, Terminal } from 'lucide-react';

const BottomNav = ({ activeTab, setActiveTab }) => {
  const menuItems = [
    { id: 'dashboard', icon: Layout },
    { id: 'fleet', icon: Smartphone },
    { id: 'payments', icon: Receipt },
    { id: 'scripts', icon: FileCode },
    { id: 'registry', icon: Shield },
    { id: 'debug', icon: Terminal },
  ];

  return (
    <nav className="lg:hidden fixed bottom-0 left-0 right-0 bg-noir-black border-t border-border-dim z-50 flex items-center justify-around p-4 safe-area-bottom">
      {menuItems.map((item) => (
        <button
          key={item.id}
          onClick={() => setActiveTab(item.id)}
          className={`flex flex-col items-center justify-center transition-all ${
            activeTab === item.id ? 'text-emerald-accent' : 'text-slate-500'
          }`}
        >
          <item.icon size={22} strokeWidth={activeTab === item.id ? 2.5 : 2} />
        </button>
      ))}
    </nav>
  );
};

export default BottomNav;
