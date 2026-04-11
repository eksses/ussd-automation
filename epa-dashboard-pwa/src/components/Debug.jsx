import React, { useState } from 'react';
import { Terminal, Shield, Zap, Activity, ChevronRight, Binary, Cpu, Layers } from 'lucide-react';
import useStore from '../store/useStore';

const Debug = () => {
  const { logs, isConnected, scripts } = useStore();
  const [command, setCommand] = useState('');
  const [activeOutput, setActiveOutput] = useState('// API response telemetry will appear here...');
  const [ussdReq, setUssdReq] = useState({ 
    deviceId: '', 
    code: '', 
    variables: {},
    v_amount: '' 
  });

  const transmitCommand = () => {
     if (!command && !ussdReq.v_amount) return;
     setActiveOutput(`$ Executing Protocol Override...\n> Status: DISPATCHED\n> Node: ${ussdReq.deviceId || 'GLOBAL'}\n> Timestamp: ${new Date().toISOString()}`);
     setCommand('');
  };

  return (
    <div className="animate-in fade-in slide-in-from-bottom-2 duration-700 pb-10 space-y-4">
      
      {/* High-Density Engineering Header */}
      <div className="native-surface border-none !p-0">
        <div className="flex items-center justify-between">
           <div className="flex items-center gap-3">
              <div className="w-9 h-9 rounded-2xl bg-[var(--core-navy)] flex items-center justify-center text-white relative overflow-hidden shadow-lg shadow-blue-900/10">
                 <Terminal size={14} strokeWidth={3} className="relative z-10" />
                 <div className="absolute inset-0 bg-blue-500/10 animate-pulse" />
              </div>
              <div>
                <h4 className="label-micro !text-[var(--core-navy)]">Engineering Console</h4>
                <p className="text-[8px] font-black text-[var(--slate-400)] uppercase tracking-widest">Low-Level Access</p>
              </div>
           </div>
           <button onClick={transmitCommand} className="btn-primary !py-1.5 !px-3 font-black">
             TRANSMIT
           </button>
        </div>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 lg:gap-10 items-start">
        
        {/* Command Suite */}
        <div className="lg:col-span-5 space-y-4">
           <div className="native-surface shadow-sm space-y-6">
              <div className="flex items-center gap-3">
                 <Shield size={12} className="text-[var(--action-blue)]" strokeWidth={3} />
                 <h5 className="label-micro !text-blue-400">Claims Override</h5>
              </div>
              
              <div className="space-y-4">
                 <div className="space-y-1.5">
                    <label className="text-[7px] font-black uppercase text-slate-300 ml-1">Protocol Identifier</label>
                    <input 
                       className="w-full bg-slate-50 border border-slate-100 rounded-xl px-4 py-3 text-[10px] font-black text-[var(--core-navy)] focus:bg-white focus:border-[var(--action-blue)] outline-none transition-all uppercase"
                       placeholder="TRX ID"
                       value={command}
                       onChange={e => setCommand(e.target.value.toUpperCase())}
                    />
                 </div>
                 <div className="grid grid-cols-2 gap-3">
                    <div className="space-y-1.5">
                       <label className="text-[7px] font-black uppercase text-slate-300 ml-1">Node Target</label>
                       <input 
                          className="w-full bg-slate-50 border border-slate-100 rounded-xl px-4 py-3 text-[10px] font-black text-slate-400 focus:bg-white outline-none transition-all uppercase"
                          placeholder="NODE-01"
                          value={ussdReq.deviceId}
                          onChange={e => setUssdReq({...ussdReq, deviceId: e.target.value.toUpperCase()})}
                       />
                    </div>
                    <div className="space-y-1.5">
                       <label className="text-[7px] font-black uppercase text-slate-300 ml-1">Nominal Value</label>
                       <input 
                          className="w-full bg-slate-50 border border-slate-100 rounded-xl px-4 py-3 text-[10px] font-black text-[var(--action-blue)] focus:bg-white outline-none transition-all text-finance"
                          placeholder="0.00"
                          type="number"
                          value={ussdReq.v_amount}
                          onChange={e => setUssdReq({...ussdReq, v_amount: e.target.value})}
                       />
                    </div>
                 </div>
              </div>

              <button className="w-full bg-slate-50 border border-slate-100 py-3.5 rounded-xl flex items-center justify-center gap-2 label-micro !text-slate-300 hover:bg-slate-100/50 active:scale-95 transition-all">
                 <Activity size={10} /> FORCE RESET SETTLEMENT
              </button>
           </div>

           <div className="native-surface bg-[var(--core-navy)] border-none !p-6">
              <div className="flex items-center gap-2 mb-4">
                 <Cpu size={12} className="text-blue-400" strokeWidth={3} />
                 <h5 className="label-micro !text-blue-300/40">Core Status</h5>
              </div>
              <div className="space-y-3">
                 <div className="flex justify-between items-center text-[9px] font-black text-white tracking-widest uppercase opacity-40">
                    <span>Stability</span>
                    <span className="text-emerald-400">99.8%</span>
                 </div>
                 <div className="w-full bg-white/5 h-1 rounded-full overflow-hidden">
                    <div className="bg-emerald-400 h-full w-[99.8%]" />
                 </div>
              </div>
           </div>
        </div>

        {/* Telemetry Inspector */}
        <div className="lg:col-span-7 mt-2 lg:mt-0 space-y-4">
           <div className="flex items-center justify-between px-1">
              <div className="flex items-center gap-2">
                 <Binary size={12} className="text-[var(--action-blue)]" strokeWidth={3} />
                 <h4 className="label-micro">Inspector Stream</h4>
              </div>
              <button 
                onClick={() => setActiveOutput('// Buffer reset.')}
                className="label-micro !text-slate-200 hover:text-[var(--error)] transition-colors"
              >
                FLUSH
              </button>
           </div>

           <div className="native-surface !p-0 shadow-2xl overflow-hidden border-none">
              {/* Output Buffer */}
              <div className="bg-[#0A192F] p-6 lg:p-10 font-mono text-[9px] text-emerald-400/80 leading-tight border-b border-white/5 relative">
                 <div className="absolute top-2 right-4 text-[7px] font-black text-white/5 uppercase tracking-widest">Active Buffer</div>
                 <div className="whitespace-pre-wrap">{activeOutput}</div>
              </div>

              {/* Packet Stream */}
              <div className="bg-white">
                 <div className="p-4 bg-slate-50/50 border-b border-slate-50 flex items-center justify-between px-6">
                    <span className="text-[7px] font-black text-slate-300 uppercase letter-spacing-widest">Telemetry Log</span>
                    <div className="flex items-center gap-1.5">
                       <div className="w-1.5 h-1.5 rounded-full bg-emerald-400 animate-pulse" />
                       <span className="text-[7px] font-black text-blue-300 uppercase">Live Link</span>
                    </div>
                 </div>
                 
                 <div className="divide-y divide-slate-50">
                    {logs.length === 0 ? (
                       <div className="py-20 text-center opacity-10">
                          <span className="label-micro">Awaiting Protocol Packets...</span>
                       </div>
                    ) : (
                      logs.map((log, i) => (
                        <div key={i} className="list-item-native !py-3.5 !px-6 flex items-center group active:bg-blue-50/10">
                           <div className="flex-1 min-w-0 pr-4">
                              <div className="flex items-center gap-2 mb-1">
                                 <span className="text-[10px] font-black text-[var(--core-navy)] uppercase tracking-tight leading-none">{log.type || 'PROTOCOL'}</span>
                                 <span className="text-[7px] font-black text-slate-200 font-mono">
                                    {new Date().toLocaleTimeString([], { hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' })}
                                 </span>
                              </div>
                              <p className="text-[9px] text-slate-300 font-mono leading-none truncate group-active:whitespace-normal">
                                 {JSON.stringify(log)}
                              </p>
                           </div>
                           <ChevronRight size={12} className="text-slate-100 group-active:text-[var(--action-blue)] transition-colors" />
                        </div>
                      ))
                    )}
                 </div>
              </div>
           </div>
        </div>

      </div>
    </div>
  );
};

export default Debug;
