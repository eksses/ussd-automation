import React from 'react';
import { Layout, Smartphone, Receipt, FileCode, Shield, Terminal, Zap } from 'lucide-react';

const BottomDock = ({ activeTab, setActiveTab }) => {
  const tabs = [
    { id: 'dashboard', icon: Layout },
    { id: 'fleet', icon: Smartphone },
    { id: 'payments', icon: Receipt },
    { id: 'registry', icon: Shield },
    { id: 'debug', icon: Terminal },
  ];

  return (
    <div className="fixed bottom-0 left-0 right-0 lg:hidden z-50">
      <div className="mx-4 mb-4 safe-bottom">
        <div className="bg-white/80 backdrop-blur-xl border border-[var(--border-subtle)] rounded-2xl h-16 flex items-center justify-around px-2 shadow-2xl">
          {tabs.map((tab) => {
            const Icon = tab.icon;
            const isActive = activeTab === tab.id;
            
            return (
              <button
                key={tab.id}
                onClick={() => setActiveTab(tab.id)}
                className={`flex flex-col items-center justify-center w-12 h-12 rounded-xl transition-all duration-300 ${
                  isActive ? 'bg-[var(--action-blue)] text-white scale-110 shadow-lg shadow-blue-500/30' : 'text-[var(--slate-400)] active:bg-gray-100'
                }`}
              >
                <Icon size={20} strokeWidth={isActive ? 2.5 : 2} />
              </button>
            );
          })}
          
          <button 
            onClick={() => setActiveTab('scripts')}
            className={`flex items-center justify-center w-12 h-12 rounded-xl border-2 border-dashed border-[var(--border-subtle)] text-[var(--slate-400)] ${
              activeTab === 'scripts' ? 'border-[var(--action-blue)] text-[var(--action-blue)]' : ''
            }`}
          >
            <Zap size={20} />
          </button>
        </div>
      </div>
    </div>
  );
};

export default BottomDock;
