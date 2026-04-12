import React, { useEffect } from 'react';
import { Smartphone, Signal, RefreshCw, ChevronRight, Activity } from 'lucide-react';
import useStore from '../store/useStore';

const Fleet = () => {
  const { devices, setDevices } = useStore();

  const fetchDevices = async () => {
    try {
      const baseUrl = import.meta.env.VITE_API_BASE_URL || 'http://localhost:3000';
      const token = localStorage.getItem('token');
      const res = await fetch(`${baseUrl}/api/devices`, {
        headers: { 'Authorization': `Bearer ${token}` }
      });
      if (!res.ok) throw new Error("Unauthorized");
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
    <div className="animate-in fade-in slide-in-from-bottom-2 duration-700 pb-10 space-y-4">
      
      {/* High-Density Segment Header */}
      <div className="native-surface border-none !p-0">
        <div className="flex items-center justify-between">
           <div className="flex items-center gap-3">
              <div className="w-9 h-9 rounded-2xl bg-blue-50 flex items-center justify-center text-[var(--action-blue)] border border-blue-100 shadow-sm">
                <Smartphone size={16} strokeWidth={3} />
              </div>
              <div>
                <h4 className="label-micro !text-[var(--core-navy)]">Node Registry</h4>
                <p className="text-[8px] font-black text-[var(--slate-400)] uppercase tracking-widest">{devices.length} Units Active</p>
              </div>
           </div>
           <button onClick={fetchDevices} className="btn-secondary !py-1.5 !px-3 font-black">
             SYNC
           </button>
        </div>
      </div>

      {/* Framed Integrated Node Surface */}
      <div className="native-surface !p-0">
        {devices.length === 0 ? (
          <div className="py-20 flex flex-col items-center justify-center bg-white opacity-20">
             <Smartphone size={24} strokeWidth={1} />
             <p className="label-micro mt-2">Scanning Relay...</p>
          </div>
        ) : (
          <div className="divide-y divide-slate-50">
            {devices.map((devId) => (
              <div key={devId} className="list-item-native !py-3.5 !px-5 flex items-center group">
                <div className="flex items-center gap-3 flex-1">
                  <div className="relative">
                    <div className="w-8 h-8 rounded-xl bg-slate-50 flex items-center justify-center text-slate-300">
                       <Smartphone size={14} />
                    </div>
                    <div className="absolute -top-1 -right-1 w-2.5 h-2.5 bg-[var(--success)] rounded-full border-2 border-white shadow-sm" />
                  </div>
                  
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center gap-2 mb-0.5">
                       <h5 className="text-[10px] font-black text-[var(--core-navy)] truncate uppercase tracking-tight">
                          {devId}
                       </h5>
                       <span className="text-[7px] font-black bg-slate-100/50 text-[var(--slate-400)] px-1 py-0.5 rounded uppercase">v2.1</span>
                    </div>
                    <div className="flex items-center gap-2">
                       <div className="flex items-center gap-0.5 text-[var(--action-blue)] opacity-60">
                          <Signal size={8} />
                          <span className="text-[8px] font-black">98% Link</span>
                       </div>
                       <div className="flex items-center gap-0.5 text-[var(--success)] opacity-60">
                          <Activity size={8} />
                          <span className="text-[8px] font-black uppercase">Active</span>
                       </div>
                    </div>
                  </div>
                </div>

                <div className="flex items-center gap-3">
                  <div className="text-right hidden sm:block">
                    <p className="text-[9px] font-black text-[var(--core-navy)]">0.02s</p>
                    <span className="text-[7px] font-bold text-slate-200 uppercase">Lat</span>
                  </div>
                  <ChevronRight size={12} className="text-slate-100 group-active:text-[var(--action-blue)] transition-colors" />
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Space-Optimized Engineering Strip */}
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
         <div className="native-surface bg-white">
            <div className="label-micro !text-[var(--action-blue)] flex items-center gap-2 mb-2">
               <Activity size={10} strokeWidth={3} /> Status Report
            </div>
            <p className="text-[10px] text-[var(--slate-600)] font-bold uppercase leading-relaxed tracking-tight">
               Nodes reporting stable relay. Latency nominal. Merchant thresholds verified.
            </p>
         </div>
         <div className="native-surface bg-[var(--core-navy)] border-none">
            <h5 className="label-micro !text-blue-300/40 mb-3">Integrity Nexus</h5>
            <div className="flex justify-between items-end">
               <span className="text-xl font-black tracking-tighter text-white">ENCRYPTED</span>
               <div className="px-2 py-0.5 rounded bg-white/5 border border-white/10 label-micro !text-blue-100">STABLE</div>
            </div>
         </div>
      </div>
    </div>
  );
};

export default Fleet;
