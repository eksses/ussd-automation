import React, { useEffect } from 'react';
import { Smartphone, Signal, Battery, RefreshCw, ChevronRight, Activity } from 'lucide-react';
import useStore from '../store/useStore';

const Fleet = () => {
  const { devices, setDevices } = useStore();

  const fetchDevices = async () => {
    try {
      const baseUrl = import.meta.env.VITE_API_BASE_URL || 'http://localhost:3000';
      const res = await fetch(`${baseUrl}/api/devices`);
      const data = await res.json();
      setDevices(data.devices || []);
    } catch (err) {
      console.error("Fleet Fetch Error", err);
    }
  };

  useEffect(() => {
    fetchDevices();
  }, []);

  return (
    <div className="space-y-8 animate-in fade-in slide-in-from-bottom-4 duration-700">
      <div className="flex items-center justify-between px-2">
        <div className="space-y-1">
          <h3 className="text-2xl font-bold tracking-tight text-[var(--core-navy)]">Fleet_Registry</h3>
          <p className="text-[10px] font-black text-[var(--slate-400)] uppercase tracking-widest">{devices.length} Nodes Active</p>
        </div>
        <button 
          onClick={fetchDevices}
          className="w-10 h-10 border border-[var(--border-subtle)] bg-white rounded-xl flex items-center justify-center text-[var(--slate-600)] hover:text-[var(--action-blue)] active:scale-95 transition-all shadow-sm"
        >
          <RefreshCw size={18} />
        </button>
      </div>

      <div className="space-y-4">
        {devices.length === 0 ? (
          <div className="py-20 text-center card-premium border-dashed border-2">
            <Smartphone size={40} className="mx-auto text-gray-200 mb-4" />
            <p className="text-sm font-medium text-[var(--slate-400)] italic">Awaiting node heartbeats...</p>
          </div>
        ) : (
          devices.map((devId) => (
            <div key={devId} className="card-premium flex items-center justify-between group hover:border-[var(--action-blue)] active:bg-gray-50 transition-all cursor-pointer">
              <div className="flex items-center gap-5">
                <div className="w-12 h-12 rounded-2xl bg-[var(--subtle-gray)] flex items-center justify-center text-[var(--core-navy)] group-hover:bg-blue-50 group-hover:text-[var(--action-blue)] transition-colors">
                  <Smartphone size={24} />
                </div>
                <div>
                   <h4 className="text-sm font-bold tracking-tight text-[var(--core-navy)]">{devId}</h4>
                   <div className="flex items-center gap-3 mt-1">
                      <div className="flex items-center gap-1.5 px-2 py-0.5 rounded-full bg-emerald-50 text-[9px] font-black text-[var(--success)] uppercase tracking-wider">
                         <div className="w-1 h-1 rounded-full bg-[var(--success)] animate-pulse" />
                         Active_Link
                      </div>
                      <div className="flex items-center gap-2 text-slate-300">
                         <Signal size={12} />
                         <Battery size={12} />
                      </div>
                   </div>
                </div>
              </div>
              
              <div className="flex items-center gap-6">
                <div className="hidden sm:block text-right">
                   <p className="text-[9px] font-black text-[var(--slate-400)] uppercase tracking-widest leading-none mb-1">Last_Pulse</p>
                   <p className="text-[11px] font-mono font-bold text-[var(--slate-600)]">SEC_0.02</p>
                </div>
                <ChevronRight size={20} className="text-[var(--slate-400)] group-hover:text-[var(--action-blue)] transition-colors" />
              </div>
            </div>
          ))
        )}
      </div>

      {/* Auxiliary Node Info - Asymmetrical Desktop Element */}
      <div className="hidden lg:grid grid-cols-2 gap-8 pt-6">
         <div className="p-8 rounded-2xl bg-white border border-[var(--border-subtle)] space-y-4">
            <div className="flex items-center gap-3 text-[var(--action-blue)] font-black uppercase tracking-[0.2em] text-[10px]">
               <Activity size={16} /> Cluster_Metrics
            </div>
            <p className="text-sm text-[var(--slate-600)] leading-relaxed">
               All nodes are currently reporting stable heartbeat patterns. Latency is within acceptable merchant thresholds.
            </p>
         </div>
         <div className="p-8 rounded-2xl bg-[var(--core-navy)] text-white/90 space-y-4">
            <h5 className="text-[10px] font-black uppercase tracking-[0.2em] text-blue-300/60">Registry_Status</h5>
            <div className="flex justify-between items-end">
               <span className="text-2xl font-bold tracking-tighter">ENCRYPTED</span>
               <div className="px-2 py-1 rounded bg-white/10 text-[8px] font-black">STABLE_RELAY</div>
            </div>
         </div>
      </div>
    </div>
  );
};

export default Fleet;

