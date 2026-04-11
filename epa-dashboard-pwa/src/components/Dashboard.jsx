import React from 'react';
import { Activity, Smartphone, CheckCircle, Zap, ArrowUpRight, TrendingUp } from 'lucide-react';
import useStore from '../store/useStore';

const Dashboard = () => {
  const { devices, payments, logs } = useStore();

  const primaryStats = [
    { label: 'Settlement Volume', value: `TK ${payments.reduce((acc, p) => acc + parseFloat(p.amount || 0), 0).toFixed(2)}`, trend: '+12.5%' },
    { label: 'Active Nodes', value: devices.length, trend: 'Online' },
  ];

  return (
    <div className="animate-in fade-in slide-in-from-bottom-2 duration-700 pb-10 space-y-4">
      
      {/* High-Density Framed Stats */}
      <div className="native-surface grid grid-cols-2 divide-x divide-slate-50 !p-0">
        {primaryStats.map((stat, i) => (
          <div key={i} className="px-4 py-5 lg:p-10">
            <p className="label-micro mb-2">{stat.label}</p>
            <div className="flex items-center justify-between">
              <h3 className="text-finance leading-none">
                {stat.value}
              </h3>
              <div className="label-micro !text-[var(--success)] flex items-center gap-0.5 opacity-60">
                 <ArrowUpRight size={8} /> {stat.trend}
              </div>
            </div>
          </div>
        ))}
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 lg:gap-10 items-start">
        
        {/* Real-Time Telemetry - Framed Integrated List */}
        <div className="lg:col-span-8 space-y-3">
          <div className="flex items-center justify-between px-1">
            <h4 className="label-micro text-[var(--core-navy)] flex items-center gap-2">
               <div className="w-1 h-1 rounded-full bg-[var(--action-blue)] animate-pulse" />
               Gateway Buffer
            </h4>
            <span className="label-micro !text-blue-400">Live Monitor</span>
          </div>

          <div className="native-surface lg:rounded-2xl shadow-sm !p-0">
            <div className="divide-y divide-slate-50">
              {logs.length === 0 ? (
                <div className="py-24 flex flex-col items-center justify-center bg-white opacity-20">
                  <Activity size={24} className="mb-3" />
                  <span className="label-micro">Handshaking...</span>
                </div>
              ) : (
                logs.map((log, i) => (
                  <div key={i} className="list-item-native !py-3 !px-5 flex items-start">
                    <div className="flex-1 min-w-0 pr-4">
                      <div className="flex items-center gap-2 mb-1">
                         <span className="label-micro text-[var(--action-blue)]">
                             {log.type || 'PROTOCOL'}
                         </span>
                         <span className="text-[7px] font-black text-slate-200 font-mono">
                            {new Date().toLocaleTimeString([], { hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' })}
                         </span>
                      </div>
                      <p className="text-[10px] text-[var(--slate-600)] font-mono leading-tight break-all">
                        {JSON.stringify(log)}
                      </p>
                    </div>
                    <div className="flex items-center gap-1 shrink-0 pt-0.5">
                       <span className="label-micro !text-[var(--success)] opacity-40 italic">Sync</span>
                    </div>
                  </div>
                ))
              )}
            </div>
          </div>
        </div>

        {/* Health Module - Framed Card Style */}
        <div className="lg:col-span-4 mt-2 lg:mt-0">
           <div className="native-surface space-y-6">
              <div className="flex items-center gap-3">
                 <Activity size={14} className="text-[var(--action-blue)]" strokeWidth={3} />
                 <h5 className="label-micro text-[var(--core-navy)]">Health Node</h5>
              </div>
              <div className="space-y-4">
                 <div className="space-y-2">
                    <div className="flex justify-between items-center">
                       <span className="label-micro">Engine Stability</span>
                       <span className="label-micro !text-[var(--success)]">Nominal</span>
                    </div>
                    <div className="w-full bg-slate-100 h-1 rounded-full overflow-hidden">
                       <div className="bg-[var(--success)] h-full w-[98%]" />
                    </div>
                 </div>
                 <div className="flex justify-between items-center bg-slate-50 p-4 rounded-xl border border-slate-100">
                    <span className="label-micro">Packet Latency</span>
                    <span className="text-[11px] font-black text-[var(--core-navy)] font-mono">122ms</span>
                 </div>
              </div>
           </div>
        </div>

      </div>
    </div>
  );
};

export default Dashboard;

