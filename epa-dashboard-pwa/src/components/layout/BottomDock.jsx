import React from 'react';
import { Layout, Smartphone, Receipt, FileCode, Shield, Terminal, Zap } from 'lucide-react';

const BottomDock = ({ activeTab, setActiveTab }) => {
  const tabs = [
    { id: 'dashboard', icon: Layout },
    { id: 'fleet', icon: Smartphone },
    { id: 'payments', icon: Receipt },
    { id: 'registry', icon: Shield },
    { id: 'scripts', icon: Zap },
    { id: 'debug', icon: Terminal },
  ];

  return (
    <div className="fixed bottom-0 left-0 right-0 lg:hidden z-50">
      <div className="mx-[var(--mobile-px)] mb-4 safe-bottom">
        <div className="bg-white/95 backdrop-blur-xl border border-[var(--border-subtle)] rounded-2xl h-14 flex items-center justify-around px-2 shadow-[0_15px_40px_rgba(0,0,0,0.12)]">
          {tabs.map((tab) => {
            const Icon = tab.icon;
            const isActive = activeTab === tab.id;
            
            return (
              <button
                key={tab.id}
                onClick={() => setActiveTab(tab.id)}
                className={`flex flex-col items-center justify-center w-10 h-10 rounded-xl transition-all duration-300 relative ${
                  isActive ? 'text-[var(--action-blue)] bg-blue-50/10' : 'text-slate-300'
                }`}
              >
                <Icon size={16} strokeWidth={isActive ? 3 : 2} />
                {isActive && (
                   <div className="absolute -bottom-0.5 w-1 h-1 rounded-full bg-[var(--action-blue)] shadow-[0_0_8px_rgba(26,115,232,0.8)]" />
                )}
              </button>
            );
          })}
        </div>
      </div>
    </div>
  );
};

export default BottomDock;
