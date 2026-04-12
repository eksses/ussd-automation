import React from 'react';
import { 
  Zap, 
  Activity, 
  ArrowUpRight, 
  ShieldCheck, 
  BarChart3, 
  History,
  TrendingUp,
  Cpu
} from 'lucide-react';
import useStore from '../store/useStore';

const Dashboard = () => {
  const { logs, devices, isConnected } = useStore();

  const metrics = [
    { label: 'Settlement Volume', val: '৳148,200 (demo)', change: '+12.5%', icon: BarChart3, color: 'text-blue-500' },
    { label: 'Active Nodes', val: devices.length, change: isConnected ? 'Pulse Active' : 'Link Out', icon: Zap, color: 'text-emerald-500' },
    { label: 'Integrity Rate', val: '99.8% (placeholder)', change: 'Nominal', icon: ShieldCheck, color: 'text-blue-600' }
  ];

  return (
    <div className="space-y-8 animate-in fade-in slide-in-from-bottom-4 duration-1000">
      
      {/* Metrics Row */}
      <div className="grid grid-cols-1 md:grid-cols-3 gap-6">
        {metrics.map((m, i) => (
          <div key={i} className="native-surface">
            <div className="flex items-center justify-between mb-4">
               <div className="p-2.5 rounded-xl bg-slate-50 text-[var(--core-navy)]">
                  <m.icon size={18} strokeWidth={2.5} />
               </div>
               <span className={`text-[9px] font-black uppercase px-2 py-1 rounded-md ${m.color === 'text-emerald-500' ? 'text-emerald-600 bg-emerald-50' : 'text-blue-600 bg-blue-50'}`}>
                  {m.change}
               </span>
            </div>
            <h4 className="label-micro mb-1">{m.label}</h4>
            <p className="text-2xl font-black tracking-tighter text-[var(--core-navy)]">{m.val}</p>
          </div>
        ))}
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-8">
        
        {/* Activity Stream */}
        <div className="lg:col-span-8 space-y-4">
           <div className="flex items-center justify-between px-1">
              <div className="flex items-center gap-2">
                 <div className="w-1.5 h-1.5 rounded-full bg-[var(--success)] animate-pulse" />
                 <h3 className="text-sm font-black uppercase tracking-tight text-[var(--core-navy)]">Activity Pulse</h3>
              </div>
              <button className="text-[9px] font-black text-[var(--slate-400)] hover:text-[var(--core-navy)] uppercase tracking-wider flex items-center gap-2">
                 <History size={12} />
                 Live Stream
              </button>
           </div>
           
           <div className="native-surface !p-0 overflow-hidden divide-y divide-slate-50">
             {logs.length === 0 ? (
               <div className="py-24 text-center bg-white">
                  <Activity size={32} className="mx-auto mb-4 text-slate-100" />
                  <p className="label-micro !text-slate-300">Listening to Protocol Signals...</p>
               </div>
             ) : (
               logs.slice(-6).reverse().map((log, i) => (
                 <div key={i} className="flex items-center gap-4 p-5 hover:bg-slate-50 transition-colors">
                    <div className="w-8 h-8 rounded-lg bg-slate-50 border border-slate-100 flex items-center justify-center text-[var(--slate-400)] text-[10px] font-black">
                       {log.type?.[0] || 'P'}
                    </div>
                    <div className="flex-1 min-w-0">
                       <p className="text-[10px] font-bold text-[var(--slate-400)] truncate uppercase mb-0.5">
                          {log.type || 'PROTOCOL_EVENT'}
                       </p>
                       <p className="text-[11px] font-black text-[var(--core-navy)] truncate leading-tight font-mono tracking-tight">
                          {log.body || log.response || JSON.stringify(log.data || log)}
                       </p>
                    </div>
                    <div className="text-right shrink-0">
                       <p className="text-[10px] font-black text-[var(--core-navy)]">
                          {log.timestamp ? new Date(log.timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                       </p>
                       <span className="text-[8px] font-bold text-[var(--success)] uppercase">Verified</span>
                    </div>
                 </div>
               ))
             )}
           </div>
        </div>

        {/* Fleet Sidebar */}
        <div className="lg:col-span-4 space-y-6">
           <div className="flex items-center justify-between px-1">
              <h3 className="text-sm font-black uppercase tracking-tight text-[var(--core-navy)]">Fleet Integrity</h3>
              <Cpu size={14} className="text-slate-300" />
           </div>
           
           <div className="native-surface space-y-3">
              {devices.length === 0 ? (
                <div className="py-10 text-center label-micro !text-slate-200 border-2 border-dashed border-slate-50 rounded-xl">
                   No Nodes Linked
                </div>
              ) : (
                devices.map(dev => (
                  <div key={dev} className="flex items-center justify-between p-3.5 bg-slate-50/50 rounded-xl border border-slate-100">
                     <div className="flex items-center gap-3">
                        <div className="w-1.5 h-1.5 rounded-full bg-emerald-500 shadow-[0_0_8px_rgba(16,185,129,0.4)]" />
                        <span className="text-[11px] font-black text-[var(--core-navy)] uppercase tracking-tight">
                           {dev.slice(-8)}
                        </span>
                     </div>
                     <span className="text-[8px] font-black text-emerald-600 uppercase">Active</span>
                  </div>
                ))
              )}
           </div>

           <div className="native-surface !bg-[var(--core-navy)] !text-white border-none relative overflow-hidden group">
              <div className="absolute top-0 right-0 p-8 opacity-5 group-hover:opacity-10 transition-opacity">
                 <ShieldCheck size={64} fill="white" />
              </div>
              <p className="label-micro !text-blue-200/40 mb-2">Protocol Shield</p>
              <h4 className="text-lg font-black mb-4 leading-tight tracking-tighter uppercase">End-to-End Enterprise Security Active</h4>
              <div className="flex items-center gap-2">
                 <div className="w-1.5 h-1.5 rounded-full bg-blue-400" />
                 <span className="text-[9px] font-black text-blue-200/60 uppercase">E2EE Protected</span>
              </div>
           </div>
        </div>

      </div>
    </div>
  );
};

export default Dashboard;
