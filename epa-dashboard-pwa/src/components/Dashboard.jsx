import React from 'react';
import { Smartphone, Activity, Terminal, Clock, CheckCircle2, AlertCircle } from 'lucide-react';
import useStore from '../store/useStore';

const Dashboard = () => {
  const { devices, logs } = useStore();

  return (
    <div className="space-y-8 animate-in fade-in slide-in-from-bottom-4 duration-500">
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        <StatCard label="Live Devices" value={devices.length} icon={Smartphone} color="text-teal-400" />
        <StatCard label="24h Volume" value="4.2k" icon={Activity} color="text-blue-400" />
        <StatCard label="Success Rate" value="99.8%" icon={CheckCircle2} color="text-green-400" />
        <StatCard label="System Ops" value="128/s" icon={Terminal} color="text-purple-400" />
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
        {/* Logs Feed */}
        <div className="lg:col-span-8 glass rounded-3xl overflow-hidden flex flex-col h-[500px]">
          <div className="px-6 py-4 border-b border-white/5 bg-white/5 flex items-center justify-between">
            <div className="flex items-center gap-2">
              <Terminal size={18} className="text-teal-400" />
              <h3 className="font-bold">Real-time Orchestration Feed</h3>
            </div>
            <span className="text-[10px] font-mono text-slate-500 uppercase tracking-widest">Live Streaming</span>
          </div>
          <div className="flex-1 overflow-y-auto p-4 space-y-2 font-mono text-xs">
            {logs.length === 0 ? (
               <div className="h-full flex flex-col items-center justify-center text-slate-500 space-y-2 opacity-50">
                  <Clock size={32} strokeWidth={1} />
                  <p>Wait for incoming data...</p>
               </div>
            ) : logs.map((log, i) => (
              <div key={i} className="flex gap-4 p-2 rounded-lg hover:bg-white/5 transition-colors group">
                <span className="text-slate-600 select-none">[{new Date().toLocaleTimeString()}]</span>
                <span className={log.type === 'DEVICE_SMS' ? 'text-teal-400' : 'text-blue-400'}>
                  {log.type === 'DEVICE_SMS' ? 'RECEIVED_SMS' : 'SYSTEM_INFO'}
                </span>
                <span className="text-slate-300 break-all">{JSON.stringify(log.body || log.message || log)}</span>
              </div>
            ))}
          </div>
        </div>

        {/* Device List */}
        <div className="lg:col-span-4 glass rounded-3xl overflow-hidden flex flex-col max-h-[500px]">
           <div className="px-6 py-4 border-b border-white/5 bg-white/5">
              <h3 className="font-bold">Active Nodes</h3>
           </div>
           <div className="flex-1 overflow-y-auto p-4 space-y-3">
              {devices.length === 0 ? (
                 <p className="text-center text-slate-500 py-10 text-sm">No devices connected</p>
              ) : devices.map((id, i) => (
                 <div key={i} className="p-4 rounded-2xl bg-slate-900/50 border border-white/5 flex items-center justify-between group hover:border-teal-500/30 transition-all">
                    <div className="flex items-center gap-3">
                       <div className="w-10 h-10 rounded-xl bg-teal-500/10 flex items-center justify-center">
                          <Smartphone size={20} className="text-teal-400" />
                       </div>
                       <div>
                          <p className="text-sm font-bold text-white leading-none mb-1 line-clamp-1">{id}</p>
                          <p className="text-[10px] text-teal-500 font-medium tracking-tighter uppercase">Android Node</p>
                       </div>
                    </div>
                    <div className="text-right">
                       <p className="text-xs font-mono text-slate-500">4G LTE</p>
                    </div>
                 </div>
              ))}
           </div>
        </div>
      </div>
    </div>
  );
};

const StatCard = ({ label, value, icon: Icon, color }) => (
  <div className="glass p-6 rounded-3xl hover:-translate-y-1 transition-all duration-300 group">
    <div className="flex items-center justify-between mb-4">
      <div className={`p-3 rounded-2xl bg-white/5 group-hover:bg-white/10 transition-colors`}>
        <Icon className={color} size={20} />
      </div>
      <span className="text-[10px] font-bold text-slate-500 uppercase tracking-widest">+12%</span>
    </div>
    <div className="space-y-1">
      <p className="text-3xl font-black text-white">{value}</p>
      <p className="text-xs text-slate-500 font-medium tracking-wide uppercase">{label}</p>
    </div>
  </div>
);

export default Dashboard;
