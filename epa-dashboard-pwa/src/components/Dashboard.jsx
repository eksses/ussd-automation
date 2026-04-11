import React from 'react';
import { Activity, Smartphone, CheckCircle, Zap, ArrowUpRight, TrendingUp } from 'lucide-react';
import useStore from '../store/useStore';

const Dashboard = () => {
  const { devices, payments, logs, isConnected } = useStore();

  const primaryStats = [
    { label: 'Settlement_Volume', value: `TK ${payments.reduce((acc, p) => acc + parseFloat(p.amount || 0), 0).toFixed(2)}`, trend: '+12.5%', color: 'var(--action-blue)' },
    { label: 'Active_Nodes', value: devices.length, trend: 'Online', color: 'var(--success)' },
  ];

  return (
    <div className="space-y-8 lg:space-y-12 animate-in fade-in slide-in-from-bottom-4 duration-700">
      
      {/* High-Impact Top Stats */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6 lg:gap-10">
        {primaryStats.map((stat, i) => (
          <div key={i} className="card-premium border-none !p-8 relative overflow-hidden group">
            <div className="absolute top-0 right-0 p-4 opacity-10 group-hover:opacity-20 transition-opacity">
               <TrendingUp size={80} />
            </div>
            <p className="text-[10px] font-black uppercase tracking-[0.2em] text-[var(--slate-400)] mb-2">{stat.label}</p>
            <div className="flex items-baseline gap-4">
              <h3 className="text-4xl lg:text-5xl font-extrabold tracking-tighter text-[var(--core-navy)] text-finance leading-none">
                {stat.value}
              </h3>
              <span className="text-xs font-bold text-[var(--success)] flex items-center gap-1">
                <ArrowUpRight size={14} /> {stat.trend}
              </span>
            </div>
          </div>
        ))}
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-8 lg:gap-10 items-start">
        
        {/* Real-Time Telemetry Feed (Asymmetrical - 65%) */}
        <div className="lg:col-span-8 space-y-4">
          <div className="flex items-center justify-between px-2">
            <h4 className="text-[11px] font-black uppercase tracking-[0.15em] text-[var(--core-navy)] flex items-center gap-2">
               <div className="w-1.5 h-1.5 rounded-full bg-[var(--action-blue)] animate-pulse" />
               Inbound_Gate_Telemetry
            </h4>
            <span className="text-[9px] font-bold text-[var(--slate-400)] uppercase tracking-widest">Live_Buffer_X82</span>
          </div>

          <div className="bg-white border border-[var(--border-subtle)] rounded-2xl p-6 min-h-[400px] shadow-sm relative overflow-hidden">
            <div className="absolute inset-0 bg-gradient-to-b from-transparent to-white/40 pointer-events-none" />
            <div className="space-y-6 relative overflow-y-auto max-h-[500px] pr-2 custom-scrollbar">
              {logs.length === 0 ? (
                <div className="h-[300px] flex items-center justify-center text-[var(--slate-400)] text-sm italic font-medium">
                  Awaiting gateway handshake...
                </div>
              ) : (
                logs.map((log, i) => (
                  <div key={i} className="flex gap-4 items-start group">
                    <div className="pt-1.5">
                      <div className="w-1 h-1 rounded-full bg-[var(--border-subtle)] group-hover:bg-[var(--action-blue)] transition-colors" />
                    </div>
                    <div className="flex-1 space-y-1">
                      <div className="flex items-center justify-between">
                         <span className="text-[10px] font-bold text-[var(--slate-400)] uppercase tracking-widest">
                            EVENT_{log.type || 'RAW_PACKET'}
                         </span>
                         <span className="text-[10px] font-medium text-[var(--slate-400)] font-mono">
                            {new Date().toLocaleTimeString()}
                         </span>
                      </div>
                      <div className="bg-[var(--subtle-gray)] p-3 rounded-lg border border-transparent group-hover:border-[var(--border-subtle)] group-hover:bg-white transition-all">
                        <p className="text-[11px] text-[var(--slate-600)] font-mono break-all leading-relaxed">
                          {JSON.stringify(log)}
                        </p>
                      </div>
                    </div>
                  </div>
                ))
              )}
            </div>
          </div>
        </div>

        {/* Secondary Widgets (Asymmetrical - 35%) */}
        <div className="lg:col-span-4 space-y-6 lg:mt-8">
           <div className="card-minimal bg-white border border-[var(--border-subtle)] rounded-xl p-6 shadow-sm">
              <div className="flex items-center gap-3 mb-4">
                 <div className="w-8 h-8 rounded-lg bg-blue-50 flex items-center justify-center text-[var(--action-blue)]">
                    <Activity size={18} />
                 </div>
                 <h5 className="text-[11px] font-black uppercase tracking-widest text-[var(--core-navy)]">System_Health</h5>
              </div>
              <div className="space-y-4">
                 <div className="flex justify-between items-center">
                    <span className="text-xs text-[var(--slate-600)] font-medium">Core Engine</span>
                    <span className="text-xs font-bold text-[var(--success)]">Operational</span>
                 </div>
                 <div className="w-full bg-gray-100 h-1 rounded-full overflow-hidden">
                    <div className="bg-[var(--success)] h-full w-[98%]" />
                 </div>
                 <div className="flex justify-between items-center mt-2">
                    <span className="text-xs text-[var(--slate-600)] font-medium">API Latency</span>
                    <span className="text-xs font-bold text-[var(--core-navy)] text-finance">122ms</span>
                 </div>
              </div>
           </div>

           <div className="card-minimal bg-[var(--core-navy)] rounded-xl p-6 shadow-xl text-white">
              <h5 className="text-[10px] font-black uppercase tracking-[0.2em] text-blue-300/60 mb-4">Merchant_Node_V1</h5>
              <div className="space-y-2">
                 <p className="text-xs font-medium text-blue-100/80">Active since last patch</p>
                 <button className="w-full bg-white/10 hover:bg-white/20 transition-colors py-2 rounded-lg text-xs font-bold uppercase tracking-widest">
                    Quick_Export
                 </button>
              </div>
           </div>
        </div>

      </div>
    </div>
  );
};

export default Dashboard;

